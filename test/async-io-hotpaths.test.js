'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { readSafeJsonConfigAsync } = require('../src/core/policy');
const mcpServer = require('../src/mcp/server');
const {
  loadMcpAclAsync,
  clearMcpAclCache,
  writeMcpAclFile,
  isAclAuthorized
} = mcpServer;
const { IntercomDaemon } = require('../src/core/daemon');
const { issueScopedToken } = require('../src/core/auth');
const {
  writeMessage,
  readInboxAsync,
  ackMessage,
  clearInbox
} = require('../src/core/mesh');
const { PiIntercomClient, computeFrameHmac } = require('../src/bridges/pi-intercom');
const { withIsolatedMeshEnv, closeServer } = require('./helpers/isolated-env');

/**
 * Instruments all `fs.*Sync` methods on the Node `fs` module for the duration of `fn`
 * and returns the list of synchronous FS method calls observed.
 */
async function traceSyncFsCalls(fn) {
  const calls = [];
  const originals = new Map();
  for (const key of Object.keys(fs)) {
    if (key.endsWith('Sync') && typeof fs[key] === 'function') {
      const orig = fs[key];
      originals.set(key, orig);
      fs[key] = function (...args) {
        calls.push({ method: key, target: typeof args[0] === 'string' ? args[0] : '' });
        return orig.apply(this, args);
      };
    }
  }
  try {
    const result = await fn();
    return { result, calls };
  } finally {
    for (const [key, orig] of originals.entries()) {
      fs[key] = orig;
    }
  }
}

function httpJsonRequest({ port, method, reqPath, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) headers['Content-Length'] = Buffer.byteLength(payload);

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ statusCode: res.statusCode, body: json, raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('readSafeJsonConfigAsync (src/core/policy.js)', () => {
  test('reads valid JSON asynchronously with zero fs.*Sync calls and returns stat', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'policy-async-ok-');
    const cfgPath = path.join(meshDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ hello: 'world' }), { mode: 0o600 });

    const { result, calls } = await traceSyncFsCalls(() =>
      readSafeJsonConfigAsync(cfgPath, { baseDir: meshDir })
    );

    assert.equal(calls.length, 0, `Expected zero fs.*Sync calls, got: ${JSON.stringify(calls)}`);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { hello: 'world' });
    assert.ok(result.stat && typeof result.stat.mtimeMs === 'number');
  });

  test('fails closed on symlinks, symlinked ancestors, baseDir escape, directories, bad permissions, and invalid JSON', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'policy-async-sec-');

    // 1. Invalid path & ENOENT
    const badPath = await readSafeJsonConfigAsync('');
    assert.equal(badPath.ok, false);
    const missing = await readSafeJsonConfigAsync(path.join(meshDir, 'missing.json'), { baseDir: meshDir });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'ENOENT');

    // 2. baseDir escape
    const outsidePath = path.join(path.dirname(meshDir), 'outside.json');
    const escaped = await readSafeJsonConfigAsync(outsidePath, { baseDir: meshDir });
    assert.equal(escaped.ok, false);
    assert.match(escaped.reason, /escapes trusted base directory/);

    // 3. Directory instead of regular file
    const dirPath = path.join(meshDir, 'subdir');
    fs.mkdirSync(dirPath);
    const dirRes = await readSafeJsonConfigAsync(dirPath, { baseDir: meshDir });
    assert.equal(dirRes.ok, false);
    assert.match(dirRes.reason, /must be a regular file/);

    // 4. Invalid JSON
    const badJsonPath = path.join(meshDir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{broken', { mode: 0o600 });
    const badJsonRes = await readSafeJsonConfigAsync(badJsonPath, { baseDir: meshDir });
    assert.equal(badJsonRes.ok, false);
    assert.equal(badJsonRes.code, 'JSON_PARSE_ERROR');

    // 5. Symlink leaf & symlink ancestor
    const realTarget = path.join(meshDir, 'real.json');
    fs.writeFileSync(realTarget, '{"ok":true}', { mode: 0o600 });
    const symlinkLeaf = path.join(meshDir, 'link.json');
    try {
      fs.symlinkSync(realTarget, symlinkLeaf);
      const symRes = await readSafeJsonConfigAsync(symlinkLeaf, { baseDir: meshDir });
      assert.equal(symRes.ok, false);
      assert.match(symRes.reason, /symlinks are rejected/);
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }

    const symDir = path.join(meshDir, 'linkdir');
    try {
      fs.symlinkSync(dirPath, symDir);
      const symAncRes = await readSafeJsonConfigAsync(path.join(symDir, 'cfg.json'), { baseDir: meshDir });
      assert.equal(symAncRes.ok, false);
      assert.match(symAncRes.reason, /symlinked ancestor/);
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }

    // 6. Group-writable and world-writable files on POSIX
    if (process.platform !== 'win32') {
      const groupWritable = path.join(meshDir, 'group.json');
      fs.writeFileSync(groupWritable, '{"ok":true}', { mode: 0o660 });
      fs.chmodSync(groupWritable, 0o660);
      const gwRes = await readSafeJsonConfigAsync(groupWritable, { baseDir: meshDir });
      assert.equal(gwRes.ok, false);
      assert.match(gwRes.reason, /group-writable/);

      const worldWritable = path.join(meshDir, 'world.json');
      fs.writeFileSync(worldWritable, '{"ok":true}', { mode: 0o666 });
      fs.chmodSync(worldWritable, 0o666);
      const wwRes = await readSafeJsonConfigAsync(worldWritable, { baseDir: meshDir });
      assert.equal(wwRes.ok, false);
      assert.match(wwRes.reason, /world-writable/);
    }
  });
});

describe('loadMcpAclAsync caching, revalidation, inline bypass, and symlink rejection', () => {
  test('caches parsed ACL with zero sync calls, avoids re-opening on warm hits, revalidates on edit/replacement, and fails closed on symlink', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'acl-async-cache-');
    const aclPath = path.join(meshDir, 'mcp-acl.json');
    clearMcpAclCache();
    t.after(() => clearMcpAclCache());

    writeMcpAclFile(aclPath, {
      rules: [{ caller: 'supervisor', actions: ['interrupt'], targets: ['worker-1'] }]
    });

    // Spy on fs.promises.open to verify cache hit avoids re-opening
    let openCount = 0;
    const origOpen = fs.promises.open;
    fs.promises.open = function (...args) {
      openCount++;
      return origOpen.apply(this, args);
    };
    t.after(() => { fs.promises.open = origOpen; });

    // Cold load: 1 open, 0 sync calls
    const cold = await traceSyncFsCalls(() =>
      loadMcpAclAsync({ meshDir, cacheTtlMs: 3000, auditLogger: () => {} })
    );
    assert.equal(cold.calls.length, 0, 'Cold loadMcpAclAsync should make 0 fs.*Sync calls');
    assert.equal(openCount, 1);
    assert.equal(isAclAuthorized(cold.result, 'supervisor', 'interrupt', 'worker-1'), true);
    assert.equal(isAclAuthorized(cold.result, 'supervisor', 'interrupt', 'worker-2'), false);

    // Warm load within TTL: 0 additional opens, 0 sync calls
    const warm = await traceSyncFsCalls(() =>
      loadMcpAclAsync({ meshDir, cacheTtlMs: 3000, auditLogger: () => {} })
    );
    assert.equal(warm.calls.length, 0, 'Warm loadMcpAclAsync should make 0 fs.*Sync calls');
    assert.equal(openCount, 1, 'Warm cache hit must not re-open mcp-acl.json');
    assert.equal(isAclAuthorized(warm.result, 'supervisor', 'interrupt', 'worker-1'), true);

    // Modify file on disk (different size/mtime/ino via atomic replace) -> immediately revalidated
    const tmpReplace = path.join(meshDir, 'mcp-acl.json.next');
    fs.writeFileSync(
      tmpReplace,
      JSON.stringify({ rules: [{ caller: 'supervisor', actions: ['interrupt'], targets: ['worker-2'] }] }, null, 2),
      { mode: 0o600 }
    );
    fs.renameSync(tmpReplace, aclPath);

    const afterEdit = await loadMcpAclAsync({ meshDir, cacheTtlMs: 3000, auditLogger: () => {} });
    assert.equal(openCount, 2, 'Disk replacement must trigger reload');
    assert.equal(isAclAuthorized(afterEdit, 'supervisor', 'interrupt', 'worker-1'), false);
    assert.equal(isAclAuthorized(afterEdit, 'supervisor', 'interrupt', 'worker-2'), true);

    // TTL expiration forces re-read even if file is unchanged
    await new Promise((r) => setTimeout(r, 25));
    const afterTtl = await loadMcpAclAsync({ meshDir, cacheTtlMs: 10, auditLogger: () => {} });
    assert.equal(openCount, 3, 'TTL expiry must trigger reload');
    assert.equal(isAclAuthorized(afterTtl, 'supervisor', 'interrupt', 'worker-2'), true);

    // Replacing mcp-acl.json with a symlink must fail closed immediately
    const decoyPath = path.join(meshDir, 'decoy.json');
    fs.writeFileSync(
      decoyPath,
      JSON.stringify({ rules: [{ caller: '*', actions: ['*'], targets: ['*'] }] }),
      { mode: 0o600 }
    );
    fs.unlinkSync(aclPath);
    try {
      fs.symlinkSync(decoyPath, aclPath);
      const auditLogs = [];
      const symLoaded = await loadMcpAclAsync({
        meshDir,
        cacheTtlMs: 3000,
        auditLogger: (msg) => auditLogs.push(msg)
      });
      assert.deepEqual(symLoaded, { rules: [] });
      assert.ok(auditLogs.some((m) => m.includes('symlinks are rejected')));
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }
  });

  test('bypasses disk cache when options.acl or INTERCOM_MCP_ACL is supplied inline', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'acl-async-inline-');
    const aclPath = path.join(meshDir, 'mcp-acl.json');
    clearMcpAclCache();
    t.after(() => clearMcpAclCache());

    writeMcpAclFile(aclPath, {
      rules: [{ caller: 'disk-caller', actions: ['interrupt'], targets: ['worker-1'] }]
    });

    // Warm disk cache first
    const diskAcl = await loadMcpAclAsync({ meshDir, auditLogger: () => {} });
    assert.equal(isAclAuthorized(diskAcl, 'disk-caller', 'interrupt', 'worker-1'), true);

    // Inline options.acl bypasses disk cache
    const inlineOptAcl = await loadMcpAclAsync({
      meshDir,
      acl: { rules: [{ caller: 'inline-opt', actions: ['interrupt'], targets: ['worker-9'] }] },
      auditLogger: () => {}
    });
    assert.equal(isAclAuthorized(inlineOptAcl, 'inline-opt', 'interrupt', 'worker-9'), true);
    assert.equal(isAclAuthorized(inlineOptAcl, 'disk-caller', 'interrupt', 'worker-1'), false);

    // Inline INTERCOM_MCP_ACL env bypasses disk cache
    const prevEnv = process.env.INTERCOM_MCP_ACL;
    t.after(() => {
      if (prevEnv === undefined) delete process.env.INTERCOM_MCP_ACL;
      else process.env.INTERCOM_MCP_ACL = prevEnv;
    });
    process.env.INTERCOM_MCP_ACL = JSON.stringify({
      rules: [{ caller: 'inline-env', actions: ['interrupt'], targets: ['worker-8'] }]
    });
    const inlineEnvAcl = await loadMcpAclAsync({ meshDir, auditLogger: () => {} });
    assert.equal(isAclAuthorized(inlineEnvAcl, 'inline-env', 'interrupt', 'worker-8'), true);
    assert.equal(isAclAuthorized(inlineEnvAcl, 'disk-caller', 'interrupt', 'worker-1'), false);
  });
});

describe('Deduplicated async interrupt ACL authorization & zero sync calls on HTTP hot paths', () => {
  test('POST /api/intercom/send interrupt authorizes once asynchronously with zero fs.*Sync calls on warm requests', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'hotpath-http-send-');
    clearMcpAclCache();
    t.after(() => clearMcpAclCache());

    const aclPath = path.join(meshDir, 'mcp-acl.json');
    writeMcpAclFile(aclPath, {
      rules: [{ caller: 'supervisor', actions: ['interrupt'], targets: ['worker-a'] }]
    });

    const masterToken = 'm'.repeat(64);
    const daemon = new IntercomDaemon({ port: 0, authToken: masterToken });
    await daemon.start();
    const port = daemon.server.address().port;
    t.after(async () => {
      await closeServer(daemon.server);
    });

    const supToken = issueScopedToken(masterToken, { scope: 'agent', agent: 'supervisor', ttlSeconds: 600 }).token;
    const rogueToken = issueScopedToken(masterToken, { scope: 'agent', agent: 'rogue', ttlSeconds: 600 }).token;

    // Warm up inbox dir + ACL cache
    const warmRes = await httpJsonRequest({
      port,
      method: 'POST',
      reqPath: '/api/intercom/send',
      token: supToken,
      body: { recipient: 'worker-a', type: 'interrupt', message: 'warmup' }
    });
    assert.equal(warmRes.statusCode, 200);

    // Count loadMcpAclAsync calls across router.js -> daemon.handleSend
    let aclCalls = 0;
    const origLoadAsync = mcpServer.loadMcpAclAsync;
    mcpServer.loadMcpAclAsync = function (...args) {
      aclCalls++;
      return origLoadAsync.apply(this, args);
    };
    t.after(() => { mcpServer.loadMcpAclAsync = origLoadAsync; });

    const { result: res, calls: syncCalls } = await traceSyncFsCalls(() =>
      httpJsonRequest({
        port,
        method: 'POST',
        reqPath: '/api/intercom/send',
        token: supToken,
        body: { recipient: 'worker-a', type: 'interrupt', message: 'urgent hotpath' }
      })
    );

    assert.equal(res.statusCode, 200);
    assert.equal(aclCalls, 1, `Expected loadMcpAclAsync to be called once per request, got ${aclCalls}`);
    assert.equal(syncCalls.length, 0, `Expected zero fs.*Sync calls on warm interrupt send, got: ${JSON.stringify(syncCalls)}`);

    // Unauthorized agent still rejected with 403
    aclCalls = 0;
    const deniedRes = await httpJsonRequest({
      port,
      method: 'POST',
      reqPath: '/api/intercom/send',
      token: rogueToken,
      body: { recipient: 'worker-a', type: 'interrupt', message: 'blocked' }
    });
    assert.equal(deniedRes.statusCode, 403);
    assert.equal(aclCalls, 1);

    // POST /api/intercom/interrupt also deduplicates ACL authorization across router.js -> daemon.handleInterrupt
    aclCalls = 0;
    const intRes = await httpJsonRequest({
      port,
      method: 'POST',
      reqPath: '/api/intercom/interrupt',
      token: supToken,
      body: { agent: 'worker-a', reason: 'wake hotpath', options: { mode: 'mesh' } }
    });
    assert.equal(intRes.statusCode, 200);
    assert.equal(aclCalls, 1, `Expected loadMcpAclAsync to be called once on /api/intercom/interrupt, got ${aclCalls}`);

    aclCalls = 0;
    const deniedIntRes = await httpJsonRequest({
      port,
      method: 'POST',
      reqPath: '/api/intercom/interrupt',
      token: rogueToken,
      body: { agent: 'worker-a', reason: 'blocked wake', options: { mode: 'mesh' } }
    });
    assert.equal(deniedIntRes.statusCode, 403);
    assert.equal(aclCalls, 1);
  });

  test('direct daemon.handleSend and daemon.handleInterrupt still enforce ACL authorization and reject unauthorized agents with 403', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'hotpath-daemon-direct-');
    clearMcpAclCache();
    t.after(() => clearMcpAclCache());

    const aclPath = path.join(meshDir, 'mcp-acl.json');
    writeMcpAclFile(aclPath, {
      rules: [{ caller: 'supervisor', actions: ['interrupt'], targets: ['worker-b'] }]
    });

    const daemon = new IntercomDaemon({ port: 0, authToken: 'd'.repeat(64) });
    const unauthorizedPrincipal = { role: 'agent', agent: 'rogue' };
    const authorizedPrincipal = { role: 'agent', agent: 'supervisor' };

    // Direct daemon.handleSend: unauthorized rejected with 403
    await assert.rejects(
      () => daemon.handleSend(
        { sender: 'rogue', recipient: 'worker-b', type: 'interrupt', message: 'direct-unauth' },
        unauthorizedPrincipal
      ),
      (err) => err && err.statusCode === 403 && /not authorized to interrupt/.test(err.message)
    );

    // Direct daemon.handleSend: authorized succeeds
    const okSend = await daemon.handleSend(
      { sender: 'supervisor', recipient: 'worker-b', type: 'interrupt', message: 'direct-ok' },
      authorizedPrincipal
    );
    assert.ok(
      okSend.status === 'DELIVERED_SAFE_PATH' || okSend.status === 'DELIVERED_FAST_PATH',
      `Unexpected status: ${okSend.status}`
    );

    // Direct daemon.handleInterrupt: unauthorized rejected with 403
    await assert.rejects(
      () => daemon.handleInterrupt(
        { agent: 'worker-b', reason: 'direct-unauth-interrupt' },
        unauthorizedPrincipal
      ),
      (err) => err && err.statusCode === 403 && /not authorized to interrupt/.test(err.message)
    );
  });
});

describe('Async mesh ackMessage and clearInbox execute zero fs.*Sync calls', () => {
  test('ackMessage and clearInbox run with zero fs.*Sync calls on existing and missing inboxes', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'hotpath-mesh-ack-clear-');
    const agent = 'mesh-async-worker';

    const written = await writeMessage(agent, {
      sender: 'tester',
      recipient: agent,
      type: 'task_dispatch',
      payload: { message: 'ack me async' }
    }, { meshDir });

    const ackTrace = await traceSyncFsCalls(() =>
      ackMessage(agent, written.messageId, { meshDir })
    );
    assert.equal(ackTrace.result, true);
    assert.equal(ackTrace.calls.length, 0, `Expected zero fs.*Sync calls in ackMessage, got: ${JSON.stringify(ackTrace.calls)}`);

    // Missing inbox ackMessage should return false cleanly with zero sync calls
    const missingAckTrace = await traceSyncFsCalls(() =>
      ackMessage('never-created-agent', 'nonexistent-id', { meshDir })
    );
    assert.equal(missingAckTrace.result, false);
    assert.equal(missingAckTrace.calls.length, 0, `Expected zero fs.*Sync calls in missing ackMessage, got: ${JSON.stringify(missingAckTrace.calls)}`);

    // Write another message and clearInbox with zero sync calls
    await writeMessage(agent, {
      sender: 'tester',
      recipient: agent,
      type: 'task_dispatch',
      payload: { message: 'clear me async' }
    }, { meshDir });

    const clearTrace = await traceSyncFsCalls(() =>
      clearInbox(agent, { meshDir })
    );
    assert.equal(clearTrace.result, 1);
    assert.equal(clearTrace.calls.length, 0, `Expected zero fs.*Sync calls in clearInbox, got: ${JSON.stringify(clearTrace.calls)}`);

    // Missing inbox clearInbox returns 0 cleanly with zero sync calls
    const missingClearTrace = await traceSyncFsCalls(() =>
      clearInbox('never-created-clear-agent', { meshDir })
    );
    assert.equal(missingClearTrace.result, 0);
    assert.equal(missingClearTrace.calls.length, 0, `Expected zero fs.*Sync calls in missing clearInbox, got: ${JSON.stringify(missingClearTrace.calls)}`);
  });
});

describe('PiIntercomClient.handleMessage async FIFO persistence queue', () => {
  test('persists inbound frames with zero fs.*Sync calls, preserves strict FIFO order under variable latency, and sends ack after persistence', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'hotpath-pi-fifo-');
    const token = 'pi-fifo-secret-token';

    // 1. Real async persistence with zero fs.*Sync calls
    const realAcks = [];
    const realClient = new PiIntercomClient({
      name: 'antigravity-async',
      meshDir,
      brokerToken: token,
      logger: () => {}
    });
    t.after(() => realClient.disconnect());
    realClient.sendMessage = (to, text, replyTo) => {
      realAcks.push({ to, text, replyTo });
      return 'ack-id';
    };
    realClient.handleMessage(realClient._signFrame({
      type: 'sessions',
      sessions: [{ id: 'sess-1', name: 'pi-peer', model: 'pi' }]
    }));

    const signPeerFrame = (frame) => ({
      ...frame,
      auth: { token, hmac: computeFrameHmac(token, frame) }
    });

    const syncTrace = await traceSyncFsCalls(async () => {
      for (let i = 1; i <= 5; i++) {
        const frame = signPeerFrame({
          type: 'message',
          from: { id: 'sess-1', name: 'pi-peer' },
          message: { id: `msg-${i}`, content: { text: `task-${i}` } }
        });
        assert.equal(realClient.handleMessage(frame), true);
      }
      await realClient.flushInboundQueue();
    });

    assert.equal(
      syncTrace.calls.length,
      0,
      `Expected zero fs.*Sync calls during PiIntercomClient.handleMessage, got: ${JSON.stringify(syncTrace.calls)}`
    );
    assert.deepEqual(realAcks.map((a) => a.replyTo), ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']);
    const persisted = await readInboxAsync('antigravity-async', { meshDir });
    assert.equal(persisted.length, 5);

    // 2. Strict FIFO ordering & ack-after-persist under inverted async write latencies + error isolation
    const timeline = [];
    const delays = { 'first': 40, 'second-fail': 5, 'third': 1 };
    const errorLogs = [];
    let unhandledCount = 0;
    const onUnhandled = () => { unhandledCount++; };
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const orderedClient = new PiIntercomClient({
      name: 'antigravity-ordered',
      meshDir,
      brokerToken: token,
      logger: (...args) => errorLogs.push(args.join(' ')),
      writeMessage: async (_recipient, envelope) => {
        const msg = envelope.payload.message;
        timeline.push(`write:start:${msg}`);
        await new Promise((r) => setTimeout(r, delays[msg] || 0));
        if (msg === 'second-fail') {
          timeline.push(`write:fail:${msg}`);
          throw new Error('simulated disk full');
        }
        timeline.push(`write:done:${msg}`);
        return { messageId: envelope.id };
      }
    });
    t.after(() => orderedClient.disconnect());
    orderedClient.sendMessage = (_to, _text, replyTo) => {
      timeline.push(`ack:${replyTo}`);
      return 'ack-id';
    };
    orderedClient.handleMessage(orderedClient._signFrame({
      type: 'sessions',
      sessions: [{ id: 'sess-2', name: 'pi-peer', model: 'pi' }]
    }));

    for (const [id, text] of [['m1', 'first'], ['m2', 'second-fail'], ['m3', 'third']]) {
      assert.equal(orderedClient.handleMessage(signPeerFrame({
        type: 'message',
        from: { id: 'sess-2', name: 'pi-peer' },
        message: { id, content: { text } }
      })), true);
    }

    await orderedClient.flushInboundQueue();
    await new Promise((r) => setImmediate(r));

    assert.deepEqual(timeline, [
      'write:start:first',
      'write:done:first',
      'ack:m1',
      'write:start:second-fail',
      'write:fail:second-fail',
      'write:start:third',
      'write:done:third',
      'ack:m3'
    ]);
    assert.equal(unhandledCount, 0, 'Persistence error must not cause unhandledRejection');
    assert.ok(
      errorLogs.some((line) => line.includes('simulated disk full')),
      'Persistence error should be logged cleanly'
    );
  });
});
