#!/usr/bin/env node
// scripts/run-coverage.js - Node version-aware scoped coverage runner with threshold enforcement
const { spawnSync } = require('child_process');

const MIN_SCOPED_NODE = { major: 22, minor: 8, patch: 0 };
const TEST_GLOBS = [
  'test/*.test.js',
  'test/unit/*.test.js',
  'test/helpers/*.test.js'
];
const SCOPED_COVERAGE_FLAGS = [
  '--test-coverage-include=src/**/*.js',
  '--test-coverage-include=bin/**/*.js',
  '--test-coverage-lines=85',
  '--test-coverage-branches=70',
  '--test-coverage-functions=80'
];

function parseNodeVersion(versionStr = process.versions.node) {
  const [major = 0, minor = 0, patch = 0] = String(versionStr)
    .replace(/^v/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  return { major, minor, patch };
}

function supportsScopedCoverage(versionStr = process.versions.node) {
  const { major, minor, patch } = parseNodeVersion(versionStr);
  if (major !== MIN_SCOPED_NODE.major) return major > MIN_SCOPED_NODE.major;
  if (minor !== MIN_SCOPED_NODE.minor) return minor > MIN_SCOPED_NODE.minor;
  return patch >= MIN_SCOPED_NODE.patch;
}

function isCiEnv(env = process.env) {
  const raw = env && env.CI;
  if (!raw) return false;
  const normalized = String(raw).trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

function runCoverage(options = {}) {
  const nodeVersion = options.nodeVersion || process.versions.node;
  const env = options.env || process.env;
  const extraArgs = options.extraArgs || process.argv.slice(2);
  const args = ['--test', '--experimental-test-coverage'];

  if (supportsScopedCoverage(nodeVersion)) {
    args.push(...SCOPED_COVERAGE_FLAGS);
  } else {
    const msg =
      `[coverage] Scoped coverage filters and thresholds require Node.js >= ` +
      `${MIN_SCOPED_NODE.major}.${MIN_SCOPED_NODE.minor}.${MIN_SCOPED_NODE.patch} ` +
      `(detected v${nodeVersion}).`;
    console.error(msg);
    if (isCiEnv(env)) {
      console.error('[coverage] Failing in CI because coverage thresholds cannot be enforced on this Node version.');
      return 1;
    }
    console.error('[coverage] Falling back to unfiltered local coverage without threshold flags.');
  }

  args.push(...extraArgs, ...TEST_GLOBS);

  const result = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env
  });

  if (result.error) {
    console.error(`[coverage] Failed to launch node test runner: ${result.error.message}`);
    return 1;
  }

  return typeof result.status === 'number' ? result.status : 1;
}

module.exports = {
  MIN_SCOPED_NODE,
  TEST_GLOBS,
  SCOPED_COVERAGE_FLAGS,
  parseNodeVersion,
  supportsScopedCoverage,
  isCiEnv,
  runCoverage
};

if (require.main === module) {
  process.exit(runCoverage());
}
