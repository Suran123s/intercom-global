/**
 * test/router-endpoints-and-guards.test.js
 *
 * Dedicated coverage suite for src/routes/router.js:
 * - parseJsonBody guards: 413 (>2 MiB / custom maxBytes), 408 timeout (short timeoutMs),
 *   415 non-JSON Content-Type, 400 malformed JSON, 400 aborted request, stream error
 * - sendError headers (401 WWW-Authenticate, 408/413 Connection: close, 500 redaction, no-op after end)
 * - CORS & Host validation guards (wildcard ALLOWED_ORIGINS=*, allowlist match/mismatch,
 *   loopback origin, null origin, invalid Host 403, OPTIONS 204, invalid URL 400, 401 auth, 404 fallback)
 * - All REST handlers in src/routes/router.js (health, A2A card/send/tasks, peers, doctor,
 *   events fallback, send, broadcast, channels send/list/read, inbox read/clear/mark-read,
 *   ack, status, dlq get/clear, spawn validation, interrupt default path, metrics, shutdown)
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const http = require('http');

const {
  handleRequest,
  parseJsonBody,
  sendError,
  sendJson,
  setCorsHeaders
} = require('../src/routes/router');
const { writeMessage } = require('../src/core/mesh');
const { enqueueDlq } = require('../src/core/dlq');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer
} = require('./helpers/isolated-env');

function createMockRes() {
  const headers = {};
  return {
    statusCode: null,
    headers,
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      this.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        headers[k.toLowerCase()] = v;
      }
    },
    write(chunk) { this.body += String(chunk); return true; },
    end(chunk = '') {
      if (chunk) this.body += String(chunk);
      this.writableEnded = true;
    }
  };
}

function rawRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe('router.js — parseJsonBody, sendError, and sendJson guards', () => {
  test('parseJsonBody enforces 413 payload cap, 408 timeout, 415 content-type, 400 malformed JSON, and 400 abort', async () => {
    // 1. 413 Payload Too Large (custom small cap)
    const req413 = new EventEmitter();
    req413.headers = { 'content-type': 'application/json; charset=utf-8' };
    req413.pause = () => {};
    const p413 = parseJsonBody(req413, { maxBytes: 16 });
    req413.emit('data', Buffer.from('{"a":"0123456789abcdef"}'));
    await assert.rejects(p413, (err) => err.statusCode === 413 && /Payload too large/.test(err.message));

    // 2. 408 Request Timeout (short 40ms timeout; hold ref'd timer because parseJsonBody unrefs its timer)
    const req408 = new EventEmitter();
    req408.headers = { 'content-type': 'application/json' };
    let destroyed408 = false;
    req408.destroy = () => { destroyed408 = true; };
    const keepAlive = setTimeout(() => {}, 250);
    try {
      await assert.rejects(
        parseJsonBody(req408, { timeoutMs: 40 }),
        (err) => err.statusCode === 408 && /timed out/i.test(err.message)
      );
    } finally {
      clearTimeout(keepAlive);
    }
    assert.equal(destroyed408, true);

    // 3. 415 Unsupported Media Type
    const req415 = new EventEmitter();
    req415.headers = { 'content-type': 'text/plain' };
    req415.pause = () => {};
    const p415 = parseJsonBody(req415);
    req415.emit('data', Buffer.from('{"hello":"world"}'));
    await assert.rejects(p415, (err) => err.statusCode === 415 && /Unsupported Media Type/.test(err.message));

    // 4. 400 Malformed JSON
    const req400 = new EventEmitter();
    req400.headers = { 'content-type': 'application/json' };
    const p400 = parseJsonBody(req400);
    req400.emit('data', Buffer.from('{bad-json'));
    req400.emit('end');
    await assert.rejects(p400, (err) => err.statusCode === 400);

    // 5. 400 Aborted before completion
    const reqAbort = new EventEmitter();
    reqAbort.headers = { 'content-type': 'application/json' };
    reqAbort.complete = false;
    const pAbort = parseJsonBody(reqAbort);
    reqAbort.emit('close');
    await assert.rejects(pAbort, (err) => err.statusCode === 400 && /aborted/i.test(err.message));

    // 6. Stream error propagates
    const reqErr = new EventEmitter();
    reqErr.headers = { 'content-type': 'application/json' };
    const pErr = parseJsonBody(reqErr);
    reqErr.emit('error', new Error('socket reset'));
    await assert.rejects(pErr, /socket reset/);

    // 7. Empty body resolves to {}
    const reqEmpty = new EventEmitter();
    reqEmpty.headers = {};
    const pEmpty = parseJsonBody(reqEmpty);
    reqEmpty.emit('end');
    assert.deepEqual(await pEmpty, {});
  });

  test('sendError sets Connection: close for 408/413, WWW-Authenticate for 401, redacts 500s, and no-ops when ended', () => {
    const res413 = createMockRes();
    sendError(res413, 'Too big', 413);
    assert.equal(res413.statusCode, 413);
    assert.equal(res413.headers.connection, 'close');

    const res408 = createMockRes();
    sendError(res408, 'Timed out', 408);
    assert.equal(res408.statusCode, 408);
    assert.equal(res408.headers.connection, 'close');

    const res401 = createMockRes();
    sendError(res401, 'Unauthorized', 401);
    assert.equal(res401.statusCode, 401);
    assert.match(res401.headers['www-authenticate'], /Bearer/);

    const res500 = createMockRes();
    sendError(res500, new Error('secret database password leaked'), 500);
    assert.equal(res500.statusCode, 500);
    assert.deepEqual(JSON.parse(res500.body), { error: 'Internal server error' });

    // Already ended response is a safe no-op
    sendError(res500, 'ignored', 400);
    sendJson(res500, 200, { ignored: true });
    assert.equal(res500.statusCode, 500);
  });
});

describe('router.js — Host, CORS, OPTIONS, URL, auth, and 404 guards', () => {
  test('CORS allowlist, wildcard rejection, loopback origin, invalid Host 403, OPTIONS 204, invalid URL 400, 404', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-router-guards-');
    const prevAllowed = process.env.ALLOWED_ORIGINS;
    const prevIntercomAllowed = process.env.INTERCOM_ALLOWED_ORIGINS;
    t.after(() => {
      if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGINS;
      else process.env.ALLOWED_ORIGINS = prevAllowed;
      if (prevIntercomAllowed === undefined) delete process.env.INTERCOM_ALLOWED_ORIGINS;
      else process.env.INTERCOM_ALLOWED_ORIGINS = prevIntercomAllowed;
    });

    const token = 'router-test-token-12345';

    // 1. Wildcard ALLOWED_ORIGINS=* -> 403
    process.env.ALLOWED_ORIGINS = '*';
    delete process.env.INTERCOM_ALLOWED_ORIGINS;
    const resWild = createMockRes();
    await handleRequest(
      { method: 'GET', url: '/health', headers: { host: '127.0.0.1:4150', origin: 'http://localhost:3000' } },
      resWild,
      { port: 4150, authToken: token }
    );
    assert.equal(resWild.statusCode, 403);

    // 2. Explicit ALLOWED_ORIGINS match & mismatch
    process.env.ALLOWED_ORIGINS = 'http://localhost:3000, http://127.0.0.1:8080';
    const resAllowed = createMockRes();
    setCorsHeaders({ headers: { origin: 'http://localhost:3000' } }, resAllowed);
    assert.equal(resAllowed.headers['access-control-allow-origin'], 'http://localhost:3000');

    const resDisallowed = createMockRes();
    setCorsHeaders({ headers: { origin: 'https://evil.example' } }, resDisallowed);
    assert.equal(resDisallowed.headers['access-control-allow-origin'], undefined);

    // 3. Default loopback origin policy (no ALLOWED_ORIGINS)
    delete process.env.ALLOWED_ORIGINS;
    const resLoopback = createMockRes();
    setCorsHeaders({ headers: { origin: 'http://127.0.0.1:9000' } }, resLoopback);
    assert.equal(resLoopback.headers['access-control-allow-origin'], 'http://127.0.0.1:9000');

    const resNullOrigin = createMockRes();
    setCorsHeaders({ headers: { origin: 'null' } }, resNullOrigin);
    assert.equal(resNullOrigin.headers['access-control-allow-origin'], undefined);

    // 4. Invalid Host header -> 403
    const resBadHost = createMockRes();
    await handleRequest(
      { method: 'GET', url: '/health', headers: { host: 'evil.example:4150' } },
      resBadHost,
      { port: 4150, authToken: token }
    );
    assert.equal(resBadHost.statusCode, 403);

    // 5. OPTIONS preflight -> 204
    const resOpt = createMockRes();
    await handleRequest(
      { method: 'OPTIONS', url: '/api/intercom/send', headers: { host: '127.0.0.1:4150' } },
      resOpt,
      { port: 4150, authToken: token }
    );
    assert.equal(resOpt.statusCode, 204);

    // 6. Invalid request URL -> 400
    const resBadUrl = createMockRes();
    await handleRequest(
      { method: 'GET', url: 'http://[::1', headers: { host: '127.0.0.1:4150' } },
      resBadUrl,
      { port: 4150, authToken: token }
    );
    assert.equal(resBadUrl.statusCode, 400);

    // 7. Unknown route -> 404
    const res404 = createMockRes();
    await handleRequest(
      {
        method: 'GET',
        url: '/api/intercom/does-not-exist',
        headers: { host: '127.0.0.1:4150', authorization: `Bearer ${token}` }
      },
      res404,
      { port: 4150, authToken: token }
    );
    assert.equal(res404.statusCode, 404);
    assert.match(res404.body, /Not found/);
  });
});

describe('router.js — all REST endpoint handlers', () => {
  test('exercises every REST route through an ephemeral HTTP server', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-router-rest-');
    const token = 'rest-suite-token-abcdef';
    const sseClients = new Set();
    const broadcasts = [];
    let shutdownCalled = false;

    const server = http.createServer((req, res) => {
      handleRequest(req, res, {
        AUTO_REPLY_ENABLED: false,
        authToken: token,
        sseClients,
        broadcastEvent: (type, payload) => broadcasts.push({ type, payload }),
        onShutdown: () => { shutdownCalled = true; },
        dispatchMessage: async (from, to, message) => {
          const written = await writeMessage(to, { sender: from, recipient: to, body: message });
          return {
            id: written.messageId,
            from,
            to,
            message,
            timestamp: new Date().toISOString(),
            read: false
          };
        }
      });
    });

    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    // 1. GET /health (default fallback without ctx.getHealth)
    const health = await rawRequest({ port, path: '/health' });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).status, 'ONLINE');

    // 2. GET /.well-known/agent.json, POST /a2a/sendMessage, GET /a2a/tasks/:id (found & 404)
    const card = await rawRequest({ port, path: '/.well-known/agent.json', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(card.status, 200);

    const a2aSend = await rawRequest({
      port,
      method: 'POST',
      path: '/a2a/sendMessage',
      headers: authHeaders,
      body: JSON.stringify({
        message: {
          role: 'user',
          parts: [{ type: 'text', text: 'hello a2a' }]
        },
        metadata: { sender: 'tester', recipient: 'agent_a2a' }
      })
    });
    assert.equal(a2aSend.status, 200);
    const a2aTask = JSON.parse(a2aSend.body);
    assert.ok(a2aTask.taskId);

    const a2aGet = await rawRequest({
      port,
      path: `/a2a/tasks/${a2aTask.taskId}`,
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(a2aGet.status, 200);

    const a2aMissing = await rawRequest({
      port,
      path: '/a2a/tasks/nonexistent-task-id',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(a2aMissing.status, 404);

    // 3. GET /api/intercom/peers (default listActiveMailboxes fallback) & GET /api/intercom/doctor
    const peers = await rawRequest({ port, path: '/api/intercom/peers', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(peers.status, 200);

    const doctor = await rawRequest({ port, path: '/api/intercom/doctor', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(doctor.status, 200);
    const doctorBody = JSON.parse(doctor.body);
    assert.ok(['HEALTHY', 'DEGRADED', 'UNHEALTHY'].includes(doctorBody.status));
    assert.ok(Array.isArray(doctorBody.issues));
    assert.equal(typeof doctorBody.storage.writable, 'boolean');
    assert.equal(typeof doctorBody.storage.securityOk, 'boolean');
    assert.equal(typeof doctorBody.activeLocks, 'number');
    assert.equal(typeof doctorBody.dlqCount, 'number');
    assert.equal(typeof doctorBody.dlqPoisonCount, 'number');
    assert.ok(doctorBody.services && doctorBody.services.intercomDaemon);
    assert.ok(Array.isArray(doctorBody.mailboxes));

    // 4. GET /api/intercom/events (default router SSE fallback when ctx.handleSseConnect is absent)
    await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/intercom/events',
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` }
      }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'text/event-stream');
        res.once('data', (chunk) => {
          assert.match(chunk.toString(), /"type":"connected"/);
          req.destroy();
          res.destroy();
          resolve();
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    // 5. POST /api/intercom/send (missing fields 400 + valid 200)
    const sendBad = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/send',
      headers: authHeaders,
      body: JSON.stringify({ from: 'alice' })
    });
    assert.equal(sendBad.status, 400);

    const sendOk = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/send',
      headers: authHeaders,
      body: JSON.stringify({ from: 'alice', to: 'bob_rest', message: 'hello bob' })
    });
    assert.equal(sendOk.status, 200);
    const sentId = JSON.parse(sendOk.body).messageId;
    assert.ok(sentId);

    // 6. POST /api/intercom/broadcast (missing fields 400 + valid 200)
    const bcastBad = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/broadcast',
      headers: authHeaders,
      body: JSON.stringify({ from: 'alice' })
    });
    assert.equal(bcastBad.status, 400);

    const bcastOk = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/broadcast',
      headers: authHeaders,
      body: JSON.stringify({ from: 'alice', to: ['bob_rest'], message: 'hi all' })
    });
    assert.equal(bcastOk.status, 200);

    // 7. Channels: POST send (400 & 200), GET list, GET read (200, malformed URI 400, traversal 400)
    const chBad = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/channels/send',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'general' })
    });
    assert.equal(chBad.status, 400);

    const chSend = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/channels/send',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'backend', from: 'alice', message: 'deploy ready' })
    });
    assert.equal(chSend.status, 200);

    const chList = await rawRequest({ port, path: '/api/intercom/channels', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(chList.status, 200);
    assert.ok(JSON.parse(chList.body).length >= 1);

    const chRead = await rawRequest({ port, path: '/api/intercom/channels/backend', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(chRead.status, 200);
    assert.ok(JSON.parse(chRead.body).length >= 1);

    const chMalformed = await rawRequest({ port, path: '/api/intercom/channels/%E0%A4%A', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(chMalformed.status, 400);

    const chTraversal = await rawRequest({ port, path: '/api/intercom/channels/..%2fsecret', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(chTraversal.status, 400);

    // 8. Inbox: GET (missing 400 + valid 200), POST mark-read (missing 400 + valid 200), DELETE/POST clear
    const inboxMissing = await rawRequest({ port, path: '/api/intercom/inbox', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(inboxMissing.status, 400);

    const inboxOk = await rawRequest({ port, path: '/api/intercom/inbox?agent=bob_rest', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(inboxOk.status, 200);
    assert.ok(JSON.parse(inboxOk.body).length >= 1);

    const readMissing = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/inbox/read',
      headers: authHeaders,
      body: JSON.stringify({})
    });
    assert.equal(readMissing.status, 400);

    const readOk = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/inbox/read',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest' })
    });
    assert.equal(readOk.status, 200);

    // 9. POST /api/intercom/ack (missing 400, invalid status 400, 404 not found, 200 COMPLETED)
    const ackMissing = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/ack',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest' })
    });
    assert.equal(ackMissing.status, 400);

    const ackBadStatus = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/ack',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest', messageId: sentId, status: 'BOGUS_STATE' })
    });
    assert.equal(ackBadStatus.status, 400);

    const ackNotFound = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/ack',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest', messageId: 'missing-msg-id' })
    });
    assert.equal(ackNotFound.status, 404);

    const ackOk = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/ack',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest', messageId: sentId, status: 'COMPLETED', result: { ok: true } })
    });
    assert.equal(ackOk.status, 200);
    assert.equal(JSON.parse(ackOk.body).status, 'COMPLETED');

    // 10. GET /api/intercom/status/:agent/:id (missing 400, not found 404, valid 200)
    const stBad = await rawRequest({ port, path: '/api/intercom/status/bob_rest', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(stBad.status, 400);

    const stMissing = await rawRequest({ port, path: '/api/intercom/status/bob_rest/nope', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(stMissing.status, 404);

    const stOk = await rawRequest({ port, path: `/api/intercom/status/bob_rest/${sentId}`, headers: { Authorization: `Bearer ${token}` } });
    assert.equal(stOk.status, 200);
    assert.equal(JSON.parse(stOk.body).status, 'COMPLETED');

    // Clear inbox via DELETE (missing 400 + valid 200)
    const clearMissing = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/inbox/clear',
      headers: authHeaders,
      body: JSON.stringify({})
    });
    assert.equal(clearMissing.status, 400);

    const clearOk = await rawRequest({
      port,
      method: 'DELETE',
      path: '/api/intercom/inbox?agent=bob_rest',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(clearOk.status, 200);

    // 11. GET /api/intercom/dlq & POST /api/intercom/dlq/clear
    enqueueDlq({ id: 'dlq_rest_01', to: 'bob_rest', message: 'failed delivery' }, 'ETIMEDOUT');
    const dlqGet = await rawRequest({ port, path: '/api/intercom/dlq', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(dlqGet.status, 200);
    assert.equal(JSON.parse(dlqGet.body).length, 1);

    const dlqClear = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/dlq/clear',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(dlqClear.status, 200);

    const dlqAfter = await rawRequest({ port, path: '/api/intercom/dlq', headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(JSON.parse(dlqAfter.body), []);

    // 12. POST /api/intercom/spawn (validation error only — never spawn real IDE terminals)
    const spawnBad = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/spawn',
      headers: authHeaders,
      body: JSON.stringify({})
    });
    assert.equal(spawnBad.status, 400);

    // 13. POST /api/intercom/interrupt (default router handler without ctx.handleInterrupt)
    const intBad = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/interrupt',
      headers: authHeaders,
      body: JSON.stringify({ agent: '../bad' })
    });
    assert.equal(intBad.status, 400);

    const intOk = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/interrupt',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'bob_rest', reason: 'Router test interrupt' })
    });
    assert.equal(intOk.status, 200);
    assert.equal(JSON.parse(intOk.body).status, 'INTERRUPTED');

    // 14. GET /metrics
    const metricsRes = await rawRequest({ port, path: '/metrics', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(metricsRes.status, 200);
    assert.match(metricsRes.headers['content-type'], /text\/plain/);

    // 15. POST /api/intercom/shutdown
    const shutRes = await rawRequest({
      port,
      method: 'POST',
      path: '/api/intercom/shutdown',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(shutRes.status, 200);
    assert.equal(JSON.parse(shutRes.body).status, 'SHUTTING_DOWN');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownCalled, true);
    assert.ok(broadcasts.length >= 2);
  });
});
