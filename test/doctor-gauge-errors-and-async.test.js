// test/doctor-gauge-errors-and-async.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { MetricsRegistry, metrics } = require('../src/core/metrics');
const { runDoctorDiagnostics } = require('../src/core/doctor');
const { registerAgent, listActiveAgents } = require('../src/core/registry');
const { IntercomDaemon } = require('../src/core/daemon');
const { diagnoseMesh } = require('../src/controllers/autowake');
const { runDoctor } = require('../src/cli');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('./helpers/isolated-env');

function captureStderr(t) {
  const chunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  t.after(() => {
    process.stderr.write = origWrite;
  });
  return {
    lines() {
      return chunks.join('').split('\n').filter(Boolean);
    },
    reset() {
      chunks.length = 0;
    }
  };
}

function captureConsoleLog(t) {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => {
    console.log = origLog;
  });
  return {
    out() {
      return lines.join('\n');
    },
    reset() {
      lines.length = 0;
    }
  };
}

function getBackgroundErrorCount(reg, subsystem = 'metrics_gauge_scan') {
  for (const c of reg.counters.values()) {
    if (c.name === 'intercom_background_errors_total' && c.labels && c.labels.subsystem === subsystem) {
      return c.value;
    }
  }
  return 0;
}

function getGaugeValue(reg, name) {
  for (const g of reg.gauges.values()) {
    if (g.name === name) return g.value;
  }
  return undefined;
}

test('gatherFilesystemGauges and gatherFilesystemGaugesSync report SecurityError on symlinked dlq/, throttle logs, skip cache, and preserve valid gauges', async (t) => {
  if (process.platform === 'win32') return;
  const iso = withIsolatedMeshEnv(t, 'intercom-gauge-sec-');
  const stderrCap = captureStderr(t);

  const reg = new MetricsRegistry(iso.meshDir);

  // Seed healthy baseline gauges (e.g. 2 DLQ messages, 1 active lock)
  const dlqDir = path.join(iso.meshDir, 'dlq');
  const locksDir = path.join(iso.meshDir, 'locks');
  fs.mkdirSync(dlqDir, { recursive: true });
  fs.mkdirSync(locksDir, { recursive: true });
  fs.writeFileSync(path.join(dlqDir, 'd1.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(dlqDir, 'd2.json'), '{}', 'utf8');
  fs.mkdirSync(path.join(locksDir, 'agent1.lock'), { recursive: true });

  const healthySnap = await reg.syncLiveGaugesAsync(iso.meshDir, { forceRefresh: true });
  assert.deepEqual(healthySnap.scanErrors, []);
  assert.equal(getGaugeValue(reg, 'intercom_dlq_messages_total'), 2);
  assert.equal(getGaugeValue(reg, 'intercom_active_locks_total'), 1);

  // Replace dlq/ with a symlink pointing outside meshDir
  fs.rmSync(dlqDir, { recursive: true, force: true });
  const outsideDlq = path.join(iso.root, 'outside-dlq');
  fs.mkdirSync(outsideDlq, { recursive: true });
  fs.symlinkSync(outsideDlq, dlqDir, 'dir');

  // Force refresh to bypass previous healthy cache
  stderrCap.reset();
  const asyncBroken = await reg.syncLiveGaugesAsync(iso.meshDir, { forceRefresh: true });
  assert.ok(asyncBroken.scanErrors.length >= 1);
  const dlqErr = asyncBroken.scanErrors.find((e) => e.subdir === 'dlq');
  assert.ok(dlqErr, 'expected scanError for dlq');
  assert.equal(dlqErr.isSecurityError, true);
  assert.equal(dlqErr.errorName, 'SecurityError');
  assert.ok(getBackgroundErrorCount(reg) >= 1);

  // Structured JSON log emitted to stderr
  const firstLogs = stderrCap.lines().map((l) => JSON.parse(l));
  assert.ok(firstLogs.some((r) => r.subsystem === 'metrics_gauge_scan' && r.event === 'metrics_gauge_scan_error'));

  // Valid prior gauge for dlq must NOT be overwritten with 0; unaffected locks gauge still updates
  assert.equal(getGaugeValue(reg, 'intercom_dlq_messages_total'), 2);
  assert.equal(getGaugeValue(reg, 'intercom_active_locks_total'), 1);

  // Failed snapshot must NOT be cached in _gaugeCache
  assert.equal(reg._gaugeCache.size, 0);

  // Second call within throttle window increments counter again, still scans fresh, and throttles stderr
  const countBeforeSecond = getBackgroundErrorCount(reg);
  stderrCap.reset();
  const asyncBroken2 = await reg.gatherFilesystemGauges(iso.meshDir);
  assert.ok(asyncBroken2.scanErrors.some((e) => e.subdir === 'dlq' && e.isSecurityError));
  assert.ok(getBackgroundErrorCount(reg) > countBeforeSecond);
  assert.equal(stderrCap.lines().length, 0, 'repeated scan errors within throttle window should not flood stderr');

  // Sync variant also populates scanErrors and increments counter
  const countBeforeSync = getBackgroundErrorCount(reg);
  const syncBroken = reg.syncLiveGauges(iso.meshDir);
  assert.ok(syncBroken.scanErrors.some((e) => e.subdir === 'dlq' && e.isSecurityError));
  assert.ok(getBackgroundErrorCount(reg) > countBeforeSync);
  assert.equal(getGaugeValue(reg, 'intercom_dlq_messages_total'), 2);
});

test('gatherFilesystemGauges and gatherFilesystemGaugesSync report EACCES on chmod 000 locks/ and preserve prior lock gauge', async (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
  const iso = withIsolatedMeshEnv(t, 'intercom-gauge-eacces-');
  const stderrCap = captureStderr(t);

  const reg = new MetricsRegistry(iso.meshDir);
  const locksDir = path.join(iso.meshDir, 'locks');
  fs.mkdirSync(path.join(locksDir, 'held.lock'), { recursive: true });

  const healthySnap = await reg.syncLiveGaugesAsync(iso.meshDir, { forceRefresh: true });
  assert.equal(healthySnap.activeLocks, 1);
  assert.equal(getGaugeValue(reg, 'intercom_active_locks_total'), 1);

  fs.chmodSync(locksDir, 0o000);
  t.after(() => {
    try { fs.chmodSync(locksDir, 0o700); } catch {}
  });

  stderrCap.reset();
  const brokenAsync = await reg.syncLiveGaugesAsync(iso.meshDir, { forceRefresh: true });
  const locksErr = brokenAsync.scanErrors.find((e) => e.subdir === 'locks');
  assert.ok(locksErr, 'expected scanError for locks');
  assert.equal(locksErr.code, 'EACCES');
  assert.equal(locksErr.isSecurityError, false);
  assert.equal(getGaugeValue(reg, 'intercom_active_locks_total'), 1, 'prior valid lock gauge should not be overwritten with 0');
  assert.ok(getBackgroundErrorCount(reg) >= 1);
  assert.ok(stderrCap.lines().some((l) => l.includes('metrics_gauge_scan')));
  assert.equal(reg._gaugeCache.size, 0);

  const brokenSync = reg.syncLiveGauges(iso.meshDir);
  assert.ok(brokenSync.scanErrors.some((e) => e.subdir === 'locks' && e.code === 'EACCES'));
  assert.equal(getGaugeValue(reg, 'intercom_active_locks_total'), 1);
});

test('absent optional subdirectories (ENOENT) on fresh mesh produce zero counts, empty scanErrors, zero logs, and HEALTHY status', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-gauge-enoent-');
  const stderrCap = captureStderr(t);

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const freshMeshDir = path.join(iso.root, 'fresh-mesh');
  fs.mkdirSync(freshMeshDir, { recursive: true });

  const reg = new MetricsRegistry(freshMeshDir);
  stderrCap.reset();
  const snap = await reg.gatherFilesystemGauges(freshMeshDir, { forceRefresh: true });
  assert.equal(snap.activeMailboxes, 0);
  assert.equal(snap.dlqCount, 0);
  assert.equal(snap.dlqPoisonCount, 0);
  assert.equal(snap.activeLocks, 0);
  assert.deepEqual(snap.scanErrors, []);
  assert.equal(getBackgroundErrorCount(reg), 0);
  assert.equal(stderrCap.lines().length, 0);

  const diag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: freshMeshDir,
    includeBrokerProbe: false,
    includeRegistry: true,
    includeMailboxes: true,
    forceRefresh: true
  });
  assert.equal(diag.status, 'HEALTHY');
  assert.deepEqual(diag.issues, []);
  assert.equal(diag.storage.securityOk, true);
});

test('runDoctorDiagnostics reports UNHEALTHY on symlinked dlq/ or registry/ and DEGRADED on chmod 000 locks/', async (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
  const iso = withIsolatedMeshEnv(t, 'intercom-doctor-broken-');
  captureStderr(t);

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  // 1. Symlinked dlq/ -> UNHEALTHY + storage.securityOk === false
  const symlinkMesh = path.join(iso.root, 'mesh-symlink-dlq');
  const outsideDir = path.join(iso.root, 'outside-target');
  fs.mkdirSync(symlinkMesh, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(symlinkMesh, 'dlq'), 'dir');

  const symDiag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: symlinkMesh,
    includeBrokerProbe: false,
    forceRefresh: true
  });
  assert.equal(symDiag.status, 'UNHEALTHY');
  assert.equal(symDiag.storage.securityOk, false);
  assert.ok(symDiag.issues.some((i) => /dlq/i.test(i) && /security/i.test(i)));

  // 2. Symlinked registry/ with includeRegistry: true -> caught cleanly, UNHEALTHY
  const regSymMesh = path.join(iso.root, 'mesh-symlink-reg');
  fs.mkdirSync(regSymMesh, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(regSymMesh, 'registry'), 'dir');

  const regSymDiag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: regSymMesh,
    includeBrokerProbe: false,
    includeRegistry: true,
    forceRefresh: true
  });
  assert.equal(regSymDiag.status, 'UNHEALTHY');
  assert.equal(regSymDiag.storage.securityOk, false);
  assert.deepEqual(regSymDiag.agents, []);
  assert.ok(regSymDiag.issues.some((i) => /registry/i.test(i) && /security/i.test(i)));

  // 3. chmod 000 locks/ -> DEGRADED + descriptive EACCES issue
  const eaccesMesh = path.join(iso.root, 'mesh-eacces-locks');
  const locksDir = path.join(eaccesMesh, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  fs.chmodSync(locksDir, 0o000);
  t.after(() => {
    try { fs.chmodSync(locksDir, 0o700); } catch {}
  });

  const eaccesDiag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: eaccesMesh,
    includeBrokerProbe: false,
    forceRefresh: true
  });
  assert.equal(eaccesDiag.status, 'DEGRADED');
  assert.equal(eaccesDiag.storage.securityOk, true);
  assert.ok(eaccesDiag.issues.some((i) => /locks/i.test(i) && /EACCES/i.test(i)));
});

test('custom meshDir isolates listActiveAgents, runDoctorDiagnostics, and diagnoseMesh from global mesh', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-doctor-isolate-');

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  // Populate global mesh with an agent and mailbox
  await registerAgent({ name: 'global_agent', ide: 'vscode', role: 'worker', pid: process.pid, meshDir: iso.meshDir });
  const globalInbox = path.join(iso.meshDir, 'inbox', 'global_agent');
  fs.mkdirSync(globalInbox, { recursive: true });
  fs.writeFileSync(
    path.join(globalInbox, `${Date.now()}_11111111-1111-4111-8111-111111111111.json`),
    JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', from: 'tester', to: 'global_agent', message: 'hello global', read: false }),
    'utf8'
  );

  // Create separate custom meshDir with only its own agent and mailbox
  const customMeshDir = path.join(iso.root, 'custom-mesh');
  fs.mkdirSync(customMeshDir, { recursive: true });
  await registerAgent({ name: 'custom_agent', ide: 'cursor', role: 'worker', pid: process.pid, meshDir: customMeshDir });
  const customInbox = path.join(customMeshDir, 'inbox', 'custom_agent');
  fs.mkdirSync(customInbox, { recursive: true });
  fs.writeFileSync(
    path.join(customInbox, `${Date.now()}_22222222-2222-4222-8222-222222222222.json`),
    JSON.stringify({ id: '22222222-2222-4222-8222-222222222222', from: 'tester', to: 'custom_agent', message: 'hello custom', read: false }),
    'utf8'
  );

  // 1. listActiveAgents({ meshDir: customMeshDir })
  const customAgents = await listActiveAgents({ meshDir: customMeshDir });
  assert.deepEqual(customAgents.map((a) => a.name), ['custom_agent']);

  // 2. runDoctorDiagnostics({ meshDir: customMeshDir, includeRegistry: true, includeMailboxes: true })
  const diag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: customMeshDir,
    includeBrokerProbe: false,
    includeRegistry: true,
    includeMailboxes: true,
    forceRefresh: true
  });
  assert.deepEqual(diag.agents.map((a) => a.name), ['custom_agent']);
  assert.deepEqual(diag.mailboxes.map((m) => m.name), ['custom_agent']);

  // 3. diagnoseMesh({ meshDir: customMeshDir })
  const meshDiag = await diagnoseMesh({
    port: daemon.port,
    meshDir: customMeshDir,
    includeBrokerProbe: false,
    forceRefresh: true
  });
  assert.deepEqual(meshDiag.mailboxes.map((m) => m.name), ['custom_agent']);
});

test('runDoctorDiagnostics makes zero synchronous FS calls (mkdirSync, accessSync, lstatSync, realpathSync)', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-doctor-nosync-');

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const syncCalls = { mkdirSync: 0, accessSync: 0, lstatSync: 0, realpathSync: 0 };
  const orig = {
    mkdirSync: fs.mkdirSync,
    accessSync: fs.accessSync,
    lstatSync: fs.lstatSync,
    realpathSync: fs.realpathSync
  };
  fs.mkdirSync = (...args) => { syncCalls.mkdirSync++; return orig.mkdirSync.apply(fs, args); };
  fs.accessSync = (...args) => { syncCalls.accessSync++; return orig.accessSync.apply(fs, args); };
  fs.lstatSync = (...args) => { syncCalls.lstatSync++; return orig.lstatSync.apply(fs, args); };
  fs.realpathSync = (...args) => { syncCalls.realpathSync++; return orig.realpathSync.apply(fs, args); };
  t.after(() => {
    fs.mkdirSync = orig.mkdirSync;
    fs.accessSync = orig.accessSync;
    fs.lstatSync = orig.lstatSync;
    fs.realpathSync = orig.realpathSync;
  });

  const diag = await runDoctorDiagnostics({
    port: daemon.port,
    meshDir: iso.meshDir,
    includeBrokerProbe: false,
    forceRefresh: true
  });
  assert.equal(diag.status, 'HEALTHY');
  assert.deepEqual(syncCalls, { mkdirSync: 0, accessSync: 0, lstatSync: 0, realpathSync: 0 });
});

test('runDoctorDiagnostics reuses 1500ms gauge cache across 20 sequential polls, while ?refresh=1 and CLI runDoctor bypass cache', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-doctor-cache-');
  const logCap = captureConsoleLog(t);

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  process.env.INTERCOM_PORT = String(daemon.port);

  metrics.invalidateGaugeCache();

  // Spy on fs.promises.readdir to count underlying filesystem scans
  let readdirCalls = 0;
  const origReaddir = fs.promises.readdir;
  fs.promises.readdir = (...args) => {
    readdirCalls++;
    return origReaddir.apply(fs.promises, args);
  };
  t.after(() => {
    fs.promises.readdir = origReaddir;
  });

  // 20 sequential polls within 1500ms TTL should trigger at most 1 gauge scan (<= 4 readdir calls for inbox/dlq/poison/locks)
  for (let i = 0; i < 20; i++) {
    const diag = await runDoctorDiagnostics({
      port: daemon.port,
      meshDir: iso.meshDir,
      includeBrokerProbe: false
    });
    assert.equal(diag.status, 'HEALTHY');
  }
  assert.ok(readdirCalls <= 4, `expected at most 1 gauge scan (<= 4 readdir calls), got ${readdirCalls}`);

  // Restore spy before HTTP/CLI refresh checks
  fs.promises.readdir = origReaddir;

  // Add a poison-pill file while cache is warm
  const poisonDir = path.join(iso.meshDir, 'dlq', 'poison');
  fs.mkdirSync(poisonDir, { recursive: true });
  const poisonFile = path.join(poisonDir, 'p1.json');
  fs.writeFileSync(poisonFile, JSON.stringify({ id: 'p1' }), 'utf8');

  // GET /api/intercom/doctor?refresh=1 must bypass cache and immediately report DEGRADED + 1 poison pill
  const refreshedRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/doctor?refresh=1`, {
    headers: { Authorization: `Bearer ${daemon.authToken}` }
  });
  assert.equal(refreshedRes.status, 200);
  const refreshedBody = await refreshedRes.json();
  assert.equal(refreshedBody.status, 'DEGRADED');
  assert.equal(refreshedBody.dlqPoisonCount, 1);

  // Remove poison pill while cache is still warm -> CLI runDoctor must bypass cache and report HEALTHY immediately
  fs.unlinkSync(poisonFile);
  logCap.reset();
  await runDoctor();
  assert.match(logCap.out(), /Result: HEALTHY/);
  assert.match(logCap.out(), /CLEAN \(0 failed messages, 0 poison-pill quarantined\)/);
});

test('diagnoseMesh runs Pi broker, OpenCode, and Hermes probes concurrently instead of stacking timeouts serially', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-doctor-parallel-');

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const delayMs = 220;
  const slowOpencode = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify([{ id: 's1' }]));
    }, delayMs);
  });
  const slowHermes = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ data: [] }));
    }, delayMs);
  });

  const ocPort = await listenEphemeral(slowOpencode);
  const hermesPort = await listenEphemeral(slowHermes);

  const prevOc = process.env.OPENCODE_URL;
  const prevHermes = process.env.HERMES_URL;
  process.env.OPENCODE_URL = `http://127.0.0.1:${ocPort}`;
  process.env.HERMES_URL = `http://127.0.0.1:${hermesPort}`;

  t.after(async () => {
    if (prevOc === undefined) delete process.env.OPENCODE_URL;
    else process.env.OPENCODE_URL = prevOc;
    if (prevHermes === undefined) delete process.env.HERMES_URL;
    else process.env.HERMES_URL = prevHermes;
    await Promise.all([closeServer(slowOpencode), closeServer(slowHermes)]);
  });

  // Hanging Pi broker socket that never connects and triggers brokerTimeoutMs (260ms)
  const hangingConnectSocket = () => {
    const fakeSocket = new EventEmitter();
    fakeSocket.destroy = () => {};
    fakeSocket.end = () => {};
    return fakeSocket;
  };

  const startedAt = Date.now();
  const diag = await diagnoseMesh({
    port: daemon.port,
    meshDir: iso.meshDir,
    brokerTimeoutMs: 260,
    connectSocket: hangingConnectSocket,
    forceRefresh: true
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(diag.services.piBroker.status, 'TIMEOUT');
  assert.equal(diag.services.opencodeApi.status, 'ONLINE');
  assert.equal(diag.services.hermesGateway.status, 'ONLINE');
  assert.equal(diag.services.intercomDaemon.status, 'ONLINE');

  // Serial sum would be >= 260 + 220 + 220 = 700ms; parallel should finish well under 550ms
  assert.ok(
    elapsedMs < 550,
    `expected parallel probes to complete under 550ms (max probe ~260ms), took ${elapsedMs}ms`
  );
});
