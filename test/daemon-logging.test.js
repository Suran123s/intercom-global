const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const { startDaemon, stopDaemon } = require('../src/core/daemon-manager');
const { getAuthHeaders } = require('../src/core/auth');
const { SecurityError } = require('../src/core/safe-fs');
const { getDaemonLogPath } = require('../src/core/daemon-log');
const { withIsolatedMeshEnv, getFreePort, waitForCondition } = require('./helpers/isolated-env');

const CLI_BIN = path.join(__dirname, '../bin/intercom.js');
const IS_WIN = process.platform === 'win32';

function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

test('Detached daemon started via CLI logs masked HTTP 500s to 0o600 daemon.<port>.log', async (t) => {
  const { meshDir, env } = withIsolatedMeshEnv(t, 'intercom-daemon-log-cli-');
  const port = await getFreePort();
  t.after(() => {
    try { stopDaemon(port); } catch {}
  });

  const startRes = spawnSync(process.execPath, [CLI_BIN, 'daemon', 'start', `--port=${port}`], {
    env,
    encoding: 'utf8',
    timeout: 10000
  });
  assert.strictEqual(startRes.status, 0, `CLI start failed: ${startRes.stderr}\n${startRes.stdout}`);

  const logPath = getDaemonLogPath(port, meshDir);
  assert.strictEqual(fs.existsSync(logPath), true, 'daemon.<port>.log must be created');
  if (!IS_WIN) {
    const mode = fs.statSync(logPath).mode & 0o777;
    assert.strictEqual(mode, 0o600, `Expected 0o600 log permissions, got ${mode.toString(8)}`);
  }

  // Trigger a masked HTTP 500 on POST /api/intercom/send by placing a regular file where the inbox dir belongs
  const inboxDir = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, 'broken-target'), 'not-a-directory', 'utf8');

  const res = await fetch(`http://127.0.0.1:${port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(port)
    },
    body: JSON.stringify({
      sender: 'tester',
      recipient: 'broken-target',
      message: 'trigger-500'
    })
  });
  assert.strictEqual(res.status, 500);
  const body = await res.json();
  assert.deepStrictEqual(body, { error: 'Internal server error' });

  const matchingRecord = await waitForCondition(() => {
    if (!fs.existsSync(logPath)) return null;
    const records = parseJsonLines(fs.readFileSync(logPath, 'utf8'));
    return records.find((r) => r.event === 'http_error' && r.statusCode === 500);
  }, { timeoutMs: 3000, intervalMs: 50, label: 'http_error record in daemon log' });

  assert.strictEqual(matchingRecord.event, 'http_error');
  assert.strictEqual(matchingRecord.statusCode, 500);
  assert.strictEqual(matchingRecord.route, '/api/intercom/send');
  assert.ok(matchingRecord.message && matchingRecord.message.length > 0);
});

test('Occupied port fails fast (<2s) and surfaces EADDRINUSE tail and logPath in CLI and startDaemon', async (t) => {
  const { meshDir, env } = withIsolatedMeshEnv(t, 'intercom-daemon-occupied-');
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => blocker.close(() => resolve())));
  const occupiedPort = blocker.address().port;
  const expectedLogPath = getDaemonLogPath(occupiedPort, meshDir);

  // 1. CLI launcher
  const cliStart = Date.now();
  const cliRes = spawnSync(process.execPath, [CLI_BIN, 'daemon', 'start', `--port=${occupiedPort}`], {
    env,
    encoding: 'utf8',
    timeout: 5000
  });
  const cliElapsedMs = Date.now() - cliStart;

  assert.strictEqual(cliRes.status, 1);
  assert.ok(cliElapsedMs < 2000, `Expected fast failure < 2000ms, took ${cliElapsedMs}ms`);
  assert.match(cliRes.stderr, /EADDRINUSE/i);
  assert.ok(cliRes.stderr.includes(expectedLogPath), 'CLI stderr must include log file path');

  // 2. Programmatic daemon-manager launcher
  const mgrStart = Date.now();
  const mgrRes = startDaemon(occupiedPort);
  const mgrElapsedMs = Date.now() - mgrStart;

  assert.strictEqual(mgrRes.status, 'error');
  assert.strictEqual(mgrRes.port, occupiedPort);
  assert.strictEqual(mgrRes.logPath, expectedLogPath);
  assert.ok(mgrElapsedMs < 2000, `Expected startDaemon fast failure < 2000ms, took ${mgrElapsedMs}ms`);
  assert.match(mgrRes.error, /EADDRINUSE/i);
});

test('Symlinked daemon.<port>.log is rejected with SecurityError by both launchers', async (t) => {
  const { root, meshDir, env } = withIsolatedMeshEnv(t, 'intercom-daemon-log-symlink-');
  const port = await getFreePort();
  const externalTarget = path.join(root, 'outside-log.txt');
  fs.writeFileSync(externalTarget, 'untouched', 'utf8');

  const logPath = getDaemonLogPath(port, meshDir);
  try {
    fs.symlinkSync(externalTarget, logPath);
  } catch (err) {
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  // 1. Programmatic startDaemon rejects with SecurityError
  assert.throws(() => startDaemon(port), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'untouched');

  // 2. CLI daemon start rejects with SecurityError and exits 1
  const cliRes = spawnSync(process.execPath, [CLI_BIN, 'daemon', 'start', `--port=${port}`], {
    env,
    encoding: 'utf8',
    timeout: 5000
  });
  assert.strictEqual(cliRes.status, 1);
  assert.match(cliRes.stderr, /SecurityError/);
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'untouched');
});

test('Daemon log rotates pre-spawn and periodically inside __daemon_run when exceeding INTERCOM_DAEMON_LOG_MAX_BYTES', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-log-rotate-');
  const port = await getFreePort();
  const prevMaxBytes = process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
  const prevRotateMs = process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
  process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = '512';
  process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = '100';

  t.after(() => {
    try { stopDaemon(port); } catch {}
    if (prevMaxBytes === undefined) delete process.env.INTERCOM_DAEMON_LOG_MAX_BYTES;
    else process.env.INTERCOM_DAEMON_LOG_MAX_BYTES = prevMaxBytes;
    if (prevRotateMs === undefined) delete process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
    else process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = prevRotateMs;
  });

  // 1. Pre-spawn rotation
  const logPath = getDaemonLogPath(port, meshDir);
  const backupPath = `${logPath}.1`;
  const oldPayload = `${'A'.repeat(600)}\n`;
  fs.writeFileSync(logPath, oldPayload, { mode: 0o600 });

  const startRes = startDaemon(port);
  assert.strictEqual(startRes.status, 'started');
  assert.strictEqual(startRes.logPath, logPath);
  assert.strictEqual(fs.existsSync(backupPath), true, 'Pre-spawn rotation should create .1 backup');
  assert.strictEqual(fs.readFileSync(backupPath, 'utf8'), oldPayload);
  assert.ok(fs.statSync(logPath).size < 512, 'Fresh daemon.<port>.log should start below cap after pre-spawn rotation');

  // 2. Periodic in-process rotation inside __daemon_run
  const inboxDir = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, 'rotate-target'), 'not-a-directory', 'utf8');

  const send500 = () => fetch(`http://127.0.0.1:${port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(port)
    },
    body: JSON.stringify({
      sender: 'tester',
      recipient: 'rotate-target',
      message: 'rotate-trigger'
    })
  });

  // Emit enough 500 structured error lines to exceed 512 bytes
  for (let i = 0; i < 4; i++) {
    const res = await send500();
    assert.strictEqual(res.status, 500);
  }

  // Wait for periodic in-process rotation to move structured JSON errors into .1 and truncate active log
  await waitForCondition(() => {
    if (!fs.existsSync(backupPath)) return false;
    const backupText = fs.readFileSync(backupPath, 'utf8');
    return backupText.includes('"http_error"') && fs.statSync(logPath).size < 512;
  }, { timeoutMs: 3000, intervalMs: 50, label: 'in-process daemon log rotation' });

  if (!IS_WIN) {
    assert.strictEqual(fs.statSync(backupPath).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(logPath).mode & 0o777, 0o600);
  }

  // Verify subsequent writes continue appending to the active daemon.<port>.log after copy-truncate
  const afterRes = await send500();
  assert.strictEqual(afterRes.status, 500);

  const postRotateRecord = await waitForCondition(() => {
    const records = parseJsonLines(fs.readFileSync(logPath, 'utf8'));
    return records.find((r) => r.event === 'http_error');
  }, { timeoutMs: 3000, intervalMs: 50, label: 'post-rotation log write' });

  assert.strictEqual(postRotateRecord.event, 'http_error');
});

test('__daemon_run emits structured JSON crash records on uncaughtException and unhandledRejection and exits non-zero', async (t) => {
  const { meshDir, env } = withIsolatedMeshEnv(t, 'intercom-daemon-crash-');
  const cliPath = path.join(__dirname, '../src/cli.js');

  // 1. uncaughtException
  const port1 = await getFreePort();
  const uncaughtScript = `
    const cli = require(${JSON.stringify(cliPath)});
    cli.run(['__daemon_run', '--port=${port1}']);
    setTimeout(() => {
      throw new Error('simulated_fatal_daemon_crash');
    }, 250);
  `;
  const res1 = spawnSync(process.execPath, ['-e', uncaughtScript], {
    env,
    encoding: 'utf8',
    timeout: 5000
  });
  assert.strictEqual(res1.status, 1, `Expected exit code 1, got ${res1.status}`);
  const uncaughtRecord = parseJsonLines(res1.stderr).find((r) => r.event === 'uncaught_exception');
  assert.ok(uncaughtRecord, `Expected uncaught_exception JSON record in stderr, got: ${res1.stderr}`);
  assert.match(uncaughtRecord.message, /simulated_fatal_daemon_crash/);
  try { stopDaemon(port1); } catch {}

  // 2. unhandledRejection
  const port2 = await getFreePort();
  const rejectScript = `
    const cli = require(${JSON.stringify(cliPath)});
    cli.run(['__daemon_run', '--port=${port2}']);
    setTimeout(() => {
      Promise.reject(new Error('simulated_unhandled_daemon_rejection'));
    }, 250);
  `;
  const res2 = spawnSync(process.execPath, ['-e', rejectScript], {
    env,
    encoding: 'utf8',
    timeout: 5000
  });
  assert.strictEqual(res2.status, 1, `Expected exit code 1, got ${res2.status}`);
  const rejectRecord = parseJsonLines(res2.stderr).find((r) => r.event === 'unhandled_rejection');
  assert.ok(rejectRecord, `Expected unhandled_rejection JSON record in stderr, got: ${res2.stderr}`);
  assert.match(rejectRecord.message, /simulated_unhandled_daemon_rejection/);
  try { stopDaemon(port2); } catch {}
  assert.ok(meshDir);
});
