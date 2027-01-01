const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  writeMessage,
  writeMessageSync,
  writeMessagesBatch,
  writeMessagesBatchSync,
  readInboxSync,
  readInboxAsync,
  ackMessage,
  checkAndMarkReadAsync,
  clearInbox,
  waitForUnread,
  listActiveMailboxes,
  broadcastToAgents,
  migrateLegacyMailboxSync,
  migrateLegacyMailboxAsync,
  getInboxFile,
  getInboxDir,
  acquireLock,
  releaseLock,
  clearMeshCache,
  getMeshCacheStats,
  SecurityError
} = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { generateAgentCard } = require('../src/bridges/a2a');
const { IntercomDaemon } = require('../src/core/daemon');
const { diagnoseMesh } = require('../src/controllers/autowake');
const { createMcpToolHandler } = require('../src/mcp/server');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function seedDiscreteEnvelopesDirect(meshDir, agentName, count, unreadEvery = 2) {
  const inboxDir = path.join(meshDir, 'inbox', agentName);
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  const baseEpoch = 1700000000000;
  let unread = 0;
  for (let i = 0; i < count; i++) {
    const isRead = (i % unreadEvery) !== 0;
    if (!isRead) unread++;
    const id = `env_${agentName}_${i}`;
    const epochMs = baseEpoch + i;
    const payload = {
      id,
      timestamp: new Date(epochMs).toISOString(),
      epochMs,
      sender: 'bench',
      recipient: agentName,
      type: 'task_dispatch',
      priority: 'NORMAL',
      payload: { message: `msg-${i}` },
      read: isRead
    };
    fs.writeFileSync(path.join(inboxDir, `${epochMs}_${id}.json`), JSON.stringify(payload), { mode: 0o600 });
  }
  return { total: count, unread };
}

test('listActiveMailboxes modes: names performs zero envelope reads and totals performs zero JSON parses', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-list-modes-');
  clearMeshCache();

  seedDiscreteEnvelopesDirect(meshDir, 'opencode', 15, 3);
  seedDiscreteEnvelopesDirect(meshDir, 'claude', 10, 2);
  fs.writeFileSync(
    getInboxFile('legacybox', meshDir),
    JSON.stringify([{ id: 'leg-names-1', from: 'sender', message: 'hello', read: false }])
  );

  // Spy on fs.promises.open and fs.promises.readFile to verify zero envelope reads in names/totals modes
  const origOpen = fs.promises.open;
  const origReadFile = fs.promises.readFile;
  let envelopeReads = 0;
  const isEnvelopePath = (p) => typeof p === 'string' && p.includes(`${path.sep}inbox${path.sep}`) && p.endsWith('.json');

  fs.promises.open = async function (p, ...args) {
    if (isEnvelopePath(p)) envelopeReads++;
    return origOpen.call(this, p, ...args);
  };
  fs.promises.readFile = async function (p, ...args) {
    if (isEnvelopePath(p)) envelopeReads++;
    return origReadFile.call(this, p, ...args);
  };
  t.after(() => {
    fs.promises.open = origOpen;
    fs.promises.readFile = origReadFile;
  });

  // 1. names mode: returns discrete + legacy mailbox names with zero envelope reads
  const names = await listActiveMailboxes({ meshDir, mode: 'names' });
  const nameSet = new Set(names.map((m) => m.name));
  assert.strictEqual(nameSet.has('opencode'), true);
  assert.strictEqual(nameSet.has('claude'), true);
  assert.strictEqual(nameSet.has('legacybox'), true);
  assert.strictEqual(envelopeReads, 0, 'names mode must perform zero envelope file reads');
  assert.strictEqual(fs.existsSync(getInboxFile('legacybox', meshDir)), true, 'names mode must not mutate legacy files');

  // broadcastToAgents(targets='all') and MCP intercom_list_peers should also perform zero envelope reads
  const dispatchedTargets = [];
  await broadcastToAgents('coordinator', 'all', 'ping', async (_from, target) => {
    dispatchedTargets.push(target);
    return { ok: true };
  });
  assert.ok(dispatchedTargets.includes('opencode'));
  assert.ok(dispatchedTargets.includes('claude'));
  assert.strictEqual(envelopeReads, 0, 'broadcastToAgents("all") must use names mode with zero envelope reads');

  const { handler } = createMcpToolHandler({ agentId: 'opencode', meshDir, auditLogger: () => {} });
  const peersRes = await handler({ params: { name: 'intercom_list_peers', arguments: {} } });
  const peersList = JSON.parse(peersRes.content[0].text);
  assert.ok(peersList.includes('opencode'));
  assert.ok(peersList.includes('claude'));
  assert.strictEqual(envelopeReads, 0, 'intercom_list_peers must use names mode with zero envelope reads');

  // 2. totals mode: counts discrete envelopes with zero envelope JSON parses/reads
  const totals = await listActiveMailboxes({ meshDir, mode: 'totals' });
  const byNameTotals = Object.fromEntries(totals.map((m) => [m.name, m]));
  assert.strictEqual(byNameTotals.opencode.total, 15);
  assert.strictEqual(byNameTotals.claude.total, 10);
  assert.strictEqual(byNameTotals.legacybox.total, 1);
  assert.strictEqual(envelopeReads, 0, 'totals mode must perform zero envelope file reads/JSON parses');
});

test('6000-envelope scale: mailboxSummaryCache avoids fileEnvelopeCache thrashing and keeps generateAgentCard & diagnoseMesh fast', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-6k-scale-');
  clearMeshCache();

  // Seed 6,000 envelopes (> MAX_FILE_CACHE_ENTRIES = 5000) across 3 non-ephemeral mailboxes
  const expectedA = seedDiscreteEnvelopesDirect(meshDir, 'opencode', 2000, 2);
  const expectedB = seedDiscreteEnvelopesDirect(meshDir, 'claude', 2000, 4);
  const expectedC = seedDiscreteEnvelopesDirect(meshDir, 'codex', 2000, 5);

  // Pre-populate hot entries in fileEnvelopeCache via readInboxAsync
  await readInboxAsync('opencode', { meshDir, limit: 50 });
  const fileStatsBefore = getMeshCacheStats().fileEnvelopeCache;
  assert.strictEqual(fileStatsBefore.size, 50);
  const evictionsBefore = fileStatsBefore.evictions;

  // 1. Cold full scan: accurate counts, populates mailboxSummaryCache, ZERO fileEnvelopeCache evictions
  const coldList = await listActiveMailboxes({ meshDir });
  const coldByName = Object.fromEntries(coldList.map((m) => [m.name, m]));
  assert.strictEqual(coldByName.opencode.total, expectedA.total);
  assert.strictEqual(coldByName.opencode.unread, expectedA.unread);
  assert.strictEqual(coldByName.claude.total, expectedB.total);
  assert.strictEqual(coldByName.claude.unread, expectedB.unread);
  assert.strictEqual(coldByName.codex.total, expectedC.total);
  assert.strictEqual(coldByName.codex.unread, expectedC.unread);

  const statsAfterCold = getMeshCacheStats();
  assert.ok(statsAfterCold.mailboxSummaryCache, 'getMeshCacheStats must expose mailboxSummaryCache');
  assert.strictEqual(statsAfterCold.mailboxSummaryCache.size, 3);
  assert.strictEqual(statsAfterCold.fileEnvelopeCache.evictions, evictionsBefore, 'Cold full scan must not evict hot fileEnvelopeCache entries');
  assert.strictEqual(statsAfterCold.fileEnvelopeCache.size, 50, 'Cold full scan must not pollute fileEnvelopeCache');

  // 2. Warm full scan: served from mailboxSummaryCache with hits + zero fileEnvelopeCache evictions
  const hitsBeforeWarm = statsAfterCold.mailboxSummaryCache.hits;
  const warmStart = performance.now();
  const warmList = await listActiveMailboxes({ meshDir });
  const warmMs = performance.now() - warmStart;

  const warmByName = Object.fromEntries(warmList.map((m) => [m.name, m]));
  assert.strictEqual(warmByName.opencode.total, expectedA.total);
  assert.strictEqual(warmByName.opencode.unread, expectedA.unread);
  assert.strictEqual(warmByName.claude.total, expectedB.total);
  assert.strictEqual(warmByName.claude.unread, expectedB.unread);
  assert.strictEqual(warmByName.codex.total, expectedC.total);
  assert.strictEqual(warmByName.codex.unread, expectedC.unread);

  const statsAfterWarm = getMeshCacheStats();
  assert.ok(
    statsAfterWarm.mailboxSummaryCache.hits >= hitsBeforeWarm + 3,
    `Expected >= 3 mailboxSummaryCache hits, got ${statsAfterWarm.mailboxSummaryCache.hits - hitsBeforeWarm}`
  );
  assert.strictEqual(statsAfterWarm.fileEnvelopeCache.evictions, evictionsBefore, 'Warm scan must have zero fileEnvelopeCache evictions');
  assert.ok(warmMs < 1500, `Warm listActiveMailboxes took too long: ${warmMs.toFixed(1)}ms`);

  // 3. Mutations invalidate mailboxSummaryCache immediately (write, mark-read, clear)
  await writeMessage('codex', MessageEnvelope.create({
    sender: 'tester',
    recipient: 'codex',
    payload: { message: 'new unread' }
  }), { meshDir });
  const afterWrite = Object.fromEntries((await listActiveMailboxes({ meshDir })).map((m) => [m.name, m]));
  assert.strictEqual(afterWrite.codex.total, expectedC.total + 1);
  assert.strictEqual(afterWrite.codex.unread, expectedC.unread + 1);

  await checkAndMarkReadAsync('codex', { meshDir });
  const afterMarkRead = Object.fromEntries((await listActiveMailboxes({ meshDir })).map((m) => [m.name, m]));
  assert.strictEqual(afterMarkRead.codex.total, expectedC.total + 1);
  assert.strictEqual(afterMarkRead.codex.unread, 0);

  await clearInbox('codex', { meshDir });
  const afterClear = Object.fromEntries((await listActiveMailboxes({ meshDir })).map((m) => [m.name, m]));
  assert.strictEqual(afterClear.codex.total, 0);
  assert.strictEqual(afterClear.codex.unread, 0);

  // 4. generateAgentCard on 6,000-envelope mesh completes well under 1,000 ms
  seedDiscreteEnvelopesDirect(meshDir, 'codex', 2000, 5);
  clearMeshCache();
  assert.strictEqual(getMeshCacheStats().mailboxSummaryCache.size, 0, 'clearMeshCache must clear mailboxSummaryCache');

  const cardStart = performance.now();
  const card = await generateAgentCard('http://127.0.0.1:4150');
  const cardMs = performance.now() - cardStart;
  assert.ok(cardMs < 1000, `generateAgentCard on 6,000 envelopes took ${cardMs.toFixed(1)}ms (must be under 1000ms)`);
  const opencodeSkill = card.skills.find((s) => s.id === 'agent-mailbox-opencode');
  assert.ok(opencodeSkill && opencodeSkill.description.includes('2000 total logged messages'));

  // 5. diagnoseMesh against live IntercomDaemon on 6,000-envelope mesh reports ONLINE
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(async () => {
    try { await daemon.stop(); } catch {}
  });
  const port = daemon.server.address().port;
  const prevPort = process.env.INTERCOM_PORT;
  process.env.INTERCOM_PORT = String(port);
  t.after(() => {
    if (prevPort === undefined) delete process.env.INTERCOM_PORT;
    else process.env.INTERCOM_PORT = prevPort;
  });
  const diag = await diagnoseMesh();
  assert.strictEqual(
    diag.services.intercomDaemon.status,
    'ONLINE',
    `diagnoseMesh must report ONLINE on 6,000-envelope mesh, got: ${JSON.stringify(diag.services.intercomDaemon)}`
  );
});

test('listActiveMailboxes rejects symlinked mailbox directories and symlinked envelope files with SecurityError', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-list-symlink-');
  clearMeshCache();

  // 1. Symlinked mailbox directory
  const outsideDir = path.join(root, 'outside-mailbox');
  fs.mkdirSync(outsideDir, { recursive: true });
  const inboxBase = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxBase, { recursive: true });
  const symlinkDir = path.join(inboxBase, 'evilbox');
  try {
    fs.symlinkSync(outsideDir, symlinkDir, 'dir');
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      t.skip('Symlink creation requires elevated privileges on Windows');
      return;
    }
    throw err;
  }

  for (const mode of ['names', 'totals', 'full']) {
    await assert.rejects(
      () => listActiveMailboxes({ meshDir, mode }),
      (err) => err instanceof SecurityError,
      `Expected SecurityError for symlinked mailbox dir in mode=${mode}`
    );
  }

  fs.unlinkSync(symlinkDir);

  // 2. Symlinked envelope file inside a real mailbox directory
  const realInbox = getInboxDir('goodbox', meshDir);
  const outsideFile = path.join(root, 'secret.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'secret', read: false }));
  const symlinkEnvelope = path.join(realInbox, '1700000000000_secret.json');
  fs.symlinkSync(outsideFile, symlinkEnvelope, 'file');

  for (const mode of ['totals', 'full']) {
    await assert.rejects(
      () => listActiveMailboxes({ meshDir, mode }),
      (err) => err instanceof SecurityError,
      `Expected SecurityError for symlinked envelope file in mode=${mode}`
    );
  }
});

test('legacy mailbox migration on waitForUnread, writeMessage*, writeMessagesBatch*, daemon.handleSend, and ackMessage', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-mig-');
  clearMeshCache();

  // 1. Seeding mesh/<agent>.json + calling waitForUnread leaves listActiveMailboxes reporting total: 1, unread: 1
  const waitAgent = 'waitpeer';
  const legacyWaitFile = getInboxFile(waitAgent, meshDir);
  fs.writeFileSync(legacyWaitFile, JSON.stringify([
    {
      id: 'legacy-1',
      from: 'coordinator',
      message: 'unread legacy before wait',
      timestamp: '2026-01-01T10:00:00.000Z',
      read: false
    }
  ]));
  const waited = await waitForUnread(waitAgent, 1000);
  assert.strictEqual(waited.length, 1);
  assert.strictEqual(waited[0].id, 'legacy-1');
  const listedWait = await listActiveMailboxes({ meshDir });
  const waitEntry = listedWait.find((m) => m.name === waitAgent);
  assert.deepStrictEqual(waitEntry, { name: waitAgent, total: 1, unread: 1 });
  assert.strictEqual(fs.existsSync(legacyWaitFile), false, 'Legacy file must be unlinked after migration');

  // Migrated legacy message with non-UUID id ('legacy-1') can be acknowledged via ackMessage
  const acked = await ackMessage(waitAgent, 'legacy-1', { meshDir });
  assert.strictEqual(acked, true, 'ackMessage must acknowledge migrated legacy-1 envelope');
  assert.strictEqual((await readInboxAsync(waitAgent, { meshDir })).length, 0);

  // 2. writeMessage migrates legacy mailbox automatically and preserves fields
  const asyncWriteAgent = 'asyncwrite';
  const readAtIso = '2026-01-01T09:30:00.000Z';
  fs.writeFileSync(getInboxFile(asyncWriteAgent, meshDir), JSON.stringify([
    {
      id: 'legacy-unread-1',
      from: 'planner',
      message: 'old unread',
      timestamp: '2026-01-01T09:00:00.000Z',
      read: false
    },
    {
      id: 'legacy-read-2',
      from: 'planner',
      message: 'old read',
      timestamp: '2026-01-01T09:15:00.000Z',
      read: true,
      readAt: readAtIso
    }
  ]));
  await writeMessage(asyncWriteAgent, {
    sender: 'worker',
    payload: { message: 'new discrete' }
  }, { meshDir });
  assert.strictEqual(fs.existsSync(getInboxFile(asyncWriteAgent, meshDir)), false);
  const asyncMsgs = await readInboxAsync(asyncWriteAgent, { meshDir });
  assert.strictEqual(asyncMsgs.length, 3);
  const legRead = asyncMsgs.find((m) => m.id === 'legacy-read-2');
  assert.strictEqual(legRead.read, true);
  assert.strictEqual(legRead.readAt, readAtIso);
  assert.strictEqual(legRead.sender, 'planner');

  // 3. writeMessageSync migrates legacy mailbox automatically
  const syncWriteAgent = 'syncwrite';
  fs.writeFileSync(getInboxFile(syncWriteAgent, meshDir), JSON.stringify([
    { id: 'sync-leg-1', from: 'planner', message: 'sync legacy', timestamp: '2026-01-01T08:00:00.000Z', read: false }
  ]));
  writeMessageSync(syncWriteAgent, { sender: 'worker', payload: { message: 'new sync discrete' } }, { meshDir });
  assert.strictEqual(fs.existsSync(getInboxFile(syncWriteAgent, meshDir)), false);
  const syncMsgs = readInboxSync(syncWriteAgent, { meshDir });
  assert.strictEqual(syncMsgs.length, 2);
  assert.ok(syncMsgs.some((m) => m.id === 'sync-leg-1'));

  // 4. writeMessagesBatch and writeMessagesBatchSync migrate legacy mailbox without deadlock or recursion
  const batchAsyncAgent = 'batchasync';
  fs.writeFileSync(getInboxFile(batchAsyncAgent, meshDir), JSON.stringify([
    { id: 'batch-leg-a', from: 'planner', message: 'batch legacy a', timestamp: '2026-01-01T07:00:00.000Z', read: false }
  ]));
  await writeMessagesBatch(batchAsyncAgent, [{ sender: 'w', payload: { message: 'b1' } }], { meshDir });
  assert.strictEqual(fs.existsSync(getInboxFile(batchAsyncAgent, meshDir)), false);
  assert.strictEqual((await readInboxAsync(batchAsyncAgent, { meshDir })).length, 2);

  const batchSyncAgent = 'batchsync';
  fs.writeFileSync(getInboxFile(batchSyncAgent, meshDir), JSON.stringify([
    { id: 'batch-leg-s', from: 'planner', message: 'batch legacy s', timestamp: '2026-01-01T07:00:00.000Z', read: false }
  ]));
  writeMessagesBatchSync(batchSyncAgent, [{ sender: 'w', payload: { message: 'bs1' } }], { meshDir });
  assert.strictEqual(fs.existsSync(getInboxFile(batchSyncAgent, meshDir)), false);
  assert.strictEqual(readInboxSync(batchSyncAgent, { meshDir }).length, 2);

  // 5. IntercomDaemon.handleSend migrates legacy mailbox so readers see both legacy & discrete messages
  const daemonAgent = 'daemonpeer';
  fs.writeFileSync(getInboxFile(daemonAgent, meshDir), JSON.stringify([
    { id: 'daemon-leg-1', from: 'planner', message: 'legacy before daemon send', timestamp: '2026-01-01T06:00:00.000Z', read: false }
  ]));
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.handleSend({ from: 'orchestrator', to: daemonAgent, message: 'daemon discrete' });
  assert.strictEqual(fs.existsSync(getInboxFile(daemonAgent, meshDir)), false);
  const daemonMsgs = await readInboxAsync(daemonAgent, { meshDir });
  assert.strictEqual(daemonMsgs.length, 2);
  assert.ok(daemonMsgs.some((m) => m.id === 'daemon-leg-1'));

  // 6. Corrupt legacy JSON is NEVER deleted during migration
  const corruptAgent = 'corruptpeer';
  const corruptFile = getInboxFile(corruptAgent, meshDir);
  fs.writeFileSync(corruptFile, '{not valid json');
  const migratedCorrupt = await migrateLegacyMailboxAsync(corruptAgent, { meshDir });
  assert.strictEqual(migratedCorrupt, 0);
  assert.strictEqual(fs.existsSync(corruptFile), true, 'Corrupt legacy JSON must not be deleted');
});

test('concurrent migration idempotency and interrupted-run deduplication produce zero duplicates', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-conc-');
  clearMeshCache();

  // 1. Interrupted run: discrete envelope for 'dup-1' already exists alongside mesh/<agent>.json
  const retryAgent = 'retrypeer';
  const ts = '2026-01-01T10:00:00.000Z';
  await writeMessage(retryAgent, new MessageEnvelope({
    id: 'dup-1',
    sender: 'planner',
    recipient: retryAgent,
    timestamp: ts,
    payload: { message: 'already written' },
    read: false
  }), { meshDir, _skipLegacyMigration: true });

  fs.writeFileSync(getInboxFile(retryAgent, meshDir), JSON.stringify([
    { id: 'dup-1', from: 'planner', message: 'already written', timestamp: ts, read: false },
    { id: 'dup-2', from: 'planner', message: 'not yet written', timestamp: '2026-01-01T10:01:00.000Z', read: false }
  ]));

  const count = migrateLegacyMailboxSync(retryAgent, { meshDir });
  assert.strictEqual(count, 1, 'Only non-duplicate message should be written');
  assert.strictEqual(fs.existsSync(getInboxFile(retryAgent, meshDir)), false);
  const afterRetry = readInboxSync(retryAgent, { meshDir });
  assert.strictEqual(afterRetry.length, 2);
  assert.strictEqual(afterRetry.filter((m) => m.id === 'dup-1').length, 1);

  // 2. Concurrent writeMessage + readInboxAsync + migrateLegacyMailboxAsync
  const concAgent = 'concpeer';
  fs.writeFileSync(getInboxFile(concAgent, meshDir), JSON.stringify([
    { id: 'conc-leg-1', from: 'planner', message: 'legacy 1', timestamp: '2026-01-01T11:00:00.000Z', read: false },
    { id: 'conc-leg-2', from: 'planner', message: 'legacy 2', timestamp: '2026-01-01T11:01:00.000Z', read: true }
  ]));

  await Promise.all([
    writeMessage(concAgent, { sender: 'senderA', payload: { message: 'new A' } }, { meshDir }),
    readInboxAsync(concAgent, { meshDir }),
    migrateLegacyMailboxAsync(concAgent, { meshDir }),
    readInboxAsync(concAgent, { meshDir })
  ]);

  assert.strictEqual(fs.existsSync(getInboxFile(concAgent, meshDir)), false);
  const finalMsgs = await readInboxAsync(concAgent, { meshDir });
  assert.strictEqual(finalMsgs.length, 3, 'Should have 2 migrated legacy + 1 new discrete with zero duplicates');
  assert.strictEqual(finalMsgs.filter((m) => m.id === 'conc-leg-1').length, 1);
  assert.strictEqual(finalMsgs.filter((m) => m.id === 'conc-leg-2').length, 1);
  assert.strictEqual(finalMsgs.find((m) => m.id === 'conc-leg-2').read, true);
});

test('fallback read-merge surfaces unread legacy messages when migration cannot acquire lock', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-fallback-');
  clearMeshCache();

  const agent = 'lockedpeer';
  // Seed one discrete envelope first
  await writeMessage(agent, {
    sender: 'discrete-sender',
    payload: { message: 'discrete msg' }
  }, { meshDir });

  // Seed legacy mailbox alongside discrete inbox
  const legacyFile = getInboxFile(agent, meshDir);
  fs.writeFileSync(legacyFile, JSON.stringify([
    {
      id: 'fallback-leg-1',
      from: 'legacy-sender',
      message: 'unread legacy under lock',
      timestamp: '2026-01-01T05:00:00.000Z',
      read: false
    }
  ]));

  // Hold the per-mailbox CAS lock so migration times out
  const lockHandle = await acquireLock(agent, { meshDir, ttlMs: 15000, timeoutMs: 5000 });
  t.after(async () => {
    try { await releaseLock(lockHandle); } catch {}
  });

  // readInboxSync falls back to non-destructive merged view
  const syncMerged = readInboxSync(agent, { meshDir, migrationLockTimeoutMs: 60 });
  assert.strictEqual(syncMerged.length, 2, 'readInboxSync fallback must return both legacy and discrete messages');
  assert.ok(syncMerged.some((m) => m.id === 'fallback-leg-1' && m.read === false));
  assert.strictEqual(fs.existsSync(legacyFile), true, 'Legacy file must NOT be deleted when lock is held');

  // readInboxAsync falls back to non-destructive merged view
  const asyncMerged = await readInboxAsync(agent, { meshDir, migrationLockTimeoutMs: 60 });
  assert.strictEqual(asyncMerged.length, 2, 'readInboxAsync fallback must return both legacy and discrete messages');
  assert.ok(asyncMerged.some((m) => m.id === 'fallback-leg-1' && m.read === false));
  assert.strictEqual(fs.existsSync(legacyFile), true);

  // listActiveMailboxes falls back to non-destructive merged counts in both full and totals modes
  const fullListed = await listActiveMailboxes({ meshDir, mode: 'full', migrationLockTimeoutMs: 60 });
  const fullEntry = fullListed.find((m) => m.name === agent);
  assert.deepStrictEqual(fullEntry, { name: agent, total: 2, unread: 2 });

  const totalsListed = await listActiveMailboxes({ meshDir, mode: 'totals', migrationLockTimeoutMs: 60 });
  const totalsEntry = totalsListed.find((m) => m.name === agent);
  assert.deepStrictEqual(totalsEntry, { name: agent, total: 2 });
  assert.strictEqual(fs.existsSync(legacyFile), true, 'Legacy file must remain intact on fallback');
});

test('migrating and fallback-merging timestampless legacy entries preserves original array order', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-order-');
  clearMeshCache();

  // Reverse-alphabetical IDs without timestamps would flip order if assigned identical epochMs
  const orderedItems = [
    { id: 'leg-z-first', from: 'master', message: 'first', read: false },
    { id: 'leg-m-second', from: 'master', message: 'second', read: false },
    { id: 'leg-a-third', from: 'master', message: 'third', read: false }
  ];
  const expectedIds = orderedItems.map((m) => m.id);

  // 1. Sync migration
  fs.writeFileSync(getInboxFile('ordersync', meshDir), JSON.stringify(orderedItems));
  const syncMigrated = readInboxSync('ordersync', { meshDir });
  assert.deepStrictEqual(syncMigrated.map((m) => m.id), expectedIds);

  // 2. Async migration
  fs.writeFileSync(getInboxFile('orderasync', meshDir), JSON.stringify(orderedItems));
  const asyncMigrated = await readInboxAsync('orderasync', { meshDir });
  assert.deepStrictEqual(asyncMigrated.map((m) => m.id), expectedIds);

  // 3. Fallback read-merge under held lock
  fs.writeFileSync(getInboxFile('orderfallback', meshDir), JSON.stringify(orderedItems));
  const lockHandle = await acquireLock('orderfallback', { meshDir, ttlMs: 15000, timeoutMs: 5000 });
  t.after(async () => {
    try { await releaseLock(lockHandle); } catch {}
  });
  const fallbackMerged = await readInboxAsync('orderfallback', { meshDir, migrationLockTimeoutMs: 60 });
  assert.deepStrictEqual(fallbackMerged.map((m) => m.id), expectedIds);
});

test('case-insensitive legacy mailbox deduplication preserves existing COMPLETED discrete envelopes and deduplicates mixed-case batches', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-case-dedup-');
  clearMeshCache();

  const lowerUuid = 'abcdef12-3456-4789-abcd-ef1234567890';
  const upperUuid = lowerUuid.toUpperCase();
  const mixedUuid = 'AbCdEf12-3456-4789-AbCd-Ef1234567890';
  const ts = '2026-01-01T12:00:00.000Z';

  // 1. Async migration must not overwrite an existing COMPLETED discrete envelope when legacy has uppercase UUID
  const asyncAgent = 'caseasyncpeer';
  await writeMessage(asyncAgent, new MessageEnvelope({
    id: lowerUuid,
    sender: 'planner',
    recipient: asyncAgent,
    timestamp: ts,
    payload: { message: 'completed_discrete_copy' },
    read: true,
    status: 'COMPLETED'
  }), { meshDir, _skipLegacyMigration: true });

  fs.writeFileSync(getInboxFile(asyncAgent, meshDir), JSON.stringify([
    {
      id: upperUuid,
      from: 'planner',
      message: 'stale_legacy_copy',
      timestamp: ts,
      read: false,
      status: 'PENDING'
    }
  ]));

  const asyncMigrated = await migrateLegacyMailboxAsync(asyncAgent, { meshDir });
  assert.strictEqual(asyncMigrated, 0, 'Uppercase legacy duplicate should not be re-written in async migration');
  assert.strictEqual(fs.existsSync(getInboxFile(asyncAgent, meshDir)), false, 'Legacy file should be unlinked after async deduplication');
  const asyncMsgs = await readInboxAsync(asyncAgent, { meshDir });
  assert.strictEqual(asyncMsgs.length, 1);
  assert.strictEqual(asyncMsgs[0].id, lowerUuid);
  assert.strictEqual(asyncMsgs[0].read, true);
  assert.strictEqual(asyncMsgs[0].status, 'COMPLETED');
  assert.strictEqual(asyncMsgs[0].payload.message, 'completed_discrete_copy');

  // 2. Sync migration must not overwrite an existing COMPLETED discrete envelope when legacy has uppercase UUID
  const syncAgent = 'casesyncpeer';
  await writeMessage(syncAgent, new MessageEnvelope({
    id: lowerUuid,
    sender: 'planner',
    recipient: syncAgent,
    timestamp: ts,
    payload: { message: 'completed_discrete_copy' },
    read: true,
    status: 'COMPLETED'
  }), { meshDir, _skipLegacyMigration: true });

  fs.writeFileSync(getInboxFile(syncAgent, meshDir), JSON.stringify([
    {
      id: upperUuid,
      from: 'planner',
      message: 'stale_legacy_copy',
      timestamp: ts,
      read: false,
      status: 'PENDING'
    }
  ]));

  const syncMigrated = migrateLegacyMailboxSync(syncAgent, { meshDir });
  assert.strictEqual(syncMigrated, 0, 'Uppercase legacy duplicate should not be re-written in sync migration');
  assert.strictEqual(fs.existsSync(getInboxFile(syncAgent, meshDir)), false, 'Legacy file should be unlinked after sync deduplication');
  const syncMsgs = readInboxSync(syncAgent, { meshDir });
  assert.strictEqual(syncMsgs.length, 1);
  assert.strictEqual(syncMsgs[0].id, lowerUuid);
  assert.strictEqual(syncMsgs[0].read, true);
  assert.strictEqual(syncMsgs[0].status, 'COMPLETED');
  assert.strictEqual(syncMsgs[0].payload.message, 'completed_discrete_copy');

  // 3. Mixed-case duplicate entries within the same legacy mailbox batch (async and sync)
  const batchAsyncAgent = 'casemixedasync';
  fs.writeFileSync(getInboxFile(batchAsyncAgent, meshDir), JSON.stringify([
    { id: upperUuid, from: 'planner', message: 'first_entry', timestamp: ts, read: true, status: 'COMPLETED' },
    { id: mixedUuid, from: 'planner', message: 'duplicate_mixed_case', timestamp: ts, read: false, status: 'PENDING' },
    { id: lowerUuid, from: 'planner', message: 'duplicate_lower_case', timestamp: ts, read: false, status: 'PENDING' }
  ]));
  const batchAsyncCount = await migrateLegacyMailboxAsync(batchAsyncAgent, { meshDir });
  assert.strictEqual(batchAsyncCount, 1, 'Async migration should write only the first of case-only duplicate legacy entries');
  const batchAsyncMsgs = await readInboxAsync(batchAsyncAgent, { meshDir });
  assert.strictEqual(batchAsyncMsgs.length, 1);
  assert.strictEqual(batchAsyncMsgs[0].payload.message, 'first_entry');
  assert.strictEqual(batchAsyncMsgs[0].status, 'COMPLETED');

  const batchSyncAgent = 'casemixedsync';
  fs.writeFileSync(getInboxFile(batchSyncAgent, meshDir), JSON.stringify([
    { id: upperUuid, from: 'planner', message: 'first_sync_entry', timestamp: ts, read: true, status: 'COMPLETED' },
    { id: mixedUuid, from: 'planner', message: 'duplicate_mixed_case', timestamp: ts, read: false, status: 'PENDING' },
    { id: lowerUuid, from: 'planner', message: 'duplicate_lower_case', timestamp: ts, read: false, status: 'PENDING' }
  ]));
  const batchSyncCount = migrateLegacyMailboxSync(batchSyncAgent, { meshDir });
  assert.strictEqual(batchSyncCount, 1, 'Sync migration should write only the first of case-only duplicate legacy entries');
  const batchSyncMsgs = readInboxSync(batchSyncAgent, { meshDir });
  assert.strictEqual(batchSyncMsgs.length, 1);
  assert.strictEqual(batchSyncMsgs[0].payload.message, 'first_sync_entry');
  assert.strictEqual(batchSyncMsgs[0].status, 'COMPLETED');

  // 4. Locked fallback read-merge skips case-only duplicates
  const fallbackAgent = 'casefallbackpeer';
  await writeMessage(fallbackAgent, new MessageEnvelope({
    id: lowerUuid,
    sender: 'planner',
    recipient: fallbackAgent,
    timestamp: ts,
    payload: { message: 'discrete_authoritative' },
    read: true,
    status: 'COMPLETED'
  }), { meshDir, _skipLegacyMigration: true });

  fs.writeFileSync(getInboxFile(fallbackAgent, meshDir), JSON.stringify([
    { id: upperUuid, from: 'planner', message: 'stale_legacy_copy', timestamp: ts, read: false, status: 'PENDING' },
    { id: 'NEW-LEGACY-ID', from: 'planner', message: 'fresh_legacy_1', timestamp: '2026-01-01T12:01:00.000Z', read: false },
    { id: 'new-legacy-id', from: 'planner', message: 'fresh_legacy_dup', timestamp: '2026-01-01T12:01:00.000Z', read: false }
  ]));

  const lockHandle = await acquireLock(fallbackAgent, { meshDir, ttlMs: 15000, timeoutMs: 5000 });
  t.after(async () => {
    try { await releaseLock(lockHandle); } catch {}
  });

  const fallbackAsyncMsgs = await readInboxAsync(fallbackAgent, { meshDir, migrationLockTimeoutMs: 60 });
  assert.strictEqual(fallbackAsyncMsgs.length, 2, 'Async fallback read-merge should skip case-only duplicates');
  assert.strictEqual(fallbackAsyncMsgs[0].id, lowerUuid);
  assert.strictEqual(fallbackAsyncMsgs[0].status, 'COMPLETED');
  assert.strictEqual(fallbackAsyncMsgs[1].payload.message, 'fresh_legacy_1');

  const fallbackSyncMsgs = readInboxSync(fallbackAgent, { meshDir, migrationLockTimeoutMs: 60 });
  assert.strictEqual(fallbackSyncMsgs.length, 2, 'Sync fallback read-merge should skip case-only duplicates');
  assert.strictEqual(fallbackSyncMsgs[0].id, lowerUuid);
  assert.strictEqual(fallbackSyncMsgs[0].status, 'COMPLETED');
  assert.strictEqual(fallbackSyncMsgs[1].payload.message, 'fresh_legacy_1');
});
