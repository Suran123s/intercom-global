// test/channels-benchmark.js
const assert = require('assert');
const { performance } = require('perf_hooks');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');
const { listChannels, sendChannelMessage, clearMeshCache } = require('../src/core/mesh');

function parsePositiveNumber(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function resolveThresholds(overrides = {}, env = process.env) {
  const isCI = Boolean(env.CI || env.NODE_V8_COVERAGE);
  return {
    maxColdAvgMs: parsePositiveNumber(
      overrides.maxColdAvgMs ?? env.CHANNELS_MAX_COLD_AVG_MS,
      isCI ? 100 : 50
    ),
    maxWarmAvgMs: parsePositiveNumber(
      overrides.maxWarmAvgMs ?? env.CHANNELS_MAX_WARM_AVG_MS,
      isCI ? 40 : 20
    ),
    minColdOpsPerSec: parsePositiveNumber(
      overrides.minColdOpsPerSec ?? env.CHANNELS_MIN_COLD_OPS_PER_SEC,
      isCI ? 10 : 20
    ),
    minWarmOpsPerSec: parsePositiveNumber(
      overrides.minWarmOpsPerSec ?? env.CHANNELS_MIN_WARM_OPS_PER_SEC,
      isCI ? 25 : 50
    )
  };
}

function evaluateThresholds(metrics, thresholds) {
  const violations = [];
  if (metrics.cold.msPerOp > thresholds.maxColdAvgMs) {
    violations.push(
      `cold.msPerOp (${metrics.cold.msPerOp.toFixed(3)}ms) exceeded maxColdAvgMs (${thresholds.maxColdAvgMs}ms)`
    );
  }
  if (metrics.warm.msPerOp > thresholds.maxWarmAvgMs) {
    violations.push(
      `warm.msPerOp (${metrics.warm.msPerOp.toFixed(3)}ms) exceeded maxWarmAvgMs (${thresholds.maxWarmAvgMs}ms)`
    );
  }
  if (metrics.cold.opsPerSec < thresholds.minColdOpsPerSec) {
    violations.push(
      `cold.opsPerSec (${metrics.cold.opsPerSec.toFixed(2)}/s) fell below minColdOpsPerSec (${thresholds.minColdOpsPerSec}/s)`
    );
  }
  if (metrics.warm.opsPerSec < thresholds.minWarmOpsPerSec) {
    violations.push(
      `warm.opsPerSec (${metrics.warm.opsPerSec.toFixed(2)}/s) fell below minWarmOpsPerSec (${thresholds.minWarmOpsPerSec}/s)`
    );
  }
  return {
    passed: violations.length === 0,
    thresholds,
    violations
  };
}

function runBenchmark(options = {}) {
  const iso = createIsolatedMeshEnv('intercom-channels-bench-');
  const NUM_CHANNELS = 50;
  const MESSAGES_PER_CHANNEL = 20;
  const COLD_ITERATIONS = 5;
  const WARM_ITERATIONS = 100;

  try {
    // Setup channels inside isolated temporary INTERCOM_MESH_DIR
    for (let i = 0; i < NUM_CHANNELS; i++) {
      const name = `bench-channel-${i}-${Date.now()}`;
      for (let j = 0; j < MESSAGES_PER_CHANNEL; j++) {
        sendChannelMessage(name, 'bench-user', `Benchmark message ${j} content for channel ${i}`);
      }
    }

    // Cold pass: clear in-memory mesh cache before each listChannels() call
    let coldTotalTime = 0;
    for (let i = 0; i < COLD_ITERATIONS; i++) {
      clearMeshCache();
      const coldStart = performance.now();
      const channels = listChannels();
      coldTotalTime += performance.now() - coldStart;
      assert.strictEqual(channels.length, NUM_CHANNELS, `Expected ${NUM_CHANNELS} channels on cold read`);
    }
    const coldMsPerOp = coldTotalTime / COLD_ITERATIONS;
    const coldOpsPerSec = COLD_ITERATIONS / Math.max(coldTotalTime / 1000, 1e-6);

    // Warm pass: repeated listChannels() calls with warm cache
    const warmStart = performance.now();
    for (let i = 0; i < WARM_ITERATIONS; i++) {
      const channels = listChannels();
      assert.strictEqual(channels.length, NUM_CHANNELS, `Expected ${NUM_CHANNELS} channels on warm read`);
    }
    const totalTime = performance.now() - warmStart;
    const msPerOp = totalTime / WARM_ITERATIONS;
    const warmOpsPerSec = WARM_ITERATIONS / Math.max(totalTime / 1000, 1e-6);

    const cold = {
      iterations: COLD_ITERATIONS,
      totalTime: coldTotalTime,
      msPerOp: coldMsPerOp,
      opsPerSec: coldOpsPerSec
    };
    const warm = {
      iterations: WARM_ITERATIONS,
      totalTime,
      msPerOp,
      opsPerSec: warmOpsPerSec
    };

    const thresholds = resolveThresholds(options.thresholds);
    const evaluation = evaluateThresholds({ cold, warm }, thresholds);

    console.log(
      `[BENCHMARK] Cold listChannels (${COLD_ITERATIONS} runs across ${NUM_CHANNELS} channels): ` +
      `total=${coldTotalTime.toFixed(2)} ms, avg=${coldMsPerOp.toFixed(3)} ms (${coldOpsPerSec.toFixed(1)} ops/sec)`
    );
    console.log(
      `[BENCHMARK] Warm listChannels (${WARM_ITERATIONS} runs across ${NUM_CHANNELS} channels): ` +
      `total=${totalTime.toFixed(2)} ms, avg=${msPerOp.toFixed(3)} ms (${warmOpsPerSec.toFixed(1)} ops/sec)`
    );
    console.log(`[BENCHMARK] Channels thresholds: ${evaluation.passed ? 'PASS' : 'FAIL'}`);

    return {
      totalTime,
      msPerOp,
      cold,
      warm,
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
  const result = runBenchmark();
  if (!result.passed) {
    console.error('[CHANNELS BENCHMARK THRESHOLD BREACH]', result.violations.join('; '));
    process.exitCode = 1;
  }
}

module.exports = { runBenchmark, resolveThresholds, evaluateThresholds };
