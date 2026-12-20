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
const { MetricsRegistry, metrics, DEFAULT_LATENCY_BUCKETS } = require('../src/core/metrics');
const { compactMailboxes } = require('../src/core/mesh');
const { enqueueDlq } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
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

      // Cumulative histogram buckets [1, 5, 10, 25, 50, 100, 250, 500, 1000, +Inf]
      const expectedLes = [...DEFAULT_LATENCY_BUCKETS.map(String), '+Inf'];
      let prevBucketCount = -1;
      for (const le of expectedLes) {
        const escapedLe = le.replace('+', '\\+');
        const m = body.match(new RegExp(`intercom_delivery_latency_ms_bucket\\{transport="atomic_discrete",le="${escapedLe}"\\} (\\d+)`));
        assert.ok(m, `Missing histogram bucket for le="${le}"`);
        const val = Number(m[1]);
        assert.ok(val >= prevBucketCount, `Histogram buckets must be cumulative/non-decreasing (le=${le}: ${val} < ${prevBucketCount})`);
        prevBucketCount = val;
      }

      const countMatch = body.match(/intercom_delivery_latency_ms_count\{transport="atomic_discrete"\} (\d+)/);
      const sumMatch = body.match(/intercom_delivery_latency_ms_sum\{transport="atomic_discrete"\} ([0-9.]+)/);
      assert.ok(countMatch && Number(countMatch[1]) >= 2, 'Expected at least 2 histogram observations');
      assert.ok(sumMatch && Number(sumMatch[1]) > 0, 'Expected positive latency sum');
      assert.equal(prevBucketCount, Number(countMatch[1]), '+Inf bucket count must equal _count');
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
});
