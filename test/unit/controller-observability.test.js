// test/unit/controller-observability.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const {
  wakeCloudAgent,
  wakeOpenCodeAgent,
  wakeHermesAgent,
  resetCloudWakeRateLimit
} = require('../../src/controllers/autowake');
const { Interrupter } = require('../../src/core/interrupter');
const { MetricsRegistry, metrics } = require('../../src/core/metrics');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer,
  getFreePort
} = require('../helpers/isolated-env');

let originalConsoleLog;
test.before(() => {
  originalConsoleLog = console.log;
  console.log = () => {};
});
test.after(() => {
  if (originalConsoleLog) {
    console.log = originalConsoleLog;
  }
});

function captureStderr() {
  const lines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  return {
    lines,
    raw() {
      return lines.join('');
    },
    parseRecords() {
      return lines
        .join('')
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => JSON.parse(l));
    },
    restore() {
      process.stderr.write = origWrite;
    }
  };
}

function getCounterValue(name, labels) {
  const normalized = metrics._normalizeLabels(labels);
  const key = metrics._seriesKey(name, normalized);
  const entry = metrics.counters.get(key);
  return entry ? entry.value : 0;
}

test('wakeCloudAgent returns delivered: false on HTTP 403 and network errors, redacts DEVIN_API_KEY, and increments wake metrics', async (t) => {
  const prevAllow = process.env.INTERCOM_ALLOW_CLOUD_WAKE;
  const prevKey = process.env.DEVIN_API_KEY;
  const origFetch = global.fetch;

  const secretKey = 'devin-live-secret-token-987654';
  process.env.INTERCOM_ALLOW_CLOUD_WAKE = '1';
  process.env.DEVIN_API_KEY = secretKey;
  resetCloudWakeRateLimit();

  const stderr = captureStderr();
  t.after(() => {
    stderr.restore();
    global.fetch = origFetch;
    resetCloudWakeRateLimit();
    if (prevAllow === undefined) delete process.env.INTERCOM_ALLOW_CLOUD_WAKE; else process.env.INTERCOM_ALLOW_CLOUD_WAKE = prevAllow;
    if (prevKey === undefined) delete process.env.DEVIN_API_KEY; else process.env.DEVIN_API_KEY = prevKey;
  });

  // 1. HTTP 403 response
  let bodyCancelled = false;
  global.fetch = async () => ({
    ok: false,
    status: 403,
    body: {
      cancel: async () => { bodyCancelled = true; }
    }
  });

  const beforeHttpErr = getCounterValue('intercom_controller_wake_total', { channel: 'devin-cloud', status: 'http_error' });
  const res403 = await wakeCloudAgent('devin', 'hello', { rateLimit: { maxRequests: 10, windowMs: 60000 } });
  assert.equal(res403.delivered, false);
  assert.equal(res403.method, 'devin-cloud');
  assert.equal(res403.statusCode, 403);
  assert.match(res403.reason, /403/);
  assert.equal(bodyCancelled, true);
  assert.equal(
    getCounterValue('intercom_controller_wake_total', { channel: 'devin-cloud', status: 'http_error' }),
    beforeHttpErr + 1
  );

  // 2. Network error (even if error message accidentally embeds key, stderr must redact it)
  global.fetch = async () => {
    const err = new Error(`connect ECONNREFUSED Bearer ${secretKey}`);
    err.code = 'ECONNREFUSED';
    throw err;
  };

  const beforeNetErr = getCounterValue('intercom_controller_wake_total', { channel: 'devin-cloud', status: 'failed' });
  const resNet = await wakeCloudAgent('devin', 'hello', { rateLimit: { maxRequests: 10, windowMs: 60000 } });
  assert.equal(resNet.delivered, false);
  assert.equal(resNet.method, 'devin-cloud');
  assert.equal(resNet.errorCode, 'ECONNREFUSED');
  assert.match(resNet.reason, /ECONNREFUSED/i);
  assert.equal(
    getCounterValue('intercom_controller_wake_total', { channel: 'devin-cloud', status: 'failed' }),
    beforeNetErr + 1
  );

  // Verify structured logs emitted and DEVIN_API_KEY never appears in stderr
  const rawStderr = stderr.raw();
  assert.ok(!rawStderr.includes(secretKey), 'DEVIN_API_KEY must never appear in structured stderr logs');
  const records = stderr.parseRecords();
  assert.ok(records.some((r) => r.event === 'wake_http_error' && r.statusCode === 403));
  assert.ok(records.some((r) => r.event === 'wake_failed' && r.errorCode === 'ECONNREFUSED'));
});

test('wakeOpenCodeAgent and wakeHermesAgent report HTTP 500/503 status codes, log structured errors, and increment metrics', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-obs-rest-');
  const prevOc = process.env.OPENCODE_URL;
  const prevHermes = process.env.HERMES_URL;

  const ocServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { Connection: 'close' });
    res.end('Internal Server Error');
  });
  const hermesServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(503, { Connection: 'close' });
    res.end('Service Unavailable');
  });

  const ocPort = await listenEphemeral(ocServer);
  const hermesPort = await listenEphemeral(hermesServer);
  process.env.OPENCODE_URL = `http://127.0.0.1:${ocPort}`;
  process.env.HERMES_URL = `http://127.0.0.1:${hermesPort}`;

  const stderr = captureStderr();
  t.after(async () => {
    stderr.restore();
    if (prevOc === undefined) delete process.env.OPENCODE_URL; else process.env.OPENCODE_URL = prevOc;
    if (prevHermes === undefined) delete process.env.HERMES_URL; else process.env.HERMES_URL = prevHermes;
    await Promise.all([closeServer(ocServer), closeServer(hermesServer)]);
  });

  const beforeOc = getCounterValue('intercom_controller_wake_total', { channel: 'opencode-rest', status: 'http_error' });
  const ocRes = await new Promise((resolve) => wakeOpenCodeAgent('opencode', 'ping', resolve));
  assert.equal(ocRes.delivered, false);
  assert.equal(ocRes.statusCode, 500);
  assert.match(ocRes.reason, /HTTP 500/);
  assert.equal(
    getCounterValue('intercom_controller_wake_total', { channel: 'opencode-rest', status: 'http_error' }),
    beforeOc + 1
  );

  const beforeHermes = getCounterValue('intercom_controller_wake_total', { channel: 'hermes-gateway', status: 'http_error' });
  const hermesRes = await new Promise((resolve) => wakeHermesAgent('hermes', 'ping', resolve));
  assert.equal(hermesRes.delivered, false);
  assert.equal(hermesRes.statusCode, 503);
  assert.match(hermesRes.reason, /HTTP 503/);
  assert.equal(
    getCounterValue('intercom_controller_wake_total', { channel: 'hermes-gateway', status: 'http_error' }),
    beforeHermes + 1
  );

  const records = stderr.parseRecords();
  assert.ok(records.some((r) => r.event === 'wake_http_error' && r.statusCode === 500));
  assert.ok(records.some((r) => r.event === 'wake_http_error' && r.statusCode === 503));
});

test('Interrupter logs structured errors and records metrics across PTY, JSON-RPC, HTTP error/timeout, mesh, and corrupt flag parse failures', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-obs-interrupt-');

  const stderr = captureStderr();
  t.after(() => stderr.restore());

  // 1. HTTP 500 server + PTY write error + JSON-RPC write error (no \x03 on JSON-RPC) + Safe-Path fallback succeeds
  const errServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { Connection: 'close' });
    res.end('fail');
  });
  const errPort = await listenEphemeral(errServer);
  t.after(() => closeServer(errServer));

  const interrupter = new Interrupter({ port: errPort, meshDir });

  // PTY write failure
  const beforePtyFail = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'pty_stdin_preemption',
    status: 'failed'
  });
  const ptyRes = await interrupter.interruptAgent('worker-a', 'pivot', {
    mode: 'auto',
    childProcess: {
      stdin: {
        destroyed: false,
        write() { throw new Error('EPIPE pty write'); }
      }
    }
  });
  assert.equal(ptyRes.interrupted, true, 'Safe-Path mesh fallback must still deliver interrupt');
  assert.ok(ptyRes.details.ptyError);
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', {
      tier: 'pty_stdin_preemption',
      status: 'failed'
    }),
    beforePtyFail + 1
  );

  // JSON-RPC write failure (and verify no \x03 ever written)
  const jsonRpcWrites = [];
  const beforeRpcFail = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'jsonrpc_in_band_cancellation',
    status: 'failed'
  });
  const rpcRes = await interrupter.interruptAgent('worker-b', 'cancel', {
    mode: 'jsonrpc',
    skipHttp: true,
    fallbackToMesh: true,
    stream: {
      destroyed: false,
      write(chunk) {
        jsonRpcWrites.push(String(chunk));
        throw new Error('broken jsonrpc pipe');
      }
    }
  });
  assert.equal(rpcRes.interrupted, true);
  assert.ok(jsonRpcWrites.every((w) => !w.includes('\x03')));
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', {
      tier: 'jsonrpc_in_band_cancellation',
      status: 'failed'
    }),
    beforeRpcFail + 1
  );

  // HTTP timeout
  const hangingServer = http.createServer((req) => {
    req.resume();
    // Intentionally never respond to trigger timeout
  });
  const hangPort = await listenEphemeral(hangingServer);
  t.after(() => closeServer(hangingServer));

  const hangInterrupter = new Interrupter({ port: hangPort, meshDir });
  const beforeHttpTimeout = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'out_of_band_http_daemon',
    status: 'timeout'
  });
  const httpOk = await hangInterrupter.sendHttpInterrupt('worker-c', 'timeout-test', { httpTimeoutMs: 60 });
  assert.equal(httpOk.ok, false);
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', {
      tier: 'out_of_band_http_daemon',
      status: 'timeout'
    }),
    beforeHttpTimeout + 1
  );

  // Corrupt flag file parse error in consumeInterruptFlag
  const interruptsDir = path.join(meshDir, 'interrupts');
  fs.mkdirSync(interruptsDir, { recursive: true });
  fs.writeFileSync(path.join(interruptsDir, 'corrupt-flag.flag'), '{ not valid json', 'utf8');

  const beforeFlagFail = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'flag_consume',
    status: 'failed'
  });
  const consumed = await interrupter.consumeInterruptFlag('corrupt-flag');
  assert.equal(consumed, null);
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', {
      tier: 'flag_consume',
      status: 'failed'
    }),
    beforeFlagFail + 1
  );

  // Mesh write error (meshDir points to a regular file instead of directory)
  const blockingFile = path.join(meshDir, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'file', 'utf8');
  const badMeshInterrupter = new Interrupter({ port: await getFreePort(), meshDir: blockingFile });
  const beforeMeshFail = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'mesh',
    status: 'failed'
  });
  const meshFailRes = await badMeshInterrupter.interruptAgent('worker-d', 'mesh-fail', {
    mode: 'mesh',
    skipHttp: true
  });
  assert.equal(meshFailRes.interrupted, false);
  assert.ok(meshFailRes.details.meshError);
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', {
      tier: 'mesh',
      status: 'failed'
    }),
    beforeMeshFail + 1
  );

  const records = stderr.parseRecords();
  assert.ok(records.some((r) => r.event === 'interrupt_pty_failed'));
  assert.ok(records.some((r) => r.event === 'interrupt_jsonrpc_failed'));
  assert.ok(records.some((r) => r.event === 'interrupt_http_failed' && r.statusCode === 500));
  assert.ok(records.some((r) => r.event === 'interrupt_http_timeout' && r.errorCode === 'ETIMEDOUT'));
  assert.ok(records.some((r) => r.event === 'interrupt_flag_parse_failed'));
  assert.ok(records.some((r) => r.event === 'interrupt_mesh_failed'));
});

test('MetricsRegistry exposes controller counters in Prometheus format with bounded label cardinality', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-obs-prom-');
  const reg = new MetricsRegistry(meshDir);

  reg.recordWakeOutcome('devin-cloud', 'http_error');
  reg.recordWakeOutcome('untrusted-dynamic-url', 'weird-status');
  reg.recordInterruptOutcome('pty_stdin_preemption', 'failed');
  reg.recordControllerConfigError('agents_config', 'parse_error');

  // Exceed MAX_SPAWN_PROFILE_CARDINALITY (50) to verify overflow collapses to _other
  for (let i = 0; i < 60; i++) {
    reg.recordSpawnOutcome(`dynamic-profile-${i}`, 'failed');
  }

  const text = reg.formatPrometheus();
  assert.match(text, /# TYPE intercom_controller_wake_total counter/);
  assert.match(text, /intercom_controller_wake_total\{channel="devin-cloud",status="http_error"\} 1/);
  assert.match(text, /intercom_controller_wake_total\{channel="other",status="other"\} 1/);
  assert.match(text, /# TYPE intercom_controller_spawn_total counter/);
  assert.match(text, /intercom_controller_spawn_total\{profile="_other",status="failed"\} 10/);
  assert.match(text, /# TYPE intercom_controller_interrupt_total counter/);
  assert.match(text, /intercom_controller_interrupt_total\{status="failed",tier="pty_stdin_preemption"\} 1/);
  assert.match(text, /# TYPE intercom_controller_config_errors_total counter/);
  assert.match(text, /intercom_controller_config_errors_total\{reason="parse_error",source="agents_config"\} 1/);
});

test('Interrupter skips Tier 3 mesh attempt metrics on HTTP 200 success and records matching mesh counts on offline fallback and mesh mode', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-obs-mesh-guard-');

  const okServer = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({
      status: 'INTERRUPTED',
      details: {
        interrupted: true,
        method: 'mesh+safe_path_envelope+safe_path_flag_file',
        details: {
          tiersExecuted: ['mesh', 'safe_path_envelope', 'safe_path_flag_file']
        }
      }
    }));
  });
  const okPort = await listenEphemeral(okServer);
  t.after(() => closeServer(okServer));

  const onlineInterrupter = new Interrupter({ port: okPort, meshDir });

  // 1. auto, jsonrpc (no stream), and jsonrpc (fallbackToMesh: true) succeeding via HTTP 200
  const httpCases = [
    { label: 'auto', options: { mode: 'auto' } },
    { label: 'jsonrpc-no-stream', options: { mode: 'jsonrpc' } },
    {
      label: 'jsonrpc-fallbackToMesh',
      options: {
        mode: 'jsonrpc',
        fallbackToMesh: true,
        stream: { destroyed: false, write() {} }
      }
    }
  ];

  for (const tc of httpCases) {
    const beforeAttempted = getCounterValue('intercom_controller_interrupt_total', {
      tier: 'mesh',
      status: 'attempted'
    });
    const beforeSucceeded = getCounterValue('intercom_controller_interrupt_total', {
      tier: 'mesh',
      status: 'succeeded'
    });

    const res = await onlineInterrupter.interruptAgent('worker-http', `http-ok-${tc.label}`, tc.options);
    assert.equal(res.interrupted, true, `${tc.label} should succeed`);
    assert.ok(
      !res.details.tiersAttempted.includes('mesh'),
      `${tc.label} must not record local mesh attempt when HTTP succeeded`
    );
    assert.ok(
      res.details.tiersExecuted.includes('out_of_band_http_daemon'),
      `${tc.label} should record out_of_band_http_daemon in tiersExecuted`
    );
    assert.ok(
      res.details.tiersExecuted.includes('mesh'),
      `${tc.label} should preserve daemon-confirmed mesh tier in tiersExecuted`
    );

    const attemptedDelta = getCounterValue('intercom_controller_interrupt_total', {
      tier: 'mesh',
      status: 'attempted'
    }) - beforeAttempted;
    const succeededDelta = getCounterValue('intercom_controller_interrupt_total', {
      tier: 'mesh',
      status: 'succeeded'
    }) - beforeSucceeded;
    assert.equal(attemptedDelta, 0, `${tc.label} must not increment client mesh attempted counter on HTTP 200`);
    assert.equal(succeededDelta, 0, `${tc.label} must not increment client mesh succeeded counter on HTTP 200`);
    assert.equal(attemptedDelta, succeededDelta, `${tc.label} mesh attempted and succeeded deltas must match`);
  }

  // 2. Offline HTTP fallback still records matching attempted and succeeded mesh counts
  const offlinePort = await getFreePort();
  const offlineInterrupter = new Interrupter({ port: offlinePort, meshDir });
  const beforeOfflineAttempted = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'mesh',
    status: 'attempted'
  });
  const beforeOfflineSucceeded = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'mesh',
    status: 'succeeded'
  });

  const offlineRes = await offlineInterrupter.interruptAgent('worker-offline', 'offline-fallback', { mode: 'auto' });
  assert.equal(offlineRes.interrupted, true);
  assert.ok(offlineRes.details.tiersAttempted.includes('mesh'));
  assert.ok(offlineRes.details.tiersExecuted.includes('mesh'));
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', { tier: 'mesh', status: 'attempted' }),
    beforeOfflineAttempted + 1
  );
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', { tier: 'mesh', status: 'succeeded' }),
    beforeOfflineSucceeded + 1
  );

  // 3. Direct mode: 'mesh' still records matching attempted and succeeded mesh counts
  const beforeMeshAttempted = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'mesh',
    status: 'attempted'
  });
  const beforeMeshSucceeded = getCounterValue('intercom_controller_interrupt_total', {
    tier: 'mesh',
    status: 'succeeded'
  });

  const meshRes = await onlineInterrupter.interruptAgent('worker-mesh', 'direct-mesh', { mode: 'mesh' });
  assert.equal(meshRes.interrupted, true);
  assert.ok(meshRes.details.tiersAttempted.includes('mesh'));
  assert.ok(meshRes.details.tiersExecuted.includes('mesh'));
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', { tier: 'mesh', status: 'attempted' }),
    beforeMeshAttempted + 1
  );
  assert.equal(
    getCounterValue('intercom_controller_interrupt_total', { tier: 'mesh', status: 'succeeded' }),
    beforeMeshSucceeded + 1
  );
});
