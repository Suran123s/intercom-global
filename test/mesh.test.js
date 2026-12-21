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
  getChannelFile,
  listActiveMailboxes,
  compactMailboxes,
  ackMessage,
  isMessageTombstoned,
  ENVELOPE_FILENAME_REGEX
} = require('../src/core/mesh');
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
