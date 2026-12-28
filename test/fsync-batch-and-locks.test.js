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
  renewLock,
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

    // 3. Relaxed mode with explicit { fsync: true }: fsync on lock metadata + every envelope write
    spy.calls = 0;
    await writeMessagesBatch('batch_explicit_true', makeEnvelopes(8, 'exp_true'), {
      meshDir: ctx.meshDir,
      fsync: true
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 9, 'Explicit { fsync: true } in relaxed mode must fsync lock metadata + every envelope');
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

    // 2. Relaxed mode with explicit { fsync: true }: fsyncSync on lock metadata + every envelope
    spy.calls = 0;
    writeMessagesBatchSync('batch_sync_exp_true', makeEnvelopes(5, 'sync_true'), {
      meshDir: ctx.meshDir,
      fsync: true
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 6, 'Explicit { fsync: true } must fsyncSync lock metadata + every envelope');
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
    assert.equal(h1.fsync, true, 'acquireLock must persist fsync: true on returned lockHandle');
    await releaseLock(h1);
    const h2 = await acquireLock('lock_exp_true_2', 3000, { meshDir: ctx.meshDir, fsync: true });
    assert.equal(h2.fsync, true, 'acquireLock (positional ttl) must persist fsync: true on returned lockHandle');
    await releaseLock(h2);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 2, 'Explicit { fsync: true } on acquireLock must fsync metadata.json');
    }

    const hRelaxed = await acquireLock('lock_relaxed_default', { meshDir: ctx.meshDir });
    assert.equal(hRelaxed.fsync, false, 'acquireLock in relaxed mode must persist fsync: false on returned lockHandle');
    await releaseLock(hRelaxed);

    // Strict mode invokes fsync on acquireLock, unless overridden with { fsync: false }
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    const hStrict = await acquireLock('lock_strict', { meshDir: ctx.meshDir });
    assert.equal(hStrict.fsync, true, 'Strict acquireLock must persist fsync: true on returned lockHandle');
    await releaseLock(hStrict);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Strict acquireLock must fsync metadata.json');
    }

    spy.calls = 0;
    const hOverride = await acquireLock('lock_strict_override', { meshDir: ctx.meshDir, fsync: false });
    assert.equal(hOverride.fsync, false, 'acquireLock with { fsync: false } must persist fsync: false on returned lockHandle');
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
    withLockSync('lock_sync_relaxed', (h) => {
      assert.equal(h.fsync, false, 'acquireLockSync in relaxed mode must persist fsync: false on returned lockHandle');
      return 'ok';
    }, { meshDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Relaxed withLockSync must perform 0 fsyncSync calls');
    }

    // Explicit { fsync: true } in relaxed mode
    spy.calls = 0;
    const h1 = acquireLockSync('lock_sync_exp_true', 3000, { meshDir: ctx.meshDir, fsync: true });
    assert.equal(h1.fsync, true, 'acquireLockSync with { fsync: true } must persist fsync: true on returned lockHandle');
    releaseLockSync(h1);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Explicit { fsync: true } on acquireLockSync must fsyncSync metadata.json');
    }

    // Strict mode: fsyncSync called unless overridden with { fsync: false }
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    const hStrict = acquireLockSync('lock_sync_strict', { meshDir: ctx.meshDir });
    assert.equal(hStrict.fsync, true, 'Strict acquireLockSync must persist fsync: true on returned lockHandle');
    releaseLockSync(hStrict);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Strict acquireLockSync must fsyncSync metadata.json');
    }

    spy.calls = 0;
    const hOverride = acquireLockSync('lock_sync_override', { meshDir: ctx.meshDir, fsync: false });
    assert.equal(hOverride.fsync, false, 'acquireLockSync with { fsync: false } must persist fsync: false on returned lockHandle');
    releaseLockSync(hOverride);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Explicit { fsync: false } must override strict mode on acquireLockSync');
    }
  });

  test('renewLock preserves persisted lockHandle.fsync and honors precedence', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-renew-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 1. Relaxed mode with { fsync: true }: manual renewLock calls must fsync
    spy.calls = 0;
    const hRelaxedTrue = await acquireLock('renew_relaxed_true', { meshDir: ctx.meshDir, fsync: true });
    assert.equal(hRelaxedTrue.fsync, true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Initial acquisition with { fsync: true } must fsync once');
    }
    spy.calls = 0;
    for (let i = 0; i < 3; i++) {
      const ok = await renewLock(hRelaxedTrue, 3000);
      assert.equal(ok, true);
    }
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 3, 'renewLock must fsync on every renewal when lockHandle.fsync is true in relaxed mode');
    }
    // Explicit options.fsync overrides lockHandle.fsync
    spy.calls = 0;
    assert.equal(await renewLock(hRelaxedTrue, 3000, { fsync: false }), true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Explicit { fsync: false } on renewLock must override lockHandle.fsync: true');
    }
    await releaseLock(hRelaxedTrue);

    // 2. Strict mode with { fsync: false }: manual renewLock calls must perform 0 fsyncs
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    const hStrictFalse = await acquireLock('renew_strict_false', { meshDir: ctx.meshDir, fsync: false });
    assert.equal(hStrictFalse.fsync, false);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Initial acquisition with { fsync: false } must perform 0 fsyncs');
    }
    for (let i = 0; i < 3; i++) {
      const ok = await renewLock(hStrictFalse, 3000);
      assert.equal(ok, true);
    }
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'renewLock must perform 0 fsyncs when lockHandle.fsync is false in strict mode');
    }
    // Explicit options.fsync overrides lockHandle.fsync
    assert.equal(await renewLock(hStrictFalse, 3000, { fsync: true }), true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Explicit { fsync: true } on renewLock must override lockHandle.fsync: false');
    }

    // 3. Synthetic lockHandle omitting fsync falls back to INTERCOM_FSYNC_MODE
    const syntheticHandle = { lockDir: hStrictFalse.lockDir, token: hStrictFalse.token, ttlMs: hStrictFalse.ttlMs };
    spy.calls = 0;
    assert.equal(await renewLock(syntheticHandle, 3000), true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Synthetic handle without fsync must fall back to strict INTERCOM_FSYNC_MODE');
    }
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    spy.calls = 0;
    assert.equal(await renewLock(syntheticHandle, 3000), true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'Synthetic handle without fsync must fall back to relaxed INTERCOM_FSYNC_MODE');
    }
    await releaseLock(hStrictFalse);

    // 4. Sync-acquired handle also persists fsync for async renewLock even if INTERCOM_FSYNC_MODE changes
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    const hSyncStrict = acquireLockSync('renew_from_sync', { meshDir: ctx.meshDir });
    assert.equal(hSyncStrict.fsync, true);
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    spy.calls = 0;
    assert.equal(await renewLock(hSyncStrict, 3000), true);
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 1, 'Pinned lockHandle.fsync: true must persist even if INTERCOM_FSYNC_MODE changes to relaxed');
    }
    await releaseLock(hSyncStrict);
  });

  test('withLock heartbeat renewals preserve options.fsync in relaxed and strict modes', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-withlock-heartbeat-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 1. Relaxed mode with { fsync: true }: acquisition + every heartbeat renewal must fsync
    spy.calls = 0;
    let relaxedRenewedAt = null;
    await withLock('hb_relaxed_true', async (handle) => {
      assert.equal(handle.fsync, true);
      // Wait for at least 2 heartbeat renewals
      const deadline = Date.now() + 2000;
      let renewals = 0;
      let lastSeen = null;
      while (renewals < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        if (handle.renewedAt && handle.renewedAt !== lastSeen) {
          lastSeen = handle.renewedAt;
          renewals++;
        }
      }
      relaxedRenewedAt = handle.renewedAt;
      assert.ok(renewals >= 2, `Expected at least 2 heartbeat renewals, observed ${renewals}`);
    }, {
      meshDir: ctx.meshDir,
      ttlMs: 300,
      renew: true,
      renewIntervalMs: 30,
      fsync: true
    });
    assert.ok(relaxedRenewedAt !== null, 'Heartbeat must have renewed lock');
    if (process.platform !== 'win32') {
      assert.ok(spy.calls >= 3, `Expected >= 3 fsync calls (1 acquire + >= 2 renewals) in relaxed mode with fsync: true, got ${spy.calls}`);
    }

    // 2. Strict mode with { fsync: false }: 0 fsync calls across acquisition + heartbeat renewals
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    spy.calls = 0;
    let strictRenewals = 0;
    await withLock('hb_strict_false', async (handle) => {
      assert.equal(handle.fsync, false);
      const deadline = Date.now() + 2000;
      let lastSeen = null;
      while (strictRenewals < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        if (handle.renewedAt && handle.renewedAt !== lastSeen) {
          lastSeen = handle.renewedAt;
          strictRenewals++;
        }
      }
      assert.ok(strictRenewals >= 2, `Expected at least 2 heartbeat renewals, observed ${strictRenewals}`);
    }, {
      meshDir: ctx.meshDir,
      ttlMs: 300,
      renew: true,
      renewIntervalMs: 30,
      fsync: false
    });
    if (process.platform !== 'win32') {
      assert.equal(spy.calls, 0, 'withLock heartbeat in strict mode with { fsync: false } must perform 0 fsync calls');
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

  test('regression: 100-message writeMessagesBatch performs 0 fsyncs in relaxed mode and single lock fsync in strict mode', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-batch-regression-');
    const spy = spyAsyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    const count = 100;
    const serialEnvelopes = makeEnvelopes(count, 'serial');
    const batchEnvelopes = makeEnvelopes(count, 'batch');

    spy.calls = 0;
    for (let i = 0; i < count; i++) {
      await writeMessage('bench_serial_peer', serialEnvelopes[i], { meshDir: ctx.meshDir });
    }
    const serialFsyncs = spy.calls;

    spy.calls = 0;
    const batchRes = await writeMessagesBatch('bench_batch_peer', batchEnvelopes, { meshDir: ctx.meshDir });
    const batchFsyncs = spy.calls;
    assert.equal(batchRes.length, count);

    if (process.platform !== 'win32') {
      assert.equal(serialFsyncs, 0, 'Serial writeMessage in relaxed mode must perform 0 fsyncs');
      assert.equal(batchFsyncs, 0, 'writeMessagesBatch in relaxed mode must perform 0 fsyncs');

      // Explicit { fsync: true } on a 10-message batch must fsync exactly 1 lock metadata + 10 envelopes
      spy.calls = 0;
      const strictRes = await writeMessagesBatch('bench_strict_peer', makeEnvelopes(10, 'strict'), {
        meshDir: ctx.meshDir,
        fsync: true
      });
      assert.equal(strictRes.length, 10);
      assert.equal(spy.calls, 11, 'writeMessagesBatch with fsync: true must perform exactly 1 lock fsync + N envelope fsyncs');
    }
  });
});
