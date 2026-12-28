#!/usr/bin/env node
// scripts/run-coverage.js - Node version-aware scoped coverage runner with threshold enforcement
const { spawnSync } = require('child_process');

const MIN_SCOPED_NODE = { major: 22, minor: 8, patch: 0 };
const TEST_GLOBS = [
  'test/*.test.js',
  'test/unit/*.test.js',
  'test/helpers/*.test.js'
];
const SCOPED_COVERAGE_INCLUDE_FLAGS = [
  '--test-coverage-include=src/**/*.js',
  '--test-coverage-include=bin/**/*.js'
];
const SCOPED_COVERAGE_THRESHOLD_FLAGS = [
  '--test-coverage-lines=85',
  '--test-coverage-branches=70',
  '--test-coverage-functions=80'
];
const SCOPED_COVERAGE_FLAGS = [
  ...SCOPED_COVERAGE_INCLUDE_FLAGS,
  ...SCOPED_COVERAGE_THRESHOLD_FLAGS
];
const FLAGS_WITH_VALUE = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-coverage-lines',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-global-setup',
  '-r',
  '--require',
  '--import',
  '--loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists'
]);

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

function hasPositionalTargets(extraArgs = []) {
  if (!Array.isArray(extraArgs) || extraArgs.length === 0) {
    return false;
  }

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = String(extraArgs[i]);
    if (arg === '--') {
      return i + 1 < extraArgs.length;
    }
    if (arg === '' || !arg.startsWith('-') || arg === '-') {
      return true;
    }
    if (arg.includes('=')) {
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
    }
  }

  return false;
}

function buildCoverageArgs(options = {}) {
  const nodeVersion = options.nodeVersion || process.versions.node;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const targeted = hasPositionalTargets(extraArgs);
  const args = ['--test', '--experimental-test-coverage'];

  if (supportsScopedCoverage(nodeVersion)) {
    if (targeted) {
      args.push(...SCOPED_COVERAGE_INCLUDE_FLAGS);
    } else {
      args.push(...SCOPED_COVERAGE_FLAGS);
    }
  }

  args.push(...extraArgs);
  if (!targeted) {
    args.push(...TEST_GLOBS);
  }

  return args;
}

function runCoverage(options = {}) {
  const nodeVersion = options.nodeVersion || process.versions.node;
  const env = options.env || process.env;
  const extraArgs = options.extraArgs || process.argv.slice(2);

  if (!supportsScopedCoverage(nodeVersion)) {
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

  const args = buildCoverageArgs({ nodeVersion, extraArgs });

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
  SCOPED_COVERAGE_INCLUDE_FLAGS,
  SCOPED_COVERAGE_THRESHOLD_FLAGS,
  SCOPED_COVERAGE_FLAGS,
  parseNodeVersion,
  supportsScopedCoverage,
  isCiEnv,
  hasPositionalTargets,
  buildCoverageArgs,
  runCoverage
};

if (require.main === module) {
  process.exit(runCoverage());
}
