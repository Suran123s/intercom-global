/**
 * test/fsync-mesh-wrappers.test.js
 *
 * Regression tests verifying INTERCOM_FSYNC_MODE and explicit fsync overrides across:
 * - atomicWriteFile and atomicWriteFileSync wrappers in src/core/mesh.js
 * - ackMessage, recordAckTombstones, recordAckTombstonesSync, compactMailboxes
 * - registerAgent, unregisterAgent, touchHeartbeat in src/core/registry.js
 * - routeMessageToAntigravity in src/bridges/antigravity-bridge.js
 * - Durability-critical DLQ writes (enqueueDlq, DlqRetryWorker.enqueueDeadLetter, poison writes)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  atomicWriteFile,
  atomicWriteFileSync,
  writeMessage,
  ackMessage,
  recordAckTombstones,
  recordAckTombstonesSync,
  compactMailboxes
} = require('../src/core/mesh');
const {
  registerAgent,
  unregisterAgent,
  touchHeartbeat
} = require('../src/core/registry');
const {
  routeMessageToAntigravity
} = require('../src/bridges/antigravity-bridge');
const { enqueueDlq } = require('../src/core/dlq');
const { DlqRetryDaemon } = require('../src/core/dlq-retry');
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

describe('Mesh atomicWriteFile wrappers honor INTERCOM_FSYNC_MODE', () => {
  test('atomicWriteFile and atomicWriteFileSync honor unset, relaxed, strict, and explicit overrides without mutating options', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-wrappers-direct-');
    const asyncSpy = spyAsyncFsync(t);
    const syncSpy = spySyncFsync(t);
    setFsyncModeForTest(t, undefined);

    const targetAsync = path.join(ctx.meshDir, 'wrapper-async.json');
    const targetSync = path.join(ctx.meshDir, 'wrapper-sync.json');

    // 1. Unset (defaults to relaxed): 0 fsyncs for omitted opts, string encoding, and object opts
    asyncSpy.calls = 0;
    await atomicWriteFile(targetAsync, '{"mode":"unset-default"}');
    await atomicWriteFile(targetAsync, '{"mode":"unset-str"}', 'utf8');
    const callerOpts = { baseDir: ctx.meshDir };
    await atomicWriteFile(targetAsync, '{"mode":"unset-obj"}', callerOpts);
    assert.equal('fsync' in callerOpts, false, 'atomicWriteFile must not mutate caller options object');

    syncSpy.calls = 0;
    atomicWriteFileSync(targetSync, '{"mode":"unset-default"}');
    atomicWriteFileSync(targetSync, '{"mode":"unset-str"}', 'utf8');
    const syncCallerOpts = { baseDir: ctx.meshDir };
    atomicWriteFileSync(targetSync, '{"mode":"unset-obj"}', syncCallerOpts);
    assert.equal('fsync' in syncCallerOpts, false, 'atomicWriteFileSync must not mutate caller options object');

    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'atomicWriteFile must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
      assert.equal(syncSpy.calls, 0, 'atomicWriteFileSync must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
    }

    // 2. Explicit relaxed mode: 0 fsyncs by default, 1 fsync with explicit { fsync: true }
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    asyncSpy.calls = 0;
    await atomicWriteFile(targetAsync, '{"mode":"relaxed"}', { baseDir: ctx.meshDir });
    syncSpy.calls = 0;
    atomicWriteFileSync(targetSync, '{"mode":"relaxed"}', { baseDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'atomicWriteFile must perform 0 fsyncs in relaxed mode');
      assert.equal(syncSpy.calls, 0, 'atomicWriteFileSync must perform 0 fsyncs in relaxed mode');
    }

    asyncSpy.calls = 0;
    await atomicWriteFile(targetAsync, '{"override":true}', { baseDir: ctx.meshDir, fsync: true });
    syncSpy.calls = 0;
    atomicWriteFileSync(targetSync, '{"override":true}', { baseDir: ctx.meshDir, fsync: true });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 1, 'atomicWriteFile must honor explicit { fsync: true } in relaxed mode');
      assert.equal(syncSpy.calls, 1, 'atomicWriteFileSync must honor explicit { fsync: true } in relaxed mode');
    }

    // 3. Strict mode: 1 fsync by default (including string encoding), 0 fsyncs with explicit { fsync: false }
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    asyncSpy.calls = 0;
    await atomicWriteFile(targetAsync, '{"mode":"strict-str"}', 'utf8');
    await atomicWriteFile(targetAsync, '{"mode":"strict-obj"}', { baseDir: ctx.meshDir });
    syncSpy.calls = 0;
    atomicWriteFileSync(targetSync, '{"mode":"strict-str"}', 'utf8');
    atomicWriteFileSync(targetSync, '{"mode":"strict-obj"}', { baseDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 2, 'atomicWriteFile must fsync every write in strict mode');
      assert.equal(syncSpy.calls, 2, 'atomicWriteFileSync must fsync every write in strict mode');
    }

    asyncSpy.calls = 0;
    await atomicWriteFile(targetAsync, '{"override":false}', { baseDir: ctx.meshDir, fsync: false });
    syncSpy.calls = 0;
    atomicWriteFileSync(targetSync, '{"override":false}', { baseDir: ctx.meshDir, fsync: false });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'atomicWriteFile must honor explicit { fsync: false } in strict mode');
      assert.equal(syncSpy.calls, 0, 'atomicWriteFileSync must honor explicit { fsync: false } in strict mode');
    }
  });

  test('ackMessage and recordAckTombstones honor unset, relaxed, and strict modes', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-ack-tombstones-');
    const asyncSpy = spyAsyncFsync(t);
    const syncSpy = spySyncFsync(t);
    setFsyncModeForTest(t, undefined);

    // Prepare 3 messages for acking under unset, relaxed, and strict modes
    const m1 = await writeMessage('ack_peer', { sender: 'tester', type: 'task_dispatch', payload: { n: 1 } }, { meshDir: ctx.meshDir });
    const m2 = await writeMessage('ack_peer', { sender: 'tester', type: 'task_dispatch', payload: { n: 2 } }, { meshDir: ctx.meshDir });
    const m3 = await writeMessage('ack_peer', { sender: 'tester', type: 'task_dispatch', payload: { n: 3 } }, { meshDir: ctx.meshDir });

    // 1. Unset (default relaxed)
    asyncSpy.calls = 0;
    const ack1 = await ackMessage('ack_peer', m1.messageId, { meshDir: ctx.meshDir });
    assert.equal(ack1, true);
    await recordAckTombstones('ack_peer', ['manual_tombstone_1'], { meshDir: ctx.meshDir });
    syncSpy.calls = 0;
    recordAckTombstonesSync('ack_peer', ['manual_tombstone_sync_1'], { meshDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'ackMessage + recordAckTombstones must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
      assert.equal(syncSpy.calls, 0, 'recordAckTombstonesSync must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
    }

    // 2. Explicit relaxed
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    asyncSpy.calls = 0;
    const ack2 = await ackMessage('ack_peer', m2.messageId, { meshDir: ctx.meshDir });
    assert.equal(ack2, true);
    await recordAckTombstones('ack_peer', ['manual_tombstone_2'], { meshDir: ctx.meshDir });
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'ackMessage + recordAckTombstones must perform 0 fsyncs in relaxed mode');
    }

    // 3. Strict mode
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    asyncSpy.calls = 0;
    const ack3 = await ackMessage('ack_peer', m3.messageId, { meshDir: ctx.meshDir });
    assert.equal(ack3, true);
    const ackStrictCalls = asyncSpy.calls;

    asyncSpy.calls = 0;
    await recordAckTombstones('ack_peer', ['manual_tombstone_3'], { meshDir: ctx.meshDir });
    const tombstoneStrictCalls = asyncSpy.calls;

    syncSpy.calls = 0;
    recordAckTombstonesSync('ack_peer', ['manual_tombstone_sync_3'], { meshDir: ctx.meshDir });
    const tombstoneSyncStrictCalls = syncSpy.calls;

    if (process.platform !== 'win32') {
      assert.ok(ackStrictCalls >= 2, `ackMessage in strict mode must fsync archive and tombstone writes (got ${ackStrictCalls})`);
      assert.ok(tombstoneStrictCalls >= 2, `recordAckTombstones in strict mode must fsync lock + tombstone writes (got ${tombstoneStrictCalls})`);
      assert.ok(tombstoneSyncStrictCalls >= 2, `recordAckTombstonesSync in strict mode must fsync lock + tombstone writes (got ${tombstoneSyncStrictCalls})`);
    }
  });

  test('compactMailboxes honors unset, relaxed, and strict modes for expired messages', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-compact-');
    const asyncSpy = spyAsyncFsync(t);
    setFsyncModeForTest(t, undefined);

    const pastIso = new Date(Date.now() - 60_000).toISOString();

    async function seedExpiredMessages(agentName, prefix) {
      // Non-terminal expired message -> moved to DLQ during compaction
      await writeMessage(agentName, {
        sender: 'tester',
        type: 'task_dispatch',
        expiresAt: pastIso,
        payload: { label: `${prefix}_nonterminal` }
      }, { meshDir: ctx.meshDir });
      // Terminal expired message -> moved to archive during compaction
      await writeMessage(agentName, {
        sender: 'tester',
        type: 'task_dispatch',
        status: 'COMPLETED',
        expiresAt: pastIso,
        payload: { label: `${prefix}_terminal` }
      }, { meshDir: ctx.meshDir });
    }

    // 1. Unset (default relaxed)
    await seedExpiredMessages('compact_unset', 'u');
    asyncSpy.calls = 0;
    const rUnset = await compactMailboxes({ meshDir: ctx.meshDir });
    assert.equal(rUnset.prunedExpired, 1);
    assert.equal(rUnset.archivedExpired, 1);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'compactMailboxes must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
    }

    // 2. Explicit relaxed
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    await seedExpiredMessages('compact_relaxed', 'r');
    asyncSpy.calls = 0;
    const rRelaxed = await compactMailboxes({ meshDir: ctx.meshDir });
    assert.equal(rRelaxed.prunedExpired, 1);
    assert.equal(rRelaxed.archivedExpired, 1);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'compactMailboxes must perform 0 fsyncs in relaxed mode');
    }

    // 3. Strict mode
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    await seedExpiredMessages('compact_strict', 's');
    asyncSpy.calls = 0;
    const rStrict = await compactMailboxes({ meshDir: ctx.meshDir });
    assert.equal(rStrict.prunedExpired, 1);
    assert.equal(rStrict.archivedExpired, 1);
    if (process.platform !== 'win32') {
      assert.ok(asyncSpy.calls >= 2, `compactMailboxes in strict mode must fsync archive and DLQ writes (got ${asyncSpy.calls})`);
    }
  });

  test('registerAgent, touchHeartbeat, and unregisterAgent honor unset, relaxed, and strict modes', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-registry-');
    const asyncSpy = spyAsyncFsync(t);
    setFsyncModeForTest(t, undefined);

    // 1. Unset (default relaxed)
    asyncSpy.calls = 0;
    await registerAgent({ name: 'reg_unset', ide: 'cursor', role: 'worker', meshDir: ctx.meshDir });
    await touchHeartbeat('reg_unset');
    await unregisterAgent('reg_unset', false);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'registerAgent/touchHeartbeat/unregisterAgent must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
    }

    // 2. Explicit relaxed
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    asyncSpy.calls = 0;
    await registerAgent({ name: 'reg_relaxed', ide: 'cursor', role: 'worker', meshDir: ctx.meshDir });
    await touchHeartbeat('reg_relaxed');
    await unregisterAgent('reg_relaxed', false);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'registerAgent/touchHeartbeat/unregisterAgent must perform 0 fsyncs in relaxed mode');
    }

    // 3. Strict mode
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    asyncSpy.calls = 0;
    await registerAgent({ name: 'reg_strict', ide: 'cursor', role: 'worker', meshDir: ctx.meshDir });
    const regCalls = asyncSpy.calls;

    asyncSpy.calls = 0;
    await touchHeartbeat('reg_strict');
    const hbCalls = asyncSpy.calls;

    asyncSpy.calls = 0;
    await unregisterAgent('reg_strict', false);
    const unregCalls = asyncSpy.calls;

    if (process.platform !== 'win32') {
      assert.ok(regCalls >= 2, `registerAgent in strict mode must fsync lock + card writes (got ${regCalls})`);
      assert.ok(hbCalls >= 2, `touchHeartbeat in strict mode must fsync lock + card writes (got ${hbCalls})`);
      assert.ok(unregCalls >= 2, `unregisterAgent in strict mode must fsync lock + card writes (got ${unregCalls})`);
    }
  });

  test('routeMessageToAntigravity honors unset, relaxed, and strict modes across dual mailboxes', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-antigravity-');
    const workspaceRoot = path.join(ctx.root, 'isolated-workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const asyncSpy = spyAsyncFsync(t);
    setFsyncModeForTest(t, undefined);

    // 1. Unset (default relaxed)
    asyncSpy.calls = 0;
    const resUnset = await routeMessageToAntigravity(
      { sender: 'tester', message: 'hello unset' },
      { meshDir: ctx.meshDir, workspaceRoot }
    );
    assert.equal(resUnset.success, true);
    assert.equal(resUnset.dualMailboxes.length, 2);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'routeMessageToAntigravity must perform 0 fsyncs when INTERCOM_FSYNC_MODE is unset');
    }

    // 2. Explicit relaxed
    process.env.INTERCOM_FSYNC_MODE = 'relaxed';
    asyncSpy.calls = 0;
    const resRelaxed = await routeMessageToAntigravity(
      { sender: 'tester', message: 'hello relaxed' },
      { meshDir: ctx.meshDir, workspaceRoot }
    );
    assert.equal(resRelaxed.success, true);
    assert.equal(resRelaxed.dualMailboxes.length, 2);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 0, 'routeMessageToAntigravity must perform 0 fsyncs in relaxed mode');
    }

    // 3. Strict mode
    process.env.INTERCOM_FSYNC_MODE = 'strict';
    asyncSpy.calls = 0;
    const resStrict = await routeMessageToAntigravity(
      { sender: 'tester', message: 'hello strict' },
      { meshDir: ctx.meshDir, workspaceRoot }
    );
    assert.equal(resStrict.success, true);
    assert.equal(resStrict.dualMailboxes.length, 2);
    if (process.platform !== 'win32') {
      assert.equal(asyncSpy.calls, 2, 'routeMessageToAntigravity in strict mode must fsync both dual mailbox writes');
    }
  });

  test('durability-critical DLQ writes still pass explicit fsync: true in relaxed mode', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'fsync-dlq-durable-');
    const syncSpy = spySyncFsync(t);
    setFsyncModeForTest(t, 'relaxed');

    // 1. enqueueDlq in src/core/dlq.js
    syncSpy.calls = 0;
    enqueueDlq({
      id: 'dlq_durable_1',
      sender: 'tester',
      recipient: 'offline_peer',
      payload: { msg: 'critical' }
    }, 'PERMANENT_FAILURE');
    if (process.platform !== 'win32') {
      assert.equal(syncSpy.calls, 1, 'enqueueDlq must explicitly fsync dead-letter record even in relaxed mode');
    }

    // 2. DlqRetryDaemon.enqueueDeadLetter in src/core/dlq-retry.js
    const worker = new DlqRetryDaemon(ctx.meshDir);
    syncSpy.calls = 0;
    worker.enqueueDeadLetter({
      id: 'dlq_durable_2',
      sender: 'tester',
      recipient: 'offline_peer',
      lastError: 'ECONNREFUSED',
      payload: { msg: 'critical-retry' }
    });
    if (process.platform !== 'win32') {
      assert.equal(syncSpy.calls, 1, 'DlqRetryDaemon.enqueueDeadLetter must explicitly fsync dead-letter record even in relaxed mode');
    }
  });
});
