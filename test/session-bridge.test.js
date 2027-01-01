const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { writeInbox, SecurityError, getInboxFile } = require('../src/core/mesh');
const {
  startSessionBridge,
  sanitizeName,
  trackProcessedId,
  matchesSessionScope
} = require('../src/bridges/session-bridge');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('startSessionBridge function exists and exports correctly', () => {
  assert.strictEqual(typeof startSessionBridge, 'function');
  assert.strictEqual(typeof sanitizeName, 'function');
});

test('session-bridge sanitizeName cleans input and prevents path traversal', () => {
  assert.strictEqual(sanitizeName('cli-agent'), 'cli-agent');
  assert.strictEqual(sanitizeName('Agent_123'), 'agent_123');
  assert.strictEqual(sanitizeName('../../etc/passwd'), 'passwd');
  assert.strictEqual(sanitizeName('../foo/bar'), 'bar');
  assert.strictEqual(sanitizeName('..\\..\\windows\\system32'), 'system32');
  assert.strictEqual(sanitizeName('../../', 'fallback'), 'fallback');
  assert.strictEqual(sanitizeName('..', 'fallback'), 'fallback');
  assert.strictEqual(sanitizeName('/', 'fallback'), 'fallback');
  assert.strictEqual(sanitizeName('agent;rm -rf /'), 'agentrm-rf');
});

test('session bridge spawns process with shell set to false', (t) => {
  withIsolatedMeshEnv(t, 'intercom-sbridge-shell-');
  let capturedOptions = null;
  const originalSpawn = childProcess.spawn;
  const originalExit = process.exit;

  process.exit = () => {};

  let fakeChild = null;
  childProcess.spawn = (command, args, options) => {
    capturedOptions = options;
    fakeChild = new (require('events').EventEmitter)();
    fakeChild.stdin = { write: () => {} };
    fakeChild.unref = () => {};
    return fakeChild;
  };

  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevApiToken = process.env.INTERCOM_API_TOKEN;
  const prevLdPreload = process.env.LD_PRELOAD;
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.INTERCOM_API_TOKEN = 'admin-secret-token';
  process.env.LD_PRELOAD = '/tmp/libevil.so';

  try {
    delete require.cache[require.resolve('../src/bridges/session-bridge')];
    const { startSessionBridge: freshStart } = require('../src/bridges/session-bridge');
    freshStart('test-agent', 's-test123', 'node', ['-v'], { allowedCommands: ['node'] });
    assert.ok(capturedOptions, 'spawn should have been called');
    assert.strictEqual(capturedOptions.shell, false, 'shell option should be false to prevent command injection');
    assert.ok(capturedOptions.env, 'spawn should receive an explicit sanitized env object');
    assert.strictEqual(Object.getPrototypeOf(capturedOptions.env), null);
    assert.strictEqual(capturedOptions.env.NODE_OPTIONS, undefined);
    assert.strictEqual(capturedOptions.env.INTERCOM_API_TOKEN, undefined);
    assert.strictEqual(capturedOptions.env.LD_PRELOAD, undefined);
  } finally {
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevApiToken === undefined) delete process.env.INTERCOM_API_TOKEN; else process.env.INTERCOM_API_TOKEN = prevApiToken;
    if (prevLdPreload === undefined) delete process.env.LD_PRELOAD; else process.env.LD_PRELOAD = prevLdPreload;
    if (fakeChild) fakeChild.emit('close', 0);
    childProcess.spawn = originalSpawn;
    process.exit = originalExit;
    process.stdin.pause();
  }
});

test('session-bridge CLI spawns command and routes inbox messages to child stdin', async (t) => {
  const { root, meshDir, env } = withIsolatedMeshEnv(t, 'intercom-sbridge-cli-');
  const agent = 'test-sbridge-' + Date.now();
  const session = 'sess-' + Math.random().toString(36).substring(2, 8);
  const fullTag = `${agent}#${session}`;

  const helperScript = path.join(root, `dummy_cli_${Date.now()}.js`);
  fs.writeFileSync(
    helperScript,
    [
      'const readline = require("readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'let count = 0;',
      'const timer = setTimeout(() => process.exit(1), 6000);',
      'rl.on("line", (line) => {',
      '  console.log("RECVD:" + line.trim());',
      '  count++;',
      '  if (count >= 2) { clearTimeout(timer); rl.close(); process.exit(0); }',
      '});'
    ].join('\n')
  );

  const bridgeProcess = spawn('node', [
    path.join(__dirname, '../src/bridges/session-bridge.js'),
    '--agent', agent,
    '--session', session,
    '--',
    'node', helperScript
  ], { env: { ...env, INTERCOM_ALLOWED_BRIDGE_COMMANDS: 'node' } });

  let stdout = '';
  let injected = false;
  bridgeProcess.stdout.on('data', (d) => {
    stdout += d.toString();
    if (!injected && stdout.includes('GLOBAL INTERCOM SESSION BRIDGE ACTIVE')) {
      injected = true;
      writeInbox(fullTag, [{ id: 'sb-1', from: 'master', to: fullTag, message: 'do session task', read: false }]);
      writeInbox(agent, [{ id: 'sb-2', from: 'master', to: agent, message: 'do general task', read: false }]);
    }
  });

  await new Promise((resolve, reject) => {
    bridgeProcess.on('error', reject);
    bridgeProcess.on('close', (code) => {
      try {
        assert.strictEqual(code, 0);
        assert.match(stdout, /INJECTING TASK FROM MASTER/);
        assert.match(stdout, /RECVD:do session task/);
        assert.match(stdout, /RECVD:do general task/);

        const { readInboxSync } = require('../src/core/mesh');
        assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}-${session}.json`)), false);
        assert.strictEqual(readInboxSync(`${agent}-${session}`, { meshDir }).filter(m => !m.read).length, 0);

        assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}.json`)), false);
        assert.strictEqual(readInboxSync(agent, { meshDir }).filter(m => !m.read).length, 0);

        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
});

test('session-bridge persists general-inbox read=true even when child exits immediately after one line', async (t) => {
  const { root, meshDir, env } = withIsolatedMeshEnv(t, 'intercom-sbridge-race-');
  const agent = 'test-sbridge-race-' + Date.now();
  const session = 'sess-' + Math.random().toString(36).substring(2, 8);

  const helperScript = path.join(root, `immediate_exit_${Date.now()}.js`);
  fs.writeFileSync(
    helperScript,
    [
      'const readline = require("readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const timer = setTimeout(() => process.exit(1), 6000);',
      'rl.on("line", (line) => {',
      '  console.log("FAST_RECVD:" + line.trim());',
      '  clearTimeout(timer); rl.close(); process.exit(0);',
      '});'
    ].join('\n')
  );

  const bridgeProcess = spawn('node', [
    path.join(__dirname, '../src/bridges/session-bridge.js'),
    '--agent', agent,
    '--session', session,
    '--',
    'node', helperScript
  ], { env: { ...env, INTERCOM_ALLOWED_BRIDGE_COMMANDS: 'node' } });

  let stdout = '';
  let injected = false;
  bridgeProcess.stdout.on('data', (d) => {
    stdout += d.toString();
    if (!injected && stdout.includes('GLOBAL INTERCOM SESSION BRIDGE ACTIVE')) {
      injected = true;
      writeInbox(agent, [{ id: 'sb-fast-1', from: 'master', to: agent, message: 'single general task', read: false }]);
    }
  });

  await new Promise((resolve, reject) => {
    bridgeProcess.on('error', reject);
    bridgeProcess.on('close', (code) => {
      try {
        assert.strictEqual(code, 0);
        assert.match(stdout, /FAST_RECVD:single general task/);

        const { readInboxSync } = require('../src/core/mesh');
        assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}.json`)), false);
        assert.strictEqual(readInboxSync(agent, { meshDir }).filter(m => !m.read).length, 0);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
});

test('trackProcessedId evicts oldest ID once set reaches 2,000 entries', () => {
  const set = new Set();
  trackProcessedId(set, '');
  trackProcessedId(set, null);
  assert.strictEqual(set.size, 0);

  for (let i = 0; i < 2000; i++) {
    trackProcessedId(set, `id-${i}`);
  }
  assert.strictEqual(set.size, 2000);
  // Duplicate insert should not evict
  trackProcessedId(set, 'id-10');
  assert.strictEqual(set.size, 2000);
  assert.strictEqual(set.has('id-0'), true);

  // 2001st distinct ID evicts oldest ('id-0')
  trackProcessedId(set, 'id-2000');
  assert.strictEqual(set.size, 2000);
  assert.strictEqual(set.has('id-0'), false);
  assert.strictEqual(set.has('id-1'), true);
  assert.strictEqual(set.has('id-2000'), true);
});

test('matchesSessionScope handles metadata sessionId, to/recipient # tags, and non-object input', () => {
  assert.strictEqual(matchesSessionScope(null, 'worker', 's1', 'worker#s1'), false);
  assert.strictEqual(matchesSessionScope('str', 'worker', 's1', 'worker#s1'), false);

  // metadata.sessionId / targetSession
  assert.strictEqual(matchesSessionScope({ metadata: { sessionId: 's1' } }, 'worker', 's1', 'worker#s1'), true);
  assert.strictEqual(matchesSessionScope({ metadata: { targetSession: 's2' } }, 'worker', 's1', 'worker#s1'), false);

  // to with '#' tag
  assert.strictEqual(matchesSessionScope({ to: 'worker#s1' }, 'worker', 's1', 'worker#s1'), true);
  assert.strictEqual(matchesSessionScope({ to: 'worker#s2' }, 'worker', 's1', 'worker#s1'), false);

  // recipient with '#' tag
  assert.strictEqual(matchesSessionScope({ recipient: 'worker#s1' }, 'worker', 's1', 'worker#s1'), true);
  assert.strictEqual(matchesSessionScope({ recipient: 'worker#s2' }, 'worker', 's1', 'worker#s1'), false);

  // Unscoped message matches
  assert.strictEqual(matchesSessionScope({ to: 'worker', recipient: 'worker' }, 'worker', 's1', 'worker#s1'), true);
});

test('interval polling symlink SecurityError shuts down child cleanly, invokes onError once, and raises no unhandled rejection', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-sym-interval-');
  const agent = 'sym-agent';
  const session = 's1';
  const outsideFile = path.join(root, 'outside.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'ext-1', sender: 'master', message: 'hi' }), 'utf8');

  // Create symlinked discrete inbox directory for session target
  const inboxDir = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.symlinkSync(outsideFile, path.join(inboxDir, `${agent}-${session}`));

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let errorCalls = [];
  let killSignals = [];
  const EventEmitter = require('events');
  const originalSpawn = childProcess.spawn;
  let fakeChild = null;
  childProcess.spawn = () => {
    fakeChild = new EventEmitter();
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.write = () => true;
    fakeChild.kill = (sig) => { killSignals.push(sig); };
    return fakeChild;
  };
  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge: freshStart } = require('../src/bridges/session-bridge');

  const errorPromise = new Promise((resolve) => {
    const bridge = freshStart(agent, session, 'node', ['-v'], {
      allowedCommands: ['node'],
      meshDir,
      pollIntervalMs: 20,
      onError: (err) => {
        errorCalls.push(err);
        resolve(bridge);
      }
    });
  });

  const bridge = await errorPromise;
  assert.deepStrictEqual(killSignals, ['SIGTERM']);
  // Also emit child error afterwards to verify onError deduplication
  fakeChild.emit('error', new Error('secondary child error'));
  await new Promise((r) => setTimeout(r, 40));
  bridge.stop();

  assert.strictEqual(unhandled.length, 0, 'Must not trigger unhandledRejection');
  assert.strictEqual(errorCalls.length, 1, 'options.onError must be invoked at most once');
  assert.ok(errorCalls[0] instanceof SecurityError, `Expected SecurityError, got ${errorCalls[0]}`);
});

test('broken symlink in legacy inbox path triggers SecurityError via async lstat during interval polling', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-broken-sym-');
  const agent = 'broken-sym-agent';
  const session = 's2';

  // Broken symlink pointing to a non-existent file in session legacy inbox path
  const sessionLegacyPath = getInboxFile(`${agent}#${session}`, meshDir);
  fs.symlinkSync(path.join(root, 'does-not-exist.json'), sessionLegacyPath);

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const EventEmitter = require('events');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    const fakeChild = new EventEmitter();
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.write = () => true;
    fakeChild.kill = () => {};
    return fakeChild;
  };
  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge: freshStart } = require('../src/bridges/session-bridge');

  const receivedErr = await new Promise((resolve) => {
    freshStart(agent, session, 'node', ['-v'], {
      allowedCommands: ['node'],
      meshDir,
      pollIntervalMs: 20,
      onError: (err) => resolve(err)
    });
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(unhandled.length, 0, 'Must not trigger unhandledRejection');
  assert.ok(receivedErr instanceof SecurityError, `Expected SecurityError for broken symlink, got ${receivedErr}`);
});

test('child.on("close") settles rejecting activePollPromise without unhandled rejection while pollOnce still rejects', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-close-reject-');
  const agent = 'close-sym-agent';
  const session = 's3';

  const inboxDir = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  const outsideFile = path.join(root, 'outside-close.json');
  fs.writeFileSync(outsideFile, '{}', 'utf8');
  fs.symlinkSync(outsideFile, path.join(inboxDir, `${agent}-${session}`));

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const EventEmitter = require('events');
  const originalSpawn = childProcess.spawn;
  let fakeChild = null;
  childProcess.spawn = () => {
    fakeChild = new EventEmitter();
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.write = () => true;
    fakeChild.kill = () => {};
    return fakeChild;
  };
  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge: freshStart } = require('../src/bridges/session-bridge');

  let closeCode = null;
  let pollPromise = null;
  const closeDone = new Promise((resolve) => {
    const bridge = freshStart(agent, session, 'node', ['-v'], {
      allowedCommands: ['node'],
      meshDir,
      pollIntervalMs: 60000,
      onClose: (code) => {
        closeCode = code;
        resolve();
      }
    });

    pollPromise = bridge.pollOnce();
    // Immediately emit child close while activePollPromise is in flight
    fakeChild.emit('close', 0);
  });

  await assert.rejects(pollPromise, (err) => err instanceof SecurityError);
  await closeDone;
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(closeCode, 0);
  assert.strictEqual(unhandled.length, 0, 'child.on("close") must not leave unhandled rejection');
});

test('session-bridge handles markLegacyIdsRead, session & general legacy fallback loops, stdin/child errors, and safeWriteStdin rejections', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-legacy-unit-');
  const agent = 'legacy-worker';
  const session = 's4';
  const fullTag = `${agent}#${session}`;

  const sessionLegacyPath = getInboxFile(fullTag, meshDir);
  const generalLegacyPath = getInboxFile(agent, meshDir);

  fs.writeFileSync(sessionLegacyPath, JSON.stringify([
    { id: 'leg-ack-via-discrete', from: 'master', to: fullTag, message: 'already delivered via discrete', read: false },
    { id: 'leg-sess-1', from: 'master', to: fullTag, message: 'session legacy msg', read: false },
    { id: 'leg-sess-untrusted', from: 'rogue', to: fullTag, message: 'should reject', read: false },
    { id: 'leg-sess-bad-ctrl', from: 'master', to: fullTag, message: 'bad\x00payload', read: false }
  ], null, 2), 'utf8');

  fs.writeFileSync(generalLegacyPath, JSON.stringify([
    { id: 'leg-gen-1', from: 'master', to: agent, message: 'general legacy msg', read: false },
    { id: 'leg-gen-dup', from: 'master', to: agent, message: 'duplicate id', read: false },
    { id: 'leg-gen-other', from: 'master', to: `${agent}#other`, message: 'wrong session', read: false },
    { id: 'leg-gen-untrusted', from: 'rogue', to: agent, message: 'should reject', read: false },
    { id: 'leg-gen-bad-ctrl', from: 'master', to: agent, message: 'bad\x00gen', read: false }
  ], null, 2), 'utf8');

  const EventEmitter = require('events');
  const meshMod = require('../src/core/mesh');
  const origReadInboxAsync = meshMod.readInboxAsync;
  const origAckMessage = meshMod.ackMessage;
  const originalSpawn = childProcess.spawn;

  let discreteCallCount = 0;
  meshMod.readInboxAsync = async (target) => {
    discreteCallCount++;
    if (discreteCallCount === 1 && target === `${agent}-${session}`) {
      return [
        { id: 'leg-ack-via-discrete', from: 'master', to: fullTag, message: 'discrete msg triggering markLegacyIdsRead', read: false },
        { id: 'leg-gen-dup', from: 'master', to: fullTag, message: 'dup discrete msg', read: false }
      ];
    }
    return [];
  };
  meshMod.ackMessage = async () => false;

  const writtenLines = [];
  let failWrite = false;
  let fakeChild = null;
  childProcess.spawn = () => {
    fakeChild = new EventEmitter();
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.writable = true;
    fakeChild.stdin.destroyed = false;
    fakeChild.stdin.write = (chunk) => {
      if (failWrite) throw new Error('write boom');
      writtenLines.push(chunk);
      return true;
    };
    fakeChild.kill = () => {};
    return fakeChild;
  };
  t.after(() => {
    meshMod.readInboxAsync = origReadInboxAsync;
    meshMod.ackMessage = origAckMessage;
    childProcess.spawn = originalSpawn;
    delete require.cache[require.resolve('../src/bridges/session-bridge')];
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge: freshStart } = require('../src/bridges/session-bridge');

  const bridge = freshStart(agent, session, 'node', ['-v'], {
    allowedCommands: ['node'],
    trustedSenders: ['master'],
    meshDir,
    pollIntervalMs: 60000
  });
  t.after(() => bridge.stop());

  // Trigger stdin errors (both EPIPE and non-EPIPE)
  fakeChild.stdin.emit('error', Object.assign(new Error('epipe'), { code: 'EPIPE' }));
  fakeChild.stdin.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));

  await bridge.pollOnce();

  // Verify discrete + legacy messages were delivered & marked read in both files
  assert.ok(writtenLines.some((l) => l.includes('discrete msg triggering markLegacyIdsRead')));
  assert.ok(writtenLines.some((l) => l.includes('session legacy msg')));
  assert.ok(writtenLines.some((l) => l.includes('general legacy msg')));
  assert.ok(!writtenLines.some((l) => l.includes('wrong session')));
  assert.ok(!writtenLines.some((l) => l.includes('should reject')));

  const updatedSess = JSON.parse(fs.readFileSync(sessionLegacyPath, 'utf8'));
  assert.strictEqual(updatedSess.find((m) => m.id === 'leg-ack-via-discrete').read, true, 'markLegacyIdsRead must mark read=true');
  assert.strictEqual(updatedSess.find((m) => m.id === 'leg-sess-1').read, true);
  assert.strictEqual(updatedSess.find((m) => m.id === 'leg-sess-untrusted').read, false);

  const updatedGen = JSON.parse(fs.readFileSync(generalLegacyPath, 'utf8'));
  assert.strictEqual(updatedGen.find((m) => m.id === 'leg-gen-1').read, true);
  assert.strictEqual(updatedGen.find((m) => m.id === 'leg-gen-dup').read, true, 'already processed ID in general legacy inbox must be marked read');
  assert.strictEqual(updatedGen.find((m) => m.id === 'leg-gen-other').read, false);

  // Test write failure leaves message unread
  failWrite = true;
  fs.writeFileSync(generalLegacyPath, JSON.stringify([
    { id: 'leg-gen-fail', from: 'master', to: agent, message: 'retry later', read: false }
  ], null, 2), 'utf8');
  await bridge.pollOnce();
  const afterFail = JSON.parse(fs.readFileSync(generalLegacyPath, 'utf8'));
  assert.strictEqual(afterFail[0].read, false);
});

test('session-bridge CLI validates --trusted-senders and exits non-zero on missing or disallowed command', async (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-sbridge-cli-err-');
  const scriptPath = path.join(__dirname, '../src/bridges/session-bridge.js');

  const runCli = (args) => new Promise((resolve) => {
    const proc = spawn('node', [scriptPath, ...args], { env });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => resolve({ code, stderr }));
  });

  // 1. Missing command after --
  const missingCmd = await runCli(['--agent', 'a1', '--session', 's1', '--trusted-senders', 'master,supervisor']);
  assert.strictEqual(missingCmd.code, 1);
  assert.match(missingCmd.stderr, /explicit allowlisted command is required/i);

  // 2. Disallowed command
  const disallowedCmd = await runCli(['--agent', 'a1', '--session', 's1', '--trusted-senders', 'master', '--', 'rm', '-rf', '/']);
  assert.strictEqual(disallowedCmd.code, 1);
  assert.match(disallowedCmd.stderr, /\[Session Bridge\]/);
});

