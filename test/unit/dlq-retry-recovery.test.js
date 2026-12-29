/**
 * test/unit/dlq-retry-recovery.test.js
 *
 * Deterministic unit tests for DlqRetryDaemon testability seams and recovery paths:
 * - lockTtlMs / renewThresholdMs constructor defaults and overrides
 * - Phase 3 lock renewal and lease-loss abort
 * - Phase 3 concurrent unlink handling on delivered and failed outcomes
 * - Phase 3 fatal poison transitions and _moveToPoison error handling
 * - start() interval tick error logging and stop() clearing _immediateTimer
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { DlqRetryDaemon } = require('../../src/core/dlq-retry');
const { releaseLock, SecurityError } = require('../../src/core/mesh');
const { metrics } = require('../../src/core/metrics');
const { withIsolatedMeshEnv } = require('../helpers/isolated-env');

function getCounterVal(name, labels) {
  const key = `${name}:${JSON.stringify(labels)}`;
  return (metrics.counters.get(key) && metrics.counters.get(key).value) || 0;
}

describe('DlqRetryDaemon Deterministic Recovery Seams', () => {
  test('uses 5000ms lockTtlMs and Math.max(250, floor(ttl/2)) renewThresholdMs by default and honors overrides', (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-lock-opts-');

    const defaults = new DlqRetryDaemon(ctx.meshDir);
    assert.equal(defaults.lockTtlMs, 5000);
    assert.equal(defaults.renewThresholdMs, 2500);

    const customTtl = new DlqRetryDaemon(ctx.meshDir, { lockTtlMs: 1200 });
    assert.equal(customTtl.lockTtlMs, 1200);
    assert.equal(customTtl.renewThresholdMs, 600);

    const smallTtl = new DlqRetryDaemon(ctx.meshDir, { lockTtlMs: 300 });
    assert.equal(smallTtl.lockTtlMs, 300);
    assert.equal(smallTtl.renewThresholdMs, 250);

    const explicitRenew = new DlqRetryDaemon(ctx.meshDir, { lockTtlMs: 1000, renewThresholdMs: 0 });
    assert.equal(explicitRenew.lockTtlMs, 1000);
    assert.equal(explicitRenew.renewThresholdMs, 0);

    const invalidFallback = new DlqRetryDaemon(ctx.meshDir, { lockTtlMs: -1, renewThresholdMs: -5 });
    assert.equal(invalidFallback.lockTtlMs, 5000);
    assert.equal(invalidFallback.renewThresholdMs, 2500);
  });

  test('Phase 3 renews dlq_storage lock when renewThresholdMs elapses and commits all outcomes', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-phase3-renew-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, {
      lockTtlMs: 4000,
      renewThresholdMs: 0
    });

    daemon.enqueueDeadLetter({
      id: 'renew_01',
      sender: 'coord',
      recipient: 'worker_renew',
      lastError: 'EBUSY: transient',
      payload: { seq: 1 }
    });
    daemon.enqueueDeadLetter({
      id: 'renew_02',
      sender: 'coord',
      recipient: 'worker_renew',
      lastError: 'EBUSY: transient',
      payload: { seq: 2 }
    });

    const metaPath = path.join(ctx.meshDir, 'locks', 'dlq_storage.lock', 'metadata.json');
    const observedRenewedAt = [];
    const origUnlink = fs.promises.unlink;
    fs.promises.unlink = async function wrappedUnlink(targetPath, ...args) {
      if (typeof targetPath === 'string' && targetPath.startsWith(daemon.dlqDir) && fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        observedRenewedAt.push({ ttlMs: meta.ttlMs, renewedAt: meta.renewedAt });
      }
      return origUnlink.call(this, targetPath, ...args);
    };

    try {
      await daemon.processDlqOnce(async () => {});
    } finally {
      fs.promises.unlink = origUnlink;
    }

    assert.equal(daemon.stats.retried, 2);
    assert.equal(observedRenewedAt.length, 2);
    assert.ok(
      observedRenewedAt.every((entry) => entry.ttlMs === 4000 && Number.isFinite(entry.renewedAt)),
      `Expected Phase 3 lock renewal metadata with ttlMs=4000, got ${JSON.stringify(observedRenewedAt)}`
    );
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'renew_01.json')), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'renew_02.json')), false);
  });

  test('Phase 3 aborts remaining commits immediately when renewLock detects lease loss', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-phase3-lease-loss-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, {
      lockTtlMs: 4000,
      renewThresholdMs: 0
    });

    daemon.enqueueDeadLetter({
      id: 'lease_01',
      sender: 'coord',
      recipient: 'worker_lease',
      lastError: 'EBUSY: transient',
      payload: { seq: 1 }
    });
    daemon.enqueueDeadLetter({
      id: 'lease_02',
      sender: 'coord',
      recipient: 'worker_lease',
      lastError: 'EBUSY: transient',
      payload: { seq: 2 }
    });

    const lockDir = path.join(ctx.meshDir, 'locks', 'dlq_storage.lock');
    const metaPath = path.join(lockDir, 'metadata.json');
    const stolenToken = 'stolen-phase3-lease-token';
    let stoleLock = false;

    const origUnlink = fs.promises.unlink;
    fs.promises.unlink = async function wrappedUnlink(targetPath, ...args) {
      const result = await origUnlink.call(this, targetPath, ...args);
      if (!stoleLock && typeof targetPath === 'string' && targetPath.endsWith('lease_01.json') && fs.existsSync(metaPath)) {
        stoleLock = true;
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        meta.token = stolenToken;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
      }
      return result;
    };

    t.after(async () => {
      try {
        await releaseLock({ lockDir, token: stolenToken });
      } catch {}
    });

    try {
      await daemon.processDlqOnce(async () => {});
    } finally {
      fs.promises.unlink = origUnlink;
    }

    assert.equal(stoleLock, true, 'Test must simulate lease theft after first Phase 3 commit');
    assert.equal(daemon.stats.retried, 1, 'Second outcome must not commit after Phase 3 lease loss');
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'lease_01.json')), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'lease_02.json')), true, 'Uncommitted item must remain in dlqDir');
  });

  test('Phase 3 handles concurrent unlink for delivered and failed outcomes without resurrecting files', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-phase3-unlink-');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    daemon.enqueueDeadLetter({
      id: 'unlink_delivered',
      sender: 'coord',
      recipient: 'worker_unlink',
      lastError: 'EBUSY: transient',
      payload: { kind: 'delivered' }
    });
    daemon.enqueueDeadLetter({
      id: 'unlink_failed',
      sender: 'coord',
      recipient: 'worker_unlink',
      lastError: 'EBUSY: transient',
      payload: { kind: 'failed' }
    });

    await daemon.processDlqOnce(async (_to, payload) => {
      if (payload.kind === 'delivered') {
        fs.unlinkSync(path.join(daemon.dlqDir, 'unlink_delivered.json'));
        return;
      }
      fs.unlinkSync(path.join(daemon.dlqDir, 'unlink_failed.json'));
      throw new Error('ETIMEDOUT: transient failure after external removal');
    });

    assert.equal(daemon.stats.retried, 1, 'Delivered item removed concurrently still counts as retried');
    assert.equal(daemon.stats.poisoned, 0);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'unlink_delivered.json')), false);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'unlink_failed.json')), false, 'Failed removed item must not be resurrected');
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, 'unlink_failed.json')), false);
  });

  test('Phase 3 transitions fatal retry failures to poison and logs move errors cleanly', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-phase3-fatal-poison-');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    // Case 1: Fatal error during retry transitions cleanly into poison/
    daemon.enqueueDeadLetter({
      id: 'fatal_retry_ok',
      sender: 'coord',
      recipient: 'worker_fatal',
      lastError: 'EBUSY: initially transient',
      payload: { case: 'poison_ok' }
    });

    const beforePoisonMetric = getCounterVal('intercom_dlq_poisoned_total', { reason: 'SECURITY_VIOLATION' });

    await daemon.processDlqOnce(async () => {
      throw new Error('SECURITY_VIOLATION: recipient rejected');
    });

    const poisonPath = path.join(daemon.poisonDir, 'fatal_retry_ok.json');
    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'fatal_retry_ok.json')), false);
    assert.equal(fs.existsSync(poisonPath), true);

    const poisonedRecord = JSON.parse(fs.readFileSync(poisonPath, 'utf8'));
    assert.equal(poisonedRecord.isTransient, false);
    assert.equal(poisonedRecord.retryCount, 1);
    assert.equal(poisonedRecord.lastError, 'SECURITY_VIOLATION: recipient rejected');
    assert.equal(poisonedRecord.claimToken, undefined);
    assert.equal(poisonedRecord.claimedUntil, undefined);

    const afterPoisonMetric = getCounterVal('intercom_dlq_poisoned_total', { reason: 'SECURITY_VIOLATION' });
    assert.equal(afterPoisonMetric - beforePoisonMetric, 1);

    // Case 2: _moveToPoison fails with I/O error -> metric incremented, structured error logged, file stays in dlq/
    daemon.enqueueDeadLetter({
      id: 'fatal_move_err',
      sender: 'coord',
      recipient: 'worker_fatal',
      lastError: 'EBUSY: initially transient',
      payload: { case: 'move_err' }
    });

    const beforeMoveErrMetric = getCounterVal('intercom_dlq_io_errors_total', { operation: 'move_to_poison' });
    const stderrChunks = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk) {
      stderrChunks.push(String(chunk));
      return true;
    };

    const origMoveToPoison = daemon._moveToPoison.bind(daemon);
    daemon._moveToPoison = async () => {
      const err = new Error('EACCES: cannot move to poison dir');
      err.code = 'EACCES';
      throw err;
    };

    try {
      await daemon.processDlqOnce(async () => {
        throw new Error('INVALID_SCHEMA: non-transient failure');
      });
    } finally {
      daemon._moveToPoison = origMoveToPoison;
      process.stderr.write = origStderrWrite;
    }

    assert.equal(daemon.stats.poisoned, 1, 'Poisoned count must not increment when _moveToPoison fails');
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'fatal_move_err.json')), true);
    assert.equal(fs.existsSync(path.join(daemon.poisonDir, 'fatal_move_err.json')), false);
    const afterMoveErrMetric = getCounterVal('intercom_dlq_io_errors_total', { operation: 'move_to_poison' });
    assert.equal(afterMoveErrMetric - beforeMoveErrMetric, 1);
    assert.ok(stderrChunks.some((line) => line.includes('dlq_move_to_poison_error')));

    // Case 3: _moveToPoison throwing SecurityError must propagate
    daemon.enqueueDeadLetter({
      id: 'fatal_sec_err',
      sender: 'coord',
      recipient: 'worker_fatal',
      lastError: 'EBUSY: initially transient',
      payload: { case: 'sec_err' }
    });
    daemon._moveToPoison = async () => {
      throw new SecurityError('Synthetic symlink escape');
    };
    try {
      await assert.rejects(
        () => daemon.processDlqOnce(async () => {
          throw new Error('INVALID_SCHEMA: non-transient failure');
        }),
        SecurityError
      );
    } finally {
      daemon._moveToPoison = origMoveToPoison;
    }
  });

  test('start() interval tick logs poll_tick error when processDlqOnce throws', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-start-tick-err-');
    const daemon = new DlqRetryDaemon(ctx.meshDir);

    const beforePollTick = getCounterVal('intercom_dlq_io_errors_total', { operation: 'poll_tick' });
    const stderrChunks = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk) {
      stderrChunks.push(String(chunk));
      return true;
    };

    let tickFailedResolve;
    const tickFailed = new Promise((resolve) => { tickFailedResolve = resolve; });
    let tickCount = 0;

    daemon.processDlqOnce = async () => {
      tickCount++;
      try {
        throw new Error('Synthetic interval tick failure');
      } finally {
        if (tickCount === 1) {
          setImmediate(tickFailedResolve);
        }
      }
    };

    const keepAlive = setTimeout(() => {}, 5000);
    t.after(() => {
      clearTimeout(keepAlive);
      daemon.stop();
      process.stderr.write = origStderrWrite;
    });

    daemon.start(10);
    await tickFailed;
    daemon.stop();
    await new Promise((r) => setImmediate(r));

    const afterPollTick = getCounterVal('intercom_dlq_io_errors_total', { operation: 'poll_tick' });
    assert.ok(afterPollTick - beforePollTick >= 1, 'Expected start() interval catch to record poll_tick IO error');
    assert.ok(stderrChunks.some((line) => line.includes('dlq_poll_tick_error')), 'Expected structured poll_tick error log');
  });

  test('stop() clears pending _immediateTimer so scheduled follow-up sweep does not execute', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'dlq-stop-immediate-timer-');
    const daemon = new DlqRetryDaemon(ctx.meshDir, { maxBatchSize: 1 });

    daemon.enqueueDeadLetter({
      id: 'stop_imm_01',
      sender: 'coord',
      recipient: 'worker_stop',
      lastError: 'EBUSY: transient',
      payload: { seq: 1 }
    });
    daemon.enqueueDeadLetter({
      id: 'stop_imm_02',
      sender: 'coord',
      recipient: 'worker_stop',
      lastError: 'EBUSY: transient',
      payload: { seq: 2 }
    });

    daemon.start(60000);
    t.after(() => daemon.stop());

    await daemon.processDlqOnce(async () => {});
    assert.ok(daemon._immediateTimer !== null, 'Early-stopped sweep while running must schedule _immediateTimer');

    daemon.stop();
    assert.equal(daemon._immediateTimer, null, 'stop() must clear _immediateTimer');
    assert.equal(daemon.timer, null, 'stop() must clear interval timer');

    // Give the event loop a turn to prove the cleared timer does not fire
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(daemon.stats.retried, 1, 'Follow-up sweep must not execute after stop()');
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'stop_imm_02.json')), true);
  });
});
