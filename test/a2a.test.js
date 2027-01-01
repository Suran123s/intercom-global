// test/a2a.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const {
  JSON_RPC_ERRORS,
  generateAgentCard,
  processA2AMessage,
  processA2AMessageAsync,
  getA2ATask,
  getA2ATaskAsync,
  cancelA2ATask,
  cancelA2ATaskAsync,
  syncA2ATaskFromMeshAck,
  syncA2ATaskFromMeshAckAsync,
  reconcileTaskWithMesh,
  reconcileTaskWithMeshAsync,
  handleA2AJsonRpc,
  getA2ATasksDir,
  getA2AMeshIndexDir,
  sanitizeTaskId,
  pruneExpiredTaskFiles,
  pruneExpiredTaskFilesAsync,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { createServer, dispatchMessage, sendError } = require('../src/core/server');
const { issueScopedToken } = require('../src/core/auth');
const { enqueueDlq, getPoisonDir } = require('../src/core/dlq');
const { clearInboxSync } = require('../src/core/mesh');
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

test('A2A JSON-RPC 2.0 HTTP dispatch: message/send, tasks/get, tasks/cancel, and standard error codes', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-jsonrpc-');
  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const authHeaders = {
    Authorization: `Bearer ${server.authToken}`,
    'Content-Type': 'application/json'
  };
  const testAgent = 'a2a-rpc-' + Date.now();

  // 1. message/send returns valid JSON-RPC 2.0 result envelope preserving id (including falsy id: 0)
  const sendRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'message/send',
      params: {
        sender: 'rpc-orchestrator',
        recipient: testAgent,
        message: {
          role: 'user',
          parts: [{ text: 'Execute verification pipeline' }]
        }
      }
    })
  });
  assert.strictEqual(sendRes.status, 200);
  const sendBody = await sendRes.json();
  assert.strictEqual(sendBody.jsonrpc, '2.0');
  assert.strictEqual(sendBody.id, 0);
  assert.strictEqual(sendBody.error, undefined);
  assert.ok(sendBody.result);
  assert.match(sendBody.result.taskId, UUID_TASK_ID_RE);
  assert.strictEqual(sendBody.result.status, 'SUBMITTED');
  assert.strictEqual(sendBody.result.recipient, testAgent);

  const taskId = sendBody.result.taskId;

  // 2. tasks/get returns JSON-RPC 2.0 envelope (not HTTP 400)
  const getRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'get-req-1',
      method: 'tasks/get',
      params: { id: taskId }
    })
  });
  assert.strictEqual(getRes.status, 200);
  const getBody = await getRes.json();
  assert.strictEqual(getBody.jsonrpc, '2.0');
  assert.strictEqual(getBody.id, 'get-req-1');
  assert.strictEqual(getBody.result.taskId, taskId);
  assert.strictEqual(getBody.result.status, 'SUBMITTED');

  // 3. tasks/cancel transitions task to CANCELED and persists
  const cancelRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'cancel-req-1',
      method: 'tasks/cancel',
      params: { taskId }
    })
  });
  assert.strictEqual(cancelRes.status, 200);
  const cancelBody = await cancelRes.json();
  assert.strictEqual(cancelBody.jsonrpc, '2.0');
  assert.strictEqual(cancelBody.id, 'cancel-req-1');
  assert.strictEqual(cancelBody.result.status, 'CANCELED');

  // 4. Unknown method returns -32601 Method not found
  const unknownRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'unk-1',
      method: 'tasks/nonexistent',
      params: {}
    })
  });
  assert.strictEqual(unknownRes.status, 200);
  const unknownBody = await unknownRes.json();
  assert.strictEqual(unknownBody.jsonrpc, '2.0');
  assert.strictEqual(unknownBody.id, 'unk-1');
  assert.strictEqual(unknownBody.error.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);

  // 5. Invalid JSON body returns -32700 Parse error
  const parseErrRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: '{"jsonrpc":"2.0", "method":'
  });
  assert.strictEqual(parseErrRes.status, 200);
  const parseErrBody = await parseErrRes.json();
  assert.strictEqual(parseErrBody.jsonrpc, '2.0');
  assert.strictEqual(parseErrBody.id, null);
  assert.strictEqual(parseErrBody.error.code, JSON_RPC_ERRORS.PARSE_ERROR);

  // 6. Invalid Request (-32600): wrong jsonrpc version
  const invalidReqRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '1.0',
      id: 'bad-ver',
      method: 'tasks/get',
      params: { id: taskId }
    })
  });
  assert.strictEqual(invalidReqRes.status, 200);
  const invalidReqBody = await invalidReqRes.json();
  assert.strictEqual(invalidReqBody.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
  assert.strictEqual(invalidReqBody.id, 'bad-ver');

  // 7. Invalid params (-32602): missing recipient / missing id
  const invalidParamsRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'bad-params',
      method: 'tasks/get',
      params: {}
    })
  });
  assert.strictEqual(invalidParamsRes.status, 200);
  const invalidParamsBody = await invalidParamsRes.json();
  assert.strictEqual(invalidParamsBody.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);

  // 8. Internal error (-32603) when dispatchFn throws unexpected runtime error
  const internalErr = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'int-err',
    method: 'message/send',
    params: {
      sender: 'rpc-client',
      recipient: testAgent,
      text: 'Trigger internal failure'
    }
  }, () => {
    throw new Error('EIO: disk controller fault');
  });
  assert.strictEqual(internalErr.jsonrpc, '2.0');
  assert.strictEqual(internalErr.id, 'int-err');
  assert.strictEqual(internalErr.error.code, JSON_RPC_ERRORS.INTERNAL_ERROR);
  assert.strictEqual(internalErr.error.message, 'Internal error');
});

test('A2A REST POST /a2a/v1/tasks, discrete safe-fs persistence, and server restart durability', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-persist-');
  const server1 = createServer();
  const port1 = await listenEphemeral(server1);
  const authHeaders1 = {
    Authorization: `Bearer ${server1.authToken}`,
    'Content-Type': 'application/json'
  };
  const testAgent = 'a2a-persist-' + Date.now();

  // 1. Unauthenticated POST /a2a/v1/tasks must be rejected with HTTP 401
  const unauthRes = await fetch(`http://127.0.0.1:${port1}/a2a/v1/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: 'rest-client',
      recipient: testAgent,
      text: 'Should require bearer token'
    })
  });
  assert.strictEqual(unauthRes.status, 401);

  // 2. Authenticated POST /a2a/v1/tasks returns flat JSON task
  const createRes = await fetch(`http://127.0.0.1:${port1}/a2a/v1/tasks`, {
    method: 'POST',
    headers: authHeaders1,
    body: JSON.stringify({
      sender: 'rest-client',
      recipient: testAgent,
      message: { content: { text: 'Survive daemon restart' } }
    })
  });
  assert.strictEqual(createRes.status, 200);
  const createdTask = await createRes.json();
  assert.strictEqual(createdTask.status, 'SUBMITTED');
  assert.match(createdTask.taskId, UUID_TASK_ID_RE);

  // 3. Verify discrete task file exists under mesh/a2a-tasks/<taskId>.json with owner-only perms
  const tasksDir = getA2ATasksDir();
  const taskFile = path.join(tasksDir, `${createdTask.taskId}.json`);
  assert.ok(fs.existsSync(taskFile), 'Discrete A2A task file must exist on disk');
  if (process.platform !== 'win32') {
    const dirMode = fs.statSync(tasksDir).mode & 0o777;
    const fileMode = fs.statSync(taskFile).mode & 0o777;
    assert.strictEqual(dirMode, 0o700, 'a2a-tasks directory must have owner-only 0o700 permissions');
    assert.strictEqual(fileMode, 0o600, 'discrete task file must have owner-only 0o600 permissions');
  }

  // 4. Simulate full daemon/server restart: close server1, wipe in-memory cache, start server2
  await closeServer(server1);
  clearA2ATaskCache();

  const server2 = createServer();
  const port2 = await listenEphemeral(server2);
  t.after(() => closeServer(server2));
  const authHeaders2 = {
    Authorization: `Bearer ${server2.authToken}`,
    'Content-Type': 'application/json'
  };

  // 5. GET /a2a/v1/tasks/:taskId succeeds with HTTP 200 after restart
  const getAfterRestart = await fetch(`http://127.0.0.1:${port2}/a2a/v1/tasks/${createdTask.taskId}`, {
    headers: { Authorization: `Bearer ${server2.authToken}` }
  });
  assert.strictEqual(getAfterRestart.status, 200);
  const loadedTask = await getAfterRestart.json();
  assert.strictEqual(loadedTask.taskId, createdTask.taskId);
  assert.strictEqual(loadedTask.status, 'SUBMITTED');
  assert.strictEqual(loadedTask.metadata.meshId, createdTask.metadata.meshId);

  // 6. JSON-RPC tasks/get also succeeds after restart
  clearA2ATaskCache();
  const rpcAfterRestart = await fetch(`http://127.0.0.1:${port2}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders2,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'post-restart-1',
      method: 'tasks/get',
      params: { id: createdTask.taskId }
    })
  });
  assert.strictEqual(rpcAfterRestart.status, 200);
  const rpcBody = await rpcAfterRestart.json();
  assert.strictEqual(rpcBody.jsonrpc, '2.0');
  assert.strictEqual(rpcBody.id, 'post-restart-1');
  assert.strictEqual(rpcBody.result.taskId, createdTask.taskId);
});

test('A2A task status reconciles with /api/intercom/ack (ACKNOWLEDGED, COMPLETED) and DLQ_FAILED', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-ack-');
  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const authHeaders = {
    Authorization: `Bearer ${server.authToken}`,
    'Content-Type': 'application/json'
  };
  const testAgent = 'a2a-ack-' + Date.now();

  // 1. Submit task via JSON-RPC message/send
  const sendRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'ack-flow-1',
      method: 'message/send',
      params: {
        sender: 'external-a2a',
        recipient: testAgent,
        text: 'Process order batch'
      }
    })
  });
  const sendBody = await sendRes.json();
  const taskId = sendBody.result.taskId;
  const meshId = sendBody.result.metadata.meshId;

  // 2. ACK with ACKNOWLEDGED -> maps to WORKING
  const ackWorkingRes = await fetch(`http://127.0.0.1:${testPort}/api/intercom/ack`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      agent: testAgent,
      messageId: meshId,
      status: 'ACKNOWLEDGED'
    })
  });
  assert.strictEqual(ackWorkingRes.status, 200);

  const pollWorkingRes = await fetch(`http://127.0.0.1:${testPort}/a2a/tasks/${taskId}`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(pollWorkingRes.status, 200);
  const workingTask = await pollWorkingRes.json();
  assert.strictEqual(workingTask.status, 'WORKING');

  // 3. ACK with COMPLETED + result -> maps to COMPLETED with updatedTime and result
  const ackDoneRes = await fetch(`http://127.0.0.1:${testPort}/api/intercom/ack`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      agent: testAgent,
      messageId: meshId,
      status: 'COMPLETED',
      result: { processed: 42, ok: true }
    })
  });
  assert.strictEqual(ackDoneRes.status, 200);

  // Verify immediate disk sync even after clearing memory cache
  clearA2ATaskCache();
  const rpcDoneRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'ack-flow-2',
      method: 'tasks/get',
      params: { id: taskId }
    })
  });
  assert.strictEqual(rpcDoneRes.status, 200);
  const rpcDoneBody = await rpcDoneRes.json();
  assert.strictEqual(rpcDoneBody.result.status, 'COMPLETED');
  assert.deepStrictEqual(rpcDoneBody.result.result, { processed: 42, ok: true });
  assert.ok(Date.parse(rpcDoneBody.result.updatedTime) >= Date.parse(sendBody.result.createdTime));

  // Attempting to cancel a COMPLETED task returns -32002
  const cancelCompletedRes = await fetch(`http://127.0.0.1:${testPort}/a2a/sendMessage`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'ack-flow-3',
      method: 'tasks/cancel',
      params: { id: taskId }
    })
  });
  const cancelCompletedBody = await cancelCompletedRes.json();
  assert.strictEqual(cancelCompletedBody.error.code, JSON_RPC_ERRORS.TASK_NOT_CANCELABLE);

  // 4. DLQ_FAILED reconciliation on read
  const dlqAgent = 'a2a-dlq-' + Date.now();
  const dlqTask = processA2AMessage({
    sender: 'external-a2a',
    recipient: dlqAgent,
    text: 'Will fail into DLQ'
  }, dispatchMessage);
  clearInboxSync(dlqAgent);
  enqueueDlq({ id: dlqTask.metadata.meshId, to: dlqAgent, from: 'external-a2a' }, 'target unreachable');

  clearA2ATaskCache();
  const reconciledFailed = getA2ATask(dlqTask.taskId);
  assert.strictEqual(reconciledFailed.status, 'FAILED');
});

test('A2A taskId path traversal rejection and configurable TTL pruning', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-sec-');

  // 1. Path traversal and Windows reserved names rejected
  assert.throws(() => sanitizeTaskId('../etc/passwd'), /SecurityError|Invalid A2A taskId/);
  assert.throws(() => sanitizeTaskId('..\\windows\\system32'), /SecurityError|Invalid A2A taskId/);
  assert.throws(() => sanitizeTaskId('CON'), /SecurityError|Invalid A2A taskId/);

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const traversalRes = await fetch(`http://127.0.0.1:${testPort}/a2a/tasks/..%2F..%2Fetc%2Fpasswd`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(traversalRes.status, 400);

  // 2. TTL pruning removes expired task files from disk
  const prevTtl = process.env.INTERCOM_A2A_TASK_TTL_MS;
  process.env.INTERCOM_A2A_TASK_TTL_MS = '30';
  t.after(() => {
    if (prevTtl === undefined) delete process.env.INTERCOM_A2A_TASK_TTL_MS;
    else process.env.INTERCOM_A2A_TASK_TTL_MS = prevTtl;
  });

  const agent = 'a2a-ttl-' + Date.now();
  const shortLived = processA2AMessage({
    sender: 'ttl-client',
    recipient: agent,
    text: 'Short-lived task'
  }, dispatchMessage);
  const taskFile = path.join(getA2ATasksDir(), `${shortLived.taskId}.json`);
  assert.ok(fs.existsSync(taskFile));

  await new Promise(resolve => setTimeout(resolve, 60));
  const pruned = pruneExpiredTaskFiles(getA2ATasksDir(), true);
  assert.ok(pruned >= 1, 'Expired task file should be pruned');
  assert.ok(!fs.existsSync(taskFile), 'Expired task file must be removed from disk');
  assert.strictEqual(getA2ATask(shortLived.taskId), null);
});

test('A2A async storage: DLQ_POISONED reconciliation, reverse index cleanup on prune, and legacy cold-start fallback', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-async-');
  clearA2ATaskCache();

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${server.authToken}`
  };

  // 1. Async DLQ_POISONED reconciliation via GET /a2a/tasks/:id and JSON-RPC tasks/get
  const poisonAgent = 'a2a-poison-' + Date.now();
  const poisonTask = await processA2AMessageAsync({
    sender: 'external-a2a',
    recipient: poisonAgent,
    text: 'Will become poisoned in DLQ'
  }, dispatchMessage);
  clearInboxSync(poisonAgent);

  const poisonDir = getPoisonDir();
  fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
  const poisonFile = path.join(poisonDir, `${poisonTask.metadata.meshId}.json`);
  fs.writeFileSync(poisonFile, JSON.stringify({
    id: poisonTask.metadata.meshId,
    to: poisonAgent,
    from: 'external-a2a',
    failureReason: 'poison pill max retries exceeded',
    statusUpdatedAt: new Date().toISOString()
  }), { mode: 0o600 });

  clearA2ATaskCache();
  const getRes = await fetch(`http://127.0.0.1:${testPort}/a2a/tasks/${encodeURIComponent(poisonTask.taskId)}`, {
    headers: { Authorization: `Bearer ${server.authToken}` }
  });
  assert.strictEqual(getRes.status, 200);
  const getBody = await getRes.json();
  assert.strictEqual(getBody.status, 'FAILED');
  assert.strictEqual(getBody.result, 'poison pill max retries exceeded');

  // Verify reverse index entry exists with 0o600 mode (on POSIX)
  const tasksDir = getA2ATasksDir();
  const indexDir = getA2AMeshIndexDir(tasksDir);
  const indexFile = path.join(indexDir, `${poisonTask.metadata.meshId}.json`);
  assert.ok(fs.existsSync(indexFile), 'Reverse index file should exist under by-mesh/');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(indexDir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(indexFile).mode & 0o777, 0o600);
  }

  // 2. Legacy cold-start fallback: remove by-mesh/ and clear cache, then syncA2ATaskFromMeshAckAsync still updates task
  const legacyAgent = 'a2a-legacy-' + Date.now();
  const legacyTask = await processA2AMessageAsync({
    sender: 'external-a2a',
    recipient: legacyAgent,
    text: 'Legacy disk layout task'
  }, dispatchMessage);
  fs.rmSync(indexDir, { recursive: true, force: true });
  clearA2ATaskCache();

  const synced = await syncA2ATaskFromMeshAckAsync(
    legacyAgent,
    legacyTask.metadata.meshId,
    'COMPLETED',
    { recoveredFromLegacy: true }
  );
  assert.strictEqual(synced.length, 1);
  assert.strictEqual(synced[0].status, 'COMPLETED');
  assert.deepStrictEqual(synced[0].result, { recoveredFromLegacy: true });
  assert.ok(fs.existsSync(path.join(indexDir, `${legacyTask.metadata.meshId}.json`)), 'Cold-start fallback should rebuild by-mesh index');

  // 3. pruneExpiredTaskFilesAsync removes expired task files and their by-mesh/ reverse index entries
  const prevTtl = process.env.INTERCOM_A2A_TASK_TTL_MS;
  process.env.INTERCOM_A2A_TASK_TTL_MS = '30';
  t.after(() => {
    if (prevTtl === undefined) delete process.env.INTERCOM_A2A_TASK_TTL_MS;
    else process.env.INTERCOM_A2A_TASK_TTL_MS = prevTtl;
  });

  const expAgent = 'a2a-exp-' + Date.now();
  const expTask = await processA2AMessageAsync({
    sender: 'ttl-client',
    recipient: expAgent,
    text: 'Async expiring task'
  }, dispatchMessage);
  const expTaskFile = path.join(tasksDir, `${expTask.taskId}.json`);
  const expIndexFile = path.join(indexDir, `${expTask.metadata.meshId}.json`);
  assert.ok(fs.existsSync(expTaskFile));
  assert.ok(fs.existsSync(expIndexFile));

  await new Promise(resolve => setTimeout(resolve, 60));
  const prunedAsync = await pruneExpiredTaskFilesAsync(tasksDir, true);
  assert.ok(prunedAsync >= 1);
  assert.ok(!fs.existsSync(expTaskFile), 'Expired task file must be removed by pruneExpiredTaskFilesAsync');
  assert.ok(!fs.existsSync(expIndexFile), 'Expired reverse index entry must be removed by pruneExpiredTaskFilesAsync');
  assert.strictEqual(await getA2ATaskAsync(expTask.taskId), null);
});

test('A2A terminal state immutability: delayed PROCESSING/ACKNOWLEDGED updates cannot downgrade COMPLETED or FAILED', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-terminal-');
  clearA2ATaskCache();

  const agent = 'a2a-term-' + Date.now();
  const completedTask = await processA2AMessageAsync({
    sender: 'external-a2a',
    recipient: agent,
    text: 'Task that completes'
  }, dispatchMessage);

  // Transition to COMPLETED
  const doneUpdates = await syncA2ATaskFromMeshAckAsync(
    agent,
    completedTask.metadata.meshId,
    'COMPLETED',
    { answer: 42 }
  );
  assert.strictEqual(doneUpdates.length, 1);
  assert.strictEqual(doneUpdates[0].status, 'COMPLETED');

  // Delayed PROCESSING and ACKNOWLEDGED ACKs (async and sync) must be ignored
  const lateProcAsync = await syncA2ATaskFromMeshAckAsync(
    agent,
    completedTask.metadata.meshId,
    'PROCESSING'
  );
  assert.deepStrictEqual(lateProcAsync, []);

  const lateAckAsync = await syncA2ATaskFromMeshAckAsync(
    agent,
    completedTask.metadata.meshId,
    'ACKNOWLEDGED'
  );
  assert.deepStrictEqual(lateAckAsync, []);

  const lateProcSync = syncA2ATaskFromMeshAck(
    agent,
    completedTask.metadata.meshId,
    'PROCESSING'
  );
  assert.deepStrictEqual(lateProcSync, []);

  // Reconciling a COMPLETED task directly must also leave it COMPLETED
  const reconciledCompletedSync = reconcileTaskWithMesh(doneUpdates[0]);
  assert.strictEqual(reconciledCompletedSync.status, 'COMPLETED');
  const reconciledCompletedAsync = await reconcileTaskWithMeshAsync(doneUpdates[0]);
  assert.strictEqual(reconciledCompletedAsync.status, 'COMPLETED');

  clearA2ATaskCache();
  const persistedCompleted = await getA2ATaskAsync(completedTask.taskId);
  assert.strictEqual(persistedCompleted.status, 'COMPLETED');
  assert.deepStrictEqual(persistedCompleted.result, { answer: 42 });

  // Canceling a COMPLETED task must throw TASK_NOT_CANCELABLE (sync and async)
  assert.throws(
    () => cancelA2ATask(completedTask.taskId),
    (err) => err && err.rpcCode === JSON_RPC_ERRORS.TASK_NOT_CANCELABLE && err.statusCode === 409
  );
  await assert.rejects(
    () => cancelA2ATaskAsync(completedTask.taskId),
    (err) => err && err.rpcCode === JSON_RPC_ERRORS.TASK_NOT_CANCELABLE && err.statusCode === 409
  );

  // Repeat for FAILED terminal state
  const failedTask = await processA2AMessageAsync({
    sender: 'external-a2a',
    recipient: agent,
    text: 'Task that fails'
  }, dispatchMessage);

  const failUpdates = await syncA2ATaskFromMeshAckAsync(
    agent,
    failedTask.metadata.meshId,
    'FAILED',
    'worker crash'
  );
  assert.strictEqual(failUpdates.length, 1);
  assert.strictEqual(failUpdates[0].status, 'FAILED');

  assert.deepStrictEqual(
    await syncA2ATaskFromMeshAckAsync(agent, failedTask.metadata.meshId, 'PROCESSING'),
    []
  );
  assert.deepStrictEqual(
    await syncA2ATaskFromMeshAckAsync(agent, failedTask.metadata.meshId, 'ACKNOWLEDGED'),
    []
  );
  assert.deepStrictEqual(
    syncA2ATaskFromMeshAck(agent, failedTask.metadata.meshId, 'ACKNOWLEDGED'),
    []
  );

  assert.strictEqual(reconcileTaskWithMesh(failUpdates[0]).status, 'FAILED');
  assert.strictEqual((await reconcileTaskWithMeshAsync(failUpdates[0])).status, 'FAILED');

  clearA2ATaskCache();
  const persistedFailed = await getA2ATaskAsync(failedTask.taskId);
  assert.strictEqual(persistedFailed.status, 'FAILED');
  assert.strictEqual(persistedFailed.result, 'worker crash');

  await assert.rejects(
    () => cancelA2ATaskAsync(failedTask.taskId),
    (err) => err && err.rpcCode === JSON_RPC_ERRORS.TASK_NOT_CANCELABLE && err.statusCode === 409
  );

  // Idempotent repeat cancel on CANCELED task
  const cancelableTask = await processA2AMessageAsync({
    sender: 'external-a2a',
    recipient: agent,
    text: 'Task to cancel idempotently'
  }, dispatchMessage);
  const firstCancel = await cancelA2ATaskAsync(cancelableTask.taskId);
  assert.strictEqual(firstCancel.status, 'CANCELED');
  const secondCancel = await cancelA2ATaskAsync(cancelableTask.taskId);
  assert.strictEqual(secondCancel.status, 'CANCELED');
  assert.strictEqual(secondCancel.taskId, cancelableTask.taskId);
});

test('A2A concurrent cancelA2ATaskAsync and syncA2ATaskFromMeshAckAsync serialize without lost updates', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-race-');
  clearA2ATaskCache();

  const agent = 'a2a-race-' + Date.now();
  const rounds = 10;

  for (let i = 0; i < rounds; i++) {
    const task = await processA2AMessageAsync({
      sender: 'race-client',
      recipient: agent,
      text: `Concurrent race round ${i}`
    }, dispatchMessage);

    // Clear cache on alternating rounds to exercise both hot-cache and cold-disk race paths
    if (i % 2 === 1) {
      clearA2ATaskCache();
    }

    const [cancelOutcome, ackOutcome] = await Promise.allSettled([
      cancelA2ATaskAsync(task.taskId),
      syncA2ATaskFromMeshAckAsync(agent, task.metadata.meshId, 'COMPLETED', { round: i })
    ]);

    assert.strictEqual(ackOutcome.status, 'fulfilled', 'ACK sync should not throw');

    // Read authoritative persisted state from disk
    clearA2ATaskCache();
    const finalTask = await getA2ATaskAsync(task.taskId);
    assert.ok(finalTask, 'Task must still exist on disk');

    if (finalTask.status === 'CANCELED') {
      assert.strictEqual(cancelOutcome.status, 'fulfilled');
      assert.strictEqual(cancelOutcome.value.status, 'CANCELED');
      assert.strictEqual(ackOutcome.value.length, 0, 'Late ACK must not overwrite CANCELED task');
    } else if (finalTask.status === 'COMPLETED') {
      assert.strictEqual(ackOutcome.value.length, 1);
      assert.strictEqual(ackOutcome.value[0].status, 'COMPLETED');
      assert.deepStrictEqual(finalTask.result, { round: i });
      assert.strictEqual(cancelOutcome.status, 'rejected', 'Late cancel must fail with TASK_NOT_CANCELABLE');
      assert.strictEqual(cancelOutcome.reason.rpcCode, JSON_RPC_ERRORS.TASK_NOT_CANCELABLE);
    } else {
      assert.fail(`Unexpected final status after cancel/ACK race: ${finalTask.status}`);
    }

    // Delayed PROCESSING ACK after race must never downgrade the winning terminal state
    const delayed = await syncA2ATaskFromMeshAckAsync(agent, task.metadata.meshId, 'PROCESSING');
    assert.deepStrictEqual(delayed, []);
    clearA2ATaskCache();
    const afterDelayed = await getA2ATaskAsync(task.taskId);
    assert.strictEqual(afterDelayed.status, finalTask.status);
  }
});

test('A2A legacy index migration completes after post-upgrade task writes and partial migrations', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-legacy-marker-');
  clearA2ATaskCache();

  const tasksDir = getA2ATasksDir();
  const indexDir = getA2AMeshIndexDir(tasksDir);
  const markerPath = path.join(indexDir, '.legacy-index-complete');
  const agent = 'a2a-legacy-mig-' + Date.now();

  // Scenario 1: Legacy task exists on disk without by-mesh/; then a post-upgrade task write creates by-mesh/
  const legacyTask = await processA2AMessageAsync({
    sender: 'legacy-client',
    recipient: agent,
    text: 'Pre-upgrade task'
  }, dispatchMessage);

  // Remove by-mesh/ to simulate pre-upgrade state on disk
  fs.rmSync(indexDir, { recursive: true, force: true });
  clearA2ATaskCache();

  // Persist a brand new post-upgrade task, which creates by-mesh/<newMeshId>.json (without completion marker)
  const postUpgradeTask = await processA2AMessageAsync({
    sender: 'new-client',
    recipient: agent,
    text: 'Post-upgrade task'
  }, dispatchMessage);

  const postUpgradeIndexFile = path.join(indexDir, `${postUpgradeTask.metadata.meshId}.json`);
  const legacyIndexFile = path.join(indexDir, `${legacyTask.metadata.meshId}.json`);
  assert.ok(fs.existsSync(postUpgradeIndexFile), 'Post-upgrade task write should create by-mesh/ entry');
  assert.ok(!fs.existsSync(legacyIndexFile), 'Legacy task should not yet be indexed');
  assert.ok(!fs.existsSync(markerPath), 'Completion marker should not exist before migration scan');

  const originalPostUpgradeIndexContent = fs.readFileSync(postUpgradeIndexFile, 'utf8');

  // Now an ACK arrives for the legacy task
  clearA2ATaskCache();
  const syncedLegacy = await syncA2ATaskFromMeshAckAsync(
    agent,
    legacyTask.metadata.meshId,
    'COMPLETED',
    { migratedAfterPostUpgradeWrite: true }
  );
  assert.strictEqual(syncedLegacy.length, 1, 'Legacy task must be found and updated even though by-mesh/ already existed');
  assert.strictEqual(syncedLegacy[0].taskId, legacyTask.taskId);
  assert.strictEqual(syncedLegacy[0].status, 'COMPLETED');
  assert.deepStrictEqual(syncedLegacy[0].result, { migratedAfterPostUpgradeWrite: true });
  assert.ok(fs.existsSync(legacyIndexFile), 'Legacy task index entry should be created');
  assert.ok(fs.existsSync(markerPath), 'Completion marker should be written atomically after migration');
  assert.strictEqual(
    fs.readFileSync(postUpgradeIndexFile, 'utf8'),
    originalPostUpgradeIndexContent,
    'Existing post-upgrade by-mesh entry should be preserved without overwriting'
  );

  // Scenario 2: Partial migration (by-mesh/ has 1 of 2 legacy tasks, no completion marker)
  const partialLegacy1 = await processA2AMessageAsync({
    sender: 'legacy-client',
    recipient: agent,
    text: 'Partial migration task 1'
  }, dispatchMessage);
  const partialLegacy2 = await processA2AMessageAsync({
    sender: 'legacy-client',
    recipient: agent,
    text: 'Partial migration task 2'
  }, dispatchMessage);

  // Simulate interrupted migration: remove marker and partialLegacy2's index entry, keep partialLegacy1's entry
  fs.unlinkSync(markerPath);
  const partialIndex1 = path.join(indexDir, `${partialLegacy1.metadata.meshId}.json`);
  const partialIndex2 = path.join(indexDir, `${partialLegacy2.metadata.meshId}.json`);
  fs.unlinkSync(partialIndex2);
  assert.ok(fs.existsSync(partialIndex1));
  assert.ok(!fs.existsSync(partialIndex2));
  assert.ok(!fs.existsSync(markerPath));

  clearA2ATaskCache();
  const syncedPartial2 = await syncA2ATaskFromMeshAckAsync(
    agent,
    partialLegacy2.metadata.meshId,
    'COMPLETED',
    { recoveredFromPartialMigration: true }
  );
  assert.strictEqual(syncedPartial2.length, 1, 'Unindexed legacy task from partial migration must be recovered');
  assert.strictEqual(syncedPartial2[0].taskId, partialLegacy2.taskId);
  assert.strictEqual(syncedPartial2[0].status, 'COMPLETED');
  assert.ok(fs.existsSync(partialIndex2), 'Missing index entry must be created on recovery');
  assert.ok(fs.existsSync(markerPath), 'Completion marker must be written after partial migration finishes');
});

test('handleA2AJsonRpc enforces principal authorization on tasks/get and tasks/cancel while preserving 2-arg backward compatibility', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-rpc-auth-');
  clearA2ATaskCache();

  const aliceToBob = await processA2AMessageAsync({
    sender: 'alice',
    recipient: 'bob',
    text: 'Task from alice to bob'
  }, dispatchMessage);
  const bobToCarol = await processA2AMessageAsync({
    sender: 'bob',
    recipient: 'carol',
    text: 'Task from bob to carol'
  }, dispatchMessage);

  const adminPrincipal = { role: 'admin', isMaster: true };
  const observerPrincipal = { role: 'observer', agent: null, isMaster: false };
  const alicePrincipal = { role: 'agent', agent: 'alice', isMaster: false };
  const bobPrincipal = { role: 'agent', agent: 'bob', isMaster: false };
  const unknownPrincipal = { role: 'guest', agent: 'alice', isMaster: false };

  // 1. Omitting optional 3rd argument stays backward-compatible
  const legacyGet = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'legacy-get',
    method: 'tasks/get',
    params: { id: bobToCarol.taskId }
  }, dispatchMessage);
  assert.strictEqual(legacyGet.error, undefined);
  assert.strictEqual(legacyGet.result.taskId, bobToCarol.taskId);

  // 2. tasks/get: admin and observer can read any task
  for (const principal of [adminPrincipal, observerPrincipal]) {
    const res = await handleA2AJsonRpc({
      jsonrpc: '2.0',
      id: `get-${principal.role}`,
      method: 'tasks/get',
      params: { id: bobToCarol.taskId }
    }, dispatchMessage, { principal });
    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.result.taskId, bobToCarol.taskId);
  }

  // 3. tasks/get: agent can read when sender or recipient, rejected otherwise without task payload
  const aliceReadOwn = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'alice-own',
    method: 'tasks/get',
    params: { id: aliceToBob.taskId }
  }, dispatchMessage, { principal: alicePrincipal });
  assert.strictEqual(aliceReadOwn.error, undefined);
  assert.strictEqual(aliceReadOwn.result.taskId, aliceToBob.taskId);

  const bobReadRecv = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'bob-recv',
    method: 'tasks/get',
    params: { id: aliceToBob.taskId }
  }, dispatchMessage, { principal: bobPrincipal });
  assert.strictEqual(bobReadRecv.error, undefined);
  assert.strictEqual(bobReadRecv.result.taskId, aliceToBob.taskId);

  const aliceReadOther = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'alice-other',
    method: 'tasks/get',
    params: { id: bobToCarol.taskId }
  }, dispatchMessage, { principal: alicePrincipal });
  assert.strictEqual(aliceReadOther.result, undefined);
  assert.strictEqual(aliceReadOther.error.code, JSON_RPC_ERRORS.FORBIDDEN);
  assert.strictEqual(JSON.stringify(aliceReadOther).includes('carol'), false);

  // 4. tasks/get and tasks/cancel reject unrecognized roles fail-closed
  for (const method of ['tasks/get', 'tasks/cancel']) {
    const res = await handleA2AJsonRpc({
      jsonrpc: '2.0',
      id: `unknown-${method}`,
      method,
      params: { id: bobToCarol.taskId }
    }, dispatchMessage, { principal: unknownPrincipal });
    assert.strictEqual(res.result, undefined);
    assert.strictEqual(res.error.code, JSON_RPC_ERRORS.FORBIDDEN);
  }

  // 5. tasks/cancel: observer and non-participant agent are rejected without mutating task state
  for (const principal of [observerPrincipal, alicePrincipal]) {
    const res = await handleA2AJsonRpc({
      jsonrpc: '2.0',
      id: `cancel-denied-${principal.role}`,
      method: 'tasks/cancel',
      params: { id: bobToCarol.taskId }
    }, dispatchMessage, { principal });
    assert.strictEqual(res.result, undefined);
    assert.strictEqual(res.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const cached = await getA2ATaskAsync(bobToCarol.taskId);
    assert.strictEqual(cached.status, 'SUBMITTED');
    clearA2ATaskCache();
    const onDisk = await getA2ATaskAsync(bobToCarol.taskId);
    assert.strictEqual(onDisk.status, 'SUBMITTED');
  }

  // 6. tasks/cancel: participant agent (recipient bob) succeeds, and admin succeeds on any task
  const bobCancel = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'bob-cancel-own',
    method: 'tasks/cancel',
    params: { id: aliceToBob.taskId }
  }, dispatchMessage, { principal: bobPrincipal });
  assert.strictEqual(bobCancel.error, undefined);
  assert.strictEqual(bobCancel.result.status, 'CANCELED');

  const adminCancel = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'admin-cancel-any',
    method: 'tasks/cancel',
    params: { id: bobToCarol.taskId }
  }, dispatchMessage, { principal: adminPrincipal });
  assert.strictEqual(adminCancel.error, undefined);
  assert.strictEqual(adminCancel.result.status, 'CANCELED');
});

test('A2A REST GET /a2a/tasks/:taskId and /a2a/v1/tasks/:taskId enforce participant scoping on server', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-rest-auth-');
  clearA2ATaskCache();

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const aliceToken = issueScopedToken(server.authToken, { scope: 'agent', agent: 'alice' }).token;
  const observerToken = issueScopedToken(server.authToken, { scope: 'observer' }).token;

  const bobToCarol = await processA2AMessageAsync({
    sender: 'bob',
    recipient: 'carol',
    text: 'Confidential task'
  }, dispatchMessage);

  // Scoped agent:alice gets HTTP 403 on both REST paths
  for (const urlPath of [`/a2a/tasks/${bobToCarol.taskId}`, `/a2a/v1/tasks/${bobToCarol.taskId}`]) {
    const res = await fetch(`http://127.0.0.1:${testPort}${urlPath}`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.strictEqual(res.status, 403);
    const bodyText = await res.text();
    assert.strictEqual(bodyText.includes('Confidential task'), false);
  }

  // Observer and admin get HTTP 200 on both REST paths
  for (const token of [observerToken, server.authToken]) {
    for (const urlPath of [`/a2a/tasks/${bobToCarol.taskId}`, `/a2a/v1/tasks/${bobToCarol.taskId}`]) {
      const res = await fetch(`http://127.0.0.1:${testPort}${urlPath}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.taskId, bobToCarol.taskId);
    }
  }
});

test('handleA2AJsonRpc enforces strictAgentAuth, binds omitted senders for agents, and maps HTTP 403 without a2a_internal_error', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-central-auth-');
  clearA2ATaskCache();

  const masterAdmin = { role: 'admin', isMaster: true };
  const observer = { role: 'observer', agent: null, isMaster: false };
  const agentAlice = { role: 'agent', agent: 'alice', isMaster: false };

  const dispatched = [];
  const recordingDispatch = async (from, to, text) => {
    dispatched.push({ from, to, text });
    return dispatchMessage(from, to, text);
  };

  // 1. Scoped agent omitting sender/from binds both dispatch and persisted task.sender to principal.agent
  const boundRpc = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'agent-omitted-sender',
    method: 'message/send',
    params: {
      recipient: 'bob',
      message: { content: { text: 'Hello without explicit sender' } }
    }
  }, recordingDispatch, { principal: agentAlice });
  assert.strictEqual(boundRpc.error, undefined);
  assert.strictEqual(boundRpc.result.sender, 'alice');
  assert.strictEqual(dispatched[dispatched.length - 1].from, 'alice');

  // 2. Unauthenticated and non-strict admin omitting sender preserve 'a2a-client' default
  const unauthTask = await processA2AMessageAsync({
    recipient: 'bob',
    text: 'Unauthenticated default sender'
  }, recordingDispatch);
  assert.strictEqual(unauthTask.sender, 'a2a-client');
  assert.strictEqual(dispatched[dispatched.length - 1].from, 'a2a-client');

  const nonStrictAdminRpc = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'admin-default-sender',
    method: 'message/send',
    params: {
      recipient: 'bob',
      text: 'Admin default sender'
    }
  }, recordingDispatch, { principal: masterAdmin, strictAgentAuth: false });
  assert.strictEqual(nonStrictAdminRpc.error, undefined);
  assert.strictEqual(nonStrictAdminRpc.result.sender, 'a2a-client');
  assert.strictEqual(dispatched[dispatched.length - 1].from, 'a2a-client');

  // 3. Strict-mode master admin succeeds on tasks/get, rejected with FORBIDDEN on message/send and tasks/cancel
  const strictAdminGet = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'strict-admin-get',
    method: 'tasks/get',
    params: { id: boundRpc.result.taskId }
  }, recordingDispatch, { principal: masterAdmin, strictAgentAuth: true });
  assert.strictEqual(strictAdminGet.error, undefined);
  assert.strictEqual(strictAdminGet.result.taskId, boundRpc.result.taskId);

  const strictAdminSend = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'strict-admin-send',
    method: 'message/send',
    params: { recipient: 'bob', text: 'Blocked under strict auth' }
  }, recordingDispatch, { principal: masterAdmin, strictAgentAuth: true });
  assert.strictEqual(strictAdminSend.result, undefined);
  assert.strictEqual(strictAdminSend.error.code, JSON_RPC_ERRORS.FORBIDDEN);

  const strictAdminCancel = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'strict-admin-cancel',
    method: 'tasks/cancel',
    params: { id: boundRpc.result.taskId }
  }, recordingDispatch, { principal: masterAdmin, strictAgentAuth: true });
  assert.strictEqual(strictAdminCancel.result, undefined);
  assert.strictEqual(strictAdminCancel.error.code, JSON_RPC_ERRORS.FORBIDDEN);
  assert.strictEqual((await getA2ATaskAsync(boundRpc.result.taskId)).status, 'SUBMITTED');

  // 4. Observer succeeds on tasks/get, rejected with FORBIDDEN on message/send and tasks/cancel
  const obsGet = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'obs-get',
    method: 'tasks/get',
    params: { id: boundRpc.result.taskId }
  }, recordingDispatch, { principal: observer });
  assert.strictEqual(obsGet.error, undefined);
  assert.strictEqual(obsGet.result.taskId, boundRpc.result.taskId);

  const obsSend = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 'obs-send',
    method: 'message/send',
    params: { recipient: 'bob', text: 'Observer write attempt' }
  }, recordingDispatch, { principal: observer });
  assert.strictEqual(obsSend.result, undefined);
  assert.strictEqual(obsSend.error.code, JSON_RPC_ERRORS.FORBIDDEN);

  // 5. HTTP 403 error without rpcCode maps to JSON-RPC FORBIDDEN (-32003) without logging a2a_internal_error
  const stderrChunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    stderrChunks.push(String(chunk));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  try {
    const forbidden403 = await handleA2AJsonRpc({
      jsonrpc: '2.0',
      id: 'err-403-no-rpccode',
      method: 'message/send',
      params: { sender: 'bob', recipient: 'carol', text: 'Spoofed sender' }
    }, async () => {
      const err = new Error('Forbidden: sender does not match authenticated agent');
      err.statusCode = 403;
      throw err;
    }, { principal: agentAlice });

    assert.strictEqual(forbidden403.result, undefined);
    assert.strictEqual(forbidden403.error.code, JSON_RPC_ERRORS.FORBIDDEN);
    assert.match(forbidden403.error.message, /sender does not match/i);
  } finally {
    process.stderr.write = origWrite;
  }

  const stderrText = stderrChunks.join('');
  assert.strictEqual(stderrText.includes('a2a_internal_error'), false, 'HTTP 403 must not emit a2a_internal_error');
});
