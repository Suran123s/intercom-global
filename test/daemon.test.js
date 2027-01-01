const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const {
  startDaemon,
  stopDaemon,
  daemonStatus,
  readPid,
  probeHealthSync,
  sendGracefulShutdownSync
} = require('../src/core/daemon-manager');
const { IntercomDaemon, stopDaemon: stopCoreDaemon, MAX_HEALTH_RESPONSE_BYTES } = require('../src/core/daemon');
const { withIsolatedMeshEnv, getFreePort } = require('./helpers/isolated-env');

const IS_WIN = process.platform === 'win32';

function startHttpMockServer(t, { statusCode = 200, contentType = 'text/plain', body = '' }) {
  return new Promise((resolve, reject) => {
    const serverScript = `
      const http = require('http');
      const statusCode = Number(process.argv[1]);
      const contentType = process.argv[2];
      const bodyLen = Number(process.argv[3]);
      const body = bodyLen > 0 ? 'X'.repeat(bodyLen) : process.argv[4];
      const server = http.createServer((req, res) => {
        res.writeHead(statusCode, { 'Content-Type': contentType });
        res.end(body);
      });
      server.listen(0, '127.0.0.1', () => {
        process.stdout.write('PORT:' + server.address().port + '\\n');
      });
    `;
    const isRepeat = typeof body === 'object' && body && Number.isInteger(body.repeatX);
    const args = [
      '-e',
      serverScript,
      String(statusCode),
      contentType,
      isRepeat ? String(body.repeatX) : '0',
      isRepeat ? '' : String(body)
    ];
    const child = childProcess.spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    t.after(() => {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {}
    });

    let out = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for mock HTTP server port (got: ${out})`));
    }, 3000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const match = /PORT:(\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]) });
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Mock HTTP server exited early (code=${code}, signal=${signal})`));
    });
  });
}

function spawnDummyProcess(t, script, extraArgs = []) {
  const child = childProcess.spawn(process.execPath, ['-e', script, ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  t.after(() => {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {}
  });
  return child;
}

function waitForChildStdout(child, expectedSubstring, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child stdout "${expectedSubstring}" (got: ${out})`));
    }, timeoutMs);
    const onData = (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes(expectedSubstring)) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Child exited early (code=${code}, signal=${signal}) before emitting "${expectedSubstring}"`));
    });
  });
}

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

test('readPid enforces port-mismatch guard when daemon.pid tracks a different port', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-port-mismatch-');
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: 42424, port: 4151 }), 'utf8');

  assert.strictEqual(readPid(), 42424);
  assert.strictEqual(readPid(4151), 42424);
  assert.strictEqual(readPid(4152), null);
});

test('probeHealthSync distinguishes online Intercom daemon, port_conflict responses, oversized bodies, and offline ports', async (t) => {
  // 1. Valid Intercom health JSON -> online
  const okSrv = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'ONLINE', pid: process.pid })
  });
  assert.deepStrictEqual(probeHealthSync(okSrv.port), {
    status: 'online',
    pid: process.pid,
    reason: null
  });

  // 2. HTTP 200 non-Intercom text/plain -> port_conflict
  const textSrv = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'text/plain',
    body: 'not intercom'
  });
  const textRes = probeHealthSync(textSrv.port);
  assert.strictEqual(textRes.status, 'port_conflict');
  assert.strictEqual(textRes.pid, null);
  assert.match(textRes.reason, /non-JSON/i);

  // 3. HTTP 200 unexpected JSON schema -> port_conflict
  const badJsonSrv = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, pid: -5 })
  });
  const badJsonRes = probeHealthSync(badJsonSrv.port);
  assert.strictEqual(badJsonRes.status, 'port_conflict');
  assert.strictEqual(badJsonRes.pid, null);
  assert.match(badJsonRes.reason, /unexpected JSON/i);

  // 4. HTTP 200 oversized payload (> 64 KB) -> port_conflict
  const bigSrv = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'text/plain',
    body: { repeatX: MAX_HEALTH_RESPONSE_BYTES + 1024 }
  });
  const bigRes = probeHealthSync(bigSrv.port);
  assert.strictEqual(bigRes.status, 'port_conflict');
  assert.strictEqual(bigRes.pid, null);
  assert.match(bigRes.reason, /oversized/i);

  // 5. HTTP 500 -> port_conflict
  const errSrv = await startHttpMockServer(t, {
    statusCode: 500,
    contentType: 'text/plain',
    body: 'internal error'
  });
  const errRes = probeHealthSync(errSrv.port);
  assert.strictEqual(errRes.status, 'port_conflict');
  assert.strictEqual(errRes.pid, null);
  assert.match(errRes.reason, /HTTP 500/);

  // 6. Closed port -> offline
  const closedPort = await getFreePort();
  const closedRes = probeHealthSync(closedPort);
  assert.strictEqual(closedRes.status, 'offline');
  assert.strictEqual(closedRes.pid, null);
  assert.ok(closedRes.reason);

  // 7. Invalid port -> offline
  const invalidRes = probeHealthSync('not-a-port');
  assert.strictEqual(invalidRes.status, 'offline');
  assert.strictEqual(invalidRes.pid, null);
  assert.match(invalidRes.reason, /Invalid TCP port/);
});

test('startDaemon returns port_conflict error against non-Intercom HTTP 200 server', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-daemon-port-conflict-');
  const blocker = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'text/plain',
    body: 'not intercom'
  });

  const res = startDaemon(blocker.port);
  assert.strictEqual(res.status, 'error');
  assert.strictEqual(res.reason, 'port_conflict');
  assert.strictEqual(res.port, blocker.port);
  assert.match(res.error, /Port conflict/i);
});

test('startDaemon fails closed with logPath and log tail when child stays alive past 3s without binding', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-daemon-timeout-');
  const port = await getFreePort();

  const realSpawn = childProcess.spawn;
  let spawnedChild = null;
  t.after(() => {
    if (spawnedChild && spawnedChild.pid) {
      try { process.kill(spawnedChild.pid, 'SIGKILL'); } catch {}
    }
  });

  const mockSpawn = t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    const hangScript = "console.error('hang_startup_diagnostic'); setInterval(() => {}, 1000);";
    spawnedChild = realSpawn(process.execPath, ['-e', hangScript], opts);
    return spawnedChild;
  });

  let res;
  try {
    res = startDaemon(port);
  } finally {
    mockSpawn.mock.restore();
  }

  assert.strictEqual(res.status, 'error');
  assert.strictEqual(res.port, port);
  assert.ok(res.logPath && fs.existsSync(res.logPath), 'logPath must exist');
  assert.match(res.error, /Timed out waiting for daemon/i);
  assert.match(res.error, /hang_startup_diagnostic/);
  assert.ok(spawnedChild && spawnedChild.pid, 'spawned child PID must be recorded');
  const exitOutcome = await new Promise((resolve) => {
    if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) {
      return resolve({ code: spawnedChild.exitCode, signal: spawnedChild.signalCode });
    }
    const timer = setTimeout(() => resolve({ timedOut: true }), 1000);
    spawnedChild.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.strictEqual(exitOutcome.timedOut, undefined, 'Timed-out daemon child must exit and be terminated');
  assert.ok(exitOutcome.signal === 'SIGTERM' || exitOutcome.signal === 'SIGKILL', `Expected SIGTERM/SIGKILL, got ${JSON.stringify(exitOutcome)}`);
});

test('stopDaemon falls back to SIGTERM for process without HTTP server and cleans PID files', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-sigterm-');
  const port = await getFreePort();

  const child = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(child, 'READY');

  const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  const record = JSON.stringify({ pid: child.pid, port });
  fs.writeFileSync(portPidFile, record, 'utf8');
  fs.writeFileSync(defaultPidFile, record, 'utf8');

  const res = stopDaemon(port);
  assert.strictEqual(res.status, 'stopped');
  assert.strictEqual(res.pid, child.pid);
  assert.strictEqual(fs.existsSync(portPidFile), false);
  assert.strictEqual(fs.existsSync(defaultPidFile), false);
});

test('stopDaemon preserves PID files and returns error when target process ignores SIGTERM', async (t) => {
  if (IS_WIN) {
    t.skip('POSIX SIGTERM trap semantics do not apply on Windows');
    return;
  }
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-stuck-');
  const port = await getFreePort();

  const child = spawnDummyProcess(
    t,
    "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"
  );
  await waitForChildStdout(child, 'READY');

  const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  const record = JSON.stringify({ pid: child.pid, port });
  fs.writeFileSync(portPidFile, record, 'utf8');
  fs.writeFileSync(defaultPidFile, record, 'utf8');

  const res = stopDaemon(port);
  assert.strictEqual(res.status, 'error');
  assert.strictEqual(res.pid, child.pid);
  assert.match(res.error, /did not exit/i);
  assert.strictEqual(fs.existsSync(portPidFile), true, 'port PID file must be preserved when process stays alive');
  assert.strictEqual(fs.existsSync(defaultPidFile), true, 'default PID file must be preserved when process stays alive');
});

test('stopDaemon returns error on non-ESRCH process.kill failures', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-kill-err-');
  const port = await getFreePort();

  const child = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(child, 'READY');

  const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
  fs.writeFileSync(portPidFile, JSON.stringify({ pid: child.pid, port }), 'utf8');

  const realKill = process.kill;
  const mockKill = t.mock.method(process, 'kill', (pid, sig) => {
    if (pid === child.pid && sig === 'SIGTERM') {
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    return realKill.call(process, pid, sig);
  });

  let res;
  try {
    res = stopDaemon(port);
  } finally {
    mockKill.mock.restore();
  }

  assert.strictEqual(res.status, 'error');
  assert.strictEqual(res.pid, child.pid);
  assert.match(res.error, /operation not permitted/);
  assert.strictEqual(fs.existsSync(portPidFile), true);
});

test('daemonStatus fails closed on wedged/recycled PID, port_conflict, and mismatched health PID', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-wedged-');
  const child = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(child, 'READY');

  // 1. Live non-Intercom process with closed port -> offline (not online)
  const closedPort = await getFreePort();
  const portPidFile = path.join(meshDir, `daemon.${closedPort}.pid`);
  fs.writeFileSync(portPidFile, JSON.stringify({ pid: child.pid, port: closedPort }), 'utf8');
  const wedgedStatus = daemonStatus(closedPort);
  assert.strictEqual(wedgedStatus.status, 'offline');
  assert.strictEqual(wedgedStatus.pid, null);

  // 2. Live process with non-Intercom HTTP server on port -> port_conflict (not online)
  const nonIntercom = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'text/plain',
    body: 'other service'
  });
  fs.writeFileSync(
    path.join(meshDir, `daemon.${nonIntercom.port}.pid`),
    JSON.stringify({ pid: child.pid, port: nonIntercom.port }),
    'utf8'
  );
  const conflictStatus = daemonStatus(nonIntercom.port);
  assert.strictEqual(conflictStatus.status, 'port_conflict');
  assert.strictEqual(conflictStatus.pid, null);

  // 3. Live process whose tracked PID does not match the Intercom health payload PID -> offline
  const otherDaemon = await startHttpMockServer(t, {
    statusCode: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'ONLINE', pid: child.pid + 12345 })
  });
  fs.writeFileSync(
    path.join(meshDir, `daemon.${otherDaemon.port}.pid`),
    JSON.stringify({ pid: child.pid, port: otherDaemon.port }),
    'utf8'
  );
  const mismatchStatus = daemonStatus(otherDaemon.port);
  assert.strictEqual(mismatchStatus.status, 'offline');
  assert.strictEqual(mismatchStatus.pid, null);
  assert.match(mismatchStatus.reason, /does not match tracked pid/i);

  // 4. Legacy numeric-only daemon.pid with no port -> offline
  fs.writeFileSync(path.join(meshDir, 'daemon.pid'), String(child.pid), 'utf8');
  const noPortStatus = daemonStatus();
  assert.strictEqual(noPortStatus.status, 'offline');
  assert.strictEqual(noPortStatus.pid, null);
});

test('stopDaemon logs structured SecurityError records when PID files become symlinks during cleanupPidFiles', async (t) => {
  if (IS_WIN) {
    t.skip('Symlink test requires POSIX semantics');
    return;
  }
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-cleanup-sec-');
  const port = await getFreePort();
  const externalTarget = path.join(root, 'external-cleanup-target.txt');
  fs.writeFileSync(externalTarget, 'keep-me', 'utf8');

  const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
  const defaultPidFile = path.join(meshDir, 'daemon.pid');

  // Replace default daemon.pid with a symlink right away
  fs.symlinkSync(externalTarget, defaultPidFile);

  // Spawn a child that swaps its own port PID file to a symlink on SIGTERM right before exiting
  const swapScript = `
    const fs = require('fs');
    const [portPid, target] = process.argv.slice(1);
    process.on('SIGTERM', () => {
      try { fs.unlinkSync(portPid); } catch {}
      try { fs.symlinkSync(target, portPid); } catch {}
      process.exit(0);
    });
    console.log('READY');
    setInterval(() => {}, 1000);
  `;
  const child = spawnDummyProcess(t, swapScript, [portPidFile, externalTarget]);
  await waitForChildStdout(child, 'READY');

  fs.writeFileSync(portPidFile, JSON.stringify({ pid: child.pid, port }), 'utf8');

  const stderrLines = [];
  const mockStderr = t.mock.method(process.stderr, 'write', (chunk) => {
    stderrLines.push(String(chunk));
    return true;
  });

  let stopRes;
  try {
    stopRes = stopDaemon(port);
  } finally {
    mockStderr.mock.restore();
  }

  assert.strictEqual(stopRes.status, 'stopped');
  assert.strictEqual(stopRes.pid, child.pid);
  assert.strictEqual(fs.readFileSync(externalTarget, 'utf8'), 'keep-me');

  const parsedEvents = stderrLines
    .join('')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter((rec) => rec && rec.event === 'daemon_pid_security_error');

  assert.ok(parsedEvents.length >= 2, `Expected >= 2 daemon_pid_security_error records, got ${parsedEvents.length}`);
  assert.ok(parsedEvents.some((r) => /SecurityError removing PID file/.test(r.message)));
  assert.ok(parsedEvents.some((r) => /SecurityError cleaning default PID file/.test(r.message)));
});

test('probeHealthSync, sendGracefulShutdownSync, and startDaemon sanitize child environments appropriately', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-env-');
  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    LD_PRELOAD: process.env.LD_PRELOAD,
    INTERCOM_API_TOKEN: process.env.INTERCOM_API_TOKEN,
    DEVIN_API_KEY: process.env.DEVIN_API_KEY
  };
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  process.env.LD_PRELOAD = '/tmp/libevil.so';
  process.env.INTERCOM_API_TOKEN = 'daemon-admin-token-xyz';
  process.env.DEVIN_API_KEY = 'devin-secret-key';

  const origExecFileSync = childProcess.execFileSync;
  const origSpawn = childProcess.spawn;
  const capturedExecOpts = [];
  let capturedSpawnOpts = null;

  childProcess.execFileSync = (_file, _args, opts) => {
    capturedExecOpts.push(opts);
    return JSON.stringify({ kind: 'response', statusCode: 200, body: JSON.stringify({ status: 'ONLINE', pid: 12345 }) });
  };
  childProcess.spawn = (_file, _args, opts) => {
    capturedSpawnOpts = opts;
    const err = new Error('stubbed spawn exit');
    err.code = 'E_STUB';
    return { pid: 999999, unref() {} };
  };

  t.after(() => {
    childProcess.execFileSync = origExecFileSync;
    childProcess.spawn = origSpawn;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // 1. probeHealthSync strips NODE_OPTIONS, loader vars, and control-plane secrets
  const probe = probeHealthSync(4155);
  assert.strictEqual(probe.status, 'online');
  assert.strictEqual(capturedExecOpts.length, 1);
  const probeEnv = capturedExecOpts[0].env;
  assert.ok(probeEnv);
  assert.strictEqual(Object.getPrototypeOf(probeEnv), null);
  assert.strictEqual(probeEnv.NODE_OPTIONS, undefined);
  assert.strictEqual(probeEnv.LD_PRELOAD, undefined);
  assert.strictEqual(probeEnv.INTERCOM_API_TOKEN, undefined);
  assert.strictEqual(probeEnv.DEVIN_API_KEY, undefined);

  // 2. sendGracefulShutdownSync sets INTERCOM_SHUTDOWN_TOKEN while stripping NODE_OPTIONS, INTERCOM_API_TOKEN, DEVIN_API_KEY
  const sent = sendGracefulShutdownSync(4155);
  assert.strictEqual(sent, true);
  assert.strictEqual(capturedExecOpts.length, 2);
  const shutdownEnv = capturedExecOpts[1].env;
  assert.ok(shutdownEnv);
  assert.strictEqual(Object.getPrototypeOf(shutdownEnv), null);
  assert.strictEqual(shutdownEnv.INTERCOM_SHUTDOWN_TOKEN, 'daemon-admin-token-xyz');
  assert.strictEqual(shutdownEnv.NODE_OPTIONS, undefined);
  assert.strictEqual(shutdownEnv.LD_PRELOAD, undefined);
  assert.strictEqual(shutdownEnv.INTERCOM_API_TOKEN, undefined);
  assert.strictEqual(shutdownEnv.DEVIN_API_KEY, undefined);

  // 3. startDaemon strips NODE_OPTIONS & LD_PRELOAD while preserving daemon INTERCOM_* configuration
  // Make probeHealthSync return offline so startDaemon proceeds to spawn and exits cleanly
  childProcess.execFileSync = () => JSON.stringify({ kind: 'error', reason: 'ECONNREFUSED' });
  startDaemon(4156);
  assert.ok(capturedSpawnOpts && capturedSpawnOpts.env);
  const daemonEnv = capturedSpawnOpts.env;
  assert.strictEqual(Object.getPrototypeOf(daemonEnv), null);
  assert.strictEqual(daemonEnv.NODE_OPTIONS, undefined);
  assert.strictEqual(daemonEnv.LD_PRELOAD, undefined);
  assert.strictEqual(daemonEnv.INTERCOM_MESH_DIR, meshDir);
  assert.strictEqual(daemonEnv.INTERCOM_API_TOKEN, 'daemon-admin-token-xyz');
});
