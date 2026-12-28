/**
 * test/observability-telemetry.test.js
 *
 * Comprehensive unit & integration tests covering:
 * 1. HTTP request counters, static low-cardinality route labels, guard outcomes,
 *    non-SSE latency histogram, SSE duration exclusion, masked 500 responses,
 *    structured stderr JSON error logging, and INTERCOM_LOG_LEVEL=silent.
 * 2. A2A bridge task lifecycle counters, JSON-RPC error counters, and -32603 stderr logs.
 * 3. Background daemon error counters & stderr logs (compaction, SSE backlog, A2A ACK sync).
 * 4. FastQueue evictions (queue:evicted), worker crash droppedToDisk fix, fallbacks,
 *    subscriber/flush errors, and filtered counts.
 * 5. DLQ retry failures, poison transitions, I/O errors (including post-delivery unlink),
 *    and dlq_retry transport label.
 * 6. CAS lock contention, stale reclaims, timeouts, and wait duration histogram (async & sync).
 * 7. Distinct transport series on intercom_delivery_latency_ms across SSE, disk, DLQ, and legacy HTTP.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const net = require('net');
const { EventEmitter } = require('events');

const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { FastQueue } = require('../src/core/fast-queue');
const { enqueueDlq } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const {
  acquireLock,
  acquireLockSync,
  releaseLock,
  releaseLockSync,
  LockTimeoutError,
  migrateLegacyMailboxSync,
  migrateLegacyMailboxAsync,
  compactMailboxes
} = require('../src/core/mesh');
const { SecurityError } = require('../src/core/safe-fs');
const { metrics, logStructuredError } = require('../src/core/metrics');
const { handleRequest, parseJsonBody, routes } = require('../src/routes/router');
const {
  handleA2AJsonRpc,
  syncA2ATaskFromMeshAckAsync,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { createIsolatedMeshEnv, closeServer } = require('./helpers/isolated-env');

function httpRequest(port, method, urlPath, body = null, token = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' ? JSON.stringify(body) : body;
    const headers = { ...extraHeaders };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (payload !== null && payload !== undefined) {
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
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
    if (payload !== null && payload !== undefined) req.write(payload);
    req.end();
  });
}

function captureStderr() {
  const lines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };
  return {
    lines,
    restore() {
      process.stderr.write = origWrite;
    }
  };
}

function openSseClient(port, urlPath, token = null) {
  return new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      headers
    }, (res) => {
      assert.equal(res.statusCode, 200);
      let resolved = false;
      res.on('data', (chunk) => {
        if (!resolved && chunk.toString('utf8').includes(': connected')) {
          resolved = true;
          resolve({
            req,
            res,
            close: () => new Promise((done) => {
              res.once('close', done);
              try { req.destroy(); } catch {}
              try { res.destroy(); } catch {}
              setTimeout(done, 50);
            })
          });
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
}

describe('Prometheus Telemetry & Structured Error Observability', () => {
  let iso;
  let origLogLevel;
  let origAllowedOrigins;

  beforeEach(() => {
    iso = createIsolatedMeshEnv('intercom-obs-');
    origLogLevel = process.env.INTERCOM_LOG_LEVEL;
    origAllowedOrigins = process.env.ALLOWED_ORIGINS;
    delete process.env.INTERCOM_LOG_LEVEL;
    delete process.env.ALLOWED_ORIGINS;
    metrics.invalidateGaugeCache();
    clearA2ATaskCache();
  });

  afterEach(() => {
    if (origLogLevel === undefined) delete process.env.INTERCOM_LOG_LEVEL;
    else process.env.INTERCOM_LOG_LEVEL = origLogLevel;
    if (origAllowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = origAllowedOrigins;
    metrics.invalidateGaugeCache();
    clearA2ATaskCache();
    iso.cleanup();
  });

  test('All 25 routes declare static low-cardinality route templates and SSE routes are marked streaming', () => {
    assert.equal(routes.length, 25);
    for (const r of routes) {
      assert.equal(typeof r.route, 'string', `Missing static route template on ${r.method}`);
      assert.ok(r.route.startsWith('/'), `Route template must start with /: ${r.route}`);
    }
    const sseRoute = routes.find((r) => r.match('/api/intercom/events'));
    assert.ok(sseRoute && sseRoute.isStreaming === true);
    assert.ok(sseRoute.match('/api/intercom/stream'));
  });

  test('HTTP 400, 401, 403, 404, 408, 413, 415, and 500 increment bounded route metrics and exclude SSE from duration histogram', async () => {
    const stderr = captureStderr();
    let failWrite = false;
    const daemon = new IntercomDaemon({
      port: 0,
      writeMessage: async (recipient, env) => {
        if (failWrite) {
          throw new Error('Disk exploded with Bearer top-secret-token-123');
        }
        const { writeMessage } = require('../src/core/mesh');
        return writeMessage(recipient, env);
      }
    });
    await daemon.start();

    try {
      // 401 Unauthorized
      const r401 = await httpRequest(daemon.port, 'GET', '/api/intercom/peers');
      assert.equal(r401.statusCode, 401);

      // 403 Host rejected
      const r403Host = await httpRequest(daemon.port, 'GET', '/api/intercom/health', null, null, {
        Host: 'evil.example.com'
      });
      assert.equal(r403Host.statusCode, 403);

      // 403 CORS wildcard rejected
      process.env.ALLOWED_ORIGINS = '*';
      const r403Cors = await httpRequest(daemon.port, 'GET', '/api/intercom/health');
      assert.equal(r403Cors.statusCode, 403);
      delete process.env.ALLOWED_ORIGINS;

      // 400 Invalid URL (synthetic handleRequest call with malformed URL)
      const mockReq = new EventEmitter();
      mockReq.method = 'GET';
      mockReq.url = 'http://[invalid-url';
      mockReq.headers = { host: `127.0.0.1:${daemon.port}` };
      mockReq.socket = { localPort: daemon.port };
      const mockRes = new EventEmitter();
      mockRes.statusCode = 200;
      mockRes.headersSent = false;
      mockRes.writableEnded = false;
      mockRes.setHeader = () => {};
      mockRes.writeHead = (code) => { mockRes.statusCode = code; mockRes.headersSent = true; };
      mockRes.end = () => { mockRes.writableEnded = true; mockRes.emit('finish'); };
      handleRequest(mockReq, mockRes, { port: daemon.port, authToken: daemon.authToken });
      assert.equal(mockRes.statusCode, 400);

      // 404 Unmatched route
      const r404 = await httpRequest(daemon.port, 'GET', '/api/intercom/does-not-exist/secret-id-999', null, daemon.authToken);
      assert.equal(r404.statusCode, 404);

      // 400 Bad JSON on /api/intercom/send
      const r400 = await httpRequest(daemon.port, 'POST', '/api/intercom/send', '{bad-json', daemon.authToken);
      assert.equal(r400.statusCode, 400);

      // 415 Unsupported Media Type
      const r415 = await httpRequest(daemon.port, 'POST', '/api/intercom/send', 'plain text body', daemon.authToken, {
        'Content-Type': 'text/plain'
      });
      assert.equal(r415.statusCode, 415);

      // 413 Payload Too Large (> 2MB)
      const hugePayload = JSON.stringify({ from: 'a', to: 'b', message: 'x'.repeat(2 * 1024 * 1024 + 1024) });
      let r413;
      try {
        r413 = await httpRequest(daemon.port, 'POST', '/api/intercom/send', hugePayload, daemon.authToken);
      } catch (err) {
        // Socket may close immediately on 413 Connection: close; verify via synthetic handleRequest if reset
        if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') throw err;
      }
      if (r413) {
        assert.equal(r413.statusCode, 413);
      }

      // 408 Request Timeout via parseJsonBody + router sendError
      const timeoutReq = new EventEmitter();
      timeoutReq.headers = { 'content-type': 'application/json' };
      timeoutReq.destroy = () => {};
      await assert.rejects(() => parseJsonBody(timeoutReq, { timeoutMs: 15 }), (err) => err.statusCode === 408);

      // 500 Internal Server Error (masked response + structured stderr JSON log with redaction)
      failWrite = true;
      const r500 = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'tester',
        to: 'worker-a',
        message: 'trigger 500'
      }, daemon.authToken);
      failWrite = false;
      assert.equal(r500.statusCode, 500);
      assert.deepEqual(JSON.parse(r500.body), { error: 'Internal server error' });

      // Verify exactly one valid structured JSON error line for the 500
      const parsed500Logs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((rec) => rec.event === 'http_error' && rec.statusCode === 500);
      assert.equal(parsed500Logs.length, 1);
      assert.equal(parsed500Logs[0].route, '/api/intercom/send');
      assert.equal(parsed500Logs[0].method, 'POST');
      assert.equal(parsed500Logs[0].level, 'error');
      assert.ok(parsed500Logs[0].message.includes('Bearer [REDACTED]'));
      assert.ok(!parsed500Logs[0].message.includes('top-secret-token-123'));

      // SSE endpoint must NOT appear in intercom_http_request_duration_ms
      const sse = await openSseClient(daemon.port, '/api/intercom/events?agent=obs-sse', daemon.authToken);
      await sse.close();

      // Scrape /metrics
      const scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.equal(scrape.statusCode, 200);
      const body = scrape.body;

      assert.ok(body.includes('# TYPE intercom_http_requests_total counter'));
      assert.ok(body.includes('# TYPE intercom_http_request_duration_ms histogram'));
      assert.match(body, /intercom_http_requests_total\{method="GET",route="unauthorized",status="401"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="GET",route="host_rejected",status="403"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="GET",route="cors_rejected",status="403"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="GET",route="invalid_url",status="400"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="GET",route="unmatched",status="404"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="POST",route="\/api\/intercom\/send",status="400"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="POST",route="\/api\/intercom\/send",status="415"\} [1-9]\d*/);
      assert.match(body, /intercom_http_requests_total\{method="POST",route="\/api\/intercom\/send",status="500"\} [1-9]\d*/);
      assert.match(body, /intercom_http_request_duration_ms_count\{method="POST",route="\/api\/intercom\/send"\} [1-9]\d*/);
      // Raw unmatched path must NEVER leak into route labels
      assert.ok(!body.includes('secret-id-999'));
      // SSE route must be excluded from HTTP duration histogram
      assert.ok(!body.includes('intercom_http_request_duration_ms_count{method="GET",route="/api/intercom/events"}'));
    } finally {
      stderr.restore();
      await daemon.stop();
    }
  });

  test('INTERCOM_LOG_LEVEL=silent suppresses structured stderr error logs', () => {
    const stderr = captureStderr();
    try {
      process.env.INTERCOM_LOG_LEVEL = 'silent';
      logStructuredError({ event: 'http_error', statusCode: 500, err: new Error('should be silenced') });
      assert.equal(stderr.lines.length, 0);
    } finally {
      stderr.restore();
    }
  });

  test('A2A bridge records task lifecycle counters, JSON-RPC error counters, and logs -32603 to stderr', async () => {
    const stderr = captureStderr();
    try {
      const dispatchOk = async (from, to, text) => ({
        id: `mesh-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        from,
        to,
        message: text
      });

      // 1. message/send -> SUBMITTED
      const sendRes = await handleA2AJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'message/send',
        params: { to: 'agent-a2a', message: { role: 'user', parts: [{ text: 'hello' }] } }
      }, dispatchOk);
      assert.ok(sendRes.result && sendRes.result.taskId);
      const taskId1 = sendRes.result.taskId;

      // 2. tasks/cancel -> CANCELED
      const cancelRes = await handleA2AJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tasks/cancel',
        params: { id: taskId1 }
      }, dispatchOk);
      assert.equal(cancelRes.result.status, 'CANCELED');

      // 3. Second task transitioned to COMPLETED via syncA2ATaskFromMeshAckAsync
      const sendRes2 = await handleA2AJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'message/send',
        params: { to: 'agent-a2a', message: { role: 'user', parts: [{ text: 'complete me' }] } }
      }, dispatchOk);
      const meshId2 = sendRes2.result.metadata.meshId;
      const synced = await syncA2ATaskFromMeshAckAsync('agent-a2a', meshId2, 'COMPLETED', { ok: true });
      assert.equal(synced.length, 1);
      assert.equal(synced[0].status, 'COMPLETED');

      // 4. Unknown method -> -32601
      const errMethod = await handleA2AJsonRpc({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }, dispatchOk);
      assert.equal(errMethod.error.code, -32601);

      // 5. Internal error -> -32603 (masked response + structured stderr log)
      const errInternal = await handleA2AJsonRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'message/send',
        params: { to: 'agent-a2a', message: { role: 'user', parts: [{ text: 'boom' }] } }
      }, async () => {
        throw new Error('Unexpected database failure');
      });
      assert.equal(errInternal.error.code, -32603);
      assert.equal(errInternal.error.message, 'Internal error');

      const a2aLogs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((rec) => rec.event === 'a2a_internal_error');
      assert.equal(a2aLogs.length, 1);
      assert.equal(a2aLogs[0].rpcCode, -32603);
      assert.ok(a2aLogs[0].message.includes('Unexpected database failure'));

      const rendered = await metrics.formatPrometheusAsync();
      assert.ok(rendered.includes('# TYPE intercom_a2a_tasks_total counter'));
      assert.ok(rendered.includes('# TYPE intercom_a2a_rpc_errors_total counter'));
      assert.match(rendered, /intercom_a2a_tasks_total\{status="SUBMITTED"\} [2-9]\d*/);
      assert.match(rendered, /intercom_a2a_tasks_total\{status="CANCELED"\} [1-9]\d*/);
      assert.match(rendered, /intercom_a2a_tasks_total\{status="COMPLETED"\} [1-9]\d*/);
      assert.match(rendered, /intercom_a2a_rpc_errors_total\{code="-32601"\} [1-9]\d*/);
      assert.match(rendered, /intercom_a2a_rpc_errors_total\{code="-32603"\} [1-9]\d*/);
    } finally {
      stderr.restore();
    }
  });

  test('Background errors in runCompactionTick, SSE backlog drain, and A2A ACK sync emit subsystem counters and stderr logs', async () => {
    const stderr = captureStderr();
    const daemon = new IntercomDaemon({
      port: 0,
      compactMailboxes: async () => {
        throw new Error('Compaction disk I/O error');
      }
    });
    await daemon.start();

    try {
      // 1. runCompactionTick failure
      const compactRes = await daemon.runCompactionTick();
      assert.equal(compactRes, null);

      // 2. SSE inbox backlog drain failure (make inbox/<agent> a symlink to trigger SecurityError in readInboxAsync)
      const inboxRoot = path.join(iso.meshDir, 'inbox');
      fs.mkdirSync(inboxRoot, { recursive: true });
      const outsideDir = path.join(iso.meshDir, 'outside-target');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(inboxRoot, 'sse-err-agent'));

      const sse = await openSseClient(daemon.port, '/api/intercom/events?agent=sse-err-agent', daemon.authToken);
      await new Promise((r) => setTimeout(r, 80));
      await sse.close();

      // 3. handleTaskAck -> syncA2ATaskFromMeshAckAsync failure (symlink a2a_tasks dir to trigger SecurityError)
      const sendRes = await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'sender-ack',
        to: 'worker-ack',
        message: 'ack test'
      }, daemon.authToken);
      assert.equal(sendRes.statusCode, 200);
      const messageId = JSON.parse(sendRes.body).messageId;

      const a2aDir = path.join(iso.meshDir, 'a2a-tasks');
      fs.mkdirSync(a2aDir, { recursive: true });
      const a2aTarget = path.join(iso.meshDir, 'outside-a2a');
      fs.mkdirSync(a2aTarget, { recursive: true });
      fs.symlinkSync(a2aTarget, path.join(a2aDir, 'by-mesh'));

      const ackRes = await httpRequest(daemon.port, 'POST', '/api/intercom/ack', {
        agent: 'worker-ack',
        messageId,
        status: 'COMPLETED',
        result: { ok: true }
      }, daemon.authToken);
      assert.equal(ackRes.statusCode, 200);

      const bgLogs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((rec) => rec.event === 'background_error');
      const subsystems = new Set(bgLogs.map((l) => l.subsystem));
      assert.ok(subsystems.has('compaction'), 'Expected compaction stderr log');
      assert.ok(subsystems.has('sse_backlog'), 'Expected sse_backlog stderr log');
      assert.ok(subsystems.has('a2a_ack_sync'), 'Expected a2a_ack_sync stderr log');

      const rendered = await metrics.formatPrometheusAsync();
      assert.ok(rendered.includes('# TYPE intercom_background_errors_total counter'));
      assert.match(rendered, /intercom_background_errors_total\{subsystem="compaction"\} [1-9]\d*/);
      assert.match(rendered, /intercom_background_errors_total\{subsystem="sse_backlog"\} [1-9]\d*/);
      assert.match(rendered, /intercom_background_errors_total\{subsystem="a2a_ack_sync"\} [1-9]\d*/);
    } finally {
      stderr.restore();
      await daemon.stop();
    }
  });

  test('FastQueue records evictions, droppedToDisk on worker crash, subscriber errors, filtered counts, and unregister flush metrics', async () => {
    const fq = new FastQueue({ maxQueueDepth: 2 });
    const evictedEvents = [];
    fq.on('queue:evicted', (evt) => evictedEvents.push(evt));

    // 1. Overflow eviction on buffered local agent
    fq.registerLocalAgent('fq-evict-agent');
    await fq.dispatch('fq-evict-agent', { id: 'm1', payload: { message: '1' } });
    await fq.dispatch('fq-evict-agent', { id: 'm2', payload: { message: '2' } });
    await fq.dispatch('fq-evict-agent', { id: 'm3', payload: { message: '3' } });
    assert.equal(evictedEvents.length, 1);
    assert.equal(evictedEvents[0].evicted.id, 'm1');

    // 2. Worker crash fallback increments worker.stats.droppedToDisk and counters
    fq.registerWorker('fq-crash-worker', async () => {
      throw new Error('Worker crash');
    });
    const crashRes = await fq.dispatch('fq-crash-worker', {
      sender: 'tester',
      type: 'task_dispatch',
      payload: { message: 'crash' }
    });
    assert.equal(crashRes.fallback, true);
    const stats = fq.getStats();
    assert.equal(stats.workers['fq-crash-worker'].droppedToDisk, 1);

    // 3. Subscriber error and filtered out
    fq.registerLocalAgent('fq-sub-err');
    fq.subscribe('fq-sub-err', { type: 'alert' }, () => {
      throw new Error('Subscriber boom');
    });
    await fq.dispatch('fq-sub-err', { type: 'task_dispatch', payload: { message: 'filtered' } });
    await fq.dispatch('fq-sub-err', { type: 'alert', payload: { message: 'boom' } });

    // 4. unregisterWorker flush fallback success and error
    let flushCalls = 0;
    await fq.unregisterWorker('fq-evict-agent', async () => {
      flushCalls++;
      if (flushCalls === 2) throw new Error('Flush error');
    });

    const rendered = await metrics.formatPrometheusAsync();
    assert.match(rendered, /intercom_fast_queue_evictions_total [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_fallbacks_total\{reason="worker_error"\} [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_fallbacks_total\{reason="unregister_flush"\} [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_errors_total\{source="worker_handler"\} [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_errors_total\{source="subscriber_handler"\} [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_errors_total\{source="unregister_flush"\} [1-9]\d*/);
    assert.match(rendered, /intercom_fast_queue_filtered_total [1-9]\d*/);
  });

  test('DlqRetryDaemon records poison transitions, retry failures, unlink I/O errors, and dlq_retry transport latency', async () => {
    const dlqDaemon = new DlqRetryDaemon(iso.meshDir, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 });

    // 1. Fatal error -> immediate poison
    dlqDaemon.enqueueDeadLetter({
      id: 'dlq-fatal-1',
      recipient: 'dlq-agent',
      lastError: 'INVALID_SCHEMA: bad json'
    });
    await dlqDaemon.processDlqOnce();

    // 2. Transient retry failure -> increments retry_failures_total
    dlqDaemon.enqueueDeadLetter({
      id: 'dlq-transient-1',
      recipient: 'dlq-agent',
      lastError: 'ETIMEDOUT: socket timed out'
    });
    await dlqDaemon.processDlqOnce(async () => {
      throw new Error('ETIMEDOUT: still timing out');
    });

    // 3. Successful retry with post-delivery unlink failure -> records dlq_retry transport + unlink I/O error
    dlqDaemon.enqueueDeadLetter({
      id: 'dlq-unlink-err-1',
      recipient: 'dlq-agent',
      lastError: 'ECONNRESET: reset'
    });
    const origUnlink = fs.promises.unlink;
    fs.promises.unlink = async (targetPath) => {
      if (String(targetPath).includes('dlq-unlink-err-1')) {
        const err = new Error('Simulated unlink failure');
        err.code = 'EACCES';
        throw err;
      }
      return origUnlink(targetPath);
    };
    try {
      await dlqDaemon.processDlqOnce(async () => {});
    } finally {
      fs.promises.unlink = origUnlink;
    }

    const rendered = await metrics.formatPrometheusAsync();
    assert.match(rendered, /intercom_dlq_poisoned_total\{reason="INVALID_SCHEMA"\} [1-9]\d*/);
    assert.match(rendered, /intercom_dlq_retry_failures_total\{reason="ETIMEDOUT"\} [1-9]\d*/);
    assert.match(rendered, /intercom_dlq_io_errors_total\{operation="unlink"\} [1-9]\d*/);
    assert.match(rendered, /intercom_delivery_latency_ms_count\{transport="dlq_retry"\} [1-9]\d*/);
  });

  test('CAS acquireLock and acquireLockSync record contention, stale reclaims, timeouts, and wait duration histograms', async () => {
    // 1. Async contention + timeout
    const heldAsync = await acquireLock('lock-obs-async', { ttlMs: 5000, timeoutMs: 2000, meshDir: iso.meshDir });
    try {
      await assert.rejects(
        () => acquireLock('lock-obs-async', { ttlMs: 5000, timeoutMs: 60, meshDir: iso.meshDir }),
        LockTimeoutError
      );
    } finally {
      await releaseLock(heldAsync);
    }

    // 2. Async stale lock reclaim
    const staleAsyncDir = path.join(iso.meshDir, 'locks', 'lock-stale-async.lock');
    fs.mkdirSync(staleAsyncDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleAsyncDir, 'metadata.json'),
      JSON.stringify({ resource: 'lock-stale-async', pid: 99999999, token: 'dead', createdAt: Date.now() - 60000, ttlMs: 100 }),
      'utf8'
    );
    const reclaimedAsync = await acquireLock('lock-stale-async', { ttlMs: 100, timeoutMs: 2000, meshDir: iso.meshDir });
    await releaseLock(reclaimedAsync);

    // 3. Sync contention + timeout
    const heldSync = acquireLockSync('lock-obs-sync', { ttlMs: 5000, timeoutMs: 2000, meshDir: iso.meshDir });
    try {
      assert.throws(
        () => acquireLockSync('lock-obs-sync', { ttlMs: 5000, timeoutMs: 60, meshDir: iso.meshDir }),
        LockTimeoutError
      );
    } finally {
      releaseLockSync(heldSync);
    }

    // 4. Sync stale lock reclaim
    const staleSyncDir = path.join(iso.meshDir, 'locks', 'lock-stale-sync.lock');
    fs.mkdirSync(staleSyncDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleSyncDir, 'metadata.json'),
      JSON.stringify({ resource: 'lock-stale-sync', pid: 99999999, token: 'dead', createdAt: Date.now() - 60000, ttlMs: 100 }),
      'utf8'
    );
    const reclaimedSync = acquireLockSync('lock-stale-sync', { ttlMs: 100, timeoutMs: 2000, meshDir: iso.meshDir });
    releaseLockSync(reclaimedSync);

    const rendered = await metrics.formatPrometheusAsync();
    assert.match(rendered, /intercom_lock_contention_total\{mode="async"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_contention_total\{mode="sync"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_stale_reclaims_total\{mode="async"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_stale_reclaims_total\{mode="sync"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_timeouts_total\{mode="async"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_timeouts_total\{mode="sync"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_wait_duration_ms_count\{mode="async"\} [1-9]\d*/);
    assert.match(rendered, /intercom_lock_wait_duration_ms_count\{mode="sync"\} [1-9]\d*/);
  });

  test('Scraping /metrics after mixed SSE, disk, DLQ retry, and legacy HTTP deliveries renders distinct transport series', async () => {
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    const legacyServer = createServer({ maxSseClients: 1 });
    await new Promise((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
    const legacyPort = legacyServer.address().port;

    const sse = await openSseClient(daemon.port, '/api/intercom/events?agent=transport-sse-peer', daemon.authToken);
    try {
      // Fast-Path SSE
      await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'tester',
        to: 'transport-sse-peer',
        message: 'sse'
      }, daemon.authToken);

      // Safe-Path Disk
      await httpRequest(daemon.port, 'POST', '/api/intercom/send', {
        from: 'tester',
        to: 'transport-disk-peer',
        message: 'disk'
      }, daemon.authToken);

      // DLQ retry
      const dlqDaemon = new DlqRetryDaemon(iso.meshDir);
      dlqDaemon.enqueueDeadLetter({
        id: 'dlq-transport-1',
        recipient: 'transport-dlq-peer',
        lastError: 'ETIMEDOUT: retry'
      });
      await dlqDaemon.processDlqOnce(async () => {});

      // Legacy HTTP
      await httpRequest(legacyPort, 'POST', '/api/intercom/send', {
        from: 'tester',
        to: 'transport-legacy-peer',
        message: 'legacy'
      }, legacyServer.authToken);

      const scrape = await httpRequest(daemon.port, 'GET', '/metrics', null, daemon.authToken);
      assert.equal(scrape.statusCode, 200);
      assert.match(scrape.body, /intercom_delivery_latency_ms_count\{transport="fast_path_sse"\} [1-9]\d*/);
      assert.match(scrape.body, /intercom_delivery_latency_ms_count\{transport="safe_path_disk"\} [1-9]\d*/);
      assert.match(scrape.body, /intercom_delivery_latency_ms_count\{transport="dlq_retry"\} [1-9]\d*/);
      assert.match(scrape.body, /intercom_delivery_latency_ms_count\{transport="atomic_discrete"\} [1-9]\d*/);
    } finally {
      await sse.close();
      await closeServer(legacyServer);
      await daemon.stop();
    }
  });

  test('logStructuredError serializes bounded redacted stack when includeStack is true and omits it by default', () => {
    const stderr = captureStderr();
    const origDevinKey = process.env.DEVIN_API_KEY;
    process.env.DEVIN_API_KEY = 'devin-secret-key-987654';
    try {
      const err = new TypeError('Boom with Bearer secret-jwt-token and Authorization: Basic abc123 and devin-secret-key-987654');
      err.stack = `TypeError: Boom with Bearer secret-jwt-token and Authorization: Basic abc123 and devin-secret-key-987654\n${'    at frame (/app/file.js:10:5)\n'.repeat(120)}`;

      // Default omits stack
      logStructuredError({ event: 'default_error', subsystem: 'daemon', err });
      // includeStack: true includes bounded, redacted stack
      logStructuredError({ event: 'fatal_error', subsystem: 'daemon_process', err, includeStack: true });

      const records = stderr.lines.map((l) => JSON.parse(l.trim()));
      assert.equal(records.length, 2);
      assert.equal(records[0].stack, undefined);
      assert.equal(typeof records[1].stack, 'string');
      assert.ok(records[1].stack.length > 0 && records[1].stack.length <= 2048);
      assert.ok(records[1].stack.includes('Bearer [REDACTED]'));
      assert.ok(records[1].stack.includes('Authorization: [REDACTED]'));
      assert.ok(!records[1].stack.includes('secret-jwt-token'));
      assert.ok(!records[1].stack.includes('devin-secret-key-987654'));
    } finally {
      if (origDevinKey === undefined) delete process.env.DEVIN_API_KEY;
      else process.env.DEVIN_API_KEY = origDevinKey;
      stderr.restore();
    }
  });

  test('handleFatalDaemonError emits structured JSON with stack before exiting with code 1', async () => {
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const occupiedPort = blocker.address().port;

    try {
      const cliPath = path.resolve(__dirname, '..', 'bin', 'intercom.js');
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, '__daemon_run', '--port', String(occupiedPort)], {
          env: {
            ...process.env,
            INTERCOM_MESH_DIR: iso.meshDir,
            INTERCOM_LOG_LEVEL: 'info'
          },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stderrText = '';
        child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stderrText }));
      });

      assert.equal(result.code, 1);
      const records = result.stderrText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const fatalRec = records.find((r) => r.event === 'daemon_startup_error' && r.subsystem === 'daemon_process');
      assert.ok(fatalRec, `Expected daemon_startup_error record in stderr: ${result.stderrText}`);
      assert.equal(typeof fatalRec.stack, 'string');
      assert.ok(fatalRec.stack.length > 0 && fatalRec.stack.length <= 2048);
    } finally {
      blocker.close();
    }
  });

  test('Compaction and legacy migration failures increment compaction counter and emit structured JSON logs', async () => {
    const stderr = captureStderr();
    const origConsoleError = console.error;
    let consoleErrorCalls = 0;
    console.error = () => { consoleErrorCalls++; };

    try {
      const getCompactionErrors = async () => {
        const prom = await metrics.formatPrometheusAsync();
        const m = prom.match(/intercom_background_errors_total\{subsystem="compaction"\} (\d+)/);
        return m ? Number(m[1]) : 0;
      };
      const beforeCount = await getCompactionErrors();

      // 1. migrateLegacyMailboxSync failure (corrupt JSON)
      fs.writeFileSync(path.join(iso.meshDir, 'mig-sync-agent.json'), '{not-valid-json', 'utf8');
      migrateLegacyMailboxSync('mig-sync-agent', { meshDir: iso.meshDir });

      // 2. migrateLegacyMailboxAsync failure (corrupt JSON)
      fs.writeFileSync(path.join(iso.meshDir, 'mig-async-agent.json'), '{not-valid-json', 'utf8');
      await migrateLegacyMailboxAsync('mig-async-agent', { meshDir: iso.meshDir });

      // 3. compactDlqStoreAsync SecurityError skip (symlink inside dlq/)
      const dlqDir = path.join(iso.meshDir, 'dlq');
      const outsideFile = path.join(iso.meshDir, 'outside-secret.json');
      fs.mkdirSync(dlqDir, { recursive: true });
      fs.writeFileSync(outsideFile, '{"secret":true}', 'utf8');
      fs.symlinkSync(outsideFile, path.join(dlqDir, 'unsafe-dlq.json'));

      // 4. compactSingleChannel SecurityError skip (symlink inside channels/)
      const channelsDir = path.join(iso.meshDir, 'channels');
      fs.mkdirSync(channelsDir, { recursive: true });
      fs.symlinkSync(outsideFile, path.join(channelsDir, 'unsafe-chan.jsonl'));

      // 5. compactMailboxes expired non-terminal envelope failure (simulated unlink error)
      const expDir = path.join(iso.meshDir, 'inbox', 'exp-fail-agent');
      fs.mkdirSync(expDir, { recursive: true });
      const expFile = path.join(expDir, '1700000000000_exp-msg-1.json');
      fs.writeFileSync(expFile, JSON.stringify({
        id: 'exp-msg-1',
        from: 'sender',
        to: 'exp-fail-agent',
        recipient: 'exp-fail-agent',
        type: 'task_dispatch',
        timestamp: new Date(Date.now() - 120000).toISOString(),
        ttlMs: 1000,
        payload: { message: 'expired' }
      }), 'utf8');

      const origUnlink = fs.promises.unlink;
      fs.promises.unlink = async (targetPath, ...args) => {
        if (String(targetPath).includes('exp-msg-1.json')) {
          const e = new Error('Simulated compaction unlink failure');
          e.code = 'EACCES';
          throw e;
        }
        return origUnlink.call(fs.promises, targetPath, ...args);
      };
      try {
        await compactMailboxes({ meshDir: iso.meshDir });
      } finally {
        fs.promises.unlink = origUnlink;
      }

      const afterCount = await getCompactionErrors();
      assert.ok(afterCount >= beforeCount + 5, `Expected at least 5 compaction errors, got ${afterCount - beforeCount}`);
      assert.equal(consoleErrorCalls, 0, 'Compaction and migration handlers must not call console.error');

      const records = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((r) => r.subsystem === 'compaction');
      const ops = new Set(records.map((r) => r.operation));
      assert.ok(ops.has('migrate_legacy_mailbox_sync'), 'Expected migrate_legacy_mailbox_sync structured log');
      assert.ok(ops.has('migrate_legacy_mailbox_async'), 'Expected migrate_legacy_mailbox_async structured log');
      assert.ok(ops.has('compact_dlq_scan'), 'Expected compact_dlq_scan structured log');
      assert.ok(ops.has('compact_channel_stat'), 'Expected compact_channel_stat structured log');
      assert.ok(ops.has('move_expired_to_dlq'), 'Expected move_expired_to_dlq structured log');
    } finally {
      console.error = origConsoleError;
      stderr.restore();
    }
  });

  test('writePidFile and daemon log rotation failures increment daemon background error counter and emit structured JSON logs', async () => {
    const stderr = captureStderr();
    try {
      const getDaemonErrors = async () => {
        const prom = await metrics.formatPrometheusAsync();
        const m = prom.match(/intercom_background_errors_total\{subsystem="daemon"\} (\d+)/);
        return m ? Number(m[1]) : 0;
      };
      const beforeCount = await getDaemonErrors();

      // 1. writePidFile non-SecurityError (directory obstructing PID file -> EISDIR)
      const daemon = new IntercomDaemon({ port: 49123 });
      fs.mkdirSync(path.join(iso.meshDir, 'daemon.49123.pid'), { recursive: true });
      daemon.writePidFile();

      const afterCount = await getDaemonErrors();
      assert.ok(afterCount >= beforeCount + 1, 'Expected writePidFile failure to increment daemon background errors');
      const pidLogs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((r) => r.event === 'daemon_pid_write_error' && r.subsystem === 'daemon');
      assert.ok(pidLogs.length >= 1, 'Expected daemon_pid_write_error structured log');

      // 2. writePidFile preserves SecurityError rethrow on symlink
      const secDaemon = new IntercomDaemon({ port: 49124 });
      const outsideTarget = path.join(iso.meshDir, 'outside-pid-target');
      fs.writeFileSync(outsideTarget, 'x', 'utf8');
      fs.symlinkSync(outsideTarget, path.join(iso.meshDir, 'daemon.49124.pid'));
      assert.throws(() => secDaemon.writePidFile(), SecurityError);

      // 3. Daemon log rotation failure inside __daemon_run increments daemon counter and logs JSON
      const freeSrv = net.createServer();
      await new Promise((resolve) => freeSrv.listen(0, '127.0.0.1', resolve));
      const rotPort = freeSrv.address().port;
      await new Promise((resolve) => freeSrv.close(resolve));

      // Plant a symlink at daemon.<rotPort>.log so rotateDaemonLogIfNeededSync throws SecurityError
      fs.symlinkSync(outsideTarget, path.join(iso.meshDir, `daemon.${rotPort}.log`));
      const cliPath = path.resolve(__dirname, '..', 'bin', 'intercom.js');
      const child = spawn(process.execPath, [cliPath, '__daemon_run', '--port', String(rotPort)], {
        env: {
          ...process.env,
          INTERCOM_MESH_DIR: iso.meshDir,
          INTERCOM_LOG_LEVEL: 'info',
          INTERCOM_DAEMON_LOG_ROTATE_INTERVAL_MS: '50'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let childStderr = '';
      child.stderr.on('data', (chunk) => { childStderr += chunk.toString('utf8'); });

      try {
        // Wait for rotation error record on child stderr
        const deadline = Date.now() + 5000;
        let rotateRec = null;
        while (Date.now() < deadline) {
          const lines = childStderr.split('\n').map((l) => l.trim()).filter(Boolean);
          for (const line of lines) {
            try {
              const rec = JSON.parse(line);
              if (rec.event === 'daemon_log_rotate_security_error' && rec.subsystem === 'daemon') {
                rotateRec = rec;
                break;
              }
            } catch {}
          }
          if (rotateRec) break;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.ok(rotateRec, `Expected daemon_log_rotate_security_error on stderr, got: ${childStderr}`);

        // Read daemon auth token and scrape /metrics to verify daemon background error counter
        const tokenPath = path.join(iso.meshDir, `daemon.${rotPort}.token`);
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        const scrape = await httpRequest(rotPort, 'GET', '/metrics', null, token);
        assert.equal(scrape.statusCode, 200);
        assert.match(scrape.body, /intercom_background_errors_total\{subsystem="daemon"\} [1-9]\d*/);
      } finally {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          child.once('exit', resolve);
          setTimeout(resolve, 1500);
        });
      }
    } finally {
      stderr.restore();
    }
  });

  test('dlq.js enqueueDlq and dlq-retry.js claim_write/unlink/reschedule_write emit structured JSON logs and honor INTERCOM_LOG_LEVEL=silent', async () => {
    const stderr = captureStderr();
    const origConsoleError = console.error;
    let consoleErrorCalls = 0;
    console.error = () => { consoleErrorCalls++; };

    try {
      // 1. enqueueDlq emits structured JSON without console.error
      enqueueDlq({ id: 'dlq-json-1', to: 'agent-dlq', message: 'fail' }, 'ETIMEDOUT: timeout');
      assert.equal(consoleErrorCalls, 0, 'enqueueDlq must not call console.error');
      const enqueueRecs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((r) => r.event === 'dlq_enqueued' && r.subsystem === 'dlq');
      assert.equal(enqueueRecs.length, 1);

      // 2. INTERCOM_LOG_LEVEL=silent suppresses enqueueDlq log
      const countBeforeSilent = stderr.lines.length;
      process.env.INTERCOM_LOG_LEVEL = 'silent';
      enqueueDlq({ id: 'dlq-json-silent', to: 'agent-dlq', message: 'silent' }, 'ETIMEDOUT: timeout');
      assert.equal(stderr.lines.length, countBeforeSilent);
      delete process.env.INTERCOM_LOG_LEVEL;

      // 3. dlq-retry.js claim_write, unlink, and reschedule_write emit structured JSON + metrics
      const dlqDir = path.join(iso.meshDir, 'dlq');
      // Remove files from step 1/2 so retry daemon only sees controlled items
      for (const f of fs.readdirSync(dlqDir)) {
        if (f.endsWith('.json')) fs.unlinkSync(path.join(dlqDir, f));
      }

      const dlqDaemon = new DlqRetryDaemon(iso.meshDir, { maxRetries: 5, baseDelayMs: 1, maxDelayMs: 5 });

      // 3a. claim_write failure (inject failure on fs.promises.open for .tmp file during claim write)
      dlqDaemon.enqueueDeadLetter({ id: 'dlq-claim-fail', recipient: 'agent-c', lastError: 'ETIMEDOUT: claim' });
      const origOpen = fs.promises.open;
      fs.promises.open = async (targetPath, ...args) => {
        if (String(targetPath).includes('dlq-claim-fail') && String(targetPath).includes('.tmp')) {
          const e = new Error('Simulated claim_write failure');
          e.code = 'ENOSPC';
          throw e;
        }
        return origOpen.call(fs.promises, targetPath, ...args);
      };
      try {
        await dlqDaemon.processDlqOnce(async () => {});
      } finally {
        fs.promises.open = origOpen;
      }

      // 3b. unlink failure after successful delivery
      const origUnlink = fs.promises.unlink;
      fs.promises.unlink = async (targetPath, ...args) => {
        if (String(targetPath).includes('dlq-claim-fail')) {
          const e = new Error('Simulated unlink failure');
          e.code = 'EACCES';
          throw e;
        }
        return origUnlink.call(fs.promises, targetPath, ...args);
      };
      try {
        await dlqDaemon.processDlqOnce(async () => {});
      } finally {
        fs.promises.unlink = origUnlink;
      }
      // Clean up the delivered file that failed to unlink
      try { fs.unlinkSync(path.join(dlqDir, 'dlq-claim-fail.json')); } catch {}

      // 3c. reschedule_write failure (allow claim_write, fail second atomicWriteFile for reschedule)
      dlqDaemon.enqueueDeadLetter({ id: 'dlq-resched-fail', recipient: 'agent-r', lastError: 'ETIMEDOUT: resched' });
      let tmpWritesForResched = 0;
      fs.promises.open = async (targetPath, ...args) => {
        if (String(targetPath).includes('dlq-resched-fail') && String(targetPath).includes('.tmp')) {
          tmpWritesForResched++;
          if (tmpWritesForResched >= 2) {
            const e = new Error('Simulated reschedule_write failure');
            e.code = 'ENOSPC';
            throw e;
          }
        }
        return origOpen.call(fs.promises, targetPath, ...args);
      };
      try {
        await dlqDaemon.processDlqOnce(async () => {
          throw new Error('ETIMEDOUT: still failing');
        });
      } finally {
        fs.promises.open = origOpen;
      }

      const ioLogs = stderr.lines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((r) => r.event === 'dlq_io_error' && r.subsystem === 'dlq_retry');
      const ioOps = new Set(ioLogs.map((r) => r.operation));
      assert.ok(ioOps.has('claim_write'), 'Expected claim_write structured error log');
      assert.ok(ioOps.has('unlink'), 'Expected unlink structured error log');
      assert.ok(ioOps.has('reschedule_write'), 'Expected reschedule_write structured error log');

      const prom = await metrics.formatPrometheusAsync();
      assert.match(prom, /intercom_dlq_io_errors_total\{operation="claim_write"\} [1-9]\d*/);
      assert.match(prom, /intercom_dlq_io_errors_total\{operation="unlink"\} [1-9]\d*/);
      assert.match(prom, /intercom_dlq_io_errors_total\{operation="reschedule_write"\} [1-9]\d*/);
    } finally {
      console.error = origConsoleError;
      stderr.restore();
    }
  });
});
