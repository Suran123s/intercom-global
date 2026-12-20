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
  syncA2ATaskFromMeshAckAsync,
  handleA2AJsonRpc,
  getA2ATasksDir,
  getA2AMeshIndexDir,
  sanitizeTaskId,
  pruneExpiredTaskFiles,
  pruneExpiredTaskFilesAsync,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { createServer, dispatchMessage, sendError } = require('../src/core/server');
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
