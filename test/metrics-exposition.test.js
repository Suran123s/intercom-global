/**
 * test/metrics-exposition.test.js
 *
 * End-to-end verification of live Prometheus observability:
 * - Live hooks wired across daemon.js, mesh.js, dlq.js, and dlq-retry.js
 * - Cumulative histogram _bucket{le="..."} series ([1, 5, 10, 25, 50, 100, 250, 500, 1000, +Inf])
 * - Async gatherFilesystemGauges using fs.promises with TTL caching & intercom_dlq_poison_messages
 * - Live GET /metrics scrape reflecting sent, fast-path SSE, safe-path, DLQ, poison pills, and compaction
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { FastQueue } = require('../src/core/fast-queue');
const { MetricsRegistry, metrics, DEFAULT_LATENCY_BUCKETS } = require('../src/core/metrics');
const { compactMailboxes, sendChannelMessage } = require('../src/core/mesh');
const { enqueueDlq } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const { createIsolatedMeshEnv, closeServer } = require('./helpers/isolated-env');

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
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function openSseClient(port, agentName, token = null) {
  return new Promise((resolve, reject) => {
    const events = [];
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: `/api/intercom/events?agent=${encodeURIComponent(agentName)}`,
      headers
    }, (res) => {
      assert.equal(res.statusCode, 200);
      let connected = false;
      res.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        events.push(text);
        if (!connected && text.includes(': connected')) {
          connected = true;
          resolve({
            req,
            res,
            events,
            close: () => {
              try { req.destroy(); } catch {}
              try { res.destroy(); } catch {}
            }
          });
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
}

describe('Live Prometheus Metrics Exposition & Hooks', () => {
  let iso;
  let daemon;

  beforeEach(async () => {
    iso = createIsolatedMeshEnv('intercom-metrics-live-');
    metrics.invalidateGaugeCache();
    daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    metrics.invalidateGaugeCache();
    iso.cleanup();
  });

  test('End-to-end GET /metrics emits live traffic counters, cumulative histogram buckets, compaction, and DLQ poison gauge', async () => {
    // 1. Connect an SSE client so one send uses Fast-Path SSE and another uses Safe-Path
    const sseClient = await openSseClient(daemon.port, 'metrics-sse-agent', daemon.authToken);

    try {
      // Send via Fast-Path SSE
      const fastRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'metrics-tester',
        to: 'metrics-sse-agent',
        type: 'task_dispatch',
        priority: 'HIGH',
        message: 'Fast-path SSE observability test'
      }, daemon.authToken);
      assert.equal(fastRes.statusCode, 200);
      assert.equal(JSON.parse(fastRes.body).status, 'DELIVERED_FAST_PATH');

      // Send via Safe-Path (no SSE subscriber)
      const safeRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'metrics-tester',
        to: 'metrics-safe-agent',
        type: 'task_dispatch',
        priority: 'NORMAL',
        message: 'Safe-path observability test'
      }, daemon.authToken);
      assert.equal(safeRes.statusCode, 200);
      assert.equal(JSON.parse(safeRes.body).status, 'DELIVERED_SAFE_PATH');

      // 2. Quarantine a fatal poison pill via dlq-retry.js, then enqueue an active DLQ item via dlq.js
      const retryDaemon = new DlqRetryDaemon(iso.meshDir);
      retryDaemon.enqueueDeadLetter({
        id: 'dlq-poison-1',
        recipient: 'offline-agent',
        lastError: 'INVALID_SCHEMA: malformed payload'
      });
      await retryDaemon.processDlqOnce();
      assert.equal(retryDaemon.stats.poisoned, 1);

      enqueueDlq({ id: 'dlq-metric-1', to: 'offline-agent', message: 'failed delivery' }, 'ETIMEDOUT: socket timed out');

      // 3. Create an empty ephemeral mailbox and run compaction
      const emptyDir = path.join(iso.meshDir, 'inbox', 'empty-compact-target');
      fs.mkdirSync(emptyDir, { recursive: true });
      const compactReport = await compactMailboxes({ meshDir: iso.meshDir });
      assert.ok(compactReport.prunedDirs >= 1);

      // Invalidate cache so /metrics immediately sees the newly created poison pill
      metrics.invalidateGaugeCache();

      // 4. Scrape GET /metrics
      const scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.equal(scrape.statusCode, 200);
      assert.equal(scrape.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
      const body = scrape.body;

      // Traffic counters must be non-zero (canonical sorted label keys)
      assert.match(body, /intercom_messages_total\{priority="HIGH",status="sent",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_messages_total\{recipient="metrics-sse-agent",status="delivered_fast_path",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_messages_total\{recipient="metrics-safe-agent",status="delivered_safe_path",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_fast_queue_delivered_total\{mode="fast-path-sse"\} [1-9]\d*/);
      assert.match(body, /intercom_dlq_enqueued_total\{reason="ETIMEDOUT"\} [1-9]\d*/);
      assert.match(body, /intercom_dlq_enqueued_total\{reason="INVALID_SCHEMA"\} [1-9]\d*/);
      assert.match(body, /intercom_compaction_runs_total [1-9]\d*/);

      // Poison gauge must be present and reflect the quarantined file
      assert.ok(body.includes('# HELP intercom_dlq_poison_messages'));
      assert.ok(body.includes('# TYPE intercom_dlq_poison_messages gauge'));
      assert.match(body, /intercom_dlq_poison_messages 1\b/);

      // Cumulative histogram buckets [1, 5, 10, 25, 50, 100, 250, 500, 1000, +Inf] split by transport
      const expectedLes = [...DEFAULT_LATENCY_BUCKETS.map(String), '+Inf'];
      for (const transport of ['fast_path_sse', 'safe_path_disk']) {
        let prevBucketCount = -1;
        for (const le of expectedLes) {
          const escapedLe = le.replace('+', '\\+');
          const m = body.match(new RegExp(`intercom_delivery_latency_ms_bucket\\{transport="${transport}",le="${escapedLe}"\\} (\\d+)`));
          assert.ok(m, `Missing histogram bucket for transport="${transport}", le="${le}"`);
          const val = Number(m[1]);
          assert.ok(val >= prevBucketCount, `Histogram buckets must be cumulative/non-decreasing (${transport}, le=${le}: ${val} < ${prevBucketCount})`);
          prevBucketCount = val;
        }

        const countMatch = body.match(new RegExp(`intercom_delivery_latency_ms_count\\{transport="${transport}"\\} (\\d+)`));
        const sumMatch = body.match(new RegExp(`intercom_delivery_latency_ms_sum\\{transport="${transport}"\\} ([0-9.]+)`));
        assert.ok(countMatch && Number(countMatch[1]) >= 1, `Expected at least 1 histogram observation for ${transport}`);
        assert.ok(sumMatch && Number(sumMatch[1]) > 0, `Expected positive latency sum for ${transport}`);
        assert.equal(prevBucketCount, Number(countMatch[1]), `+Inf bucket count must equal _count for ${transport}`);
      }
    } finally {
      sseClient.close();
    }
  });

  test('Async gatherFilesystemGauges uses fs.promises, counts poison pills, and caches briefly to protect against scrape storms', async () => {
    const reg = new MetricsRegistry(iso.meshDir);
    reg.gaugeCacheTtlMs = 1500;

    fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'agent-a'), { recursive: true });
    fs.mkdirSync(path.join(iso.meshDir, 'dlq', 'poison'), { recursive: true });
    fs.writeFileSync(path.join(iso.meshDir, 'dlq', 'poison', 'p1.json'), '{"id":"p1"}', 'utf8');

    const first = await reg.gatherFilesystemGauges(iso.meshDir);
    assert.equal(first.activeMailboxes, 1);
    assert.equal(first.dlqPoisonCount, 1);

    // Mutate disk immediately; within TTL cache window, cached snapshot is returned
    fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'agent-b'), { recursive: true });
    fs.writeFileSync(path.join(iso.meshDir, 'dlq', 'poison', 'p2.json'), '{"id":"p2"}', 'utf8');

    const cached = await reg.gatherFilesystemGauges(iso.meshDir);
    assert.equal(cached.activeMailboxes, 1, 'Expected cached mailbox count within TTL window');
    assert.equal(cached.dlqPoisonCount, 1, 'Expected cached poison count within TTL window');

    // forceRefresh bypasses cache and reads live disk state
    const fresh = await reg.gatherFilesystemGauges(iso.meshDir, { forceRefresh: true });
    assert.equal(fresh.activeMailboxes, 2);
    assert.equal(fresh.dlqPoisonCount, 2);

    const rendered = await reg.formatPrometheusAsync();
    assert.ok(rendered.includes('intercom_dlq_poison_messages 2'));
    assert.ok(rendered.includes('intercom_delivery_latency_ms_bucket{le="+Inf"} 0'));
  });

  test('Compaction reclaimed bytes metric is emitted with # HELP and # TYPE when compactionRuns > 0', async () => {
    const reg = new MetricsRegistry(iso.meshDir);
    reg.recordCompactionRun(2, 4096);

    const rendered = await reg.formatPrometheusAsync();
    assert.ok(rendered.includes('# HELP intercom_compaction_reclaimed_bytes_total'));
    assert.ok(rendered.includes('# TYPE intercom_compaction_reclaimed_bytes_total counter'));
    assert.ok(rendered.includes('intercom_compaction_reclaimed_bytes_total 4096'));
  });

  test('Legacy HTTP server POST /api/intercom/send emits delivered counter and latency histogram on /metrics', async () => {
    const legacyServer = createServer({ maxSseClients: 1 });
    await new Promise((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
    const port = legacyServer.address().port;

    try {
      const sendRes = await httpRequest(port, 'POST', '/api/intercom/send', {
        from: 'legacy-sender',
        to: 'legacy-metric-peer',
        message: 'Legacy HTTP server metric probe'
      }, legacyServer.authToken);
      assert.equal(sendRes.statusCode, 200);

      const scrape = await httpRequest(port, 'GET', '/metrics', null, legacyServer.authToken);
      assert.equal(scrape.statusCode, 200);
      assert.match(
        scrape.body,
        /intercom_messages_total\{recipient="legacy-metric-peer",status="delivered",type="task_dispatch"\} [1-9]\d*/
      );
      const countMatch = scrape.body.match(/intercom_delivery_latency_ms_count\{transport="atomic_discrete"\} (\d+)/);
      assert.ok(countMatch && Number(countMatch[1]) >= 1, 'Expected legacy send to record latency observation');
    } finally {
      await closeServer(legacyServer);
    }
  });

  test('FastQueue.dispatch emits intercom_fast_queue_delivered_total for local deliveries and delivered_safe_path on fallback', async () => {
    const fq = new FastQueue();
    let receivedByWorker = 0;
    let receivedBySub = 0;

    fq.registerWorker('fq-worker-metrics', async () => {
      receivedByWorker++;
    });
    fq.registerLocalAgent('fq-sub-metrics');
    fq.subscribe('fq-sub-metrics', {}, () => {
      receivedBySub++;
    });
    fq.registerLocalAgent('fq-buf-metrics');

    const r1 = await fq.dispatch('fq-worker-metrics', { type: 'task_dispatch', payload: { message: 'w1' } });
    const r2 = await fq.dispatch('fq-sub-metrics', { type: 'task_dispatch', payload: { message: 's1' } });
    const r3 = await fq.dispatch('fq-buf-metrics', { type: 'task_dispatch', payload: { message: 'b1' } });
    const r4 = await fq.dispatch('fq-disk-fallback-agent', { type: 'task_dispatch', payload: { message: 'd1' } });

    assert.equal(r1.mode, 'fast-path-memory');
    assert.equal(r2.mode, 'fast-path-memory');
    assert.equal(r3.mode, 'fast-path-memory');
    assert.equal(r4.mode, 'safe-path-file-mesh');
    assert.equal(receivedByWorker, 1);
    assert.equal(receivedBySub, 1);

    const scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
    assert.equal(scrape.statusCode, 200);
    assert.match(scrape.body, /intercom_fast_queue_delivered_total\{mode="fast-path-memory"\} [3-9]\d*/);
    assert.match(
      scrape.body,
      /intercom_messages_total\{recipient="fq-disk-fallback-agent",status="delivered_safe_path",type="task_dispatch"\} [1-9]\d*/
    );
  });

  test('SSE active gauge, HTTP 429 rejections (global and per-agent), and 1 MB backpressure evictions are exposed on /metrics', async () => {
    await daemon.stop();
    daemon = new IntercomDaemon({ port: 0, maxSseClients: 2, maxSseClientsPerAgent: 1 });
    await daemon.start();

    const c1 = await openSseClient(daemon.port, 'sse-limit-a', daemon.authToken);
    let c2 = null;
    try {
      // Active gauge reflects 1 connected client
      let scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.equal(scrape.statusCode, 200);
      assert.match(scrape.body, /intercom_sse_clients_active 1\b/);

      // Exceed per-agent limit (1) for sse-limit-a -> HTTP 429
      const perAgent429 = await httpRequest(daemon.port, 'GET', '/api/intercom/events?agent=sse-limit-a', null, daemon.authToken);
      assert.equal(perAgent429.statusCode, 429);

      // Connect second client on another agent -> fills global limit (2)
      c2 = await openSseClient(daemon.port, 'sse-limit-b', daemon.authToken);
      scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.match(scrape.body, /intercom_sse_clients_active 2\b/);

      // Exceed global limit (2) -> HTTP 429
      const global429 = await httpRequest(daemon.port, 'GET', '/api/intercom/events?agent=sse-limit-c', null, daemon.authToken);
      assert.equal(global429.statusCode, 429);

      // Trigger deterministic 1 MB backpressure eviction on a simulated slow SSE response
      let destroyed = false;
      const slowClient = {
        destroyed: false,
        writableEnded: false,
        writableLength: 1024 * 1024 + 512,
        write: () => false,
        destroy: () => { destroyed = true; }
      };
      daemon.sseClients.set('sse-slow-peer', new Set([slowClient]));
      const ok = daemon._writeSsePacket('sse-slow-peer', slowClient, 'event: message\ndata: {}\n\n');
      assert.equal(ok, false);
      assert.equal(destroyed, true);

      scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.equal(scrape.statusCode, 200);
      assert.ok(scrape.body.includes('# HELP intercom_sse_rejections_total'));
      assert.ok(scrape.body.includes('# TYPE intercom_sse_rejections_total counter'));
      assert.match(scrape.body, /intercom_sse_rejections_total\{reason="per_agent_limit"\} [1-9]\d*/);
      assert.match(scrape.body, /intercom_sse_rejections_total\{reason="global_limit"\} [1-9]\d*/);
      assert.ok(scrape.body.includes('# HELP intercom_sse_evictions_total'));
      assert.ok(scrape.body.includes('# TYPE intercom_sse_evictions_total counter'));
      assert.match(scrape.body, /intercom_sse_evictions_total\{reason="backpressure"\} [1-9]\d*/);
    } finally {
      c1.close();
      if (c2) c2.close();
    }
  });

  test('Pub/sub channel writes, retention trims, and channel label cardinality cap are exposed on /metrics', async () => {
    // 1. Send via HTTP POST /api/intercom/channels/send
    const chRes = await httpRequest(daemon.port, 'POST', '/api/intercom/channels/send', {
      channel: '#ops-metrics',
      from: 'metrics-tester',
      message: 'Channel HTTP probe'
    }, daemon.authToken);
    assert.equal(chRes.statusCode, 200);

    // 2. Trigger retention trim via direct sendChannelMessage with maxMessages cap
    for (let i = 0; i < 6; i++) {
      sendChannelMessage('#trim-metrics', 'metrics-tester', `msg-${i}-${'x'.repeat(40)}`, {
        meshDir: iso.meshDir,
        maxMessages: 2
      });
    }

    const scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
    assert.equal(scrape.statusCode, 200);
    assert.ok(scrape.body.includes('# HELP intercom_channel_messages_total'));
    assert.ok(scrape.body.includes('# TYPE intercom_channel_messages_total counter'));
    assert.match(scrape.body, /intercom_channel_messages_total\{channel="#ops-metrics"\} [1-9]\d*/);
    assert.match(scrape.body, /intercom_channel_messages_total\{channel="#trim-metrics"\} [6-9]\d*/);
    assert.ok(scrape.body.includes('# HELP intercom_channel_trimmed_messages_total'));
    assert.ok(scrape.body.includes('# TYPE intercom_channel_trimmed_messages_total counter'));
    assert.match(scrape.body, /intercom_channel_trimmed_messages_total\{channel="#trim-metrics"\} [1-9]\d*/);

    // 3. Verify channel label cardinality is bounded to 200 with _other overflow
    const boundedReg = new MetricsRegistry(iso.meshDir);
    for (let i = 0; i < 205; i++) {
      boundedReg.recordChannelMessage(`#chan-${i}`);
    }
    const boundedText = boundedReg.render();
    assert.ok(boundedText.includes('intercom_channel_messages_total{channel="#chan-0"} 1'));
    assert.ok(boundedText.includes('intercom_channel_messages_total{channel="#chan-199"} 1'));
    assert.ok(boundedText.includes('intercom_channel_messages_total{channel="_other"} 5'));
    assert.ok(!boundedText.includes('channel="#chan-200"'));
  });
});
