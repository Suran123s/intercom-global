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
      assert.match(body, /intercom_messages_sent_total\{priority="HIGH",recipient="metrics-sse-agent",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_messages_total\{recipient="metrics-sse-agent",status="delivered_fast_path",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_messages_total\{recipient="metrics-safe-agent",status="delivered_safe_path",type="task_dispatch"\} [1-9]\d*/);
      assert.match(body, /intercom_fast_queue_delivered_total\{mode="fast_path_sse"\} [1-9]\d*/);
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
    assert.ok(rendered.includes('# HELP intercom_delivery_latency_ms'));
    assert.ok(rendered.includes('# TYPE intercom_delivery_latency_ms histogram'));
    assert.ok(!rendered.includes('intercom_delivery_latency_ms_bucket{le='));
    assert.ok(!rendered.includes('intercom_delivery_latency_ms_sum 0'));
    assert.ok(!rendered.includes('intercom_delivery_latency_ms_count 0'));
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
    assert.match(scrape.body, /intercom_fast_queue_delivered_total\{mode="fast_path_memory"\} [3-9]\d*/);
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

  test('GET /metrics?format=json caches filesystem scans by default and honors refresh=true/1', async () => {
    fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'json-cache-a'), { recursive: true });
    fs.writeFileSync(path.join(iso.meshDir, 'inbox', 'json-cache-a', 'm1.json'), '{"id":"m1"}', 'utf8');
    metrics.invalidateGaugeCache();

    const origReaddir = fs.promises.readdir;
    let inboxDirReads = 0;
    const inboxBase = path.join(iso.meshDir, 'inbox');
    fs.promises.readdir = async function wrappedReaddir(targetPath, ...args) {
      if (targetPath === inboxBase) {
        inboxDirReads++;
      }
      return origReaddir.call(this, targetPath, ...args);
    };

    try {
      // 20 concurrent default JSON scrapes must coalesce into a single filesystem scan
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => httpRequest(daemon.port, 'GET', '/metrics?format=json', null, daemon.authToken))
      );
      for (const res of responses) {
        assert.equal(res.statusCode, 200);
        const body = JSON.parse(res.body);
        assert.equal(body.daemonRunning, true);
        assert.equal(body.source, 'daemon');
        assert.equal(body.activeMailboxes, 1);
        assert.equal(body.mailboxCounts['json-cache-a'], 1);
      }
      assert.equal(inboxDirReads, 1, '20 concurrent GET /metrics?format=json requests must perform only 1 filesystem scan');

      // Mutate disk immediately: default scrape serves cached counts within 1500 ms TTL
      fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'json-cache-b'), { recursive: true });
      fs.writeFileSync(path.join(iso.meshDir, 'inbox', 'json-cache-b', 'm2.json'), '{"id":"m2"}', 'utf8');

      const cachedRes = await httpRequest(daemon.port, 'GET', '/metrics?format=json', null, daemon.authToken);
      assert.equal(cachedRes.statusCode, 200);
      const cachedJson = JSON.parse(cachedRes.body);
      assert.equal(cachedJson.activeMailboxes, 1);
      assert.equal(inboxDirReads, 1, 'Subsequent default JSON scrape within TTL must hit _gaugeCache');

      // Explicit refresh=true bypasses stale cache immediately and updates cache
      const refreshedRes = await httpRequest(daemon.port, 'GET', '/metrics?format=json&refresh=true', null, daemon.authToken);
      assert.equal(refreshedRes.statusCode, 200);
      const refreshedJson = JSON.parse(refreshedRes.body);
      assert.equal(refreshedJson.activeMailboxes, 2);
      assert.equal(refreshedJson.mailboxCounts['json-cache-b'], 1);
      assert.equal(inboxDirReads, 2);

      // Subsequent default scrape observes the fresh snapshot populated by refresh=true without rescanning
      const afterRefreshRes = await httpRequest(daemon.port, 'GET', '/api/intercom/metrics?format=json', null, daemon.authToken);
      assert.equal(afterRefreshRes.statusCode, 200);
      assert.equal(JSON.parse(afterRefreshRes.body).activeMailboxes, 2);
      assert.equal(inboxDirReads, 2);

      // refresh=1 also triggers an immediate refresh
      fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'json-cache-c'), { recursive: true });
      const refreshOneRes = await httpRequest(daemon.port, 'GET', '/metrics?format=json&refresh=1', null, daemon.authToken);
      assert.equal(refreshOneRes.statusCode, 200);
      assert.equal(JSON.parse(refreshOneRes.body).activeMailboxes, 3);
      assert.equal(inboxDirReads, 3);
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });

  test('Concurrent gatherFilesystemGauges with forceRefresh: true bypasses stale cache, coalesces into 1 scan, and refreshes cache', async () => {
    const reg = new MetricsRegistry(iso.meshDir);
    reg.gaugeCacheTtlMs = 1500;
    fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'coal-a'), { recursive: true });

    // Prime stale cache entry
    const initial = await reg.gatherFilesystemGauges(iso.meshDir, { includeMailboxCounts: true });
    assert.equal(initial.activeMailboxes, 1);

    // Mutate disk while cache is still valid
    fs.mkdirSync(path.join(iso.meshDir, 'inbox', 'coal-b'), { recursive: true });

    const origReaddir = fs.promises.readdir;
    let inboxDirReads = 0;
    const inboxBase = path.join(iso.meshDir, 'inbox');
    fs.promises.readdir = async function wrappedReaddir(targetPath, ...args) {
      if (targetPath === inboxBase) {
        inboxDirReads++;
        await new Promise((r) => setTimeout(r, 15));
      }
      return origReaddir.call(this, targetPath, ...args);
    };

    try {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => reg.gatherFilesystemGauges(iso.meshDir, { includeMailboxCounts: true, forceRefresh: true }))
      );
      for (const snap of results) {
        assert.equal(snap.activeMailboxes, 2, 'Forced refresh must bypass stale cache and see new mailbox');
      }
      assert.equal(inboxDirReads, 1, 'Concurrent forceRefresh calls must coalesce into a single fresh scan');

      // Default caller immediately after forced refresh gets fresh cached data without another scan
      const cachedAfter = await reg.gatherFilesystemGauges(iso.meshDir, { includeMailboxCounts: true });
      assert.equal(cachedAfter.activeMailboxes, 2);
      assert.equal(inboxDirReads, 1);
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });

  test('Message metrics separate intercom_messages_sent_total from intercom_messages_total, enforce allowlists, and omit mismatched placeholder', () => {
    const reg = new MetricsRegistry(iso.meshDir);

    // Empty registry emits # HELP/# TYPE for intercom_messages_total without mismatched {status="delivered"} 0 placeholder
    const emptyText = reg.render();
    assert.ok(emptyText.includes('# HELP intercom_messages_total'));
    assert.ok(emptyText.includes('# TYPE intercom_messages_total counter'));
    assert.ok(!emptyText.includes('intercom_messages_total{status="delivered"} 0'));
    assert.ok(!emptyText.includes('intercom_messages_sent_total'));

    // Record valid and out-of-allowlist sent and delivered events
    reg.recordMessageSent('task_dispatch', 'HIGH', 'worker-alpha');
    reg.recordMessageSent('custom_unbounded_type', 'SUPER_URGENT', 'worker-alpha');
    reg.recordMessageDelivered('task_dispatch', 'worker-alpha', 'delivered_fast_path', 2.5, 'fast_path_sse');
    reg.recordMessageDelivered('injected_type', 'worker-alpha', 'arbitrary_status', 1.0, 'unknown_transport');

    const rendered = reg.render();
    assert.ok(rendered.includes('# HELP intercom_messages_sent_total'));
    assert.ok(rendered.includes('# TYPE intercom_messages_sent_total counter'));
    assert.ok(rendered.includes('intercom_messages_sent_total{priority="HIGH",recipient="worker-alpha",type="task_dispatch"} 1'));
    assert.ok(rendered.includes('intercom_messages_sent_total{priority="OTHER",recipient="worker-alpha",type="other"} 1'));
    assert.ok(rendered.includes('intercom_messages_total{recipient="worker-alpha",status="delivered_fast_path",type="task_dispatch"} 1'));
    assert.ok(rendered.includes('intercom_messages_total{recipient="worker-alpha",status="other",type="other"} 1'));
    assert.ok(!rendered.includes('status="sent"'));
    assert.ok(!rendered.includes('custom_unbounded_type'));
    assert.ok(!rendered.includes('SUPER_URGENT'));
    assert.ok(!rendered.includes('arbitrary_status'));
  });

  test('Cold vs warm intercom_delivery_latency_ms avoids unlabeled drift and recordFastQueueDelivery normalizes modes', async () => {
    const reg = new MetricsRegistry(iso.meshDir);

    // Cold scrape: only # HELP and # TYPE, zero unlabeled bucket/sum/count lines
    const cold = await reg.formatPrometheusAsync();
    assert.ok(cold.includes('# HELP intercom_delivery_latency_ms Message delivery latency in milliseconds'));
    assert.ok(cold.includes('# TYPE intercom_delivery_latency_ms histogram'));
    assert.ok(!cold.includes('intercom_delivery_latency_ms_bucket'));
    assert.ok(!cold.includes('intercom_delivery_latency_ms_sum'));
    assert.ok(!cold.includes('intercom_delivery_latency_ms_count'));

    // Warm scrape: only transport-labeled series appear
    reg.recordMessageDelivered('task_dispatch', 'worker-a', 'delivered_safe_path', 12.5, 'safe_path_disk');
    reg.recordMessageDelivered('task_dispatch', 'worker-b', 'delivered_fast_path', 2.0, 'fast_path_sse');

    // Fast-queue mode alias normalization & bounded allowlist
    reg.recordFastQueueDelivery('fast-path-sse');
    reg.recordFastQueueDelivery('fast_path_sse');
    reg.recordFastQueueDelivery('fast-path-memory');
    reg.recordFastQueueDelivery('fast_path_memory');
    reg.recordFastQueueDelivery('unbounded-custom-mode');

    const warm = await reg.formatPrometheusAsync();
    assert.ok(!warm.includes('intercom_delivery_latency_ms_bucket{le='));
    assert.ok(!warm.includes('intercom_delivery_latency_ms_sum '));
    assert.ok(!warm.includes('intercom_delivery_latency_ms_count '));
    assert.ok(warm.includes('intercom_delivery_latency_ms_bucket{transport="safe_path_disk",le="25"} 1'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_bucket{transport="safe_path_disk",le="+Inf"} 1'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_sum{transport="safe_path_disk"} 12.50'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_count{transport="safe_path_disk"} 1'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_bucket{transport="fast_path_sse",le="5"} 1'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_bucket{transport="fast_path_sse",le="+Inf"} 1'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_sum{transport="fast_path_sse"} 2.00'));
    assert.ok(warm.includes('intercom_delivery_latency_ms_count{transport="fast_path_sse"} 1'));

    assert.ok(warm.includes('intercom_fast_queue_delivered_total{mode="fast_path_sse"} 2'));
    assert.ok(warm.includes('intercom_fast_queue_delivered_total{mode="fast_path_memory"} 2'));
    assert.ok(warm.includes('intercom_fast_queue_delivered_total{mode="other"} 1'));
    assert.ok(!warm.includes('mode="fast-path-sse"'));
    assert.ok(!warm.includes('mode="fast-path-memory"'));
    assert.ok(!warm.includes('unbounded-custom-mode'));
  });

  test('gatherFilesystemGauges and gatherFilesystemGaugesSync skip symlinked mailboxes, JSON files, and locks on POSIX', async () => {
    if (process.platform === 'win32') return;

    const reg = new MetricsRegistry(iso.meshDir);
    const outsideDir = path.join(iso.root, 'outside-metrics');
    fs.mkdirSync(path.join(outsideDir, 'leaked-box'), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leaked-box', 'msg.json'), '{}', 'utf8');
    const outsideJson = path.join(outsideDir, 'outside.json');
    fs.writeFileSync(outsideJson, '{}', 'utf8');
    const outsideLockFile = path.join(outsideDir, 'outside.lock');
    fs.writeFileSync(outsideLockFile, 'lock', 'utf8');
    const outsideLockDir = path.join(outsideDir, 'outside-dir.lock');
    fs.mkdirSync(outsideLockDir, { recursive: true });

    // Legitimate mesh entries
    const realInbox = path.join(iso.meshDir, 'inbox', 'real-agent');
    fs.mkdirSync(realInbox, { recursive: true });
    fs.writeFileSync(path.join(realInbox, 'm1.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(realInbox, '.tmp-ignore.json'), '{}', 'utf8');
    // Planted symlinked message and symlinked mailbox
    fs.symlinkSync(outsideJson, path.join(realInbox, 'linked-msg.json'), 'file');
    fs.symlinkSync(path.join(outsideDir, 'leaked-box'), path.join(iso.meshDir, 'inbox', 'linked-agent'), 'dir');

    // DLQ and poison with legitimate files + planted symlinks
    const dlqDir = path.join(iso.meshDir, 'dlq');
    const poisonDir = path.join(dlqDir, 'poison');
    fs.mkdirSync(poisonDir, { recursive: true });
    fs.writeFileSync(path.join(dlqDir, 'd1.json'), '{}', 'utf8');
    fs.symlinkSync(outsideJson, path.join(dlqDir, 'linked-d.json'), 'file');
    fs.writeFileSync(path.join(poisonDir, 'p1.json'), '{}', 'utf8');
    fs.symlinkSync(outsideJson, path.join(poisonDir, 'linked-p.json'), 'file');

    // Locks with legitimate CAS lock dir + regular lock file + planted symlinked locks
    const locksDir = path.join(iso.meshDir, 'locks');
    fs.mkdirSync(path.join(locksDir, 'real-cas.lock'), { recursive: true });
    fs.writeFileSync(path.join(locksDir, 'real-file.lock'), '1', 'utf8');
    fs.symlinkSync(outsideLockFile, path.join(locksDir, 'linked-file.lock'), 'file');
    fs.symlinkSync(outsideLockDir, path.join(locksDir, 'linked-dir.lock'), 'dir');

    const asyncSnap = await reg.gatherFilesystemGauges(iso.meshDir, {
      includeMailboxCounts: true,
      forceRefresh: true
    });
    assert.equal(asyncSnap.activeMailboxes, 1);
    assert.deepEqual(Array.from(asyncSnap.mailboxCounts.entries()), [['real-agent', 1]]);
    assert.equal(asyncSnap.dlqCount, 1);
    assert.equal(asyncSnap.dlqPoisonCount, 1);
    assert.equal(asyncSnap.activeLocks, 2);

    const syncSnap = reg.gatherFilesystemGaugesSync(iso.meshDir, { includeMailboxCounts: true });
    assert.equal(syncSnap.activeMailboxes, 1);
    assert.deepEqual(Array.from(syncSnap.mailboxCounts.entries()), [['real-agent', 1]]);
    assert.equal(syncSnap.dlqCount, 1);
    assert.equal(syncSnap.dlqPoisonCount, 1);
    assert.equal(syncSnap.activeLocks, 2);
  });
});
