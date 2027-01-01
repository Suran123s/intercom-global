// test/mesh.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  safeWriteJson,
  getInboxFile,
  getInboxDir,
  readInbox,
  readInboxSync,
  readInboxAsync,
  writeInbox,
  writeMessage,
  checkAndMarkRead,
  checkAndMarkReadAsync,
  clearInbox,
  waitForUnread,
  isEnvelopeRead,
  getChannelFile,
  listActiveMailboxes,
  compactMailboxes,
  ackMessage,
  isMessageTombstoned,
  ENVELOPE_FILENAME_REGEX
} = require('../src/core/mesh');
const { updateMessageStatusAsync } = require('../src/core/dlq');
const { MessageEnvelope } = require('../src/core/message');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('mesh mailbox read, write, and checkAndMarkRead', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-mesh-rw-');
  const testAgent = 'test-agent-mesh-' + Date.now();

  // Initially empty
  assert.deepStrictEqual(readInbox(testAgent), []);

  // Write messages
  const msg1 = { id: 1, from: 'alice', to: testAgent, message: 'hello', read: false };
  writeInbox(testAgent, [msg1]);

  // Read back
  const readBack = readInbox(testAgent);
  assert.strictEqual(readBack.length, 1);
  assert.strictEqual(readBack[0].message, 'hello');
  assert.strictEqual(readBack[0].read, false);

  // Check and mark read
  const unread = checkAndMarkRead(testAgent);
  assert.strictEqual(unread.length, 1);
  assert.strictEqual(unread[0].message, 'hello');

  // Second check should be empty
  const secondCheck = checkAndMarkRead(testAgent);
  assert.strictEqual(secondCheck.length, 0);

  // Clear inbox
  await clearInbox(testAgent);
  assert.deepStrictEqual(readInbox(testAgent), []);
});

test('getInboxFile and getChannelFile prevent path traversal', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-trav-');
  const inboxFile = getInboxFile('../../../etc/passwd');
  const resolvedMeshDir = path.resolve(meshDir);
  assert.ok(path.resolve(inboxFile).startsWith(resolvedMeshDir + path.sep));

  const channelFile = getChannelFile('../../../etc/passwd');
  const resolvedChannelsDir = path.resolve(meshDir, 'channels');
  assert.ok(path.resolve(channelFile).startsWith(resolvedChannelsDir + path.sep));
});

test('waitForUnread resolves immediately if unread exists', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-mesh-imm-');
  const testAgent = 'test-agent-immediate-' + Date.now();

  writeInbox(testAgent, [{ id: Date.now(), from: 'bob', to: testAgent, message: 'instant', read: false }]);

  const unread = await waitForUnread(testAgent, 1000);
  assert.strictEqual(unread.length, 1);
  assert.strictEqual(unread[0].message, 'instant');
});

test('waitForUnread waits and resolves upon message arrival', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-mesh-wait-');
  const testAgent = 'test-agent-delayed-' + Date.now();

  const waitPromise = waitForUnread(testAgent, 3000);

  const timer = setTimeout(() => {
    writeInbox(testAgent, [{ id: Date.now(), from: 'carol', to: testAgent, message: 'delayed-hello', read: false }]);
  }, 150);

  const unread = await waitPromise;
  clearTimeout(timer);
  assert.strictEqual(unread.length, 1);
  assert.strictEqual(unread[0].message, 'delayed-hello');
});

test('waitForUnread times out cleanly if no message arrives', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-mesh-timeout-');
  const testAgent = 'test-agent-timeout-' + Date.now();

  const unread = await waitForUnread(testAgent, 200);
  assert.deepStrictEqual(unread, []);
});

test('isEnvelopeRead evaluates direct read flags, metadata.read, and MessageEnvelope instances', () => {
  assert.strictEqual(isEnvelopeRead(null), false);
  assert.strictEqual(isEnvelopeRead(undefined), false);
  assert.strictEqual(isEnvelopeRead({}), false);
  assert.strictEqual(isEnvelopeRead({ read: false }), false);
  assert.strictEqual(isEnvelopeRead({ read: 'true' }), false);
  assert.strictEqual(isEnvelopeRead({ read: true }), true);
  assert.strictEqual(isEnvelopeRead({ metadata: { read: true } }), true);
  assert.strictEqual(isEnvelopeRead({ read: false, metadata: { read: true } }), true);
  assert.strictEqual(isEnvelopeRead({ read: false, metadata: { read: false } }), false);

  const unreadEnv = new MessageEnvelope({ sender: 'alice', recipient: 'bob', payload: { message: 'hi' }, read: false });
  assert.strictEqual(isEnvelopeRead(unreadEnv), false);

  const readEnv = new MessageEnvelope({ sender: 'alice', recipient: 'bob', payload: { message: 'hi' }, read: true });
  assert.strictEqual(isEnvelopeRead(readEnv), true);

  const metaReadEnv = new MessageEnvelope({ sender: 'alice', recipient: 'bob', payload: { message: 'hi' }, metadata: { read: true } });
  assert.strictEqual(isEnvelopeRead(metaReadEnv), true);
});

test('waitForUnread ignores read-only discrete inbox after checkAndMarkReadAsync', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-read-check-');
  const testAgent = 'test-agent-read-check';

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-read-1',
    sender: 'alice',
    recipient: testAgent,
    payload: { message: 'already handled' },
    read: false
  }), { meshDir });

  const marked = await checkAndMarkReadAsync(testAgent, { meshDir });
  assert.strictEqual(marked.length, 1);

  const startedAt = Date.now();
  const unread = await waitForUnread(testAgent, 200);
  const elapsedMs = Date.now() - startedAt;

  assert.deepStrictEqual(unread, []);
  assert.ok(elapsedMs >= 150, `Expected waitForUnread to wait until timeout, resolved in ${elapsedMs}ms`);
});

test('waitForUnread ignores read-only discrete inbox after updateMessageStatusAsync', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-read-status-');
  const testAgent = 'test-agent-read-status';

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-completed-1',
    sender: 'alice',
    recipient: testAgent,
    payload: { message: 'done task' },
    read: false
  }), { meshDir });

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-acked-1',
    sender: 'bob',
    recipient: testAgent,
    payload: { message: 'acked task' },
    read: false
  }), { meshDir });

  const updated1 = await updateMessageStatusAsync(testAgent, 'msg-completed-1', 'COMPLETED');
  const updated2 = await updateMessageStatusAsync(testAgent, 'msg-acked-1', 'ACKNOWLEDGED');
  assert.ok(updated1);
  assert.ok(updated2);

  const startedAt = Date.now();
  const unread = await waitForUnread(testAgent, 200);
  const elapsedMs = Date.now() - startedAt;

  assert.deepStrictEqual(unread, []);
  assert.ok(elapsedMs >= 150, `Expected waitForUnread to wait until timeout, resolved in ${elapsedMs}ms`);
});

test('waitForUnread returns only unread messages from a mixed read and unread mailbox', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-mixed-');
  const testAgent = 'test-agent-mixed';

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-old-read',
    sender: 'alice',
    recipient: testAgent,
    payload: { message: 'old read message' },
    epochMs: 1700000000001,
    read: false
  }), { meshDir });
  await checkAndMarkReadAsync(testAgent, { meshDir });

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-new-unread',
    sender: 'bob',
    recipient: testAgent,
    payload: { message: 'new unread message' },
    epochMs: 1700000000002,
    read: false
  }), { meshDir });

  const unread = await waitForUnread(testAgent, 1000);
  assert.strictEqual(unread.length, 1);
  assert.strictEqual(unread[0].id, 'msg-new-unread');
  assert.strictEqual(unread[0].message, 'new unread message');

  // Verify read envelope remains intact on disk
  const allOnDisk = await readInboxAsync(testAgent, { meshDir });
  assert.deepStrictEqual(allOnDisk.map((m) => m.id), ['msg-old-read', 'msg-new-unread']);
});

test('waitForUnread blocks when only read mail exists and resolves on delayed unread arrival', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-delayed-with-read-');
  const testAgent = 'test-agent-delayed-read';

  await writeMessage(testAgent, new MessageEnvelope({
    id: 'msg-existing-read',
    sender: 'alice',
    recipient: testAgent,
    payload: { message: 'previous read mail' },
    epochMs: 1700000000001,
    read: false
  }), { meshDir });
  await checkAndMarkReadAsync(testAgent, { meshDir });

  const startedAt = Date.now();
  const waitPromise = waitForUnread(testAgent, 3000);

  const timer = setTimeout(() => {
    writeMessage(testAgent, new MessageEnvelope({
      id: 'msg-delayed-unread',
      sender: 'carol',
      recipient: testAgent,
      payload: { message: 'fresh arrival' },
      epochMs: 1700000000002,
      read: false
    }), { meshDir }).catch(() => {});
  }, 150);

  const unread = await waitPromise;
  clearTimeout(timer);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs >= 100, `Expected waitForUnread to block until delayed arrival, resolved in ${elapsedMs}ms`);
  assert.strictEqual(unread.length, 1);
  assert.strictEqual(unread[0].id, 'msg-delayed-unread');
  assert.strictEqual(unread[0].message, 'fresh arrival');
});

test('waitForUnread ignores legacy inbox entries with metadata.read: true', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-mesh-legacy-meta-read-');
  const testAgent = 'test-agent-legacy-meta';

  // Legacy read-only inbox where read state is stored only under metadata.read
  writeInbox(testAgent, [
    { id: 'legacy-read-1', from: 'alice', to: testAgent, message: 'meta read only', metadata: { read: true } }
  ]);

  const startedAt = Date.now();
  const emptyResult = await waitForUnread(testAgent, 200);
  const elapsedMs = Date.now() - startedAt;
  assert.deepStrictEqual(emptyResult, []);
  assert.ok(elapsedMs >= 150, `Expected waitForUnread to ignore metadata.read legacy entries, resolved in ${elapsedMs}ms`);

  // Legacy mixed inbox: metadata.read: true entry + unread entry
  writeInbox(testAgent, [
    { id: 'legacy-read-1', from: 'alice', to: testAgent, message: 'meta read only', metadata: { read: true } },
    { id: 'legacy-unread-1', from: 'bob', to: testAgent, message: 'legacy unread', read: false }
  ]);

  const mixedResult = await waitForUnread(testAgent, 1000);
  assert.strictEqual(mixedResult.length, 1);
  assert.strictEqual(mixedResult[0].id, 'legacy-unread-1');
  assert.strictEqual(mixedResult[0].message, 'legacy unread');
});

test('safeWriteJson atomically writes JSON data to file', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-safe-');
  const tmpFile = path.join(meshDir, 'test-safewrite-' + Date.now() + '.json');
  const payload = { key: 'value', number: 42 };

  safeWriteJson(tmpFile, payload);

  assert.ok(fs.existsSync(tmpFile));
  const content = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
  assert.deepStrictEqual(content, payload);
});

test('ENVELOPE_FILENAME_REGEX accepts underscore IDs and rejects invalid/temp filenames', () => {
  assert.ok(ENVELOPE_FILENAME_REGEX instanceof RegExp);

  // Positive cases: alphanumeric, hyphenated, and underscore message IDs
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000000_task_42_deploy.json'), true);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000001_task_99_sync.json'), true);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000002_msg-abc-123.json'), true);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000003_simple123.json'), true);

  // Negative cases: dot-prefixed, temp files, non-JSON, missing/non-numeric timestamp, illegal chars
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('.tmp_1700000000000_task_42_deploy.json'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('.hidden.json'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000000_task_42_deploy.json.tmp'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000000_task_42_deploy.txt'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('task_42_deploy.json'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('abc_task_42_deploy.json'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000000_.json'), false);
  assert.strictEqual(ENVELOPE_FILENAME_REGEX.test('1700000000000_bad$id.json'), false);
});

test('discrete inbox readers, mailbox listing, read-marking, compaction, and ack handle underscore message IDs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-underscore-');
  const agentName = 'worker-alpha';

  // Write discrete envelopes with underscore message IDs
  await writeMessage(agentName, new MessageEnvelope({
    id: 'task_42_deploy',
    sender: 'orchestrator',
    recipient: agentName,
    payload: { message: 'deploy release 42' },
    epochMs: 1700000000001,
    read: false
  }), { meshDir });

  await writeMessage(agentName, new MessageEnvelope({
    id: 'task_99_sync',
    sender: 'orchestrator',
    recipient: agentName,
    payload: { message: 'sync state 99' },
    epochMs: 1700000000002,
    read: false
  }), { meshDir });

  // Plant negative-case files in the same inbox directory; all must be ignored by readers/counters
  const inboxDir = getInboxDir(agentName, meshDir);
  fs.writeFileSync(path.join(inboxDir, '.tmp_1700000000003_ignored.json'), JSON.stringify({ id: 'ignored_dot' }), 'utf8');
  fs.writeFileSync(path.join(inboxDir, '1700000000004_temp_file.json.tmp'), JSON.stringify({ id: 'ignored_tmp' }), 'utf8');
  fs.writeFileSync(path.join(inboxDir, '1700000000005_notes.txt'), 'not json', 'utf8');
  fs.writeFileSync(path.join(inboxDir, 'missing_timestamp.json'), JSON.stringify({ id: 'ignored_no_ts' }), 'utf8');

  // 1. readInboxSync and readInboxAsync return both underscore messages and ignore negative cases
  const syncMsgs = readInboxSync(agentName, { meshDir });
  assert.deepStrictEqual(syncMsgs.map((m) => m.id), ['task_42_deploy', 'task_99_sync']);

  const asyncMsgs = await readInboxAsync(agentName, { meshDir });
  assert.deepStrictEqual(asyncMsgs.map((m) => m.id), ['task_42_deploy', 'task_99_sync']);

  // 2. listActiveMailboxes counts both underscore messages as total=2, unread=2
  const mailboxes = await listActiveMailboxes({ meshDir, excludeEphemeral: false });
  const entry = mailboxes.find((m) => m.name === agentName);
  assert.ok(entry, 'worker-alpha mailbox should be listed');
  assert.strictEqual(entry.total, 2);
  assert.strictEqual(entry.unread, 2);

  // 3. checkAndMarkReadAsync returns and marks both underscore messages read
  const marked = await checkAndMarkReadAsync(agentName, { meshDir });
  assert.deepStrictEqual(marked.map((m) => m.id), ['task_42_deploy', 'task_99_sync']);

  const mailboxesAfterRead = await listActiveMailboxes({ meshDir, excludeEphemeral: false });
  const entryAfterRead = mailboxesAfterRead.find((m) => m.name === agentName);
  assert.strictEqual(entryAfterRead.total, 2);
  assert.strictEqual(entryAfterRead.unread, 0);

  // 4. ackMessage archives and tombstones task_42_deploy
  const acked = await ackMessage(agentName, 'task_42_deploy', { meshDir });
  assert.strictEqual(acked, true);
  assert.strictEqual(await isMessageTombstoned(agentName, 'task_42_deploy', { meshDir }), true);
  assert.deepStrictEqual(readInboxSync(agentName, { meshDir }).map((m) => m.id), ['task_99_sync']);

  // 5. compactMailboxes prunes an expired underscore envelope into DLQ
  await writeMessage(agentName, new MessageEnvelope({
    id: 'task_expired_77',
    sender: 'orchestrator',
    recipient: agentName,
    payload: { message: 'expired work item' },
    epochMs: 1700000000006,
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    read: false
  }), { meshDir });

  const compactReport = await compactMailboxes({ meshDir, mailbox: agentName, pruneTemp: false });
  assert.strictEqual(compactReport.prunedExpired, 1);
  assert.deepStrictEqual(readInboxSync(agentName, { meshDir }).map((m) => m.id), ['task_99_sync']);
});

test('checkAndMarkRead and checkAndMarkReadAsync skip expired and terminal envelopes without mutating disk files', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mesh-mark-filter-');
  const now = Date.now();

  const agentSync = 'sync-guard-agent';
  const expiredSync = new MessageEnvelope({
    id: 'sync-expired-1',
    sender: 'alice',
    recipient: agentSync,
    payload: { message: 'expired' },
    epochMs: now - 120_000,
    ttl: 1000,
    read: false
  });
  const completedSync = new MessageEnvelope({
    id: 'sync-completed-1',
    sender: 'alice',
    recipient: agentSync,
    payload: { message: 'completed' },
    epochMs: now - 60_000,
    status: 'COMPLETED',
    read: false
  });
  const ackedSync = new MessageEnvelope({
    id: 'sync-acked-1',
    sender: 'alice',
    recipient: agentSync,
    payload: { message: 'acked' },
    epochMs: now - 50_000,
    status: 'ACKNOWLEDGED',
    read: false
  });
  const liveSync = new MessageEnvelope({
    id: 'sync-live-1',
    sender: 'alice',
    recipient: agentSync,
    payload: { message: 'live' },
    epochMs: now - 5_000,
    ttl: 300_000,
    read: false
  });

  for (const env of [expiredSync, completedSync, ackedSync, liveSync]) {
    await writeMessage(agentSync, env, { meshDir });
  }

  // Raw defaults on readInboxSync / readInbox still return all 4 envelopes
  assert.strictEqual(readInboxSync(agentSync, { meshDir }).length, 4);
  assert.strictEqual(readInbox(agentSync, { meshDir }).length, 4);

  // checkAndMarkRead only marks and returns the live envelope
  const markedSync = checkAndMarkRead(agentSync, { meshDir, now });
  assert.deepStrictEqual(markedSync.map((m) => m.id), ['sync-live-1']);

  const syncDir = getInboxDir(agentSync, meshDir);
  for (const suppressedId of ['sync-expired-1', 'sync-completed-1', 'sync-acked-1']) {
    const f = fs.readdirSync(syncDir).find((name) => name.includes(suppressedId));
    const disk = JSON.parse(fs.readFileSync(path.join(syncDir, f), 'utf8'));
    assert.strictEqual(disk.read, false);
  }

  // Legacy-only suppressed file must not be rewritten by checkAndMarkRead or checkAndMarkReadAsync
  const legacyOnlyAgent = 'legacy-suppressed-only';
  const legacyFile = getInboxFile(legacyOnlyAgent, meshDir);
  const initialLegacyContent = JSON.stringify([
    { id: 'leg-exp', from: 'alice', to: legacyOnlyAgent, message: 'old', epochMs: now - 60_000, ttl: 1000, read: false },
    { id: 'leg-done', from: 'alice', to: legacyOnlyAgent, message: 'done', epochMs: now - 50_000, status: 'COMPLETED', read: false }
  ], null, 2);
  fs.writeFileSync(legacyFile, initialLegacyContent, 'utf8');

  assert.deepStrictEqual(checkAndMarkRead(legacyOnlyAgent, { meshDir, now }), []);
  assert.strictEqual(fs.readFileSync(legacyFile, 'utf8'), initialLegacyContent);

  assert.deepStrictEqual(await checkAndMarkReadAsync(legacyOnlyAgent, { meshDir, now }), []);
  assert.strictEqual(fs.readFileSync(legacyFile, 'utf8'), initialLegacyContent);
});

