/**
 * test/ttl-expiration-dlq-compaction.test.js
 *
 * Regression tests for:
 * 1. TTL expiration enforcement and timestamp/expiresAt preservation in DlqRetryDaemon & MessageEnvelope.
 * 2. Archival of expired terminal envelopes (COMPLETED, ACKNOWLEDGED, FAILED, DLQ_FAILED) during
 *    compactMailboxes and pruneExpiredInbox under per-mailbox locks without false DLQ_FAILED routing.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { MessageEnvelope } = require('../src/core/message');
const {
  writeMessage,
  readInbox,
  compactMailboxes,
  pruneExpiredInbox,
  isEnvelopeExpired,
  isTerminalEnvelopeStatus,
  clearMeshCache
} = require('../src/core/mesh');
const {
  enqueueDlq,
  getDlqDir,
  getPoisonDir,
  updateMessageStatusAsync,
  getMessageStatus,
  getMessageStatusAsync
} = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

describe('TTL Expiration in DLQ Retry & MessageEnvelope', () => {
  test('isEnvelopeExpired evaluates ttl/ttlMs against epochMs or ISO timestamp and numeric/ISO expiresAt without ignoring terminal status', () => {
    const now = Date.now();

    assert.equal(isEnvelopeExpired({ epochMs: now - 5000, ttl: 1000 }, now), true);
    assert.equal(isEnvelopeExpired({ epochMs: now - 500, ttl: 5000 }, now), false);
    assert.equal(isEnvelopeExpired({ epochMs: now - 5000, ttlMs: 1000 }, now), true);
    assert.equal(isEnvelopeExpired({ timestamp: new Date(now - 5000).toISOString(), ttl: 1000 }, now), true);
    assert.equal(isEnvelopeExpired({ timestamp: new Date(now - 5000).toISOString(), ttlMs: 1000 }, now), true);
    assert.equal(isEnvelopeExpired({ timestamp: new Date(now - 500).toISOString(), ttlMs: 5000 }, now), false);
    assert.equal(isEnvelopeExpired({ expiresAt: now - 100 }, now), true);
    assert.equal(isEnvelopeExpired({ expiresAt: new Date(now - 100).toISOString() }, now), true);
    assert.equal(isEnvelopeExpired({ expiresAt: now + 60000 }, now), false);
    // Remains strictly a time-window check even when read/status are terminal
    assert.equal(isEnvelopeExpired({ epochMs: now - 5000, ttl: 1000, read: true, status: 'COMPLETED' }, now), true);
  });

  test('MessageEnvelope preserves explicit valid expiresAt when ttl/ttlMs is present and computes epochMs + ttl when omitted', () => {
    const createdMs = Date.now() - 10000;
    const explicitExp = createdMs + 2500;

    const envWithNumericExp = new MessageEnvelope({
      sender: 'alpha',
      recipient: 'beta',
      epochMs: createdMs,
      ttl: 60000,
      expiresAt: explicitExp,
      payload: { msg: 'numeric' }
    });
    assert.equal(envWithNumericExp.ttl, 60000);
    assert.equal(envWithNumericExp.expiresAt, explicitExp);

    const explicitIso = new Date(createdMs + 3000).toISOString();
    const envWithIsoExp = new MessageEnvelope({
      sender: 'alpha',
      recipient: 'beta',
      epochMs: createdMs,
      ttlMs: 60000,
      expiresAt: explicitIso,
      payload: { msg: 'iso' }
    });
    assert.equal(envWithIsoExp.ttl, 60000);
    assert.equal(envWithIsoExp.expiresAt, Date.parse(explicitIso));

    const envComputed = new MessageEnvelope({
      sender: 'alpha',
      recipient: 'beta',
      epochMs: createdMs,
      ttl: 5000,
      payload: { msg: 'computed' }
    });
    assert.equal(envComputed.ttl, 5000);
    assert.equal(envComputed.expiresAt, createdMs + 5000);
  });

  test('Case A: DlqRetryDaemon poisons expired ttl record with transient error as EXPIRED_TTL without delivering', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-ttl-case-a-');
    const msgId = crypto.randomUUID();
    const recipient = 'worker_case_a';
    const createdMs = Date.now() - 5000;

    enqueueDlq({
      id: msgId,
      from: 'coordinator',
      to: recipient,
      timestamp: new Date(createdMs).toISOString(),
      epochMs: createdMs,
      ttl: 500,
      payload: { task: 'stale_ttl_task' }
    }, 'EBUSY: transient contention');

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 0);
    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(readInbox(recipient).length, 0);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, `${msgId}.json`)), false);

    const poisonPath = path.join(daemon.poisonDir, `${msgId}.json`);
    assert.equal(fs.existsSync(poisonPath), true);
    const poisoned = JSON.parse(fs.readFileSync(poisonPath, 'utf8'));
    assert.equal(poisoned.deadLetterReason, 'EXPIRED_TTL');
    assert.equal(poisoned.failureReason, 'EXPIRED_TTL');
    assert.equal(poisoned.lastError, 'EXPIRED_TTL');
    assert.equal(poisoned.isTransient, false);
  });

  test('Case B: DlqRetryDaemon poisons expired expiresAt-only record with transient error as EXPIRED_TTL without delivering', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-ttl-case-b-');
    const msgId = crypto.randomUUID();
    const recipient = 'worker_case_b';

    enqueueDlq({
      id: msgId,
      from: 'coordinator',
      to: recipient,
      expiresAt: Date.now() - 2000,
      payload: { task: 'stale_expires_at_task' }
    }, 'ETIMEDOUT: temporary outage');

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 0);
    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(readInbox(recipient).length, 0);

    const poisonPath = path.join(daemon.poisonDir, `${msgId}.json`);
    assert.equal(fs.existsSync(poisonPath), true);
    const poisoned = JSON.parse(fs.readFileSync(poisonPath, 'utf8'));
    assert.equal(poisoned.deadLetterReason, 'EXPIRED_TTL');
    assert.equal(poisoned.failureReason, 'EXPIRED_TTL');
    assert.equal(poisoned.lastError, 'EXPIRED_TTL');
    assert.equal(poisoned.isTransient, false);
  });

  test('Unexpired DLQ retry preserves original timestamp, epochMs, and expiresAt on delivered envelope', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-ttl-preserve-');
    const msgId = crypto.randomUUID();
    const recipient = 'worker_preserve_ts';
    const origEpochMs = Date.now() - 10000;
    const origTimestamp = new Date(origEpochMs).toISOString();
    const ttl = 120000;
    const origExpiresAt = origEpochMs + ttl;

    enqueueDlq({
      id: msgId,
      from: 'coordinator',
      to: recipient,
      timestamp: origTimestamp,
      epochMs: origEpochMs,
      ttl,
      expiresAt: origExpiresAt,
      payload: { task: 'valid_retry_task' }
    }, 'EBUSY: transient lock');

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    assert.equal(daemon.stats.retried, 1);
    assert.equal(daemon.stats.poisoned, 0);

    const inbox = readInbox(recipient);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, msgId);
    assert.equal(inbox[0].timestamp, origTimestamp);
    assert.equal(inbox[0].epochMs, origEpochMs);
    assert.equal(inbox[0].ttl, ttl);
    assert.equal(inbox[0].expiresAt, origExpiresAt);
  });

  test('Phase 2 race: item expiring between Phase 1 claim and Phase 2 delivery is poisoned in Phase 3 without delivery', async (t) => {
    withIsolatedMeshEnv(t, 'dlq-ttl-phase2-race-');
    const daemon = new DlqRetryDaemon();
    const now = Date.now();

    // Use lexicographically ordered IDs so firstId is processed before secondId in Phase 2
    const firstId = '00000000-0000-4000-8000-000000000001';
    const secondId = '00000000-0000-4000-8000-000000000002';

    daemon.enqueueDeadLetter({
      id: firstId,
      sender: 'coordinator',
      recipient: 'worker_race',
      lastError: 'EBUSY: transient',
      payload: { order: 1 }
    });

    daemon.enqueueDeadLetter({
      id: secondId,
      sender: 'coordinator',
      recipient: 'worker_race',
      expiresAt: now + 60,
      lastError: 'EBUSY: transient',
      payload: { order: 2 }
    });

    const deliveredOrders = [];
    await daemon.processDlqOnce(async (_recipient, payload) => {
      deliveredOrders.push(payload.order);
      if (payload.order === 1) {
        // Delay long enough for secondId to expire before Phase 2 reaches it
        await new Promise((r) => setTimeout(r, 120));
      }
    });

    assert.deepEqual(deliveredOrders, [1], 'Expired second item must never be delivered in Phase 2');
    assert.equal(daemon.stats.retried, 1);
    assert.equal(daemon.stats.poisoned, 1);
    assert.equal(fs.existsSync(path.join(daemon.dlqDir, `${secondId}.json`)), false);

    const poisonPath = path.join(daemon.poisonDir, `${secondId}.json`);
    assert.equal(fs.existsSync(poisonPath), true);
    const poisoned = JSON.parse(fs.readFileSync(poisonPath, 'utf8'));
    assert.equal(poisoned.deadLetterReason, 'EXPIRED_TTL');
    assert.equal(poisoned.failureReason, 'EXPIRED_TTL');
    assert.equal(poisoned.lastError, 'EXPIRED_TTL');
    assert.equal(poisoned.isTransient, false);
  });
});

describe('Compaction & Pruning Terminal-Status Archival', () => {
  test('isTerminalEnvelopeStatus identifies terminal statuses case-insensitively and rejects non-terminal statuses', () => {
    assert.equal(isTerminalEnvelopeStatus({ status: 'COMPLETED' }), true);
    assert.equal(isTerminalEnvelopeStatus({ status: 'completed' }), true);
    assert.equal(isTerminalEnvelopeStatus({ status: 'ACKNOWLEDGED' }), true);
    assert.equal(isTerminalEnvelopeStatus({ status: 'FAILED' }), true);
    assert.equal(isTerminalEnvelopeStatus({ status: 'DLQ_FAILED' }), true);
    assert.equal(isTerminalEnvelopeStatus({ status: 'QUEUED' }), false);
    assert.equal(isTerminalEnvelopeStatus({ status: 'PROCESSING' }), false);
    assert.equal(isTerminalEnvelopeStatus({}), false);
    assert.equal(isTerminalEnvelopeStatus(null), false);
  });

  test('compactMailboxes archives expired terminal envelopes and dead-letters only non-terminal expired envelopes, respecting dryRun', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'compact-terminal-archive-');
    clearMeshCache();

    const agent = 'worker_compact_ttl';
    const inboxDir = path.join(meshDir, 'inbox', agent);
    fs.mkdirSync(inboxDir, { recursive: true });

    const pastMs = Date.now() - 60000;
    const completedAt = new Date(pastMs + 500).toISOString();

    const writeRaw = (id, extra) => {
      const envelope = {
        id,
        from: 'lead',
        to: agent,
        sender: 'lead',
        recipient: agent,
        timestamp: new Date(pastMs).toISOString(),
        epochMs: pastMs,
        ttl: 1000,
        expiresAt: pastMs + 1000,
        payload: { task: id },
        ...extra
      };
      const filePath = path.join(inboxDir, `${pastMs}_${id}.json`);
      fs.writeFileSync(filePath, JSON.stringify(envelope, null, 2), 'utf8');
      return filePath;
    };

    const completedId = crypto.randomUUID();
    const ackedId = crypto.randomUUID();
    const failedId = crypto.randomUUID();
    const queuedId = crypto.randomUUID();
    const processingId = crypto.randomUUID();

    writeRaw(completedId, { status: 'COMPLETED', statusUpdatedAt: completedAt, result: { answer: 42 }, read: true });
    writeRaw(ackedId, { status: 'ACKNOWLEDGED', statusUpdatedAt: completedAt, read: true });
    writeRaw(failedId, { status: 'FAILED', statusUpdatedAt: completedAt, result: { error: 'boom' }, read: true });
    writeRaw(queuedId, { status: 'QUEUED' });
    writeRaw(processingId, { status: 'PROCESSING' });

    // Dry run must report counts accurately without mutating inbox, archive, or dlq
    const dryReport = await compactMailboxes({ meshDir, dryRun: true, removeEmpty: false });
    assert.equal(dryReport.archivedExpired, 3);
    assert.equal(dryReport.prunedExpired, 2);
    assert.equal(fs.readdirSync(inboxDir).length, 5);
    assert.equal(fs.existsSync(path.join(meshDir, 'dlq')), false);
    assert.equal(fs.existsSync(path.join(meshDir, 'archive')), false);

    // Live compaction
    const liveReport = await compactMailboxes({ meshDir, dryRun: false, removeEmpty: false });
    assert.equal(liveReport.archivedExpired, 3);
    assert.equal(liveReport.prunedExpired, 2);
    assert.equal(fs.readdirSync(inboxDir).length, 0);

    // Terminal envelopes must be in archive/<YYYY-MM-DD>/<agent>/ and NEVER in dlq/
    const dlqDir = getDlqDir();
    const dlqFiles = fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json'));
    assert.equal(dlqFiles.length, 2);
    assert.equal(fs.existsSync(path.join(dlqDir, `${completedId}.json`)), false);
    assert.equal(fs.existsSync(path.join(dlqDir, `${ackedId}.json`)), false);
    assert.equal(fs.existsSync(path.join(dlqDir, `${failedId}.json`)), false);
    assert.equal(fs.existsSync(path.join(dlqDir, `${queuedId}.json`)), true);
    assert.equal(fs.existsSync(path.join(dlqDir, `${processingId}.json`)), true);

    // Run DlqRetryDaemon — non-terminal expired items move to poison/, terminal items stay archived with preserved status
    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();
    assert.equal(daemon.stats.poisoned, 2);
    assert.equal(fs.existsSync(path.join(getPoisonDir(), `${completedId}.json`)), false);

    // Status lookups must return preserved terminal states and results
    const completedSync = getMessageStatus(agent, completedId);
    const completedAsync = await getMessageStatusAsync(agent, completedId);
    assert.equal(completedSync.status, 'COMPLETED');
    assert.equal(completedAsync.status, 'COMPLETED');
    assert.deepEqual(completedAsync.result, { answer: 42 });
    assert.equal(completedAsync.statusUpdatedAt, completedAt);
    assert.equal(completedAsync.read, true);

    const ackedAsync = await getMessageStatusAsync(agent, ackedId);
    assert.equal(ackedAsync.status, 'ACKNOWLEDGED');
    assert.equal(ackedAsync.read, true);

    const failedAsync = await getMessageStatusAsync(agent, failedId);
    assert.equal(failedAsync.status, 'FAILED');
    assert.deepEqual(failedAsync.result, { error: 'boom' });

    // Non-terminal expired items resolved as DLQ_POISONED after DlqRetryDaemon
    const queuedAsync = await getMessageStatusAsync(agent, queuedId);
    assert.equal(queuedAsync.status, 'DLQ_POISONED');
  });

  test('pruneExpiredInbox archives expired terminal envelopes and dead-letters only non-terminal expired envelopes', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'prune-terminal-archive-');
    clearMeshCache();

    const agent = 'worker_prune_ttl';
    const inboxDir = path.join(meshDir, 'inbox', agent);
    const dlqDir = path.join(meshDir, 'dlq');
    fs.mkdirSync(inboxDir, { recursive: true });

    const pastMs = Date.now() - 45000;
    const completedId = crypto.randomUUID();
    const queuedId = crypto.randomUUID();

    fs.writeFileSync(path.join(inboxDir, `${pastMs}_${completedId}.json`), JSON.stringify({
      id: completedId,
      from: 'lead',
      to: agent,
      epochMs: pastMs,
      ttl: 1000,
      status: 'COMPLETED',
      statusUpdatedAt: new Date(pastMs + 200).toISOString(),
      result: { ok: true },
      read: true,
      payload: { job: 'done' }
    }), 'utf8');

    fs.writeFileSync(path.join(inboxDir, `${pastMs}_${queuedId}.json`), JSON.stringify({
      id: queuedId,
      from: 'lead',
      to: agent,
      epochMs: pastMs,
      ttl: 1000,
      status: 'QUEUED',
      payload: { job: 'stuck' }
    }), 'utf8');

    const { active, pruned, archived } = pruneExpiredInbox(inboxDir, dlqDir);
    assert.equal(active.length, 0);
    assert.equal(pruned.length, 2);
    assert.equal(archived.length, 1);
    assert.equal(archived[0].id, completedId);
    assert.equal(archived[0].status, 'COMPLETED');

    assert.equal(fs.existsSync(path.join(dlqDir, `${completedId}.json`)), false);
    assert.equal(fs.existsSync(path.join(dlqDir, `${queuedId}.json`)), true);

    const daemon = new DlqRetryDaemon();
    await daemon.processDlqOnce();

    const statusSync = getMessageStatus(agent, completedId);
    const statusAsync = await getMessageStatusAsync(agent, completedId);
    assert.equal(statusSync.status, 'COMPLETED');
    assert.equal(statusAsync.status, 'COMPLETED');
    assert.deepEqual(statusAsync.result, { ok: true });
    assert.equal(statusAsync.read, true);
  });

  test('concurrent updateMessageStatusAsync marking an expiring message COMPLETED during compactMailboxes never flips to DLQ_FAILED', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'compact-concurrent-status-');
    clearMeshCache();

    const agent = 'worker_concurrent_ttl';
    const msg = await writeMessage(agent, {
      from: 'lead',
      to: agent,
      message: 'expiring task',
      ttl: 50
    });

    // Wait for TTL to elapse
    await new Promise((r) => setTimeout(r, 80));

    // Mark COMPLETED concurrently with compaction
    const [updated] = await Promise.all([
      updateMessageStatusAsync(agent, msg.messageId, 'COMPLETED', { finished: true }),
      compactMailboxes({ meshDir, dryRun: false, removeEmpty: false })
    ]);

    // Run one more compaction pass to ensure any remaining expired completed message is archived
    await compactMailboxes({ meshDir, dryRun: false, removeEmpty: false });

    const finalStatus = await getMessageStatusAsync(agent, msg.messageId);
    assert.ok(finalStatus, 'Message status must be resolvable');

    if (updated) {
      // If updateMessageStatusAsync won the lock before compaction dead-lettered the message,
      // the message MUST remain COMPLETED and never flip to DLQ_FAILED.
      assert.equal(finalStatus.status, 'COMPLETED');
      assert.deepEqual(finalStatus.result, { finished: true });
      assert.equal(fs.existsSync(path.join(getDlqDir(), `${msg.messageId}.json`)), false);
    } else {
      // If compaction acquired the lock first while still QUEUED, it legitimately dead-lettered it.
      assert.equal(finalStatus.status, 'DLQ_FAILED');
    }
  });
});
