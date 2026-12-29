/**
 * test/perf/latency-regressions.test.js
 *
 * Isolated serial wall-clock performance regression suite.
 * Executed via `npm run test:perf` (`node --test --test-concurrency=1`) without
 * V8 coverage instrumentation or competing parallel test workers.
 *
 * Covers the five performance-sensitive code paths:
 * 1. Async inbox reads (readInboxAsync / waitForUnread cold 300-message latency & event-loop lag)
 * 2. Daemon SSE delivery latency after durable persistence (calibrated against benchmark/sse_fanout.js)
 * 3. Channel listing (40x1000 cold & warm /health responsiveness)
 * 4. Daemon event-loop responsiveness under CAS lock contention & 2,000-file clearInbox
 * 5. FastQueue in-memory dispatch & cold-start first dispatch latency
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { IntercomDaemon } = require('../../src/core/daemon');
const {
  readInboxAsync,
  waitForUnread,
  clearMeshCache,
  writeMessage,
  clearInbox,
  getInboxDir,
  acquireLock,
  releaseLock
} = require('../../src/core/mesh');
const { enqueueDlq, getDlqAsync, clearDlqAsync, getDlqDir } = require('../../src/core/dlq');
const { getA2ATasksDir, clearA2ATaskCache } = require('../../src/bridges/a2a');
const { FastQueue } = require('../../src/core/fast-queue');
const { createIsolatedMeshEnv, withIsolatedMeshEnv } = require('../helpers/isolated-env');

// Calibrated against benchmark/sse_fanout.js idle baseline (direct send p95: 7.189ms,
// overall fanout p95: 16.789ms) to avoid failing on normal host scheduling variance
// while still catching synchronous blocking or fsync regressions.
const SSE_P95_TARGET_MS = 25;

function seedDiscreteInbox(meshDir, agentName, count, baseTs = 1700000000000) {
  const inboxDir = path.join(meshDir, 'inbox', agentName);
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  const expectedIds = [];
  for (let i = 0; i < count; i++) {
    const ts = baseTs + i * 10;
    const id = `msg-${String(i).padStart(4, '0')}`;
    expectedIds.push(id);
    const filePath = path.join(inboxDir, `${ts}_${id}.json`);
    const envelope = {
      id,
      sender: 'coordinator',
      recipient: agentName,
      type: 'task_dispatch',
      priority: 'NORMAL',
      timestamp: new Date(ts).toISOString(),
      payload: { message: `Payload #${i}`, seq: i }
    };
    fs.writeFileSync(filePath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
  }
  return { inboxDir, expectedIds };
}

async function measureEventLoopLag(fn) {
  let lastTick = performance.now();
  let maxGapMs = 0;
  let ticks = 0;
  const interval = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxGapMs) maxGapMs = gap;
    lastTick = now;
    ticks++;
  }, 1);

  const start = performance.now();
  try {
    const result = await fn();
    const durationMs = performance.now() - start;
    return { result, durationMs, maxGapMs, ticks };
  } finally {
    clearInterval(interval);
  }
}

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

function connectAgentSse({ port, agent, token, onMessage }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/intercom/events?agent=${encodeURIComponent(agent)}`,
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Expected 200 from SSE, got ${res.statusCode}`));
        return;
      }
      let resolved = false;
      res.on('data', (chunk) => {
        buffer += chunk.toString();
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          if (!resolved && frame.startsWith(': connected')) {
            resolved = true;
            resolve({
              close: () => {
                try { req.destroy(); } catch {}
                try { res.destroy(); } catch {}
              }
            });
            continue;
          }
          const lines = frame.split('\n');
          let eventType = 'message';
          let dataLine = null;
          for (const line of lines) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine = line.slice(5).trim();
          }
          if (eventType === 'message' && dataLine && typeof onMessage === 'function') {
            try {
              onMessage(JSON.parse(dataLine));
            } catch {}
          }
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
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

describe('Isolated Performance Regression Suite', () => {
  test('1. Async inbox reads: 300-message cold readInboxAsync stays <300ms with <30ms event-loop lag', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-async-cold-');
    t.after(() => iso.cleanup());

    const agent = 'perf_cold_async_worker';
    seedDiscreteInbox(iso.meshDir, agent, 300);

    // Warm up JIT/libuv on a 1-message read, then clear caches for a true cold 300-message read
    await readInboxAsync(agent, { meshDir: iso.meshDir, limit: 1 });
    clearMeshCache();
    await new Promise((r) => setTimeout(r, 5));

    const { result, durationMs, maxGapMs, ticks } = await measureEventLoopLag(() =>
      readInboxAsync(agent, { meshDir: iso.meshDir })
    );

    assert.equal(result.length, 300);
    assert.ok(ticks >= 5, `Expected event loop to yield repeatedly, got ${ticks} ticks`);
    assert.ok(
      maxGapMs < 30,
      `Expected event-loop max timer gap < 30ms during 300-message cold readInboxAsync, got ${maxGapMs.toFixed(2)}ms`
    );
    assert.ok(
      durationMs < 300,
      `Expected 300-message cold readInboxAsync latency < 300ms, got ${durationMs.toFixed(2)}ms`
    );
  });

  test('1b. Async inbox reads: 300-message cold waitForUnread stays <30ms event-loop lag', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-wait-cold-');
    t.after(() => iso.cleanup());

    const agent = 'perf_cold_wait_worker';
    seedDiscreteInbox(iso.meshDir, agent, 300);
    clearMeshCache();
    await new Promise((r) => setTimeout(r, 5));

    const { result, maxGapMs, ticks } = await measureEventLoopLag(() => waitForUnread(agent, 2000));

    assert.equal(result.length, 300);
    assert.ok(ticks >= 5, `Expected event loop to yield repeatedly, got ${ticks} ticks`);
    assert.ok(
      maxGapMs < 30,
      `Expected event-loop max timer gap < 30ms during 300-message cold waitForUnread, got ${maxGapMs.toFixed(2)}ms`
    );
  });

  test(`2. Daemon SSE ordering: p95 delivery latency after durable persistence stays < ${SSE_P95_TARGET_MS}ms`, async (t) => {
    withIsolatedMeshEnv(t, 'intercom-perf-sse-latency-');
    const persistCompletedAt = new Map();
    const daemon = new IntercomDaemon({
      port: 0,
      writeMessage: async (recipient, envelope, opts) => {
        const result = await writeMessage(recipient, envelope, opts);
        const tag = envelope && envelope.payload && envelope.payload.message;
        if (tag) {
          persistCompletedAt.set(tag, performance.now());
        }
        return result;
      }
    });
    await daemon.start();
    t.after(() => daemon.stop());

    const agent = 'perf_latency_peer';
    const pendingResolvers = new Map();
    const latenciesMs = [];

    const sse = await connectAgentSse({
      port: daemon.port,
      agent,
      token: daemon.authToken,
      onMessage: (env) => {
        const resolver = pendingResolvers.get(env.payload?.message);
        if (resolver) {
          pendingResolvers.delete(env.payload.message);
          resolver(performance.now());
        }
      }
    });
    t.after(() => sse.close());

    const samples = 25;
    for (let i = 0; i < samples; i++) {
      const tag = `perf-lat-${i}`;
      const arrivalPromise = new Promise((resolve) => pendingResolvers.set(tag, resolve));
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.authToken}`
        },
        body: JSON.stringify({ sender: 'bench', recipient: agent, message: tag })
      });
      assert.equal(res.status, 200);
      const t1 = await arrivalPromise;
      const tPersist = persistCompletedAt.get(tag);
      assert.ok(typeof tPersist === 'number');
      assert.ok(t1 >= tPersist);
      latenciesMs.push(t1 - tPersist);
    }

    latenciesMs.sort((a, b) => a - b);
    const p95 = latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))];
    assert.ok(
      p95 < SSE_P95_TARGET_MS,
      `Expected SSE p95 delivery latency < ${SSE_P95_TARGET_MS}ms, measured ${p95.toFixed(2)}ms`
    );

    await clearInbox(agent);
  });

  test('3. Channel listing: concurrent GET /health stays <25ms during cold and warm 40x1000 channel listing', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-chan-');
    clearMeshCache();
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
      iso.cleanup();
    });

    const channelsDir = path.join(iso.meshDir, 'channels');
    fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });

    const NUM_CHANNELS = 40;
    const MSGS_PER_CHANNEL = 1000;
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

    for (let c = 0; c < NUM_CHANNELS; c++) {
      const lines = new Array(MSGS_PER_CHANNEL);
      for (let m = 0; m < MSGS_PER_CHANNEL; m++) {
        lines[m] = JSON.stringify({
          id: `${c}_${m}`,
          from: `agent-${m % 5}`,
          channel: `#load-chan-${c}`,
          message: `Channel ${c} message ${m} with representative payload content for realistic sizing`,
          timestamp: new Date(baseMs + c * 1000 + m).toISOString()
        });
      }
      fs.writeFileSync(
        path.join(channelsDir, `load-chan-${c}.jsonl`),
        lines.join('\n') + '\n',
        { encoding: 'utf8', mode: 0o600 }
      );
    }

    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    // Cold scan
    clearMeshCache();
    const coldListPromise = httpRequest(daemon.port, 'GET', '/api/intercom/channels', null, daemon.authToken);
    const coldHealthProbes = [];
    for (let i = 0; i < 8; i++) {
      const res = await httpRequest(daemon.port, 'GET', '/health');
      assert.equal(res.statusCode, 200);
      coldHealthProbes.push(res.durationMs);
      await new Promise((r) => setTimeout(r, 2));
    }
    const coldListRes = await coldListPromise;
    assert.equal(coldListRes.statusCode, 200);
    assert.equal(JSON.parse(coldListRes.body).length, NUM_CHANNELS);

    for (const ms of coldHealthProbes) {
      assert.ok(ms < 25, `Expected cold-scan /health < 25ms during 40x1000 channel listing, took ${ms.toFixed(2)}ms`);
    }

    // Warm scan
    const warmListPromise = httpRequest(daemon.port, 'GET', '/api/intercom/channels', null, daemon.authToken);
    const warmHealthProbes = [];
    for (let i = 0; i < 5; i++) {
      const res = await httpRequest(daemon.port, 'GET', '/health');
      assert.equal(res.statusCode, 200);
      warmHealthProbes.push(res.durationMs);
    }
    const warmListRes = await warmListPromise;
    assert.equal(warmListRes.statusCode, 200);
    assert.equal(JSON.parse(warmListRes.body).length, NUM_CHANNELS);

    for (const ms of warmHealthProbes) {
      assert.ok(ms < 25, `Expected warm-scan /health < 25ms during 40x1000 channel listing, took ${ms.toFixed(2)}ms`);
    }
  });

  test('4a. Daemon event-loop: /health and SSE fanout stay <25ms under mailbox, channel, and DLQ CAS lock contention', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-locks-');
    let lastWriteCompletedAt = null;
    const daemon = new IntercomDaemon({
      port: 0,
      writeMessage: async (...args) => {
        const result = await writeMessage(...args);
        lastWriteCompletedAt = performance.now();
        return result;
      }
    });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
      iso.cleanup();
    });

    const seeded = await writeMessage('perf-locked-worker', {
      sender: 'coordinator',
      type: 'task_dispatch',
      payload: { message: 'Needs ACK while locked' }
    });
    enqueueDlq({ id: 'perf-dlq-1', to: 'perf-locked-worker', message: 'dlq item' }, 'EBUSY');

    const sse = await connectSseAndWaitForMessage(daemon.port, 'perf-sse-fast', daemon.authToken);
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    const mailboxLock = await acquireLock('perf-locked-worker', 5000);
    const channelLock = await acquireLock('channel_perf_contended', 5000);
    const dlqLock = await acquireLock('dlq_storage', 5000);

    let contendedAck = null;
    let contendedChannel = null;
    let contendedDlqClear = null;

    try {
      contendedAck = httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'perf-locked-worker',
        messageId: seeded.messageId,
        status: 'COMPLETED',
        result: { ok: true }
      }, daemon.authToken);
      contendedChannel = httpRequest(daemon.port, 'POST', '/api/intercom/channels/send', {
        channel: '#perf_contended',
        from: 'tester',
        message: 'Channel write under lock contention'
      }, daemon.authToken);
      contendedDlqClear = httpRequest(daemon.port, 'POST', '/api/intercom/dlq/clear', null, daemon.authToken);

      await new Promise((r) => setTimeout(r, 30));

      const healthProbes = [];
      for (let i = 0; i < 3; i++) {
        const res = await httpRequest(daemon.port, 'GET', '/health');
        assert.equal(res.statusCode, 200);
        healthProbes.push(res.durationMs);
      }

      lastWriteCompletedAt = null;
      const sendRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'coordinator',
        to: 'perf-sse-fast',
        message: 'Real-time SSE fanout during lock contention'
      }, daemon.authToken);
      const sseDeliveredAt = await sse.messagePromise;
      const sseFanoutMs = sseDeliveredAt - lastWriteCompletedAt;

      assert.equal(sendRes.statusCode, 200);
      for (const ms of healthProbes) {
        assert.ok(ms < 25, `Expected /health < 25ms under lock contention, took ${ms.toFixed(2)}ms`);
      }
      assert.ok(sseFanoutMs < 25, `Expected SSE fanout < 25ms under lock contention, took ${sseFanoutMs.toFixed(2)}ms`);

      await releaseLock(mailboxLock);
      await releaseLock(channelLock);
      await releaseLock(dlqLock);

      const [ackRes, chanRes, dlqRes] = await Promise.all([contendedAck, contendedChannel, contendedDlqClear]);
      assert.equal(ackRes.statusCode, 200);
      assert.equal(chanRes.statusCode, 200);
      assert.equal(dlqRes.statusCode, 200);
    } finally {
      sse.close();
      await releaseLock(mailboxLock);
      await releaseLock(channelLock);
      await releaseLock(dlqLock);
      const pending = [contendedAck, contendedChannel, contendedDlqClear].filter(Boolean);
      if (pending.length > 0) await Promise.allSettled(pending);
    }
  });

  test('4b. Daemon event-loop: /health and SSE fanout stay <25ms under a2a_task lock contention with 500 seeded A2A tasks', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-a2a-');
    clearA2ATaskCache();
    let lastWriteCompletedAt = null;
    const daemon = new IntercomDaemon({
      port: 0,
      writeMessage: async (...args) => {
        const result = await writeMessage(...args);
        lastWriteCompletedAt = performance.now();
        return result;
      }
    });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
      iso.cleanup();
    });

    const tasksDir = getA2ATasksDir();
    const indexDir = path.join(tasksDir, 'by-mesh');
    fs.mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 500; i++) {
      const taskId = `perf-task-seed-${i}`;
      const meshId = `perf-mesh-seed-${i}`;
      fs.writeFileSync(path.join(tasksDir, `${taskId}.json`), JSON.stringify({
        taskId,
        status: 'SUBMITTED',
        createdTime: nowIso,
        updatedTime: nowIso,
        recipient: 'seed-worker',
        sender: 'a2a-client',
        message: { role: 'agent', content: { text: `Seed task ${i}` } },
        metadata: { meshId, timestamp: nowIso }
      }), { mode: 0o600 });
      fs.writeFileSync(
        path.join(indexDir, `${meshId}.json`),
        JSON.stringify({ taskId, meshId, recipient: 'seed-worker', updatedTime: nowIso }),
        { mode: 0o600 }
      );
    }
    fs.writeFileSync(path.join(indexDir, '.legacy-index-complete'), JSON.stringify({ completedAt: nowIso }), { mode: 0o600 });

    const sendA2ARes = await httpRequest(daemon.port, 'POST', '/a2a/sendMessage', {
      sender: 'a2a-tester',
      recipient: 'a2a-worker',
      text: 'Task for contended A2A lock'
    }, daemon.authToken);
    assert.equal(sendA2ARes.statusCode, 200);
    const createdTask = JSON.parse(sendA2ARes.body);

    const sse = await connectSseAndWaitForMessage(daemon.port, 'perf-sse-a2a', daemon.authToken);
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    const a2aLock = await acquireLock(`a2a_task_${createdTask.taskId}`, 5000);
    let contendedA2AAck = null;

    try {
      contendedA2AAck = httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'a2a-worker',
        messageId: createdTask.metadata.meshId,
        status: 'COMPLETED',
        result: { fromContendedAck: true }
      }, daemon.authToken);

      await new Promise((r) => setTimeout(r, 30));

      const healthProbes = [];
      for (let i = 0; i < 3; i++) {
        const res = await httpRequest(daemon.port, 'GET', '/health');
        assert.equal(res.statusCode, 200);
        healthProbes.push(res.durationMs);
      }

      lastWriteCompletedAt = null;
      const sendRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'coordinator',
        to: 'perf-sse-a2a',
        message: 'SSE fanout during A2A task lock contention'
      }, daemon.authToken);
      const sseDeliveredAt = await sse.messagePromise;
      const sseFanoutMs = sseDeliveredAt - lastWriteCompletedAt;

      assert.equal(sendRes.statusCode, 200);
      for (const ms of healthProbes) {
        assert.ok(ms < 25, `Expected /health < 25ms under a2a_task lock contention, took ${ms.toFixed(2)}ms`);
      }
      assert.ok(sseFanoutMs < 25, `Expected SSE fanout < 25ms under a2a_task lock contention, took ${sseFanoutMs.toFixed(2)}ms`);

      await releaseLock(a2aLock);
      const ackRes = await contendedA2AAck;
      assert.equal(ackRes.statusCode, 200);
    } finally {
      sse.close();
      await releaseLock(a2aLock);
      if (contendedA2AAck) await Promise.allSettled([contendedA2AAck]);
    }
  });

  test('4c. Daemon event-loop: /health stays <25ms during 2,000-file DELETE /api/intercom/inbox', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-perf-clear-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
      iso.cleanup();
    });

    const bulkAgent = 'perf-bulk-clear-agent';
    const inboxDir = getInboxDir(bulkAgent);
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });

    const now = Date.now();
    const total = 2000;
    for (let i = 0; i < total; i++) {
      fs.writeFileSync(
        path.join(inboxDir, `${now + i}_msg-${i}.json`),
        JSON.stringify({ id: `msg-${i}`, sender: 'bench', recipient: bulkAgent, payload: { i } }),
        'utf8'
      );
    }

    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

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
    assert.equal(JSON.parse(clearRes.body).cleared, total);

    for (const ms of healthProbes) {
      assert.ok(ms < 25, `Expected /health < 25ms during 2,000-file clearInbox, took ${ms.toFixed(2)}ms`);
    }
  });

  test('5a. FastQueue: warm in-memory dispatch completes in <5.0ms', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-queue-perf-warm-'));
    const prevMeshDir = process.env.INTERCOM_MESH_DIR;
    process.env.INTERCOM_MESH_DIR = tempDir;
    t.after(() => {
      if (prevMeshDir === undefined) delete process.env.INTERCOM_MESH_DIR;
      else process.env.INTERCOM_MESH_DIR = prevMeshDir;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    });

    const fastQueue = new FastQueue({ maxQueueDepth: 100 });
    const localWorker = 'perf_worker_inproc_01';
    fastQueue.registerLocalAgent(localWorker);

    let receivedMsg = null;
    fastQueue.subscribe(localWorker, null, (msg) => {
      receivedMsg = msg;
    });

    const startTime = process.hrtime.bigint();
    const result = await fastQueue.dispatch(localWorker, {
      sender: 'coordinator',
      type: 'task_dispatch',
      payload: { instruction: 'Perform fast AST transformation' }
    });
    const durationMs = Number(process.hrtime.bigint() - startTime) / 1e6;

    assert.equal(result.mode, 'fast-path-memory');
    assert.ok(receivedMsg);
    assert.ok(durationMs < 5.0, `In-memory dispatch took ${durationMs.toFixed(2)}ms, expected < 5.0ms`);
  });

  test('5b. FastQueue: fresh-process cold-start first in-memory dispatch completes in <5.0ms', (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-queue-perf-cold-'));
    t.after(() => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    });

    const fastQueuePath = path.resolve(__dirname, '../../src/core/fast-queue.js');
    const childScript = `
      const [fastQueuePath] = process.argv.slice(1);
      const { FastQueue } = require(fastQueuePath);
      (async () => {
        const fq = new FastQueue({ maxQueueDepth: 100 });
        fq.registerLocalAgent('cold_worker');
        let received = null;
        fq.subscribe('cold_worker', null, (msg) => { received = msg; });
        const start = process.hrtime.bigint();
        const result = await fq.dispatch('cold_worker', {
          sender: 'coordinator',
          type: 'task_dispatch',
          payload: { coldStart: true }
        });
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        process.stdout.write(JSON.stringify({
          mode: result.mode,
          received: Boolean(received && received.payload && received.payload.coldStart),
          durationMs
        }));
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const stdout = execFileSync(
      process.execPath,
      ['-e', childScript, fastQueuePath],
      {
        encoding: 'utf8',
        env: { ...process.env, INTERCOM_MESH_DIR: tempDir }
      }
    );

    const outcome = JSON.parse(stdout);
    assert.equal(outcome.mode, 'fast-path-memory');
    assert.equal(outcome.received, true);
    assert.ok(
      outcome.durationMs < 5.0,
      `Cold-start first in-memory dispatch took ${outcome.durationMs.toFixed(3)}ms, expected < 5.0ms`
    );
  });

  test('6. Batched DLQ scan and clear: 600-file getDlqAsync stays <200ms and clearDlqAsync stays <400ms', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-perf-dlq-600-');
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });

    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 600; i++) {
      const id = `perf_dlq_${String(i).padStart(4, '0')}`;
      fs.writeFileSync(
        path.join(dlqDir, `${id}.json`),
        JSON.stringify({
          id,
          to: `worker_${i % 4}`,
          from: 'coordinator',
          message: `DLQ payload #${i}`,
          enqueuedAt: new Date(baseMs + (599 - i) * 1000).toISOString()
        }),
        'utf8'
      );
    }

    const scanStart = performance.now();
    const scanned = await getDlqAsync();
    const scanMs = performance.now() - scanStart;

    assert.equal(scanned.length, 600);
    assert.equal(scanned[0].id, 'perf_dlq_0599');
    assert.equal(scanned[599].id, 'perf_dlq_0000');
    assert.ok(
      scanMs < 200,
      `Expected 600-file getDlqAsync < 200ms, got ${scanMs.toFixed(2)}ms`
    );

    const clearStart = performance.now();
    await clearDlqAsync();
    const clearMs = performance.now() - clearStart;

    const remaining = fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json') || f.startsWith('.tmp'));
    assert.equal(remaining.length, 0);
    assert.ok(
      clearMs < 400,
      `Expected 600-file clearDlqAsync < 400ms, got ${clearMs.toFixed(2)}ms`
    );
  });
});
