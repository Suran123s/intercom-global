const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { listenEphemeral, closeServer } = require('../helpers/isolated-env');
const sseBench = require('../../benchmark/sse_fanout');
const channelsBench = require('../channels-benchmark');
const meshBench = require('../benchmark_mesh');

const REPO_ROOT = path.resolve(__dirname, '../..');

function runNodeScript(scriptRelPath, args = [], extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRelPath), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    timeout: 30000
  });
}

describe('Benchmark Threshold Enforcement', () => {
  test('sse_fanout.js evaluateThresholds and resolveThresholds support CI headroom and overrides', () => {
    const localDefaults = sseBench.resolveThresholds({}, {});
    const ciDefaults = sseBench.resolveThresholds({}, { CI: 'true' });
    assert.ok(ciDefaults.maxDirectP95Ms >= localDefaults.maxDirectP95Ms);
    assert.ok(ciDefaults.maxOverallP95Ms >= localDefaults.maxOverallP95Ms);
    assert.ok(ciDefaults.minOverallDeliveriesPerSec <= localDefaults.minOverallDeliveriesPerSec);

    const custom = sseBench.resolveThresholds({}, {
      SSE_MAX_DIRECT_P95_MS: '12.5',
      SSE_MIN_OVERALL_DPS: '250'
    });
    assert.equal(custom.maxDirectP95Ms, 12.5);
    assert.equal(custom.minOverallDeliveriesPerSec, 250);

    const evalFail = sseBench.evaluateThresholds({
      direct: { p95Ms: 20, deliveriesPerSec: 10 },
      broadcast: { p95Ms: 5, deliveriesPerSec: 500 },
      overall: { p95Ms: 15, deliveriesPerSec: 200 }
    }, custom);
    assert.equal(evalFail.passed, false);
    assert.ok(evalFail.violations.some((v) => v.includes('direct.p95Ms')));
    assert.ok(evalFail.violations.some((v) => v.includes('overall.deliveriesPerSec')));
  });

  test('benchmark/sse_fanout.js exits non-zero on tight latency threshold while preserving JSON output', () => {
    const res = runNodeScript(
      'benchmark/sse_fanout.js',
      ['--json', '--clients', '2', '--messages', '3', '--broadcasts', '2'],
      { SSE_MAX_DIRECT_P95_MS: '0.0001' }
    );
    assert.notEqual(res.status, 0, 'Expected non-zero exit code when SSE_MAX_DIRECT_P95_MS is breached');
    assert.match(res.stderr, /SSE BENCHMARK THRESHOLD BREACH/);

    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.benchmark, 'sse_fanout');
    assert.equal(parsed.passed, false);
    assert.ok(Array.isArray(parsed.violations) && parsed.violations.length > 0);
    assert.ok(parsed.direct && parsed.broadcast && parsed.overall);
  });

  test('benchmark/sse_fanout.js exits non-zero on tight throughput threshold', () => {
    const res = runNodeScript(
      'benchmark/sse_fanout.js',
      ['--json', '--clients', '2', '--messages', '3', '--broadcasts', '2'],
      { SSE_MIN_OVERALL_DPS: '9999999' }
    );
    assert.notEqual(res.status, 0, 'Expected non-zero exit code when SSE_MIN_OVERALL_DPS is breached');
    assert.match(res.stderr, /SSE BENCHMARK THRESHOLD BREACH/);
    assert.match(res.stderr, /overall\.deliveriesPerSec/);
  });

  test('test/channels-benchmark.js measures cold and warm passes and exits non-zero on tight cold/warm thresholds', () => {
    const summary = channelsBench.runBenchmark();
    assert.equal(summary.passed, true);
    assert.ok(summary.cold.iterations > 0);
    assert.ok(summary.warm.iterations > 0);
    assert.ok(Number.isFinite(summary.cold.msPerOp) && summary.cold.msPerOp >= 0);
    assert.ok(Number.isFinite(summary.warm.msPerOp) && summary.warm.msPerOp >= 0);
    assert.ok(Number.isFinite(summary.msPerOp) && summary.msPerOp === summary.warm.msPerOp);

    const coldBreach = runNodeScript('test/channels-benchmark.js', [], {
      CHANNELS_MAX_COLD_AVG_MS: '0.0001'
    });
    assert.notEqual(coldBreach.status, 0, 'Expected non-zero exit on tight CHANNELS_MAX_COLD_AVG_MS');
    assert.match(coldBreach.stderr, /CHANNELS BENCHMARK THRESHOLD BREACH/);
    assert.match(coldBreach.stderr, /cold\.msPerOp/);

    const warmBreach = runNodeScript('test/channels-benchmark.js', [], {
      CHANNELS_MAX_WARM_AVG_MS: '0.0001'
    });
    assert.notEqual(warmBreach.status, 0, 'Expected non-zero exit on tight CHANNELS_MAX_WARM_AVG_MS');
    assert.match(warmBreach.stderr, /CHANNELS BENCHMARK THRESHOLD BREACH/);
    assert.match(warmBreach.stderr, /warm\.msPerOp/);

    const throughputBreach = runNodeScript('test/channels-benchmark.js', [], {
      CHANNELS_MIN_WARM_OPS_PER_SEC: '9999999'
    });
    assert.notEqual(throughputBreach.status, 0, 'Expected non-zero exit on tight CHANNELS_MIN_WARM_OPS_PER_SEC');
    assert.match(throughputBreach.stderr, /warm\.opsPerSec/);
  });

  test('test/benchmark_mesh.js exits non-zero on tight latency and throughput thresholds', () => {
    const localDefaults = meshBench.resolveThresholds({}, {});
    const ciDefaults = meshBench.resolveThresholds({}, { CI: 'true' });
    assert.ok(ciDefaults.maxAvgMs >= localDefaults.maxAvgMs);

    const latencyBreach = runNodeScript('test/benchmark_mesh.js', [], {
      MESH_MAX_AVG_MS: '0.0001'
    });
    assert.notEqual(latencyBreach.status, 0, 'Expected non-zero exit on tight MESH_MAX_AVG_MS');
    assert.match(latencyBreach.stderr, /MESH BENCHMARK THRESHOLD BREACH/);
    assert.match(latencyBreach.stderr, /avg \(/);

    const throughputBreach = runNodeScript('test/benchmark_mesh.js', [], {
      MESH_MIN_OPS_PER_SEC: '9999999'
    });
    assert.notEqual(throughputBreach.status, 0, 'Expected non-zero exit on tight MESH_MIN_OPS_PER_SEC');
    assert.match(throughputBreach.stderr, /MESH BENCHMARK THRESHOLD BREACH/);
    assert.match(throughputBreach.stderr, /opsPerSec/);
  });
});

describe('E2E OpenCode & Hermes Isolation', () => {
  test('test/e2e-opencode-hermes.js does not probe inherited INTERCOM_PORT or PI_CODING_AGENT_DIR', async (t) => {
    let sentinelHits = 0;
    const sentinelServer = http.createServer((req, res) => {
      sentinelHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'sentinel' }));
    });
    const sentinelPort = await listenEphemeral(sentinelServer);
    const sentinelPiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-sentinel-pi-'));

    t.after(async () => {
      await closeServer(sentinelServer);
      try { fs.rmSync(sentinelPiDir, { recursive: true, force: true }); } catch {}
    });

    const res = runNodeScript('test/e2e-opencode-hermes.js', [], {
      INTERCOM_PORT: String(sentinelPort),
      PI_CODING_AGENT_DIR: sentinelPiDir
    });

    assert.equal(res.status, 0, `Expected e2e-opencode-hermes.js to pass, stderr:\n${res.stderr}`);
    assert.equal(sentinelHits, 0, 'Expected e2e-opencode-hermes.js not to probe inherited INTERCOM_PORT');

    const combinedOutput = `${res.stdout}\n${res.stderr}`;
    assert.ok(
      !combinedOutput.includes(sentinelPiDir),
      `Expected e2e-opencode-hermes.js not to probe inherited PI_CODING_AGENT_DIR (${sentinelPiDir})`
    );
    const defaultPiBroker = path.join(os.homedir(), '.pi', 'agent', 'intercom', 'broker.sock');
    assert.ok(
      !combinedOutput.includes(defaultPiBroker),
      `Expected e2e-opencode-hermes.js not to probe default host broker (${defaultPiBroker})`
    );
  });

  test('test/e2e-opencode-hermes.js restores INTERCOM_PORT and PI_CODING_AGENT_DIR after runVerification()', () => {
    const scriptPath = path.join(REPO_ROOT, 'test/e2e-opencode-hermes.js');
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        `
        const assert = require('assert');
        const { runVerification } = require(process.argv[1]);
        process.env.INTERCOM_PORT = '49199';
        process.env.PI_CODING_AGENT_DIR = '/tmp/sentinel-restore-pi-dir';
        runVerification().then(() => {
          assert.strictEqual(process.env.INTERCOM_PORT, '49199');
          assert.strictEqual(process.env.PI_CODING_AGENT_DIR, '/tmp/sentinel-restore-pi-dir');
          process.stdout.write('RESTORE_OK\\n');
        }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
        scriptPath
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 }
    );

    assert.equal(probe.status, 0, `Expected restore probe to succeed, stderr:\n${probe.stderr}`);
    assert.match(probe.stdout, /RESTORE_OK/);
  });
});
