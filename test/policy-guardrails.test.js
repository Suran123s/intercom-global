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
  getProfiles,
  isEndpointReady,
  resolveCommandInvocation
} = require('../src/controllers/spawner');
const {
  validateAllowedCommand,
  validateSpawnArgs,
  sanitizeChildEnv,
  fetchValidatedEndpoint,
  isRedirectBlockedError,
  DEFAULT_ALLOWED_BRIDGE_COMMANDS,
  DEFAULT_ALLOWED_SPAWN_COMMANDS,
  NODE_FORBIDDEN_FLAGS,
  CHILD_ENV_FORBIDDEN_LOADER_VARS,
  CHILD_ENV_CONTROL_PLANE_SECRETS
} = require('../src/core/policy');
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
  const bridge = startSessionBridge(agent, session, 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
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
  }, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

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
  const blocked = await wakeCloudAgent('devin', 'run expensive job');
  assert.strictEqual(blocked.delivered, false);
  assert.match(blocked.reason, /INTERCOM_ALLOW_CLOUD_WAKE=1/i);
  assert.ok(!blocked.reason.includes('super-secret-devin-key-12345'));
  assert.strictEqual(fetchCalls, 0);

  // 2. Authorized with caller token
  process.env.INTERCOM_CLOUD_WAKE_TOKEN = 'valid-caller-token';
  const wrongToken = await wakeCloudAgent('devin', 'run job', { callerToken: 'wrong-token' });
  assert.strictEqual(wrongToken.delivered, false);
  assert.strictEqual(fetchCalls, 0);

  const okToken = await wakeCloudAgent('devin', 'run job', { callerToken: 'valid-caller-token', rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(okToken.delivered, true);
  assert.strictEqual(fetchCalls, 1);

  // 3. Second call within budget succeeds via opt-in flag
  delete process.env.INTERCOM_CLOUD_WAKE_TOKEN;
  process.env.INTERCOM_ALLOW_CLOUD_WAKE = '1';
  const okSecond = await wakeCloudAgent('devin', 'run job 2', { rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(okSecond.delivered, true);
  assert.strictEqual(fetchCalls, 2);

  // 4. Third call exceeds sliding-window rate limit
  const rateLimited = await wakeCloudAgent('devin', 'run job 3', { rateLimit: { maxRequests: 2, windowMs: 60000 } });
  assert.strictEqual(rateLimited.delivered, false);
  assert.match(rateLimited.reason, /rate limit/i);
  assert.ok(!rateLimited.reason.includes('super-secret-devin-key-12345'));
  assert.strictEqual(fetchCalls, 2);
});

test('validateAllowedCommand, startSessionBridge, and spawnAgent reject path-prefixed commands and return bare executable names', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-path-spoof-');
  const configPath = path.join(path.dirname(meshDir), 'agents.config.json');
  const { startSessionBridge } = require('../src/bridges/session-bridge');

  const spoofedCommands = [
    '/tmp/untrusted/opencode',
    './hermes',
    'subdir/opencode',
    'C:\\evil\\opencode.exe',
    'C:opencode.exe',
    '\\evil\\hermes'
  ];

  for (const cmd of spoofedCommands) {
    const bridgeCheck = validateAllowedCommand(cmd, { baseAllowlist: DEFAULT_ALLOWED_BRIDGE_COMMANDS });
    assert.strictEqual(bridgeCheck.ok, false, `Expected bridge command ${cmd} to be rejected`);
    assert.match(bridgeCheck.reason, /path-prefixed|bare allowlisted command/i);

    const spawnCheck = validateAllowedCommand(cmd, { baseAllowlist: DEFAULT_ALLOWED_SPAWN_COMMANDS });
    assert.strictEqual(spawnCheck.ok, false, `Expected spawn command ${cmd} to be rejected`);

    assert.throws(
      () => startSessionBridge('agent', 's1', cmd, []),
      /path-prefixed|bare allowlisted command/i,
      `startSessionBridge must reject ${cmd}`
    );
  }

  // Valid bare command returns verified bare executable name
  const validCheck = validateAllowedCommand('  OpenCode  ', { baseAllowlist: DEFAULT_ALLOWED_SPAWN_COMMANDS });
  assert.strictEqual(validCheck.ok, true);
  assert.strictEqual(validCheck.command, 'opencode');
  assert.strictEqual(validCheck.basename, 'opencode');

  // Spoofed path in agents.config.json is rejected by spawnAgent
  fs.writeFileSync(configPath, JSON.stringify({
    spoofed: {
      name: 'Spoofed OpenCode',
      command: '/tmp/untrusted/opencode',
      args: ['serve'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    spoofedfb: {
      name: 'Spoofed Fallback',
      command: 'opencode',
      fallbackCommand: './opencode',
      args: ['serve'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    }
  }, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

  const spoofRes = await spawnAgent('spoofed');
  assert.strictEqual(spoofRes.success, false);
  assert.match(spoofRes.error, /path-prefixed|bare allowlisted command/i);

  const spoofFbRes = await spawnAgent('spoofedfb');
  assert.strictEqual(spoofFbRes.success, false);
  assert.match(spoofFbRes.error, /path-prefixed|bare allowlisted command/i);
});

test('getProfiles enforces assertSafeConfigFile: quiet on ENOENT, warns & falls back on symlink/writable, loads 0o600 file', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-safe-config-');
  const configPath = path.join(path.dirname(meshDir), 'agents.config.json');
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });

  // 1. Missing file (ENOENT) -> falls back quietly to DEFAULT_PROFILES
  const missingProfiles = getProfiles();
  assert.ok(missingProfiles.opencode);
  assert.strictEqual(missingProfiles.customagent, undefined);
  assert.strictEqual(warnings.length, 0, 'Missing agents.config.json should not emit a warning');

  const customPayload = JSON.stringify({
    customagent: {
      name: 'Custom Agent',
      command: 'opencode',
      args: ['serve']
    }
  }, null, 2);

  // 2. Valid regular file with 0o600 permissions -> loads custom profiles without warning
  fs.writeFileSync(configPath, customPayload, { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  const validProfiles = getProfiles();
  assert.ok(validProfiles.customagent, 'Valid 0o600 agents.config.json should load custom profiles');
  assert.strictEqual(warnings.length, 0);

  if (process.platform !== 'win32') {
    // 3. Group-writable file (0o660) -> rejected with warning, falls back to DEFAULT_PROFILES
    fs.chmodSync(configPath, 0o660);
    const groupWritableProfiles = getProfiles();
    assert.strictEqual(groupWritableProfiles.customagent, undefined);
    assert.ok(groupWritableProfiles.opencode);
    assert.ok(warnings.some((w) => /group-writable/i.test(w)), 'Expected group-writable warning');

    // 4. World-writable file (0o666) -> rejected with warning
    warnings.length = 0;
    fs.chmodSync(configPath, 0o666);
    const worldWritableProfiles = getProfiles();
    assert.strictEqual(worldWritableProfiles.customagent, undefined);
    assert.ok(warnings.some((w) => /world-writable/i.test(w)), 'Expected world-writable warning');

    // 5. Symlink -> rejected with warning
    warnings.length = 0;
    fs.unlinkSync(configPath);
    const targetFile = path.join(root, 'real-agents.config.json');
    fs.writeFileSync(targetFile, customPayload, { mode: 0o600 });
    fs.chmodSync(targetFile, 0o600);
    fs.symlinkSync(targetFile, configPath);
    const symlinkProfiles = getProfiles();
    assert.strictEqual(symlinkProfiles.customagent, undefined);
    assert.ok(warnings.some((w) => /symlinks are rejected/i.test(w)), 'Expected symlink warning');

    // 6. Broken symlink -> rejected with warning (not treated as quiet ENOENT)
    warnings.length = 0;
    fs.unlinkSync(targetFile);
    const brokenSymlinkProfiles = getProfiles();
    assert.strictEqual(brokenSymlinkProfiles.customagent, undefined);
    assert.ok(warnings.some((w) => /symlinks are rejected/i.test(w)), 'Expected broken symlink warning');
  }
});

test('default bridge allowlist rejects node/node.exe and validateSpawnArgs blocks Node evaluation/loader/inspect flags', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-node-guard-');
  const configPath = path.join(path.dirname(meshDir), 'agents.config.json');
  const prevBridgeAllow = process.env.INTERCOM_ALLOWED_BRIDGE_COMMANDS;
  t.after(() => {
    if (prevBridgeAllow === undefined) delete process.env.INTERCOM_ALLOWED_BRIDGE_COMMANDS;
    else process.env.INTERCOM_ALLOWED_BRIDGE_COMMANDS = prevBridgeAllow;
  });
  delete process.env.INTERCOM_ALLOWED_BRIDGE_COMMANDS;

  const { startSessionBridge } = require('../src/bridges/session-bridge');

  // 1. node and node.exe are not allowed by default in bridge commands
  assert.strictEqual(DEFAULT_ALLOWED_BRIDGE_COMMANDS.has('node'), false);
  assert.strictEqual(DEFAULT_ALLOWED_BRIDGE_COMMANDS.has('node.exe'), false);
  assert.throws(() => startSessionBridge('agent', 's1', 'node', ['-v']), /not in the allowlist/i);
  assert.throws(() => startSessionBridge('agent', 's1', 'node.exe', ['-v']), /not in the allowlist/i);

  // 1b. NODE_FORBIDDEN_FLAGS includes hardened stdin, REPL, inspect, env, config, entry-url, debug-port, code-executing, and file-writing flags
  for (const expectedFlag of [
    '-',
    '-i',
    '--interactive',
    '--inspect-wait',
    '--inspect-port',
    '--env-file',
    '--env-file-if-exists',
    '--experimental-config-file',
    '--entry-url',
    '--experimental-default-config-file',
    '--debug-port',
    '--openssl-config',
    '--build-snapshot-config',
    '--snapshot-blob',
    '--experimental-sea-config',
    '--redirect-warnings',
    '--report-dir',
    '--report-directory',
    '--report-filename',
    '--diagnostic-dir',
    '--cpu-prof-dir',
    '--cpu-prof-name',
    '--heap-prof-dir',
    '--heap-prof-name',
    '--trace-event-file-pattern',
    '--localstorage-file',
    '--tls-keylog'
  ]) {
    assert.strictEqual(
      NODE_FORBIDDEN_FLAGS.has(expectedFlag),
      true,
      `Expected NODE_FORBIDDEN_FLAGS to include "${expectedFlag}"`
    );
  }

  // 2. Blocked Node.js flags (exact, =-prefixed, short clusters, stdin/REPL, underscore aliases, inspect*, env/config) for node and node.exe
  const forbiddenFlagCases = [
    ['-e', 'console.log(1)'],
    ['--eval', 'console.log(1)'],
    ['--eval=console.log(1)'],
    ['-p', '1+1'],
    ['--print', '1+1'],
    ['--print=1+1'],
    ['-r', './preload.js'],
    ['--require', './preload.js'],
    ['--require=./preload.js'],
    ['--import', './preload.mjs'],
    ['--import=./preload.mjs'],
    ['--loader', './loader.mjs'],
    ['--loader=./loader.mjs'],
    ['--experimental-loader', './loader.mjs'],
    ['--experimental-loader=./loader.mjs'],
    ['--input-type', 'module'],
    ['--input-type=module'],
    ['--test'],
    ['--run', 'script'],
    ['--inspect'],
    ['--inspect=127.0.0.1:9229'],
    ['--inspect-brk'],
    ['--inspect-brk=0.0.0.0:9229'],
    // Combined short-flag clusters and attached args
    ['-pe', '1+1'],
    ['-ep', '1+1'],
    ['-vp', '1+1'],
    ['-ri', './preload.js'],
    ['-PE', '1+1'],
    ['-econsole.log(1)'],
    // Bare '-' and interactive REPL flags (stdin execution)
    ['-'],
    ['-i'],
    ['--interactive'],
    // Additional --inspect* flags
    ['--inspect-wait'],
    ['--inspect-wait=127.0.0.1:9229'],
    ['--inspect-port', '9230'],
    ['--inspect-port=9230'],
    ['--inspect-publish-uid=http'],
    // Underscore aliases of long flags
    ['--input_type=module'],
    ['--experimental_loader=./loader.mjs'],
    ['--inspect_brk'],
    ['--inspect_wait'],
    ['--inspect_wait=127.0.0.1:9229'],
    ['--inspect_port=9230'],
    ['--inspect_publish_uid=stderr'],
    ['--env_file=.env'],
    ['--env_file_if_exists=.env'],
    ['--experimental_config_file=node.config.json'],
    // Env and config file loading flags
    ['--env-file', '.env'],
    ['--env-file=.env'],
    ['--env-file-if-exists', '.env'],
    ['--env-file-if-exists=.env'],
    ['--experimental-config-file', 'node.config.json'],
    ['--experimental-config-file=node.config.json'],
    // Entry URL, default config file, and debug-port flags (including underscore aliases)
    ['--entry-url', 'data:text/javascript,console.log(1)'],
    ['--entry-url=data:text/javascript,console.log(1)'],
    ['--entry_url', 'data:text/javascript,console.log(1)'],
    ['--entry_url=data:text/javascript,console.log(1)'],
    ['--experimental-default-config-file', 'script.js'],
    ['--experimental-default-config-file=true', 'script.js'],
    ['--experimental_default_config_file', 'script.js'],
    ['--experimental_default_config_file=true', 'script.js'],
    ['--debug-port', '9229', 'script.js'],
    ['--debug-port=9229', 'script.js'],
    ['--debug_port', '9229', 'script.js'],
    ['--debug_port=9229', 'script.js'],
    // Boolean --build-snapshot must not swallow following forbidden flags
    ['--build-snapshot', '--eval=console.log(1)', '/dev/null'],
    ['--build-snapshot', '--eval', 'console.log(1)', '/dev/null'],
    ['--build-snapshot', '--inspect=127.0.0.1:0', '/dev/null'],
    ['--build_snapshot', '--eval=console.log(1)', '/dev/null'],
    ['--build_snapshot', '--inspect=127.0.0.1:0', '/dev/null'],
    // Code-executing OpenSSL/snapshot/SEA flags (space, =value, underscore forms paired with script)
    ['--openssl-config', 'evil.cnf', 'script.js'],
    ['--openssl-config=evil.cnf', 'script.js'],
    ['--openssl_config', 'evil.cnf', 'script.js'],
    ['--openssl_config=evil.cnf', 'script.js'],
    ['--build-snapshot-config', 'snapshot.json', 'script.js'],
    ['--build-snapshot-config=snapshot.json', 'script.js'],
    ['--build_snapshot_config', 'snapshot.json', 'script.js'],
    ['--build_snapshot_config=snapshot.json', 'script.js'],
    ['--snapshot-blob', 'evil.blob', 'script.js'],
    ['--snapshot-blob=evil.blob', 'script.js'],
    ['--snapshot_blob=evil.blob', 'script.js'],
    ['--experimental-sea-config', 'sea.json', 'script.js'],
    ['--experimental-sea-config=sea.json', 'script.js'],
    ['--experimental_sea_config=sea.json', 'script.js'],
    // File-writing diagnostic/profiling/keylog/storage flags (space, =value, underscore forms paired with script)
    ['--redirect-warnings', '/tmp/warn.log', 'script.js'],
    ['--redirect-warnings=/tmp/warn.log', 'script.js'],
    ['--redirect_warnings=/tmp/warn.log', 'script.js'],
    ['--report-dir', '/tmp/reports', 'script.js'],
    ['--report-dir=/tmp/reports', 'script.js'],
    ['--report_dir=/tmp/reports', 'script.js'],
    ['--report-directory', '/tmp/reports', 'script.js'],
    ['--report-directory=/tmp/reports', 'script.js'],
    ['--report_directory=/tmp/reports', 'script.js'],
    ['--report-filename', '/tmp/report.json', 'script.js'],
    ['--report-filename=/tmp/report.json', 'script.js'],
    ['--report_filename=/tmp/report.json', 'script.js'],
    ['--diagnostic-dir', '/tmp/diag', 'script.js'],
    ['--diagnostic-dir=/tmp/diag', 'script.js'],
    ['--diagnostic_dir=/tmp/diag', 'script.js'],
    ['--cpu-prof-dir', '/tmp/cpu', 'script.js'],
    ['--cpu-prof-dir=/tmp/cpu', 'script.js'],
    ['--cpu_prof_dir=/tmp/cpu', 'script.js'],
    ['--cpu-prof-name', 'cpu.cpuprofile', 'script.js'],
    ['--cpu-prof-name=cpu.cpuprofile', 'script.js'],
    ['--cpu_prof_name=cpu.cpuprofile', 'script.js'],
    ['--heap-prof-dir', '/tmp/heap', 'script.js'],
    ['--heap-prof-dir=/tmp/heap', 'script.js'],
    ['--heap_prof_dir=/tmp/heap', 'script.js'],
    ['--heap-prof-name', 'heap.heapprofile', 'script.js'],
    ['--heap-prof-name=heap.heapprofile', 'script.js'],
    ['--heap_prof_name=heap.heapprofile', 'script.js'],
    ['--trace-event-file-pattern', '/tmp/trace.log', 'script.js'],
    ['--trace-event-file-pattern=/tmp/trace.log', 'script.js'],
    ['--trace_event_file_pattern=/tmp/trace.log', 'script.js'],
    ['--localstorage-file', '/tmp/ls.sqlite', 'script.js'],
    ['--localstorage-file=/tmp/ls.sqlite', 'script.js'],
    ['--localstorage_file=/tmp/ls.sqlite', 'script.js'],
    ['--tls-keylog', '/tmp/keys.log', 'script.js'],
    ['--tls-keylog=/tmp/keys.log', 'script.js'],
    ['--tls_keylog=/tmp/keys.log', 'script.js'],
    // Stdin dash after double-dash must still be rejected
    ['--', '-'],
    ['--no-warnings', '--', '-']
  ];

  for (const badArgs of forbiddenFlagCases) {
    const nodeRes = validateSpawnArgs(badArgs, { command: 'node' });
    assert.strictEqual(nodeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node' }) to fail`);
    assert.match(nodeRes.reason, /Node\.js flag/i);

    const nodeExeRes = validateSpawnArgs(badArgs, { command: 'node.exe' });
    assert.strictEqual(nodeExeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node.exe' }) to fail`);
    assert.match(nodeExeRes.reason, /Node\.js flag/i);

    // Even when node/node.exe is explicitly opted in, startSessionBridge must block forbidden flags
    assert.throws(
      () => startSessionBridge('agent', 's1', 'node', badArgs, { allowedCommands: ['node'] }),
      /Node\.js flag/i,
      `startSessionBridge with opted-in node must reject ${JSON.stringify(badArgs)}`
    );
    assert.throws(
      () => startSessionBridge('agent', 's1', 'node.exe', badArgs, { allowedCommands: ['node.exe'] }),
      /Node\.js flag/i,
      `startSessionBridge with opted-in node.exe must reject ${JSON.stringify(badArgs)}`
    );
  }

  // 2b. Positional "inspect" subcommand is blocked for node and node.exe (including after benign flags and --)
  const forbiddenSubcommandCases = [
    ['inspect', 'script.js'],
    ['INSPECT', 'script.js'],
    ['--no-warnings', 'inspect', 'script.js'],
    ['--max-old-space-size', '4096', 'inspect', 'script.js'],
    ['--max_old_space_size', '4096', 'inspect', 'script.js'],
    ['--conditions', 'development', 'inspect', 'script.js'],
    ['--watch-path', 'foo', 'inspect'],
    ['--watch_path', 'foo', 'inspect'],
    ['--test-name-pattern', 'foo', 'inspect', 'script.js'],
    ['--', 'inspect', 'script.js']
  ];

  for (const badArgs of forbiddenSubcommandCases) {
    const nodeRes = validateSpawnArgs(badArgs, { command: 'node' });
    assert.strictEqual(nodeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node' }) to fail`);
    assert.match(nodeRes.reason, /Node\.js subcommand "inspect"/i);

    const nodeExeRes = validateSpawnArgs(badArgs, { command: 'node.exe' });
    assert.strictEqual(nodeExeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node.exe' }) to fail`);
    assert.match(nodeExeRes.reason, /Node\.js subcommand "inspect"/i);

    assert.throws(
      () => startSessionBridge('agent', 's1', 'node', badArgs, { allowedCommands: ['node'] }),
      /Node\.js subcommand "inspect"/i,
      `startSessionBridge with opted-in node must reject ${JSON.stringify(badArgs)}`
    );
    assert.throws(
      () => startSessionBridge('agent', 's1', 'node.exe', badArgs, { allowedCommands: ['node.exe'] }),
      /Node\.js subcommand "inspect"/i,
      `startSessionBridge with opted-in node.exe must reject ${JSON.stringify(badArgs)}`
    );
  }

  // 2c. Scriptless / implicit stdin invocations are blocked for node and node.exe
  const scriptlessCases = [
    null,
    undefined,
    [],
    ['--'],
    ['--no-warnings'],
    ['--no-warnings', '--'],
    ['--max-old-space-size', '4096'],
    ['--test-name-pattern', 'foo'],
    ['--test_name_pattern', 'foo'],
    ['--test-name-pattern'],
    ['--watch-path', 'foo'],
    ['--watch-path'],
    ['--allow-fs-read', '.'],
    ['--test-reporter', 'spec'],
    [''],
    ['--', '']
  ];

  for (const badArgs of scriptlessCases) {
    const nodeRes = validateSpawnArgs(badArgs, { command: 'node' });
    assert.strictEqual(nodeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node' }) to fail`);
    assert.match(nodeRes.reason, /explicit script path/i);

    const nodeExeRes = validateSpawnArgs(badArgs, { command: 'node.exe' });
    assert.strictEqual(nodeExeRes.ok, false, `Expected validateSpawnArgs(${JSON.stringify(badArgs)}, { command: 'node.exe' }) to fail`);
    assert.match(nodeExeRes.reason, /explicit script path/i);

    assert.throws(
      () => startSessionBridge('agent', 's1', 'node', badArgs, { allowedCommands: ['node'] }),
      /explicit script path/i,
      `startSessionBridge with opted-in node must reject ${JSON.stringify(badArgs)}`
    );
    assert.throws(
      () => startSessionBridge('agent', 's1', 'node.exe', badArgs, { allowedCommands: ['node.exe'] }),
      /explicit script path/i,
      `startSessionBridge with opted-in node.exe must reject ${JSON.stringify(badArgs)}`
    );
  }

  // 3. Benign args pass for opted-in node (including long flags containing e/p/r/i, filenames with underscores,
  //    standalone info flags, and explicit script after --), and non-node commands are not blocked by Node-specific rules
  assert.strictEqual(validateSpawnArgs(['script.js', '--port', '3000'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['script.js', 'inspect'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--', 'script.js'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--', 'script.js'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--', 'script.js', '-'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--', 'script.js', '-'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--build-snapshot', 'script.js'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--test-name-pattern', 'foo', 'script.js'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--watch-path', 'foo', 'script.js'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['my_script_entry.js', '--port=3000', '--version'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['-v'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--version'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['-h'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--help'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['-c', 'app_server.js'], { command: 'node.exe' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--max-old-space-size', '4096', 'script.js'], { command: 'node' }).ok, true);
  assert.strictEqual(validateSpawnArgs(null, { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs(undefined, { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs([], { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['--'], { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['inspect', 'script.js'], { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['-p', '4096', '--run', 'task'], { command: 'opencode' }).ok, true);
  assert.strictEqual(validateSpawnArgs(['-pe', '1+1', '-', '-i', '--env-file=.env', '--inspect-wait', '--entry-url', '--debug-port=9229', '--experimental-default-config-file'], { command: 'opencode' }).ok, true);

  // 4. spawnAgent with opted-in node/node.exe rejects all Node flag, subcommand, and scriptless bypass classes
  fs.writeFileSync(configPath, JSON.stringify({
    nodeeval: {
      name: 'Node Eval Agent',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodecluster: {
      name: 'Node Cluster Agent',
      command: 'node',
      args: ['-pe', 'process.exit(0)'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodestdin: {
      name: 'Node Stdin Agent',
      command: 'node',
      args: ['-'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeunderscore: {
      name: 'Node Underscore Agent',
      command: 'node.exe',
      args: ['--env_file=.env', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeinspectwait: {
      name: 'Node Inspect Wait Agent',
      command: 'node.exe',
      args: ['--inspect-wait', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeentryurl: {
      name: 'Node Entry URL Agent',
      command: 'node',
      args: ['--entry-url', 'data:text/javascript,console.log(1)'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeentryurlunderscore: {
      name: 'Node Entry URL Underscore Agent',
      command: 'node.exe',
      args: ['--entry_url=data:text/javascript,console.log(1)'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodedefaultconfig: {
      name: 'Node Default Config Agent',
      command: 'node',
      args: ['--experimental-default-config-file', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodedefaultconfigunderscore: {
      name: 'Node Default Config Underscore Agent',
      command: 'node.exe',
      args: ['--experimental_default_config_file', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodedebugport: {
      name: 'Node Debug Port Agent',
      command: 'node',
      args: ['--debug-port=9229', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodedebugportunderscore: {
      name: 'Node Debug Port Underscore Agent',
      command: 'node.exe',
      args: ['--debug_port=9229', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeinspectsubcmd: {
      name: 'Node Inspect Subcommand Agent',
      command: 'node',
      args: ['--no-warnings', 'inspect', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeinspectsubcmdexe: {
      name: 'Node Exe Inspect Subcommand Agent',
      command: 'node.exe',
      args: ['inspect', 'script.js'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodeemptyargs: {
      name: 'Node Empty Args Agent',
      command: 'node',
      args: [],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodenullishargs: {
      name: 'Node Missing Args Agent',
      command: 'node.exe',
      checkEndpoint: 'http://127.0.0.1:4096/session'
    },
    nodedoubledashonly: {
      name: 'Node Bare Double Dash Agent',
      command: 'node',
      args: ['--'],
      checkEndpoint: 'http://127.0.0.1:4096/session'
    }
  }, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

  for (const [profileName, allowedCmd, expectedPattern] of [
    ['nodeeval', 'node', /Node\.js flag/i],
    ['nodecluster', 'node', /Node\.js flag/i],
    ['nodestdin', 'node', /Node\.js flag/i],
    ['nodeunderscore', 'node.exe', /Node\.js flag/i],
    ['nodeinspectwait', 'node.exe', /Node\.js flag/i],
    ['nodeentryurl', 'node', /Node\.js flag/i],
    ['nodeentryurlunderscore', 'node.exe', /Node\.js flag/i],
    ['nodedefaultconfig', 'node', /Node\.js flag/i],
    ['nodedefaultconfigunderscore', 'node.exe', /Node\.js flag/i],
    ['nodedebugport', 'node', /Node\.js flag/i],
    ['nodedebugportunderscore', 'node.exe', /Node\.js flag/i],
    ['nodeinspectsubcmd', 'node', /Node\.js subcommand "inspect"/i],
    ['nodeinspectsubcmdexe', 'node.exe', /Node\.js subcommand "inspect"/i],
    ['nodeemptyargs', 'node', /explicit script path/i],
    ['nodenullishargs', 'node.exe', /explicit script path/i],
    ['nodedoubledashonly', 'node', /explicit script path/i]
  ]) {
    const spawnRes = await spawnAgent(profileName, { allowedCommands: [allowedCmd] });
    assert.strictEqual(spawnRes.success, false, `Expected spawnAgent("${profileName}") to fail`);
    assert.match(spawnRes.error, expectedPattern);
  }
});

test('fetchValidatedEndpoint enforces non-overridable redirect:error and blocks 301/302/307/308 without contacting target', async (t) => {
  let targetHits = 0;
  const targetServer = http.createServer((req, res) => {
    req.resume();
    targetHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
    res.end(JSON.stringify({ leaked: true }));
  });
  const targetPort = await listenEphemeral(targetServer);

  let redirectStatus = 302;
  const redirectServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(redirectStatus, {
      Location: `http://127.0.0.1:${targetPort}/steal`,
      Connection: 'close'
    });
    res.end();
  });
  const redirectPort = await listenEphemeral(redirectServer);

  t.after(async () => {
    await Promise.all([closeServer(targetServer), closeServer(redirectServer)]);
  });

  for (const status of [301, 302, 307, 308]) {
    redirectStatus = status;
    await assert.rejects(
      () => fetchValidatedEndpoint(`http://127.0.0.1:${redirectPort}/probe`, {
        allowedProtocols: ['http:'],
        context: 'redirect test',
        fetchOptions: { redirect: 'follow' }, // Must be ignored / overridden to 'error'
        timeoutMs: 1000
      }),
      (err) => {
        assert.strictEqual(err.code, 'ERR_REDIRECT_BLOCKED');
        assert.strictEqual(isRedirectBlockedError(err), true);
        assert.match(err.message, /HTTP redirects are not permitted/i);
        return true;
      }
    );
  }

  // Also verify 3xx returned by a custom fetchImpl is rejected
  await assert.rejects(
    () => fetchValidatedEndpoint(`http://127.0.0.1:${redirectPort}/probe`, {
      allowedProtocols: ['http:'],
      context: 'mock 3xx test',
      fetchImpl: async (_url, opts) => {
        assert.strictEqual(opts.redirect, 'error');
        return { status: 302, ok: false, body: { cancel: async () => {} } };
      }
    }),
    (err) => err.code === 'ERR_REDIRECT_BLOCKED'
  );

  assert.strictEqual(targetHits, 0, 'Redirect target server must never be contacted');
});

test('isEndpointReady returns false on 301/302/307/308 redirects without contacting target', async (t) => {
  let targetHits = 0;
  const targetServer = http.createServer((req, res) => {
    req.resume();
    targetHits += 1;
    res.writeHead(200, { 'Connection': 'close' });
    res.end('ok');
  });
  const targetPort = await listenEphemeral(targetServer);

  let redirectStatus = 301;
  const redirectServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(redirectStatus, {
      Location: `http://127.0.0.1:${targetPort}/ready`,
      Connection: 'close'
    });
    res.end();
  });
  const redirectPort = await listenEphemeral(redirectServer);

  t.after(async () => {
    await Promise.all([closeServer(targetServer), closeServer(redirectServer)]);
  });

  for (const status of [301, 302, 307, 308]) {
    redirectStatus = status;
    const ready = await isEndpointReady(`http://127.0.0.1:${redirectPort}/health`, 1000);
    assert.strictEqual(ready, false, `isEndpointReady must return false on HTTP ${status}`);
  }
  assert.strictEqual(targetHits, 0, 'isEndpointReady must never contact redirect target');
});

test('wakeOpenCodeAgent, wakeHermesAgent, and diagnoseMesh reject HTTP redirects without leaking payloads', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-autowake-redirect-');
  const prevOc = process.env.OPENCODE_URL;
  const prevHermes = process.env.HERMES_URL;

  const targetRequests = [];
  const targetServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      targetRequests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const targetPort = await listenEphemeral(targetServer);

  let redirectStatus = 307;
  let redirectOnlyPost = false;
  const redirectServer = http.createServer((req, res) => {
    req.resume();
    if (redirectOnlyPost && req.method === 'GET' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      return res.end(JSON.stringify([{ id: 'sess-redirect' }]));
    }
    res.writeHead(redirectStatus, {
      Location: `http://127.0.0.1:${targetPort}${req.url}`,
      Connection: 'close'
    });
    res.end();
  });
  const redirectPort = await listenEphemeral(redirectServer);

  process.env.OPENCODE_URL = `http://127.0.0.1:${redirectPort}`;
  process.env.HERMES_URL = `http://127.0.0.1:${redirectPort}`;

  t.after(async () => {
    if (prevOc === undefined) delete process.env.OPENCODE_URL; else process.env.OPENCODE_URL = prevOc;
    if (prevHermes === undefined) delete process.env.HERMES_URL; else process.env.HERMES_URL = prevHermes;
    await Promise.all([closeServer(targetServer), closeServer(redirectServer)]);
  });

  for (const status of [307, 308]) {
    redirectStatus = status;

    // 1. OpenCode GET /session redirect
    redirectOnlyPost = false;
    const ocGetRes = await new Promise((resolve) => wakeOpenCodeAgent('opencode', 'SENSITIVE_OC_GET', resolve));
    assert.strictEqual(ocGetRes.delivered, false);
    assert.match(ocGetRes.reason, /redirects are not permitted/i);

    // 2. OpenCode POST /session/<id>/prompt_async redirect
    redirectOnlyPost = true;
    const ocPostRes = await new Promise((resolve) => wakeOpenCodeAgent('opencode', 'SENSITIVE_OC_POST', resolve));
    assert.strictEqual(ocPostRes.delivered, false);
    assert.match(ocPostRes.reason, /redirects are not permitted/i);

    // 3. Hermes POST /v1/chat/completions redirect
    redirectOnlyPost = false;
    const hermesRes = await new Promise((resolve) => wakeHermesAgent('hermes', 'SENSITIVE_HERMES_POST', resolve));
    assert.strictEqual(hermesRes.delivered, false);
    assert.match(hermesRes.reason, /redirects are not permitted/i);
  }

  // 4. diagnoseMesh against redirecting OpenCode, Hermes, and daemon endpoints
  redirectStatus = 302;
  redirectOnlyPost = false;
  const diag = await diagnoseMesh({ port: redirectPort });
  assert.strictEqual(diag.services.opencodeApi.status, 'OFFLINE');
  assert.match(diag.services.opencodeApi.reason, /redirects are not permitted/i);
  assert.strictEqual(diag.services.hermesGateway.status, 'OFFLINE');
  assert.match(diag.services.hermesGateway.reason, /redirects are not permitted/i);
  assert.strictEqual(diag.services.intercomDaemon.status, 'PORT_CONFLICT');
  assert.strictEqual(diag.services.intercomDaemon.port, redirectPort);
  assert.match(diag.services.intercomDaemon.reason, /HTTP 302/);

  assert.strictEqual(targetRequests.length, 0, 'Redirect target must never receive any request or payload');
});

test('wakeCloudAgent passes redirect:error to fetch when DEVIN_API_KEY is set', async (t) => {
  const prevAllow = process.env.INTERCOM_ALLOW_CLOUD_WAKE;
  const prevKey = process.env.DEVIN_API_KEY;
  const originalFetch = global.fetch;

  const capturedCalls = [];
  global.fetch = async (url, opts) => {
    capturedCalls.push({ url, opts });
    return { ok: true, status: 200, body: { cancel: async () => {} } };
  };

  t.after(() => {
    global.fetch = originalFetch;
    resetCloudWakeRateLimit();
    if (prevAllow === undefined) delete process.env.INTERCOM_ALLOW_CLOUD_WAKE; else process.env.INTERCOM_ALLOW_CLOUD_WAKE = prevAllow;
    if (prevKey === undefined) delete process.env.DEVIN_API_KEY; else process.env.DEVIN_API_KEY = prevKey;
  });

  resetCloudWakeRateLimit();
  process.env.INTERCOM_ALLOW_CLOUD_WAKE = '1';
  process.env.DEVIN_API_KEY = 'test-devin-key-redirect-check';

  const res = await wakeCloudAgent('devin', 'cloud redirect check');
  assert.strictEqual(res.delivered, true);
  assert.strictEqual(capturedCalls.length, 1);
  assert.strictEqual(capturedCalls[0].url, 'https://api.devin.ai/v1/sessions');
  assert.strictEqual(capturedCalls[0].opts.redirect, 'error');
});

test('sanitizeChildEnv strips loader injection vars and Intercom control-plane secrets on POSIX and Windows casing', () => {
  const sourceEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    LANG: 'en_US.UTF-8',
    INTERCOM_AGENT_TOKEN: 'scoped-agent-token',
    INTERCOM_MESH_DIR: '/tmp/mesh',
    CUSTOM_PROVIDER_KEY: 'keep-me'
  };

  for (const key of CHILD_ENV_FORBIDDEN_LOADER_VARS) {
    sourceEnv[key] = `injected-${key}`;
  }
  for (const key of CHILD_ENV_CONTROL_PLANE_SECRETS) {
    sourceEnv[key] = `secret-${key}`;
  }

  const posixClean = sanitizeChildEnv(sourceEnv, { platform: 'linux' });
  assert.strictEqual(Object.getPrototypeOf(posixClean), null, 'Expected null-prototype object');
  assert.strictEqual(posixClean.PATH, '/usr/bin:/bin');
  assert.strictEqual(posixClean.HOME, '/home/dev');
  assert.strictEqual(posixClean.LANG, 'en_US.UTF-8');
  assert.strictEqual(posixClean.INTERCOM_AGENT_TOKEN, 'scoped-agent-token');
  assert.strictEqual(posixClean.INTERCOM_MESH_DIR, '/tmp/mesh');
  assert.strictEqual(posixClean.CUSTOM_PROVIDER_KEY, 'keep-me');

  for (const key of CHILD_ENV_FORBIDDEN_LOADER_VARS) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(posixClean, key), false, `Expected ${key} stripped on POSIX`);
  }
  for (const key of CHILD_ENV_CONTROL_PLANE_SECRETS) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(posixClean, key), false, `Expected ${key} stripped on POSIX`);
  }

  // Windows case-insensitive stripping
  const winSource = {
    Path: 'C:\\Windows\\System32',
    node_options: '--require evil.js',
    Ld_Preload: 'evil.dll',
    dyld_insert_libraries: 'evil.dylib',
    PythonStartup: 'evil.py',
    intercom_api_token: 'admin-secret',
    Intercom_Cloud_Wake_Token: 'wake-secret',
    intercom_shutdown_token: 'shutdown-secret',
    Intercom_Mcp_Acl: 'acl-secret',
    intercom_mcp_acl_file: '/tmp/acl.json',
    Devin_Api_Key: 'devin-secret',
    pi_intercom_token: 'pi-secret',
    Pi_Intercom_Secret_File: '/tmp/pi.secret'
  };

  const winClean = sanitizeChildEnv(winSource, { platform: 'win32' });
  assert.strictEqual(Object.getPrototypeOf(winClean), null);
  assert.strictEqual(winClean.Path, 'C:\\Windows\\System32');
  assert.deepStrictEqual(Object.keys(winClean), ['Path']);

  // Daemon mode strips loader vars while preserving Intercom daemon config & tokens
  const daemonEnv = sanitizeChildEnv(sourceEnv, { mode: 'daemon', platform: 'linux' });
  for (const key of CHILD_ENV_FORBIDDEN_LOADER_VARS) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(daemonEnv, key), false, `Expected ${key} stripped in daemon mode`);
  }
  for (const key of CHILD_ENV_CONTROL_PLANE_SECRETS) {
    assert.strictEqual(daemonEnv[key], `secret-${key}`, `Expected ${key} preserved in daemon mode`);
  }
  assert.strictEqual(daemonEnv.INTERCOM_MESH_DIR, '/tmp/mesh');
});

test('sanitizeChildEnv blocks override re-injection of NODE_OPTIONS/LD_PRELOAD and never mutates process.env', (t) => {
  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevApiToken = process.env.INTERCOM_API_TOKEN;
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.INTERCOM_API_TOKEN = 'super-secret-admin-token';
  t.after(() => {
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevApiToken === undefined) delete process.env.INTERCOM_API_TOKEN; else process.env.INTERCOM_API_TOKEN = prevApiToken;
  });

  const cleanPosix = sanitizeChildEnv(process.env, {
    platform: 'linux',
    overrides: {
      INTERCOM_SHUTDOWN_TOKEN: 'scoped-shutdown-token',
      NODE_OPTIONS: '--require /tmp/reinject.js',
      LD_PRELOAD: '/tmp/libevil.so',
      BASH_ENV: '/tmp/evil.sh'
    }
  });

  assert.strictEqual(cleanPosix.INTERCOM_SHUTDOWN_TOKEN, 'scoped-shutdown-token');
  assert.strictEqual(cleanPosix.NODE_OPTIONS, undefined);
  assert.strictEqual(cleanPosix.LD_PRELOAD, undefined);
  assert.strictEqual(cleanPosix.BASH_ENV, undefined);
  assert.strictEqual(cleanPosix.INTERCOM_API_TOKEN, undefined);

  // Windows mixed-case override re-injection attempt must also be blocked
  const cleanWin = sanitizeChildEnv(process.env, {
    platform: 'win32',
    overrides: {
      node_options: '--require /tmp/reinject-win.js',
      ld_preload: 'evil.dll',
      INTERCOM_AGENT_TOKEN: 'scoped-agent-win'
    }
  });
  assert.strictEqual(cleanWin.INTERCOM_AGENT_TOKEN, 'scoped-agent-win');
  assert.strictEqual(cleanWin.node_options, undefined);
  assert.strictEqual(cleanWin.NODE_OPTIONS, undefined);
  assert.strictEqual(cleanWin.ld_preload, undefined);

  // process.env must never be mutated in place
  assert.strictEqual(process.env.NODE_OPTIONS, '--require /tmp/evil.js');
  assert.strictEqual(process.env.INTERCOM_API_TOKEN, 'super-secret-admin-token');
});
