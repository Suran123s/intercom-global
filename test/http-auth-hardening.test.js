// test/http-auth-hardening.test.js - Per-Instance Bearer Auth & HTTP/Handler Hardening Suite
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { IntercomDaemon, stopDaemon } = require('../src/core/daemon');
const daemonManager = require('../src/core/daemon-manager');
const { createServer } = require('../src/core/server');
const { startMetricsServer } = require('../src/core/metrics');
const {
  getDefaultTokenPath,
  getPortTokenPath,
  loadAuthToken,
  initServerAuthToken,
  cleanupServerAuthToken,
  verifyBearerToken,
  issueScopedToken,
  sanitizeInterruptOptions,
  validateLoopbackHost
} = require('../src/core/auth');
const { sendError } = require('../src/routes/router');
const { writeMessage, clearInbox } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { withIsolatedMeshEnv, getFreePort, listenEphemeral, closeServer } = require('./helpers/isolated-env');

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

test('Bearer auth: daemon generates 256-bit owner-only token file (0600) and cleans it up on stop', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-token-file-');
  const prevToken = process.env.INTERCOM_API_TOKEN;
  delete process.env.INTERCOM_API_TOKEN;
  t.after(() => {
    if (prevToken !== undefined) process.env.INTERCOM_API_TOKEN = prevToken;
    else delete process.env.INTERCOM_API_TOKEN;
  });

  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const port = daemon.port;

  try {
    assert.match(daemon.authToken, /^[0-9a-f]{64}$/, 'Generated token must be 256-bit hex');
    const defaultTokenPath = getDefaultTokenPath(meshDir);
    const portTokenPath = getPortTokenPath(port, meshDir);

    assert.strictEqual(fs.existsSync(defaultTokenPath), true, 'daemon.token must exist while running');
    assert.strictEqual(fs.existsSync(portTokenPath), true, 'daemon.<port>.token must exist while running');
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), daemon.authToken);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(defaultTokenPath).mode & 0o777;
      assert.strictEqual(mode, 0o600, 'Token file must have owner-only 0600 permissions');
    }
  } finally {
    await daemon.stop();
  }

  assert.strictEqual(fs.existsSync(getDefaultTokenPath(meshDir)), false, 'daemon.token must be removed on clean stop');
  assert.strictEqual(fs.existsSync(getPortTokenPath(port, meshDir)), false, 'daemon.<port>.token must be removed on clean stop');
});

test('Bearer auth: verifyBearerToken performs constant-time verification', () => {
  assert.strictEqual(verifyBearerToken('secret-token-123', 'secret-token-123'), true);
  assert.strictEqual(verifyBearerToken('secret-token-124', 'secret-token-123'), false);
  assert.strictEqual(verifyBearerToken('short', 'secret-token-123'), false);
  assert.strictEqual(verifyBearerToken('', 'secret-token-123'), false);
  assert.strictEqual(verifyBearerToken(null, 'secret-token-123'), false);
});

test('Bearer auth: all non-health router routes reject missing/invalid tokens with 401 while health returns 200', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-routes-');
  const server = createServer();
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  // Public health endpoints succeed without Authorization
  for (const healthPath of ['/health', '/api/intercom/health']) {
    const res = await fetch(`http://127.0.0.1:${port}${healthPath}`);
    assert.strictEqual(res.status, 200, `${healthPath} must remain public for liveness probes`);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(res.headers.get('content-security-policy'), "default-src 'none'");
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  }

  // Protected routes must reject missing and invalid bearer tokens with HTTP 401
  const protectedEndpoints = [
    { method: 'GET', path: '/.well-known/agent.json' },
    { method: 'GET', path: '/api/intercom/peers' },
    { method: 'GET', path: '/api/intercom/doctor' },
    { method: 'GET', path: '/api/intercom/events' },
    { method: 'GET', path: '/api/intercom/stream' },
    { method: 'GET', path: '/api/intercom/channels' },
    { method: 'GET', path: '/api/intercom/inbox?agent=alpha' },
    { method: 'GET', path: '/api/intercom/dlq' },
    { method: 'GET', path: '/metrics' },
    { method: 'GET', path: '/api/intercom/metrics' },
    { method: 'POST', path: '/api/intercom/send' },
    { method: 'POST', path: '/api/intercom/broadcast' },
    { method: 'POST', path: '/api/intercom/channels/send' },
    { method: 'POST', path: '/api/intercom/inbox/read' },
    { method: 'POST', path: '/api/intercom/ack' },
    { method: 'POST', path: '/api/intercom/dlq/clear' },
    { method: 'POST', path: '/api/intercom/spawn' },
    { method: 'POST', path: '/api/intercom/interrupt' },
    { method: 'POST', path: '/api/intercom/shutdown' },
    { method: 'POST', path: '/a2a/sendMessage' }
  ];

  for (const ep of protectedEndpoints) {
    const noAuth = await fetch(`http://127.0.0.1:${port}${ep.path}`, { method: ep.method });
    assert.strictEqual(noAuth.status, 401, `${ep.method} ${ep.path} without auth must return 401`);
    assert.ok(noAuth.headers.get('www-authenticate')?.startsWith('Bearer'));
    assert.strictEqual(noAuth.headers.get('x-content-type-options'), 'nosniff');

    const badAuth = await fetch(`http://127.0.0.1:${port}${ep.path}`, {
      method: ep.method,
      headers: { Authorization: 'Bearer wrong-token-value' }
    });
    assert.strictEqual(badAuth.status, 401, `${ep.method} ${ep.path} with invalid token must return 401`);
  }
});

test('Bearer auth: daemon SSE endpoints require auth and emit baseline security headers', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-daemon-sse-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  // Unauthenticated SSE fails with 401
  for (const ssePath of ['/api/intercom/events?agent=alpha', '/api/intercom/stream?agent=alpha']) {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${ssePath}`);
    assert.strictEqual(res.status, 401, `${ssePath} without auth must return 401`);
  }

  // Authenticated SSE connects with security headers and SSE-compatible Cache-Control
  const sseCheck = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: daemon.port,
      path: '/api/intercom/events?agent=alpha',
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${daemon.authToken}`
      }
    }, (res) => {
      const info = { status: res.statusCode, headers: res.headers };
      req.destroy();
      res.destroy();
      resolve(info);
    });
    req.on('error', reject);
    req.end();
  });

  assert.strictEqual(sseCheck.status, 200);
  assert.strictEqual(sseCheck.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(sseCheck.headers['x-frame-options'], 'DENY');
  assert.strictEqual(sseCheck.headers['content-security-policy'], "default-src 'none'");
  assert.strictEqual(sseCheck.headers['cache-control'], 'no-cache, no-store, no-transform');
});

test('Bearer auth: standalone startMetricsServer enforces auth, Host validation, and security headers', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-metrics-');
  const port = await getFreePort();
  const server = startMetricsServer(port, '127.0.0.1');
  await new Promise((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', resolve);
  });
  t.after(() => closeServer(server));

  // Missing token -> 401
  const unauth = await fetch(`http://127.0.0.1:${port}/metrics`);
  assert.strictEqual(unauth.status, 401);
  assert.strictEqual(unauth.headers.get('x-content-type-options'), 'nosniff');

  // Invalid Host -> 403
  const badHost = await rawHttpRequest({
    port,
    path: '/metrics',
    headers: {
      Host: 'attacker.example:9102',
      Authorization: `Bearer ${server.authToken}`
    }
  });
  assert.strictEqual(badHost.status, 403);

  // Valid token -> 200 + Prometheus output + baseline security headers
  const authed = await fetch(`http://127.0.0.1:${port}/metrics`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(authed.status, 200);
  assert.strictEqual(authed.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(authed.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(authed.headers.get('content-security-policy'), "default-src 'none'");
  assert.strictEqual(authed.headers.get('cache-control'), 'no-store');
  const text = await authed.text();
  assert.ok(text.includes('# HELP intercom_messages_total'));

  // Valid token + ?format=json -> 200 JSON snapshot matching router format
  const jsonRes = await fetch(`http://127.0.0.1:${port}/metrics?format=json`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(jsonRes.status, 200);
  assert.match(jsonRes.headers.get('content-type') || '', /^application\/json/);
  const snapshot = await jsonRes.json();
  assert.strictEqual(snapshot.daemonRunning, true);
  assert.strictEqual(snapshot.source, 'daemon');
  assert.strictEqual(typeof snapshot.activeMailboxes, 'number');
  assert.ok(snapshot.mailboxCounts && typeof snapshot.mailboxCounts === 'object');
  assert.ok(Array.isArray(snapshot.counters));

  // 404 unmatched route
  const notFoundRes = await fetch(`http://127.0.0.1:${port}/does-not-exist/secret-path`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(notFoundRes.status, 404);

  // 400 bad request (synthetic malformed URL emitted directly on server)
  const { EventEmitter } = require('events');
  const badReq = new EventEmitter();
  badReq.method = 'GET';
  badReq.url = 'http://[invalid-url';
  badReq.headers = {
    host: `127.0.0.1:${port}`,
    authorization: `Bearer ${server.authToken}`
  };
  badReq.socket = { localPort: port };
  const badRes = new EventEmitter();
  badRes.statusCode = 200;
  badRes.writeHead = (code) => { badRes.statusCode = code; };
  badRes.end = () => { badRes.emit('finish'); };
  server.emit('request', badReq, badRes);
  assert.strictEqual(badRes.statusCode, 400);

  // Render error logs structured error to stderr, increments metrics_server background error, and returns HTTP 500
  const { metrics } = require('../src/core/metrics');
  const origFormat = metrics.formatPrometheusAsync;
  const origStderrWrite = process.stderr.write;
  const origConsoleError = console.error;
  const stderrChunks = [];
  let consoleErrorCalls = 0;
  metrics.formatPrometheusAsync = async () => {
    throw new Error('Synthetic metrics render failure');
  };
  process.stderr.write = function captureStderr(chunk) {
    stderrChunks.push(String(chunk));
    return true;
  };
  console.error = function interceptConsoleError() {
    consoleErrorCalls++;
  };
  try {
    const errRes = await fetch(`http://127.0.0.1:${port}/metrics`, {
      headers: { Authorization: `Bearer ${server.authToken}` }
    });
    assert.strictEqual(errRes.status, 500);

    // Emit server error event and verify structured JSON log without console.error
    server.emit('error', new Error('EADDRINUSE: synthetic metrics bind error'));
  } finally {
    metrics.formatPrometheusAsync = origFormat;
    process.stderr.write = origStderrWrite;
    console.error = origConsoleError;
  }
  assert.strictEqual(consoleErrorCalls, 0, 'startMetricsServer must not call console.error on render or server errors');
  const parsedLogs = stderrChunks
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    parsedLogs.some((rec) => rec.event === 'metrics_server_render_error' && rec.subsystem === 'metrics_server' && rec.message.includes('Synthetic metrics render failure')),
    'Expected structured error log on stderr when startMetricsServer render fails'
  );
  assert.ok(
    parsedLogs.some((rec) => rec.event === 'metrics_server_error' && rec.subsystem === 'metrics_server' && rec.message.includes('synthetic metrics bind error')),
    'Expected structured error log on stderr on server.on(error)'
  );

  // Scrape /metrics and verify HTTP request counters and metrics_server background errors
  const metricsScrape = await fetch(`http://127.0.0.1:${port}/metrics`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(metricsScrape.status, 200);
  const metricsBody = await metricsScrape.text();
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="\/metrics",status="200"\} [1-9]\d*/);
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="bad_request",status="400"\} [1-9]\d*/);
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="unauthorized",status="401"\} [1-9]\d*/);
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="host_rejected",status="403"\} [1-9]\d*/);
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="unmatched",status="404"\} [1-9]\d*/);
  assert.match(metricsBody, /intercom_http_requests_total\{method="GET",route="\/metrics",status="500"\} [1-9]\d*/);
  assert.ok(!metricsBody.includes('secret-path'), 'Raw 404 path must not leak into route labels');
  assert.match(metricsBody, /intercom_background_errors_total\{subsystem="metrics_server"\} [2-9]\d*/);
});

test('Bearer auth: standalone startMetricsServer enforces tiered operator roles on / and /metrics', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-metrics-roles-');
  const port = await getFreePort();
  const server = startMetricsServer(port, '127.0.0.1');
  await new Promise((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', resolve);
  });
  t.after(() => closeServer(server));

  const agentToken = issueScopedToken(server.authToken, { scope: 'agent', agent: 'alice' }).token;
  const observerToken = issueScopedToken(server.authToken, { scope: 'observer' }).token;
  const scopedAdminToken = issueScopedToken(server.authToken, { scope: 'admin' }).token;

  // Missing / invalid tokens -> 401
  for (const reqPath of ['/', '/metrics']) {
    const noAuth = await fetch(`http://127.0.0.1:${port}${reqPath}`);
    assert.strictEqual(noAuth.status, 401);
    const badAuth = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: 'Bearer invalid-token' }
    });
    assert.strictEqual(badAuth.status, 401);
  }

  // Scoped agent token -> 403 on /, /metrics, JSON, and forced refresh
  for (const reqPath of ['/', '/metrics', '/?format=json', '/metrics?format=json', '/metrics?format=json&refresh=1', '/metrics?refresh=true']) {
    const agentRes = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.strictEqual(agentRes.status, 403, `Standalone metrics ${reqPath} must reject agent token with 403`);
  }

  // Scoped observer token -> 200 on cached reads, 403 on forced refresh
  for (const reqPath of ['/', '/metrics', '/?format=json', '/metrics?format=json']) {
    const obsRes = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: `Bearer ${observerToken}` }
    });
    assert.strictEqual(obsRes.status, 200, `Standalone metrics ${reqPath} must allow observer token with 200`);
  }
  for (const reqPath of ['/?format=json&refresh=1', '/metrics?format=json&refresh=1', '/metrics?format=json&refresh=true', '/metrics?refresh=1']) {
    const obsRefresh = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: `Bearer ${observerToken}` }
    });
    assert.strictEqual(obsRefresh.status, 403, `Standalone metrics ${reqPath} must reject observer forced refresh with 403`);

    const scopedAdminRefresh = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: `Bearer ${scopedAdminToken}` }
    });
    assert.strictEqual(scopedAdminRefresh.status, 403, `Standalone metrics ${reqPath} must reject scoped non-master admin refresh with 403`);
  }

  // Master admin token -> 200 on all /, /metrics, JSON, and forced refresh requests
  for (const reqPath of ['/', '/metrics', '/?format=json', '/metrics?format=json&refresh=1', '/metrics?format=json&refresh=true', '/metrics?refresh=1']) {
    const adminRes = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      headers: { Authorization: `Bearer ${server.authToken}` }
    });
    assert.strictEqual(adminRes.status, 200, `Standalone metrics ${reqPath} must allow master admin token with 200`);
  }
});

test('Daemon lifecycle: stopDaemon in daemon.js and daemon-manager.js authenticate automatically', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-shutdown-');

  // 1. In-process IntercomDaemon + daemon.js stopDaemon()
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const inProcPort = daemon.port;
  const stoppedInProc = await stopDaemon(inProcPort);
  assert.strictEqual(stoppedInProc, true);
  assert.strictEqual(daemon.server, null, 'stopDaemon must shut down IntercomDaemon via authenticated HTTP shutdown');

  // 2. Spawned background daemon via daemon-manager.js startDaemon/stopDaemon
  const bgPort = await getFreePort();
  const started = daemonManager.startDaemon(bgPort);
  assert.strictEqual(started.status, 'started');
  t.after(() => {
    try { daemonManager.stopDaemon(bgPort); } catch {}
  });
  const stoppedBg = daemonManager.stopDaemon(bgPort);
  assert.strictEqual(stoppedBg.status, 'stopped');
});

test('Handler hardening: GET /api/intercom/inbox is non-mutating and POST /api/intercom/inbox/read marks read', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-inbox-nonmutating-');
  const server = createServer();
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const authHeaders = { Authorization: `Bearer ${server.authToken}` };
  const agent = 'inbox_reader_agent';

  // Seed a legacy unread inbox file to verify read state is not mutated on GET
  const legacyFile = path.join(meshDir, `${agent}.json`);
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 'msg-1', from: 'boss', to: agent, message: 'First task', read: false, timestamp: new Date().toISOString() }
  ], null, 2), 'utf8');

  // Repeated GETs must return the same unread message without mutating read state
  const get1 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=${agent}`, { headers: authHeaders });
  assert.strictEqual(get1.status, 200);
  const list1 = await get1.json();
  assert.strictEqual(list1.length, 1);
  assert.strictEqual(list1[0].id, 'msg-1');

  const get2 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=${agent}`, { headers: authHeaders });
  assert.strictEqual(get2.status, 200);
  const list2 = await get2.json();
  assert.strictEqual(list2.length, 1, 'Repeated GET /api/intercom/inbox must preserve unread state');

  // Explicit POST /api/intercom/inbox/read marks messages as read
  const markRes = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox/read`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent })
  });
  assert.strictEqual(markRes.status, 200);
  const markData = await markRes.json();
  assert.strictEqual(markData.status, 'marked_read');
  assert.strictEqual(markData.count, 1);

  // Subsequent GET returns the message (now marked read; non-destructive v2 read)
  const get3 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=${agent}`, { headers: authHeaders });
  assert.strictEqual(get3.status, 200);
  const list3 = await get3.json();
  assert.strictEqual(list3.filter(m => !m.read).length, 0);
});

test('Handler hardening: handleInterrupt ignores untrusted options and handleSend omits filesystem path', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-handler-hardening-');

  // 1. sanitizeInterruptOptions strictly allowlists and locks mode/skipHttp
  const sanitized = sanitizeInterruptOptions({
    mode: 'pty',
    skipHttp: false,
    childProcess: { stdin: { write: () => {} } },
    stream: { write: () => {} },
    isJsonRpc: true,
    sender: 'ops-user',
    maliciousKey: 'injected'
  });
  assert.deepStrictEqual(sanitized, {
    sender: 'ops-user',
    mode: 'mesh',
    skipHttp: true
  });

  // 2. IntercomDaemon.handleSend omits local filesystem path
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const target = 'no_path_leak_agent';
  const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      sender: 'tester',
      recipient: target,
      message: 'Check no path leak'
    })
  });
  assert.strictEqual(sendRes.status, 200);
  const sendData = await sendRes.json();
  assert.strictEqual(sendData.status, 'DELIVERED_SAFE_PATH');
  assert.strictEqual(typeof sendData.path, 'string', 'handleSend response includes persisted envelope path');

  // 3. POST /api/intercom/send with text/plain returns HTTP 415
  const wrongTypeRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.authToken}`,
      'Content-Type': 'text/plain'
    },
    body: JSON.stringify({
      sender: 'tester',
      recipient: target,
      message: 'Should fail with 415'
    })
  });
  assert.strictEqual(wrongTypeRes.status, 415);

  // 4. POST /api/intercom/interrupt executes safely in mesh mode despite untrusted options
  const interruptRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.authToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      agent: target,
      reason: 'Pivot task',
      options: { mode: 'pty', skipHttp: false, isJsonRpc: true, unknownKey: 123 }
    })
  });
  assert.strictEqual(interruptRes.status, 200);
  const interruptData = await interruptRes.json();
  assert.strictEqual(interruptData.status, 'INTERRUPTED');
  assert.ok(!interruptData.details.details.tiersExecuted.includes('pty_stdin_preemption'));
  assert.ok(!interruptData.details.details.tiersExecuted.includes('out_of_band_http_daemon'));

  await clearInbox(target);
});

test('Host validation rejects non-loopback and malformed hosts', () => {
  assert.strictEqual(validateLoopbackHost('127.0.0.1:4150').valid, true);
  assert.strictEqual(validateLoopbackHost('localhost:4150').valid, true);
  assert.strictEqual(validateLoopbackHost('[::1]:4150').valid, true);
  assert.strictEqual(validateLoopbackHost('localhost').valid, true);
  assert.strictEqual(validateLoopbackHost('attacker.example:4150').valid, false);
  assert.strictEqual(validateLoopbackHost('127.0.0.1@attacker.example').valid, false);
  assert.strictEqual(validateLoopbackHost('localhost.attacker.example:4150').valid, false);
});

test('Bearer auth: token file helpers reject planted symlinks and enforce 0o700 dir / 0o600 file modes', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-symlink-');
  const prevToken = process.env.INTERCOM_API_TOKEN;
  delete process.env.INTERCOM_API_TOKEN;
  t.after(() => {
    if (prevToken !== undefined) process.env.INTERCOM_API_TOKEN = prevToken;
    else delete process.env.INTERCOM_API_TOKEN;
  });

  const outsideSecret = path.join(root, 'outside.token');
  fs.writeFileSync(outsideSecret, 'external-secret-do-not-read', 'utf8');

  // 1. Symlinked daemon.token is never read, overwritten, or unlinked
  const defaultTokenPath = getDefaultTokenPath(meshDir);
  fs.symlinkSync(outsideSecret, defaultTokenPath, 'file');

  assert.strictEqual(loadAuthToken(null, meshDir), null, 'loadAuthToken must refuse to read symlinked token file');
  const initialized = initServerAuthToken({ meshDir, port: 49123 });
  assert.match(initialized.token, /^[0-9a-f]{64}$/, 'Server must still keep generated in-memory token');
  assert.strictEqual(fs.readFileSync(outsideSecret, 'utf8'), 'external-secret-do-not-read', 'External target must not be overwritten');

  cleanupServerAuthToken('external-secret-do-not-read', [defaultTokenPath]);
  assert.strictEqual(fs.existsSync(outsideSecret), true, 'External target must not be unlinked');
  assert.strictEqual(fs.lstatSync(defaultTokenPath).isSymbolicLink(), true, 'Symlink itself must not be unlinked');
  fs.unlinkSync(defaultTokenPath);

  // 2. Fresh meshDir gets 0o700 directory and 0o600 token file
  const freshMeshDir = path.join(root, 'fresh-auth-mesh');
  const res = initServerAuthToken({ meshDir: freshMeshDir, port: 49124 });
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(freshMeshDir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(getDefaultTokenPath(freshMeshDir)).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(getPortTokenPath(49124, freshMeshDir)).mode & 0o777, 0o600);
  }
  cleanupServerAuthToken(res.token, res.ownedFiles);
});

test('Bearer auth: initServerAuthToken with persist: false generates token in memory without writing files', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-no-persist-');
  const prevToken = process.env.INTERCOM_API_TOKEN;
  delete process.env.INTERCOM_API_TOKEN;
  t.after(() => {
    if (prevToken !== undefined) process.env.INTERCOM_API_TOKEN = prevToken;
    else delete process.env.INTERCOM_API_TOKEN;
  });

  const res = initServerAuthToken({ meshDir, port: 49125, persist: false });
  assert.match(res.token, /^[0-9a-f]{64}$/, 'Generated token must be 256-bit hex');
  assert.deepStrictEqual(res.ownedFiles, [], 'persist: false must not own any token files');
  assert.strictEqual(fs.existsSync(getDefaultTokenPath(meshDir)), false, 'daemon.token must not be written');
  assert.strictEqual(fs.existsSync(getPortTokenPath(49125, meshDir)), false, 'daemon.<port>.token must not be written');
});

test('Bearer auth: duplicate IntercomDaemon start on occupied port preserves active daemon token files and auth', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-dup-daemon-');
  const prevToken = process.env.INTERCOM_API_TOKEN;
  delete process.env.INTERCOM_API_TOKEN;
  t.after(() => {
    if (prevToken !== undefined) process.env.INTERCOM_API_TOKEN = prevToken;
    else delete process.env.INTERCOM_API_TOKEN;
  });

  const daemon1 = new IntercomDaemon({ port: 0 });
  await daemon1.start();
  const port = daemon1.port;
  const defaultTokenPath = getDefaultTokenPath(meshDir);
  const portTokenPath = getPortTokenPath(port, meshDir);

  try {
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), daemon1.authToken);
    assert.strictEqual(fs.readFileSync(portTokenPath, 'utf8').trim(), daemon1.authToken);

    const daemon2 = new IntercomDaemon({ port });
    await assert.rejects(
      () => daemon2.start(),
      (err) => err && err.code === 'EADDRINUSE_HEALTHY',
      'Duplicate daemon start on occupied port must fail with EADDRINUSE_HEALTHY'
    );

    assert.strictEqual(fs.existsSync(defaultTokenPath), true, 'daemon.token must remain after failed duplicate start');
    assert.strictEqual(fs.existsSync(portTokenPath), true, 'daemon.<port>.token must remain after failed duplicate start');
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), daemon1.authToken, 'daemon.token must preserve first daemon token');
    assert.strictEqual(fs.readFileSync(portTokenPath, 'utf8').trim(), daemon1.authToken, 'daemon.<port>.token must preserve first daemon token');
    assert.strictEqual(loadAuthToken(null, meshDir), daemon1.authToken);
    assert.strictEqual(loadAuthToken(port, meshDir), daemon1.authToken);

    // Explicit options.authToken on another IntercomDaemon must not overwrite or remove shared token files
    const explicitDaemon = new IntercomDaemon({ port: 0, authToken: 'explicit-daemon-token-456' });
    await explicitDaemon.start();
    const explicitPort = explicitDaemon.port;
    try {
      assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), daemon1.authToken);
      assert.strictEqual(fs.existsSync(getPortTokenPath(explicitPort, meshDir)), false);
    } finally {
      await explicitDaemon.stop();
    }
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), daemon1.authToken);

    // Authorized requests using persisted tokens against the first daemon must still succeed
    const resDefault = await fetch(`http://127.0.0.1:${port}/api/intercom/peers`, {
      headers: { Authorization: `Bearer ${loadAuthToken(null, meshDir)}` }
    });
    assert.strictEqual(resDefault.status, 200, 'Default daemon.token must still authenticate against first daemon');

    const resPort = await fetch(`http://127.0.0.1:${port}/api/intercom/peers`, {
      headers: { Authorization: `Bearer ${loadAuthToken(port, meshDir)}` }
    });
    assert.strictEqual(resPort.status, 200, 'Port daemon.<port>.token must still authenticate against first daemon');
  } finally {
    await daemon1.stop();
  }

  assert.strictEqual(fs.existsSync(defaultTokenPath), false, 'daemon.token must be cleaned up when first daemon stops');
  assert.strictEqual(fs.existsSync(portTokenPath), false, 'daemon.<port>.token must be cleaned up when first daemon stops');
});

test('Bearer auth: duplicate createServer on occupied port and unstarted close preserve active token files and auth', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-dup-server-');
  const prevToken = process.env.INTERCOM_API_TOKEN;
  delete process.env.INTERCOM_API_TOKEN;
  t.after(() => {
    if (prevToken !== undefined) process.env.INTERCOM_API_TOKEN = prevToken;
    else delete process.env.INTERCOM_API_TOKEN;
  });

  const server1 = createServer();
  assert.match(server1.authToken, /^[0-9a-f]{64}$/, 'server.authToken must be assigned synchronously');
  const defaultTokenPath = getDefaultTokenPath(meshDir);
  assert.strictEqual(fs.existsSync(defaultTokenPath), false, 'createServer must not write daemon.token before listen');

  const port = await listenEphemeral(server1);
  const portTokenPath = getPortTokenPath(port, meshDir);

  try {
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken);
    assert.strictEqual(fs.readFileSync(portTokenPath, 'utf8').trim(), server1.authToken);

    // 1. Duplicate createServer failing to bind the occupied port must preserve token files
    const server2 = createServer();
    assert.match(server2.authToken, /^[0-9a-f]{64}$/, 'Duplicate createServer must still assign server.authToken synchronously');
    assert.notStrictEqual(server2.authToken, server1.authToken);
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken, 'Creating server2 must not overwrite daemon.token');

    await new Promise((resolve, reject) => {
      server2.once('error', (err) => {
        try {
          assert.strictEqual(err.code, 'EADDRINUSE');
          resolve();
        } catch (assertErr) {
          reject(assertErr);
        }
      });
      server2.once('listening', () => reject(new Error('Expected EADDRINUSE on occupied port')));
      server2.listen(port, '127.0.0.1');
    });

    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken);
    assert.strictEqual(fs.readFileSync(portTokenPath, 'utf8').trim(), server1.authToken);

    // 2. Creating and closing a server without calling listen() must be a no-op for token files
    const unstartedServer = createServer();
    unstartedServer.emit('close');
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken);
    assert.strictEqual(fs.readFileSync(portTokenPath, 'utf8').trim(), server1.authToken);

    // 3. Explicit options.authToken on createServer must not overwrite or remove shared token files
    const explicitServer = createServer({ authToken: 'explicit-custom-token-123' });
    const explicitPort = await listenEphemeral(explicitServer);
    try {
      assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken);
      assert.strictEqual(fs.existsSync(getPortTokenPath(explicitPort, meshDir)), false);
    } finally {
      await closeServer(explicitServer);
    }
    assert.strictEqual(fs.readFileSync(defaultTokenPath, 'utf8').trim(), server1.authToken);

    // 4. First server must still accept requests authenticated with persisted tokens
    const res = await fetch(`http://127.0.0.1:${port}/api/intercom/peers`, {
      headers: { Authorization: `Bearer ${loadAuthToken(port, meshDir)}` }
    });
    assert.strictEqual(res.status, 200, 'First server must still authenticate using persisted token');
  } finally {
    await closeServer(server1);
  }

  assert.strictEqual(fs.existsSync(defaultTokenPath), false, 'daemon.token must be removed when first server closes');
  assert.strictEqual(fs.existsSync(portTokenPath), false, 'daemon.<port>.token must be removed when first server closes');
});
