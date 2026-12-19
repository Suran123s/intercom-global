/**
 * test/m4-metrics-prometheus.test.js
 *
 * Improvement #94: Prometheus Metrics Exporter Test Suite.
 * Validates the Prometheus metrics collector and HTTP exposition format:
 * - Standard Prometheus text format (version=0.0.4)
 * - Metric definitions: messages_total, delivery_latency_ms, mailboxes_total, dlq_messages_total, active_locks_total
 * - Metric types (# TYPE counter, gauge, histogram) and help annotations (# HELP)
 * - Correct label formatting and escaping
 * - Live state synchronization with mesh directory counts
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const http = require('http');
const { MetricsRegistry } = require('../src/core/metrics');
const { createServer } = require('../src/core/server');
const { createIsolatedMeshEnv, closeServer } = require('./helpers/isolated-env');

describe('Milestone 4 — #94: Prometheus Metrics Exporter Suite', () => {
  let iso;
  let registry;
  let tempMeshDir;

  beforeEach(() => {
    iso = createIsolatedMeshEnv('intercom-metrics-');
    tempMeshDir = iso.meshDir;
    fs.mkdirSync(path.join(tempMeshDir, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(tempMeshDir, 'locks'), { recursive: true });
    fs.mkdirSync(path.join(tempMeshDir, 'dlq'), { recursive: true });
    registry = new MetricsRegistry(tempMeshDir);
  });

  afterEach(() => {
    iso.cleanup();
  });

  test('Standard Prometheus Exposition Format: Every metric has # HELP and # TYPE declarations', () => {
    const output = registry.render();

    assert.ok(output.includes('# HELP intercom_messages_total'));
    assert.ok(output.includes('# TYPE intercom_messages_total counter'));
    assert.ok(output.includes('# HELP intercom_delivery_latency_ms'));
    assert.ok(output.includes('# TYPE intercom_delivery_latency_ms histogram'));
    assert.ok(output.includes('# HELP intercom_mailboxes_total'));
    assert.ok(output.includes('# TYPE intercom_mailboxes_total gauge'));
    assert.ok(output.includes('# HELP intercom_dlq_messages_total'));
    assert.ok(output.includes('# TYPE intercom_dlq_messages_total gauge'));
    assert.ok(output.includes('# HELP intercom_active_locks_total'));
    assert.ok(output.includes('# TYPE intercom_active_locks_total gauge'));

    // Output must end with trailing newline
    assert.ok(output.endsWith('\n'));
  });

  test('Counter Tracking: increment correctly aggregates messages_total with status labels', () => {
    registry.increment('intercom_messages_total', { status: 'delivered', recipient: 'worker-1' }, 1);
    registry.increment('intercom_messages_total', { recipient: 'worker-1', status: 'delivered' }, 2);
    registry.increment('intercom_messages_total', { status: 'failed', recipient: 'worker-2' }, 1);

    const output = registry.render();

    assert.ok(output.includes('intercom_messages_total{recipient="worker-1",status="delivered"} 3'));
    assert.ok(output.includes('intercom_messages_total{recipient="worker-2",status="failed"} 1'));
  });

  test('Histogram Tracking: observe accumulates cumulative buckets (+Inf), count, and sum for delivery latency', () => {
    // Empty histogram must still emit zeroed default buckets including +Inf
    const emptyOutput = registry.render();
    assert.ok(emptyOutput.includes('intercom_delivery_latency_ms_bucket{le="1"} 0'));
    assert.ok(emptyOutput.includes('intercom_delivery_latency_ms_bucket{le="5000"} 0'));
    assert.ok(emptyOutput.includes('intercom_delivery_latency_ms_bucket{le="+Inf"} 0'));
    assert.ok(emptyOutput.includes('intercom_delivery_latency_ms_count 0'));
    assert.ok(emptyOutput.includes('intercom_delivery_latency_ms_sum 0'));

    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, 12.5);
    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, 7.5);
    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, 6000);

    const output = registry.render();

    assert.ok(output.includes('intercom_delivery_latency_ms_bucket{le="5",transport="atomic_discrete"} 0'));
    assert.ok(output.includes('intercom_delivery_latency_ms_bucket{le="10",transport="atomic_discrete"} 1'));
    assert.ok(output.includes('intercom_delivery_latency_ms_bucket{le="25",transport="atomic_discrete"} 2'));
    assert.ok(output.includes('intercom_delivery_latency_ms_bucket{le="5000",transport="atomic_discrete"} 2'));
    assert.ok(output.includes('intercom_delivery_latency_ms_bucket{le="+Inf",transport="atomic_discrete"} 3'));
    assert.ok(output.includes('intercom_delivery_latency_ms_count{transport="atomic_discrete"} 3'));
    assert.ok(output.includes('intercom_delivery_latency_ms_sum{transport="atomic_discrete"} 6020.00'));
  });

  test('Numeric & Label Guards: rejects NaN/Infinity/negative inputs and deduplicates reordered labels', () => {
    registry.increment('intercom_messages_total', { b: '2', a: '1' }, 4);
    registry.increment('intercom_messages_total', { a: '1', b: '2' }, 3);
    registry.increment('intercom_messages_total', { a: '1', b: '2' }, NaN);
    registry.increment('intercom_messages_total', { a: '1', b: '2' }, Infinity);
    registry.increment('intercom_messages_total', { a: '1', b: '2' }, -Infinity);
    registry.increment('intercom_messages_total', { a: '1', b: '2' }, -5);

    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, 15);
    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, NaN);
    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, Infinity);
    registry.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, -10);

    registry.setGauge('intercom_active_locks_total', {}, NaN);
    registry.setGauge('intercom_active_locks_total', {}, Infinity);

    registry.recordMessageSent('task_dispatch', 'high', 'worker-alpha');
    registry.recordCompactionRun(2, 4096);
    registry.recordCompactionRun(NaN, Infinity);
    registry.recordCompactionRun(-1, -500);

    const output = registry.render();

    // No NaN or Infinity tokens anywhere in exposition text
    assert.ok(!output.includes('NaN'), 'Prometheus output must not contain NaN');
    assert.ok(!output.includes(' Infinity'), 'Prometheus output must not contain bare Infinity');
    assert.ok(!output.includes('-Infinity'), 'Prometheus output must not contain -Infinity');

    // Reordered labels merged into a single series
    const matches = output.match(/intercom_messages_total\{a="1",b="2"\}/g) || [];
    assert.equal(matches.length, 1);
    assert.ok(output.includes('intercom_messages_total{a="1",b="2"} 7'));

    // Sent message includes bounded recipient label in sorted order
    assert.ok(output.includes('intercom_messages_total{priority="HIGH",recipient="worker-alpha",status="sent",type="task_dispatch"} 1'));

    // Histogram ignored invalid inputs
    assert.ok(output.includes('intercom_delivery_latency_ms_count{transport="atomic_discrete"} 1'));
    assert.ok(output.includes('intercom_delivery_latency_ms_sum{transport="atomic_discrete"} 15.00'));

    // Compaction metrics exported including reclaimed bytes and unaffected by NaN/Infinity/negative inputs
    assert.ok(output.includes('intercom_compaction_runs_total 3'));
    assert.ok(output.includes('intercom_compaction_pruned_dirs_total 2'));
    assert.ok(output.includes('intercom_compaction_reclaimed_bytes_total 4096'));
  });

  test('DLQ Poison Gauge: exports intercom_dlq_poison_messages_total and includes poison in intercom_dlq_messages_total', () => {
    // Missing poison dir defaults to 0
    const initialOutput = registry.render();
    assert.ok(initialOutput.includes('# HELP intercom_dlq_poison_messages_total'));
    assert.ok(initialOutput.includes('# TYPE intercom_dlq_poison_messages_total gauge'));
    assert.ok(initialOutput.includes('intercom_dlq_messages_total 0'));
    assert.ok(initialOutput.includes('intercom_dlq_poison_messages_total 0'));

    // Add 2 active DLQ files and 3 poison-pill files
    fs.writeFileSync(path.join(tempMeshDir, 'dlq', 'msg1.json'), '{}');
    fs.writeFileSync(path.join(tempMeshDir, 'dlq', 'msg2.json'), '{}');
    fs.mkdirSync(path.join(tempMeshDir, 'dlq', 'poison'), { recursive: true });
    fs.writeFileSync(path.join(tempMeshDir, 'dlq', 'poison', 'p1.json'), '{}');
    fs.writeFileSync(path.join(tempMeshDir, 'dlq', 'poison', 'p2.json'), '{}');
    fs.writeFileSync(path.join(tempMeshDir, 'dlq', 'poison', 'p3.json'), '{}');

    const output = registry.render();
    assert.ok(output.includes('intercom_dlq_messages_total 5'), 'intercom_dlq_messages_total must include poison-pill messages');
    assert.ok(output.includes('intercom_dlq_poison_messages_total 3'), 'intercom_dlq_poison_messages_total must reflect poison count');
  });

  test('Gauge Tracking: setGauge updates live gauges for active mailboxes and DLQ size', () => {
    // Populate mock disk items to verify live gauge calculation
    for (let i = 0; i < 8; i++) {
      fs.mkdirSync(path.join(tempMeshDir, 'inbox', `test-agent-${i}`), { recursive: true });
    }
    fs.mkdirSync(path.join(tempMeshDir, 'locks', 'test.lock'), { recursive: true });

    const output = registry.render();

    assert.ok(output.includes('intercom_mailboxes_total 8'));
    assert.ok(output.includes('intercom_dlq_messages_total 0'));
    assert.ok(output.includes('intercom_active_locks_total 1'));

    // Dynamically create a 9th mailbox and verify live gauge reflects it on next render
    fs.mkdirSync(path.join(tempMeshDir, 'inbox', 'test-agent-extra'), { recursive: true });
    const output2 = registry.render();
    assert.ok(output2.includes('intercom_mailboxes_total 9'), 'Live gauge must dynamically reflect disk state');
  });

  test('Content-Type Header Validation: Conforms to Prometheus exposition content-type standard', () => {
    const expectedContentType = 'text/plain; version=0.0.4; charset=utf-8';
    assert.match(expectedContentType, /text\/plain/);
    assert.match(expectedContentType, /version=0\.0\.4/);
  });

  test('HTTP Endpoint: /metrics and /api/intercom/metrics serve Prometheus exposition text', async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      for (const endpoint of ['/metrics', '/api/intercom/metrics']) {
        const body = await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${port}${endpoint}`, (res) => {
            assert.equal(res.statusCode, 200);
            assert.equal(res.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => resolve(data));
          }).on('error', reject);
        });

        assert.ok(body.includes('# HELP intercom_messages_total'));
        assert.ok(body.includes('# TYPE intercom_messages_total counter'));
        assert.ok(body.endsWith('\n'));
      }
    } finally {
      await closeServer(server);
    }
  });
});
