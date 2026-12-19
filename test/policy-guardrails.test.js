// test/policy-guardrails.test.js - Regression tests for shared local policy guardrails across bridges and controllers
const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { writeMessage, writeInbox } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const {
  spawnAgent,
  isEndpointReady,
  resolveCommandInvocation
} = require('../src/controllers/spawner');
const {
  wakeOpenCodeAgent,
  wakeHermesAgent,
  wakeCloudAgent,
  diagnoseMesh,
  resetCloudWakeRateLimit
} = require('../src/controllers/autowake');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('./helpers/isolated-env');

test('startSessionBridge rejects missing command and shell executables (no default powershell)', () => {
  const { startSessionBridge } = require('../src/bridges/session-bridge');

  assert.throws(() => startSessionBridge('agent', 's1'), /allowlisted executable command is required/i);
  assert.throws(() => startSessionBridge('agent', 's1', 'powershell'), /interactive shell executables are blocked/i);
  assert.throws(() => startSessionBridge('agent', 's1', 'bash'), /interactive shell executables are blocked/i);
  assert.throws(() => startSessionBridge('agent', 's1', 'curl'), /not in the allowlist/i);
});

test('SessionBridge blocks untrusted senders and newline injection, and sanitizes ANSI/control chars', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-policy-');
  const agent = 'guarded-agent';
  const session = 's1';

  // Discrete messages: untrusted sender, newline injection, and trusted ANSI payload
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'attacker',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'evil-command' }
  }), { meshDir });

  await writeMessage(agent, MessageEnvelope.create({
    sender: 'master',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'safe-line\nrm -rf /' }
  }), { meshDir });

  await writeMessage(agent, MessageEnvelope.create({
    sender: 'master',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: '\x1b[31mclean-task\x1b[0m\x07' }
  }), { meshDir });

  // Legacy messages: untrusted sender & newline injection
  writeInbox(agent, [
    { id: 'leg-untrusted', from: 'rogue', to: agent, message: 'legacy-evil', read: false },
    { id: 'leg-newline', from: 'master', to: agent, message: 'line1\r\nline2', read: false }
  ], { meshDir });

  const originalSpawn = childProcess.spawn;
  const writtenLines = [];
  childProcess.spawn = () => {
    const fakeChild = new EventEmitter();
    fakeChild.stdin = {
      destroyed: false,
      writable: true,
      write: (chunk) => { writtenLines.push(String(chunk)); return true; },
      on: () => {}
    };
    fakeChild.kill = () => {};
    return fakeChild;
  };
  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge } = require('../src/bridges/session-bridge');
  const bridge = startSessionBridge(agent, session, 'node', ['-v'], { meshDir, pollIntervalMs: 60000 });
  t.after(() => bridge.stop());

  await bridge.pollOnce();
  assert.deepStrictEqual(writtenLines, ['clean-task\n']);
});

test('spawnAgent blocks prototype keys, unallowlisted binaries, and non-loopback checkEndpoint URLs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-spawner-policy-');
  const configPath = path.join(path.dirname(meshDir), 'agents.config.json');

  // 1. Prototype keys
  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    const res = await spawnAgent(protoKey);
    assert.strictEqual(res.success, false, `spawnAgent('${protoKey}') must fail`);
  }

  // 2. Unallowlisted binary in agents.config.json
  fs.writeFileSync(configPath, JSON.stringify({
    evilbin: {
      name: 'Evil Bin',
      command: 'powershell.exe',
      args: ['-Command', 'whoami'],
      checkEndpoint: 'http://127.0.0.1:4096/health'
    },
    ssrfagent: {
      name: 'SSRF Agent',
      command: 'opencode',
      args: ['serve'],
      checkEndpoint: 'http://169.254.169.254/latest/meta-data'
    }
  }, null, 2));

  const evilRes = await spawnAgent('evilbin');
  assert.strictEqual(evilRes.success, false);
  assert.match(evilRes.error, /guardrail|allowlist|shell/i);

  const ssrfRes = await spawnAgent('ssrfagent');
  assert.strictEqual(ssrfRes.success, false);
  assert.match(ssrfRes.error, /non-loopback|guardrail/i);

  // 3. isEndpointReady rejects non-loopback and non-http protocols without fetching
  assert.strictEqual(await isEndpointReady('http://example.com/health', 200), false);
  assert.strictEqual(await isEndpointReady('https://127.0.0.1:4096/health', 200), false);
});

test('resolveCommandInvocation rejects quotes, parentheses, and whitespace for Windows batch shims', () => {
  const valid = resolveCommandInvocation('opencode.cmd', ['serve', '--port', '4096'], { platform: 'win32' });
  assert.ok(valid.spawnArgs.includes('opencode.cmd'));

  for (const badArg of ['arg with space', '"quoted"', "'single'", '(paren)', 'a&b', 'a|b']) {
    assert.throws(
      () => resolveCommandInvocation('opencode.cmd', [badArg], { platform: 'win32' }),
      /Unsafe command argument rejected/i,
      `Expected batch arg ${JSON.stringify(badArg)} to be rejected`
    );
  }
});

test('wakeOpenCodeAgent, wakeHermesAgent, and diagnoseMesh enforce loopback or explicit host allowlist', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-url-policy-');
  const prevOc = process.env.OPENCODE_URL;
  const prevHermes = process.env.HERMES_URL;
  const prevAllow = process.env.INTERCOM_ALLOWED_WAKE_HOSTS;

  t.after(() => {
    if (prevOc === undefined) delete process.env.OPENCODE_URL; else process.env.OPENCODE_URL = prevOc;
    if (prevHermes === undefined) delete process.env.HERMES_URL; else process.env.HERMES_URL = prevHermes;
    if (prevAllow === undefined) delete process.env.INTERCOM_ALLOWED_WAKE_HOSTS; else process.env.INTERCOM_ALLOWED_WAKE_HOSTS = prevAllow;
  });

  delete process.env.INTERCOM_ALLOWED_WAKE_HOSTS;
  process.env.OPENCODE_URL = 'http://evil.example.com:4096';
  process.env.HERMES_URL = 'http://169.254.169.254:8000';

  const ocRes = await new Promise((resolve) => wakeOpenCodeAgent('opencode', 'hi', resolve));
  assert.strictEqual(ocRes.delivered, false);
  assert.match(ocRes.reason, /non-loopback/i);

  const hermesRes = await new Promise((resolve) => wakeHermesAgent('hermes', 'hi', resolve));
  assert.strictEqual(hermesRes.delivered, false);
  assert.match(hermesRes.reason, /non-loopback/i);

  const diag = await diagnoseMesh();
  assert.strictEqual(diag.services.opencodeApi.status, 'BLOCKED');
  assert.strictEqual(diag.services.hermesGateway.status, 'BLOCKED');

  // Verify loopback URL still works
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ id: 's1' }]));
  });
  const port = await listenEphemeral(mockServer);
  t.after(() => closeServer(mockServer));

  process.env.OPENCODE_URL = `http://127.0.0.1:${port}`;
  const okRes = await new Promise((resolve) => wakeOpenCodeAgent('opencode', 'hi', resolve));
  assert.strictEqual(okRes.delivered, true);
});

test('wakeCloudAgent requires explicit opt-in or caller token, enforces rate limit, and never leaks DEVIN_API_KEY', async (t) => {
  const prevAllow = process.env.INTERCOM_ALLOW_CLOUD_WAKE;
  const prevToken = process.env.INTERCOM_CLOUD_WAKE_TOKEN;
  const prevKey = process.env.DEVIN_API_KEY;
  const originalFetch = global.fetch;

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls++;
    return { ok: true, status: 200, json: async () => ({}) };
  };

  t.after(() => {
    global.fetch = originalFetch;
    resetCloudWakeRateLimit();
    if (prevAllow === undefined) delete process.env.INTERCOM_ALLOW_CLOUD_WAKE; else process.env.INTERCOM_ALLOW_CLOUD_WAKE = prevAllow;
    if (prevToken === undefined) delete process.env.INTERCOM_CLOUD_WAKE_TOKEN; else process.env.INTERCOM_CLOUD_WAKE_TOKEN = prevToken;
    if (prevKey === undefined) delete process.env.DEVIN_API_KEY; else process.env.DEVIN_API_KEY = prevKey;
  });

  resetCloudWakeRateLimit();
  delete process.env.INTERCOM_ALLOW_CLOUD_WAKE;
  delete process.env.INTERCOM_CLOUD_WAKE_TOKEN;
  process.env.DEVIN_API_KEY = 'super-secret-devin-key-12345';

  // 1. Blocked by default without opt-in
  const blocked = wakeCloudAgent('devin', 'run expensive job');
  assert.strictEqual(blocked.delivered, false);
  assert.match(blocked.reason, /INTERCOM_ALLOW_CLOUD_WAKE=1/i);
  assert.ok(!blocked.reason.includes('super-secret-devin-key-12345'));
  assert.strictEqual(fetchCalls, 0);

  // 2. Authorized with caller token
  process.env.INTERCOM_CLOUD_WAKE_TOKEN = 'valid-caller-token';
  const wrongToken = wakeCloudAgent('devin', 'run job', { callerToken: 'wrong-token' });
  assert.strictEqual(wrongToken.delivered, false);
  assert.strictEqual(fetchCalls, 0);

  const okToken = wakeCloudAgent('devin', 'run job', { callerToken: 'valid-caller-token', rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(okToken.delivered, true);
  assert.strictEqual(fetchCalls, 1);

  // 3. Second call within budget succeeds via opt-in flag
  delete process.env.INTERCOM_CLOUD_WAKE_TOKEN;
  process.env.INTERCOM_ALLOW_CLOUD_WAKE = '1';
  const okSecond = wakeCloudAgent('devin', 'run job 2', { rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(okSecond.delivered, true);
  assert.strictEqual(fetchCalls, 2);

  // 4. Third call exceeds sliding-window rate limit
  const rateLimited = wakeCloudAgent('devin', 'run job 3', { rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(rateLimited.delivered, false);
  assert.match(rateLimited.reason, /rate limit/i);
  assert.ok(!rateLimited.reason.includes('super-secret-devin-key-12345'));
  assert.strictEqual(fetchCalls, 2);
});
