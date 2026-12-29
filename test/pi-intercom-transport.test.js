// test/pi-intercom-transport.test.js - Framing, socket transport, reconnect, ask TTL, and legacy ack tests
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const {
  PiIntercomClient,
  writeFrame,
  createFrameReader,
  tryAutoSpawnPiBroker,
  connectSocket,
  resolveBrokerSecretPath,
  loadOrCreateBrokerSecret,
  computeFrameHmac,
  verifyFrameAuth,
  MAX_FRAME_SIZE
} = require('../src/bridges/pi-intercom');
const { getBrokerConnectTarget } = require('../src/config');
const { getInboxFile } = require('../src/core/mesh');
const { withIsolatedMeshEnv, waitForCondition } = require('./helpers/isolated-env');

function encodeFrame(obj) {
  const json = JSON.stringify(obj);
  const len = Buffer.byteLength(json, 'utf8');
  const buf = Buffer.alloc(4 + len);
  buf.writeUInt32BE(len, 0);
  buf.write(json, 4, len, 'utf8');
  return buf;
}

function signFrame(token, frame) {
  return {
    ...frame,
    auth: {
      scheme: 'Bearer',
      token,
      hmac: computeFrameHmac(token, frame)
    }
  };
}

async function createStubBroker(t, token, onClientFrame) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tr-'));
  const intercomDir = path.join(agentDir, 'intercom');
  fs.mkdirSync(intercomDir, { recursive: true });

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevTransport = process.env.PI_INTERCOM_TRANSPORT;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (process.platform === 'win32') {
    process.env.PI_INTERCOM_TRANSPORT = 'tcp';
  }

  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    const reader = createFrameReader(
      (msg) => {
        if (onClientFrame) onClientFrame(msg, sock);
      },
      () => {}
    );
    sock.on('data', reader);
  });

  if (process.platform === 'win32') {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    fs.writeFileSync(
      path.join(intercomDir, 'broker.port.json'),
      JSON.stringify({ host: '127.0.0.1', port: addr.port }),
      'utf8'
    );
  } else {
    const target = getBrokerConnectTarget();
    try { fs.unlinkSync(target); } catch {}
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(target, resolve);
    });
  }

  t.after(async () => {
    for (const s of sockets) {
      try { s.destroy(); } catch {}
    }
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevTransport === undefined) delete process.env.PI_INTERCOM_TRANSPORT;
    else process.env.PI_INTERCOM_TRANSPORT = prevTransport;
    try {
      fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  });

  return { server, sockets, agentDir, token };
}

test('createFrameReader handles split chunks, multi-frame buffers, zero-length, oversize, and invalid JSON', () => {
  const received = [];
  const errors = [];
  const reader = createFrameReader(
    (msg) => received.push(msg),
    (err) => errors.push(err)
  );

  // Ignored non-buffer and empty buffer
  reader(null);
  reader('not-a-buffer');
  reader(Buffer.alloc(0));
  assert.strictEqual(received.length, 0);
  assert.strictEqual(errors.length, 0);

  // 1. Split header (1 + 2 + 1 bytes) and split payload
  const frame1 = encodeFrame({ type: 'ping', seq: 1 });
  reader(frame1.subarray(0, 1));
  reader(frame1.subarray(1, 3));
  reader(frame1.subarray(3, 4));
  reader(frame1.subarray(4, 10));
  reader(frame1.subarray(10));
  assert.deepStrictEqual(received, [{ type: 'ping', seq: 1 }]);

  // 2. Multi-frame buffer + trailing partial frame completed in next chunk
  const frame2 = encodeFrame({ type: 'msg', n: 2 });
  const frame3 = encodeFrame({ type: 'msg', n: 3 });
  const frame4 = encodeFrame({ type: 'msg', n: 4 });
  const combined = Buffer.concat([frame2, frame3, frame4.subarray(0, 6)]);
  reader(combined);
  assert.strictEqual(received.length, 3);
  reader(frame4.subarray(6));
  assert.deepStrictEqual(received.slice(1), [
    { type: 'msg', n: 2 },
    { type: 'msg', n: 3 },
    { type: 'msg', n: 4 }
  ]);

  // 3. Zero-length header triggers RangeError and resets reader
  const zeroHeader = Buffer.alloc(4);
  zeroHeader.writeUInt32BE(0, 0);
  reader(zeroHeader);
  assert.strictEqual(errors.length, 1);
  assert.ok(errors[0] instanceof RangeError);
  assert.match(errors[0].message, /Invalid frame length: 0/);

  // 4. Oversize frame (> MAX_FRAME_SIZE) triggers RangeError and resets reader
  const oversizeHeader = Buffer.alloc(4);
  oversizeHeader.writeUInt32BE(MAX_FRAME_SIZE + 1, 0);
  reader(oversizeHeader);
  assert.strictEqual(errors.length, 2);
  assert.ok(errors[1] instanceof RangeError);
  assert.match(errors[1].message, /Invalid frame length/);

  // 5. Invalid JSON payload triggers SyntaxError and resets reader
  const badPayload = Buffer.from('{not valid json', 'utf8');
  const badFrame = Buffer.alloc(4 + badPayload.length);
  badFrame.writeUInt32BE(badPayload.length, 0);
  badPayload.copy(badFrame, 4);
  reader(badFrame);
  assert.strictEqual(errors.length, 3);
  assert.ok(errors[2] instanceof SyntaxError);

  // 6. Reader recovers cleanly after errors
  reader(encodeFrame({ type: 'recovered', ok: true }));
  assert.deepStrictEqual(received[received.length - 1], { type: 'recovered', ok: true });
});

test('writeFrame, resolveBrokerSecretPath, loadOrCreateBrokerSecret, and verifyFrameAuth cover edge cases', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'pi-helpers-');

  // writeFrame failure cases
  assert.strictEqual(writeFrame(null, { a: 1 }), false);
  assert.strictEqual(writeFrame({ destroyed: true, writable: true, write: () => {} }, { a: 1 }), false);
  assert.strictEqual(writeFrame({ destroyed: false, writable: false, write: () => {} }, { a: 1 }), false);

  // writeFrame circular JSON error handling
  const prevErr = console.error;
  console.error = () => {};
  t.after(() => { console.error = prevErr; });
  const circular = {};
  circular.self = circular;
  assert.strictEqual(writeFrame({ destroyed: false, writable: true, write: () => {} }, circular), false);

  // Secret path & token env overrides
  const prevSecretFile = process.env.PI_INTERCOM_SECRET_FILE;
  const prevToken = process.env.PI_INTERCOM_TOKEN;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (prevSecretFile === undefined) delete process.env.PI_INTERCOM_SECRET_FILE;
    else process.env.PI_INTERCOM_SECRET_FILE = prevSecretFile;
    if (prevToken === undefined) delete process.env.PI_INTERCOM_TOKEN;
    else process.env.PI_INTERCOM_TOKEN = prevToken;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  });

  const customSecret = path.join(meshDir, 'custom.secret');
  process.env.PI_INTERCOM_SECRET_FILE = customSecret;
  assert.strictEqual(resolveBrokerSecretPath({}), customSecret);
  delete process.env.PI_INTERCOM_SECRET_FILE;

  process.env.PI_CODING_AGENT_DIR = path.join(meshDir, 'pi-agent');
  assert.strictEqual(
    resolveBrokerSecretPath({}),
    path.join(meshDir, 'pi-agent', 'intercom', 'broker.secret')
  );
  delete process.env.PI_CODING_AGENT_DIR;

  process.env.PI_INTERCOM_TOKEN = 'env-secret-token';
  assert.strictEqual(loadOrCreateBrokerSecret({ meshDir }), 'env-secret-token');
  delete process.env.PI_INTERCOM_TOKEN;

  // Existing secret file reuse
  fs.writeFileSync(customSecret, 'persisted-secret-abc', 'utf8');
  assert.strictEqual(loadOrCreateBrokerSecret({ secretFile: customSecret }), 'persisted-secret-abc');

  // verifyFrameAuth variants (bearer, top-level token, authorization header, HMAC-only)
  const secret = 'auth-test-secret';
  assert.strictEqual(verifyFrameAuth('', { type: 'x' }), false);
  assert.strictEqual(verifyFrameAuth(secret, { type: 'x', auth: { bearer: `Bearer ${secret}` } }), true);
  assert.strictEqual(verifyFrameAuth(secret, { type: 'x', auth: { bearer: secret } }), true);
  assert.strictEqual(verifyFrameAuth(secret, { type: 'x', token: secret }), true);
  assert.strictEqual(verifyFrameAuth(secret, { type: 'x', authorization: `Bearer ${secret}` }), true);
  assert.strictEqual(verifyFrameAuth(secret, { type: 'x', authorization: 'Basic abc' }), false);
  const hmacOnly = { type: 'x', data: [1, { b: 2, a: 1 }] };
  hmacOnly.hmac = computeFrameHmac(secret, hmacOnly);
  assert.strictEqual(verifyFrameAuth(secret, hmacOnly), true);
});

test('connectSocket connects to TCP { host, port } target', async (t) => {
  const srv = net.createServer((s) => s.end());
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));

  await new Promise((resolve, reject) => {
    const sock = connectSocket({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve();
    });
    sock.once('error', reject);
  });
});

test('PiIntercomClient connects to loopback stub broker, handles handshake, session events, ask/reply, TTL expiry, and reconnect', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'pi-transport-live-');
  const token = 'loopback-broker-secret-001';
  const serverFrames = [];
  let latestServerSocket = null;

  await createStubBroker(t, token, (msg, sock) => {
    latestServerSocket = sock;
    serverFrames.push(msg);

    if (msg.type === 'register') {
      writeFrame(sock, signFrame(token, {
        type: 'registered',
        features: ['frames', 'hmac']
      }));
    } else if (msg.type === 'list') {
      writeFrame(sock, signFrame(token, {
        type: 'sessions',
        requestId: msg.requestId,
        sessions: [
          { id: 'sess-peer-1', name: 'pi-peer', model: 'pi-1', cwd: '/tmp' }
        ]
      }));
    } else if (msg.type === 'send' && msg.message?.content?.text?.includes('fast-question')) {
      writeFrame(sock, signFrame(token, {
        type: 'message',
        from: { id: 'sess-peer-1', name: 'pi-peer' },
        message: {
          id: 'reply-fast-1',
          replyTo: msg.message.id,
          content: { text: '42' }
        }
      }));
    }
  });

  const logs = [];
  const client = new PiIntercomClient({
    name: 'ag-tester',
    meshDir,
    brokerToken: token,
    isDaemon: true,
    replyTtlMs: 40,
    logger: (...args) => logs.push(args.join(' '))
  });
  t.after(() => client.disconnect());

  let readyCount = 0;
  client.connect(() => { readyCount++; });

  await waitForCondition(() => readyCount === 1 && client.activeSessions.length === 1, {
    label: 'client registration and session list'
  });

  // session_joined (new + update) and session_left (by id and by name)
  writeFrame(latestServerSocket, signFrame(token, {
    type: 'session_joined',
    session: { id: 'sess-peer-2', name: 'pi-two', model: 'pi-2' }
  }));
  await waitForCondition(() => client.activeSessions.some((s) => s.id === 'sess-peer-2'), {
    label: 'session_joined add'
  });

  writeFrame(latestServerSocket, signFrame(token, {
    type: 'session_joined',
    session: { id: 'sess-peer-2', name: 'pi-two', model: 'pi-2-updated' }
  }));
  await waitForCondition(() => client.activeSessions.find((s) => s.id === 'sess-peer-2')?.model === 'pi-2-updated', {
    label: 'session_joined update'
  });

  writeFrame(latestServerSocket, signFrame(token, {
    type: 'session_left',
    sessionId: 'sess-peer-2'
  }));
  await waitForCondition(() => !client.activeSessions.some((s) => s.id === 'sess-peer-2'), {
    label: 'session_left by id'
  });

  writeFrame(latestServerSocket, signFrame(token, {
    type: 'session_joined',
    session: { name: 'pi-nameless-id', model: 'pi-3' }
  }));
  await waitForCondition(() => client.activeSessions.some((s) => s.name === 'pi-nameless-id'), {
    label: 'session_joined by name'
  });
  writeFrame(latestServerSocket, signFrame(token, {
    type: 'session_left',
    sessionName: 'pi-nameless-id'
  }));
  await waitForCondition(() => !client.activeSessions.some((s) => s.name === 'pi-nameless-id'), {
    label: 'session_left by name'
  });

  // ask() receives direct callback reply
  let replyText = null;
  const qId = client.ask('pi-peer', 'fast-question', (text) => {
    replyText = text;
  });
  assert.ok(qId);
  await waitForCondition(() => replyText === '42', { label: 'ask reply callback' });

  // ask() TTL expiry prunes pending reply
  let expiredCalled = false;
  const expiredId = client.ask('pi-peer', 'no-reply-question', () => {
    expiredCalled = true;
  });
  assert.ok(client.pendingReplies.has(expiredId));
  await new Promise((r) => setTimeout(r, 60));
  client._pruneExpiredCallbacks();
  assert.strictEqual(client.pendingReplies.has(expiredId), false);
  assert.strictEqual(expiredCalled, false);

  // Oversize frame from server triggers RangeError and destroys socket, scheduling daemon reconnect
  const badHdr = Buffer.alloc(4);
  badHdr.writeUInt32BE(MAX_FRAME_SIZE + 5, 0);
  latestServerSocket.write(badHdr);

  await waitForCondition(() => !client.connected && client.reconnectTimer !== null, {
    label: 'socket destroy and reconnect timer scheduled'
  });

  // Exercise _scheduleReconnect with a short delay to verify actual reconnection
  clearTimeout(client.reconnectTimer);
  client.reconnectTimer = null;
  client._scheduleReconnect(30, () => { readyCount++; });
  await waitForCondition(() => readyCount === 2 && client.connected, {
    label: 'client reconnected via _scheduleReconnect'
  });
});

test('PiIntercomClient offline non-daemon invokes onFail and tryAutoSpawnPiBroker returns false without broker files', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'pi-offline-');
  const emptyAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-empty-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    try { fs.rmSync(emptyAgentDir, { recursive: true, force: true }); } catch {}
  });

  assert.strictEqual(tryAutoSpawnPiBroker(), false);

  let failed = false;
  const client = new PiIntercomClient({
    name: 'ag-offline',
    meshDir,
    brokerToken: 'offline-tok',
    isDaemon: false,
    onFail: () => { failed = true; },
    logger: () => {}
  });
  t.after(() => client.disconnect());

  client.connect();
  await waitForCondition(() => failed === true, { label: 'onFail callback on offline broker' });
});

test('PiIntercomClient.syncOnce performs legacy inbox fallback acking under file lock', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'pi-legacy-ack-');
  const token = 'legacy-ack-token';
  const sentFrames = [];

  await createStubBroker(t, token, (msg) => {
    sentFrames.push(msg);
  });

  const client = new PiIntercomClient({
    name: 'legacy-peer',
    meshDir,
    brokerToken: token,
    logger: () => {}
  });
  t.after(() => client.disconnect());

  // Seed a legacy monolithic inbox file at meshDir/legacy-peer.json
  const legacyFile = getInboxFile('legacy-peer', meshDir);
  fs.writeFileSync(
    legacyFile,
    JSON.stringify([
      { id: 'leg-1', from: 'other-agent', message: 'Legacy hello', read: false },
      { id: 'leg-2', from: 'pi:already-bridged', message: 'Skip pi sender', read: false },
      { id: 'leg-3', from: 'other-agent', message: 'Already read', read: true }
    ], null, 2),
    'utf8'
  );

  let ready = false;
  client.connect(() => { ready = true; });
  await waitForCondition(() => ready, { label: 'legacy ack client connected' });

  await client.syncOnce();

  await waitForCondition(
    () => sentFrames.some((f) => f.type === 'send' && f.to === 'legacy-peer' && f.message?.content?.text?.includes('Legacy hello')),
    { label: 'legacy message forwarded over socket' }
  );

  const { readInboxAsync } = require('../src/core/mesh');
  assert.strictEqual(fs.existsSync(legacyFile), false, 'Legacy mailbox should be migrated to discrete envelopes on access');
  const remaining = await readInboxAsync('legacy-peer', { meshDir });
  const leg1 = remaining.find((item) => item.id === 'leg-1');
  const leg2 = remaining.find((item) => item.id === 'leg-2');
  const leg3 = remaining.find((item) => item.id === 'leg-3');
  assert.strictEqual(leg1, undefined, 'Migrated unread message leg-1 should be acknowledged/archived after forwarding');
  assert.ok(leg2 && leg2.read === false, 'pi: sender message should remain untouched and unread');
  assert.ok(leg3 && leg3.read === true, 'Already read message should preserve read=true');
});

function createSafePiBrokerFixture(t, options = {}) {
  const { includeSharedTsx = true, includeLocalTsx = false } = options;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-spawn-test-'));
  const agentDir = path.join(rootDir, 'agent');
  const npmDir = path.join(agentDir, 'npm');
  const nodeModulesDir = path.join(npmDir, 'node_modules');
  const extensionDir = path.join(nodeModulesDir, 'pi-intercom');
  const brokerDir = path.join(extensionDir, 'broker');
  const brokerPath = path.join(brokerDir, 'broker.ts');
  const tsxCliDir = path.join(nodeModulesDir, 'tsx', 'dist');
  const tsxCli = path.join(tsxCliDir, 'cli.mjs');
  const tsxLocalDir = path.join(extensionDir, 'node_modules', 'tsx', 'dist');
  const tsxLocal = path.join(tsxLocalDir, 'cli.mjs');

  const mkdirSafe = (dir) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      // Ensure every segment from agentDir down has owner-only permissions regardless of umask
      let cur = rootDir;
      const rel = path.relative(rootDir, dir);
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        fs.chmodSync(cur, 0o700);
      }
    }
  };

  mkdirSafe(brokerDir);
  fs.writeFileSync(brokerPath, '// stub broker\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(brokerPath, 0o600);

  if (includeSharedTsx) {
    mkdirSafe(tsxCliDir);
    fs.writeFileSync(tsxCli, '// stub tsx cli\n', { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tsxCli, 0o600);
  }

  if (includeLocalTsx) {
    mkdirSafe(tsxLocalDir);
    fs.writeFileSync(tsxLocal, '// stub local tsx cli\n', { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tsxLocal, 0o600);
  }

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
  });

  return {
    rootDir,
    agentDir,
    npmDir,
    nodeModulesDir,
    extensionDir,
    brokerDir,
    brokerPath,
    tsxCli,
    tsxLocal
  };
}

function stubSpawnAndWarn(t) {
  const childProcess = require('child_process');
  const origSpawn = childProcess.spawn;
  const origWarn = console.warn;
  const spawnCalls = [];
  const warnings = [];

  childProcess.spawn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    return { unref() {} };
  };
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '));
  };

  t.after(() => {
    childProcess.spawn = origSpawn;
    console.warn = origWarn;
  });

  return { spawnCalls, warnings };
}

test('tryAutoSpawnPiBroker spawns cleanly on valid owner-only layout and falls back to tsxLocal only on ENOENT', (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true, includeLocalTsx: false });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevApiToken = process.env.INTERCOM_API_TOKEN;
  const prevPiToken = process.env.PI_INTERCOM_TOKEN;
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.INTERCOM_API_TOKEN = 'admin-secret';
  process.env.PI_INTERCOM_TOKEN = 'pi-secret';
  t.after(() => {
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevApiToken === undefined) delete process.env.INTERCOM_API_TOKEN; else process.env.INTERCOM_API_TOKEN = prevApiToken;
    if (prevPiToken === undefined) delete process.env.PI_INTERCOM_TOKEN; else process.env.PI_INTERCOM_TOKEN = prevPiToken;
  });

  assert.strictEqual(tryAutoSpawnPiBroker(), true);
  assert.strictEqual(spawnCalls.length, 1);
  assert.strictEqual(spawnCalls[0].cmd, process.execPath);
  assert.deepStrictEqual(spawnCalls[0].args, [fixture.tsxCli, fixture.brokerPath]);
  assert.strictEqual(spawnCalls[0].opts.cwd, fixture.extensionDir);
  assert.ok(spawnCalls[0].opts.env, 'Expected tryAutoSpawnPiBroker to pass sanitized env');
  assert.strictEqual(Object.getPrototypeOf(spawnCalls[0].opts.env), null);
  assert.strictEqual(spawnCalls[0].opts.env.NODE_OPTIONS, undefined);
  assert.strictEqual(spawnCalls[0].opts.env.INTERCOM_API_TOKEN, undefined);
  assert.strictEqual(spawnCalls[0].opts.env.PI_INTERCOM_TOKEN, undefined);
  assert.strictEqual(warnings.length, 0);

  // Fallback to tsxLocal when tsxCli is missing (ENOENT)
  const localFixture = createSafePiBrokerFixture(t, { includeSharedTsx: false, includeLocalTsx: true });
  assert.strictEqual(tryAutoSpawnPiBroker(), true);
  assert.strictEqual(spawnCalls.length, 2);
  assert.deepStrictEqual(spawnCalls[1].args, [localFixture.tsxLocal, localFixture.brokerPath]);
  assert.strictEqual(warnings.length, 0);
});

test('tryAutoSpawnPiBroker rejects symlinked PI_CODING_AGENT_DIR and symlinked extensionDir', (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  // Symlinked PI_CODING_AGENT_DIR
  const agentLink = path.join(fixture.rootDir, 'agent-link');
  fs.symlinkSync(fixture.agentDir, agentLink, 'dir');
  process.env.PI_CODING_AGENT_DIR = agentLink;

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /symlink/i.test(w)), 'Expected symlink warning for PI_CODING_AGENT_DIR');

  // Symlinked extensionDir
  warnings.length = 0;
  process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
  const realExtTarget = path.join(fixture.rootDir, 'external-pi-intercom');
  fs.renameSync(fixture.extensionDir, realExtTarget);
  fs.symlinkSync(realExtTarget, fixture.extensionDir, 'dir');

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /symlink/i.test(w)), 'Expected symlink warning for extensionDir');
});

test('tryAutoSpawnPiBroker rejects symlinked broker.ts or cli.mjs without falling back to tsxLocal', (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true, includeLocalTsx: true });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  // Symlinked broker.ts
  const externalBroker = path.join(fixture.rootDir, 'evil-broker.ts');
  fs.writeFileSync(externalBroker, '// external\n', { mode: 0o600 });
  fs.unlinkSync(fixture.brokerPath);
  fs.symlinkSync(externalBroker, fixture.brokerPath);

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /symlink/i.test(w)), 'Expected symlink warning for broker.ts');

  // Restore valid broker.ts and symlink tsxCli; must NOT fall back to valid tsxLocal
  warnings.length = 0;
  fs.unlinkSync(fixture.brokerPath);
  fs.writeFileSync(fixture.brokerPath, '// valid broker\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(fixture.brokerPath, 0o600);

  const externalTsx = path.join(fixture.rootDir, 'evil-cli.mjs');
  fs.writeFileSync(externalTsx, '// external tsx\n', { mode: 0o600 });
  fs.unlinkSync(fixture.tsxCli);
  fs.symlinkSync(externalTsx, fixture.tsxCli);

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /symlink/i.test(w)), 'Expected symlink warning for tsx cli.mjs');
});

test('tryAutoSpawnPiBroker rejects non-regular broker.ts and cli.mjs files', (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true, includeLocalTsx: true });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  // Replace broker.ts with a directory
  fs.unlinkSync(fixture.brokerPath);
  fs.mkdirSync(fixture.brokerPath, { mode: 0o700 });

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /regular file/i.test(w)), 'Expected regular-file warning for broker.ts');

  // Restore broker.ts and replace tsxCli with a directory
  warnings.length = 0;
  fs.rmSync(fixture.brokerPath, { recursive: true, force: true });
  fs.writeFileSync(fixture.brokerPath, '// valid broker\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(fixture.brokerPath, 0o600);

  fs.unlinkSync(fixture.tsxCli);
  fs.mkdirSync(fixture.tsxCli, { mode: 0o700 });

  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /regular file/i.test(w)), 'Expected regular-file warning for cli.mjs');
});

test('tryAutoSpawnPiBroker rejects group-writable and world-writable directories and scripts on POSIX', { skip: process.platform === 'win32' }, (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  // Group-writable extensionDir
  fs.chmodSync(fixture.extensionDir, 0o770);
  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /writable/i.test(w)), 'Expected writable warning for group-writable extensionDir');
  fs.chmodSync(fixture.extensionDir, 0o700);

  // World-writable agentDir
  warnings.length = 0;
  fs.chmodSync(fixture.agentDir, 0o777);
  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /writable/i.test(w)), 'Expected writable warning for world-writable agentDir');
  fs.chmodSync(fixture.agentDir, 0o700);

  // Group-writable broker.ts
  warnings.length = 0;
  fs.chmodSync(fixture.brokerPath, 0o660);
  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /group-writable/i.test(w)), 'Expected group-writable warning for broker.ts');
  fs.chmodSync(fixture.brokerPath, 0o600);

  // World-writable tsx cli.mjs
  warnings.length = 0;
  fs.chmodSync(fixture.tsxCli, 0o666);
  assert.strictEqual(tryAutoSpawnPiBroker(), false);
  assert.strictEqual(spawnCalls.length, 0);
  assert.ok(warnings.some((w) => /world-writable/i.test(w)), 'Expected world-writable warning for cli.mjs');
  fs.chmodSync(fixture.tsxCli, 0o600);
});

test('tryAutoSpawnPiBroker rejects control characters in PI_CODING_AGENT_DIR and invalid process.execPath', (t) => {
  const fixture = createSafePiBrokerFixture(t, { includeSharedTsx: true });
  const { spawnCalls, warnings } = stubSpawnAndWarn(t);

  // Control characters in PI_CODING_AGENT_DIR (POSIX setenv truncates NUL bytes, so test LF, CR, ESC)
  for (const badDir of [`${fixture.agentDir}\ninjected`, `${fixture.agentDir}\rinjected`, `${fixture.agentDir}\x1binjected`]) {
    warnings.length = 0;
    process.env.PI_CODING_AGENT_DIR = badDir;
    assert.strictEqual(tryAutoSpawnPiBroker(), false);
    assert.strictEqual(spawnCalls.length, 0);
    assert.ok(warnings.some((w) => /control characters/i.test(w)), 'Expected control-character warning');
  }

  // Invalid process.execPath (empty or control character including NUL)
  process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
  const origExecPathDesc = Object.getOwnPropertyDescriptor(process, 'execPath');
  t.after(() => {
    if (origExecPathDesc) Object.defineProperty(process, 'execPath', origExecPathDesc);
  });

  for (const badExecPath of ['', '   ', '/usr/bin/node\n--eval=1', '/usr/bin/node\0evil']) {
    warnings.length = 0;
    Object.defineProperty(process, 'execPath', {
      value: badExecPath,
      configurable: true,
      writable: true
    });
    assert.strictEqual(tryAutoSpawnPiBroker(), false);
    assert.strictEqual(spawnCalls.length, 0);
    assert.ok(warnings.some((w) => /execPath/i.test(w)), 'Expected invalid process.execPath warning');
  }
});

