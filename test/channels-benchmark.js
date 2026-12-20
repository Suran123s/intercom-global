// test/channels-benchmark.js
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');
const { listChannels, sendChannelMessage } = require('../src/core/mesh');

function runBenchmark() {
  const iso = createIsolatedMeshEnv('intercom-channels-bench-');
  const NUM_CHANNELS = 50;
  const MESSAGES_PER_CHANNEL = 20;

  try {
    // Setup channels inside isolated temporary INTERCOM_MESH_DIR
    for (let i = 0; i < NUM_CHANNELS; i++) {
      const name = `bench-channel-${i}-${Date.now()}`;
      for (let j = 0; j < MESSAGES_PER_CHANNEL; j++) {
        sendChannelMessage(name, 'bench-user', `Benchmark message ${j} content for channel ${i}`);
      }
    }

    const ITERATIONS = 100;
    const start = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      listChannels();
    }
    const totalTime = performance.now() - start;
    const msPerOp = totalTime / ITERATIONS;

    console.log(`[BENCHMARK] Total time for ${ITERATIONS} listChannels calls across ${NUM_CHANNELS} channels: ${totalTime.toFixed(2)} ms`);
    console.log(`[BENCHMARK] Average time per call: ${msPerOp.toFixed(3)} ms`);

    return { totalTime, msPerOp, isolatedMeshDir: iso.meshDir };
  } finally {
    iso.cleanup();
  }
}

if (require.main === module) {
  runBenchmark();
}

module.exports = { runBenchmark };
