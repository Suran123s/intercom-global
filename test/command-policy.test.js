// test/command-policy.test.js - Command Allowlist, Safe Spawn & Config File Permission Tests
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { EventEmitter } = require('events');
const {
  DEFAULT_ALLOWED_COMMANDS,
  validateCommandPolicy,
  assertSafeConfigFile,
  getAllowedCommands
} = require('../src/core/command-policy');
const { spawnAgent, getProfiles } = require('../src/controllers/spawner');
const { startSessionBridge } = require('../src/bridges/session-bridge');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('command-policy: rejects arbitrary commands (sh, /bin/bash, curl) and allows allowlisted binaries', () => {
  const disallowed = ['sh', '/bin/bash', 'curl', '/usr/bin/curl', 'powershell', 'cmd.exe', 'python3', 'rm'];
  for (const cmd of disallowed) {
    assert.throws(
      () => validateCommandPolicy(cmd, []),
      /INTERCOM_ALLOWED_COMMANDS/,
      `Expected "${cmd}" to be rejected with INTERCOM_ALLOWED_COMMANDS guidance`
    );
  }

  for (const allowed of DEFAULT_ALLOWED_COMMANDS) {
    const res = validateCommandPolicy(allowed, ['--version']);
    assert.strictEqual(res.executable, allowed);
    assert.strictEqual(res.spawnOptions.shell, false);
    assert.deepStrictEqual(res.args, ['--version']);
  }

  // Full paths to allowlisted executables and Windows extensions should resolve cleanly
  assert.strictEqual(validateCommandPolicy('/usr/bin/node', ['-v']).executable, 'node');
  assert.strictEqual(validateCommandPolicy('opencode.cmd', ['serve']).executable, 'opencode');
  assert.strictEqual(validateCommandPolicy('hermes.exe', ['gateway']).executable, 'hermes');
});

test('command-policy: supports custom binaries via INTERCOM_ALLOWED_COMMANDS', () => {
  const env = { INTERCOM_ALLOWED_COMMANDS: 'my-custom-agent, custom-runner.exe' };
  const allowedSet = getAllowedCommands(env);
  assert.ok(allowedSet.has('my-custom-agent'));
  assert.ok(allowedSet.has('custom-runner'));
  assert.ok(allowedSet.has('node'));

  const res = validateCommandPolicy('/opt/bin/my-custom-agent', ['--run'], { env });
  assert.strictEqual(res.executable, 'my-custom-agent');
  assert.strictEqual(res.spawnOptions.shell, false);
});

test('command-policy: rejects shell: true, shell metacharacters, path traversal, and invalid args', () => {
  assert.throws(
    () => validateCommandPolicy('node', ['-v'], { shell: true }),
    /shell: true execution is prohibited/i
  );

  assert.throws(
    () => validateCommandPolicy('node; rm -rf /', []),
    /unsafe characters|metacharacters/i
  );

  assert.throws(
    () => validateCommandPolicy('node && curl evil', []),
    /unsafe characters|metacharacters/i
  );

  assert.throws(
    () => validateCommandPolicy('../../bin/node', []),
    /path traversal/i
  );

  assert.throws(
    () => validateCommandPolicy('node\0evil', []),
    /unsafe characters|metacharacters/i
  );

  assert.throws(
    () => validateCommandPolicy('node', 'not-an-array'),
    /args must be an array/i
  );

  assert.throws(
    () => validateCommandPolicy('node', ['-v', 123]),
    /must be a string/i
  );

  assert.throws(
    () => validateCommandPolicy('node', ['good', 'bad\0arg']),
    /null byte/i
  );
});

test('command-policy: assertSafeConfigFile rejects world-writable and wrong-owner files on POSIX', (t) => {
  if (process.platform === 'win32') return;
  const { root } = withIsolatedMeshEnv(t, 'intercom-cmd-policy-perm-');
  const cfgPath = path.join(root, 'agents.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8');

  // Safe mode 0o600 owned by current user
  fs.chmodSync(cfgPath, 0o600);
  assert.strictEqual(assertSafeConfigFile(cfgPath), true);

  // Wrong owner check (simulated via currentUid option)
  const fakeUid = (typeof process.getuid === 'function' ? process.getuid() : 1000) + 1;
  assert.throws(
    () => assertSafeConfigFile(cfgPath, { currentUid: fakeUid }),
    /owned by uid/i
  );

  // World-writable check (0o666)
  fs.chmodSync(cfgPath, 0o666);
  assert.throws(
    () => assertSafeConfigFile(cfgPath),
    /world-writable/i
  );
});

test('spawner: rejects disallowed command, non-array args, and world-writable agents.config.json', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-spawner-policy-');
  const configPath = path.join(root, 'agents.config.json');

  // 1. Disallowed command in agents.config.json
  fs.writeFileSync(configPath, JSON.stringify({
    evil: { name: 'Evil', command: '/bin/bash', args: ['-c', 'echo pwned'] },
    badargs: { name: 'BadArgs', command: 'node', args: 'not-an-array' }
  }), { mode: 0o600 });

  const evilRes = await spawnAgent('evil', { force: true, timeoutMs: 100 });
  assert.strictEqual(evilRes.success, false);
  assert.match(evilRes.error, /INTERCOM_ALLOWED_COMMANDS/);

  const badArgsRes = await spawnAgent('badargs', { force: true, timeoutMs: 100 });
  assert.strictEqual(badArgsRes.success, false);
  assert.match(badArgsRes.error, /args must be an array/i);

  // 2. World-writable agents.config.json rejected on POSIX
  if (process.platform !== 'win32') {
    fs.chmodSync(configPath, 0o666);
    assert.throws(() => getProfiles(), /world-writable/i);
    const permRes = await spawnAgent('opencode', { force: true, timeoutMs: 100 });
    assert.strictEqual(permRes.success, false);
    assert.match(permRes.error, /world-writable/i);
  }
});

test('session-bridge: rejects disallowed commands, shell: true, and invalid args before spawning', (t) => {
  withIsolatedMeshEnv(t, 'intercom-sbridge-policy-');
  let spawnCalled = false;
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    spawnCalled = true;
    const fake = new EventEmitter();
    fake.stdin = { write: () => {} };
    return fake;
  };

  try {
    assert.throws(
      () => startSessionBridge('worker', 's1', '/bin/bash', ['-c', 'id']),
      /INTERCOM_ALLOWED_COMMANDS/
    );
    assert.throws(
      () => startSessionBridge('worker', 's1', 'curl', ['http://example.com']),
      /INTERCOM_ALLOWED_COMMANDS/
    );
    assert.throws(
      () => startSessionBridge('worker', 's1', 'node', ['-v'], { shell: true }),
      /shell: true execution is prohibited/i
    );
    assert.throws(
      () => startSessionBridge('worker', 's1', 'node', 'not-array'),
      /args must be an array/i
    );
    assert.strictEqual(spawnCalled, false, 'child_process.spawn must never be called for rejected commands');
  } finally {
    childProcess.spawn = originalSpawn;
  }
});
