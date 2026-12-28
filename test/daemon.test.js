const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startDaemon, stopDaemon, daemonStatus, readPid } = require('../src/core/daemon-manager');
const { IntercomDaemon, stopDaemon: stopCoreDaemon } = require('../src/core/daemon');
const { withIsolatedMeshEnv, getFreePort } = require('./helpers/isolated-env');

test('readPid handles missing, corrupt, and valid PID files', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-pid-');
  const pidFile = path.join(meshDir, 'daemon.pid');

  // Non-existent PID file
  assert.strictEqual(readPid(), null);

  // Non-numeric / corrupt content
  fs.writeFileSync(pidFile, 'not-a-pid-string', 'utf8');
  assert.strictEqual(readPid(), null);

  // Unreadable content / invalid JSON or symbol
  fs.writeFileSync(pidFile, 'NaN', 'utf8');
  assert.strictEqual(readPid(), null);

  // Valid PID number with trailing spaces/newlines
  fs.writeFileSync(pidFile, '  88888 \n', 'utf8');
  assert.strictEqual(readPid(), 88888);
});

test('daemonStatus returns offline when PID file is missing or PID is not running', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-status-');
  const pidFile = path.join(meshDir, 'daemon.pid');

  // Missing PID file
  assert.deepStrictEqual(daemonStatus(), { status: 'offline', pid: null });

  // Stale PID file for process that does not exist
  fs.writeFileSync(pidFile, '9999999', 'utf8');
  assert.deepStrictEqual(daemonStatus(), { status: 'offline', pid: null });
});

test('stopDaemon handles non-running and stale PID files', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-stop-');
  const pidFile = path.join(meshDir, 'daemon.pid');

  // No PID file
  const resNoFile = stopDaemon();
  assert.strictEqual(resNoFile.status, 'not_running');

  // Stale PID file -> removes file and returns not_running
  fs.writeFileSync(pidFile, '9999999', 'utf8');
  const resStale = stopDaemon();
  assert.strictEqual(resStale.status, 'not_running');
  assert.strictEqual(fs.existsSync(pidFile), false);
});

test('startDaemon, daemonStatus, duplicate start, and stopDaemon lifecycle', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-life-');
  const pidFile = path.join(meshDir, 'daemon.pid');
  t.after(() => {
    try { stopDaemon(); } catch {}
  });

  // 1. Start daemon process on ephemeral free port
  const port = await getFreePort();
  const startRes = startDaemon(port);
  assert.strictEqual(startRes.status, 'started');
  assert.strictEqual(typeof startRes.pid, 'number');
  assert.ok(startRes.pid > 0);
  assert.strictEqual(startRes.port, port);
  assert.strictEqual(readPid(), startRes.pid);

  // 2. Query status -> online
  const statusRes = daemonStatus();
  assert.strictEqual(statusRes.status, 'online');
  assert.strictEqual(statusRes.pid, startRes.pid);

  // 3. Attempt duplicate start -> already_running
  const dupRes = startDaemon(port);
  assert.strictEqual(dupRes.status, 'already_running');
  assert.strictEqual(dupRes.pid, startRes.pid);
  assert.strictEqual(dupRes.port, port);

  // 4. Stop daemon -> stopped and PID file removed
  const stopRes = stopDaemon();
  assert.strictEqual(stopRes.status, 'stopped');
  assert.strictEqual(stopRes.pid, startRes.pid);
  assert.strictEqual(fs.existsSync(pidFile), false);

  // 5. Query status after stop -> offline
  const finalStatus = daemonStatus();
  assert.strictEqual(finalStatus.status, 'offline');
  assert.strictEqual(finalStatus.pid, null);
});

test('PID helpers reject path traversal and invalid TCP ports without touching external files', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-traversal-');
  const outsideFile = path.join(root, 'outside.pid');
  fs.writeFileSync(outsideFile, '999999', 'utf8');

  const traversalPort = '/../../outside';
  const invalidPorts = [traversalPort, '../outside', '0', 0, -1, 65536, '65536', 3.14, '4150abc', '', NaN];

  for (const badPort of invalidPorts) {
    assert.throws(() => readPid(badPort), /Invalid TCP port/);
    assert.throws(() => daemonStatus(badPort), /Invalid TCP port/);
    assert.throws(() => stopDaemon(badPort), /Invalid TCP port/);

    const startRes = startDaemon(badPort);
    assert.strictEqual(startRes.status, 'error');
    assert.match(startRes.error, /Invalid TCP port/);
  }

  // External file must remain intact
  assert.strictEqual(fs.existsSync(outsideFile), true);
  assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), '999999');

  // Crafted PID JSON with invalid port must fail closed
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: 123456, port: '/../../outside' }), 'utf8');
  assert.strictEqual(readPid(), null);

  fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: 123456, port: 70000 }), 'utf8');
  assert.strictEqual(readPid(), null);
});

test('PID helpers fail closed on symlinked daemon.pid and daemon.<port>.pid without signaling or deleting targets', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-symlink-');
  const externalTarget = path.join(root, 'external-pid-target.txt');
  fs.writeFileSync(externalTarget, String(process.pid), 'utf8');

  const defaultPidLink = path.join(meshDir, 'daemon.pid');
  const portPidLink = path.join(meshDir, 'daemon.4242.pid');

  try {
    fs.symlinkSync(externalTarget, defaultPidLink);
    fs.symlinkSync(externalTarget, portPidLink);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  assert.strictEqual(readPid(), null);
  assert.strictEqual(readPid(4242), null);
  assert.deepStrictEqual(daemonStatus(), { status: 'offline', pid: null });
  assert.deepStrictEqual(daemonStatus(4242), { status: 'offline', pid: null });
  assert.deepStrictEqual(stopDaemon(), { status: 'not_running' });
  assert.deepStrictEqual(stopDaemon(4242), { status: 'not_running' });

  // External target and symlinks must remain untouched (no unlink, no SIGTERM to process.pid)
  assert.strictEqual(fs.existsSync(externalTarget), true);
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), String(process.pid));
  assert.strictEqual(fs.lstatSync(defaultPidLink).isSymbolicLink(), true);
  assert.strictEqual(fs.lstatSync(portPidLink).isSymbolicLink(), true);
});

test('core daemon stopDaemon rejects traversal and invalid TCP ports without touching external files', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-core-daemon-traversal-');
  const outsideFile = path.join(root, 'outside.pid');
  fs.writeFileSync(outsideFile, '999999', 'utf8');

  const traversalPort = '/../../outside';
  const invalidPorts = [traversalPort, '../outside', '0', 0, -1, 65536, '65536', 3.14, '4150abc', '', NaN];

  for (const badPort of invalidPorts) {
    await assert.rejects(() => stopCoreDaemon(badPort), /Invalid TCP port/);
  }

  // External file must remain intact
  assert.strictEqual(fs.existsSync(outsideFile), true);
  assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), '999999');

  // Crafted PID JSON with invalid port must fail closed
  const freePort = await getFreePort();
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  const portPidFile = path.join(meshDir, `daemon.${freePort}.pid`);

  fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: 123456, port: '/../../outside' }), 'utf8');
  assert.strictEqual(await stopCoreDaemon(freePort), false);
  assert.strictEqual(fs.existsSync(defaultPidFile), true);

  fs.writeFileSync(portPidFile, JSON.stringify({ pid: 123456, port: 70000 }), 'utf8');
  assert.strictEqual(await stopCoreDaemon(freePort), false);
});

test('core daemon stopDaemon fails closed on symlinked PID files without signaling or deleting targets', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-core-daemon-symlink-');
  const externalTarget = path.join(root, 'external-core-pid-target.txt');
  fs.writeFileSync(externalTarget, String(process.pid), 'utf8');

  const freePort = await getFreePort();
  const defaultPidLink = path.join(meshDir, 'daemon.pid');
  const portPidLink = path.join(meshDir, `daemon.${freePort}.pid`);

  try {
    fs.symlinkSync(externalTarget, defaultPidLink);
    fs.symlinkSync(externalTarget, portPidLink);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  const stopped = await stopCoreDaemon(freePort);
  assert.strictEqual(stopped, false);

  // External target and symlinks must remain untouched (no unlink, no SIGTERM to process.pid)
  assert.strictEqual(fs.existsSync(externalTarget), true);
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), String(process.pid));
  assert.strictEqual(fs.lstatSync(defaultPidLink).isSymbolicLink(), true);
  assert.strictEqual(fs.lstatSync(portPidLink).isSymbolicLink(), true);
});

test('core daemon stopDaemon rejects non-positive PID payloads (0 and -1) without calling process.kill', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-core-daemon-nonpos-pid-');
  const freePort = await getFreePort();
  const portPidFile = path.join(meshDir, `daemon.${freePort}.pid`);
  const defaultPidFile = path.join(meshDir, 'daemon.pid');

  const killCalls = [];
  const origKill = process.kill;
  process.kill = (pid, sig) => {
    killCalls.push({ pid, sig });
    return origKill.call(process, pid, sig);
  };
  t.after(() => {
    process.kill = origKill;
  });

  const nonPositivePayloads = [
    '0',
    '-1',
    JSON.stringify({ pid: 0, port: freePort }),
    JSON.stringify({ pid: -1, port: freePort })
  ];

  for (const payload of nonPositivePayloads) {
    fs.writeFileSync(portPidFile, payload, 'utf8');
    fs.writeFileSync(defaultPidFile, payload, 'utf8');
    const stopped = await stopCoreDaemon(freePort);
    assert.strictEqual(stopped, false, `Expected stopCoreDaemon to return false for payload: ${payload}`);
  }

  assert.deepStrictEqual(killCalls, []);
});

test('IntercomDaemon.stop handles unstarted ephemeral port 0 without throwing', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-core-daemon-port0-');
  const daemon = new IntercomDaemon({ port: 0 });
  await assert.doesNotReject(() => daemon.stop());
});
