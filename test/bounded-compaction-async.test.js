// test/bounded-compaction-async.test.js
// Tests for append-only JSONL channel logs, bounded retention, pagination,
// unified 5-store compaction, periodic daemon compaction, safe-fs channels dir, and async inbox HTTP reads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  sendChannelMessage,
  sendChannelMessageAsync,
  readChannel,
  readChannelAsync,
  listChannels,
  listChannelsAsync,
  clearChannel,
  getChannelFile,
  getLegacyChannelFile,
  compactMailboxes,
  writeMessage,
  HandoffCoordinator,
  acquireLock,
  releaseLock
} = require('../src/core/mesh');
const { IntercomDaemon } = require('../src/core/daemon');
const { withIsolatedMeshEnv, waitForCondition } = require('./helpers/isolated-env');

test('Append-only JSONL channel logs achieve O(1) write amplification and support pagination', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-jsonl-chan-');
  const chan = 'perf-chan';
  const payload = 'x'.repeat(512);

  for (let i = 0; i < 60; i++) {
    await sendChannelMessageAsync(chan, `agent-${i % 3}`, `${i}:${payload}`);
  }

  const file = getChannelFile(chan, meshDir);
  assert.ok(file.endsWith('.jsonl'), 'Channel file must use .jsonl extension');
  assert.ok(fs.existsSync(file), 'JSONL channel file must exist');

  if (process.platform !== 'win32') {
    const dirMode = fs.statSync(path.dirname(file)).mode & 0o777;
    assert.equal(dirMode, 0o700, 'channels directory must be created with 0o700 mode via safeMkdir');
  }

  const all = await readChannelAsync(chan);
  assert.equal(all.length, 60);

  // Pagination: limit
  const lastTen = await readChannelAsync(chan, { limit: 10 });
  assert.equal(lastTen.length, 10);
  assert.ok(lastTen[0].message.startsWith('50:'));
  assert.ok(lastTen[9].message.startsWith('59:'));

  // Metadata-only listChannels by default; opt-in includeMessages
  const metaList = await listChannelsAsync();
  const entry = metaList.find(c => c.name === `#${chan}`);
  assert.ok(entry);
  assert.equal(entry.total, 60);
  assert.ok(entry.bytes > 0);
  assert.ok(entry.lastTimestamp);
  assert.equal(entry.messages, undefined, 'listChannels must omit messages array by default');

  const fullList = await listChannelsAsync({ includeMessages: true });
  const fullEntry = fullList.find(c => c.name === `#${chan}`);
  assert.ok(Array.isArray(fullEntry.messages));
  assert.equal(fullEntry.messages.length, 60);
});

test('Legacy .json channel files are transparently read and migrated to .jsonl on write', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-chan-');
  const chan = 'legacy-room';
  const channelsDir = path.join(meshDir, 'channels');
  fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });

  const legacyFile = getLegacyChannelFile(chan, meshDir);
  const legacyData = [
    { id: 'old-1', from: 'alice', channel: `#${chan}`, message: 'legacy msg 1', timestamp: '2026-01-01T00:00:00.000Z' },
    { id: 'old-2', from: 'bob', channel: `#${chan}`, message: 'legacy msg 2', timestamp: '2026-01-01T00:01:00.000Z' }
  ];
  fs.writeFileSync(legacyFile, JSON.stringify(legacyData, null, 2), 'utf8');

  // Transparent read before migration
  const before = readChannel(chan);
  assert.equal(before.length, 2);
  assert.equal(before[0].message, 'legacy msg 1');

  // On-write migration to .jsonl
  await sendChannelMessageAsync(chan, 'carol', 'new jsonl msg 3');
  const jsonlFile = getChannelFile(chan, meshDir);
  assert.ok(fs.existsSync(jsonlFile), 'Migrated .jsonl file must exist');
  assert.equal(fs.existsSync(legacyFile), false, 'Legacy .json file must be removed after migration');

  const after = await readChannelAsync(chan);
  assert.equal(after.length, 3);
  assert.equal(after[0].message, 'legacy msg 1');
  assert.equal(after[2].message, 'new jsonl msg 3');
});

test('Channel retention caps enforce maxMessages and maxBytes bounds', (t) => {
  withIsolatedMeshEnv(t, 'intercom-chan-caps-');
  const chan = 'capped-room';

  for (let i = 0; i < 25; i++) {
    sendChannelMessage(chan, 'bot', `entry-${i}`, { maxMessages: 10 });
  }

  const msgs = readChannel(chan);
  assert.ok(msgs.length <= 10, `Expected <= 10 messages after cap, got ${msgs.length}`);
  assert.equal(msgs[msgs.length - 1].message, 'entry-24');

  clearChannel(chan);
  assert.equal(readChannel(chan).length, 0);
});

test('Unified compactMailboxes cleans all 5 stores and respects dryRun', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-unified-compact-');

  // 1. Empty inbox dir
  const emptyInboxDir = path.join(meshDir, 'inbox', 'empty-agent');
  fs.mkdirSync(emptyInboxDir, { recursive: true });

  // 2. Oversized channel
  for (let i = 0; i < 12; i++) {
    sendChannelMessage('noisy', 'bot', `msg-${i}`);
  }

  // 3. Expired archive date folder (2020-01-01) and fresh archive folder (today)
  const oldArchiveDir = path.join(meshDir, 'archive', '2020-01-01', 'worker');
  fs.mkdirSync(oldArchiveDir, { recursive: true });
  fs.writeFileSync(path.join(oldArchiveDir, '100_old.json'), '{"id":"old"}', 'utf8');

  const todayStr = new Date().toISOString().slice(0, 10);
  const freshArchiveDir = path.join(meshDir, 'archive', todayStr, 'worker');
  fs.mkdirSync(freshArchiveDir, { recursive: true });
  fs.writeFileSync(path.join(freshArchiveDir, '200_fresh.json'), '{"id":"fresh"}', 'utf8');

  // 4. Expired terminal handoff vs active handoff
  const handoffsDir = path.join(meshDir, 'handoffs');
  fs.mkdirSync(handoffsDir, { recursive: true });
  const oldCompletedHandoff = path.join(handoffsDir, 'hnd_old_done.json');
  fs.writeFileSync(oldCompletedHandoff, JSON.stringify({
    handoffId: 'hnd_old_done',
    status: 'COMPLETED',
    completedAt: '2020-01-01T00:00:00.000Z'
  }), 'utf8');
  const activeHandoff = path.join(handoffsDir, 'hnd_active.json');
  fs.writeFileSync(activeHandoff, JSON.stringify({
    handoffId: 'hnd_active',
    status: 'INITIATED',
    createdAt: '2020-01-01T00:00:00.000Z'
  }), 'utf8');

  // 5. Expired DLQ files
  const dlqDir = path.join(meshDir, 'dlq');
  fs.mkdirSync(dlqDir, { recursive: true });
  const oldDlqFile = path.join(dlqDir, 'old_dlq.json');
  fs.writeFileSync(oldDlqFile, JSON.stringify({
    id: 'old_dlq',
    enqueuedAt: '2020-01-01T00:00:00.000Z'
  }), 'utf8');
  const freshDlqFile = path.join(dlqDir, 'fresh_dlq.json');
  fs.writeFileSync(freshDlqFile, JSON.stringify({
    id: 'fresh_dlq',
    enqueuedAt: new Date().toISOString()
  }), 'utf8');

  // Dry run first: must report all candidates without deleting anything
  const dryReport = await compactMailboxes({
    dryRun: true,
    meshDir,
    channelMaxMessages: 5,
    archiveRetentionMs: 24 * 60 * 60 * 1000,
    handoffTtlMs: 24 * 60 * 60 * 1000,
    dlqTtlMs: 24 * 60 * 60 * 1000
  });

  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.prunedDirs, 1);
  assert.equal(dryReport.compactedChannels, 1);
  assert.equal(dryReport.trimmedChannelMessages, 7);
  assert.equal(dryReport.prunedArchiveDirs, 1);
  assert.equal(dryReport.prunedArchiveFiles, 1);
  assert.equal(dryReport.prunedHandoffs, 1);
  assert.equal(dryReport.prunedDlqFiles, 1);
  assert.ok(fs.existsSync(oldArchiveDir), 'dryRun must not delete archive');
  assert.ok(fs.existsSync(oldCompletedHandoff), 'dryRun must not delete handoff');
  assert.ok(fs.existsSync(oldDlqFile), 'dryRun must not delete dlq');

  // Live compaction
  const liveReport = await compactMailboxes({
    dryRun: false,
    meshDir,
    channelMaxMessages: 5,
    archiveRetentionMs: 24 * 60 * 60 * 1000,
    handoffTtlMs: 24 * 60 * 60 * 1000,
    dlqTtlMs: 24 * 60 * 60 * 1000
  });

  assert.equal(liveReport.prunedDirs, 1);
  assert.equal(liveReport.compactedChannels, 1);
  assert.equal(liveReport.trimmedChannelMessages, 7);
  assert.equal(liveReport.prunedArchiveDirs, 1);
  assert.equal(liveReport.prunedHandoffs, 1);
  assert.equal(liveReport.prunedDlqFiles, 1);

  assert.equal(fs.existsSync(emptyInboxDir), false);
  assert.equal(readChannel('noisy', { meshDir }).length, 5);
  assert.equal(fs.existsSync(oldArchiveDir), false);
  assert.equal(fs.existsSync(freshArchiveDir), true);
  assert.equal(fs.existsSync(oldCompletedHandoff), false);
  assert.equal(fs.existsSync(activeHandoff), true, 'Non-terminal handoff must be preserved');
  assert.equal(fs.existsSync(oldDlqFile), false);
  assert.equal(fs.existsSync(freshDlqFile), true);
});

test('IntercomDaemon schedules periodic compaction, guards overlapping ticks, and cleans up timer on stop', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-daemon-compact-');
  let runs = 0;
  let concurrent = 0;
  let maxConcurrent = 0;

  const daemon = new IntercomDaemon({
    port: 0,
    compactIntervalMs: 30,
    compactMailboxes: async () => {
      runs++;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise(r => setTimeout(r, 70));
      concurrent--;
      return { examined: 0 };
    }
  });

  t.after(async () => {
    await daemon.stop();
  });

  await daemon.start();
  assert.ok(daemon.compactionTimer, 'compactionTimer must be active after start()');

  await waitForCondition(() => runs >= 2, { timeoutMs: 2000, intervalMs: 20, label: 'periodic compaction ran >= 2 times' });
  assert.equal(maxConcurrent, 1, 'Overlap guard must prevent concurrent compaction runs');

  await daemon.stop();
  assert.equal(daemon.compactionTimer, null, 'compactionTimer must be cleared on stop()');
});

test('HTTP GET /api/intercom/inbox, /api/intercom/channels, and /api/intercom/channels/:name work asynchronously with pagination', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-http-async-routes-');
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  t.after(async () => {
    await daemon.stop();
  });

  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const headers = {
    Authorization: `Bearer ${daemon.authToken}`,
    'Content-Type': 'application/json'
  };

  // Write inbox messages and read via GET /api/intercom/inbox (uses readInboxAsync)
  await writeMessage('async-worker', { sender: 'boss', recipient: 'async-worker', payload: { message: 'task-1' } });
  await writeMessage('async-worker', { sender: 'boss', recipient: 'async-worker', payload: { message: 'task-2' } });

  const inboxRes = await fetch(`${baseUrl}/api/intercom/inbox?agent=async-worker`, { headers });
  assert.equal(inboxRes.status, 200);
  const inboxData = await inboxRes.json();
  assert.equal(inboxData.length, 2);

  // Send 5 channel messages and test metadata listing + paginated read
  for (let i = 0; i < 5; i++) {
    const postRes = await fetch(`${baseUrl}/api/intercom/channels/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'updates', from: 'ci', message: `build-${i}` })
    });
    assert.equal(postRes.status, 200);
  }

  const listRes = await fetch(`${baseUrl}/api/intercom/channels`, { headers });
  assert.equal(listRes.status, 200);
  const channels = await listRes.json();
  const updates = channels.find(c => c.name === '#updates');
  assert.ok(updates);
  assert.equal(updates.total, 5);
  assert.equal(updates.messages, undefined);

  const listFullRes = await fetch(`${baseUrl}/api/intercom/channels?includeMessages=true`, { headers });
  const channelsFull = await listFullRes.json();
  assert.equal(channelsFull.find(c => c.name === '#updates').messages.length, 5);

  const pageRes = await fetch(`${baseUrl}/api/intercom/channels/updates?limit=2`, { headers });
  assert.equal(pageRes.status, 200);
  const page = await pageRes.json();
  assert.equal(page.length, 2);
  assert.equal(page[0].message, 'build-3');
  assert.equal(page[1].message, 'build-4');
});

test('compactMailboxes locks channel reads/writes so concurrent sendChannelMessageAsync writes are never lost', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-compact-chan-lock-');
  const chan = 'concurrent-room';

  for (let i = 0; i < 8; i++) {
    await sendChannelMessageAsync(chan, 'bot', `seed-${i}`, { meshDir });
  }

  // Hold the channel lock to simulate an in-flight writer before compaction starts
  const lockKey = `channel_${chan}`;
  const lockHandle = await acquireLock(lockKey, { ttlMs: 3000, timeoutMs: 2000, meshDir });

  // Start compaction while lock is held; it must block on withLock instead of reading a stale snapshot
  const compactPromise = compactMailboxes({
    dryRun: false,
    meshDir,
    channelMaxMessages: 5
  });

  // Append a new message while still holding the lock, then release
  await new Promise(r => setTimeout(r, 80));
  const jsonlFile = getChannelFile(chan, meshDir);
  const concurrentMsg = {
    id: `${Date.now()}_concurrent`,
    from: 'writer',
    channel: `#${chan}`,
    message: 'concurrent-must-survive',
    timestamp: new Date().toISOString()
  };
  fs.appendFileSync(jsonlFile, JSON.stringify(concurrentMsg) + '\n', 'utf8');
  await releaseLock(lockHandle);

  // Also fire a concurrent sendChannelMessageAsync right alongside compaction completion
  const [report, liveMsg] = await Promise.all([
    compactPromise,
    sendChannelMessageAsync(chan, 'writer2', 'parallel-must-survive', { meshDir })
  ]);

  assert.equal(report.compactedChannels, 1);
  const remaining = await readChannelAsync(chan, { meshDir });
  const texts = remaining.map(m => m.message);
  assert.ok(texts.includes('concurrent-must-survive'), `Expected concurrent write to survive compaction, got: ${JSON.stringify(texts)}`);
  assert.ok(texts.includes(liveMsg.message), `Expected parallel sendChannelMessageAsync write to survive compaction, got: ${JSON.stringify(texts)}`);

  // When a channel lock is held past timeoutMs, compaction records #channel in skippedLocked
  const heldHandle = await acquireLock(lockKey, { ttlMs: 5000, timeoutMs: 2000, meshDir });
  try {
    const skippedReport = await compactMailboxes({
      dryRun: false,
      meshDir,
      channelMaxMessages: 1
    });
    assert.ok(skippedReport.skippedLocked.includes(`#${chan}`), 'Locked channel must be reported in skippedLocked');
    assert.equal(skippedReport.compactedChannels, 0, 'Locked channel must not increment compactedChannels');
  } finally {
    await releaseLock(heldHandle);
  }
});

test('compactMailboxes acquires dlq_storage lock and protects active claimedUntil DLQ leases from TTL and maxCount pruning', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-compact-dlq-lease-');
  const dlqDir = path.join(meshDir, 'dlq');
  fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });

  const futureLease = Date.now() + 60_000;
  const expiredLease = Date.now() - 60_000;

  // 1. Old entry with ACTIVE claimedUntil lease -> must survive both TTL and dlqMaxCount
  const claimedOldFile = path.join(dlqDir, 'claimed_old.json');
  fs.writeFileSync(claimedOldFile, JSON.stringify({
    id: 'claimed_old',
    enqueuedAt: '2020-01-01T00:00:00.000Z',
    claimedUntil: futureLease
  }), 'utf8');

  // 2. Old entry with EXPIRED claimedUntil lease -> must be pruned by TTL
  const expiredLeaseOldFile = path.join(dlqDir, 'expired_lease_old.json');
  fs.writeFileSync(expiredLeaseOldFile, JSON.stringify({
    id: 'expired_lease_old',
    enqueuedAt: '2020-01-01T00:00:01.000Z',
    claimedUntil: expiredLease
  }), 'utf8');

  // 3. Fresh entry with ACTIVE claimedUntil lease -> must survive dlqMaxCount=1
  const claimedFreshFile = path.join(dlqDir, 'claimed_fresh.json');
  fs.writeFileSync(claimedFreshFile, JSON.stringify({
    id: 'claimed_fresh',
    enqueuedAt: new Date(Date.now() - 5000).toISOString(),
    claimedUntil: futureLease
  }), 'utf8');

  // 4. Fresh unclaimed entry -> pruned by dlqMaxCount=1 overflow (since claimed entries are protected)
  const unclaimedFreshFile = path.join(dlqDir, 'unclaimed_fresh.json');
  fs.writeFileSync(unclaimedFreshFile, JSON.stringify({
    id: 'unclaimed_fresh',
    enqueuedAt: new Date(Date.now() - 3000).toISOString()
  }), 'utf8');

  // 5. Malformed JSON file -> handled gracefully without throwing
  const malformedFile = path.join(dlqDir, 'malformed.json');
  fs.writeFileSync(malformedFile, '{not valid json', 'utf8');

  // Dry-run must also protect claimed entries
  const dryReport = await compactMailboxes({
    dryRun: true,
    meshDir,
    dlqTtlMs: 24 * 60 * 60 * 1000,
    dlqMaxCount: 1
  });
  // expired_lease_old (TTL) + unclaimed_fresh + malformed (overflow past dlqMaxCount=1, leaving the 2 claimed entries untouched)
  assert.equal(dryReport.prunedDlqFiles, 3);
  assert.equal(fs.existsSync(claimedOldFile), true);
  assert.equal(fs.existsSync(claimedFreshFile), true);

  // Live compaction protects claimed entries while pruning expired/unclaimed ones
  const liveReport = await compactMailboxes({
    dryRun: false,
    meshDir,
    dlqTtlMs: 24 * 60 * 60 * 1000,
    dlqMaxCount: 1
  });
  assert.equal(liveReport.prunedDlqFiles, 3);
  assert.equal(fs.existsSync(claimedOldFile), true, 'Old DLQ entry with active claimedUntil lease must not be TTL-pruned');
  assert.equal(fs.existsSync(claimedFreshFile), true, 'Fresh DLQ entry with active claimedUntil lease must not be maxCount-evicted');
  assert.equal(fs.existsSync(expiredLeaseOldFile), false, 'Old DLQ entry with expired lease must be pruned');
  assert.equal(fs.existsSync(unclaimedFreshFile), false, 'Unclaimed overflow DLQ entry must be evicted');

  // Holding dlq_storage lock past timeoutMs skips DLQ pruning and records 'dlq' in skippedLocked
  const dlqLockHandle = await acquireLock('dlq_storage', { ttlMs: 5000, timeoutMs: 2000, meshDir });
  try {
    const lockedReport = await compactMailboxes({
      dryRun: false,
      meshDir,
      dlqTtlMs: 0,
      dlqMaxCount: 1
    });
    assert.ok(lockedReport.skippedLocked.includes('dlq'), 'Locked DLQ storage must be reported in skippedLocked');
    assert.equal(lockedReport.prunedDlqFiles, 0);
  } finally {
    await releaseLock(dlqLockHandle);
  }
});

test('compactMailboxes prunes expired INITIATED handoffs past handoffTtlMs while preserving active and no-expiresAt handoffs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-handoff-exp-compact-');
  const handoffsDir = path.join(meshDir, 'handoffs');
  fs.mkdirSync(handoffsDir, { recursive: true, mode: 0o700 });

  const now = Date.now();
  const ttlMs = 60_000;

  // 1. Expired INITIATED handoff well past handoffTtlMs -> eligible for pruning
  const expiredPastTtl = path.join(handoffsDir, 'hnd_exp_past_ttl.json');
  fs.writeFileSync(expiredPastTtl, JSON.stringify({
    handoffId: 'hnd_exp_past_ttl',
    status: 'INITIATED',
    createdAt: new Date(now - 300_000).toISOString(),
    expiresAt: new Date(now - 120_000).toISOString()
  }), 'utf8');

  // 2. Expired INITIATED handoff within handoffTtlMs -> preserved
  const expiredWithinTtl = path.join(handoffsDir, 'hnd_exp_within_ttl.json');
  fs.writeFileSync(expiredWithinTtl, JSON.stringify({
    handoffId: 'hnd_exp_within_ttl',
    status: 'INITIATED',
    createdAt: new Date(now - 30_000).toISOString(),
    expiresAt: new Date(now - 10_000).toISOString()
  }), 'utf8');

  // 3. Unexpired INITIATED handoff (future expiresAt) -> preserved
  const futureInitiated = path.join(handoffsDir, 'hnd_future.json');
  fs.writeFileSync(futureInitiated, JSON.stringify({
    handoffId: 'hnd_future',
    status: 'INITIATED',
    createdAt: new Date(now - 10_000).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString()
  }), 'utf8');

  // 4. Legacy INITIATED handoff without expiresAt -> preserved
  const noExpiryInitiated = path.join(handoffsDir, 'hnd_no_expiry.json');
  fs.writeFileSync(noExpiryInitiated, JSON.stringify({
    handoffId: 'hnd_no_expiry',
    status: 'INITIATED',
    createdAt: '2020-01-01T00:00:00.000Z'
  }), 'utf8');

  const dryReport = await compactMailboxes({
    dryRun: true,
    meshDir,
    handoffTtlMs: ttlMs,
    compactChannels: false,
    pruneArchive: false,
    pruneDlq: false
  });
  assert.equal(dryReport.prunedHandoffs, 1);
  assert.ok(dryReport.reclaimedBytes > 0);
  assert.equal(fs.existsSync(expiredPastTtl), true, 'dryRun must not delete expired INITIATED handoff');

  const liveReport = await compactMailboxes({
    dryRun: false,
    meshDir,
    handoffTtlMs: ttlMs,
    compactChannels: false,
    pruneArchive: false,
    pruneDlq: false
  });
  assert.equal(liveReport.prunedHandoffs, 1);
  assert.equal(fs.existsSync(expiredPastTtl), false, 'Expired INITIATED handoff past handoffTtlMs must be deleted');
  assert.equal(fs.existsSync(expiredWithinTtl), true, 'Recently expired INITIATED handoff within handoffTtlMs must be preserved');
  assert.equal(fs.existsSync(futureInitiated), true, 'Unexpired INITIATED handoff must be preserved');
  assert.equal(fs.existsSync(noExpiryInitiated), true, 'Legacy INITIATED handoff without expiresAt must be preserved');
});

