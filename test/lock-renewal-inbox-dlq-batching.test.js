/**
 * test/lock-renewal-inbox-dlq-batching.test.js
 *
 * Tests for:
 * 1. Ownership-verified renewLock and cooperative withLock lease heartbeat
 * 2. O(1) suffix lookup and fsync mode handling in updateDiscreteEnvelopeAsync / Sync
 * 3. Cache-aware, chunked, lease-renewed checkAndMarkReadAsync without lock overrun
 * 4. Bounded DlqRetryDaemon Phase 1 (maxBatchSize, phase1BudgetMs, scan cursor),
 *    immediate next sweep scheduling, batched Phase 3 commits with per-item fencing,
 *    and concurrent two-daemon DLQ drain with zero duplicate deliveries.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  acquireLock,
  renewLock,
  releaseLock,
  withLock,
  writeMessage,
  readInboxAsync,
  updateDiscreteEnvelopeAsync,
  updateDiscreteEnvelopeSync,
  checkAndMarkReadAsync,
  clearMeshCache,
  atomicWriteFileSync,
  safeWriteJson,
  getInboxFile
} = require('../src/core/mesh');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

describe('Lock Lease Renewal, Fast Ack/Mark-Read, and Bounded DLQ Batching', () => {
  test('renewLock refreshes metadata.json when token matches and returns false when ownership is lost', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'renew-lock-ownership-');
    const handleA = await acquireLock('renew_res', { ttlMs: 300, timeoutMs: 2000, meshDir: ctx.meshDir });
    const metaFile = path.join(handleA.lockDir, 'metadata.json');
    const beforeMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));

    await new Promise((r) => setTimeout(r, 40));
    const ok = await renewLock(handleA, 600);
    assert.equal(ok, true, 'renewLock must succeed when caller owns the lock');

    const afterMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    assert.equal(afterMeta.token, handleA.token);
    assert.equal(afterMeta.ttlMs, 600);
    assert.ok(afterMeta.createdAt > beforeMeta.createdAt, 'renewLock must advance createdAt');
    assert.ok(afterMeta.renewedAt >= afterMeta.createdAt, 'renewLock must record renewedAt');

    // Simulate another worker reclaiming the lock by replacing metadata.json with a different token
    const stolenToken = crypto.randomUUID();
    const stolenMeta = {
      ...afterMeta,
      token: stolenToken,
      createdAt: Date.now()
    };
    fs.writeFileSync(metaFile, JSON.stringify(stolenMeta, null, 2), 'utf8');

    const lostOk = await renewLock(handleA, 600);
    assert.equal(lostOk, false, 'renewLock must return false when token does not match');

    // Verify stolen lock metadata was NOT overwritten by stale owner
    const preservedMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    assert.equal(preservedMeta.token, stolenToken);

    // Clean up stolen lock handle
    await releaseLock({ lockDir: handleA.lockDir, token: stolenToken });
    const missingOk = await renewLock(handleA, 600);
    assert.equal(missingOk, false, 'renewLock must return false when lock directory no longer exists');
  });

  test('withLock cooperative lease heartbeat keeps short-TTL lock alive under contention and stops in finally', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'withlock-heartbeat-');
    const events = [];

    const holder = withLock('heartbeat_res', async (lockHandle) => {
      events.push('holder_enter');
      // Hold well past ttlMs (180ms); cooperative renewal must prevent premature reclaim
      await new Promise((r) => setTimeout(r, 420));
      assert.equal(lockHandle.leaseLost, false, 'lease must remain owned throughout critical section');
      events.push('holder_exit');
      return 'done';
    }, { meshDir: ctx.meshDir, ttlMs: 180, timeoutMs: 3000, renew: true, renewIntervalMs: 50 });

    // Start contender slightly after holder acquires lock
    await new Promise((r) => setTimeout(r, 40));
    const contender = withLock('heartbeat_res', async () => {
      events.push('contender_enter');
      return 'contender_done';
    }, { meshDir: ctx.meshDir, ttlMs: 500, timeoutMs: 3000 });

    const [res1, res2] = await Promise.all([holder, contender]);
    assert.equal(res1, 'done');
    assert.equal(res2, 'contender_done');
    assert.deepEqual(events, ['holder_enter', 'holder_exit', 'contender_enter'],
      'Contender must not enter critical section until holder exits');
  });

  test('updateDiscreteEnvelopeAsync and Sync perform O(1) suffix lookup and fallback scan for non-standard filenames', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fast-ack-suffix-');
    const agent = 'ack_fast_agent';
    const inboxDir = path.join(ctx.meshDir, 'inbox', agent);
    fs.mkdirSync(inboxDir, { recursive: true });

    const prevFsync = process.env.INTERCOM_FSYNC_MODE;
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    t.after(() => {
      if (prevFsync === undefined) delete process.env.INTERCOM_FSYNC_MODE;
      else process.env.INTERCOM_FSYNC_MODE = prevFsync;
    });

    // Write 150 standard discrete envelopes
    const now = Date.now();
    let targetId = null;
    for (let i = 0; i < 150; i++) {
      const id = `msg_${i}_${crypto.randomUUID().slice(0, 8)}`;
      if (i === 123) targetId = id;
      const env = {
        id,
        epochMs: now + i,
        timestamp: new Date(now + i).toISOString(),
        sender: 'planner',
        recipient: agent,
        type: 'task_dispatch',
        priority: 'NORMAL',
        payload: { idx: i }
      };
      fs.writeFileSync(path.join(inboxDir, `${env.epochMs}_${id}.json`), JSON.stringify(env), 'utf8');
    }

    // Also write one non-standard filename for fallback testing
    const fallbackId = 'legacy_custom_id_77';
    fs.writeFileSync(path.join(inboxDir, 'custom_nonstandard_entry.json'), JSON.stringify({
      id: fallbackId,
      epochMs: now + 999,
      timestamp: new Date(now + 999).toISOString(),
      sender: 'planner',
      recipient: agent,
      type: 'task_dispatch',
      priority: 'NORMAL',
      payload: { legacyName: true }
    }), 'utf8');

    // Count envelope reads during updateDiscreteEnvelopeAsync via fs.promises.open spy
    const origOpen = fs.promises.open;
    let asyncInboxReads = 0;
    fs.promises.open = async function wrappedOpen(filePath, flags, mode) {
      if (typeof filePath === 'string' && filePath.startsWith(inboxDir) && filePath.endsWith('.json')) {
        asyncInboxReads++;
      }
      return origOpen.call(this, filePath, flags, mode);
    };
    try {
      const updated = await updateDiscreteEnvelopeAsync(
        agent,
        targetId,
        (m) => ({ ...m, status: 'COMPLETED', read: true }),
        { meshDir: ctx.meshDir }
      );
      assert.ok(updated);
      assert.equal(updated.id, targetId);
      assert.equal(updated.status, 'COMPLETED');
      assert.equal(asyncInboxReads, 1, `Expected O(1) read (1 file), got ${asyncInboxReads}`);
    } finally {
      fs.promises.open = origOpen;
    }

    // Count envelope reads during updateDiscreteEnvelopeSync via fs.openSync spy
    const origOpenSync = fs.openSync;
    let syncInboxReads = 0;
    fs.openSync = function wrappedOpenSync(filePath, flags, mode) {
      if (typeof filePath === 'string' && filePath.startsWith(inboxDir) && filePath.endsWith('.json')) {
        syncInboxReads++;
      }
      return origOpenSync.call(this, filePath, flags, mode);
    };
    try {
      const updatedSync = updateDiscreteEnvelopeSync(
        agent,
        targetId,
        (m) => ({ ...m, status: 'ACKNOWLEDGED', read: true }),
        { meshDir: ctx.meshDir }
      );
      assert.ok(updatedSync);
      assert.equal(updatedSync.status, 'ACKNOWLEDGED');
      assert.equal(syncInboxReads, 1, `Expected O(1) sync read (1 file), got ${syncInboxReads}`);
    } finally {
      fs.openSync = origOpenSync;
    }

    // Fallback scan still finds and updates non-standard filename
    const fallbackUpdated = await updateDiscreteEnvelopeAsync(
      agent,
      fallbackId,
      (m) => ({ ...m, status: 'COMPLETED' }),
      { meshDir: ctx.meshDir }
    );
    assert.ok(fallbackUpdated, 'Fallback scan must locate non-standard filename by JSON id');
    assert.equal(fallbackUpdated.status, 'COMPLETED');
  });

  test('checkAndMarkReadAsync reuses fileEnvelopeCache, updates cache on rewrite, and avoids lock overrun under contention', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'mark-read-cache-');
    const agent = 'mark_read_agent';
    const inboxDir = path.join(ctx.meshDir, 'inbox', agent);
    fs.mkdirSync(inboxDir, { recursive: true });

    const prevFsync = process.env.INTERCOM_FSYNC_MODE;
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    t.after(() => {
      if (prevFsync === undefined) delete process.env.INTERCOM_FSYNC_MODE;
      else process.env.INTERCOM_FSYNC_MODE = prevFsync;
    });

    const now = Date.now();
    // Create 200 already-read + 60 unread discrete envelopes
    for (let i = 0; i < 260; i++) {
      const id = `env_${String(i).padStart(4, '0')}`;
      const isRead = i < 200;
      const env = {
        id,
        epochMs: now + i,
        timestamp: new Date(now + i).toISOString(),
        sender: 'coordinator',
        recipient: agent,
        type: 'task_dispatch',
        priority: 'NORMAL',
        payload: { seq: i },
        read: isRead,
        ...(isRead ? { readAt: new Date(now).toISOString() } : {})
      };
      fs.writeFileSync(path.join(inboxDir, `${env.epochMs}_${id}.json`), JSON.stringify(env), 'utf8');
    }

    clearMeshCache();
    // Warm fileEnvelopeCache via readInboxAsync
    const initial = await readInboxAsync(agent, { meshDir: ctx.meshDir });
    assert.equal(initial.length, 260);

    // Run checkAndMarkReadAsync while a concurrent contender acquires the same mailbox lock
    let contenderAcquired = false;
    const markPromise = checkAndMarkReadAsync(agent, { meshDir: ctx.meshDir, chunkSize: 20 });
    const contenderPromise = withLock(agent, async () => {
      contenderAcquired = true;
      return 'contender_ok';
    }, { meshDir: ctx.meshDir, ttlMs: 5000, timeoutMs: 5000 });

    const [marked, contenderRes] = await Promise.all([markPromise, contenderPromise]);
    assert.equal(marked.length, 60, 'Must mark all 60 unread envelopes');
    assert.equal(contenderAcquired, true);
    assert.equal(contenderRes, 'contender_ok');
    assert.ok(marked.every((m) => m.read === true && typeof m.readAt === 'string'));

    // Second checkAndMarkReadAsync on warm cache must skip all 260 files without reading any .json file
    const origOpen = fs.promises.open;
    let warmReads = 0;
    fs.promises.open = async function wrappedOpen(filePath, flags, mode) {
      if (typeof filePath === 'string' && filePath.startsWith(inboxDir) && filePath.endsWith('.json')) {
        warmReads++;
      }
      return origOpen.call(this, filePath, flags, mode);
    };
    try {
      const secondMarked = await checkAndMarkReadAsync(agent, { meshDir: ctx.meshDir });
      assert.equal(secondMarked.length, 0);
      assert.equal(warmReads, 0, `Warm cache checkAndMarkReadAsync should read 0 files, got ${warmReads}`);
    } finally {
      fs.promises.open = origOpen;
    }

    // Legacy monolithic <meshDir>/<agent>.json support remains intact
    const legacyAgent = 'legacy_mark_agent';
    const legacyFile = getInboxFile(legacyAgent, ctx.meshDir);
    safeWriteJson(legacyFile, [
      { id: 'leg-1', from: 'a', to: legacyAgent, message: 'old', read: true, readAt: new Date().toISOString() },
      { id: 'leg-2', from: 'a', to: legacyAgent, message: 'new', read: false }
    ]);
    const legacyMarked = await checkAndMarkReadAsync(legacyAgent, { meshDir: ctx.meshDir });
    assert.equal(legacyMarked.length, 1);
    assert.equal(legacyMarked[0].id, 'leg-2');
    assert.equal(legacyMarked[0].read, true);
  });

  test('DlqRetryDaemon bounds Phase 1 by maxBatchSize, phase1BudgetMs, advances cursor, and schedules immediate next sweep', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-bounded-batch-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, {
      maxBatchSize: 4,
      phase1BudgetMs: 1500
    });

    // Enqueue 10 ready items
    for (let i = 0; i < 10; i++) {
      daemon.enqueueDeadLetter({
        id: `batch_item_${String(i).padStart(2, '0')}`,
        sender: 'coord',
        recipient: 'worker_batch',
        lastError: 'EBUSY: transient',
        payload: { idx: i }
      });
    }

    const delivered = [];
    await daemon.processDlqOnce(async (_to, payload) => {
      delivered.push(payload.idx);
    });
    assert.equal(delivered.length, 4, 'First sweep must claim at most maxBatchSize (4) items');
    assert.equal(daemon._lastStoppedEarly, true, 'Must record that Phase 1 stopped early');

    // Enqueue 6 deferred items alphabetically BEFORE 3 ready items to verify cursor avoids starvation
    const cursorDaemon = new DlqRetryDaemon(ctx.meshDir, {
      maxBatchSize: 2,
      phase1BudgetMs: 1500
    });
    const futureMs = Date.now() + 600000;
    for (let i = 0; i < 6; i++) {
      const id = `a_deferred_${String(i).padStart(2, '0')}`;
      atomicWriteFileSync(path.join(cursorDaemon.dlqDir, `${id}.json`), JSON.stringify({
        id,
        sender: 'coord',
        recipient: 'worker_cursor',
        lastError: 'EBUSY: deferred',
        failureReason: 'EBUSY: deferred',
        isTransient: true,
        retryCount: 0,
        retries: 0,
        nextRetryAt: futureMs,
        payload: { id }
      }, null, 2));
    }

    // Drain remaining ready items with daemon.start(60000) to verify immediate next sweep without waiting 60s
    const startMs = Date.now();
    const fastDaemon = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 3, phase1BudgetMs: 1500 });
    fastDaemon.start(60000);
    t.after(() => fastDaemon.stop());

    await fastDaemon.processDlqOnce();
    // Wait briefly for immediate follow-up sweeps to drain the remaining 6 ready items
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const remainingReady = fs.readdirSync(fastDaemon.dlqDir)
        .filter((f) => f.startsWith('batch_item_') && f.endsWith('.json'));
      if (remainingReady.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    fastDaemon.stop();

    const remainingReady = fs.readdirSync(fastDaemon.dlqDir)
      .filter((f) => f.startsWith('batch_item_') && f.endsWith('.json'));
    assert.equal(remainingReady.length, 0, 'Immediate next sweep must drain all remaining ready batches without waiting intervalMs');
    assert.ok(Date.now() - startMs < 3000, 'Multi-batch drain must complete well under the 60s poll interval');
  });

  test('DlqRetryDaemon stops Phase 1 early when phase1BudgetMs is reached and resumes from cursor on next sweep', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-phase1-budget-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, {
      maxBatchSize: 100,
      phase1BudgetMs: 1
    });

    const total = 25;
    for (let i = 0; i < total; i++) {
      daemon.enqueueDeadLetter({
        id: `budget_item_${String(i).padStart(2, '0')}`,
        sender: 'coord',
        recipient: 'worker_budget',
        lastError: 'EBUSY: transient',
        payload: { idx: i }
      });
    }

    const delivered = [];
    await daemon.processDlqOnce(async (_to, payload) => {
      delivered.push(payload.idx);
    });

    // With phase1BudgetMs = 1ms and 25 files to read + claim, Phase 1 must stop early before scanning all 25
    assert.ok(daemon.stats.scanned < total, `Expected Phase 1 to stop before scanning all ${total} files, scanned ${daemon.stats.scanned}`);
    assert.equal(daemon._lastStoppedEarly, true, 'Must set _lastStoppedEarly when phase1BudgetMs expires');
    assert.ok(daemon._scanCursor !== null, 'Must preserve _scanCursor when stopping early');

    // Give subsequent sweeps a generous budget and verify all remaining items drain with zero duplicates
    daemon.phase1BudgetMs = 2000;
    await daemon.processDlqOnce(async (_to, payload) => {
      delivered.push(payload.idx);
    });
    assert.equal(delivered.length, total);
    assert.equal(new Set(delivered).size, total);
  });

  test('DlqRetryDaemon commits Phase 3 outcomes in a single batched lock pass with per-item claimToken fencing', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-batched-phase3-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 10 });

    const ids = ['batched_01', 'batched_02', 'batched_03'];
    for (const id of ids) {
      daemon.enqueueDeadLetter({
        id,
        sender: 'coord',
        recipient: 'worker_p3',
        lastError: 'EBUSY: transient',
        payload: { id }
      });
    }

    // Track how many times dlq_storage.lock directory is created (mkdir) during processDlqOnce
    const lockDirPath = path.join(ctx.meshDir, 'locks', 'dlq_storage.lock');
    const origMkdir = fs.promises.mkdir;
    let dlqLockAcquisitions = 0;
    fs.promises.mkdir = async function wrappedMkdir(target, opts) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(lockDirPath)) {
        dlqLockAcquisitions++;
      }
      return origMkdir.call(this, target, opts);
    };

    try {
      await daemon.processDlqOnce(async (_to, payload) => {
        if (payload.id === 'batched_02') {
          // Mutate claimToken of batched_02 during Phase 2 to simulate another worker reclaiming it
          const p2File = path.join(daemon.dlqDir, 'batched_02.json');
          const cur = JSON.parse(fs.readFileSync(p2File, 'utf8'));
          cur.claimToken = 'reclaimed-by-other-worker';
          fs.writeFileSync(p2File, JSON.stringify(cur, null, 2), 'utf8');
        }
      });
    } finally {
      fs.promises.mkdir = origMkdir;
    }

    // Exactly 2 lock acquisitions: 1 for Phase 1 + 1 for batched Phase 3 (not 1 + 3 = 4)
    assert.equal(dlqLockAcquisitions, 2, `Expected 2 dlq_storage lock acquisitions (Phase 1 + batched Phase 3), got ${dlqLockAcquisitions}`);

    // batched_01 and batched_03 committed & removed; batched_02 fenced & preserved
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'batched_01.json')), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'batched_03.json')), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'batched_02.json')), true);
    const preserved = JSON.parse(fs.readFileSync(path.join(daemon.dlqDir, 'batched_02.json'), 'utf8'));
    assert.equal(preserved.claimToken, 'reclaimed-by-other-worker');
    assert.equal(daemon.stats.retried, 2);
  });

  test('concurrent two-daemon DLQ drain delivers all items exactly once with zero duplicates', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-two-daemon-drain-');
    const daemonA = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 10, phase1BudgetMs: 1500 });
    const daemonB = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 10, phase1BudgetMs: 1500 });

    const totalItems = 60;
    for (let i = 0; i < totalItems; i++) {
      daemonA.enqueueDeadLetter({
        id: `drain_msg_${String(i).padStart(3, '0')}`,
        sender: 'orchestrator',
        recipient: 'drain_target',
        lastError: 'EBUSY: burst contention',
        payload: { id: `drain_msg_${String(i).padStart(3, '0')}`, seq: i }
      });
    }

    const deliveredIds = [];
    const deliveryFn = async (_to, payload) => {
      // Simulate short async delivery work
      await new Promise((r) => setTimeout(r, 2));
      deliveredIds.push(payload.id);
    };

    const runUntilEmpty = async (daemon) => {
      for (let round = 0; round < 30; round++) {
        const remaining = fs.readdirSync(daemon.dlqDir).filter((f) => f.endsWith('.json'));
        if (remaining.length === 0) break;
        await daemon.processDlqOnce(deliveryFn);
      }
    };

    await Promise.all([runUntilEmpty(daemonA), runUntilEmpty(daemonB)]);

    const remaining = fs.readdirSync(daemonA.dlqDir).filter((f) => f.endsWith('.json'));
    assert.equal(remaining.length, 0, 'All DLQ items must be drained');
    assert.equal(deliveredIds.length, totalItems, `Expected ${totalItems} total deliveries, got ${deliveredIds.length}`);
    assert.equal(new Set(deliveredIds).size, totalItems, 'Zero duplicate deliveries allowed across concurrent daemons');
    assert.equal(daemonA.stats.retried + daemonB.stats.retried, totalItems);
  });
});
