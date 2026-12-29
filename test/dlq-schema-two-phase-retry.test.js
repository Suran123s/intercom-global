/**
 * test/dlq-schema-two-phase-retry.test.js
 *
 * Regression tests for unified DLQ schema, INTERCOM_DLQ_DIR routing,
 * full MessageEnvelope preservation during retries, two-phase claim-and-deliver
 * locking around async I/O, legacy dlq.json retirement, and poison status visibility.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  enqueueDlq,
  getDlq,
  getDlqMessage,
  deleteDlqMessage,
  migrateLegacyDlqSync,
  getMessageStatus,
  getMessageStatusAsync,
  getDlqDir,
  getDlqFile
} = require('../src/core/dlq');
const { DlqRetryDaemon, processDlqRetries } = require('../src/core/dlq-retry');
const {
  readInbox,
  safeWriteJson,
  atomicWriteFileSync,
  pruneExpiredInbox,
  compactMailboxes,
  acquireLock,
  releaseLock
} = require('../src/core/mesh');
const { spawnSync } = require('child_process');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

describe('Unified DLQ Schema & Two-Phase Claim-and-Deliver Retry', () => {
  test('dlq_enqueue_retry_compat: enqueueDlq transient EBUSY recovers on first retry sweep without poisoning', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-compat-');
    const msgId = crypto.randomUUID();
    const recipient = 'worker_compat_target';

    const enqueued = enqueueDlq({
      id: msgId,
      from: 'coordinator_alpha',
      to: recipient,
      type: 'task_dispatch',
      priority: 'HIGH',
      payload: { task: 'run_probe', ok: true }
    }, 'EBUSY: resource temporarily locked');

    // Synchronized schema fields written by enqueueDlq
    assert.equal(enqueued.failureReason, 'EBUSY: resource temporarily locked');
    assert.equal(enqueued.lastError, 'EBUSY: resource temporarily locked');
    assert.equal(enqueued.retries, 1);
    assert.equal(enqueued.retryCount, 1);
    assert.equal(enqueued.isTransient, true);
    assert.equal(typeof enqueued.nextRetryAt, 'number');

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 1);
    assert.equal(daemon.stats.poisoned, 0);
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, `${msgId}.json`)), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, `${msgId}.json`)), false);

    const inbox = readInbox(recipient);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, msgId);
    assert.equal(inbox[0].from, 'coordinator_alpha');
    assert.equal(inbox[0].payload.task, 'run_probe');
  });

  test('retried envelopes preserve id, correlationId, parentId, metadata, ttl, expiresAt, and from in recipient inbox', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-envelope-');
    const msgId = crypto.randomUUID();
    const correlationId = 'corr-trace-42';
    const parentId = 'parent-span-99';
    const recipient = 'worker_envelope_target';

    enqueueDlq({
      id: msgId,
      from: 'planner_agent',
      to: recipient,
      type: 'task_response',
      priority: 'CRITICAL',
      payload: { summary: 'preserve all fields' },
      correlationId,
      parentId,
      metadata: { trace: 'abc-123', source: 'regression' },
      ttl: 60000
    }, 'ETIMEDOUT: transient socket timeout');

    const stats = await processDlqRetries();
    assert.equal(stats.retried, 1);
    assert.equal(stats.poisoned, 0);

    const inbox = readInbox(recipient);
    assert.equal(inbox.length, 1);
    const delivered = inbox[0];
    assert.equal(delivered.id, msgId);
    assert.equal(delivered.from, 'planner_agent');
    assert.equal(delivered.sender, 'planner_agent');
    assert.equal(delivered.to, recipient);
    assert.equal(delivered.recipient, recipient);
    assert.equal(delivered.type, 'task_response');
    assert.equal(delivered.priority, 'CRITICAL');
    assert.equal(delivered.correlationId, correlationId);
    assert.equal(delivered.parentId, parentId);
    assert.deepEqual(delivered.metadata, { trace: 'abc-123', source: 'regression' });
    assert.equal(delivered.ttl, 60000);
    assert.equal(typeof delivered.expiresAt, 'number');
    assert.ok(delivered.expiresAt > Date.now());
  });

  test('DlqRetryDaemon remains backward-compatible with legacy on-disk records containing only failureReason and retries', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-legacy-fields-');
    const msgId = crypto.randomUUID();
    const recipient = 'legacy_field_target';
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true });

    // Write a raw pre-unification record with only failureReason and retries
    const legacyRecord = {
      id: msgId,
      from: 'legacy_sender',
      to: recipient,
      message: 'hello from legacy record',
      failureReason: 'EBUSY: legacy lock contention',
      retries: 1,
      enqueuedAt: new Date().toISOString()
    };
    atomicWriteFileSync(path.join(dlqDir, `${msgId}.json`), JSON.stringify(legacyRecord, null, 2));

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 1);
    assert.equal(daemon.stats.poisoned, 0);
    const inbox = readInbox(recipient);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, msgId);
    assert.equal(inbox[0].from, 'legacy_sender');
    assert.equal(inbox[0].payload.message, 'hello from legacy record');
  });

  test('INTERCOM_DLQ_DIR routes enqueueDlq, DlqRetryDaemon, and poison directory to the custom directory', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-custom-dir-');
    const customDlqDir = path.join(ctx.root, 'custom-dlq-store');
    const prevDlqDir = process.env.INTERCOM_DLQ_DIR;
    process.env.INTERCOM_DLQ_DIR = customDlqDir;
    t.after(() => {
      if (prevDlqDir === undefined) {
        delete process.env.INTERCOM_DLQ_DIR;
      } else {
        process.env.INTERCOM_DLQ_DIR = prevDlqDir;
      }
    });

    const transientId = crypto.randomUUID();
    const fatalId = crypto.randomUUID();

    enqueueDlq({
      id: transientId,
      from: 'sender_custom',
      to: 'recipient_custom',
      payload: { ok: true }
    }, 'EBUSY: custom dir transient');

    enqueueDlq({
      id: fatalId,
      from: 'sender_custom',
      to: 'recipient_custom',
      payload: { bad: true }
    }, 'SECURITY_VIOLATION: custom dir fatal');

    assert.equal(fs.existsSync(path.join(customDlqDir, `${transientId}.json`)), true);
    assert.equal(fs.existsSync(path.join(customDlqDir, `${fatalId}.json`)), true);

    const daemon = new DlqRetryDaemon();
    assert.equal(daemon.dlqDir, customDlqDir);
    assert.equal(daemon.poisonDir, path.join(customDlqDir, 'poison'));

    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 1);
    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(fs.existsSync(path.join(customDlqDir, 'poison', `${fatalId}.json`)), true);
    assert.equal(fs.existsSync(path.join(customDlqDir, `${transientId}.json`)), false);
  });

  test('two-phase locking: slow async deliveryFn does not block concurrent enqueueDlq or enqueueDeadLetter calls', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-two-phase-lock-');
    const daemon = new DlqRetryDaemon();

    const slowId = crypto.randomUUID();
    daemon.enqueueDeadLetter({
      id: slowId,
      recipient: 'slow_target',
      sender: 'orchestrator',
      lastError: 'EBUSY: initial contention',
      payload: { slow: true }
    });

    let deliveryStartedResolve;
    const deliveryStarted = new Promise((resolve) => { deliveryStartedResolve = resolve; });
    let releaseDelivery;
    const deliveryGate = new Promise((resolve) => { releaseDelivery = resolve; });

    const sweepPromise = daemon.processDlqOnce(async () => {
      deliveryStartedResolve();
      await deliveryGate;
    });

    // Wait until async deliveryFn is actively running
    await deliveryStarted;

    // While deliveryFn is blocked, concurrent enqueueDlq and enqueueDeadLetter must complete immediately
    const startMs = Date.now();
    const concurrent1 = enqueueDlq({
      id: crypto.randomUUID(),
      from: 'concurrent_a',
      to: 'target_a',
      payload: { idx: 1 }
    }, 'EBUSY: concurrent write 1');

    const concurrent2 = daemon.enqueueDeadLetter({
      id: crypto.randomUUID(),
      sender: 'concurrent_b',
      recipient: 'target_b',
      lastError: 'EBUSY: concurrent write 2',
      payload: { idx: 2 }
    });
    const elapsedMs = Date.now() - startMs;

    assert.ok(elapsedMs < 1000, `Concurrent enqueues should not wait on slow delivery (took ${elapsedMs}ms)`);
    assert.equal(concurrent2.failureReason, 'EBUSY: concurrent write 2');
    assert.equal(concurrent2.retries, 0);
    assert.equal(concurrent2.retryCount, 0);

    // Let slow delivery finish
    releaseDelivery();
    await sweepPromise;

    assert.equal(daemon.stats.retried, 1);
    const remainingIds = new Set(getDlq().map((m) => m.id));
    assert.equal(remainingIds.has(slowId), false);
    assert.equal(remainingIds.has(concurrent1.id), true);
    assert.equal(remainingIds.has(concurrent2.id), true);
  });

  test('migrateLegacyDlqSync retires dlq.json so deleted entries are never resurrected', (t) => {
    withIsolatedMeshEnv(t, 'dlq-migrate-retire-');
    const dlqFile = getDlqFile();
    const dlqDir = getDlqDir();

    safeWriteJson(dlqFile, [
      { id: 'legacy-retire-1', to: 'agent-a', from: 'op', failureReason: 'EBUSY', retries: 1, enqueuedAt: '2026-10-31T01:00:00.000Z' },
      { id: 'legacy-retire-2', to: 'agent-b', from: 'op', failureReason: 'EBUSY', retries: 1, enqueuedAt: '2026-10-31T02:00:00.000Z' }
    ]);

    const migratedFirst = migrateLegacyDlqSync();
    assert.equal(migratedFirst, 2);
    assert.equal(fs.existsSync(path.join(dlqDir, 'legacy-retire-1.json')), true);

    // Delete one migrated item
    const deleted = deleteDlqMessage('legacy-retire-1');
    assert.equal(deleted, true);

    // Subsequent getDlq and migrateLegacyDlqSync must NOT resurrect legacy-retire-1
    const remaining = getDlq();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'legacy-retire-2');

    const migratedSecond = migrateLegacyDlqSync();
    assert.equal(migratedSecond, 0);
    assert.equal(fs.existsSync(path.join(dlqDir, 'legacy-retire-1.json')), false);
    assert.equal(getDlq().length, 1);
  });

  test('getMessageStatus returns DLQ_POISONED for quarantined messages in dlq/poison/', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-poison-status-');
    const msgId = crypto.randomUUID();
    const recipient = 'poison_target_agent';

    enqueueDlq({
      id: msgId,
      from: 'sender_poison',
      to: recipient,
      payload: { bad: true }
    }, 'INVALID_SCHEMA: malformed envelope');

    // Before retry sweep, status is DLQ_FAILED
    const beforeSweep = getMessageStatus(recipient, msgId);
    assert.ok(beforeSweep);
    assert.equal(beforeSweep.status, 'DLQ_FAILED');

    // Sweep moves fatal item into dlq/poison/
    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();
    assert.equal(daemon.stats.poisoned, 1);

    // After quarantine, getMessageStatus surfaces DLQ_POISONED with reason and retry count
    const afterSweep = getMessageStatus(recipient, msgId);
    assert.ok(afterSweep, 'getMessageStatus must return poisoned item instead of null');
    assert.equal(afterSweep.status, 'DLQ_POISONED');
    assert.equal(afterSweep.id, msgId);
    assert.equal(afterSweep.failureReason, 'INVALID_SCHEMA: malformed envelope');
    assert.equal(afterSweep.lastError, 'INVALID_SCHEMA: malformed envelope');
    assert.equal(afterSweep.retries, 1);
    assert.equal(afterSweep.retryCount, 1);
  });

  test('normalizeDlqRecord preserves max count when retries=0 and retryCount=2', () => {
    const { normalizeDlqRecord } = require('../src/core/dlq');
    const normalized = normalizeDlqRecord({ retries: 0, retryCount: 2, failureReason: 'EBUSY' });
    assert.equal(normalized.retries, 2);
    assert.equal(normalized.retryCount, 2);
  });

  test('phase 3 fencing: expired Worker A failing fatally after Worker B reclaims and clears claimToken does not poison or overwrite DLQ file', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-fencing-fatal-');
    const daemonA = new DlqRetryDaemon();
    const daemonB = new DlqRetryDaemon();
    const msgId = crypto.randomUUID();

    daemonA.enqueueDeadLetter({
      id: msgId,
      sender: 'coordinator',
      recipient: 'target_agent',
      lastError: 'EBUSY: initial contention',
      payload: { task: 'fencing-fatal' }
    });

    const dlqFilePath = path.join(daemonA.dlqDir, `${msgId}.json`);
    const poisonFilePath = path.join(daemonA.poisonDir, `${msgId}.json`);

    let workerAStartedResolve;
    const workerAStarted = new Promise((resolve) => { workerAStartedResolve = resolve; });
    let releaseWorkerA;
    const workerAGate = new Promise((resolve) => { releaseWorkerA = resolve; });

    // Worker A claims the item and stalls in Phase 2
    const workerAPromise = daemonA.processDlqOnce(async () => {
      workerAStartedResolve();
      await workerAGate;
      throw new Error('SECURITY_VIOLATION: stale worker A fatal failure');
    });

    await workerAStarted;

    // Simulate Worker A's claim lease expiring
    const claimedByA = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.equal(typeof claimedByA.claimToken, 'string');
    atomicWriteFileSync(dlqFilePath, JSON.stringify({
      ...claimedByA,
      claimedUntil: Date.now() - 1000
    }, null, 2));

    // Worker B reclaims the expired item, fails transiently, and clears claimToken
    await daemonB.processDlqOnce(async () => {
      throw new Error('ETIMEDOUT: worker B transient failure');
    });

    const stateAfterB = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.equal(stateAfterB.claimToken, undefined);
    assert.equal(stateAfterB.claimedUntil, undefined);
    assert.equal(stateAfterB.retryCount, 1);
    assert.equal(stateAfterB.lastError, 'ETIMEDOUT: worker B transient failure');
    assert.equal(typeof stateAfterB.nextRetryAt, 'number');

    // Now expired Worker A resumes and finishes Phase 2 with a fatal error
    releaseWorkerA();
    await workerAPromise;

    // Worker A must abort in Phase 3 without poisoning or overwriting Worker B's state
    assert.equal(daemonA.stats.poisoned, 0);
    assert.equal(daemonA.stats.retried, 0);
    assert.equal(fs.existsSync(poisonFilePath), false);
    assert.equal(fs.existsSync(dlqFilePath), true);

    const stateAfterA = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.deepEqual(stateAfterA, stateAfterB);
  });

  test('phase 3 fencing: expired Worker A failing transiently after Worker B reclaims and clears claimToken preserves Worker B retry state', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-fencing-transient-');
    const daemonA = new DlqRetryDaemon();
    const daemonB = new DlqRetryDaemon();
    const msgId = crypto.randomUUID();

    daemonA.enqueueDeadLetter({
      id: msgId,
      sender: 'coordinator',
      recipient: 'target_agent',
      lastError: 'EBUSY: initial contention',
      payload: { task: 'fencing-transient' }
    });

    const dlqFilePath = path.join(daemonA.dlqDir, `${msgId}.json`);
    const poisonFilePath = path.join(daemonA.poisonDir, `${msgId}.json`);

    let workerAStartedResolve;
    const workerAStarted = new Promise((resolve) => { workerAStartedResolve = resolve; });
    let releaseWorkerA;
    const workerAGate = new Promise((resolve) => { releaseWorkerA = resolve; });

    // Worker A claims the item and stalls in Phase 2
    const workerAPromise = daemonA.processDlqOnce(async () => {
      workerAStartedResolve();
      await workerAGate;
      throw new Error('EAGAIN: stale worker A transient failure');
    });

    await workerAStarted;

    // Simulate Worker A's claim lease expiring
    const claimedByA = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.equal(typeof claimedByA.claimToken, 'string');
    atomicWriteFileSync(dlqFilePath, JSON.stringify({
      ...claimedByA,
      claimedUntil: Date.now() - 1000
    }, null, 2));

    // Worker B reclaims the expired item, fails transiently, and clears claimToken
    await daemonB.processDlqOnce(async () => {
      throw new Error('ETIMEDOUT: worker B transient failure');
    });

    const stateAfterB = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.equal(stateAfterB.claimToken, undefined);
    assert.equal(stateAfterB.claimedUntil, undefined);
    assert.equal(stateAfterB.retryCount, 1);
    assert.equal(stateAfterB.lastError, 'ETIMEDOUT: worker B transient failure');
    assert.equal(typeof stateAfterB.nextRetryAt, 'number');

    // Now expired Worker A resumes and finishes Phase 2 with a transient error
    releaseWorkerA();
    await workerAPromise;

    // Worker A must abort in Phase 3 leaving Worker B's retryCount, lastError, and nextRetryAt intact
    assert.equal(daemonA.stats.poisoned, 0);
    assert.equal(daemonA.stats.retried, 0);
    assert.equal(fs.existsSync(poisonFilePath), false);
    assert.equal(fs.existsSync(dlqFilePath), true);

    const stateAfterA = JSON.parse(fs.readFileSync(dlqFilePath, 'utf8'));
    assert.equal(stateAfterA.retryCount, stateAfterB.retryCount);
    assert.equal(stateAfterA.retries, stateAfterB.retries);
    assert.equal(stateAfterA.lastError, stateAfterB.lastError);
    assert.equal(stateAfterA.failureReason, stateAfterB.failureReason);
    assert.equal(stateAfterA.nextRetryAt, stateAfterB.nextRetryAt);
    assert.deepEqual(stateAfterA, stateAfterB);
  });

  test('pruneExpiredInbox writes canonical normalized <id>.json DLQ records accessible by getDlqMessage, deleteDlqMessage, and CLI', (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-prune-expired-norm-');
    const inboxDir = path.join(ctx.meshDir, 'inbox', 'expired_sync_agent');
    const dlqDir = getDlqDir();
    fs.mkdirSync(inboxDir, { recursive: true });

    const now = Date.now();
    const expiredId = 'expired_sync_msg_01';
    const msg = {
      id: expiredId,
      from: 'orchestrator',
      to: 'expired_sync_agent',
      epochMs: now - 30000,
      ttl: 5000,
      payload: { message: 'timed out in inbox' }
    };
    fs.writeFileSync(path.join(inboxDir, `${msg.epochMs}_${expiredId}.json`), JSON.stringify(msg), 'utf8');

    const { active, pruned } = pruneExpiredInbox(inboxDir, dlqDir);
    assert.equal(active.length, 0);
    assert.equal(pruned.length, 1);

    const canonicalFile = path.join(dlqDir, `${expiredId}.json`);
    assert.equal(fs.existsSync(canonicalFile), true, 'Expired DLQ record must be written as <entryId>.json');

    const fetched = getDlqMessage(expiredId);
    assert.ok(fetched, 'getDlqMessage must resolve normalized expired record');
    assert.equal(fetched.id, expiredId);
    assert.equal(fetched.deadLetterReason, 'EXPIRED_TTL');
    assert.equal(fetched.failureReason, 'EXPIRED_TTL');
    assert.equal(fetched.lastError, 'EXPIRED_TTL');
    assert.equal(fetched.isTransient, false);
    assert.equal(fetched.retries, 0);
    assert.equal(fetched.retryCount, 0);
    assert.equal(typeof fetched.enqueuedAt, 'string');

    // Verify CLI dlq list and dlq show succeed with EXPIRED_TTL and valid timestamp
    const cliPath = path.join(__dirname, '../bin/intercom.js');
    const listOut = spawnSync(process.execPath, [cliPath, 'dlq', 'list'], {
      encoding: 'utf8',
      timeout: 15000,
      env: ctx.env
    });
    assert.equal(listOut.status, 0, `CLI dlq list failed: ${listOut.stderr}`);
    assert.match(listOut.stdout, /EXPIRED_TTL/);
    assert.equal(listOut.stdout.includes('Unknown error'), false);
    assert.equal(listOut.stdout.includes('Enqueued : N/A'), false);

    const showOut = spawnSync(process.execPath, [cliPath, 'dlq', 'show', expiredId], {
      encoding: 'utf8',
      timeout: 15000,
      env: ctx.env
    });
    assert.equal(showOut.status, 0, `CLI dlq show failed: ${showOut.stderr}`);
    assert.match(showOut.stdout, new RegExp(expiredId));
    assert.match(showOut.stdout, /EXPIRED_TTL/);

    assert.equal(deleteDlqMessage(expiredId), true);
    assert.equal(getDlqMessage(expiredId), null);
    assert.equal(fs.existsSync(canonicalFile), false);
  });

  test('compactMailboxes writes normalized expired DLQ records under dlq_storage lock and preserves inbox on lock timeout', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-compact-expired-norm-');
    const inboxDir = path.join(ctx.meshDir, 'inbox', 'compact_expired_agent');
    const dlqDir = path.join(ctx.meshDir, 'dlq');
    fs.mkdirSync(inboxDir, { recursive: true });

    const now = Date.now();
    const expiredId = 'compact_expired_01';
    const inboxFile = path.join(inboxDir, `${now - 60000}_${expiredId}.json`);
    fs.writeFileSync(inboxFile, JSON.stringify({
      id: expiredId,
      from: 'sender_alpha',
      to: 'compact_expired_agent',
      epochMs: now - 60000,
      ttl: 1000,
      payload: { message: 'expired during compaction' }
    }), 'utf8');

    // While dlq_storage is locked, compactMailboxes must leave inbox file intact and record 'dlq' in skippedLocked
    const handle = await acquireLock('dlq_storage', { ttlMs: 5000, timeoutMs: 2000, meshDir: ctx.meshDir });
    try {
      const lockedReport = await compactMailboxes({ meshDir: ctx.meshDir, dryRun: false });
      assert.ok(lockedReport.skippedLocked.includes('dlq'));
      assert.equal(lockedReport.prunedExpired, 0);
      assert.equal(fs.existsSync(inboxFile), true, 'Expired inbox file must remain intact when dlq_storage lock times out');
    } finally {
      await releaseLock(handle);
    }

    // Once unlocked, compactMailboxes normalizes and writes <id>.json and removes inbox file
    const report = await compactMailboxes({ meshDir: ctx.meshDir, dryRun: false });
    assert.equal(report.prunedExpired, 1);
    assert.equal(fs.existsSync(inboxFile), false);
    assert.equal(fs.existsSync(path.join(dlqDir, `${expiredId}.json`)), true);

    const record = getDlqMessage(expiredId);
    assert.ok(record);
    assert.equal(record.deadLetterReason, 'EXPIRED_TTL');
    assert.equal(record.failureReason, 'EXPIRED_TTL');
    assert.equal(record.lastError, 'EXPIRED_TTL');
    assert.equal(record.isTransient, false);
    assert.equal(record.retries, 0);
    assert.equal(record.retryCount, 0);
    assert.equal(typeof record.enqueuedAt, 'string');

    // DlqRetryDaemon moves non-transient expired record to poison/ preserving EXPIRED_TTL reason
    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();
    assert.equal(daemon.stats.poisoned, 1);
    const poisonFile = path.join(daemon.poisonDir, `${expiredId}.json`);
    assert.equal(fs.existsSync(poisonFile), true);
    const poisoned = JSON.parse(fs.readFileSync(poisonFile, 'utf8'));
    assert.equal(poisoned.failureReason, 'EXPIRED_TTL');
    assert.equal(poisoned.lastError, 'EXPIRED_TTL');
  });

  test('getDlqMessage and deleteDlqMessage support legacy expired_<epochMs>_<id>.json files', (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-legacy-expired-fallback-');
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true });

    const legacyId = 'legacy_expired_id_99';
    const legacyPath = path.join(dlqDir, `expired_1700000000000_${legacyId}.json`);
    fs.writeFileSync(legacyPath, JSON.stringify({
      id: legacyId,
      from: 'old_sender',
      to: 'old_recipient',
      deadLetterReason: 'EXPIRED_TTL'
    }, null, 2), 'utf8');

    const found = getDlqMessage(legacyId);
    assert.ok(found, 'getDlqMessage must fall back to legacy expired_*.json files');
    assert.equal(found.id, legacyId);
    assert.equal(found.deadLetterReason, 'EXPIRED_TTL');

    const cliPath = path.join(__dirname, '../bin/intercom.js');
    const showOut = spawnSync(process.execPath, [cliPath, 'dlq', 'show', legacyId], {
      encoding: 'utf8',
      timeout: 15000,
      env: ctx.env
    });
    assert.equal(showOut.status, 0, `CLI dlq show must succeed for legacy expired_ file: ${showOut.stderr}`);
    assert.match(showOut.stdout, new RegExp(legacyId));

    assert.equal(deleteDlqMessage(legacyId), true, 'deleteDlqMessage must unlink matching legacy expired_*.json file');
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(getDlqMessage(legacyId), null);
  });

  test('concurrent DlqRetryDaemon claim protects DLQ item from deletion during compactMailboxes commit', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-concurrent-claim-compact-');
    const daemon = new DlqRetryDaemon();
    const msgId = crypto.randomUUID();

    daemon.enqueueDeadLetter({
      id: msgId,
      sender: 'coordinator',
      recipient: 'claim_target',
      lastError: 'EBUSY: transient lock contention',
      enqueuedAt: '2020-01-01T00:00:00.000Z',
      payload: { keep: true }
    });
    const dlqFile = path.join(daemon.dlqDir, `${msgId}.json`);
    const oldDate = new Date('2020-01-01T00:00:00.000Z');
    fs.utimesSync(dlqFile, oldDate, oldDate);

    let deliveryStartedResolve;
    const deliveryStarted = new Promise((resolve) => { deliveryStartedResolve = resolve; });
    let releaseDelivery;
    const deliveryGate = new Promise((resolve) => { releaseDelivery = resolve; });

    // Start DlqRetryDaemon so it claims the item and pauses in Phase 2
    const retryPromise = daemon.processDlqOnce(async () => {
      deliveryStartedResolve();
      await deliveryGate;
    });
    await deliveryStarted;

    // Run compactMailboxes with dlqTtlMs=0 while item is actively claimed
    const compactReport = await compactMailboxes({
      meshDir: ctx.meshDir,
      dryRun: false,
      dlqTtlMs: 0,
      dlqMaxCount: 1
    });
    assert.equal(compactReport.prunedDlqFiles, 0, 'Actively claimed DLQ item must not be pruned by compaction');
    assert.equal(fs.existsSync(dlqFile), true, 'Claimed DLQ file must remain until retry finishes');

    releaseDelivery();
    await retryPromise;
    assert.equal(daemon.stats.retried, 1);
  });

  test('processDlqOnce quarantines corrupt JSON and non-object DLQ files to poison/ and records read_parse IO error metrics', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-corrupt-quarantine-');
    const { metrics } = require('../src/core/metrics');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    const corruptFile = 'corrupt_syntax.json';
    const nonObjFile = 'corrupt_array.json';
    fs.writeFileSync(path.join(daemon.dlqDir, corruptFile), '{not valid json', 'utf8');
    fs.writeFileSync(path.join(daemon.dlqDir, nonObjFile), '["not", "an", "object"]', 'utf8');

    const getCounterVal = (name, labels) => {
      const key = `${name}:${JSON.stringify(labels)}`;
      return (metrics.counters.get(key) && metrics.counters.get(key).value) || 0;
    };
    const beforeReadParse = getCounterVal('intercom_dlq_io_errors_total', { operation: 'read_parse' });
    const beforePoisoned = getCounterVal('intercom_dlq_poisoned_total', { reason: 'CORRUPT_JSON' });

    const stderrChunks = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk, ...args) {
      stderrChunks.push(String(chunk));
      return true;
    };

    try {
      await daemon.processDlqOnce();
    } finally {
      process.stderr.write = origStderrWrite;
    }

    assert.equal(daemon.stats.poisoned, 2);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, corruptFile)), false, 'Corrupt syntax DLQ file must be moved out of dlq/');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, corruptFile)), true, 'Corrupt syntax DLQ file must be quarantined in dlq/poison/');
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, nonObjFile)), false, 'Non-object DLQ file must be moved out of dlq/');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, nonObjFile)), true, 'Non-object DLQ file must be quarantined in dlq/poison/');

    const afterReadParse = getCounterVal('intercom_dlq_io_errors_total', { operation: 'read_parse' });
    const afterPoisoned = getCounterVal('intercom_dlq_poisoned_total', { reason: 'CORRUPT_JSON' });
    assert.equal(afterReadParse - beforeReadParse, 2, 'Expected 2 read_parse IO error increments');
    assert.equal(afterPoisoned - beforePoisoned, 2, 'Expected 2 CORRUPT_JSON poison increments');
    assert.ok(stderrChunks.some((line) => line.includes('dlq_read_parse_error')), 'Expected structured error log on stderr');
  });

  test('processDlqOnce ignores ENOENT and does not poison files on transient EBUSY read errors', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-read-err-edge-');
    const { metrics } = require('../src/core/metrics');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    const ebusyFile = 'transient_ebusy.json';
    const enoentFile = 'vanished_enoent.json';
    const ebusyPath = path.join(daemon.dlqDir, ebusyFile);
    const enoentPath = path.join(daemon.dlqDir, enoentFile);
    fs.writeFileSync(ebusyPath, '{"id":"transient_ebusy"}', 'utf8');
    fs.writeFileSync(enoentPath, '{"id":"vanished_enoent"}', 'utf8');

    const getCounterVal = (name, labels) => {
      const key = `${name}:${JSON.stringify(labels)}`;
      return (metrics.counters.get(key) && metrics.counters.get(key).value) || 0;
    };
    const beforeReadParse = getCounterVal('intercom_dlq_io_errors_total', { operation: 'read_parse' });

    const origOpen = fs.promises.open;
    const origReadFile = fs.promises.readFile;
    const maybeThrow = (targetPath) => {
      if (targetPath === ebusyPath) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      if (targetPath === enoentPath) {
        const err = new Error('ENOENT: no such file or directory');
        err.code = 'ENOENT';
        throw err;
      }
    };
    fs.promises.open = async function wrappedOpen(targetPath, ...args) {
      maybeThrow(targetPath);
      return origOpen.call(this, targetPath, ...args);
    };
    fs.promises.readFile = async function wrappedReadFile(targetPath, ...args) {
      maybeThrow(targetPath);
      return origReadFile.call(this, targetPath, ...args);
    };

    const origStderrWrite = process.stderr.write;
    process.stderr.write = () => true;
    try {
      await daemon.processDlqOnce();
    } finally {
      fs.promises.open = origOpen;
      fs.promises.readFile = origReadFile;
      process.stderr.write = origStderrWrite;
    }

    assert.equal(daemon.stats.poisoned, 0, 'Transient read errors and ENOENT must not quarantine DLQ files');
    assert.equal(fs.existsSync(ebusyPath), true, 'EBUSY file must stay in dlq/');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, ebusyFile)), false);
    const afterReadParse = getCounterVal('intercom_dlq_io_errors_total', { operation: 'read_parse' });
    assert.equal(afterReadParse - beforeReadParse, 1, 'EBUSY increments read_parse once while ENOENT is ignored');
  });

  test('_immediateTimer records poll_tick IO error and emits structured error log when follow-up sweep throws', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-immediate-timer-err-');
    const { metrics } = require('../src/core/metrics');
    const daemon = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 1 });
    daemon.running = true;

    // Enqueue 2 transient items so first pass stops early (maxBatchSize: 1) and schedules _immediateTimer
    daemon.enqueueDeadLetter({ id: 'imm-1', recipient: 'target-1', lastError: 'EBUSY: retry 1', payload: { n: 1 } });
    daemon.enqueueDeadLetter({ id: 'imm-2', recipient: 'target-2', lastError: 'EBUSY: retry 2', payload: { n: 2 } });

    const getCounterVal = (name, labels) => {
      const key = `${name}:${JSON.stringify(labels)}`;
      return (metrics.counters.get(key) && metrics.counters.get(key).value) || 0;
    };
    const beforePollTick = getCounterVal('intercom_dlq_io_errors_total', { operation: 'poll_tick' });

    const stderrChunks = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk) {
      stderrChunks.push(String(chunk));
      return true;
    };

    let callCount = 0;
    const origProcess = daemon.processDlqOnce.bind(daemon);
    let immediateFailedResolve;
    const immediateFailed = new Promise((resolve) => { immediateFailedResolve = resolve; });

    daemon.processDlqOnce = async function wrappedProcess(fn) {
      callCount++;
      if (callCount === 2) {
        try {
          throw new Error('Synthetic follow-up sweep failure');
        } finally {
          setImmediate(immediateFailedResolve);
        }
      }
      return origProcess(fn);
    };

    const keepAlive = setTimeout(() => {}, 5000);
    try {
      await daemon.processDlqOnce(async () => {});
      await immediateFailed;
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      clearTimeout(keepAlive);
      daemon.stop();
      process.stderr.write = origStderrWrite;
    }

    const afterPollTick = getCounterVal('intercom_dlq_io_errors_total', { operation: 'poll_tick' });
    assert.equal(afterPollTick - beforePollTick, 1, 'Expected _immediateTimer catch to record poll_tick IO error');
    assert.ok(stderrChunks.some((line) => line.includes('dlq_poll_tick_error')), 'Expected structured poll_tick error log');
  });

  test('processDlqOnce normalizes legacy expired_<epochMs>_<id>.json to <id>.json in poison/ so O(1) getMessageStatus and getMessageStatusAsync return DLQ_POISONED', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-legacy-expired-poison-norm-');
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true });

    const recipient = 'legacy_poison_target';
    const msgId = 'msg-exp-42';
    const legacyFilename = `expired_1700000000000_${msgId}.json`;
    const legacyDlqPath = path.join(dlqDir, legacyFilename);

    fs.writeFileSync(legacyDlqPath, JSON.stringify({
      id: msgId,
      from: 'legacy_sender',
      to: recipient,
      deadLetterReason: 'EXPIRED_TTL',
      failureReason: 'EXPIRED_TTL',
      lastError: 'EXPIRED_TTL',
      isTransient: false,
      retries: 0,
      retryCount: 0,
      enqueuedAt: new Date(1700000000000).toISOString()
    }, null, 2), 'utf8');

    // Before sweep, both sync and async status lookups report DLQ_FAILED
    const beforeSync = getMessageStatus(recipient, msgId);
    const beforeAsync = await getMessageStatusAsync(recipient, msgId);
    assert.ok(beforeSync);
    assert.equal(beforeSync.status, 'DLQ_FAILED');
    assert.ok(beforeAsync);
    assert.equal(beforeAsync.status, 'DLQ_FAILED');

    const daemon = new DlqRetryDaemon(ctx.meshDir);
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(fs.existsSync(legacyDlqPath), false, 'Legacy expired_ file must be removed from dlq/');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, legacyFilename)), false, 'Poisoned valid legacy file must not keep expired_ prefix');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, `${msgId}.json`)), true, 'Poisoned valid legacy file must be normalized to <id>.json');

    const afterSync = getMessageStatus(recipient, msgId);
    const afterAsync = await getMessageStatusAsync(recipient, msgId);
    assert.ok(afterSync, 'getMessageStatus must return poisoned legacy expired message');
    assert.equal(afterSync.status, 'DLQ_POISONED');
    assert.equal(afterSync.id, msgId);
    assert.equal(afterSync.failureReason, 'EXPIRED_TTL');
    assert.ok(afterAsync, 'getMessageStatusAsync must return poisoned legacy expired message');
    assert.equal(afterAsync.status, 'DLQ_POISONED');
    assert.equal(afterAsync.id, msgId);
    assert.equal(afterAsync.failureReason, 'EXPIRED_TTL');
  });

  test('processDlqOnce normalizes legacy expired_ filenames across TTL-expired, max-retries, and Phase 3 fatal retry quarantine paths', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-legacy-expired-all-paths-');
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true });
    const recipient = 'legacy_paths_target';

    // 1. Phase 1 TTL-expired transient item
    const ttlId = 'msg-exp-ttl-1';
    fs.writeFileSync(path.join(dlqDir, `expired_1700000000001_${ttlId}.json`), JSON.stringify({
      id: ttlId,
      from: 'sender',
      to: recipient,
      lastError: 'EBUSY: transient',
      isTransient: true,
      retries: 0,
      retryCount: 0,
      expiresAt: Date.now() - 5000
    }, null, 2), 'utf8');

    // 2. Phase 1 max retries exceeded
    const exhaustedId = 'msg-exp-exhausted-2';
    fs.writeFileSync(path.join(dlqDir, `expired_1700000000002_${exhaustedId}.json`), JSON.stringify({
      id: exhaustedId,
      from: 'sender',
      to: recipient,
      lastError: 'EBUSY: transient',
      isTransient: true,
      retries: 3,
      retryCount: 3
    }, null, 2), 'utf8');

    // 3. Phase 3 fatal delivery failure
    const phase3FatalId = 'msg-exp-phase3-fatal-3';
    fs.writeFileSync(path.join(dlqDir, `expired_1700000000003_${phase3FatalId}.json`), JSON.stringify({
      id: phase3FatalId,
      from: 'sender',
      to: recipient,
      lastError: 'EBUSY: transient',
      isTransient: true,
      retries: 0,
      retryCount: 0,
      payload: { test: true }
    }, null, 2), 'utf8');

    const daemon = new DlqRetryDaemon(ctx.meshDir, { maxRetries: 3 });
    await daemon.processDlqOnce(async () => {
      throw new Error('INVALID_SCHEMA: fatal error during phase 2 delivery');
    });

    assert.equal(daemon.stats.poisoned, 3);
    for (const id of [ttlId, exhaustedId, phase3FatalId]) {
      assert.equal(fs.existsSync(path.join(daemon.poisonDir, `${id}.json`)), true, `Expected normalized poison file ${id}.json`);
      const syncStatus = getMessageStatus(recipient, id);
      const asyncStatus = await getMessageStatusAsync(recipient, id);
      assert.equal(syncStatus && syncStatus.status, 'DLQ_POISONED');
      assert.equal(asyncStatus && asyncStatus.status, 'DLQ_POISONED');
    }
  });

  test('processDlqOnce keeps corrupt, non-object, and invalid-id expired_* files on their original filename in poison/', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-legacy-expired-corrupt-');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    const corruptExpired = 'expired_1700000000010_corrupt.json';
    const nonObjExpired = 'expired_1700000000011_array.json';
    const invalidIdExpired = 'expired_1700000000012_badid.json';
    const missingIdExpired = 'expired_1700000000013_noid.json';

    fs.writeFileSync(path.join(daemon.dlqDir, corruptExpired), '{broken json', 'utf8');
    fs.writeFileSync(path.join(daemon.dlqDir, nonObjExpired), '["not-an-object"]', 'utf8');
    fs.writeFileSync(path.join(daemon.dlqDir, invalidIdExpired), JSON.stringify({
      id: '../escape-attempt',
      to: 'agent_a',
      lastError: 'INVALID_SCHEMA',
      isTransient: false
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(daemon.dlqDir, missingIdExpired), JSON.stringify({
      to: 'agent_a',
      lastError: 'INVALID_SCHEMA',
      isTransient: false
    }, null, 2), 'utf8');

    const origStderrWrite = process.stderr.write;
    process.stderr.write = () => true;
    try {
      await daemon.processDlqOnce();
    } finally {
      process.stderr.write = origStderrWrite;
    }

    assert.equal(daemon.stats.poisoned, 4);
    for (const filename of [corruptExpired, nonObjExpired, invalidIdExpired, missingIdExpired]) {
      assert.equal(fs.existsSync(path.join(daemon.dlqDir, filename)), false, `${filename} must be moved out of dlq/`);
      assert.equal(fs.existsSync(path.join(daemon.poisonDir, filename)), true, `${filename} must keep its original filename in dlq/poison/`);
    }
  });
});
