#!/usr/bin/env node
// scripts/run-coverage.js - Node version-aware scoped coverage runner with threshold enforcement
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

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
  '--test-coverage-lines=90',
  '--test-coverage-branches=80',
  '--test-coverage-functions=90'
];
const SCOPED_COVERAGE_FLAGS = [
  ...SCOPED_COVERAGE_INCLUDE_FLAGS,
  ...SCOPED_COVERAGE_THRESHOLD_FLAGS
];
const MODULE_COVERAGE_FLOORS = {
  'src/core/policy.js': { lines: 90, branches: 85 },
  'src/live-scraper.js': { lines: 90, branches: 85 },
  'src/core/safe-fs.js': { lines: 90, branches: 85 }
};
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

function countReporterFlags(extraArgs = []) {
  let reporters = 0;
  let destinations = 0;
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = String(extraArgs[i]);
    if (arg === '--') break;
    if (arg === '--test-reporter' || arg.startsWith('--test-reporter=')) {
      reporters += 1;
      if (arg === '--test-reporter') i += 1;
    } else if (arg === '--test-reporter-destination' || arg.startsWith('--test-reporter-destination=')) {
      destinations += 1;
      if (arg === '--test-reporter-destination') i += 1;
    }
  }
  return { reporters, destinations };
}

function buildCoverageArgs(options = {}) {
  const nodeVersion = options.nodeVersion || process.versions.node;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const targeted = hasPositionalTargets(extraArgs);
  const lcovDestination = typeof options.lcovDestination === 'string' && options.lcovDestination.trim()
    ? options.lcovDestination.trim()
    : null;
  const args = ['--test', '--experimental-test-coverage'];

  if (supportsScopedCoverage(nodeVersion)) {
    if (targeted) {
      args.push(...SCOPED_COVERAGE_INCLUDE_FLAGS);
    } else {
      args.push(...SCOPED_COVERAGE_FLAGS);
    }
  }

  args.push(...extraArgs);

  if (!targeted && supportsScopedCoverage(nodeVersion) && lcovDestination) {
    const { reporters, destinations } = countReporterFlags(extraArgs);
    if (reporters === 0) {
      args.push('--test-reporter=spec', '--test-reporter-destination=stdout');
    } else {
      for (let i = destinations; i < reporters; i += 1) {
        args.push('--test-reporter-destination=stdout');
      }
    }
    args.push('--test-reporter=lcov', `--test-reporter-destination=${lcovDestination}`);
  }

  if (!targeted) {
    args.push(...TEST_GLOBS);
  }

  return args;
}

function normalizeLcovFilePath(rawPath, rootDir = process.cwd()) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let trimmed = rawPath.trim();
  if (trimmed.startsWith('file://')) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      // Keep original string if malformed file URL
    }
  }
  const resolvedRoot = path.resolve(rootDir);
  const rootCandidates = [resolvedRoot];
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    if (realRoot && realRoot !== resolvedRoot) {
      rootCandidates.push(realRoot);
    }
  } catch {
    // rootDir may not exist in synthetic unit tests
  }
  const slashPath = trimmed.replace(/\\/g, '/');
  let rel = slashPath;
  let matched = false;
  for (const candidate of rootCandidates) {
    const normalizedRoot = candidate.replace(/\\/g, '/').replace(/\/+$/, '');
    if (slashPath === normalizedRoot) {
      rel = '';
      matched = true;
      break;
    }
    if (slashPath.startsWith(`${normalizedRoot}/`)) {
      rel = slashPath.slice(normalizedRoot.length + 1);
      matched = true;
      break;
    }
  }
  if (!matched && path.isAbsolute(trimmed)) {
    rel = path.relative(resolvedRoot, trimmed).replace(/\\/g, '/');
  }
  return rel.replace(/^\.\//, '');
}

function computePct(hit, found) {
  if (!found || found <= 0) return 100;
  return (hit / found) * 100;
}

function parseLcovReport(lcovText, rootDir = process.cwd()) {
  const results = new Map();
  if (typeof lcovText !== 'string' || !lcovText.trim()) {
    return results;
  }

  let currentFile = null;
  let record = null;

  const flush = () => {
    if (!currentFile || !record) return;
    results.set(currentFile, {
      file: currentFile,
      linesFound: record.linesFound,
      linesHit: record.linesHit,
      linePct: computePct(record.linesHit, record.linesFound),
      branchesFound: record.branchesFound,
      branchesHit: record.branchesHit,
      branchPct: computePct(record.branchesHit, record.branchesFound),
      functionsFound: record.functionsFound,
      functionsHit: record.functionsHit,
      functionPct: computePct(record.functionsHit, record.functionsFound)
    });
    currentFile = null;
    record = null;
  };

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('SF:')) {
      flush();
      currentFile = normalizeLcovFilePath(line.slice(3), rootDir);
      record = {
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
        functionsFound: 0,
        functionsHit: 0
      };
    } else if (line === 'end_of_record') {
      flush();
    } else if (record) {
      if (line.startsWith('LF:')) record.linesFound = Number.parseInt(line.slice(3), 10) || 0;
      else if (line.startsWith('LH:')) record.linesHit = Number.parseInt(line.slice(3), 10) || 0;
      else if (line.startsWith('BRF:')) record.branchesFound = Number.parseInt(line.slice(4), 10) || 0;
      else if (line.startsWith('BRH:')) record.branchesHit = Number.parseInt(line.slice(4), 10) || 0;
      else if (line.startsWith('FNF:')) record.functionsFound = Number.parseInt(line.slice(4), 10) || 0;
      else if (line.startsWith('FNH:')) record.functionsHit = Number.parseInt(line.slice(4), 10) || 0;
    }
  }
  flush();

  return results;
}

function evaluateModuleCoverageFloors(coverageMap, floors = MODULE_COVERAGE_FLOORS) {
  const failures = [];
  const results = [];

  for (const [modulePath, floor] of Object.entries(floors || {})) {
    const normalizedKey = normalizeLcovFilePath(modulePath);
    const stats = coverageMap && typeof coverageMap.get === 'function'
      ? coverageMap.get(normalizedKey)
      : null;

    if (!stats) {
      const msg = `[coverage] Module floor failure: ${normalizedKey} was not found in LCOV coverage report (required >= ${floor.lines}% lines, >= ${floor.branches}% branches)`;
      failures.push({ file: normalizedKey, reason: msg });
      results.push({ file: normalizedKey, ok: false, missing: true, floor });
      continue;
    }

    const lineOk = floor.lines === undefined || stats.linePct >= floor.lines;
    const branchOk = floor.branches === undefined || stats.branchPct >= floor.branches;
    const ok = lineOk && branchOk;
    results.push({
      file: normalizedKey,
      ok,
      linePct: stats.linePct,
      branchPct: stats.branchPct,
      floor
    });

    if (!ok) {
      const details = [];
      if (!lineOk) {
        details.push(`lines ${stats.linePct.toFixed(2)}% < ${floor.lines}%`);
      }
      if (!branchOk) {
        details.push(`branches ${stats.branchPct.toFixed(2)}% < ${floor.branches}%`);
      }
      failures.push({
        file: normalizedKey,
        linePct: stats.linePct,
        branchPct: stats.branchPct,
        floor,
        reason: `[coverage] Module floor failure: ${normalizedKey} (${details.join(', ')})`
      });
    }
  }

  return { ok: failures.length === 0, failures, results };
}

function runCoverage(options = {}) {
  const nodeVersion = options.nodeVersion || process.versions.node;
  const env = options.env || process.env;
  const extraArgs = options.extraArgs || process.argv.slice(2);
  const rootDir = options.rootDir || process.cwd();
  const moduleFloors = options.moduleFloors || MODULE_COVERAGE_FLOORS;
  const targeted = hasPositionalTargets(extraArgs);
  const scoped = supportsScopedCoverage(nodeVersion);

  if (!scoped) {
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

  const enforceModuleFloors = scoped && !targeted && Object.keys(moduleFloors).length > 0;
  const lcovDestination = enforceModuleFloors
    ? path.join(os.tmpdir(), `intercom-coverage-${process.pid}-${Date.now()}.lcov`)
    : null;

  const args = buildCoverageArgs({ nodeVersion, extraArgs, lcovDestination });

  try {
    const result = spawnSync(process.execPath, args, {
      stdio: 'inherit',
      env
    });

    if (result.error) {
      console.error(`[coverage] Failed to launch node test runner: ${result.error.message}`);
      return 1;
    }

    const exitCode = typeof result.status === 'number' ? result.status : 1;
    if (exitCode !== 0 || !enforceModuleFloors) {
      return exitCode;
    }

    let lcovText = '';
    try {
      lcovText = fs.readFileSync(lcovDestination, 'utf8');
    } catch (err) {
      console.error(`[coverage] Failed to read LCOV coverage report (${lcovDestination}): ${err.message}`);
      return 1;
    }

    const coverageMap = parseLcovReport(lcovText, rootDir);
    const evaluation = evaluateModuleCoverageFloors(coverageMap, moduleFloors);
    if (!evaluation.ok) {
      for (const failure of evaluation.failures) {
        console.error(failure.reason);
      }
      return 1;
    }

    return 0;
  } finally {
    if (lcovDestination) {
      try {
        fs.rmSync(lcovDestination, { force: true });
      } catch {}
    }
  }
}

module.exports = {
  MIN_SCOPED_NODE,
  TEST_GLOBS,
  SCOPED_COVERAGE_INCLUDE_FLAGS,
  SCOPED_COVERAGE_THRESHOLD_FLAGS,
  SCOPED_COVERAGE_FLAGS,
  MODULE_COVERAGE_FLOORS,
  parseNodeVersion,
  supportsScopedCoverage,
  isCiEnv,
  hasPositionalTargets,
  buildCoverageArgs,
  normalizeLcovFilePath,
  parseLcovReport,
  evaluateModuleCoverageFloors,
  runCoverage
};

if (require.main === module) {
  process.exit(runCoverage());
}
