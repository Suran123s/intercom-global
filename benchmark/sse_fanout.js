#!/usr/bin/env node
/**
 * benchmark/sse_fanout.js
 *
 * Zero-dependency Fast-Path SSE fanout latency & throughput benchmark.
 * Starts an isolated IntercomDaemon on 127.0.0.1:0, connects concurrent SSE
 * clients to /api/intercom/events?agent=..., sends direct (/api/intercom/send)
 * and broadcast (/api/intercom/broadcast) bursts, computes p50/p95/p99 latency
 * (in ms) and throughput, and prints both human-readable and machine-readable
 * JSON summary output.
 */

const http = require('http');
const { performance } = require('perf_hooks');
const { createIsolatedMeshEnv } = require('../test/helpers/isolated-env');
const { IntercomDaemon } = require('../src/core/daemon');

// Calibrated from test/perf/latency-regressions.test.js (SSE_P95_TARGET_MS = 25)
// and steady-state runs with CI-safe headroom for shared runner scheduling spikes.
const SSE_P95_TARGET_MS = 25;

function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(String(val ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parsePositiveNumber(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function resolveThresholds(overrides = {}, env = process.env) {
  const isCI = Boolean(env.CI || env.NODE_V8_COVERAGE);
  return {
    maxDirectP95Ms: parsePositiveNumber(
      overrides.maxDirectP95Ms ?? env.SSE_MAX_DIRECT_P95_MS,
      isCI ? SSE_P95_TARGET_MS * 3 : SSE_P95_TARGET_MS * 2
    ),
    maxBroadcastP95Ms: parsePositiveNumber(
      overrides.maxBroadcastP95Ms ?? env.SSE_MAX_BROADCAST_P95_MS,
      isCI ? SSE_P95_TARGET_MS * 4 : SSE_P95_TARGET_MS * 3
    ),
    maxOverallP95Ms: parsePositiveNumber(
      overrides.maxOverallP95Ms ?? env.SSE_MAX_OVERALL_P95_MS,
      isCI ? SSE_P95_TARGET_MS * 4 : SSE_P95_TARGET_MS * 3
    ),
    minDirectDeliveriesPerSec: parsePositiveNumber(
      overrides.minDirectDeliveriesPerSec ?? env.SSE_MIN_DIRECT_DPS,
      isCI ? 30 : 50
    ),
    minOverallDeliveriesPerSec: parsePositiveNumber(
      overrides.minOverallDeliveriesPerSec ?? env.SSE_MIN_OVERALL_DPS,
      isCI ? 50 : 100
    )
  };
}

function evaluateThresholds(summary, thresholds) {
  const violations = [];
  if (summary.direct.p95Ms > thresholds.maxDirectP95Ms) {
    violations.push(
      `direct.p95Ms (${summary.direct.p95Ms}ms) exceeded maxDirectP95Ms (${thresholds.maxDirectP95Ms}ms)`
    );
  }
  if (summary.broadcast.p95Ms > thresholds.maxBroadcastP95Ms) {
    violations.push(
      `broadcast.p95Ms (${summary.broadcast.p95Ms}ms) exceeded maxBroadcastP95Ms (${thresholds.maxBroadcastP95Ms}ms)`
    );
  }
  if (summary.overall.p95Ms > thresholds.maxOverallP95Ms) {
    violations.push(
      `overall.p95Ms (${summary.overall.p95Ms}ms) exceeded maxOverallP95Ms (${thresholds.maxOverallP95Ms}ms)`
    );
  }
  if (summary.direct.deliveriesPerSec < thresholds.minDirectDeliveriesPerSec) {
    violations.push(
      `direct.deliveriesPerSec (${summary.direct.deliveriesPerSec}/s) fell below minDirectDeliveriesPerSec (${thresholds.minDirectDeliveriesPerSec}/s)`
    );
  }
  if (summary.overall.deliveriesPerSec < thresholds.minOverallDeliveriesPerSec) {
    violations.push(
      `overall.deliveriesPerSec (${summary.overall.deliveriesPerSec}/s) fell below minOverallDeliveriesPerSec (${thresholds.minOverallDeliveriesPerSec}/s)`
    );
  }
  return {
    passed: violations.length === 0,
    thresholds,
    violations
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    clients: parsePositiveInt(process.env.SSE_CLIENTS, 8),
    sendMessages: parsePositiveInt(process.env.SSE_MESSAGES, 30),
    broadcastMessages: parsePositiveInt(process.env.SSE_BROADCASTS, 15),
    jsonOnly: process.env.SSE_JSON_ONLY === '1'
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.jsonOnly = true;
    } else if (arg === '--clients' && argv[i + 1]) {
      opts.clients = parsePositiveInt(argv[++i], opts.clients);
    } else if (arg === '--messages' && argv[i + 1]) {
      opts.sendMessages = parsePositiveInt(argv[++i], opts.sendMessages);
    } else if (arg === '--broadcasts' && argv[i + 1]) {
      opts.broadcastMessages = parsePositiveInt(argv[++i], opts.broadcastMessages);
    }
  }
  return opts;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samplesMs, durationMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round = (v) => Number(v.toFixed(3));
  const durationSec = Math.max(durationMs / 1000, 1e-6);

  return {
    count,
    durationMs: round(durationMs),
    deliveriesPerSec: round(count / durationSec),
    minMs: count ? round(sorted[0]) : 0,
    avgMs: count ? round(sum / count) : 0,
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: count ? round(sorted[count - 1]) : 0
  };
}

function postJson({ port, path, token, payload }) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        Authorization: `Bearer ${token}`
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`POST ${path} failed with HTTP ${res.statusCode}: ${data}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(data);
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function connectSseClient({ port, agent, token, onMessage }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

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
        settled = true;
        res.resume();
        reject(new Error(`SSE connect for ${agent} failed with HTTP ${res.statusCode}`));
        return;
      }

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        const recvTs = performance.now();
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          if (!settled && frame.startsWith(': connected')) {
            settled = true;
            resolve({
              agent,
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
          if (eventType === 'message' && dataLine) {
            try {
              onMessage(JSON.parse(dataLine), recvTs, agent);
            } catch {}
          }
        }
      });

      res.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    req.on('error', (err) => {
      if (!settled && err.code !== 'ECONNRESET') {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

async function runSseFanoutBenchmark(options = {}) {
  const cfg = {
    clients: parsePositiveInt(options.clients, 8),
    sendMessages: parsePositiveInt(options.sendMessages, 30),
    broadcastMessages: parsePositiveInt(options.broadcastMessages, 15),
    jsonOnly: Boolean(options.jsonOnly)
  };

  const iso = createIsolatedMeshEnv('intercom-sse-bench-');
  const daemon = new IntercomDaemon({ port: 0 });
  const connectedClients = [];

  try {
    await daemon.start();

    const agents = Array.from({ length: cfg.clients }, (_, i) => `bench_sse_client_${i}`);
    const pendingDirect = new Map();
    const pendingBroadcast = new Map();
    const directLatencies = [];
    const broadcastLatencies = [];

    const onMessage = (envelope, recvTs, agent) => {
      const msgText = (envelope && envelope.payload && envelope.payload.message) || envelope.message || '';
      if (typeof msgText !== 'string') return;

      if (msgText.startsWith('DIRECT:')) {
        const entry = pendingDirect.get(msgText);
        if (entry && !entry.received.has(agent)) {
          entry.received.add(agent);
          directLatencies.push(Math.max(0, recvTs - entry.sentAt));
          if (entry.received.size >= entry.expected) {
            pendingDirect.delete(msgText);
            entry.resolve();
          }
        }
      } else if (msgText.startsWith('BCAST:')) {
        const entry = pendingBroadcast.get(msgText);
        if (entry && !entry.received.has(agent)) {
          entry.received.add(agent);
          broadcastLatencies.push(Math.max(0, recvTs - entry.sentAt));
          if (entry.received.size >= entry.expected) {
            pendingBroadcast.delete(msgText);
            entry.resolve();
          }
        }
      }
    };

    // Connect all SSE clients concurrently
    const connectStart = performance.now();
    const clients = await Promise.all(
      agents.map((agent) => connectSseClient({
        port: daemon.port,
        agent,
        token: daemon.authToken,
        onMessage
      }))
    );
    connectedClients.push(...clients);
    const connectDurationMs = performance.now() - connectStart;

    // Phase 1: Direct Fast-Path SSE sends (/api/intercom/send)
    const directStart = performance.now();
    for (let i = 0; i < cfg.sendMessages; i++) {
      const target = agents[i % agents.length];
      const tag = `DIRECT:${i}`;
      const waitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingDirect.delete(tag);
          reject(new Error(`Timed out waiting for direct SSE frame ${tag}`));
        }, 5000);
        if (typeof timer.unref === 'function') timer.unref();
        pendingDirect.set(tag, {
          sentAt: performance.now(),
          expected: 1,
          received: new Set(),
          resolve: () => {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      await postJson({
        port: daemon.port,
        path: '/api/intercom/send',
        token: daemon.authToken,
        payload: { sender: 'bench_driver', recipient: target, message: tag }
      });
      await waitPromise;
    }
    const directDurationMs = performance.now() - directStart;

    // Phase 2: Multi-client Broadcast fanout (/api/intercom/broadcast)
    const broadcastStart = performance.now();
    for (let i = 0; i < cfg.broadcastMessages; i++) {
      const tag = `BCAST:${i}`;
      const waitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingBroadcast.delete(tag);
          reject(new Error(`Timed out waiting for broadcast SSE fanout ${tag}`));
        }, 5000);
        if (typeof timer.unref === 'function') timer.unref();
        pendingBroadcast.set(tag, {
          sentAt: performance.now(),
          expected: agents.length,
          received: new Set(),
          resolve: () => {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      await postJson({
        port: daemon.port,
        path: '/api/intercom/broadcast',
        token: daemon.authToken,
        payload: { from: 'bench_driver', to: agents, message: tag }
      });
      await waitPromise;
    }
    const broadcastDurationMs = performance.now() - broadcastStart;

    const allLatencies = [...directLatencies, ...broadcastLatencies];
    const totalDurationMs = directDurationMs + broadcastDurationMs;
    const thresholds = resolveThresholds(options.thresholds);

    const summary = {
      benchmark: 'sse_fanout',
      timestamp: new Date().toISOString(),
      config: {
        clients: cfg.clients,
        sendMessages: cfg.sendMessages,
        broadcastMessages: cfg.broadcastMessages
      },
      connectDurationMs: Number(connectDurationMs.toFixed(3)),
      direct: summarizeLatencies(directLatencies, directDurationMs),
      broadcast: summarizeLatencies(broadcastLatencies, broadcastDurationMs),
      overall: summarizeLatencies(allLatencies, totalDurationMs)
    };

    const evaluation = evaluateThresholds(summary, thresholds);
    summary.thresholds = evaluation.thresholds;
    summary.passed = evaluation.passed;
    summary.violations = evaluation.violations;

    if (!cfg.jsonOnly) {
      console.log('--- FAST-PATH SSE FANOUT BENCHMARK ---');
      console.log(`Clients: ${cfg.clients} (connected in ${summary.connectDurationMs} ms)`);
      console.log(
        `Direct Send (${summary.direct.count} deliveries): ` +
        `p50=${summary.direct.p50Ms}ms p95=${summary.direct.p95Ms}ms p99=${summary.direct.p99Ms}ms ` +
        `(${summary.direct.deliveriesPerSec} deliveries/sec)`
      );
      console.log(
        `Broadcast Fanout (${summary.broadcast.count} deliveries): ` +
        `p50=${summary.broadcast.p50Ms}ms p95=${summary.broadcast.p95Ms}ms p99=${summary.broadcast.p99Ms}ms ` +
        `(${summary.broadcast.deliveriesPerSec} deliveries/sec)`
      );
      console.log(
        `Overall (${summary.overall.count} deliveries): ` +
        `p50=${summary.overall.p50Ms}ms p95=${summary.overall.p95Ms}ms p99=${summary.overall.p99Ms}ms ` +
        `(${summary.overall.deliveriesPerSec} deliveries/sec)`
      );
      console.log(`Thresholds: ${summary.passed ? 'PASS' : 'FAIL'}`);
    }
    console.log(JSON.stringify(summary));

    return summary;
  } finally {
    for (const client of connectedClients) {
      try { client.close(); } catch {}
    }
    try { await daemon.stop(); } catch {}
    iso.cleanup();
  }
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  runSseFanoutBenchmark(opts)
    .then((summary) => {
      if (!summary.passed) {
        console.error('[SSE BENCHMARK THRESHOLD BREACH]', summary.violations.join('; '));
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('[SSE BENCHMARK ERROR]', err);
      process.exitCode = 1;
    });
}

module.exports = {
  runSseFanoutBenchmark,
  summarizeLatencies,
  percentile,
  resolveThresholds,
  evaluateThresholds
};
