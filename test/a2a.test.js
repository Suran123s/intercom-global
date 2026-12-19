// test/a2a.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { generateAgentCard, processA2AMessage, getA2ATask } = require('../src/bridges/a2a');
const { createServer, dispatchMessage, sendError } = require('../src/core/server');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('./helpers/isolated-env');

const UUID_TASK_ID_RE = /^task-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('A2A Agent Card generation contains required A2A schema fields', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-card-');
  const card = await generateAgentCard('http://localhost:4150');
  assert.strictEqual(card.name, 'Intercom Global Mesh Coordinator');
  assert.strictEqual(card.version, '1.0.0');
  assert.strictEqual(card.protocolVersion, '1.0');
  assert.ok(Array.isArray(card.supportedInterfaces));
  assert.ok(Array.isArray(card.skills));
  assert.ok(card.skills.some(s => s.id === 'universal-mesh-relay'));

  // Untrusted non-loopback host passed directly must never appear in supportedInterfaces
  const untrustedCard = await generateAgentCard('http://attacker.example:4150');
  for (const iface of untrustedCard.supportedInterfaces) {
    assert.ok(!iface.url.includes('attacker.example'), 'Untrusted host must not appear in Agent Card URLs');
  }
});

test('A2A processA2AMessage creates valid task record with CSPRNG UUID task ID', (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-proc-');
  const testAgent = 'a2a-test-' + Date.now();

  const payload = {
    sender: 'a2a-client-1',
    recipient: testAgent,
    message: {
      content: {
        text: 'A2A task payload'
      }
    }
  };

  const task = processA2AMessage(payload, dispatchMessage);
  assert.match(task.taskId, UUID_TASK_ID_RE, 'A2A taskId must use crypto.randomUUID()');
  assert.strictEqual(task.status, 'SUBMITTED');
  assert.strictEqual(task.recipient, testAgent);
  assert.strictEqual(task.sender, 'a2a-client-1');

  const retrieved = getA2ATask(task.taskId);
  assert.deepStrictEqual(retrieved, task);
});

test('A2A HTTP endpoints: /.well-known/agent.json, /a2a/sendMessage, Host, Content-Type, and security headers', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-http-');
  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const authHeaders = { Authorization: `Bearer ${server.authToken}` };
  const testAgent = 'a2a-http-' + Date.now();

  // 1. GET /.well-known/agent.json
  const cardResponse = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: authHeaders
  });
  assert.strictEqual(cardResponse.status, 200);
  assert.strictEqual(cardResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(cardResponse.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(cardResponse.headers.get('content-security-policy'), "default-src 'none'");
  assert.strictEqual(cardResponse.headers.get('cache-control'), 'no-store');
  const cardJson = await cardResponse.json();
  assert.strictEqual(cardJson.name, 'Intercom Global Mesh Coordinator');

  // 2. Host header validation: non-loopback Host returns HTTP 403
  const badHostRes = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: testPort,
      path: '/.well-known/agent.json',
      method: 'GET',
      headers: {
        Host: 'attacker.example:4150',
        Authorization: `Bearer ${server.authToken}`
      }
    }, (res) => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.strictEqual(badHostRes.status, 403);
  assert.strictEqual(badHostRes.headers['x-content-type-options'], 'nosniff');
  assert.ok(!badHostRes.body.includes('attacker.example'));

  // 3. Content-Type enforcement: text/plain POST returns HTTP 415
  const badContentTypeRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'text/plain' },
    body: JSON.stringify({
      sender: 'remote-agent',
      recipient: testAgent,
      message: { content: { text: 'Should be rejected' } }
    })
  });
  assert.strictEqual(badContentTypeRes.status, 415);

  // 4. POST /a2a/sendMessage with application/json; charset=utf-8 succeeds
  const msgResponse = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      sender: 'remote-agent',
      recipient: testAgent,
      message: { content: { text: 'Hello via A2A HTTP' } }
    })
  });
  assert.strictEqual(msgResponse.status, 200);
  const msgJson = await msgResponse.json();
  assert.strictEqual(msgJson.status, 'SUBMITTED');
  assert.match(msgJson.taskId, UUID_TASK_ID_RE);

  // 5. GET /a2a/tasks/:taskId
  const taskResponse = await fetch(`http://127.0.0.1:${testPort}/a2a/tasks/${msgJson.taskId}`, {
    headers: authHeaders
  });
  assert.strictEqual(taskResponse.status, 200);
  const taskJson = await taskResponse.json();
  assert.strictEqual(taskJson.taskId, msgJson.taskId);
  assert.strictEqual(taskJson.status, 'SUBMITTED');
});

test('sendError helper correctly formats error responses and sanitizes 5xx errors', () => {
  let status = null;
  let headers = null;
  let body = null;
  const res = {
    writeHead(s, h) {
      status = s;
      headers = h;
    },
    end(b) {
      body = b;
    }
  };

  sendError(res, new Error('Invalid parameter'), 400);
  assert.strictEqual(status, 400);
  assert.strictEqual(headers['Content-Type'], 'application/json');
  assert.strictEqual(headers['X-Content-Type-Options'], 'nosniff');
  assert.strictEqual(headers['X-Frame-Options'], 'DENY');
  assert.deepStrictEqual(JSON.parse(body), { error: 'Invalid parameter' });

  sendError(res, 'Not found error', 404);
  assert.strictEqual(status, 404);
  assert.deepStrictEqual(JSON.parse(body), { error: 'Not found error' });

  sendError(res, new Error('ENOENT: /secret/internal/path'), 500);
  assert.strictEqual(status, 500);
  assert.deepStrictEqual(JSON.parse(body), { error: 'Internal server error' });
});
