const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const { IntercomDaemon, getAuthTokenPath } = require('../src/core/daemon');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path,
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

test('Token provisioning: generates 32-byte hex token with 0o600 permissions and honors INTERCOM_AUTH_TOKEN', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-auth-token-');
  const origToken = process.env.INTERCOM_AUTH_TOKEN;
  delete process.env.INTERCOM_AUTH_TOKEN;
  t.after(() => {
    if (origToken !== undefined) process.env.INTERCOM_AUTH_TOKEN = origToken;
    else delete process.env.INTERCOM_AUTH_TOKEN;
  });

  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  assert.match(daemon.authToken, /^[0-9a-f]{64}$/, 'Generated token must be 32-byte hex (64 hex chars)');
  const tokenPath = getAuthTokenPath(meshDir);
  assert.equal(fs.existsSync(tokenPath), true, 'Token file must exist in mesh directory');
  assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), daemon.authToken);

  if (process.platform !== 'win32') {
    const mode = fs.statSync(tokenPath).mode & 0o777;
    assert.equal(mode, 0o600, `Token file permissions must be 0o600, got 0o${mode.toString(8)}`);
  }

  // Env override
  process.env.INTERCOM_AUTH_TOKEN = 'env-override-token-value-1234567890';
  const daemon2 = new IntercomDaemon({ port: 0 });
  await daemon2.start();
  t.after(() => daemon2.stop());
  assert.equal(daemon2.authToken, 'env-override-token-value-1234567890');
});

test('Bearer auth: all 20 non-health routes reject unauthenticated requests with 401 while health stays open', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-routes-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const port = daemon.port;
  const token = daemon.authToken;

  // Health endpoints remain accessible without auth
  for (const healthPath of ['/health', '/api/intercom/health']) {
    const res = await rawHttpRequest({ port, method: 'GET', path: healthPath });
    assert.equal(res.status, 200, `${healthPath} must return 200 without auth`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  }

  // All 20 non-health routes in src/routes/router.js
  const nonHealthRoutes = [
    { method: 'GET', path: '/.well-known/agent.json' },
    { method: 'POST', path: '/a2a/sendMessage', body: '{}' },
    { method: 'GET', path: '/a2a/tasks/task-1' },
    { method: 'GET', path: '/api/intercom/peers' },
    { method: 'GET', path: '/api/intercom/doctor' },
    { method: 'GET', path: '/api/intercom/events?agent=alice' },
    { method: 'POST', path: '/api/intercom/send', body: '{}' },
    { method: 'POST', path: '/api/intercom/broadcast', body: '{}' },
    { method: 'POST', path: '/api/intercom/channels/send', body: '{}' },
    { method: 'GET', path: '/api/intercom/channels' },
    { method: 'GET', path: '/api/intercom/channels/general' },
    { method: 'GET', path: '/api/intercom/inbox?agent=alice' },
    { method: 'POST', path: '/api/intercom/ack', body: '{}' },
    { method: 'GET', path: '/api/intercom/status/alice/msg-1' },
    { method: 'GET', path: '/api/intercom/dlq' },
    { method: 'POST', path: '/api/intercom/dlq/clear' },
    { method: 'POST', path: '/api/intercom/spawn', body: '{}' },
    { method: 'POST', path: '/api/intercom/interrupt', body: '{}' },
    { method: 'POST', path: '/api/intercom/shutdown' },
    { method: 'GET', path: '/metrics' }
  ];

  assert.equal(nonHealthRoutes.length, 20, 'Must test all 20 non-health routes');

  for (const route of nonHealthRoutes) {
    const unauthRes = await rawHttpRequest({
      port,
      method: route.method,
      path: route.path,
      headers: route.body ? { 'Content-Type': 'application/json' } : {},
      body: route.body || null
    });
    assert.equal(unauthRes.status, 401, `${route.method} ${route.path} must reject unauthenticated request with 401`);
    assert.equal(unauthRes.headers['www-authenticate'], 'Bearer');
    assert.equal(unauthRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(unauthRes.headers['referrer-policy'], 'no-referrer');

    const badTokenRes = await rawHttpRequest({
      port,
      method: route.method,
      path: route.path,
      headers: {
        Authorization: 'Bearer invalid-token-value',
        ...(route.body ? { 'Content-Type': 'application/json' } : {})
      },
      body: route.body || null
    });
    assert.equal(badTokenRes.status, 401, `${route.method} ${route.path} must reject invalid bearer token with 401`);
  }

  // Valid bearer token succeeds on protected routes
  const peersRes = await rawHttpRequest({
    port,
    method: 'GET',
    path: '/api/intercom/peers',
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(peersRes.status, 200);
});

test('Host allowlist: rejects forged Host headers with 403 to block DNS rebinding', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-host-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const port = daemon.port;
  const token = daemon.authToken;

  const forgedHosts = [
    `evil.com:${port}`,
    'attacker.rebind.local',
    `127.0.0.1.evil.com:${port}`,
    `127.0.0.1:${port + 1}`,
    '0.0.0.0:' + port
  ];

  for (const forgedHost of forgedHosts) {
    const res = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/intercom/peers',
      headers: {
        Host: forgedHost,
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(res.status, 403, `Forged Host "${forgedHost}" must be rejected with 403`);
  }

  // Allowed loopback Hosts succeed
  for (const validHost of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    const res = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/intercom/peers',
      headers: {
        Host: validHost,
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(res.status, 200, `Valid loopback Host "${validHost}" must be accepted`);
  }
});

test('Strict CORS: rejects Origin: null and untrusted origins, allows only exact configured origins', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-cors-');
  const origAllowed = process.env.ALLOWED_ORIGINS;
  const origIntercomAllowed = process.env.INTERCOM_ALLOWED_ORIGINS;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.INTERCOM_ALLOWED_ORIGINS;
  t.after(() => {
    if (origAllowed !== undefined) process.env.ALLOWED_ORIGINS = origAllowed;
    else delete process.env.ALLOWED_ORIGINS;
    if (origIntercomAllowed !== undefined) process.env.INTERCOM_ALLOWED_ORIGINS = origIntercomAllowed;
    else delete process.env.INTERCOM_ALLOWED_ORIGINS;
  });

  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const port = daemon.port;
  const token = daemon.authToken;

  // Reject Origin: null
  const nullOriginRes = await rawHttpRequest({
    port,
    method: 'GET',
    path: '/api/intercom/peers',
    headers: {
      Origin: 'null',
      Authorization: `Bearer ${token}`
    }
  });
  assert.equal(nullOriginRes.status, 403, 'Origin: null must be rejected with 403');
  assert.equal(nullOriginRes.headers['access-control-allow-origin'], undefined);

  // Reject untrusted origin and unconfigured localhost origin
  for (const origin of ['http://evil.com', 'http://localhost:3000', 'http://127.0.0.1:8080']) {
    const res = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/api/intercom/peers',
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(res.status, 403, `Unconfigured Origin "${origin}" must be rejected with 403`);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }

  // Exact configured origin is allowed; wildcard '*' and 'null' are ignored
  process.env.ALLOWED_ORIGINS = 'https://trusted.local:8443, *, null';
  const allowedRes = await rawHttpRequest({
    port,
    method: 'GET',
    path: '/api/intercom/peers',
    headers: {
      Origin: 'https://trusted.local:8443',
      Authorization: `Bearer ${token}`
    }
  });
  assert.equal(allowedRes.status, 200);
  assert.equal(allowedRes.headers['access-control-allow-origin'], 'https://trusted.local:8443');
  assert.equal(allowedRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(allowedRes.headers['referrer-policy'], 'no-referrer');

  // Preflight OPTIONS for allowed origin succeeds
  const preflightOk = await rawHttpRequest({
    port,
    method: 'OPTIONS',
    path: '/api/intercom/send',
    headers: { Origin: 'https://trusted.local:8443' }
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers['access-control-allow-origin'], 'https://trusted.local:8443');

  // Even with ALLOWED_ORIGINS containing '*' and 'null', Origin: null and evil.com remain rejected
  const stillNull = await rawHttpRequest({
    port,
    method: 'GET',
    path: '/api/intercom/peers',
    headers: { Origin: 'null', Authorization: `Bearer ${token}` }
  });
  assert.equal(stillNull.status, 403);
  assert.equal(stillNull.headers['access-control-allow-origin'], undefined);

  const stillEvil = await rawHttpRequest({
    port,
    method: 'GET',
    path: '/api/intercom/peers',
    headers: { Origin: 'https://evil.example', Authorization: `Bearer ${token}` }
  });
  assert.equal(stillEvil.status, 403);
  assert.equal(stillEvil.headers['access-control-allow-origin'], undefined);
});

test('SSE query token (?token=) is rejected by default and allowed only when explicitly enabled', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-auth-sse-query-');
  const origQueryAllow = process.env.INTERCOM_ALLOW_QUERY_TOKEN;
  delete process.env.INTERCOM_ALLOW_QUERY_TOKEN;
  t.after(() => {
    if (origQueryAllow !== undefined) process.env.INTERCOM_ALLOW_QUERY_TOKEN = origQueryAllow;
    else delete process.env.INTERCOM_ALLOW_QUERY_TOKEN;
  });

  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const port = daemon.port;
  const token = daemon.authToken;

  // Disabled by default -> 401
  const rejected = await rawHttpRequest({
    port,
    method: 'GET',
    path: `/api/intercom/events?agent=alice&token=${encodeURIComponent(token)}`
  });
  assert.equal(rejected.status, 401, '?token= must be rejected on SSE unless explicitly enabled');

  // Enable query token for SSE
  process.env.INTERCOM_ALLOW_QUERY_TOKEN = '1';

  // Still rejected on non-SSE routes
  const nonSseRejected = await rawHttpRequest({
    port,
    method: 'GET',
    path: `/api/intercom/peers?token=${encodeURIComponent(token)}`
  });
  assert.equal(nonSseRejected.status, 401, '?token= must never authenticate non-SSE routes');

  // Accepted on SSE route
  await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'GET',
      path: `/api/intercom/events?agent=alice&token=${encodeURIComponent(token)}`,
      headers: { Accept: 'text/event-stream' }
    }, (res) => {
      try {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/);
        req.destroy();
        res.destroy();
        resolve();
      } catch (err) {
        req.destroy();
        res.destroy();
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
});
