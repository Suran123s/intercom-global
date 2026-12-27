/**
 * test/daemon-event-loop-nonblocking.test.js
 *
 * Verifies that IntercomDaemon and router.js never block the Node.js event loop
 * with Atomics.wait when CAS locks are held under contention:
 * - Holds mailbox, channel, and DLQ CAS locks
 * - Issues concurrent contended HTTP writes/updates (ack, channel send, dlq clear)
 * - Simultaneously issues /health checks and SSE message fanout to an unlocked agent
 * - Asserts /health and SSE fanout complete in <25 ms while locks remain held
 * - Releases locks and asserts all contended requests succeed cleanly
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

const { IntercomDaemon } = require('../src/core/daemon');
const { acquireLock, releaseLock, writeMessage, clearInbox, getInboxDir } = require('../src/core/mesh');
const { activeTempFiles } = require('../src/core/safe-fs');
const { enqueueDlq } = require('../src/core/dlq');
const {
  persistTaskRecordAsync,
  getA2ATasksDir,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');

function httpRequest(port, method, urlPath, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const start = performance.now();
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        body: data,
        durationMs: performance.now() - start
      }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function connectSseAndWaitForMessage(port, agentName, token = null) {
  return new Promise((resolve, reject) => {
    let connectedResolve;
    let messageResolve;
    const connectedPromise = new Promise((r) => { connectedResolve = r; });
    const messagePromise = new Promise((r) => { messageResolve = r; });
    let buffer = '';

    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: `/api/intercom/events?agent=${encodeURIComponent(agentName)}`,
      headers
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Unexpected SSE status: ${res.statusCode}`));
        return;
      }
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes(': connected') && connectedResolve) {
          connectedResolve();
          connectedResolve = null;
        }
        if (buffer.includes('event: message') && messageResolve) {
          messageResolve(performance.now());
          messageResolve = null;
        }
      });
    });

    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });

    connectedPromise.then(() => {
      resolve({
        messagePromise,
        close: () => {
          try { req.destroy(); } catch {}
        }
      });
    });
  });
}

describe('Daemon & Router Event-Loop Non-Blocking Under CAS Lock Contention', () => {
  let iso;
  let daemon;
  let lastWriteCompletedAt;

  beforeEach(async () => {
    iso = createIsolatedMeshEnv('intercom-nonblocking-');
    lastWriteCompletedAt = null;
    daemon = new IntercomDaemon({
      port: 0,
      writeMessage: async (...args) => {
        const result = await writeMessage(...args);
        lastWriteCompletedAt = performance.now();
        return result;
      }
    });
    await daemon.start();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    iso.cleanup();
  });

  test('/health and SSE fanout complete in <25ms while mailbox, channel, and DLQ CAS locks are contended', async () => {
    // Seed a message for ack contention and a DLQ entry for clear contention
    const seeded = await writeMessage('locked-worker', {
      sender: 'coordinator',
      type: 'task_dispatch',
      payload: { message: 'Needs ACK while locked' }
    });
    enqueueDlq({ id: 'dlq-lock-test-1', to: 'locked-worker', message: 'dlq item' }, 'EBUSY');

    // Connect SSE listener for an independent unlocked agent
    const sse = await connectSseAndWaitForMessage(daemon.port, 'sse-fast-agent', daemon.authToken);

    // Warm up HTTP/event-loop path before measuring
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    // Acquire CAS locks on mailbox, channel, and DLQ storage
    const mailboxLock = await acquireLock('locked-worker', 5000);
    const channelLock = await acquireLock('channel_contended', 5000);
    const dlqLock = await acquireLock('dlq_storage', 5000);

    let contendedAck = null;
    let contendedChannel = null;
    let contendedDlqClear = null;

    try {
      // Fire concurrent HTTP requests that will contend on all 3 held CAS locks
      contendedAck = httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'locked-worker',
        messageId: seeded.messageId,
        status: 'COMPLETED',
        result: { ok: true }
      }, daemon.authToken);
      contendedChannel = httpRequest(daemon.port, 'POST', '/api/intercom/channels/send', {
        channel: '#contended',
        from: 'tester',
        message: 'Channel write under lock contention'
      }, daemon.authToken);
      contendedDlqClear = httpRequest(daemon.port, 'POST', '/api/intercom/dlq/clear', null, daemon.authToken);

      // Give contended requests a moment to enter their async lock retry loops
      await new Promise((r) => setTimeout(r, 30));

      // While locks are STILL held, measure /health latency and SSE fanout latency
      const healthProbes = [];
      for (let i = 0; i < 3; i++) {
        const res = await httpRequest(daemon.port, 'GET', '/health');
        assert.equal(res.statusCode, 200);
        healthProbes.push(res.durationMs);
      }

      lastWriteCompletedAt = null;
      const sendRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'coordinator',
        to: 'sse-fast-agent',
        message: 'Real-time SSE fanout during lock contention'
      }, daemon.authToken);
      const sseDeliveredAt = await sse.messagePromise;
      assert.ok(lastWriteCompletedAt !== null, 'Expected writeMessage to complete before SSE fanout');
      assert.ok(sseDeliveredAt >= lastWriteCompletedAt, 'Expected SSE delivery after durable persistence');
      const sseFanoutMs = sseDeliveredAt - lastWriteCompletedAt;

      assert.equal(sendRes.statusCode, 200);
      assert.equal(JSON.parse(sendRes.body).status, 'DELIVERED_FAST_PATH');

      const nonBlockingLimitMs = (process.env.CI || process.env.NODE_V8_COVERAGE) ? 100 : 25;
      for (const ms of healthProbes) {
        assert.ok(ms < nonBlockingLimitMs, `Expected /health to complete in <${nonBlockingLimitMs}ms under lock contention, took ${ms.toFixed(2)}ms`);
      }
      assert.ok(sseFanoutMs < nonBlockingLimitMs, `Expected SSE fanout to complete in <${nonBlockingLimitMs}ms under lock contention, took ${sseFanoutMs.toFixed(2)}ms`);

      // Release all locks and verify contended requests complete cleanly
      await releaseLock(mailboxLock);
      await releaseLock(channelLock);
      await releaseLock(dlqLock);

      const [ackRes, chanRes, dlqRes] = await Promise.all([
        contendedAck,
        contendedChannel,
        contendedDlqClear
      ]);

      assert.equal(ackRes.statusCode, 200);
      assert.equal(JSON.parse(ackRes.body).status, 'COMPLETED');
      assert.equal(chanRes.statusCode, 200);
      assert.equal(JSON.parse(chanRes.body).channel, '#contended');
      assert.equal(dlqRes.statusCode, 200);
      assert.equal(JSON.parse(dlqRes.body).status, 'cleared');

      // Verify async status & channel read endpoints reflect the completed writes
      const statusRes = await httpRequest(daemon.port, 'GET', `/api/intercom/status/locked-worker/${seeded.messageId}`, null, daemon.authToken);
      assert.equal(statusRes.statusCode, 200);
      assert.equal(JSON.parse(statusRes.body).status, 'COMPLETED');

      const readChanRes = await httpRequest(daemon.port, 'GET', '/api/intercom/channels/contended', null, daemon.authToken);
      assert.equal(readChanRes.statusCode, 200);
      assert.equal(JSON.parse(readChanRes.body).length, 1);

      const listChanRes = await httpRequest(daemon.port, 'GET', '/api/intercom/channels', null, daemon.authToken);
      assert.equal(listChanRes.statusCode, 200);
      assert.ok(JSON.parse(listChanRes.body).some((c) => c.name === '#contended'));
    } finally {
      sse.close();
      await releaseLock(mailboxLock);
      await releaseLock(channelLock);
      await releaseLock(dlqLock);
      const pendingContended = [contendedAck, contendedChannel, contendedDlqClear].filter(Boolean);
      if (pendingContended.length > 0) {
        await Promise.allSettled(pendingContended);
      }
    }
  });

  test('/health and SSE fanout complete in <25ms while a2a_task_<id> lock is contended with 500 seeded A2A task files', async () => {
    clearA2ATaskCache();

    // Seed 500 A2A task files + reverse index entries on disk
    const tasksDir = getA2ATasksDir();
    const indexDir = path.join(tasksDir, 'by-mesh');
    fs.mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 500; i++) {
      const taskId = `task-seed-${i}`;
      const meshId = `mesh-seed-${i}`;
      const record = {
        taskId,
        status: 'SUBMITTED',
        createdTime: nowIso,
        updatedTime: nowIso,
        recipient: 'seed-worker',
        sender: 'a2a-client',
        message: { role: 'agent', content: { text: `Seed task ${i}` } },
        metadata: { meshId, timestamp: nowIso }
      };
      fs.writeFileSync(path.join(tasksDir, `${taskId}.json`), JSON.stringify(record), { mode: 0o600 });
      fs.writeFileSync(
        path.join(indexDir, `${meshId}.json`),
        JSON.stringify({ taskId, meshId, recipient: 'seed-worker', updatedTime: nowIso }),
        { mode: 0o600 }
      );
    }
    fs.writeFileSync(
      path.join(indexDir, '.legacy-index-complete'),
      JSON.stringify({ completedAt: nowIso }),
      { mode: 0o600 }
    );

    // Create a live A2A task via HTTP so we can contend on its a2a_task_<id> lock
    const sendA2ARes = await httpRequest(daemon.port, 'POST', '/a2a/sendMessage', {
      sender: 'a2a-tester',
      recipient: 'a2a-worker',
      text: 'Task for contended A2A lock'
    }, daemon.authToken);
    assert.equal(sendA2ARes.statusCode, 200);
    const createdTask = JSON.parse(sendA2ARes.body);
    assert.ok(createdTask.taskId);
    assert.ok(createdTask.metadata && createdTask.metadata.meshId);

    // Seed a non-A2A message to verify non-A2A ACK performs zero directory scans on a2a-tasks/
    const nonA2AMsg = await writeMessage('regular-worker', {
      sender: 'coordinator',
      type: 'task_dispatch',
      payload: { message: 'Ordinary non-A2A mesh message' }
    });

    // Clear A2A in-memory cache to exercise disk reverse-index path
    clearA2ATaskCache();

    // Verify non-A2A POST /api/intercom/ack performs zero readdir calls on a2a-tasks/
    let a2aTasksDirScans = 0;
    const origReaddirSync = fs.readdirSync;
    const origReaddirAsync = fs.promises.readdir;
    fs.readdirSync = function patchedReaddirSync(targetPath, ...args) {
      if (path.resolve(String(targetPath)) === path.resolve(tasksDir)) {
        a2aTasksDirScans++;
      }
      return origReaddirSync.call(this, targetPath, ...args);
    };
    fs.promises.readdir = function patchedReaddirAsync(targetPath, ...args) {
      if (path.resolve(String(targetPath)) === path.resolve(tasksDir)) {
        a2aTasksDirScans++;
      }
      return origReaddirAsync.call(this, targetPath, ...args);
    };

    try {
      const nonA2AAckRes = await httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'regular-worker',
        messageId: nonA2AMsg.messageId,
        status: 'COMPLETED',
        result: { regular: true }
      }, daemon.authToken);
      assert.equal(nonA2AAckRes.statusCode, 200);
      assert.equal(a2aTasksDirScans, 0, 'Non-A2A POST /api/intercom/ack must perform zero scans on a2a-tasks/');
    } finally {
      fs.readdirSync = origReaddirSync;
      fs.promises.readdir = origReaddirAsync;
    }

    // Connect SSE listener for an independent unlocked agent
    const sse = await connectSseAndWaitForMessage(daemon.port, 'sse-a2a-fast', daemon.authToken);

    // Warm up /health
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    // Hold the A2A task CAS lock to simulate contention
    const a2aLock = await acquireLock(`a2a_task_${createdTask.taskId}`, 5000);
    let contendedA2AAck = null;

    try {
      // Issue POST /api/intercom/ack for the A2A task while its a2a_task_<id> lock is held
      contendedA2AAck = httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'a2a-worker',
        messageId: createdTask.metadata.meshId,
        status: 'COMPLETED',
        result: { fromContendedAck: true }
      }, daemon.authToken);

      // Allow contended request to reach the async lock wait loop
      await new Promise((r) => setTimeout(r, 30));

      // While a2a_task_<id> lock is STILL held, verify /health and SSE fanout stay <25ms
      const healthProbes = [];
      for (let i = 0; i < 3; i++) {
        const res = await httpRequest(daemon.port, 'GET', '/health');
        assert.equal(res.statusCode, 200);
        healthProbes.push(res.durationMs);
      }

      lastWriteCompletedAt = null;
      const sendRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'coordinator',
        to: 'sse-a2a-fast',
        message: 'SSE fanout during A2A task lock contention'
      }, daemon.authToken);
      const sseDeliveredAt = await sse.messagePromise;
      assert.ok(lastWriteCompletedAt !== null, 'Expected writeMessage to complete before SSE fanout');
      assert.ok(sseDeliveredAt >= lastWriteCompletedAt, 'Expected SSE delivery after durable persistence');
      const sseFanoutMs = sseDeliveredAt - lastWriteCompletedAt;

      assert.equal(sendRes.statusCode, 200);
      assert.equal(JSON.parse(sendRes.body).status, 'DELIVERED_FAST_PATH');

      const a2aNonBlockingLimitMs = (process.env.CI || process.env.NODE_V8_COVERAGE) ? 100 : 25;
      for (const ms of healthProbes) {
        assert.ok(ms < a2aNonBlockingLimitMs, `Expected /health to complete in <${a2aNonBlockingLimitMs}ms under a2a_task lock contention, took ${ms.toFixed(2)}ms`);
      }
      assert.ok(sseFanoutMs < a2aNonBlockingLimitMs, `Expected SSE fanout to complete in <${a2aNonBlockingLimitMs}ms under a2a_task lock contention, took ${sseFanoutMs.toFixed(2)}ms`);

      // Release A2A task lock and confirm contended ACK completes and updates task on disk
      await releaseLock(a2aLock);
      const ackRes = await contendedA2AAck;
      assert.equal(ackRes.statusCode, 200);

      clearA2ATaskCache();
      const getTaskRes = await httpRequest(daemon.port, 'GET', `/a2a/tasks/${encodeURIComponent(createdTask.taskId)}`, null, daemon.authToken);
      assert.equal(getTaskRes.statusCode, 200);
      const updatedTask = JSON.parse(getTaskRes.body);
      assert.equal(updatedTask.status, 'COMPLETED');
      assert.deepEqual(updatedTask.result, { fromContendedAck: true });
    } finally {
      sse.close();
      await releaseLock(a2aLock);
      if (contendedA2AAck) {
        await Promise.allSettled([contendedA2AAck]);
      }
    }
  });

  test('/health stays <25ms while DELETE /api/intercom/inbox clears 2,000 messages asynchronously', async () => {
    const bulkAgent = 'bulk-clear-agent';
    const inboxDir = getInboxDir(bulkAgent);
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });

    const now = Date.now();
    const total = 2000;
    for (let i = 0; i < total; i++) {
      const fileName = `${now + i}_msg-${i}.json`;
      fs.writeFileSync(
        path.join(inboxDir, fileName),
        JSON.stringify({ id: `msg-${i}`, sender: 'bench', recipient: bulkAgent, payload: { i } }),
        'utf8'
      );
    }

    // Warm up /health
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    // Trigger DELETE /api/intercom/inbox and concurrently probe /health
    const clearPromise = httpRequest(
      daemon.port,
      'DELETE',
      `/api/intercom/inbox?agent=${encodeURIComponent(bulkAgent)}`,
      null,
      daemon.authToken
    );

    const healthProbes = [];
    for (let i = 0; i < 6; i++) {
      const res = await httpRequest(daemon.port, 'GET', '/health');
      assert.equal(res.statusCode, 200);
      healthProbes.push(res.durationMs);
      await new Promise((r) => setTimeout(r, 2));
    }

    const clearRes = await clearPromise;
    assert.equal(clearRes.statusCode, 200);
    const parsedClear = JSON.parse(clearRes.body);
    assert.equal(parsedClear.status, 'cleared');
    assert.equal(parsedClear.cleared, total);
    assert.equal(fs.readdirSync(inboxDir).length, 0);

    const clearHealthLimitMs = (process.env.CI || process.env.NODE_V8_COVERAGE) ? 100 : 25;
    for (const ms of healthProbes) {
      assert.ok(ms < clearHealthLimitMs, `Expected /health to complete in <${clearHealthLimitMs}ms during 2,000-file clearInbox, took ${ms.toFixed(2)}ms`);
    }
  });

  test('clearInbox preserves active .tmp files in activeTempFiles and live-PID safe-fs temps while removing stale .json and .tmp files', async () => {
    const agent = 'active-tmp-guard-agent';
    const inboxDir = getInboxDir(agent);
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });

    const msgFile = path.join(inboxDir, `${Date.now()}_normal-msg.json`);
    const staleTmpFile = path.join(inboxDir, 'stale-orphan.tmp');
    const activeTmpFile = path.join(inboxDir, '.inflight.active.tmp');
    const livePidSafeFsTmp = path.join(inboxDir, `.msg.${process.pid}.a1b2c3d4.tmp`);

    fs.writeFileSync(msgFile, JSON.stringify({ id: 'normal-msg', payload: { ok: true } }), 'utf8');
    fs.writeFileSync(staleTmpFile, 'stale', 'utf8');
    fs.writeFileSync(activeTmpFile, 'active', 'utf8');
    fs.writeFileSync(livePidSafeFsTmp, 'live-pid', 'utf8');

    const resolvedActiveTmp = path.resolve(activeTmpFile);
    activeTempFiles.add(resolvedActiveTmp);
    try {
      const cleared = await clearInbox(agent);
      assert.equal(cleared, 2, 'Should remove only the normal .json and stale .tmp file');
      assert.equal(fs.existsSync(msgFile), false, 'Normal message should be removed');
      assert.equal(fs.existsSync(staleTmpFile), false, 'Stale .tmp file should be removed');
      assert.equal(fs.existsSync(activeTmpFile), true, 'Active .tmp file in activeTempFiles must be preserved');
      assert.equal(fs.existsSync(livePidSafeFsTmp), true, 'Live-PID safe-fs .tmp file must be preserved');
    } finally {
      activeTempFiles.delete(resolvedActiveTmp);
    }
  });
});
