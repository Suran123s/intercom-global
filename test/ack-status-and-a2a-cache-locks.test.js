// test/ack-status-and-a2a-cache-locks.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const {
  writeMessage,
  ackMessage,
  registerPostAckHook,
  validateAgentName,
  clearMeshCache,
  SecurityError
} = require('../src/core/mesh');
const {
  enqueueDlq,
  getPoisonDir,
  updateMessageStatusAsync,
  getMessageStatus,
  getMessageStatusAsync
} = require('../src/core/dlq');
const {
  processA2AMessageAsync,
  getA2ATask,
  getA2ATaskAsync,
  cancelA2ATask,
  cancelA2ATaskAsync,
  persistTaskRecord,
  persistTaskRecordAsync,
  reconcileTaskWithMesh,
  reconcileTaskWithMeshAsync,
  syncA2ATaskFromMeshAck,
  syncA2ATaskFromMeshAckAsync,
  handleA2AJsonRpc,
  getA2ATasksDir,
  getTaskLockKey,
  sanitizeTaskId,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { dispatchMessage } = require('../src/core/server');
const { handleRequest } = require('../src/routes/router');
const { getMeshDir } = require('../src/config');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer
} = require('./helpers/isolated-env');

function httpGetJson(port, reqPath, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw: data });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('ackMessage archives with stamped ACKNOWLEDGED status, preserves terminal status, and resolves via archive & tombstone', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-ack-status-');
  clearMeshCache();
  clearA2ATaskCache();

  const token = 'test-token-ack-status';
  const server = http.createServer((req, res) => {
    handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage });
  });
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const agent = 'worker2';

  // 1. Archive mode: ackMessage stamps read:true, status:'ACKNOWLEDGED', statusUpdatedAt
  const msg1 = await writeMessage(agent, { from: 'lead', to: agent, message: 'archive me' });
  const acked1 = await ackMessage(agent, msg1.messageId);
  assert.equal(acked1, true);

  const syncStatus1 = getMessageStatus(agent, msg1.messageId);
  assert.ok(syncStatus1);
  assert.equal(syncStatus1.id, msg1.messageId);
  assert.equal(syncStatus1.status, 'ACKNOWLEDGED');
  assert.equal(syncStatus1.read, true);
  assert.ok(syncStatus1.statusUpdatedAt);

  const asyncStatus1 = await getMessageStatusAsync(agent, msg1.messageId);
  assert.ok(asyncStatus1);
  assert.equal(asyncStatus1.status, 'ACKNOWLEDGED');

  const httpRes1 = await httpGetJson(port, `/api/intercom/status/${agent}/${msg1.messageId}`, token);
  assert.equal(httpRes1.status, 200);
  assert.equal(httpRes1.body.status, 'ACKNOWLEDGED');

  // 2. Preserve existing COMPLETED status on archive
  const msg2 = await writeMessage(agent, { from: 'lead', to: agent, message: 'already completed' });
  await updateMessageStatusAsync(agent, msg2.messageId, 'COMPLETED', { ok: true });
  assert.equal(await ackMessage(agent, msg2.messageId), true);

  const status2 = await getMessageStatusAsync(agent, msg2.messageId);
  assert.ok(status2);
  assert.equal(status2.status, 'COMPLETED');
  assert.deepEqual(status2.result, { ok: true });

  // 3. Unlink mode: falls back to active tombstone and returns synthetic ACKNOWLEDGED record
  const msg3 = await writeMessage(agent, { from: 'lead', to: agent, message: 'unlink me' });
  assert.equal(await ackMessage(agent, msg3.messageId, { unlink: true }), true);

  const syncStatus3 = getMessageStatus(agent, msg3.messageId);
  assert.ok(syncStatus3);
  assert.equal(syncStatus3.id, msg3.messageId);
  assert.equal(syncStatus3.status, 'ACKNOWLEDGED');
  assert.equal(syncStatus3.read, true);

  const asyncStatus3 = await getMessageStatusAsync(agent, msg3.messageId);
  assert.ok(asyncStatus3);
  assert.equal(asyncStatus3.status, 'ACKNOWLEDGED');

  const httpRes3 = await httpGetJson(port, `/api/intercom/status/${agent}/${msg3.messageId}`, token);
  assert.equal(httpRes3.status, 200);
  assert.equal(httpRes3.body.status, 'ACKNOWLEDGED');

  // 4. Archive date directory scan order: newest date directory wins over older date directory,
  //    and legacy archived envelopes without terminal status default to ACKNOWLEDGED.
  const meshDir = getMeshDir();
  const olderDir = path.join(meshDir, 'archive', '2026-01-01', agent);
  const newerDir = path.join(meshDir, 'archive', '2026-12-20', agent);
  fs.mkdirSync(olderDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(newerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(olderDir, '1000_dup-archive-id.json'),
    JSON.stringify({ id: 'dup-archive-id', to: agent, message: 'older-copy', status: 'QUEUED' }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(newerDir, '2000_dup-archive-id.json'),
    JSON.stringify({ id: 'dup-archive-id', to: agent, message: 'newer-copy', status: 'QUEUED' }),
    { mode: 0o600 }
  );

  const newestSync = getMessageStatus(agent, 'dup-archive-id');
  assert.equal(newestSync.message, 'newer-copy');
  assert.equal(newestSync.status, 'ACKNOWLEDGED');

  const newestAsync = await getMessageStatusAsync(agent, 'dup-archive-id');
  assert.equal(newestAsync.message, 'newer-copy');
  assert.equal(newestAsync.status, 'ACKNOWLEDGED');
});

test('DLQ and poison status lookups are strictly scoped by recipient (case-insensitive)', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dlq-isolation-');
  clearMeshCache();

  const token = 'test-token-dlq-iso';
  const server = http.createServer((req, res) => {
    handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage });
  });
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  enqueueDlq({
    id: 'dlq-iso-1',
    from: 'sender',
    to: 'agentA',
    message: 'belongs to agentA'
  }, 'ETIMEDOUT');

  const poisonDir = getPoisonDir();
  fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(poisonDir, 'poison-iso-1.json'),
    JSON.stringify({
      id: 'poison-iso-1',
      from: 'sender',
      recipient: 'agentA',
      failureReason: 'INVALID_SCHEMA',
      retries: 1
    }),
    { mode: 0o600 }
  );

  // Owning agent (exact and case-insensitive) gets DLQ_FAILED / DLQ_POISONED
  assert.equal(getMessageStatus('agentA', 'dlq-iso-1')?.status, 'DLQ_FAILED');
  assert.equal((await getMessageStatusAsync('AGENTA', 'dlq-iso-1'))?.status, 'DLQ_FAILED');
  assert.equal(getMessageStatus('agentA', 'poison-iso-1')?.status, 'DLQ_POISONED');
  assert.equal((await getMessageStatusAsync('agenta', 'poison-iso-1'))?.status, 'DLQ_POISONED');

  // Different agent gets null and HTTP 404
  assert.equal(getMessageStatus('agentB', 'dlq-iso-1'), null);
  assert.equal(await getMessageStatusAsync('agentB', 'dlq-iso-1'), null);
  assert.equal(getMessageStatus('agentB', 'poison-iso-1'), null);
  assert.equal(await getMessageStatusAsync('agentB', 'poison-iso-1'), null);

  const dlqCrossHttp = await httpGetJson(port, '/api/intercom/status/agentB/dlq-iso-1', token);
  assert.equal(dlqCrossHttp.status, 404);

  const poisonCrossHttp = await httpGetJson(port, '/api/intercom/status/agentB/poison-iso-1', token);
  assert.equal(poisonCrossHttp.status, 404);
});

test('handleTaskStatus decodes percent-encoded agent/messageId and rejects malformed or extra segments with 400', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-status-url-decode-');
  clearMeshCache();

  const token = 'test-token-url-decode';
  const server = http.createServer((req, res) => {
    handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage });
  });
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const msg = await writeMessage('worker2', { from: 'lead', to: 'worker2', message: 'hello encoded' });
  const encodedId = msg.messageId.replace(/-/g, '%2D');

  // Active inbox lookup with percent-encoded agent and messageId
  const activeRes = await httpGetJson(port, `/api/intercom/status/worker%32/${encodedId}`, token);
  assert.equal(activeRes.status, 200);
  assert.equal(activeRes.body.id, msg.messageId);

  // Acknowledged lookup with percent-encoded agent and messageId
  await ackMessage('worker2', msg.messageId);
  const ackedRes = await httpGetJson(port, `/api/intercom/status/worker%32/${encodedId}`, token);
  assert.equal(ackedRes.status, 200);
  assert.equal(ackedRes.body.status, 'ACKNOWLEDGED');

  // Malformed percent-encoding -> 400
  const malformedRes = await httpGetJson(port, '/api/intercom/status/worker%ZZ/msg-1', token);
  assert.equal(malformedRes.status, 400);

  const malformedIdRes = await httpGetJson(port, '/api/intercom/status/worker2/%E0%A4%A', token);
  assert.equal(malformedIdRes.status, 400);

  // Extra path segments -> 400
  const extraSegRes = await httpGetJson(port, `/api/intercom/status/worker2/${msg.messageId}/extra`, token);
  assert.equal(extraSegRes.status, 400);

  // Encoded traversal / slash injection -> 400 (SecurityError)
  const traversalRes = await httpGetJson(port, '/api/intercom/status/a%2e%2eb/msg-1', token);
  assert.equal(traversalRes.status, 400);

  const slashRes = await httpGetJson(port, '/api/intercom/status/worker%2f2/msg-1', token);
  assert.equal(slashRes.status, 400);
});

test('Post-ack hooks isolate errors and sync A2A tasks both in-process and across processes', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-post-ack-a2a-');
  clearMeshCache();
  clearA2ATaskCache();

  // 1. Register a throwing hook to verify error isolation
  let hookCalled = false;
  const unregister = registerPostAckHook(async () => {
    hookCalled = true;
    throw new Error('simulated post-ack hook crash');
  });
  t.after(() => unregister());

  const task = await processA2AMessageAsync({
    sender: 'a2a-client',
    recipient: 'worker_a2a',
    text: 'Do discrete work'
  }, dispatchMessage);
  assert.equal(task.status, 'SUBMITTED');

  const acked = await ackMessage('worker_a2a', task.metadata.meshId);
  assert.equal(acked, true, 'ackMessage must succeed even when a post-ack hook throws');
  assert.equal(hookCalled, true);

  // In-process post-ack hook immediately moved task to WORKING
  const afterAckAsync = await getA2ATaskAsync(task.taskId);
  assert.equal(afterAckAsync.status, 'WORKING');

  // Even after clearing A2A cache, both sync and async reads return WORKING
  clearA2ATaskCache();
  assert.equal(getA2ATask(task.taskId).status, 'WORKING');
  clearA2ATaskCache();
  assert.equal((await getA2ATaskAsync(task.taskId)).status, 'WORKING');

  // 2. Cross-process ack (child process only imports mesh.js, never a2a.js) with unlink: true
  const task2 = await processA2AMessageAsync({
    sender: 'a2a-client',
    recipient: 'worker_a2a',
    text: 'Cross-process unlink ack'
  }, dispatchMessage);
  assert.equal(task2.status, 'SUBMITTED');

  const repoRoot = path.resolve(__dirname, '..');
  const script = `
    const { ackMessage } = require(${JSON.stringify(path.join(repoRoot, 'src/core/mesh.js'))});
    ackMessage('worker_a2a', ${JSON.stringify(task2.metadata.meshId)}, { unlink: true }).then((ok) => {
      if (!ok) process.exit(2);
    });
  `;
  execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir }
  });

  // Parent reconciles from tombstone via getMessageStatus*
  const reconciledAsync = await getA2ATaskAsync(task2.taskId);
  assert.equal(reconciledAsync.status, 'WORKING');

  clearA2ATaskCache();
  const reconciledSync = getA2ATask(task2.taskId);
  assert.equal(reconciledSync.status, 'WORKING');
});

test('Cross-process A2A cancellation is observed immediately without stale cache and ENOENT evicts cache', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-a2a-cross-cancel-');
  clearMeshCache();
  clearA2ATaskCache();

  const task = await processA2AMessageAsync({
    sender: 'a2a-client',
    recipient: 'worker_cancel',
    text: 'Cancel me from Process B'
  }, dispatchMessage);

  // Warm cache in Process A
  const warm = await getA2ATaskAsync(task.taskId);
  assert.equal(warm.status, 'SUBMITTED');

  // Process B cancels the task on disk
  const repoRoot = path.resolve(__dirname, '..');
  const cancelScript = `
    const { cancelA2ATaskAsync } = require(${JSON.stringify(path.join(repoRoot, 'src/bridges/a2a.js'))});
    cancelA2ATaskAsync(${JSON.stringify(task.taskId)}).then((res) => {
      if (!res || res.status !== 'CANCELED') process.exit(3);
    });
  `;
  execFileSync(process.execPath, ['-e', cancelScript], {
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir }
  });

  // Direct reconcileTaskWithMesh(stale) must observe CANCELED (not masked by !preview.changed)
  const directSync = reconcileTaskWithMesh(warm);
  assert.equal(directSync.status, 'CANCELED');

  // Re-create a second task to test getA2ATask & getA2ATaskAsync directly from warm cache
  const task2 = await processA2AMessageAsync({
    sender: 'a2a-client',
    recipient: 'worker_cancel',
    text: 'Cancel task2 from Process B'
  }, dispatchMessage);
  const warm2 = getA2ATask(task2.taskId);
  assert.equal(warm2.status, 'SUBMITTED');

  const cancelScript2 = `
    const { cancelA2ATaskAsync } = require(${JSON.stringify(path.join(repoRoot, 'src/bridges/a2a.js'))});
    cancelA2ATaskAsync(${JSON.stringify(task2.taskId)}).then((res) => {
      if (!res || res.status !== 'CANCELED') process.exit(3);
    });
  `;
  execFileSync(process.execPath, ['-e', cancelScript2], {
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir }
  });

  assert.equal(getA2ATask(task2.taskId).status, 'CANCELED');
  assert.equal((await getA2ATaskAsync(task2.taskId)).status, 'CANCELED');
  assert.equal((await reconcileTaskWithMeshAsync(warm2)).status, 'CANCELED');

  // Removing the file on disk evicts the cached entry and returns null
  const taskFile = path.join(getA2ATasksDir(), `${task2.taskId}.json`);
  fs.unlinkSync(taskFile);
  assert.equal(await getA2ATaskAsync(task2.taskId), null);
  assert.equal(getA2ATask(task2.taskId), null);
});

test('A2A task cache uses fixed non-sliding TTL so repeated polling expires on schedule', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-fixed-ttl-');
  clearMeshCache();
  clearA2ATaskCache();

  const prevTtl = process.env.INTERCOM_A2A_TASK_TTL_MS;
  process.env.INTERCOM_A2A_TASK_TTL_MS = '200';
  t.after(() => {
    if (prevTtl === undefined) delete process.env.INTERCOM_A2A_TASK_TTL_MS;
    else process.env.INTERCOM_A2A_TASK_TTL_MS = prevTtl;
    clearA2ATaskCache();
  });

  const task = await processA2AMessageAsync({
    sender: 'ttl-client',
    recipient: 'worker_ttl',
    text: 'Expire despite polling'
  }, dispatchMessage);

  // Poll every 50ms over 400ms
  let expired = false;
  const startedAt = Date.now();
  while (Date.now() - startedAt < 450) {
    const res = await getA2ATaskAsync(task.taskId);
    if (res === null) {
      expired = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  assert.equal(expired, true, 'Repeatedly polled task must expire after fixed 200ms TTL');
  assert.equal(getA2ATask(task.taskId), null);
});

test('Hashed SHA-256 lock keys support dotted task IDs (task-1.0) without relaxing validateAgentName', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-dotted-id-');
  clearMeshCache();
  clearA2ATaskCache();

  // 1. validateAgentName still rejects dotted identifiers; getTaskLockKey produces valid SHA-256 key
  assert.throws(() => validateAgentName('task-1.0'), (err) => err instanceof SecurityError);
  const lockKey1 = getTaskLockKey('task-1.0');
  const lockKey2 = getTaskLockKey('task-1.0');
  assert.equal(lockKey1, lockKey2);
  assert.match(lockKey1, /^a2a_task_[0-9a-f]{64}$/);
  assert.equal(validateAgentName(lockKey1), lockKey1);

  // 2. Traversal inputs remain blocked by sanitizeTaskId
  for (const bad of ['..', '../a', 'a..b', '.', 'a/b']) {
    assert.throws(() => sanitizeTaskId(bad), (err) => err instanceof SecurityError);
  }

  // 3. Full lifecycle for dotted task IDs: persist*, reconcile*, sync*, cancel*, JSON-RPC tasks/cancel
  const msgSync = await writeMessage('worker_dot', { from: 'lead', to: 'worker_dot', message: 'sync dotted' });
  const nowIso = new Date().toISOString();
  const dottedTaskSync = {
    taskId: 'task-1.0',
    status: 'SUBMITTED',
    createdTime: nowIso,
    updatedTime: nowIso,
    recipient: 'worker_dot',
    sender: 'lead',
    metadata: { meshId: msgSync.messageId }
  };
  persistTaskRecord(dottedTaskSync);
  assert.equal(getA2ATask('task-1.0').taskId, 'task-1.0');

  await updateMessageStatusAsync('worker_dot', msgSync.messageId, 'PROCESSING');
  const recSync = reconcileTaskWithMesh(dottedTaskSync);
  assert.equal(recSync.status, 'WORKING');

  const syncedSync = syncA2ATaskFromMeshAck('worker_dot', msgSync.messageId, 'ACKNOWLEDGED');
  assert.ok(Array.isArray(syncedSync));

  const canceledSync = cancelA2ATask('task-1.0');
  assert.equal(canceledSync.status, 'CANCELED');

  // Async lifecycle + JSON-RPC tasks/cancel on task-2.0
  const msgAsync = await writeMessage('worker_dot', { from: 'lead', to: 'worker_dot', message: 'async dotted' });
  const dottedTaskAsync = {
    taskId: 'task-2.0',
    status: 'SUBMITTED',
    createdTime: nowIso,
    updatedTime: nowIso,
    recipient: 'worker_dot',
    sender: 'lead',
    metadata: { meshId: msgAsync.messageId }
  };
  await persistTaskRecordAsync(dottedTaskAsync);

  await updateMessageStatusAsync('worker_dot', msgAsync.messageId, 'PROCESSING');
  const recAsync = await reconcileTaskWithMeshAsync(dottedTaskAsync);
  assert.equal(recAsync.status, 'WORKING');

  const syncedAsync = await syncA2ATaskFromMeshAckAsync('worker_dot', msgAsync.messageId, 'ACKNOWLEDGED');
  assert.ok(Array.isArray(syncedAsync));

  const rpcCancel = await handleA2AJsonRpc({
    jsonrpc: '2.0',
    id: 42,
    method: 'tasks/cancel',
    params: { id: 'task-2.0' }
  }, dispatchMessage);
  assert.equal(rpcCancel.error, undefined);
  assert.equal(rpcCancel.result.taskId, 'task-2.0');
  assert.equal(rpcCancel.result.status, 'CANCELED');

  // Also test cancelA2ATaskAsync directly on task-3.0
  const dottedTask3 = {
    taskId: 'task-3.0',
    status: 'SUBMITTED',
    createdTime: nowIso,
    updatedTime: nowIso,
    recipient: 'worker_dot',
    sender: 'lead',
    metadata: { meshId: 'mesh-dot-3' }
  };
  await persistTaskRecordAsync(dottedTask3);
  const canceledAsync = await cancelA2ATaskAsync('task-3.0');
  assert.equal(canceledAsync.status, 'CANCELED');
});
