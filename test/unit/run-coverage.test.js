// test/unit/run-coverage.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TEST_GLOBS,
  SCOPED_COVERAGE_INCLUDE_FLAGS,
  SCOPED_COVERAGE_THRESHOLD_FLAGS,
  SCOPED_COVERAGE_FLAGS,
  hasPositionalTargets,
  buildCoverageArgs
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
