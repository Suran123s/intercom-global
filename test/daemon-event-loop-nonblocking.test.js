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

const { IntercomDaemon } = require('../src/core/daemon');
const { acquireLock, releaseLock, writeMessage } = require('../src/core/mesh');
const { enqueueDlq } = require('../src/core/dlq');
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

      for (const ms of healthProbes) {
        assert.ok(ms < 25, `Expected /health to complete in <25ms under lock contention, took ${ms.toFixed(2)}ms`);
      }
      assert.ok(sseFanoutMs < 25, `Expected SSE fanout to complete in <25ms under lock contention, took ${sseFanoutMs.toFixed(2)}ms`);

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
});
