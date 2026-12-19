// test/dlq-retry-schema.test.js - DLQ Error Field Schema Unification Tests
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { enqueueDlq, getDlqDir } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
const { readInbox } = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('enqueueDlq() transient ECONNREFUSED failure is retried by DlqRetryDaemon (retried=1, poisoned=0)', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-dlq-schema-1-');

  const entry = enqueueDlq({
    id: 'dlq-econnrefused-1',
    to: 'worker_target',
    from: 'orchestrator',
    payload: { task: 'retry-me' }
  }, 'connect ECONNREFUSED 127.0.0.1:4150');

  assert.equal(entry.lastError, 'connect ECONNREFUSED 127.0.0.1:4150');
  assert.equal(entry.failureReason, 'connect ECONNREFUSED 127.0.0.1:4150');
  assert.equal(entry.retryCount, 0);
  assert.equal(typeof entry.nextRetryAt, 'number');

  const daemon = new DlqRetryDaemon(meshDir, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 });
  await daemon.processDlqOnce();

  assert.equal(daemon.stats.retried, 1, 'Transient ECONNREFUSED entry must be retried');
  assert.equal(daemon.stats.poisoned, 0, 'Transient ECONNREFUSED entry must not be poisoned');
  assert.equal(fs.existsSync(path.join(daemon.dlqDir, 'dlq-econnrefused-1.json')), false);
  assert.equal(fs.existsSync(path.join(daemon.poisonDir, 'dlq-econnrefused-1.json')), false);

  const inbox = await readInbox('worker_target', { meshDir });
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0].payload, { task: 'retry-me' });
});

test('DlqRetryDaemon handles legacy on-disk DLQ entries with only failureReason (no lastError)', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-dlq-schema-2-');
  const dlqDir = getDlqDir();
  fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });

  // Write a legacy DLQ entry containing only failureReason (pre-unification format)
  const legacyEntry = {
    id: 'legacy-dlq-item-1',
    to: 'legacy_worker',
    from: 'dispatcher',
    failureReason: 'ECONNREFUSED: upstream temporarily unavailable',
    enqueuedAt: new Date().toISOString(),
    retries: 1
  };
  fs.writeFileSync(path.join(dlqDir, 'legacy-dlq-item-1.json'), JSON.stringify(legacyEntry, null, 2));

  const daemon = new DlqRetryDaemon(meshDir, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 });
  await daemon.processDlqOnce();

  assert.equal(daemon.stats.retried, 1, 'Legacy failureReason-only transient entry must be retried');
  assert.equal(daemon.stats.poisoned, 0, 'Legacy failureReason-only transient entry must not be poisoned');

  const inbox = await readInbox('legacy_worker', { meshDir });
  assert.equal(inbox.length, 1);
});

test('enqueueDlq() permanent fatal error is still moved to poison queue immediately', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-dlq-schema-3-');

  enqueueDlq({
    id: 'dlq-fatal-schema-1',
    to: 'worker_target',
    from: 'orchestrator',
    payload: { bad: true }
  }, 'INVALID_SCHEMA: missing required field');

  const daemon = new DlqRetryDaemon(meshDir, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100 });
  await daemon.processDlqOnce();

  assert.equal(daemon.stats.retried, 0);
  assert.equal(daemon.stats.poisoned, 1);
  assert.equal(fs.existsSync(path.join(daemon.poisonDir, 'dlq-fatal-schema-1.json')), true);
});
