// test/status-direct-lookup-and-a2a-cache.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  writeMessage,
  readInboxAsync,
  readInboxMessageAsync,
  clearMeshCache,
  safeWriteJson,
  SecurityError
} = require('../src/core/mesh');
const {
  enqueueDlq,
  getDlqDir,
  getDlqFile,
  getPoisonDir,
  getDlqMessageAsync,
  getPoisonedDlqMessage,
  getPoisonedDlqMessageAsync,
  getMessageStatus,
  getMessageStatusAsync
} = require('../src/core/dlq');
const {
  processA2AMessageAsync,
  syncA2ATaskFromMeshAckAsync,
  getA2ATaskAsync,
  getA2ATasksDir,
  getA2AMeshIndexDir,
  clearA2ATaskCache,
  getA2ACacheStats
} = require('../src/bridges/a2a');
const { dispatchMessage } = require('../src/core/server');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function spyAsyncFs(t) {
  const openedPaths = [];
  const readdirPaths = [];
  const origOpen = fs.promises.open;
  const origReadFile = fs.promises.readFile;
  const origReaddir = fs.promises.readdir;

  fs.promises.open = async function patchedOpen(p, ...args) {
    openedPaths.push(String(p));
    return origOpen.call(this, p, ...args);
  };
  fs.promises.readFile = async function patchedReadFile(p, ...args) {
    openedPaths.push(String(p));
    return origReadFile.call(this, p, ...args);
  };
  fs.promises.readdir = async function patchedReaddir(p, ...args) {
    readdirPaths.push(String(p));
    return origReaddir.call(this, p, ...args);
  };

  t.after(() => {
    fs.promises.open = origOpen;
    fs.promises.readFile = origReadFile;
    fs.promises.readdir = origReaddir;
  });

  return {
    openedPaths,
    readdirPaths,
    reset() {
      openedPaths.length = 0;
      readdirPaths.length = 0;
    }
  };
}

test('O(1) status lookups: missing/archived ID opens zero inbox, DLQ, and poison payload files', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-status-o1-miss-');
  clearMeshCache();

  const agent = 'status_worker';
  const dlqDir = getDlqDir();
  const poisonDir = getPoisonDir();

  // Populate inbox (40 files)
  for (let i = 0; i < 40; i++) {
    await writeMessage(agent, {
      from: 'sender',
      to: agent,
      message: `Inbox payload ${i}`
    });
  }

  // Populate DLQ (30 files)
  for (let i = 0; i < 30; i++) {
    enqueueDlq({
      id: `dlq-msg-${i}`,
      from: 'sender',
      to: agent,
      message: `DLQ payload ${i}`
    }, 'EBUSY: transient failure');
  }

  // Populate poison (15 files)
  fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 15; i++) {
    fs.writeFileSync(
      path.join(poisonDir, `poison-msg-${i}.json`),
      JSON.stringify({
        id: `poison-msg-${i}`,
        from: 'sender',
        to: agent,
        failureReason: 'INVALID_SCHEMA',
        retries: 1
      }),
      { mode: 0o600 }
    );
  }

  clearMeshCache();
  const spy = spyAsyncFs(t);

  // 1. Cold-cache missing ID lookup must open ZERO payload files and never readdir poison dir
  // (DLQ dir may be scanned on a direct miss solely to check legacy expired_<epochMs>_<id>.json files)
  const missingCold = await getMessageStatusAsync(agent, 'archived-or-missing-999');
  assert.strictEqual(missingCold, null);
  assert.strictEqual(
    spy.openedPaths.length,
    0,
    `Expected 0 file opens on cold missing-ID lookup, got ${spy.openedPaths.length}: ${spy.openedPaths.join(', ')}`
  );
  assert.ok(
    !spy.readdirPaths.some((p) => path.resolve(p) === path.resolve(poisonDir)),
    'Must not scan poison directory on status lookup'
  );

  // 2. Warm inboxDirCache missing ID lookup must open ZERO files and never readdir inbox or poison dirs
  await readInboxAsync(agent);
  spy.reset();
  const missingWarm = await getMessageStatusAsync(agent, 'archived-or-missing-999');
  assert.strictEqual(missingWarm, null);
  assert.strictEqual(spy.openedPaths.length, 0, 'Expected 0 file opens on warm missing-ID lookup');
  const nonDlqReaddirs = spy.readdirPaths.filter((p) => path.resolve(p) !== path.resolve(dlqDir));
  assert.strictEqual(
    nonDlqReaddirs.length,
    0,
    `Expected 0 non-DLQ readdir calls on warm missing-ID lookup, got: ${nonDlqReaddirs.join(', ')}`
  );
});

test('O(1) status lookups: cold inbox reads only matching envelope; DLQ and poison use direct paths', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-status-o1-hits-');
  clearMeshCache();

  const agent = 'status_hits_agent';
  const poisonDir = getPoisonDir();

  const inboxIds = [];
  for (let i = 0; i < 30; i++) {
    const written = await writeMessage(agent, {
      from: 'sender',
      to: agent,
      message: `Inbox hit payload ${i}`
    });
    inboxIds.push(written.messageId);
  }

  for (let i = 0; i < 20; i++) {
    enqueueDlq({
      id: `dlq-hit-${i}`,
      from: 'sender',
      to: agent,
      message: `DLQ hit payload ${i}`
    }, 'EBUSY: busy');
  }

  fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(
      path.join(poisonDir, `poison-hit-${i}.json`),
      JSON.stringify({
        id: `poison-hit-${i}`,
        from: 'sender',
        to: agent,
        failureReason: 'MALFORMED_JSON',
        retries: 2
      }),
      { mode: 0o600 }
    );
  }

  clearMeshCache();
  const spy = spyAsyncFs(t);

  // 1. Cold inbox hit opens ONLY the single matching envelope file
  const targetInboxId17 = inboxIds[17];
  const inboxHit = await getMessageStatusAsync(agent, targetInboxId17);
  assert.ok(inboxHit);
  assert.strictEqual(inboxHit.id, targetInboxId17);
  assert.strictEqual(
    spy.openedPaths.length,
    1,
    `Expected exactly 1 file open on cold inbox hit, got ${spy.openedPaths.length}: ${spy.openedPaths.join(', ')}`
  );
  assert.ok(spy.openedPaths[0].endsWith(`_${targetInboxId17}.json`));

  // 2. Warm inboxDirCache hit opens 0 files
  await readInboxAsync(agent);
  spy.reset();
  const targetInboxId5 = inboxIds[5];
  const warmHit = await getMessageStatusAsync(agent, targetInboxId5);
  assert.ok(warmHit);
  assert.strictEqual(warmHit.id, targetInboxId5);
  assert.strictEqual(spy.openedPaths.length, 0, 'Expected 0 file opens on warm inbox cache hit');

  // 3. Direct DLQ hit opens ONLY mesh/dlq/dlq-hit-12.json
  clearMeshCache();
  spy.reset();
  const dlqHit = await getMessageStatusAsync(agent, 'dlq-hit-12');
  assert.ok(dlqHit);
  assert.strictEqual(dlqHit.id, 'dlq-hit-12');
  assert.strictEqual(dlqHit.status, 'DLQ_FAILED');
  assert.strictEqual(
    spy.openedPaths.length,
    1,
    `Expected exactly 1 file open on DLQ hit, got ${spy.openedPaths.length}: ${spy.openedPaths.join(', ')}`
  );
  assert.ok(spy.openedPaths[0].endsWith('dlq-hit-12.json'));

  // 4. Direct poison hit opens ONLY mesh/dlq/poison/poison-hit-4.json
  spy.reset();
  const poisonHit = await getMessageStatusAsync(agent, 'poison-hit-4');
  assert.ok(poisonHit);
  assert.strictEqual(poisonHit.id, 'poison-hit-4');
  assert.strictEqual(poisonHit.status, 'DLQ_POISONED');
  assert.strictEqual(
    spy.openedPaths.length,
    1,
    `Expected exactly 1 file open on poison hit, got ${spy.openedPaths.length}: ${spy.openedPaths.join(', ')}`
  );
  assert.ok(spy.openedPaths[0].endsWith('poison-hit-4.json'));

  // 5. Legacy monolithic dlq.json fallback works when present
  safeWriteJson(getDlqFile(), [
    { id: 'legacy-dlq-77', to: agent, from: 'legacy-sender', failureReason: 'LEGACY_ERR' }
  ]);
  const legacyHit = await getMessageStatusAsync(agent, 'legacy-dlq-77');
  assert.ok(legacyHit);
  assert.strictEqual(legacyHit.id, 'legacy-dlq-77');
  assert.strictEqual(legacyHit.status, 'DLQ_FAILED');

  // 6. Sync getMessageStatus matches async behavior for inbox, DLQ, poison, and missing
  const targetInboxId3 = inboxIds[3];
  const syncInbox = getMessageStatus(agent, targetInboxId3);
  assert.ok(syncInbox && syncInbox.id === targetInboxId3);
  const syncDlq = getMessageStatus(agent, 'dlq-hit-9');
  assert.ok(syncDlq && syncDlq.status === 'DLQ_FAILED');
  const syncPoison = getMessageStatus(agent, 'poison-hit-2');
  assert.ok(syncPoison && syncPoison.status === 'DLQ_POISONED');
  assert.strictEqual(getMessageStatus(agent, 'nonexistent-sync-id'), null);
});

test('Direct status lookup helpers preserve SecurityError validation and symlink rejection', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-status-o1-sec-');
  clearMeshCache();

  await assert.rejects(
    () => getDlqMessageAsync('../escape'),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => getPoisonedDlqMessageAsync('../escape'),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => getPoisonedDlqMessage('../escape'),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => readInboxMessageAsync('../evil', 'msg-1'),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => getMessageStatusAsync('alice', '../escape'),
    (err) => err instanceof SecurityError
  );

  // Symlinked poison file must throw SecurityError
  const poisonDir = getPoisonDir();
  fs.mkdirSync(poisonDir, { recursive: true, mode: 0o700 });
  const outsideFile = path.join(path.dirname(getDlqDir()), 'outside-secret.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'sym-poison', secret: true }), { mode: 0o600 });
  fs.symlinkSync(outsideFile, path.join(poisonDir, 'sym-poison.json'));

  await assert.rejects(
    () => getPoisonedDlqMessageAsync('sym-poison'),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => getPoisonedDlqMessage('sym-poison'),
    (err) => err instanceof SecurityError
  );
});

test('A2A meshIdToTaskId stays bounded at INTERCOM_A2A_MAX_TASKS and resolves evicted tasks from by-mesh/ on disk', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-bounded-cache-');
  clearA2ATaskCache();

  const prevMax = process.env.INTERCOM_A2A_MAX_TASKS;
  process.env.INTERCOM_A2A_MAX_TASKS = '50';
  t.after(() => {
    if (prevMax === undefined) delete process.env.INTERCOM_A2A_MAX_TASKS;
    else process.env.INTERCOM_A2A_MAX_TASKS = prevMax;
    clearA2ATaskCache();
  });

  const agent = 'a2a_burst_agent';
  const createdTasks = [];

  for (let i = 0; i < 250; i++) {
    const task = await processA2AMessageAsync({
      sender: 'burst-client',
      recipient: agent,
      text: `Burst A2A task ${i}`
    }, dispatchMessage);
    createdTasks.push(task);

    const stats = getA2ACacheStats();
    assert.ok(stats.tasksSize <= 50, `tasks.size exceeded 50 at iteration ${i}: ${stats.tasksSize}`);
    assert.ok(stats.meshIndexSize <= 50, `meshIdToTaskId.size exceeded 50 at iteration ${i}: ${stats.meshIndexSize}`);
  }

  const finalStats = getA2ACacheStats();
  assert.strictEqual(finalStats.tasksSize, 50);
  assert.strictEqual(finalStats.meshIndexSize, 50);

  // The earliest task was evicted from both in-memory maps, but its by-mesh/ file remains on disk
  const evictedTask = createdTasks[0];
  const tasksDir = getA2ATasksDir();
  const indexDir = getA2AMeshIndexDir(tasksDir);
  const evictedIndexFile = path.join(indexDir, `${evictedTask.metadata.meshId}.json`);
  assert.ok(fs.existsSync(evictedIndexFile), 'Evicting from memory must leave by-mesh/ file intact on disk');

  // syncA2ATaskFromMeshAckAsync still resolves the evicted task from disk and updates it
  const updated = await syncA2ATaskFromMeshAckAsync(
    agent,
    evictedTask.metadata.meshId,
    'COMPLETED',
    { resolvedFromDisk: true }
  );
  assert.strictEqual(updated.length, 1);
  assert.strictEqual(updated[0].taskId, evictedTask.taskId);
  assert.strictEqual(updated[0].status, 'COMPLETED');
  assert.deepStrictEqual(updated[0].result, { resolvedFromDisk: true });

  // Cache remains strictly bounded after disk fallback repopulation
  const afterSyncStats = getA2ACacheStats();
  assert.ok(afterSyncStats.tasksSize <= 50, `tasks.size exceeded 50 after sync: ${afterSyncStats.tasksSize}`);
  assert.ok(afterSyncStats.meshIndexSize <= 50, `meshIdToTaskId.size exceeded 50 after sync: ${afterSyncStats.meshIndexSize}`);

  const reloaded = await getA2ATaskAsync(evictedTask.taskId);
  assert.ok(reloaded);
  assert.strictEqual(reloaded.status, 'COMPLETED');
  assert.deepStrictEqual(reloaded.result, { resolvedFromDisk: true });
});

test('A2A cacheTask evicts expired tasks from both tasks and meshIdToTaskId without deleting by-mesh/ disk files', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-a2a-expired-evict-');
  clearA2ATaskCache();

  const prevTtl = process.env.INTERCOM_A2A_TASK_TTL_MS;
  const prevMax = process.env.INTERCOM_A2A_MAX_TASKS;
  process.env.INTERCOM_A2A_TASK_TTL_MS = '150';
  process.env.INTERCOM_A2A_MAX_TASKS = '50';
  t.after(() => {
    if (prevTtl === undefined) delete process.env.INTERCOM_A2A_TASK_TTL_MS;
    else process.env.INTERCOM_A2A_TASK_TTL_MS = prevTtl;
    if (prevMax === undefined) delete process.env.INTERCOM_A2A_MAX_TASKS;
    else process.env.INTERCOM_A2A_MAX_TASKS = prevMax;
    clearA2ATaskCache();
  });

  const agent = 'a2a_exp_evict_agent';
  const task1 = await processA2AMessageAsync({
    sender: 'ttl-client',
    recipient: agent,
    text: 'Expiring task 1'
  }, dispatchMessage);
  const task2 = await processA2AMessageAsync({
    sender: 'ttl-client',
    recipient: agent,
    text: 'Expiring task 2'
  }, dispatchMessage);

  assert.strictEqual(getA2ACacheStats().tasksSize, 2);
  assert.strictEqual(getA2ACacheStats().meshIndexSize, 2);

  await new Promise((r) => setTimeout(r, 200));

  // Increase TTL before inserting a fresh task so cacheTask evicts task1 & task2 as expired
  process.env.INTERCOM_A2A_TASK_TTL_MS = '60000';
  await processA2AMessageAsync({
    sender: 'ttl-client',
    recipient: agent,
    text: 'Fresh task 3'
  }, dispatchMessage);

  const stats = getA2ACacheStats();
  assert.strictEqual(stats.tasksSize, 1, 'Expired tasks should be evicted from tasks map');
  assert.strictEqual(stats.meshIndexSize, 1, 'Expired tasks should also be evicted from meshIdToTaskId map');

  const indexDir = getA2AMeshIndexDir(getA2ATasksDir());
  assert.ok(fs.existsSync(path.join(indexDir, `${task1.metadata.meshId}.json`)), 'by-mesh file for task1 must remain on disk');
  assert.ok(fs.existsSync(path.join(indexDir, `${task2.metadata.meshId}.json`)), 'by-mesh file for task2 must remain on disk');
});
