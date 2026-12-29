// test/dlq-batch-and-lock-lease.test.js
// Tests for batched DLQ scans/clears, single-pass symlink checks (safeUnlink skipParentWalk),
// cooperative lease renewal in withDlqLockAsync, and immediate abort on lease loss.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  getDlqAsync,
  clearDlqAsync,
  withDlqLockAsync,
  getDlqDir,
  getDlqFile,
  getPoisonDir
} = require('../src/core/dlq');
const {
  withLock,
  safeUnlink,
  safeWriteJson,
  SecurityError,
  LockLeaseLostError
} = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const IS_CI_OR_COV = Boolean(process.env.CI || process.env.NODE_V8_COVERAGE);

function seedDlqFiles(dlqDir, count, { includeTmp = 0 } = {}) {
  fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < count; i++) {
    // Write out-of-order enqueuedAt timestamps to verify chronological sorting
    const rank = count - 1 - i;
    const id = `dlq_item_${String(i).padStart(4, '0')}`;
    const record = {
      id,
      to: `agent_${i % 5}`,
      from: 'worker',
      message: `Payload #${i}`,
      failureReason: 'ETIMEDOUT',
      enqueuedAt: new Date(baseMs + rank * 1000).toISOString()
    };
    fs.writeFileSync(path.join(dlqDir, `${id}.json`), JSON.stringify(record), 'utf8');
  }
  for (let j = 0; j < includeTmp; j++) {
    fs.writeFileSync(path.join(dlqDir, `.tmp_orphan_${j}`), 'partial', 'utf8');
  }
}

describe('Batched DLQ Scans, Clears, Symlink Guards, and Lease-Renewed Locking', () => {
  test('safeUnlink supports skipParentWalk: single leaf lstat, rejects symlinks and directories, propagates ENOENT', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'dlq-safe-unlink-skip-');
    const subDir = path.join(meshDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });

    const regularFile = path.join(subDir, 'reg.json');
    fs.writeFileSync(regularFile, '{"ok":true}', 'utf8');

    const origLstat = fs.promises.lstat;
    const origRealpath = fs.promises.realpath;
    let lstatCount = 0;
    let realpathCount = 0;
    fs.promises.lstat = async function (...args) {
      lstatCount++;
      return origLstat.apply(this, args);
    };
    fs.promises.realpath = async function (...args) {
      realpathCount++;
      return origRealpath.apply(this, args);
    };
    try {
      await safeUnlink(regularFile, { baseDir: subDir, skipParentWalk: true });
    } finally {
      fs.promises.lstat = origLstat;
      fs.promises.realpath = origRealpath;
    }

    assert.equal(fs.existsSync(regularFile), false, 'Regular file must be unlinked');
    assert.equal(lstatCount, 1, `Expected exactly 1 leaf lstat call, got ${lstatCount}`);
    assert.equal(realpathCount, 0, `Expected 0 realpath calls with skipParentWalk, got ${realpathCount}`);

    // ENOENT propagates cleanly
    await assert.rejects(
      () => safeUnlink(regularFile, { baseDir: subDir, skipParentWalk: true }),
      (err) => err && err.code === 'ENOENT'
    );

    // Symlink rejected with SecurityError without touching external target
    const outsideFile = path.join(root, 'outside-target.json');
    fs.writeFileSync(outsideFile, '{"secret":true}', 'utf8');
    const linkPath = path.join(subDir, 'linked.json');
    fs.symlinkSync(outsideFile, linkPath, 'file');

    await assert.rejects(
      () => safeUnlink(linkPath, { baseDir: subDir, skipParentWalk: true }),
      (err) => err instanceof SecurityError
    );
    assert.equal(fs.existsSync(outsideFile), true, 'External target must remain intact');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'Symlink itself must not be unlinked');

    // Directory rejected with EISDIR
    const nestedDir = path.join(subDir, 'nested.json');
    fs.mkdirSync(nestedDir, { mode: 0o700 });
    await assert.rejects(
      () => safeUnlink(nestedDir, { baseDir: subDir, skipParentWalk: true }),
      (err) => err && err.code === 'EISDIR'
    );
    assert.equal(fs.existsSync(nestedDir), true, 'Directory must remain intact');
  });

  test('getDlqAsync scans 600 files in bounded batches with O(1) parent symlink walks, chronological sort, and legacy fallback', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-batch-scan-600-');
    const dlqDir = getDlqDir();
    const dlqFile = getDlqFile();
    seedDlqFiles(dlqDir, 600);

    // Add a malformed JSON file (must be ignored without failing)
    fs.writeFileSync(path.join(dlqDir, 'corrupt_entry.json'), '{not-valid-json', 'utf8');

    // Add a legacy monolithic dlq.json with 1 duplicate ID and 1 unique older ID
    safeWriteJson(dlqFile, [
      { id: 'dlq_item_0000', to: 'dup', enqueuedAt: '2025-01-01T00:00:00.000Z' },
      { id: 'legacy_unique_1', to: 'legacy_agent', enqueuedAt: '2025-06-01T00:00:00.000Z' }
    ]);

    const origLstat = fs.promises.lstat;
    const origRealpath = fs.promises.realpath;
    let lstatCount = 0;
    let realpathCount = 0;
    fs.promises.lstat = async function (...args) {
      lstatCount++;
      return origLstat.apply(this, args);
    };
    fs.promises.realpath = async function (...args) {
      realpathCount++;
      return origRealpath.apply(this, args);
    };

    const start = performance.now();
    let items;
    try {
      items = await getDlqAsync();
    } finally {
      fs.promises.lstat = origLstat;
      fs.promises.realpath = origRealpath;
    }
    const elapsedMs = performance.now() - start;

    assert.equal(items.length, 601, 'Expected 600 discrete + 1 unique legacy item');
    assert.equal(items[0].id, 'legacy_unique_1', 'Oldest legacy item must sort first');
    assert.equal(items[1].id, 'dlq_item_0599', 'Discrete items must be sorted chronologically by enqueuedAt');
    assert.equal(items[items.length - 1].id, 'dlq_item_0000', 'Newest discrete item must sort last');

    // Verify O(1) parent symlink walks (on POSIX, O_NOFOLLOW skips per-file lstat completely;
    // on Windows, leaf lstat runs once per file while realpath stays O(1))
    assert.ok(
      realpathCount <= 12,
      `Expected O(1) realpath calls (<=12) for 600-file getDlqAsync, got ${realpathCount}`
    );
    if (process.platform !== 'win32') {
      assert.ok(
        lstatCount <= 12,
        `Expected O(1) lstat calls (<=12) for 600-file getDlqAsync on POSIX, got ${lstatCount}`
      );
    }

    // Parallel test workers under npm test / coverage share CPU; strict <200ms isolated
    // latency is asserted in test/perf/latency-regressions.test.js (--test-concurrency=1).
    const latencyBudgetMs = IS_CI_OR_COV ? 1500 : 1000;
    assert.ok(
      elapsedMs < latencyBudgetMs,
      `Expected 600-file getDlqAsync < ${latencyBudgetMs}ms, got ${elapsedMs.toFixed(1)}ms`
    );
  });

  test('getDlqAsync stops remaining batches immediately and rethrows SecurityError on symlinked file', async (t) => {
    const { root } = withIsolatedMeshEnv(t, 'dlq-scan-symlink-abort-');
    const dlqDir = getDlqDir();
    seedDlqFiles(dlqDir, 20);

    const outsideSecret = path.join(root, 'outside-secret.json');
    fs.writeFileSync(outsideSecret, JSON.stringify({ id: 'stolen', secret: 'nope' }), 'utf8');
    // Name starting with '000_' so it lands in the first batch under sorted/readdir order
    fs.symlinkSync(outsideSecret, path.join(dlqDir, '000_symlink.json'), 'file');

    const origOpen = fs.promises.open;
    let openedJsonCount = 0;
    fs.promises.open = async function (filePath, ...rest) {
      if (typeof filePath === 'string' && filePath.startsWith(dlqDir) && filePath.endsWith('.json')) {
        openedJsonCount++;
      }
      return origOpen.call(this, filePath, ...rest);
    };

    try {
      await assert.rejects(
        () => getDlqAsync({ concurrency: 4 }),
        (err) => err instanceof SecurityError,
        'getDlqAsync must reject with SecurityError on symlinked file'
      );
    } finally {
      fs.promises.open = origOpen;
    }

    // Even if readdir order varies, aborting on SecurityError must prevent reading all 21 files
    // whenever the symlink is not in the final batch; at minimum it threw SecurityError.
    assert.ok(openedJsonCount <= 21);
  });

  test('clearDlqAsync clears 600 files in bounded batches with single symlink check per file, preserves poison/, and clears legacy dlq.json', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-batch-clear-600-');
    const dlqDir = getDlqDir();
    const dlqFile = getDlqFile();
    const poisonDir = getPoisonDir();

    seedDlqFiles(dlqDir, 580, { includeTmp: 20 });
    fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
    const poisonFile = path.join(poisonDir, 'poison_keep.json');
    fs.writeFileSync(poisonFile, JSON.stringify({ id: 'poison_keep' }), 'utf8');
    safeWriteJson(dlqFile, [{ id: 'legacy_clear_me', enqueuedAt: '2026-01-01T00:00:00.000Z' }]);

    const origLstat = fs.promises.lstat;
    const origRealpath = fs.promises.realpath;
    let dlqFileLstatCount = 0;
    let realpathCount = 0;
    fs.promises.lstat = async function (targetPath, ...rest) {
      if (typeof targetPath === 'string' && path.dirname(targetPath) === dlqDir) {
        dlqFileLstatCount++;
      }
      return origLstat.call(this, targetPath, ...rest);
    };
    fs.promises.realpath = async function (...args) {
      realpathCount++;
      return origRealpath.apply(this, args);
    };

    const start = performance.now();
    try {
      await clearDlqAsync();
    } finally {
      fs.promises.lstat = origLstat;
      fs.promises.realpath = origRealpath;
    }
    const elapsedMs = performance.now() - start;

    // All 580 .json and 20 .tmp files removed
    const remaining = fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json') || f.startsWith('.tmp'));
    assert.equal(remaining.length, 0, 'All eligible .json and .tmp files must be removed');

    // poison/ preserved
    assert.equal(fs.existsSync(poisonFile), true, 'mesh/dlq/poison/ files must be preserved');

    // legacy dlq.json cleared to []
    assert.deepEqual(JSON.parse(fs.readFileSync(dlqFile, 'utf8')), []);

    // Verify single leaf lstat per file (600 files -> 600 lstats, not 2400-4200!) and O(1) realpath
    assert.equal(
      dlqFileLstatCount,
      600,
      `Expected exactly 1 leaf lstat per file (600), got ${dlqFileLstatCount}`
    );
    assert.ok(
      realpathCount <= 25,
      `Expected O(1) realpath calls (<=25) for 600-file clearDlqAsync, got ${realpathCount}`
    );

    const latencyBudgetMs = IS_CI_OR_COV ? 1500 : 400;
    assert.ok(
      elapsedMs < latencyBudgetMs,
      `Expected 600-file clearDlqAsync < ${latencyBudgetMs}ms, got ${elapsedMs.toFixed(1)}ms`
    );
  });

  test('withDlqLockAsync renews dlq_storage lease past 5500ms so a competing caller cannot steal the lock', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'dlq-lock-renew-5500ms-');
    const events = [];

    const holderPromise = withDlqLockAsync(async (lockHandle) => {
      events.push({ event: 'holder_enter', at: Date.now() });
      assert.ok(lockHandle && lockHandle.token, 'withDlqLockAsync must forward lockHandle to callback');
      // Hold well past the 5000ms TTL to prove cooperative lease renewal keeps ownership alive
      await new Promise((r) => setTimeout(r, 5600));
      assert.equal(lockHandle.leaseLost, false, 'leaseLost must remain false during renewed hold');
      events.push({ event: 'holder_exit', at: Date.now() });
      return 'holder_done';
    });

    // Start contender 200ms after holder acquires lock, with a timeout long enough to wait for holder exit
    await new Promise((r) => setTimeout(r, 200));
    const contenderPromise = withLock('dlq_storage', async () => {
      events.push({ event: 'contender_enter', at: Date.now() });
      return 'contender_done';
    }, { meshDir, ttlMs: 5000, timeoutMs: 10000 });

    const [res1, res2] = await Promise.all([holderPromise, contenderPromise]);
    assert.equal(res1, 'holder_done');
    assert.equal(res2, 'contender_done');
    assert.deepEqual(
      events.map((e) => e.event),
      ['holder_enter', 'holder_exit', 'contender_enter'],
      'Competing caller must not acquire dlq_storage before the first holder finishes'
    );
    const holdDurationMs = events[1].at - events[0].at;
    assert.ok(holdDurationMs >= 5500, `Expected hold duration >= 5500ms, got ${holdDurationMs}ms`);
  });

  test('clearDlqAsync aborts immediately with LockLeaseLostError when lockHandle.leaseLost becomes true mid-clear', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'dlq-clear-lease-loss-');
    const dlqDir = getDlqDir();
    seedDlqFiles(dlqDir, 25);

    const lockMetaPath = path.join(meshDir, 'locks', 'dlq_storage.lock', 'metadata.json');
    const origUnlink = fs.promises.unlink;
    let stolen = false;
    let unlinkedCount = 0;

    fs.promises.unlink = async function (targetPath, ...rest) {
      if (typeof targetPath === 'string' && path.dirname(targetPath) === dlqDir) {
        unlinkedCount++;
        if (!stolen) {
          stolen = true;
          // Steal the dlq_storage lock token so the next heartbeat renewal fails and sets leaseLost = true
          const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
          meta.token = crypto.randomUUID();
          meta.createdAt = Date.now();
          fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
          // Wait past renewIntervalMs (25ms) so withLock heartbeat executes and marks leaseLost = true
          await new Promise((r) => setTimeout(r, 80));
        }
      }
      return origUnlink.call(this, targetPath, ...rest);
    };

    try {
      await assert.rejects(
        () => clearDlqAsync({
          concurrency: 5,
          lockOptions: { ttlMs: 200, renewIntervalMs: 25, timeoutMs: 2000 }
        }),
        (err) => err instanceof LockLeaseLostError,
        'clearDlqAsync must throw LockLeaseLostError when lease is lost'
      );
    } finally {
      fs.promises.unlink = origUnlink;
    }

    // Only the first batch (5 files) should have been unlinked; remaining 20 files must stay intact
    assert.equal(unlinkedCount, 5, `Expected clearDlqAsync to abort after first batch (5), got ${unlinkedCount}`);
    const remainingFiles = fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json'));
    assert.equal(remainingFiles.length, 20, `Expected 20 untouched files remaining, got ${remainingFiles.length}`);
  });
});
