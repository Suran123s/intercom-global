const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');
const { testDaemonDualTransport, RESULTS } = require('./empirical_adversarial_m2');

test('testDaemonDualTransport passes with daemon Bearer auth headers', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-adv-m2-auth-');
  const startLen = RESULTS.length;

  await testDaemonDualTransport();

  assert.equal(RESULTS.length, startLen + 1, 'Expected one recorded result from testDaemonDualTransport');
  const latest = RESULTS[RESULTS.length - 1];
  assert.equal(latest.name, 'Local Daemon Dual-Transport & Fast-Path Latency');
  assert.equal(latest.status, 'PASS', `Expected PASS, got ${latest.status}: ${latest.error}`);
  assert.equal(latest.error, null);
  assert.equal(latest.details.deliveryStatus, 'DELIVERED_FAST_PATH');
  assert.equal(latest.details.fallbackVerified, true);
});

test('empirical_adversarial_m2 CLI entrypoint exits with code 1 when a failure is recorded', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-adv-cli-fail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const preloadPath = path.join(tmpDir, 'force-auth-fail.js');
  fs.writeFileSync(
    preloadPath,
    [
      'globalThis.fetch = async () => ({',
      '  status: 401,',
      '  json: async () => ({ error: "Unauthorized" })',
      '});'
    ].join('\n'),
    'utf8'
  );

  const harnessPath = path.join(__dirname, 'empirical_adversarial_m2.js');
  const result = spawnSync(process.execPath, ['-r', preloadPath, harnessPath], {
    encoding: 'utf8',
    timeout: 30000
  });

  assert.equal(result.error, undefined);
  assert.equal(
    result.status,
    1,
    `Expected CLI harness to exit with code 1 on recorded failure (got ${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  );
  assert.match(result.stdout, /EXECUTION SUMMARY REPORT/);
  assert.match(result.stdout, /FAILED:\s*[1-9]\d*/);
});
