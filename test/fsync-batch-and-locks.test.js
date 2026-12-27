/**
 * test/fsync-batch-and-locks.test.js
 *
 * Verifies INTERCOM_FSYNC_MODE and options.fsync handling across:
 * - writeMessagesBatch / writeMessagesBatchSync
 * - acquireLock / withLock / acquireLockSync / withLockSync
 * - writeMessagesBatch async inbox creation, cooperative lock renewal, and lease-loss abort
 * - safeAtomicWriteFile / safeAtomicWriteFileSync default fsync: true preservation
 * - Relaxed-mode batch throughput regression check
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

const {
  writeMessage,
  writeMessagesBatch,
  writeMessagesBatchSync,
  acquireLock,
  releaseLock,
  acquireLockSync,
  releaseLockSync,
  withLock,
  withLockSync,
  readInboxAsync
} = require('../src/core/mesh');
const {
  safeAtomicWriteFile,
  safeAtomicWriteFileSync
} = require('../src/core/safe-fs');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function spyAsyncFsync(t) {
  const origOpen = fs.promises.open;
  const counter = { calls: 0 };

  fs.promises.open = async (...args) => {
    const handle = await origOpen.apply(fs.promises, args);
    const origSync = handle.sync.bind(handle);
    handle.sync = async (...syncArgs) => {
      counter.calls++;
      return origSync(...syncArgs);
    };
    return handle;
  };

  t.after(() => {
    fs.promises.open = origOpen;
  });

  return counter;
}

function spySyncFsync(t) {
  const origFsyncSync = fs.fsyncSync;
  const counter = { calls: 0 };

  fs.fsyncSync = (...args) => {
    counter.calls++;
    return origFsyncSync.apply(fs, args);
  };

  t.after(() => {
    fs.fsyncSync = origFsyncSync;
  });

  return counter;
}

function setFsyncModeForTest(t, mode) {
  const prev = process.env.INTERCOM_FSYNC_MODE;
  if (mode === undefined) {
    delete process.env.INTERCOM_FSYNC_MODE;
  } else {
    process.env.INTERCOM_FSYNC_MODE = mode;
  }
  t.after(() => {
    if (prev === undefined) {
      delete process.env.INTERCOM_FSYNC_MODE;
    } else {
      process.env.INTERCOM_FSYNC_MODE = prev;
    }
  });
}

function makeEnvelopes(count, prefix = 'msg') {
  return Array.from({ length: count }, (_, i) => ({
    sender: 'batch_tester',
    type: 'task_dispatch',
    payload: { seq: i, label: `${prefix}_${i}` }
  }));
}

describe('Fsync mode in batch writes and CAS lock acquisition', () => {
  test('writeMessagesBatch honors relaxed mode, strict mode, and explicit options.fsync', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-batch-async-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 1. Relaxed mode: 0 fsync calls across lock acquisition + 100 envelope writes
    spy.calls = 0;
    const relaxedRes = await writeMessagesBatch('batch_relaxed', makeEnvelopes(100, 'relaxed'), {
      meshDir: ctx.meshDir
    });
    assert.equal(relaxedRes.length, 100);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Relaxed writeMessagesBatch must perform 0 fsync calls');
    }

    // 2. Relaxed mode with explicit { fsync: false }: 0 fsync calls
    spy.calls = 0;
    await writeMessagesBatch('batch_explicit_false', makeEnvelopes(10, 'exp_false'), {
      meshDir: ctx.meshDir,
      fsync: false
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Explicit { fsync: false } must perform 0 fsync calls');
    }

    // 3. Relaxed mode with explicit { fsync: true }: fsync on every envelope write
    spy.calls = 0;
    await writeMessagesBatch('batch_explicit_true', makeEnvelopes(8, 'exp_true'), {
      meshDir: ctx.meshDir,
      fsync: true
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 8, 'Explicit { fsync: true } in relaxed mode must fsync every envelope');
    }

    // 4. Strict mode: fsync on lock metadata + every envelope write
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    await writeMessagesBatch('batch_strict', makeEnvelopes(6, 'strict'), {
      meshDir: ctx.meshDir
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 7, 'Strict writeMessagesBatch must fsync lock metadata + every envelope');
    }
  });

  test('writeMessagesBatchSync honors relaxed mode, strict mode, and explicit options.fsync', (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-batch-sync-');
    const spy = spySyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 1. Relaxed mode: 0 fsyncSync calls
    spy.calls = 0;
    const relaxedRes = writeMessagesBatchSync('batch_sync_relaxed', makeEnvelopes(20, 'sync_rel'), {
      meshDir: ctx.meshDir
    });
    assert.equal(relaxedRes.length, 20);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Relaxed writeMessagesBatchSync must perform 0 fsyncSync calls');
    }

    // 2. Relaxed mode with explicit { fsync: true }: fsyncSync on every envelope
    spy.calls = 0;
    writeMessagesBatchSync('batch_sync_exp_true', makeEnvelopes(5, 'sync_true'), {
      meshDir: ctx.meshDir,
      fsync: true
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 5, 'Explicit { fsync: true } must fsyncSync every envelope');
    }

    // 3. Strict mode: fsyncSync on lock metadata + every envelope
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    writeMessagesBatchSync('batch_sync_strict', makeEnvelopes(5, 'sync_strict'), {
      meshDir: ctx.meshDir
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 6, 'Strict writeMessagesBatchSync must fsyncSync lock metadata + every envelope');
    }
  });

  test('acquireLock and withLock honor INTERCOM_FSYNC_MODE and options.fsync', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-lock-async-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 50 uncontended withLock cycles in relaxed mode perform 0 fsync calls
    spy.calls = 0;
    for (let i = 0; i < 50; i++) {
      await withLock('lock_relaxed_cycle', async () => 'ok', { meshDir: ctx.meshDir });
    }
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, '50 relaxed withLock cycles must perform 0 fsync calls');
    }

    // Explicit { fsync: true } in relaxed mode (both object and positional ttl forms)
    spy.calls = 0;
    const h1 = await acquireLock('lock_exp_true_1', { meshDir: ctx.meshDir, fsync: true });
    await releaseLock(h1);
    const h2 = await acquireLock('lock_exp_true_2', 3000, { meshDir: ctx.meshDir, fsync: true });
    await releaseLock(h2);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 2, 'Explicit { fsync: true } on acquireLock must fsync metadata.json');
    }

    // Strict mode invokes fsync on acquireLock, unless overridden with { fsync: false }
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    const hStrict = await acquireLock('lock_strict', { meshDir: ctx.meshDir });
    await releaseLock(hStrict);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Strict acquireLock must fsync metadata.json');
    }

    spy.calls = 0;
    const hOverride = await acquireLock('lock_strict_override', { meshDir: ctx.meshDir, fsync: false });
    await releaseLock(hOverride);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Explicit { fsync: false } must override strict mode on acquireLock');
    }
  });

  test('acquireLockSync and withLockSync honor INTERCOM_FSYNC_MODE and options.fsync', (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-lock-sync-');
    const spy = spySyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // Relaxed mode: 0 fsyncSync calls
    spy.calls = 0;
    withLockSync('lock_sync_relaxed', () => 'ok', { meshDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Relaxed withLockSync must perform 0 fsyncSync calls');
    }

    // Explicit { fsync: true } in relaxed mode
    spy.calls = 0;
    const h1 = acquireLockSync('lock_sync_exp_true', 3000, { meshDir: ctx.meshDir, fsync: true });
    releaseLockSync(h1);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Explicit { fsync: true } on acquireLockSync must fsyncSync metadata.json');
    }

    // Strict mode: fsyncSync called unless overridden with { fsync: false }
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    const hStrict = acquireLockSync('lock_sync_strict', { meshDir: ctx.meshDir });
    releaseLockSync(hStrict);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Strict acquireLockSync must fsyncSync metadata.json');
    }

    spy.calls = 0;
    const hOverride = acquireLockSync('lock_sync_override', { meshDir: ctx.meshDir, fsync: false });
    releaseLockSync(hOverride);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Explicit { fsync: false } must override strict mode on acquireLockSync');
    }
  });

  test('writeMessagesBatch uses async inbox dir creation and aborts if lock lease is lost mid-batch', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-batch-lease-');
    setFsyncModeForTest(t, 'relaxed');

    // Verify getInboxDirAsync is used (no synchronous mkdirSync on the recipient inbox path)
    const recipient = 'lease_abort_agent';
    const expectedInboxDir = path.join(ctx.meshDir, 'inbox', recipient);
    const origMkdirSync = fs.mkdirSync;
    let syncInboxMkdirCalls = 0;
    fs.mkdirSync = (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(expectedInboxDir)) {
        syncInboxMkdirCalls++;
      }
      return origMkdirSync.call(fs, targetPath, ...rest);
    };

    // Intercept fs.promises.rename to steal lock ownership after the first envelope write
    // and wait long enough for the cooperative lease renewal timer to detect lease loss.
    const origRename = fs.promises.rename;
    const lockMetaPath = path.join(ctx.meshDir, 'locks', `${recipient}.lock`, 'metadata.json');
    let envelopeRenames = 0;
    let stolenToken = null;

    fs.promises.rename = async (oldPath, newPath) => {
      const result = await origRename.call(fs.promises, oldPath, newPath);
      if (String(newPath).startsWith(expectedInboxDir) && String(newPath).endsWith('.json')) {
        envelopeRenames++;
        if (envelopeRenames === 1 && fs.existsSync(lockMetaPath)) {
          const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
          stolenToken = crypto.randomUUID();
          fs.writeFileSync(lockMetaPath, JSON.stringify({
            ...meta,
            token: stolenToken,
            createdAt: Date.now()
          }, null, 2), 'utf8');
          // Wait past renewIntervalMs (25ms) so withLock heartbeat runs renewLock and sets leaseLost=true
          await new Promise((r) => setTimeout(r, 90));
        }
      }
      return result;
    };

    t.after(async () => {
      fs.mkdirSync = origMkdirSync;
      fs.promises.rename = origRename;
      if (stolenToken) {
        await releaseLock({ lockDir: path.dirname(lockMetaPath), token: stolenToken });
      }
    });

    await assert.rejects(
      () => writeMessagesBatch(recipient, makeEnvelopes(5, 'lease'), {
        meshDir: ctx.meshDir,
        lockTtlMs: 120,
        renewIntervalMs: 25
      }),
      /Lock lease lost/i,
      'writeMessagesBatch must abort when lockHandle.leaseLost becomes true'
    );

    assert.equal(syncInboxMkdirCalls, 0, 'writeMessagesBatch must not call synchronous mkdirSync for inboxDir');
    assert.equal(envelopeRenames, 1, 'writeMessagesBatch must stop writing remaining envelopes after lease loss');

    const delivered = await readInboxAsync(recipient, { meshDir: ctx.meshDir });
    assert.equal(delivered.length, 1, 'Only envelopes written before lease loss should exist in inbox');
  });

  test('safeAtomicWriteFile and safeAtomicWriteFileSync still default to fsync: true in relaxed mode', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-safefs-default-');
    const asyncSpy = spyAsyncFsync(t);
    const syncSpy = spySyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    const asyncTarget = path.join(ctx.meshDir, 'default-async.json');
    asyncSpy.calls = 0;
    await safeAtomicWriteFile(asyncTarget, '{"ok":true}', { baseDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 1, 'safeAtomicWriteFile must keep fsync: true default when omitted');
    }

    const syncTarget = path.join(ctx.meshDir, 'default-sync.json');
    syncSpy.calls = 0;
    safeAtomicWriteFileSync(syncTarget, '{"ok":true}', { baseDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(syncSpy.calls, 1, 'safeAtomicWriteFileSync must keep fsync: true default when omitted');
    }
  });

  test('regression: 100-message writeMessagesBatch performs 0 fsyncs and outperforms 100 serial writeMessage calls in relaxed mode', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-batch-regression-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // Warmup both paths to avoid one-time JIT/dir creation bias
    await writeMessage('warmup_serial', { sender: 'bench', payload: { w: 1 } }, { meshDir: ctx.meshDir });
    await writeMessagesBatch('warmup_batch', [{ sender: 'bench', payload: { w: 1 } }], { meshDir: ctx.meshDir });

    const count = 100;
    const serialEnvelopes = makeEnvelopes(count, 'serial');
    const batchEnvelopes = makeEnvelopes(count, 'batch');

    spy.calls = 0;
    const tSerialStart = performance.now();
    for (let i = 0; i < count; i++) {
      await writeMessage('bench_serial_peer', serialEnvelopes[i], { meshDir: ctx.meshDir });
    }
    const serialMs = performance.now() - tSerialStart;
    const serialFsyncs = spy.calls;

    spy.calls = 0;
    const tBatchStart = performance.now();
    await writeMessagesBatch('bench_batch_peer', batchEnvelopes, { meshDir: ctx.meshDir });
    const batchMs = performance.now() - tBatchStart;
    const batchFsyncs = spy.calls;

    if (process.platform !== 'win32') {
      assert.equal(serialFsyncs, 0, 'Serial writeMessage in relaxed mode must perform 0 fsyncs');
      assert.equal(batchFsyncs, 0, 'writeMessagesBatch in relaxed mode must perform 0 fsyncs');
    }
    assert.ok(
      batchMs < serialMs,
      `Expected 100-message writeMessagesBatch (${batchMs.toFixed(1)}ms) to be faster than 100 serial writeMessage calls (${serialMs.toFixed(1)}ms)`
    );
  });
});
