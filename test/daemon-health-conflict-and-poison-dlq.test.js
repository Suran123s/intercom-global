const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { IntercomDaemon, getDaemonStatus } = require('../src/core/daemon');
const { run, runDoctor } = require('../src/cli');
const { diagnoseMesh } = require('../src/controllers/autowake');
const { withIsolatedMeshEnv, getFreePort, listenEphemeral, closeServer } = require('./helpers/isolated-env');

function captureConsole(t) {
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const err = [];
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  const prevExitCode = process.exitCode;
  t.after(() => {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExitCode;
  });
  return {
    out: () => out.join('\n'),
    err: () => err.join('\n'),
    reset: () => {
      out.length = 0;
      err.length = 0;
      process.exitCode = undefined;
    }
  };
}

test('getDaemonStatus returns running: false and conflict: true for non-Intercom HTTP servers', async (t) => {
  const conflictServers = [
    {
      name: '404 HTML page',
      handler: (req, res) => {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html><body>Not Found</body></html>');
      }
    },
    {
      name: '500 plain text',
      handler: (req, res) => {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
      }
    },
    {
      name: '200 unrelated JSON',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'other-app' }));
      }
    },
    {
      name: '200 JSON with status ONLINE but missing integer pid',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ONLINE', pid: 'not-a-pid' }));
      }
    },
    {
      name: '200 non-JSON HTML',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Foreign App</h1>');
      }
    },
    {
      name: '200 oversized payload (>64KB)',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('A'.repeat(70 * 1024));
      }
    }
  ];

  for (const tc of conflictServers) {
    await t.test(tc.name, async (st) => {
      const srv = http.createServer(tc.handler);
      const port = await listenEphemeral(srv);
      st.after(() => closeServer(srv));

      const status = await getDaemonStatus(port);
      assert.equal(status.running, false);
      assert.equal(status.conflict, true);
      assert.equal(status.state, 'port_conflict');
      assert.equal(status.details, null);
      assert.ok(typeof status.reason === 'string' && status.reason.length > 0);
    });
  }
});

test('getDaemonStatus returns running: true, conflict: false for healthy IntercomDaemon and offline for unused port', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-health-valid-');
  const freePort = await getFreePort();

  const offline = await getDaemonStatus(freePort);
  assert.equal(offline.running, false);
  assert.equal(offline.conflict, false);
  assert.equal(offline.state, 'offline');
  assert.equal(offline.details, null);

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const online = await getDaemonStatus(daemon.port);
  assert.equal(online.running, true);
  assert.equal(online.conflict, false);
  assert.equal(online.state, 'running');
  assert.equal(online.details.status, 'ONLINE');
  assert.equal(online.details.pid, process.pid);
  assert.equal(online.details.port, daemon.port);
});

test('IntercomDaemon.start rejects with raw EADDRINUSE (not EADDRINUSE_HEALTHY) when a foreign HTTP 200 server occupies the port', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-check-existing-foreign-');
  const foreign = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listenEphemeral(foreign);
  t.after(() => closeServer(foreign));

  const daemon = new IntercomDaemon({ port, compactIntervalMs: 0 });
  await assert.rejects(
    () => daemon.start(),
    (err) => err && err.code === 'EADDRINUSE'
  );
});

test('CLI daemon start and daemon status report port conflicts clearly without PID: undefined or [DAEMON ONLINE]', async (t) => {
  const cap = captureConsole(t);
  withIsolatedMeshEnv(t, 'intercom-cli-conflict-');

  const foreign = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html>Not Found</html>');
  });
  const port = await listenEphemeral(foreign);
  t.after(() => closeServer(foreign));

  // daemon start -> port conflict error, exitCode 1, no PID: undefined
  cap.reset();
  await run(['daemon', 'start', '--port', String(port)]);
  assert.equal(process.exitCode, 1);
  assert.match(cap.err(), /Port conflict/i);
  assert.doesNotMatch(cap.out(), /PID:\s*undefined/);
  assert.doesNotMatch(cap.err(), /PID:\s*undefined/);

  // daemon status -> port conflict notice, not [DAEMON ONLINE]
  cap.reset();
  await run(['daemon', 'status', '--port', String(port)]);
  assert.match(cap.out(), /\[DAEMON PORT CONFLICT\]/);
  assert.doesNotMatch(cap.out(), /\[DAEMON ONLINE\]/);
  assert.doesNotMatch(cap.out(), /PID\s*:\s*undefined/);
});

test('CLI metrics and peers skip foreign servers immediately on port conflict without waiting 1500ms', async (t) => {
  const cap = captureConsole(t);
  let metricsHit = false;
  let peersHit = false;

  const foreign = http.createServer((req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not intercom');
      return;
    }
    if (req.url && req.url.startsWith('/metrics')) {
      metricsHit = true;
      // Intentionally stall to catch any mistaken fetch
      return;
    }
    if (req.url === '/api/intercom/peers') {
      peersHit = true;
      // Intentionally stall to catch any mistaken fetch
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listenEphemeral(foreign);
  t.after(() => closeServer(foreign));

  withIsolatedMeshEnv(t, 'intercom-cli-conflict-fastfallback-', { port });

  // metrics --json
  cap.reset();
  const t0 = Date.now();
  await run(['metrics', '--json']);
  const metricsJsonElapsed = Date.now() - t0;
  const metricsData = JSON.parse(cap.out());
  assert.equal(metricsData.daemonRunning, false);
  assert.equal(metricsData.source, 'local-fallback');
  assert.equal(metricsHit, false, 'intercom metrics must not query /metrics on a conflicting server');
  assert.ok(metricsJsonElapsed < 1000, `Expected immediate fallback, took ${metricsJsonElapsed}ms`);

  // metrics (Prometheus text)
  cap.reset();
  const t1 = Date.now();
  await run(['metrics']);
  const metricsTextElapsed = Date.now() - t1;
  assert.match(cap.err(), /port conflict/i);
  assert.match(cap.out(), /intercom_/);
  assert.equal(metricsHit, false);
  assert.ok(metricsTextElapsed < 1000, `Expected immediate fallback, took ${metricsTextElapsed}ms`);

  // peers
  cap.reset();
  const t2 = Date.now();
  await run(['peers']);
  const peersElapsed = Date.now() - t2;
  assert.match(cap.out(), /No live Fast-Path SSE streams connected/);
  assert.equal(peersHit, false, 'intercom peers must not query /api/intercom/peers on a conflicting server');
  assert.ok(peersElapsed < 1000, `Expected immediate fallback, took ${peersElapsed}ms`);
});

test('CLI doctor reports port conflicts and quarantined mesh/dlq/poison/ messages as DEGRADED, and HEALTHY when clean', async (t) => {
  const cap = captureConsole(t);
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-doctor-poison-');

  // 1. Port conflict reported in doctor
  const foreign = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ foreign: true }));
  });
  const foreignPort = await listenEphemeral(foreign);
  t.after(() => closeServer(foreign));
  process.env.INTERCOM_PORT = String(foreignPort);

  cap.reset();
  await runDoctor();
  assert.match(cap.out(), /PORT CONFLICT/);
  assert.doesNotMatch(cap.out(), /ONLINE \(PID undefined/);
  assert.match(cap.out(), /Result: DEGRADED/);

  const conflictDiag = await diagnoseMesh({ port: foreignPort });
  assert.equal(conflictDiag.status, 'DEGRADED');
  assert.equal(conflictDiag.services.intercomDaemon.status, 'PORT_CONFLICT');
  assert.ok(conflictDiag.issues.some((i) => /port conflict/i.test(i)));

  // 2. Healthy daemon + quarantined poison-pill messages in mesh/dlq/poison/ -> DEGRADED
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());
  process.env.INTERCOM_PORT = String(daemon.port);

  const poisonDir = path.join(meshDir, 'dlq', 'poison');
  fs.mkdirSync(poisonDir, { recursive: true });
  fs.writeFileSync(path.join(poisonDir, 'poison-1.json'), JSON.stringify({ id: 'p1', reason: 'corrupt' }), 'utf8');
  fs.writeFileSync(path.join(poisonDir, 'poison-2.json'), JSON.stringify({ id: 'p2', reason: 'corrupt' }), 'utf8');

  cap.reset();
  await runDoctor();
  assert.match(cap.out(), /0 failed messages, 2 poison-pill quarantined/);
  assert.match(cap.out(), /2 quarantined poison-pill message\(s\)/);
  assert.match(cap.out(), /Result: DEGRADED/);
  assert.doesNotMatch(cap.out(), /Result: HEALTHY/);

  const httpDegradedRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/doctor`, {
    headers: { Authorization: `Bearer ${daemon.authToken}` }
  });
  assert.equal(httpDegradedRes.status, 200);
  const httpDegraded = await httpDegradedRes.json();
  assert.equal(httpDegraded.status, 'DEGRADED');
  assert.equal(httpDegraded.services.intercomDaemon.status, 'ONLINE');
  assert.equal(httpDegraded.dlqCount, 0);
  assert.equal(httpDegraded.dlqPoisonCount, 2);
  assert.ok(httpDegraded.issues.some((i) => /2 quarantined poison-pill message\(s\)/.test(i)));

  // 3. Remove poison-pill files -> HEALTHY with exit code 0
  fs.unlinkSync(path.join(poisonDir, 'poison-1.json'));
  fs.unlinkSync(path.join(poisonDir, 'poison-2.json'));

  cap.reset();
  await runDoctor();
  assert.match(cap.out(), /CLEAN \(0 failed messages, 0 poison-pill quarantined\)/);
  assert.match(cap.out(), /Result: HEALTHY/);
  assert.ok(!process.exitCode || process.exitCode === 0);

  const httpHealthyRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/doctor`, {
    headers: { Authorization: `Bearer ${daemon.authToken}` }
  });
  assert.equal(httpHealthyRes.status, 200);
  const httpHealthy = await httpHealthyRes.json();
  assert.equal(httpHealthy.status, 'HEALTHY');
  assert.equal(httpHealthy.dlqCount, 0);
  assert.equal(httpHealthy.dlqPoisonCount, 0);
  assert.deepEqual(httpHealthy.issues, []);
});
