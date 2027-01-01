// test/unit/run-coverage.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TEST_GLOBS,
  SCOPED_COVERAGE_INCLUDE_FLAGS,
  SCOPED_COVERAGE_THRESHOLD_FLAGS,
  SCOPED_COVERAGE_FLAGS,
  MODULE_COVERAGE_FLOORS,
  hasPositionalTargets,
  buildCoverageArgs,
  normalizeLcovFilePath,
  parseLcovReport,
  evaluateModuleCoverageFloors
} = require('../../scripts/run-coverage');

test('hasPositionalTargets returns false for empty or flag-only arguments', () => {
  assert.equal(hasPositionalTargets(), false);
  assert.equal(hasPositionalTargets([]), false);
  assert.equal(hasPositionalTargets(['--test-only']), false);
  assert.equal(hasPositionalTargets(['--test-reporter=spec', '--test-concurrency=2']), false);
  assert.equal(hasPositionalTargets(['--test-name-pattern', 'registry']), false);
  assert.equal(hasPositionalTargets(['--test-reporter', 'spec', '--test-reporter-destination', 'stdout']), false);
  assert.equal(hasPositionalTargets(['--test-skip-pattern', 'slow', '-r', './setup.js']), false);
  assert.equal(hasPositionalTargets(['--']), false);
});

test('hasPositionalTargets detects positional test paths and arguments after --', () => {
  assert.equal(hasPositionalTargets(['test/unit/registry.test.js']), true);
  assert.equal(hasPositionalTargets(['--test-only', 'test/unit/registry.test.js']), true);
  assert.equal(hasPositionalTargets(['--test-name-pattern', 'foo', 'test/unit/registry.test.js']), true);
  assert.equal(hasPositionalTargets(['--test-reporter=spec', 'test/unit/registry.test.js']), true);
  assert.equal(hasPositionalTargets(['--', 'test/unit/registry.test.js']), true);
  assert.equal(hasPositionalTargets(['--', '-dashed-file.test.js']), true);
  assert.equal(hasPositionalTargets(['--test-name-pattern', 'foo', '--', 'test/unit/registry.test.js']), true);
});

test('buildCoverageArgs appends SCOPED_COVERAGE_FLAGS and TEST_GLOBS on full runs (Node >= 22.8.0)', () => {
  const args = buildCoverageArgs({ nodeVersion: '22.8.0', extraArgs: [] });
  assert.deepEqual(args, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_FLAGS,
    ...TEST_GLOBS
  ]);

  const flagOnlyArgs = buildCoverageArgs({
    nodeVersion: '22.14.0',
    extraArgs: ['--test-name-pattern', 'registry', '--test-reporter', 'spec']
  });
  assert.deepEqual(flagOnlyArgs, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_FLAGS,
    '--test-name-pattern',
    'registry',
    '--test-reporter',
    'spec',
    ...TEST_GLOBS
  ]);
});

test('buildCoverageArgs omits TEST_GLOBS and global thresholds for targeted runs (Node >= 22.8.0)', () => {
  const args = buildCoverageArgs({
    nodeVersion: '22.8.0',
    extraArgs: ['test/unit/registry.test.js']
  });
  assert.deepEqual(args, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_INCLUDE_FLAGS,
    'test/unit/registry.test.js'
  ]);
  for (const thresholdFlag of SCOPED_COVERAGE_THRESHOLD_FLAGS) {
    assert.equal(args.includes(thresholdFlag), false);
  }
  for (const glob of TEST_GLOBS) {
    assert.equal(args.includes(glob), false);
  }
});

test('buildCoverageArgs handles -- separator as positional target', () => {
  const args = buildCoverageArgs({
    nodeVersion: '22.10.0',
    extraArgs: ['--test-reporter', 'spec', '--', 'test/unit/registry.test.js']
  });
  assert.deepEqual(args, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_INCLUDE_FLAGS,
    '--test-reporter',
    'spec',
    '--',
    'test/unit/registry.test.js'
  ]);
});

test('buildCoverageArgs omits scoped flags on Node < 22.8.0 while preserving target handling', () => {
  const fullArgs = buildCoverageArgs({ nodeVersion: '20.18.0', extraArgs: [] });
  assert.deepEqual(fullArgs, [
    '--test',
    '--experimental-test-coverage',
    ...TEST_GLOBS
  ]);

  const targetedArgs = buildCoverageArgs({
    nodeVersion: '20.18.0',
    extraArgs: ['test/unit/registry.test.js']
  });
  assert.deepEqual(targetedArgs, [
    '--test',
    '--experimental-test-coverage',
    'test/unit/registry.test.js'
  ]);
});

test('SCOPED_COVERAGE_THRESHOLD_FLAGS enforces 90/80/90 global floors and MODULE_COVERAGE_FLOORS covers security modules', () => {
  assert.deepEqual(SCOPED_COVERAGE_THRESHOLD_FLAGS, [
    '--test-coverage-lines=90',
    '--test-coverage-branches=80',
    '--test-coverage-functions=90'
  ]);
  assert.deepEqual(MODULE_COVERAGE_FLOORS, {
    'src/core/policy.js': { lines: 90, branches: 85 },
    'src/live-scraper.js': { lines: 90, branches: 85 },
    'src/core/safe-fs.js': { lines: 90, branches: 85 }
  });
});

test('buildCoverageArgs adds single-pass spec + lcov reporters on full runs and omits them on targeted runs', () => {
  const fullWithLcov = buildCoverageArgs({
    nodeVersion: '22.14.0',
    extraArgs: [],
    lcovDestination: '/tmp/out.lcov'
  });
  assert.deepEqual(fullWithLcov, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_FLAGS,
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    '--test-reporter-destination=/tmp/out.lcov',
    ...TEST_GLOBS
  ]);

  const customReporterWithLcov = buildCoverageArgs({
    nodeVersion: '22.14.0',
    extraArgs: ['--test-reporter', 'tap'],
    lcovDestination: '/tmp/out.lcov'
  });
  assert.deepEqual(customReporterWithLcov, [
    '--test',
    '--experimental-test-coverage',
    ...SCOPED_COVERAGE_FLAGS,
    '--test-reporter',
    'tap',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    '--test-reporter-destination=/tmp/out.lcov',
    ...TEST_GLOBS
  ]);

  const targetedWithLcov = buildCoverageArgs({
    nodeVersion: '22.14.0',
    extraArgs: ['test/unit/registry.test.js'],
    lcovDestination: '/tmp/out.lcov'
  });
  assert.equal(targetedWithLcov.includes('--test-reporter=lcov'), false);
  assert.equal(targetedWithLcov.includes('--test-reporter-destination=/tmp/out.lcov'), false);
});

test('parseLcovReport and normalizeLcovFilePath parse per-file line and branch percentages', () => {
  const sampleLcov = [
    'TN:',
    'SF:src/core/policy.js',
    'FNF:20',
    'FNH:20',
    'BRF:100',
    'BRH:88',
    'LH:95',
    'LF:100',
    'end_of_record',
    'SF:/repo/src\\live-scraper.js',
    'BRF:200',
    'BRH:172',
    'LH:184',
    'LF:200',
    'end_of_record',
    'SF:./src/core/safe-fs.js',
    'BRF:0',
    'BRH:0',
    'LH:92',
    'LF:100',
    'end_of_record'
  ].join('\n');

  assert.equal(normalizeLcovFilePath('/repo/src/core/policy.js', '/repo'), 'src/core/policy.js');
  assert.equal(normalizeLcovFilePath('file:///repo/src/core/policy.js', '/repo'), 'src/core/policy.js');
  const parsed = parseLcovReport(sampleLcov, '/repo');
  assert.equal(parsed.get('src/core/policy.js').linePct, 95);
  assert.equal(parsed.get('src/core/policy.js').branchPct, 88);
  assert.equal(parsed.get('src/live-scraper.js').linePct, 92);
  assert.equal(parsed.get('src/live-scraper.js').branchPct, 86);
  assert.equal(parsed.get('src/core/safe-fs.js').linePct, 92);
  assert.equal(parsed.get('src/core/safe-fs.js').branchPct, 100);
});

test('evaluateModuleCoverageFloors passes when floors are met and reports failing or missing modules', () => {
  const passingMap = parseLcovReport([
    'SF:src/core/policy.js', 'LF:100', 'LH:95', 'BRF:100', 'BRH:88', 'end_of_record',
    'SF:src/live-scraper.js', 'LF:100', 'LH:93', 'BRF:100', 'BRH:86', 'end_of_record',
    'SF:src/core/safe-fs.js', 'LF:100', 'LH:91', 'BRF:100', 'BRH:85', 'end_of_record'
  ].join('\n'));
  const passEval = evaluateModuleCoverageFloors(passingMap, MODULE_COVERAGE_FLOORS);
  assert.equal(passEval.ok, true);
  assert.equal(passEval.failures.length, 0);

  const failingMap = parseLcovReport([
    'SF:src/core/policy.js', 'LF:100', 'LH:86', 'BRF:100', 'BRH:79', 'end_of_record',
    'SF:src/live-scraper.js', 'LF:100', 'LH:93', 'BRF:100', 'BRH:80', 'end_of_record'
  ].join('\n'));
  const failEval = evaluateModuleCoverageFloors(failingMap, MODULE_COVERAGE_FLOORS);
  assert.equal(failEval.ok, false);
  assert.equal(failEval.failures.length, 3);
  assert.match(failEval.failures[0].reason, /src\/core\/policy\.js.*lines 86\.00% < 90%.*branches 79\.00% < 85%/);
  assert.match(failEval.failures[1].reason, /src\/live-scraper\.js.*branches 80\.00% < 85%/);
  assert.match(failEval.failures[2].reason, /src\/core\/safe-fs\.js.*not found/);
});

