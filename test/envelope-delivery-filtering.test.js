// test/envelope-delivery-filtering.test.js - Regression tests for centralized envelope delivery filtering
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { execFileSync } = childProcess;
const { EventEmitter } = require('events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const {
  writeMessage,
  readInboxAsync,
  readInboxSync,
  readInbox,
  checkAndMarkRead,
  checkAndMarkReadAsync,
  waitForUnread,
  isSuppressedEnvelope,
  clearMeshCache,
  getInboxDir,
  getInboxFile,
  getLegacyInboxLockKey,
  acquireLockSync,
  releaseLockSync
} = require('../src/core/mesh');
const { run: runCli, startFileMeshWatcher } = require('../src/cli');
const { MessageEnvelope } = require('../src/core/message');
const { PiIntercomClient } = require('../src/bridges/pi-intercom');
const { withIsolatedMeshEnv, waitForCondition } = require('./helpers/isolated-env');

const PY_SDK_PATH = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

test('isSuppressedEnvelope rejects malformed, read, metadata.read, terminal status, and expired envelopes', () => {
  const now = 1_700_000_000_000;

  assert.strictEqual(isSuppressedEnvelope(null, now), true);
  assert.strictEqual(isSuppressedEnvelope(undefined, now), true);
  assert.strictEqual(isSuppressedEnvelope('not-an-object', now), true);
  assert.strictEqual(isSuppressedEnvelope([], now), true);

  assert.strictEqual(isSuppressedEnvelope({ id: '1', read: true }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '2', metadata: { read: true } }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '3', status: 'COMPLETED' }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '4', status: ' acknowledged ' }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '5', epochMs: now - 60_000, ttl: 1000 }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '6', expiresAt: now - 1 }, now), true);
  assert.strictEqual(isSuppressedEnvelope({ id: '7', expiresAt: new Date(now - 5000).toISOString() }, now), true);

  const liveEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'worker',
    payload: { message: 'live' },
    epochMs: now - 500,
    ttl: 60_000
  });
  assert.strictEqual(isSuppressedEnvelope(liveEnv, now), false);

  const expiredEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'worker',
    payload: { message: 'expired' },
    epochMs: now - 60_000,
    ttl: 1000
  });
  assert.strictEqual(isSuppressedEnvelope(expiredEnv, now), true);

  const completedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'worker',
    payload: { message: 'done' },
    status: 'COMPLETED'
  });
  assert.strictEqual(isSuppressedEnvelope(completedEnv, now), true);
});

test('readInboxAsync and readInboxSync support opt-in excludeExpired and deliverableOnly without limit starvation or cache mutation', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-filter-inbox-');
  clearMeshCache();
  const agent = 'filter-agent';
  const now = Date.now();

  const expired1 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-1' },
    epochMs: now - 120_000,
    ttl: 1000
  });
  const readMsg = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'already-read' },
    epochMs: now - 90_000,
    metadata: { read: true }
  });
  const completedMsg = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'completed' },
    epochMs: now - 80_000,
    status: 'COMPLETED'
  });
  const live1 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-1' },
    epochMs: now - 10_000,
    ttl: 300_000
  });
  const live2 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-2' },
    epochMs: now - 5_000,
    ttl: 300_000
  });

  for (const env of [expired1, readMsg, completedMsg, live1, live2]) {
    await writeMessage(agent, env, { meshDir });
  }

  // Warm partial cache with raw limited read (limit: 2)
  const rawLimited = await readInboxAsync(agent, { meshDir, limit: 2 });
  assert.deepStrictEqual(rawLimited.map((m) => m.id), [expired1.id, readMsg.id]);

  // excludeExpired with limit: 2 must bypass partial cache, skip expired, and fill limit
  const noExpiredAsync = await readInboxAsync(agent, { meshDir, limit: 2, excludeExpired: true, now });
  assert.deepStrictEqual(noExpiredAsync.map((m) => m.id), [readMsg.id, completedMsg.id]);

  // deliverableOnly with limit: 2 must skip expired, read, and COMPLETED, and return both live messages
  const deliverableAsync = await readInboxAsync(agent, { meshDir, limit: 2, deliverableOnly: true, now });
  assert.deepStrictEqual(deliverableAsync.map((m) => m.id), [live1.id, live2.id]);

  // Mutating returned envelopes must not mutate cached envelopes
  deliverableAsync[0].read = true;
  deliverableAsync[0].status = 'COMPLETED';

  // Default raw reads must still return all 5 on-disk envelopes intact
  const rawAllAsync = await readInboxAsync(agent, { meshDir });
  assert.strictEqual(rawAllAsync.length, 5);
  assert.strictEqual(rawAllAsync.find((m) => m.id === live1.id).read, false);

  // Sync reader matches async behavior (default, excludeExpired, deliverableOnly)
  clearMeshCache();
  assert.strictEqual(readInboxSync(agent, { meshDir }).length, 5);
  assert.strictEqual(readInbox(agent, { meshDir }).length, 5);
  assert.deepStrictEqual(
    readInboxSync(agent, { meshDir, limit: 2, excludeExpired: true, now }).map((m) => m.id),
    [readMsg.id, completedMsg.id]
  );
  assert.deepStrictEqual(
    readInboxSync(agent, { meshDir, limit: 2, deliverableOnly: true, now }).map((m) => m.id),
    [live1.id, live2.id]
  );
});

test('readInboxAsync and readInboxSync filter legacy fallback entries before limit slicing', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-filter-legacy-');
  clearMeshCache();
  const agent = 'legacy-merge-agent';
  const now = Date.now();

  const legacyFile = getInboxFile(agent, meshDir);
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 'leg-1-expired', from: 'supervisor', to: agent, message: 'old', epochMs: now - 60_000, ttl: 1000, read: false },
    { id: 'leg-2-completed', from: 'supervisor', to: agent, message: 'done', epochMs: now - 50_000, status: 'COMPLETED', read: false },
    { id: 'leg-3-live', from: 'supervisor', to: agent, message: 'active', epochMs: now - 10_000, ttl: 300_000, read: false }
  ], null, 2));

  // Hold the legacy migration lock so readInbox falls back to non-destructive legacy merge
  const lockKey = getLegacyInboxLockKey(agent);
  const lockHandle = acquireLockSync(lockKey, { meshDir, timeoutMs: 2000, ttlMs: 10_000 });
  t.after(() => {
    try { releaseLockSync(lockHandle); } catch {}
  });

  const rawAsync = await readInboxAsync(agent, { meshDir, migrationLockTimeoutMs: 50 });
  assert.strictEqual(rawAsync.length, 3);

  const noExpiredAsync = await readInboxAsync(agent, { meshDir, limit: 1, excludeExpired: true, now, migrationLockTimeoutMs: 50 });
  assert.deepStrictEqual(noExpiredAsync.map((m) => m.id), ['leg-2-completed']);

  const deliverableAsync = await readInboxAsync(agent, { meshDir, limit: 1, deliverableOnly: true, now, migrationLockTimeoutMs: 50 });
  assert.deepStrictEqual(deliverableAsync.map((m) => m.id), ['leg-3-live']);

  const deliverableSync = readInboxSync(agent, { meshDir, limit: 1, deliverableOnly: true, now, migrationLockTimeoutMs: 50 });
  assert.deepStrictEqual(deliverableSync.map((m) => m.id), ['leg-3-live']);
});

test('readInboxAsync unreadOnly evaluates delivery filters before limit and preserves warm unread cache integrity', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-filter-unread-limit-');
  clearMeshCache();
  const agent = 'unread-filter-agent';
  const now = Date.now();

  const expired1 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-unread-1' },
    epochMs: now - 150_000,
    ttl: 1000
  });
  const expired2 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-unread-2' },
    epochMs: now - 140_000,
    ttl: 1000
  });
  const expired3 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-unread-3' },
    epochMs: now - 130_000,
    ttl: 1000
  });
  const live1 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-unread-1' },
    epochMs: now - 10_000,
    ttl: 300_000
  });
  const live2 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-unread-2' },
    epochMs: now - 5_000,
    ttl: 300_000
  });

  for (const env of [expired1, expired2, expired3, live1, live2]) {
    await writeMessage(agent, env, { meshDir });
  }

  // 1. Cold unreadOnly + limit: 2 + excludeExpired must skip all 3 expired envelopes and return both live messages
  clearMeshCache();
  const coldExcludeExpired = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 2,
    excludeExpired: true,
    now
  });
  assert.deepStrictEqual(coldExcludeExpired.map((m) => m.id), [live1.id, live2.id]);

  // 2. Cold unreadOnly + limit: 2 + deliverableOnly must also return both live messages
  clearMeshCache();
  const coldDeliverable = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 2,
    deliverableOnly: true,
    now
  });
  assert.deepStrictEqual(coldDeliverable.map((m) => m.id), [live1.id, live2.id]);

  // 3. Filtered partial unreadOnly read (limit: 1) must not corrupt cache for subsequent unfiltered unreadOnly reads
  clearMeshCache();
  const partialFiltered = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 1,
    deliverableOnly: true,
    now
  });
  assert.deepStrictEqual(partialFiltered.map((m) => m.id), [live1.id]);

  const unfilteredUnreadAfterPartial = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true
  });
  assert.deepStrictEqual(
    unfilteredUnreadAfterPartial.map((m) => m.id),
    [expired1.id, expired2.id, expired3.id, live1.id, live2.id]
  );

  // 4. Warm dirCached.unread (allLoaded: true) applies delivery filters before slicing to limit
  const warmUnreadExcludeExpired = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 2,
    excludeExpired: true,
    now
  });
  assert.deepStrictEqual(warmUnreadExcludeExpired.map((m) => m.id), [live1.id, live2.id]);

  // 5. Warm dirCached.allLoaded applies both unread check and excludeExpired before slicing to limit
  const readMsg = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'already-read-earlier' },
    epochMs: now - 200_000,
    metadata: { read: true }
  });
  const completedMsg = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'completed-unread' },
    epochMs: now - 120_000,
    status: 'COMPLETED'
  });
  await writeMessage(agent, readMsg, { meshDir });
  await writeMessage(agent, completedMsg, { meshDir });

  // Populate full dirCached.allLoaded
  const allWarm = await readInboxAsync(agent, { meshDir });
  assert.strictEqual(allWarm.length, 7);

  const warmAllUnreadExcludeExpired = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 2,
    excludeExpired: true,
    now
  });
  assert.deepStrictEqual(warmAllUnreadExcludeExpired.map((m) => m.id), [completedMsg.id, live1.id]);

  const warmAllUnreadDeliverable = await readInboxAsync(agent, {
    meshDir,
    unreadOnly: true,
    limit: 2,
    deliverableOnly: true,
    now
  });
  assert.deepStrictEqual(warmAllUnreadDeliverable.map((m) => m.id), [live1.id, live2.id]);
});

test('waitForUnread ignores expired and terminal envelopes and wakes only on live envelopes', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-wait-filter-');
  clearMeshCache();
  const agent = 'wait-agent';
  const now = Date.now();

  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired' },
    epochMs: now - 60_000,
    ttl: 1000
  }), { meshDir });
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'completed' },
    status: 'COMPLETED'
  }), { meshDir });

  // Should time out with empty array rather than waking on suppressed envelopes
  const timedOut = await waitForUnread(agent, 180);
  assert.deepStrictEqual(timedOut, []);

  // Should wake when a live envelope is written
  const liveEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'wake-up' },
    ttl: 60_000
  });
  const waiter = waitForUnread(agent, 3000);
  setTimeout(() => {
    writeMessage(agent, liveEnv, { meshDir }).catch(() => {});
  }, 60);

  const woken = await waiter;
  assert.deepStrictEqual(woken.map((m) => m.id), [liveEnv.id]);
});

test('MCP receive_messages and intercom_read exclude expired, read, metadata.read, and terminal envelopes and fill limit with live messages', async (t) => {
  const { meshDir, env } = withIsolatedMeshEnv(t, 'intercom-mcp-ttl-');
  const agent = 'mcp-ttl-agent';
  const now = Date.now();

  const expiredEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-task' },
    epochMs: now - 60_000,
    ttl: 1000
  });
  const completedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'completed-task' },
    epochMs: now - 50_000,
    status: 'COMPLETED'
  });
  const ackedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'acknowledged-task' },
    epochMs: now - 40_000,
    status: 'ACKNOWLEDGED'
  });
  const readEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'read-task' },
    epochMs: now - 30_000,
    read: true
  });
  const metaReadEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'metadata-read-task' },
    epochMs: now - 20_000,
    metadata: { read: true }
  });
  const liveEnv1 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-task-1' },
    epochMs: now - 2_000,
    ttl: 300_000
  });
  const liveEnv2 = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-task-2' },
    epochMs: now - 1_000,
    ttl: 300_000
  });
  for (const envItem of [expiredEnv, completedEnv, ackedEnv, readEnv, metaReadEnv, liveEnv1, liveEnv2]) {
    await writeMessage(agent, envItem, { meshDir });
  }

  const serverPath = path.resolve(__dirname, '..', 'bin', 'intercom-mcp.js');
  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath],
    env: { ...env, INTERCOM_AGENT_ID: agent }
  });
  const client = new Client({ name: 'mcp-ttl-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => {
    try { await client.close(); } catch {}
  });

  // Tight limit: 1 must skip all older suppressed envelopes and return the oldest live unread envelope
  const recvOneRes = await client.callTool({
    name: 'receive_messages',
    arguments: { agent, limit: 1, ack: false }
  });
  assert.strictEqual(recvOneRes.isError, undefined);
  const recvOneParsed = JSON.parse(recvOneRes.content[0].text);
  assert.strictEqual(recvOneParsed.count, 1);
  assert.deepStrictEqual(recvOneParsed.messages.map((m) => m.id), [liveEnv1.id]);

  // Tight limit: 2 must fill with both live unread envelopes without starvation
  const recvRes = await client.callTool({
    name: 'receive_messages',
    arguments: { agent, limit: 2, ack: false }
  });
  assert.strictEqual(recvRes.isError, undefined);
  const recvParsed = JSON.parse(recvRes.content[0].text);
  assert.strictEqual(recvParsed.count, 2);
  assert.deepStrictEqual(recvParsed.messages.map((m) => m.id), [liveEnv1.id, liveEnv2.id]);

  // intercom_read must return only live unread envelopes
  const readRes = await client.callTool({
    name: 'intercom_read',
    arguments: { forAgent: agent }
  });
  assert.strictEqual(readRes.isError, undefined);
  const readParsed = JSON.parse(readRes.content[0].text);
  assert.deepStrictEqual(readParsed.map((m) => m.id), [liveEnv1.id, liveEnv2.id]);

  // Acking live messages leaves only suppressed envelopes; subsequent calls must return empty
  const ackRes = await client.callTool({
    name: 'receive_messages',
    arguments: { agent, limit: 2, ack: true }
  });
  assert.strictEqual(ackRes.isError, undefined);
  const ackParsed = JSON.parse(ackRes.content[0].text);
  assert.strictEqual(ackParsed.count, 2);
  assert.deepStrictEqual(ackParsed.messages.map((m) => m.id), [liveEnv1.id, liveEnv2.id]);

  const emptyRecvRes = await client.callTool({
    name: 'receive_messages',
    arguments: { agent, limit: 2, ack: false }
  });
  assert.strictEqual(emptyRecvRes.isError, undefined);
  const emptyRecvParsed = JSON.parse(emptyRecvRes.content[0].text);
  assert.strictEqual(emptyRecvParsed.count, 0);
  assert.deepStrictEqual(emptyRecvParsed.messages, []);

  const emptyReadRes = await client.callTool({
    name: 'intercom_read',
    arguments: { forAgent: agent }
  });
  assert.strictEqual(emptyReadRes.isError, undefined);
  const emptyReadParsed = JSON.parse(emptyReadRes.content[0].text);
  assert.deepStrictEqual(emptyReadParsed, []);
});

test('startSessionBridge ignores expired, metadata.read, and COMPLETED envelopes in discrete and legacy mailboxes', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-filter-');
  clearMeshCache();
  const agent = 'sbridge-filter-agent';
  const session = 'sess1';
  const now = Date.now();

  // Populate discrete mailbox with suppressed envelopes
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'should-not-inject-expired' },
    epochMs: now - 60_000,
    ttl: 1000
  }), { meshDir });
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'should-not-inject-metaread' },
    metadata: { read: true }
  }), { meshDir });
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'should-not-inject-completed' },
    status: 'COMPLETED'
  }), { meshDir });

  // Populate session-specific legacy mailbox with suppressed envelopes
  const sessionLegacyFile = getInboxFile(`${agent}#${session}`, meshDir);
  fs.writeFileSync(sessionLegacyFile, JSON.stringify([
    { id: 'sb-sleg-expired', from: 'supervisor', to: `${agent}#${session}`, message: 'bad-1', epochMs: now - 60_000, ttl: 1000, read: false },
    { id: 'sb-sleg-metaread', from: 'supervisor', to: `${agent}#${session}`, message: 'bad-2', metadata: { read: true }, read: false },
    { id: 'sb-sleg-completed', from: 'supervisor', to: `${agent}#${session}`, message: 'bad-3', status: 'COMPLETED', read: false }
  ], null, 2));

  // Populate general legacy mailbox with suppressed envelopes
  const generalLegacyFile = getInboxFile(agent, meshDir);
  fs.writeFileSync(generalLegacyFile, JSON.stringify([
    { id: 'sb-gleg-expired', from: 'supervisor', to: agent, message: 'bad-4', epochMs: now - 60_000, ttl: 1000, read: false },
    { id: 'sb-gleg-metaread', from: 'supervisor', to: agent, message: 'bad-5', metadata: { read: true }, read: false },
    { id: 'sb-gleg-completed', from: 'supervisor', to: agent, message: 'bad-6', status: 'COMPLETED', read: false }
  ], null, 2));

  const writtenChunks = [];
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    const fakeChild = new EventEmitter();
    fakeChild.stdin = {
      destroyed: false,
      writable: true,
      writableEnded: false,
      write(chunk) {
        writtenChunks.push(String(chunk));
        return true;
      },
      on() {}
    };
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = new EventEmitter();
    fakeChild.kill = () => {};
    return fakeChild;
  };

  const prevLog = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = prevLog;
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge: startSessionBridgeStubbed } = require('../src/bridges/session-bridge');

  const bridge = startSessionBridgeStubbed(agent, session, 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
  t.after(() => bridge.stop());

  await bridge.pollOnce();
  assert.strictEqual(writtenChunks.length, 0, `Expected zero stdin writes for suppressed envelopes, got: ${JSON.stringify(writtenChunks)}`);

  // Now deliver a live message and verify it IS written
  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-bridge-task' },
    ttl: 60_000
  }), { meshDir });

  await bridge.pollOnce();
  assert.strictEqual(writtenChunks.length, 1);
  assert.match(writtenChunks[0], /live-bridge-task/);
});

test('PiIntercomClient.syncOnce suppresses expired and terminal envelopes across discrete and legacy mailboxes', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-filter-');
  clearMeshCache();
  const now = Date.now();

  // Discrete target
  const discretePeer = 'pi-discrete-peer';
  await writeMessage(discretePeer, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: discretePeer,
    payload: { message: 'expired-pi' },
    epochMs: now - 60_000,
    ttl: 1000
  }), { meshDir });
  await writeMessage(discretePeer, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: discretePeer,
    payload: { message: 'completed-pi' },
    status: 'COMPLETED'
  }), { meshDir });
  await writeMessage(discretePeer, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: discretePeer,
    payload: { message: 'acked-pi' },
    status: 'ACKNOWLEDGED'
  }), { meshDir });
  await writeMessage(discretePeer, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: discretePeer,
    payload: { message: 'metaread-pi' },
    metadata: { read: true }
  }), { meshDir });

  // Non-discrete legacy target (contains '#')
  const legacyPeer = 'pi-worker#s1';
  const legacyFile = getInboxFile(legacyPeer, meshDir);
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 'pi-leg-expired', from: 'supervisor', to: legacyPeer, message: 'expired-leg', epochMs: now - 60_000, ttl: 1000, read: false },
    { id: 'pi-leg-completed', from: 'supervisor', to: legacyPeer, message: 'completed-leg', status: 'COMPLETED', read: false },
    { id: 'pi-leg-metaread', from: 'supervisor', to: legacyPeer, message: 'metaread-leg', metadata: { read: true }, read: false }
  ], null, 2));

  const client = new PiIntercomClient({
    name: 'antigravity',
    allowedPeers: [discretePeer, legacyPeer],
    meshDir,
    logger: () => {}
  });
  client.connected = true;
  client.manuallyDisconnected = false;

  const forwarded = [];
  client.sendMessage = (target, text) => {
    forwarded.push({ target, text });
    return `sent-${forwarded.length}`;
  };

  await client.syncOnce();
  assert.strictEqual(forwarded.length, 0, `Expected zero forwarded messages for suppressed envelopes, got: ${JSON.stringify(forwarded)}`);

  // Add one live message to each target and verify only live ones are forwarded
  await writeMessage(discretePeer, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: discretePeer,
    payload: { message: 'live-disc-pi' },
    ttl: 60_000
  }), { meshDir });
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 'pi-leg-live', from: 'supervisor', to: legacyPeer, message: 'live-leg-pi', epochMs: now - 1000, ttl: 60_000, read: false }
  ], null, 2));

  await client.syncOnce();
  assert.strictEqual(forwarded.length, 2);
  assert.ok(forwarded.some((f) => f.target === discretePeer && f.text.includes('live-disc-pi')));
  assert.ok(forwarded.some((f) => f.target === legacyPeer && f.text.includes('live-leg-pi')));
});

test('Python antigravity-sdk.py check_inbox legacy fallback suppresses expired/terminal/metadata.read and deduplicates numeric IDs', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-py-legacy-');
  const agent = 'antigravity';
  const now = Date.now();

  // Create a suppressed (read) discrete envelope with numeric-equivalent ID "1001"
  const discreteDir = path.join(meshDir, 'inbox', agent);
  fs.mkdirSync(discreteDir, { recursive: true });
  fs.writeFileSync(
    path.join(discreteDir, `${now}_1001.json`),
    JSON.stringify({
      id: 1001,
      sender: 'supervisor',
      recipient: agent,
      payload: { message: 'already-handled-in-discrete' },
      read: true,
      epochMs: now - 5000
    }, null, 2)
  );

  // Create legacy file with:
  // 1) numeric ID 1001 already seen in discrete inbox
  // 2) expired TTL entry
  // 3) COMPLETED entry
  // 4) ACKNOWLEDGED entry
  // 5) metadata.read = True entry
  const legacyFile = path.join(meshDir, `${agent}.json`);
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 1001, from: 'supervisor', to: agent, message: 'dup-numeric-id', read: false, epochMs: now - 4000 },
    { id: 1002, from: 'supervisor', to: agent, message: 'expired-entry', read: false, epochMs: now - 60_000, ttl: 1000 },
    { id: 1003, from: 'supervisor', to: agent, message: 'completed-entry', read: false, status: 'COMPLETED' },
    { id: 1004, from: 'supervisor', to: agent, message: 'acked-entry', read: false, status: 'ACKNOWLEDGED' },
    { id: 1005, from: 'supervisor', to: agent, message: 'metaread-entry', read: false, metadata: { read: true } }
  ], null, 2));

  const runCheckInbox = () => {
    const pyCode = [
      'import importlib.util, json',
      `spec = importlib.util.spec_from_file_location("ag_sdk", ${JSON.stringify(PY_SDK_PATH)})`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      `msgs = mod.check_inbox(${JSON.stringify(agent)})`,
      'print(json.dumps(msgs))'
    ].join('\n');
    const out = execFileSync('python3', ['-B', '-c', pyCode], {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: meshDir, PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8'
    });
    return JSON.parse(out.trim());
  };

  const firstRun = runCheckInbox();
  assert.strictEqual(firstRun.length, 0, `Expected zero messages from suppressed/duplicate legacy entries, got: ${JSON.stringify(firstRun)}`);

  // Verify numeric vs string duplicate within legacy file itself delivers only once
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 2002, from: 'supervisor', to: agent, message: 'live-num-first', read: false, epochMs: now - 1000, ttl: 60_000 },
    { id: '2002', from: 'supervisor', to: agent, message: 'live-str-dup', read: false, epochMs: now - 1000, ttl: 60_000 }
  ], null, 2));

  const secondRun = runCheckInbox();
  assert.strictEqual(secondRun.length, 1);
  assert.strictEqual(String(secondRun[0].id), '2002');
});

test('Python antigravity-sdk.py check_inbox preserves raw payload and extracts message from string, interrupt reason, content, and top-level fields', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-py-payloads-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const agent = 'antigravity';
  const now = Date.now();

  const globalInbox = path.join(meshDir, 'inbox', agent);
  const workspaceInbox = path.join(workspaceRoot, '.agents', 'mesh', 'inbox', agent);
  fs.mkdirSync(globalInbox, { recursive: true });
  fs.mkdirSync(workspaceInbox, { recursive: true });

  const interruptPayload = {
    action: 'ABORT_ACTIVE_TASK',
    reason: 'Operator halted task via Tier 3 mesh fallback',
    timestamp: new Date(now).toISOString()
  };

  // 1. CRITICAL interrupt envelope from interrupter.js Tier 3 fallback
  fs.writeFileSync(
    path.join(globalInbox, `${now + 1}_py-interrupt.json`),
    JSON.stringify({
      id: 'py-interrupt',
      sender: 'interrupter',
      recipient: agent,
      type: 'interrupt',
      priority: 'CRITICAL',
      epochMs: now + 1,
      timestamp: new Date(now + 1).toISOString(),
      payload: interruptPayload
    }, null, 2),
    'utf8'
  );

  // 2. Plain string payload
  fs.writeFileSync(
    path.join(globalInbox, `${now + 2}_py-string.json`),
    JSON.stringify({
      id: 'py-string',
      sender: 'peer-agent',
      recipient: agent,
      type: 'task_dispatch',
      priority: 'NORMAL',
      epochMs: now + 2,
      timestamp: new Date(now + 2).toISOString(),
      payload: 'Plain string task instructions'
    }, null, 2),
    'utf8'
  );

  // 3. Object payload with content key
  const contentPayload = { content: 'Structured content body', meta: { step: 2 } };
  fs.writeFileSync(
    path.join(globalInbox, `${now + 3}_py-content.json`),
    JSON.stringify({
      id: 'py-content',
      sender: 'peer-agent',
      recipient: agent,
      epochMs: now + 3,
      payload: contentPayload
    }, null, 2),
    'utf8'
  );

  // 4. Top-level reason fallback without payload
  fs.writeFileSync(
    path.join(globalInbox, `${now + 4}_py-toplevel.json`),
    JSON.stringify({
      id: 'py-toplevel',
      from: 'operator',
      epochMs: now + 4,
      reason: 'Top-level abort reason'
    }, null, 2),
    'utf8'
  );

  // 5. Reverse-order workspace suppression: unread in global, COMPLETED in workspace
  fs.writeFileSync(
    path.join(globalInbox, `${now + 5}_py-ws-suppressed.json`),
    JSON.stringify({
      id: 'py-ws-suppressed',
      sender: 'supervisor',
      recipient: agent,
      epochMs: now + 5,
      read: false,
      payload: { message: 'should be retracted' }
    }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceInbox, `${now + 5}_py-ws-suppressed.json`),
    JSON.stringify({
      id: 'py-ws-suppressed',
      sender: 'supervisor',
      recipient: agent,
      epochMs: now + 5,
      status: 'COMPLETED',
      payload: { message: 'completed in workspace' }
    }, null, 2),
    'utf8'
  );

  const pyCode = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location("ag_sdk", ${JSON.stringify(PY_SDK_PATH)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    `msgs = mod.check_inbox(${JSON.stringify(agent)})`,
    'print(json.dumps(msgs))'
  ].join('\n');
  const out = execFileSync('python3', ['-B', '-c', pyCode], {
    cwd: workspaceRoot,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8'
  });
  const msgs = JSON.parse(out.trim());
  const byId = new Map(msgs.map((m) => [m.id, m]));

  assert.strictEqual(byId.has('py-ws-suppressed'), false, 'Workspace-suppressed message must be retracted');
  assert.strictEqual(msgs.length, 4);

  const intMsg = byId.get('py-interrupt');
  assert.ok(intMsg);
  assert.strictEqual(intMsg.message, interruptPayload.reason);
  assert.deepStrictEqual(intMsg.payload, interruptPayload);
  assert.strictEqual(intMsg.priority, 'CRITICAL');
  assert.strictEqual(intMsg.type, 'interrupt');
  assert.strictEqual(intMsg.from, 'interrupter');
  assert.strictEqual(intMsg.sender, 'interrupter');
  assert.ok(intMsg.file);

  const strMsg = byId.get('py-string');
  assert.ok(strMsg);
  assert.strictEqual(strMsg.message, 'Plain string task instructions');
  assert.strictEqual(strMsg.payload, 'Plain string task instructions');

  const contentMsg = byId.get('py-content');
  assert.ok(contentMsg);
  assert.strictEqual(contentMsg.message, 'Structured content body');
  assert.deepStrictEqual(contentMsg.payload, contentPayload);

  const topMsg = byId.get('py-toplevel');
  assert.ok(topMsg);
  assert.strictEqual(topMsg.message, 'Top-level abort reason');
  assert.strictEqual(topMsg.payload, null);
});

test('CLI read/check and checkAndMarkRead enforce delivery filtering without mutating suppressed envelopes on disk', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cli-filter-');
  clearMeshCache();
  const agent = 'cli-filter-agent';
  const now = Date.now();

  const expiredEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'expired-cli' },
    epochMs: now - 120_000,
    ttl: 1000
  });
  const completedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'completed-cli' },
    epochMs: now - 90_000,
    status: 'COMPLETED'
  });
  const ackedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'acked-cli' },
    epochMs: now - 80_000,
    status: 'ACKNOWLEDGED'
  });
  const liveEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'live-cli' },
    epochMs: now - 10_000,
    ttl: 300_000
  });

  for (const env of [expiredEnv, completedEnv, ackedEnv, liveEnv]) {
    await writeMessage(agent, env, { meshDir });
  }

  // Capture raw disk contents of suppressed discrete files before CLI read/check
  const inboxDir = getInboxDir(agent, meshDir);
  const readDiskById = (id) => {
    const file = fs.readdirSync(inboxDir).find((f) => f.includes(id));
    assert.ok(file, `Expected file on disk for ${id}`);
    return JSON.parse(fs.readFileSync(path.join(inboxDir, file), 'utf8'));
  };

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = origLog; });

  // 1. intercom read <agent> returns only live deliverable envelopes
  await runCli(['read', agent]);
  const defaultRead = JSON.parse(logs.join('\n'));
  assert.deepStrictEqual(defaultRead.map((m) => m.id), [liveEnv.id]);

  // 2. intercom read <agent> --all returns all raw envelopes without mutating disk
  logs.length = 0;
  await runCli(['read', agent, '--all']);
  const allRead = JSON.parse(logs.join('\n'));
  assert.strictEqual(allRead.length, 4);
  assert.deepStrictEqual(
    allRead.map((m) => m.id),
    [expiredEnv.id, completedEnv.id, ackedEnv.id, liveEnv.id]
  );

  // 3. intercom check <agent> marks only live envelope read and leaves suppressed files untouched
  logs.length = 0;
  await runCli(['check', agent]);
  const checked = JSON.parse(logs.join('\n'));
  assert.deepStrictEqual(checked.map((m) => m.id), [liveEnv.id]);
  assert.strictEqual(checked[0].read, true);
  assert.strictEqual(checked[0].message, 'live-cli');

  assert.strictEqual(readDiskById(liveEnv.id).read, true);
  assert.strictEqual(readDiskById(expiredEnv.id).read, false);
  assert.strictEqual(readDiskById(completedEnv.id).read, false);
  assert.strictEqual(readDiskById(ackedEnv.id).read, false);

  // 4. Subsequent check returns empty and raw readInboxSync/readInbox still return all 4
  logs.length = 0;
  await runCli(['check', agent]);
  assert.deepStrictEqual(JSON.parse(logs.join('\n')), []);
  assert.strictEqual(readInboxSync(agent, { meshDir }).length, 4);
  assert.strictEqual(readInbox(agent, { meshDir }).length, 4);
});

test('checkAndMarkRead and checkAndMarkReadAsync leave suppressed discrete and legacy entries unmodified on disk', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-markread-suppress-');
  clearMeshCache();
  const now = Date.now();

  for (const mode of ['sync', 'async']) {
    const agent = `mark-${mode}-agent`;
    const expiredEnv = MessageEnvelope.create({
      sender: 'supervisor',
      recipient: agent,
      payload: { message: 'expired-disc' },
      epochMs: now - 120_000,
      ttl: 1000
    });
    const completedEnv = MessageEnvelope.create({
      sender: 'supervisor',
      recipient: agent,
      payload: { message: 'completed-disc' },
      epochMs: now - 90_000,
      status: 'COMPLETED'
    });
    const liveEnv = MessageEnvelope.create({
      sender: 'supervisor',
      recipient: agent,
      payload: { message: 'live-disc' },
      epochMs: now - 5_000,
      ttl: 300_000
    });
    for (const env of [expiredEnv, completedEnv, liveEnv]) {
      await writeMessage(agent, env, { meshDir });
    }

    const legacyFile = getInboxFile(agent, meshDir);
    fs.writeFileSync(legacyFile, JSON.stringify([
      { id: `${mode}-leg-expired`, from: 'supervisor', to: agent, message: 'old', epochMs: now - 60_000, ttl: 1000, read: false },
      { id: `${mode}-leg-acked`, from: 'supervisor', to: agent, message: 'acked', epochMs: now - 50_000, status: 'ACKNOWLEDGED', read: false },
      { id: `${mode}-leg-live`, from: 'supervisor', to: agent, message: 'live-leg', epochMs: now - 2_000, ttl: 300_000, read: false }
    ], null, 2));

    const marked = mode === 'sync'
      ? checkAndMarkRead(agent, { meshDir, now })
      : await checkAndMarkReadAsync(agent, { meshDir, now });
    assert.deepStrictEqual(marked.map((m) => m.id), [liveEnv.id, `${mode}-leg-live`]);

    // Verify discrete suppressed files were not mutated to read: true
    const inboxDir = getInboxDir(agent, meshDir);
    for (const suppressedId of [expiredEnv.id, completedEnv.id]) {
      const f = fs.readdirSync(inboxDir).find((name) => name.includes(suppressedId));
      const disk = JSON.parse(fs.readFileSync(path.join(inboxDir, f), 'utf8'));
      assert.strictEqual(disk.read, false, `${mode}: suppressed discrete ${suppressedId} must remain read: false`);
      assert.strictEqual(disk.readAt, undefined, `${mode}: suppressed discrete ${suppressedId} must not get readAt`);
    }

    // Verify legacy suppressed entries were not mutated to read: true
    const legacyDisk = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.strictEqual(legacyDisk.find((m) => m.id === `${mode}-leg-expired`).read, false);
    assert.strictEqual(legacyDisk.find((m) => m.id === `${mode}-leg-acked`).read, false);
    assert.strictEqual(legacyDisk.find((m) => m.id === `${mode}-leg-live`).read, true);
  }
});

test('startFileMeshWatcher delivers legacy mesh/<agent>.json messages written after discrete messages populate seenIds', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-watch-legacy-');
  clearMeshCache();
  const agent = 'watch-mixed-agent';
  const now = Date.now();

  await writeMessage(agent, MessageEnvelope.create({
    sender: 'supervisor',
    recipient: agent,
    payload: { message: 'first-discrete-msg' },
    epochMs: now - 5_000,
    ttl: 300_000
  }), { meshDir });

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = origLog; });

  const ac = new AbortController();
  const watchPromise = startFileMeshWatcher(agent, { signal: ac.signal });
  t.after(async () => {
    ac.abort();
    await watchPromise;
  });

  await waitForCondition(() => logs.some((line) => line.includes('first-discrete-msg')), {
    timeoutMs: 4000,
    label: 'startFileMeshWatcher prints initial discrete message'
  });

  // Write a new legacy message while inbox/<agent> directory mtime stays unchanged
  const legacyFile = getInboxFile(agent, meshDir);
  fs.writeFileSync(legacyFile, JSON.stringify([
    {
      id: 'watch-legacy-2',
      from: 'supervisor',
      to: agent,
      message: 'second-legacy-msg',
      epochMs: Date.now(),
      ttl: 300_000,
      read: false
    }
  ], null, 2));

  await waitForCondition(() => logs.some((line) => line.includes('second-legacy-msg')), {
    timeoutMs: 4000,
    label: 'startFileMeshWatcher prints legacy message written after discrete message'
  });

  ac.abort();
  await watchPromise;
});


