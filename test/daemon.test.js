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
  probeHealthSync
} = require('../src/core/daemon-manager');
const { IntercomDaemon, stopDaemon: stopCoreDaemon, MAX_HEALTH_RESPONSE_BYTES } = require('../src/core/daemon');
const { matchesIntercomDaemonCommandLine, isIntercomDaemonProcess } = require('../src/core/daemon-log');
const { withIsolatedMeshEnv, getFreePort } = require('./helpers/isolated-env');

const IS_WIN = process.platform === 'win32';
const BIN_FILE = path.join(__dirname, '..', 'bin', 'intercom.js');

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

function spawnWedgedIntercomDaemon(t, port, workDir, extraPreloadCode = '', extraArgs = []) {
  const preloadFile = path.join(workDir, `wedged-preload-${port}-${Math.random().toString(16).slice(2)}.js`);
  const preloadSrc = `
    const Module = require('module');
    const origLoad = Module._load;
    Module._load = function(request, parent, isMain) {
      if (request === '../src/cli') return { run: () => {} };
      return origLoad.apply(this, arguments);
    };
    ${extraPreloadCode}
    console.log('READY');
    setInterval(() => {}, 1000);
  `;
  fs.writeFileSync(preloadFile, preloadSrc, 'utf8');
  const child = childProcess.spawn(
    process.execPath,
    ['-r', preloadFile, BIN_FILE, '__daemon_run', `--port=${port}`, ...extraArgs],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }
  );
  t.after(() => {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {}
    try {
      fs.unlinkSync(preloadFile);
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

test('stopDaemon falls back to SIGTERM for wedged Intercom daemon without HTTP server and cleans PID files', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-sigterm-');
  const port = await getFreePort();

  const child = spawnWedgedIntercomDaemon(t, port, root);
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

test('stopDaemon preserves PID files and returns error when wedged Intercom daemon ignores SIGTERM', async (t) => {
  if (IS_WIN) {
    t.skip('POSIX SIGTERM trap semantics do not apply on Windows');
    return;
  }
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-stuck-');
  const port = await getFreePort();

  const child = spawnWedgedIntercomDaemon(t, port, root, "process.on('SIGTERM', () => {});");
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
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-kill-err-');
  const port = await getFreePort();

  const child = spawnWedgedIntercomDaemon(t, port, root);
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

  // Spawn a wedged Intercom daemon child that swaps its own port PID file to a symlink on SIGTERM right before exiting
  const swapCode = `
    const fs = require('fs');
    const portPid = ${JSON.stringify(portPidFile)};
    const target = ${JSON.stringify(externalTarget)};
    process.on('SIGTERM', () => {
      try { fs.unlinkSync(portPid); } catch {}
      try { fs.symlinkSync(target, portPid); } catch {}
      process.exit(0);
    });
  `;
  const child = spawnWedgedIntercomDaemon(t, port, root, swapCode);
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

function startRecordingHttpServer(t, workDir, { statusCode = 200, contentType = 'text/plain', body = '' }) {
  const logFile = path.join(workDir, `http-requests-${Math.random().toString(16).slice(2)}.jsonl`);
  return new Promise((resolve, reject) => {
    const serverScript = `
      const http = require('http');
      const fs = require('fs');
      const [logFile, statusCodeRaw, contentType, body] = process.argv.slice(1);
      const statusCode = Number(statusCodeRaw);
      const server = http.createServer((req, res) => {
        fs.appendFileSync(logFile, JSON.stringify({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization || null
        }) + '\\n', 'utf8');
        res.writeHead(statusCode, { 'Content-Type': contentType });
        res.end(body);
      });
      server.listen(0, '127.0.0.1', () => {
        process.stdout.write('PORT:' + server.address().port + '\\n');
      });
    `;
    const child = childProcess.spawn(
      process.execPath,
      ['-e', serverScript, logFile, String(statusCode), contentType, String(body)],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    t.after(() => {
      try { process.kill(child.pid, 'SIGKILL'); } catch {}
      try { fs.unlinkSync(logFile); } catch {}
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for recording HTTP server (got: ${out})`)), 3000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const match = /PORT:(\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          port: Number(match[1]),
          readRequests: () => {
            if (!fs.existsSync(logFile)) return [];
            return fs.readFileSync(logFile, 'utf8')
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => JSON.parse(line));
          }
        });
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Recording HTTP server exited early (code=${code}, signal=${signal})`));
    });
  });
}

test('both stopDaemon implementations never send Authorization headers or shutdown POST to non-Intercom servers', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-stop-port-conflict-');

  const nonIntercomServer = await startRecordingHttpServer(t, root, {
    statusCode: 200,
    contentType: 'text/plain',
    body: 'unrelated service'
  });
  const conflictPort = nonIntercomServer.port;

  // Seed a default daemon.token (representing another active daemon) and a port token
  fs.writeFileSync(path.join(meshDir, 'daemon.token'), 'secret-default-token', 'utf8');
  fs.writeFileSync(path.join(meshDir, `daemon.${conflictPort}.token`), 'secret-port-token', 'utf8');

  // Case 1: No PID file on disk
  const mgrResNoPid = stopDaemon(conflictPort);
  assert.strictEqual(mgrResNoPid.status, 'port_conflict');
  assert.strictEqual(mgrResNoPid.port, conflictPort);
  assert.strictEqual(await stopCoreDaemon(conflictPort), false);

  // Case 2: Live unrelated PID tracked in daemon.<port>.pid
  const dummy = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(dummy, 'READY');
  fs.writeFileSync(
    path.join(meshDir, `daemon.${conflictPort}.pid`),
    JSON.stringify({ pid: dummy.pid, port: conflictPort }),
    'utf8'
  );

  const mgrResWithPid = stopDaemon(conflictPort);
  assert.strictEqual(mgrResWithPid.status, 'port_conflict');
  assert.strictEqual(mgrResWithPid.pid, dummy.pid);
  assert.strictEqual(await stopCoreDaemon(conflictPort), false);

  // Verify zero Authorization headers and zero /api/intercom/shutdown requests were sent
  const receivedRequests = nonIntercomServer.readRequests();
  assert.ok(receivedRequests.length >= 2, 'Expected health probe requests to reach the server');
  for (const r of receivedRequests) {
    assert.strictEqual(r.authorization, null, `Must never send Authorization header to non-Intercom server (got ${r.authorization} on ${r.method} ${r.url})`);
    assert.notStrictEqual(r.url, '/api/intercom/shutdown', 'Must never POST /api/intercom/shutdown to non-Intercom server');
  }

  // Dummy process must still be alive
  assert.doesNotThrow(() => process.kill(dummy.pid, 0), 'Unrelated process must not be killed on port conflict');
});

test('both stopDaemon implementations refuse to leak tokens or signal PID when health PID mismatches tracked PID', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-stop-pid-mismatch-');

  const dummy = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(dummy, 'READY');

  const mismatchedServer = await startRecordingHttpServer(t, root, {
    statusCode: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'ONLINE', pid: dummy.pid + 54321 })
  });
  const port = mismatchedServer.port;

  fs.writeFileSync(path.join(meshDir, 'daemon.token'), 'secret-default-token', 'utf8');
  fs.writeFileSync(path.join(meshDir, `daemon.${port}.token`), 'secret-port-token', 'utf8');
  fs.writeFileSync(path.join(meshDir, `daemon.${port}.pid`), JSON.stringify({ pid: dummy.pid, port }), 'utf8');

  const mgrRes = stopDaemon(port);
  assert.strictEqual(mgrRes.status, 'unverified_pid');
  assert.strictEqual(mgrRes.reason, 'pid_mismatch');
  assert.strictEqual(await stopCoreDaemon(port), false);

  const receivedRequests = mismatchedServer.readRequests();
  assert.ok(receivedRequests.length >= 2, 'Expected health probes to reach server');
  for (const r of receivedRequests) {
    assert.strictEqual(r.authorization, null, 'Must never send Authorization header on PID mismatch');
    assert.notStrictEqual(r.url, '/api/intercom/shutdown', 'Must never call shutdown on PID mismatch');
  }
  assert.doesNotThrow(() => process.kill(dummy.pid, 0), 'Mismatched tracked PID must remain alive');
});

test('both stopDaemon implementations refuse to send SIGTERM to recycled/non-Intercom live PIDs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-stop-recycled-pid-');
  const port = await getFreePort();

  const dummy = spawnDummyProcess(t, "console.log('READY'); setInterval(() => {}, 1000);");
  await waitForChildStdout(dummy, 'READY');

  const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
  fs.writeFileSync(portPidFile, JSON.stringify({ pid: dummy.pid, port }), 'utf8');

  const mgrRes = stopDaemon(port);
  assert.strictEqual(mgrRes.status, 'unverified_pid');
  assert.strictEqual(mgrRes.pid, dummy.pid);
  assert.strictEqual(mgrRes.reason, 'process_identity_mismatch');

  const coreRes = await stopCoreDaemon(port);
  assert.strictEqual(coreRes, false);

  assert.doesNotThrow(() => process.kill(dummy.pid, 0), 'Recycled non-Intercom PID must remain alive');
});

test('core daemon stopDaemon terminates wedged Intercom daemon, preserves PID files if SIGTERM ignored, and cleans stale dead PIDs', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-core-stop-lifecycle-');

  // 1. Stale dead PID -> cleans PID files and returns false
  const stalePort = await getFreePort();
  const stalePortPidFile = path.join(meshDir, `daemon.${stalePort}.pid`);
  const defaultPidFile = path.join(meshDir, 'daemon.pid');
  fs.writeFileSync(stalePortPidFile, JSON.stringify({ pid: 999999, port: stalePort }), 'utf8');
  fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: 999999, port: stalePort }), 'utf8');

  assert.strictEqual(await stopCoreDaemon(stalePort), false);
  assert.strictEqual(fs.existsSync(stalePortPidFile), false, 'Stale port PID file must be removed');
  assert.strictEqual(fs.existsSync(defaultPidFile), false, 'Stale default PID file must be removed');

  // 2. Wedged Intercom daemon -> terminates via SIGTERM and removes PID files
  const wedgedPort = await getFreePort();
  const wedgedChild = spawnWedgedIntercomDaemon(t, wedgedPort, root);
  await waitForChildStdout(wedgedChild, 'READY');
  const wedgedPidFile = path.join(meshDir, `daemon.${wedgedPort}.pid`);
  fs.writeFileSync(wedgedPidFile, JSON.stringify({ pid: wedgedChild.pid, port: wedgedPort }), 'utf8');

  assert.strictEqual(await stopCoreDaemon(wedgedPort), true);
  assert.strictEqual(fs.existsSync(wedgedPidFile), false, 'Wedged daemon PID file must be removed after exit');

  // 3. SIGTERM-trapping wedged Intercom daemon -> preserves PID files and returns false
  if (!IS_WIN) {
    const stuckPort = await getFreePort();
    const stuckChild = spawnWedgedIntercomDaemon(t, stuckPort, root, "process.on('SIGTERM', () => {});");
    await waitForChildStdout(stuckChild, 'READY');
    const stuckPidFile = path.join(meshDir, `daemon.${stuckPort}.pid`);
    fs.writeFileSync(stuckPidFile, JSON.stringify({ pid: stuckChild.pid, port: stuckPort }), 'utf8');
    fs.writeFileSync(defaultPidFile, JSON.stringify({ pid: stuckChild.pid, port: stuckPort }), 'utf8');

    assert.strictEqual(await stopCoreDaemon(stuckPort), false);
    assert.strictEqual(fs.existsSync(stuckPidFile), true, 'Surviving daemon port PID file must be preserved');
    assert.strictEqual(fs.existsSync(defaultPidFile), true, 'Surviving daemon default PID file must be preserved');
    assert.doesNotThrow(() => process.kill(stuckChild.pid, 0), 'Surviving SIGTERM-trapping daemon must still be alive');
  }
});

test('matchesIntercomDaemonCommandLine and isIntercomDaemonProcess verify Intercom daemons and fail closed', (t) => {
  assert.strictEqual(
    matchesIntercomDaemonCommandLine(['/usr/bin/node', '/app/bin/intercom.js', '__daemon_run', '--port=4150'], 4150),
    true
  );
  assert.strictEqual(
    matchesIntercomDaemonCommandLine(['node', '/app/src/cli.js', '__daemon_run', '--port', '4155'], 4155),
    true
  );
  assert.strictEqual(
    matchesIntercomDaemonCommandLine('"C:\\Program Files\\nodejs\\node.exe" "C:\\intercom\\bin\\intercom.js" __daemon_run --port=4200', 4200),
    true
  );
  assert.strictEqual(
    matchesIntercomDaemonCommandLine('/usr/local/bin/node /opt/intercom/bin/intercom.js daemon run --port=4150', 4150),
    true
  );
  // Port mismatch must fail closed
  assert.strictEqual(
    matchesIntercomDaemonCommandLine(['/usr/bin/node', '/app/bin/intercom.js', '__daemon_run', '--port=4151'], 4150),
    false
  );
  // Inline eval spoofing must fail closed
  assert.strictEqual(
    matchesIntercomDaemonCommandLine(['/usr/bin/node', '-e', 'bin/intercom.js __daemon_run --port=4150'], 4150),
    false
  );
  // Non-Intercom process must fail closed
  assert.strictEqual(
    matchesIntercomDaemonCommandLine(['/usr/bin/python3', 'server.py', '--port=4150'], 4150),
    false
  );
  // Invalid / non-existent PIDs must fail closed
  assert.strictEqual(isIntercomDaemonProcess(-1, 4150), false);
  assert.strictEqual(isIntercomDaemonProcess(0, 4150), false);
  assert.strictEqual(isIntercomDaemonProcess(9999999, 4150), false);
  assert.strictEqual(isIntercomDaemonProcess(process.pid, 4150), false);
});
