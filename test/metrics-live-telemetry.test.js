/**
 * test/metrics-live-telemetry.test.js
 *
 * Regression & integration test suite verifying live Prometheus telemetry wiring:
 * - HTTP/SSE sends (IntercomDaemon + createServer), broadcast, and A2A routes record throughput & latency
 * - Zero double-counting across daemon/server and mesh storage layers
 * - DLQ enqueue metrics (dlq.js + dlq-retry.js) with normalized reason labels
 * - FastQueue delivery metrics (fast-path-memory + safe-path-file-mesh) and queue depth gauge
 * - Compaction metrics via compactMailboxes and CLI `intercom compact` daemon proxy
 * - CLI `intercom metrics` daemon proxy and offline fallback behavior
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { writeMessage, writeMessageSync, compactMailboxes } = require('../src/core/mesh');
const { enqueueDlq } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const { FastQueue } = require('../src/core/fast-queue');
const { createIsolatedMeshEnv, closeServer } = require('./helpers/isolated-env');

const CLI_BIN = path.resolve(__dirname, '../bin/intercom.js');

function httpRequest({ port, method = 'GET', reqPath = '/', body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseMetricValue(promText, metricLinePrefix) {
  const lines = promText.split('\n');
  for (const line of lines) {
    if (line.startsWith(metricLinePrefix + ' ')) {
      return Number(line.slice(metricLinePrefix.length + 1).trim());
    }
  }
  return 0;
}

function runCli(args, env) {
  return new Promise((resolve) => {
    cp.execFile(process.execPath, [CLI_BIN, ...args], { env, timeout: 10000 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (err.code || 1) : 0,
        stdout: stdout || '',
        stderr: stderr || ''
      });
    });
  });
}

describe('Live Prometheus Telemetry Wiring & CLI Daemon Proxy', () => {
  let iso;

  beforeEach(() => {
    iso = createIsolatedMeshEnv('intercom-telemetry-');
  });

  afterEach(() => {
    iso.cleanup();
  });

  test('IntercomDaemon: POST /api/intercom/send, /broadcast, and /a2a/sendMessage record exact counts (no double-counting) and positive latency buckets', async () => {
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    const port = daemon.port;

    try {
      const before = (await httpRequest({ port, reqPath: '/metrics' })).body;
      const beforeLatencyCount = parseMetricValue(before, 'intercom_delivery_latency_ms_count{transport="atomic_discrete"}');
      const beforeLatencySum = parseMetricValue(before, 'intercom_delivery_latency_ms_sum{transport="atomic_discrete"}');

      // 1. Direct HTTP send via handleSend
      const sendRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/intercom/send',
        body: { from: 'lead', to: 'agent-send-1', message: 'hello live metrics', priority: 'HIGH' }
      });
      assert.equal(sendRes.status, 200);

      // 2. Broadcast to 2 recipients via daemon dispatchMessage
      const bcRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/intercom/broadcast',
        body: { from: 'lead', to: ['agent-bc-1', 'agent-bc-2'], message: 'broadcast ping' }
      });
      assert.equal(bcRes.status, 200);

      // 3. A2A sendMessage via daemon dispatchMessage
      const a2aRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/a2a/sendMessage',
        body: { from: 'external-a2a', to: 'agent-a2a-1', message: 'a2a task' }
      });
      assert.equal(a2aRes.status, 200);

      const after = (await httpRequest({ port, reqPath: '/metrics' })).body;

      // Exact single-count checks (zero double-counting!)
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{priority="HIGH",recipient="agent-send-1",status="sent",type="task_dispatch"}'),
        1,
        'POST /api/intercom/send must record exactly 1 sent message'
      );
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="agent-send-1",status="delivered",type="task_dispatch"}'),
        1,
        'POST /api/intercom/send must record exactly 1 delivered message'
      );
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="agent-bc-1",status="delivered",type="task_dispatch"}'),
        1,
        'POST /api/intercom/broadcast must record exactly 1 delivered message per target'
      );
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="agent-bc-2",status="delivered",type="task_dispatch"}'),
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="agent-a2a-1",status="delivered",type="task_dispatch"}'),
        1,
        'POST /a2a/sendMessage must record exactly 1 delivered message'
      );

      // Latency histogram must record exactly 4 observations with cumulative +Inf bucket and positive sum
      const afterLatencyCount = parseMetricValue(after, 'intercom_delivery_latency_ms_count{transport="atomic_discrete"}');
      const afterLatencyInf = parseMetricValue(after, 'intercom_delivery_latency_ms_bucket{le="+Inf",transport="atomic_discrete"}');
      const afterLatencySum = parseMetricValue(after, 'intercom_delivery_latency_ms_sum{transport="atomic_discrete"}');

      assert.equal(afterLatencyCount - beforeLatencyCount, 4, '4 deliveries must add exactly 4 latency samples');
      assert.equal(afterLatencyInf, afterLatencyCount, '+Inf bucket must match histogram count');
      assert.ok(afterLatencySum > beforeLatencySum, 'Latency sum must increase with positive durations');
    } finally {
      await daemon.stop();
    }
  });

  test('createServer: HTTP send increments intercom_messages_total once and records latency without double-counting', async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const before = (await httpRequest({ port, reqPath: '/metrics' })).body;
      const beforeCount = parseMetricValue(before, 'intercom_delivery_latency_ms_count{transport="atomic_discrete"}');

      const res = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/intercom/send',
        body: { from: 'srv-sender', to: 'srv-recv-1', message: 'via server.js' }
      });
      assert.equal(res.status, 200);

      const after = (await httpRequest({ port, reqPath: '/metrics' })).body;
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="srv-recv-1",status="delivered",type="task_dispatch"}'),
        1,
        'server.js dispatchMessage must not double-count with writeMessageSync'
      );
      assert.equal(
        parseMetricValue(after, 'intercom_delivery_latency_ms_count{transport="atomic_discrete"}') - beforeCount,
        1
      );
    } finally {
      await closeServer(server);
    }
  });

  test('Direct mesh writes, DLQ enqueues, and FastQueue dispatches populate runtime metrics on /metrics', async () => {
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    const port = daemon.port;

    try {
      const before = (await httpRequest({ port, reqPath: '/metrics' })).body;
      const beforeFastMem = parseMetricValue(before, 'intercom_fast_queue_delivered_total{mode="fast-path-memory"}');
      const beforeFastDisk = parseMetricValue(before, 'intercom_fast_queue_delivered_total{mode="safe-path-file-mesh"}');
      const beforeDlqTimeout = parseMetricValue(before, 'intercom_dlq_enqueued_total{reason="TIMEOUT"}');
      const beforeDlqEbusy = parseMetricValue(before, 'intercom_dlq_enqueued_total{reason="EBUSY"}');

      // Direct mesh writeMessage & writeMessageSync
      await writeMessage('mesh-direct-async', { sender: 'tester', payload: { message: 'async write' } });
      writeMessageSync('mesh-direct-sync', { sender: 'tester', payload: { message: 'sync write' } });

      // DLQ enqueues via both dlq.js and dlq-retry.js
      enqueueDlq({ id: 'dlq-test-1', to: 'offline-agent', message: 'failed' }, 'Request timed out');
      const retryDaemon = new DlqRetryDaemon(iso.meshDir);
      retryDaemon.enqueueDeadLetter({ id: 'dlq-test-2', recipient: 'busy-agent', lastError: 'EBUSY: resource busy' });

      // FastQueue dispatches in both modes
      const fq = new FastQueue();
      fq.registerLocalAgent('local-buffered-agent');
      const memRes = await fq.dispatch('local-buffered-agent', { sender: 'fq', payload: { message: 'in-mem' } });
      assert.equal(memRes.mode, 'fast-path-memory');

      const diskRes = await fq.dispatch('external-disk-agent', { sender: 'fq', payload: { message: 'to-disk' } });
      assert.equal(diskRes.mode, 'safe-path-file-mesh');

      const after = (await httpRequest({ port, reqPath: '/metrics' })).body;

      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="mesh-direct-async",status="delivered",type="task_dispatch"}'),
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_messages_total{recipient="mesh-direct-sync",status="delivered",type="task_dispatch"}'),
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_dlq_enqueued_total{reason="TIMEOUT"}') - beforeDlqTimeout,
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_dlq_enqueued_total{reason="EBUSY"}') - beforeDlqEbusy,
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_fast_queue_delivered_total{mode="fast-path-memory"}') - beforeFastMem,
        1
      );
      assert.equal(
        parseMetricValue(after, 'intercom_fast_queue_delivered_total{mode="safe-path-file-mesh"}') - beforeFastDisk,
        1
      );
      assert.equal(parseMetricValue(after, 'intercom_fast_queue_depth'), 1);
    } finally {
      await daemon.stop();
    }
  });

  test('CLI proxy: `intercom compact` updates live daemon compaction counters and `intercom metrics` returns live daemon output', async () => {
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    const port = daemon.port;

    try {
      // Seed an empty mailbox and an orphaned temp file for compaction to reclaim
      const emptyBox = path.join(iso.meshDir, 'inbox', 'ephemeral-empty-box');
      fs.mkdirSync(emptyBox, { recursive: true });
      const orphanTmp = path.join(emptyBox, '.tmp-orphan-1234');
      fs.writeFileSync(orphanTmp, 'x'.repeat(256), 'utf8');
      const oldTime = new Date(Date.now() - 120000);
      fs.utimesSync(orphanTmp, oldTime, oldTime);

      // Send a live message to daemon so daemon has non-zero counters
      await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/intercom/send',
        body: { from: 'cli-test', to: 'cli-live-target', message: 'live counter check' }
      });

      const before = (await httpRequest({ port, reqPath: '/metrics' })).body;
      const beforeCompactionRuns = parseMetricValue(before, 'intercom_compaction_runs_total');
      const beforePrunedDirs = parseMetricValue(before, 'intercom_compaction_pruned_dirs_total');
      const beforeReclaimedBytes = parseMetricValue(before, 'intercom_compaction_reclaimed_bytes_total');

      const cliEnv = { ...iso.env, INTERCOM_PORT: String(port) };

      // Dry-run via CLI should NOT increment compaction counters
      const dryRunRes = await runCli(['compact', '--dry-run', '--temp-ttl=1000'], cliEnv);
      assert.equal(dryRunRes.code, 0, dryRunRes.stderr);
      const afterDryRun = (await httpRequest({ port, reqPath: '/metrics' })).body;
      assert.equal(parseMetricValue(afterDryRun, 'intercom_compaction_runs_total'), beforeCompactionRuns);

      // Real compaction via CLI should route through daemon and increment counters
      const compactRes = await runCli(['compact', '--temp-ttl=1000'], cliEnv);
      assert.equal(compactRes.code, 0, compactRes.stderr);

      const afterCompact = (await httpRequest({ port, reqPath: '/metrics' })).body;
      assert.equal(
        parseMetricValue(afterCompact, 'intercom_compaction_runs_total') - beforeCompactionRuns,
        1,
        'intercom compact against live daemon must increment intercom_compaction_runs_total'
      );
      assert.ok(
        parseMetricValue(afterCompact, 'intercom_compaction_pruned_dirs_total') - beforePrunedDirs >= 1,
        'intercom compact must increment intercom_compaction_pruned_dirs_total'
      );
      assert.ok(
        parseMetricValue(afterCompact, 'intercom_compaction_reclaimed_bytes_total') - beforeReclaimedBytes >= 256,
        'intercom compact must increment intercom_compaction_reclaimed_bytes_total'
      );

      // `intercom metrics` while daemon is active must return live daemon counters
      const cliMetricsOnline = await runCli(['metrics'], cliEnv);
      assert.equal(cliMetricsOnline.code, 0, cliMetricsOnline.stderr);
      assert.ok(
        cliMetricsOnline.stdout.includes('intercom_messages_total{recipient="cli-live-target",status="delivered",type="task_dispatch"} 1'),
        'intercom metrics must proxy live counters from active daemon'
      );
      assert.ok(
        cliMetricsOnline.stdout.includes('intercom_compaction_runs_total '),
        'intercom metrics must include live daemon compaction counters'
      );
    } finally {
      await daemon.stop();
    }

    // After daemon stops, `intercom metrics` must fall back to local filesystem gauges and note offline daemon on stderr
    const offlineEnv = { ...iso.env, INTERCOM_PORT: String(port) };
    const cliMetricsOffline = await runCli(['metrics'], offlineEnv);
    assert.equal(cliMetricsOffline.code, 0, cliMetricsOffline.stderr);
    assert.ok(cliMetricsOffline.stdout.includes('# HELP intercom_mailboxes_total'), 'Offline fallback must emit local Prometheus gauges');
    assert.ok(cliMetricsOffline.stdout.includes('intercom_delivery_latency_ms_bucket{le="+Inf"} 0'));
    assert.ok(
      cliMetricsOffline.stderr.includes('unreachable') || cliMetricsOffline.stderr.includes('unavailable'),
      'Offline fallback must log a diagnostic note on stderr'
    );
  });
});
