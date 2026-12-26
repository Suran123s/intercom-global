// test/benchmark_mesh.js
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');
const { listActiveMailboxes } = require('../src/core/mesh');

async function runBenchmark() {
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

    const avg = times.reduce((a, b) => a + b, 0) / iterations;
    const min = Math.min(...times);
    const max = Math.max(...times);
    console.log(`[BENCHMARK] Mesh listActiveMailboxes (${warmup.length} mailboxes, ${MESSAGES_PER_MAILBOX} msgs/mailbox)`);
    console.log(`[BENCHMARK] Average execution time over ${iterations} runs: ${avg.toFixed(2)} ms`);
    console.log(`[BENCHMARK] Min: ${min.toFixed(2)} ms, Max: ${max.toFixed(2)} ms`);

    return { mailboxes: warmup.length, iterations, avg, min, max, isolatedMeshDir: iso.meshDir };
  } finally {
    iso.cleanup();
  }
}

if (require.main === module) {
  runBenchmark().catch((err) => {
    console.error('[BENCHMARK] Mesh benchmark failed:', err);
    process.exit(1);
  });
}

module.exports = { runBenchmark };
