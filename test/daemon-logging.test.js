const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const { monitorEventLoopDelay } = require('perf_hooks');
const { startDaemon, stopDaemon } = require('../src/core/daemon-manager');
const { getAuthHeaders } = require('../src/core/auth');
const { SecurityError } = require('../src/core/safe-fs');
const {
  getDaemonLogPath,
  rotateDaemonLogIfNeeded,
  DAEMON_LOG_COPY_CHUNK_BYTES
} = require('../src/core/daemon-log');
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

test('rotateDaemonLogIfNeeded performs async chunked copy-truncate, enforces 0o600, and supports inPlace: false', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-log-async-');
  const port = await getFreePort();
  const logPath = getDaemonLogPath(port, meshDir);
  const backupPath = `${logPath}.1`;

  // 1. Missing file returns rotated: false
  const missingRes = await rotateDaemonLogIfNeeded(logPath, { meshDir, maxBytes: 1024, inPlace: true });
  assert.strictEqual(missingRes.rotated, false);

  // 2. Below threshold returns rotated: false with current size
  fs.writeFileSync(logPath, 'small-log\n', { mode: 0o600 });
  const belowRes = await rotateDaemonLogIfNeeded(logPath, { meshDir, maxBytes: 1024, inPlace: true });
  assert.strictEqual(belowRes.rotated, false);
  assert.strictEqual(belowRes.size, 10);

  // 3. Multi-chunk (> 64 KiB) trailing-bytes copy-truncate with mode tightening
  const maxBytes = DAEMON_LOG_COPY_CHUNK_BYTES * 2 + 12345; // ~143 KiB (> 2 chunks)
  const prefixBytes = 50000;
  const prefix = Buffer.alloc(prefixBytes, 0x41); // 'A'
  const trailing = Buffer.alloc(maxBytes);
  for (let i = 0; i < trailing.length; i++) {
    trailing[i] = (i % 251) + 1;
  }
  fs.writeFileSync(logPath, Buffer.concat([prefix, trailing]), { mode: 0o644 });
  fs.writeFileSync(backupPath, 'stale-backup', { mode: 0o644 });
  if (!IS_WIN) {
    fs.chmodSync(logPath, 0o644);
    fs.chmodSync(backupPath, 0o644);
  }

  const rotatedRes = await rotateDaemonLogIfNeeded(logPath, { meshDir, maxBytes, inPlace: true });
  assert.strictEqual(rotatedRes.rotated, true);
  assert.strictEqual(rotatedRes.previousSize, prefixBytes + maxBytes);
  assert.strictEqual(fs.statSync(logPath).size, 0, 'Active log must be truncated to 0 bytes');
  assert.deepStrictEqual(
    fs.readFileSync(backupPath),
    trailing,
    'Backup must contain exact trailing maxBytes copied across multiple 64 KiB chunks'
  );
  if (!IS_WIN) {
    assert.strictEqual(fs.statSync(backupPath).mode & 0o777, 0o600, 'Backup must be tightened to 0o600');
    assert.strictEqual(fs.statSync(logPath).mode & 0o777, 0o600, 'Active log must be tightened to 0o600');
  }

  // 4. Async rename path (inPlace: false)
  const renamePayload = 'R'.repeat(2048);
  fs.writeFileSync(logPath, renamePayload, { mode: 0o600 });
  const renameRes = await rotateDaemonLogIfNeeded(logPath, { meshDir, maxBytes: 1024, inPlace: false });
  assert.strictEqual(renameRes.rotated, true);
  assert.strictEqual(fs.existsSync(logPath), false, 'inPlace: false should rename active log to .1');
  assert.strictEqual(fs.readFileSync(backupPath, 'utf8'), renamePayload);
});

test('rotateDaemonLogIfNeeded rejects symlinks, non-regular files, and path escapes with SecurityError', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-log-async-sec-');
  const externalTarget = path.join(root, 'outside-target.txt');
  fs.writeFileSync(externalTarget, 'untouched', 'utf8');

  // 1. Path escape outside meshDir
  await assert.rejects(
    () => rotateDaemonLogIfNeeded(externalTarget, { meshDir, maxBytes: 4, inPlace: true }),
    (err) => err instanceof SecurityError
  );

  // 2. Non-regular file (directory) at logPath
  const dirPort = await getFreePort();
  const dirLogPath = getDaemonLogPath(dirPort, meshDir);
  fs.mkdirSync(dirLogPath, { recursive: true });
  await assert.rejects(
    () => rotateDaemonLogIfNeeded(dirLogPath, { meshDir, maxBytes: 4, inPlace: true }),
    (err) => err instanceof SecurityError
  );

  // 3. Symlink at logPath and symlink at backupPath
  const symPort1 = await getFreePort();
  const symLogPath1 = getDaemonLogPath(symPort1, meshDir);
  try {
    fs.symlinkSync(externalTarget, symLogPath1);
  } catch (err) {
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  await assert.rejects(
    () => rotateDaemonLogIfNeeded(symLogPath1, { meshDir, maxBytes: 4, inPlace: true }),
    (err) => err instanceof SecurityError
  );
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'untouched');

  const symPort2 = await getFreePort();
  const symLogPath2 = getDaemonLogPath(symPort2, meshDir);
  fs.writeFileSync(symLogPath2, 'X'.repeat(64), { mode: 0o600 });
  fs.symlinkSync(externalTarget, `${symLogPath2}.1`);

  await assert.rejects(
    () => rotateDaemonLogIfNeeded(symLogPath2, { meshDir, maxBytes: 32, inPlace: true }),
    (err) => err instanceof SecurityError
  );
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'untouched');
});

test('rotateDaemonLogIfNeeded keeps event-loop lag well below sync baselines for 5 MiB and 20 MiB logs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-log-lag-');
  const isCIOrCoverage = Boolean(process.env.CI || process.env.NODE_V8_COVERAGE);

  const cases = [
    {
      label: '5 MiB',
      maxBytes: 5 * 1024 * 1024,
      extraBytes: 64 * 1024,
      // Sync baseline at commit 9595c22: 31.78 ms block / 26.91 ms max lag
      maxAllowedLagMs: isCIOrCoverage ? 20 : 12
    },
    {
      label: '20 MiB',
      maxBytes: 20 * 1024 * 1024,
      extraBytes: 64 * 1024,
      // Sync baseline at commit 9595c22: 145.92 ms block / 141.04 ms max lag
      maxAllowedLagMs: isCIOrCoverage ? 40 : 25
    }
  ];

  for (const c of cases) {
    const port = await getFreePort();
    const logPath = getDaemonLogPath(port, meshDir);
    const backupPath = `${logPath}.1`;

    // Build file of size (maxBytes + extraBytes) with distinct head and tail markers
    const headMarker = Buffer.from('HEAD_MARKER_');
    const tailMarker = Buffer.from('_TAIL_MARKER');
    const fillBuf = Buffer.alloc(c.maxBytes + c.extraBytes, 0x78); // 'x'
    headMarker.copy(fillBuf, c.extraBytes);
    tailMarker.copy(fillBuf, fillBuf.length - tailMarker.length);
    fs.writeFileSync(logPath, fillBuf, { mode: 0o600 });

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    let timerTicks = 0;
    const probe = setInterval(() => {
      timerTicks++;
    }, 1);

    histogram.enable();
    let res;
    try {
      res = await rotateDaemonLogIfNeeded(logPath, { meshDir, maxBytes: c.maxBytes, inPlace: true });
    } finally {
      clearInterval(probe);
      histogram.disable();
    }

    const maxLagMs = histogram.max / 1e6;
    assert.strictEqual(res.rotated, true, `${c.label}: expected rotation to occur`);
    assert.strictEqual(fs.statSync(logPath).size, 0, `${c.label}: active log should be truncated to 0 bytes`);
    assert.strictEqual(fs.statSync(backupPath).size, c.maxBytes, `${c.label}: backup should equal maxBytes`);

    // Verify exact trailing slice boundaries without reading entire 20 MiB into a string
    const fd = fs.openSync(backupPath, 'r');
    try {
      const firstBytes = Buffer.alloc(headMarker.length);
      const lastBytes = Buffer.alloc(tailMarker.length);
      fs.readSync(fd, firstBytes, 0, headMarker.length, 0);
      fs.readSync(fd, lastBytes, 0, tailMarker.length, c.maxBytes - tailMarker.length);
      assert.deepStrictEqual(firstBytes, headMarker, `${c.label}: backup start mismatch`);
      assert.deepStrictEqual(lastBytes, tailMarker, `${c.label}: backup end mismatch`);
    } finally {
      fs.closeSync(fd);
    }

    assert.ok(
      maxLagMs < c.maxAllowedLagMs,
      `${c.label}: expected event-loop max lag < ${c.maxAllowedLagMs}ms, got ${maxLagMs.toFixed(2)}ms (ticks=${timerTicks})`
    );
    assert.ok(timerTicks >= 1, `${c.label}: expected concurrent timer ticks during async chunked rotation`);
  }
});

test('__daemon_run logs async rotation SecurityError without crashing and shuts down cleanly', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-log-async-err-');
  const port = await getFreePort();
  const prevRotateMs = process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
  process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = '80';

  t.after(() => {
    try { stopDaemon(port); } catch {}
    if (prevRotateMs === undefined) delete process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS;
    else process.env.INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS = prevRotateMs;
  });

  const externalTarget = path.join(root, 'outside-backup.txt');
  fs.writeFileSync(externalTarget, 'untouched', 'utf8');

  const startRes = startDaemon(port);
  assert.strictEqual(startRes.status, 'started');
  const logPath = startRes.logPath;
  const backupPath = `${logPath}.1`;

  try {
    fs.symlinkSync(externalTarget, backupPath);
  } catch (err) {
    if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  const securityRecord = await waitForCondition(() => {
    if (!fs.existsSync(logPath)) return null;
    const records = parseJsonLines(fs.readFileSync(logPath, 'utf8'));
    return records.find((r) => r.event === 'daemon_log_rotate_security_error');
  }, { timeoutMs: 3000, intervalMs: 50, label: 'daemon_log_rotate_security_error in daemon log' });

  assert.strictEqual(securityRecord.event, 'daemon_log_rotate_security_error');
  assert.strictEqual(securityRecord.subsystem, 'daemon');
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'untouched');

  // Daemon must still be alive and serving /health (no unhandledRejection crash)
  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.strictEqual(healthRes.status, 200);

  // Stop daemon cleanly and verify no unhandled_rejection was logged
  const stopRes = stopDaemon(port);
  assert.strictEqual(stopRes.status, 'stopped');
  const allRecords = parseJsonLines(fs.readFileSync(logPath, 'utf8'));
  assert.strictEqual(
    allRecords.some((r) => r.event === 'unhandled_rejection'),
    false,
    'Daemon must not emit unhandled_rejection during async rotation or shutdown'
  );
});
