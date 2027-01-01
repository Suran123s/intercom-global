// test/benchmark_mesh.js
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');
const { listActiveMailboxes } = require('../src/core/mesh');

function parsePositiveNumber(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function resolveThresholds(overrides = {}, env = process.env) {
  const isCI = Boolean(env.CI || env.NODE_V8_COVERAGE);
  return {
    maxAvgMs: parsePositiveNumber(
      overrides.maxAvgMs ?? env.MESH_MAX_AVG_MS,
      isCI ? 150 : 80
    ),
    maxRunMs: parsePositiveNumber(
      overrides.maxRunMs ?? env.MESH_MAX_RUN_MS,
      isCI ? 300 : 150
    ),
    minOpsPerSec: parsePositiveNumber(
      overrides.minOpsPerSec ?? env.MESH_MIN_OPS_PER_SEC,
      isCI ? 6 : 12
    )
  };
}

function evaluateThresholds(metrics, thresholds) {
  const violations = [];
  if (metrics.avg > thresholds.maxAvgMs) {
    violations.push(
      `avg (${metrics.avg.toFixed(2)}ms) exceeded maxAvgMs (${thresholds.maxAvgMs}ms)`
    );
  }
  if (metrics.max > thresholds.maxRunMs) {
    violations.push(
      `max (${metrics.max.toFixed(2)}ms) exceeded maxRunMs (${thresholds.maxRunMs}ms)`
    );
  }
  if (metrics.opsPerSec < thresholds.minOpsPerSec) {
    violations.push(
      `opsPerSec (${metrics.opsPerSec.toFixed(2)}/s) fell below minOpsPerSec (${thresholds.minOpsPerSec}/s)`
    );
  }
  return {
    passed: violations.length === 0,
    thresholds,
    violations
  };
}

async function runBenchmark(options = {}) {
  const iso = createIsolatedMeshEnv('intercom-mesh-bench-');
  const NUM_MAILBOXES = 50;
  const MESSAGES_PER_MAILBOX = 10;

  try {
    // Seed bounded discrete mailboxes under inbox/ to measure steady-state reads
    const inboxRoot = path.join(iso.meshDir, 'inbox');
    fs.mkdirSync(inboxRoot, { recursive: true });

    const now = Date.now();
    for (let i = 0; i < NUM_MAILBOXES; i++) {
      const agentName = `agent_${i}`;
      const agentDir = path.join(inboxRoot, agentName);
      fs.mkdirSync(agentDir, { recursive: true });
      for (let j = 0; j < MESSAGES_PER_MAILBOX; j++) {
        const envelope = {
          id: `bench-${i}-${j}`,
          from: `sender_${j % 5}`,
          to: agentName,
          type: 'task_dispatch',
          payload: { message: `Benchmark message ${j} for ${agentName}` },
          timestamp: new Date(now + j).toISOString(),
          read: j % 3 === 0
        };
        fs.writeFileSync(
          path.join(agentDir, `${now + j}_bench_${i}_${j}.json`),
          JSON.stringify(envelope)
        );
      }
    }

    // Warm up
    const warmup = await listActiveMailboxes({ meshDir: iso.meshDir });

    const iterations = 10;
    const times = [];

    for (let i = 0; i < iterations; i++) {
      const start = performance.now();
      await listActiveMailboxes({ meshDir: iso.meshDir });
      const end = performance.now();
      times.push(end - start);
    }

    const totalMs = times.reduce((a, b) => a + b, 0);
    const avg = totalMs / iterations;
    const min = Math.min(...times);
    const max = Math.max(...times);
    const opsPerSec = iterations / Math.max(totalMs / 1000, 1e-6);

    const thresholds = resolveThresholds(options.thresholds);
    const evaluation = evaluateThresholds({ avg, min, max, opsPerSec }, thresholds);

    console.log(`[BENCHMARK] Mesh listActiveMailboxes (${warmup.length} mailboxes, ${MESSAGES_PER_MAILBOX} msgs/mailbox)`);
    console.log(`[BENCHMARK] Average execution time over ${iterations} runs: ${avg.toFixed(2)} ms (${opsPerSec.toFixed(1)} ops/sec)`);
    console.log(`[BENCHMARK] Min: ${min.toFixed(2)} ms, Max: ${max.toFixed(2)} ms`);
    console.log(`[BENCHMARK] Mesh thresholds: ${evaluation.passed ? 'PASS' : 'FAIL'}`);

    return {
      mailboxes: warmup.length,
      iterations,
      avg,
      min,
      max,
      opsPerSec,
      thresholds: evaluation.thresholds,
      passed: evaluation.passed,
      violations: evaluation.violations,
      isolatedMeshDir: iso.meshDir
    };
  } finally {
    iso.cleanup();
  }
}

if (require.main === module) {
  runBenchmark()
    .then((result) => {
      if (!result.passed) {
        console.error('[MESH BENCHMARK THRESHOLD BREACH]', result.violations.join('; '));
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('[BENCHMARK] Mesh benchmark failed:', err);
      process.exitCode = 1;
    });
}

module.exports = { runBenchmark, resolveThresholds, evaluateThresholds };
