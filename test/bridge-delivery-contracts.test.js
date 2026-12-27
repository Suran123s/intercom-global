// test/bridge-delivery-contracts.test.js - Regression tests for mesh ack tombstones, Pi scoping, and SessionBridge delivery contracts
const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const {
  writeMessage,
  readInbox,
  ackMessage,
  isMessageTombstoned,
  isMessageTombstonedSync,
  pruneAckTombstones,
  pruneAckTombstonesSync,
  recordAckTombstone,
  writeInbox
} = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const {
  syncDualMailboxes,
  syncDualMailboxesSync,
  getDualMailboxDirs
} = require('../src/bridges/antigravity-bridge');
const { PiIntercomClient } = require('../src/bridges/pi-intercom');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('Antigravity ackMessage records tombstone, cleans workspace mirror, and prevents sync resurrection', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-tombstone-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const dirs = getDualMailboxDirs();
  assert.strictEqual(dirs.length, 2, 'Expected both global and workspace Antigravity inbox dirs');
  const [globalDir, workspaceDir] = dirs;

  const env = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'do not resurrect me' }
  });
  await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: true });

  // Verify mirror exists in workspace
  const beforeGlobal = fs.readdirSync(globalDir).filter(f => f.endsWith('.json'));
  const beforeWorkspace = fs.readdirSync(workspaceDir).filter(f => f.endsWith('.json'));
  assert.strictEqual(beforeGlobal.length, 1);
  assert.strictEqual(beforeWorkspace.length, 1);

  // Acknowledge message
  const acked = await ackMessage('antigravity', env.id, { meshDir });
  assert.strictEqual(acked, true);
  assert.strictEqual(await isMessageTombstoned('antigravity', env.id, { meshDir }), true);
  assert.strictEqual(isMessageTombstonedSync('antigravity', env.id, { meshDir }), true);

  // Both global and workspace directories should now have zero copies
  assert.strictEqual(fs.readdirSync(globalDir).filter(f => f.endsWith('.json')).length, 0);
  assert.strictEqual(fs.readdirSync(workspaceDir).filter(f => f.endsWith('.json')).length, 0);

  // Simulate a stale local workspace copy reappearing before async sync
  const staleFile = `${Date.now()}_${env.id}.json`;
  fs.writeFileSync(path.join(workspaceDir, staleFile), JSON.stringify(env.toJSON(), null, 2), 'utf8');

  const asyncReport = await syncDualMailboxes({ meshDir });
  assert.strictEqual(asyncReport.copiedToGlobal, 0);
  assert.strictEqual(asyncReport.prunedTombstoned, 1);
  assert.strictEqual(fs.readdirSync(globalDir).filter(f => f.endsWith('.json')).length, 0);
  assert.strictEqual(fs.readdirSync(workspaceDir).filter(f => f.endsWith('.json')).length, 0);

  // Simulate a stale local workspace copy reappearing before sync variant
  fs.writeFileSync(path.join(workspaceDir, staleFile), JSON.stringify(env.toJSON(), null, 2), 'utf8');
  const syncReport = syncDualMailboxesSync({ meshDir });
  assert.strictEqual(syncReport.copiedToGlobal, 0);
  assert.strictEqual(syncReport.prunedTombstoned, 1);
  assert.strictEqual(fs.readdirSync(globalDir).filter(f => f.endsWith('.json')).length, 0);
  assert.strictEqual(fs.readdirSync(workspaceDir).filter(f => f.endsWith('.json')).length, 0);

  const afterInbox = await readInbox('antigravity', { meshDir });
  assert.strictEqual(afterInbox.length, 0);
});

test('Tombstone pruning removes expired entries and enforces maxEntries bound cleanly', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-tombstone-prune-');
  const t0 = 1_000_000;

  await recordAckTombstone('antigravity', 'old-msg-1', { meshDir, now: t0, ttlMs: 1000 });
  await recordAckTombstone('antigravity', 'fresh-msg-2', { meshDir, now: t0 + 800, ttlMs: 1000 });

  const pruneRes = await pruneAckTombstones('antigravity', { meshDir, now: t0 + 1200, ttlMs: 1000 });
  assert.strictEqual(pruneRes.prunedCount, 1);
  assert.strictEqual(pruneRes.remainingCount, 1);
  assert.strictEqual(isMessageTombstonedSync('antigravity', 'old-msg-1', { meshDir, now: t0 + 1200, ttlMs: 1000 }), false);
  assert.strictEqual(isMessageTombstonedSync('antigravity', 'fresh-msg-2', { meshDir, now: t0 + 1200, ttlMs: 1000 }), true);

  // Sync prune also removes newly expired entry
  const syncPrune = pruneAckTombstonesSync('antigravity', { meshDir, now: t0 + 2500, ttlMs: 1000 });
  assert.strictEqual(syncPrune.prunedCount, 1);
  assert.strictEqual(syncPrune.remainingCount, 0);

  // Max entries bound
  for (let i = 0; i < 5; i++) {
    await recordAckTombstone('antigravity', `bounded-${i}`, { meshDir, now: t0 + i * 10, ttlMs: 60_000, maxEntries: 3 });
  }
  const active = isMessageTombstonedSync('antigravity', 'bounded-4', { meshDir, now: t0 + 100, ttlMs: 60_000, maxEntries: 3 });
  const evicted = isMessageTombstonedSync('antigravity', 'bounded-0', { meshDir, now: t0 + 100, ttlMs: 60_000, maxEntries: 3 });
  assert.strictEqual(active, true);
  assert.strictEqual(evicted, false);
});

test('PiIntercomClient maintains activeSessions, scopes startMeshSyncLoop, and gates ack on writeFrame success', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-scope-');

  const client = new PiIntercomClient({
    name: 'antigravity',
    allowedPeers: ['pi-worker'],
    meshDir,
    logger: () => {}
  });
  t.after(() => client.disconnect());

  // 1. Track sessions across authenticated sessions, session_joined, session_left frames
  client.handleMessage(client._signFrame({
    type: 'sessions',
    sessions: [
      { id: client.sessionId, name: 'antigravity', model: 'bridge' },
      { id: 'pi-1', name: 'pi-worker', model: 'pi' }
    ]
  }));
  assert.strictEqual(client.activeSessions.length, 2);

  client.handleMessage(client._signFrame({
    type: 'session_joined',
    session: { id: 'pi-2', name: 'pi-helper', model: 'pi' }
  }));
  assert.strictEqual(client.activeSessions.length, 3);

  client.handleMessage(client._signFrame({
    type: 'session_left',
    sessionId: 'pi-2'
  }));
  assert.strictEqual(client.activeSessions.length, 2);
  assert.ok(!client.activeSessions.some(s => s.id === 'pi-2'));

  // 2. Write messages to both an active Pi peer and a non-Pi agent
  const piEnv = MessageEnvelope.create({
    sender: 'controller',
    recipient: 'pi-worker',
    type: 'task_dispatch',
    payload: { message: 'hello pi peer' }
  });
  const nonPiEnv = MessageEnvelope.create({
    sender: 'controller',
    recipient: 'claude-peer',
    type: 'task_dispatch',
    payload: { message: 'do not steal me' }
  });
  await writeMessage('pi-worker', piEnv, { meshDir });
  await writeMessage('claude-peer', nonPiEnv, { meshDir });

  // 3. When socket write fails (destroyed socket), sendMessage returns null and message stays unacked
  client.connected = true;
  client.socket = { destroyed: true, writable: false, write: () => { throw new Error('closed'); }, removeAllListeners: () => {}, destroy: () => {} };
  assert.strictEqual(client.sendMessage('pi-worker', 'test'), null);

  client.startMeshSyncLoop(20);
  await new Promise(r => setTimeout(r, 80));

  const piAfterFailedWrite = await readInbox('pi-worker', { meshDir });
  assert.strictEqual(piAfterFailedWrite.length, 1, 'Pi message must remain unacked when writeFrame returns false');

  // 4. Restore writable mock socket -> pi-worker is forwarded & acked, claude-peer is untouched
  const writtenFrames = [];
  client.socket = {
    destroyed: false,
    writable: true,
    write: (buf) => { writtenFrames.push(buf); return true; },
    removeAllListeners: () => {},
    destroy: () => {}
  };

  const deadline = Date.now() + 2000;
  let piAfterSuccess = await readInbox('pi-worker', { meshDir });
  while ((writtenFrames.length < 1 || piAfterSuccess.length > 0 || client.isSyncing) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
    piAfterSuccess = await readInbox('pi-worker', { meshDir });
  }
  client.disconnect();

  assert.ok(writtenFrames.length >= 1, 'Expected frame written for active Pi peer');
  assert.strictEqual(piAfterSuccess.length, 0, 'Pi message should be acked after confirmed socket write');

  const nonPiAfterSync = await readInbox('claude-peer', { meshDir });
  assert.strictEqual(nonPiAfterSync.length, 1, 'Non-Pi mailbox must never be drained by PiIntercomClient');
  assert.strictEqual(nonPiAfterSync[0].id, nonPiEnv.id);
});

test('SessionBridge delivers session-scoped discrete messages without SecurityError and retains unread messages when safeWriteStdin fails', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-contract-');
  const agent = 'bridge-agent';
  const session = 'sess42';
  const sessionTarget = `${agent}-${session}`;

  // Prepare:
  // 1) Session-scoped discrete mailbox message (bridge-agent-sess42)
  // 2) Agent-level discrete message targeted at this session via metadata.sessionId
  // 3) Agent-level discrete message targeted at a DIFFERENT session (must be skipped)
  const msgSessionBox = MessageEnvelope.create({
    sender: 'controller',
    recipient: sessionTarget,
    type: 'task_dispatch',
    payload: { message: 'session-box-task' }
  });
  const msgMetaMatch = MessageEnvelope.create({
    sender: 'master',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'meta-match-task' },
    metadata: { sessionId: session }
  });
  const msgOtherSession = MessageEnvelope.create({
    sender: 'master',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'other-session-task' },
    metadata: { sessionId: 'other99' }
  });

  await writeMessage(sessionTarget, msgSessionBox, { meshDir });
  await writeMessage(agent, msgMetaMatch, { meshDir });
  await writeMessage(agent, msgOtherSession, { meshDir });

  // Also write a legacy message to verify write-gated read mutation
  writeInbox(agent, [{ id: 'leg-1', from: 'master', to: agent, message: 'legacy-task', read: false }], { meshDir });

  const originalSpawn = childProcess.spawn;
  const writtenLines = [];
  let allowWrite = false;
  let fakeChild = null;

  childProcess.spawn = () => {
    fakeChild = new EventEmitter();
    fakeChild.stdin = {
      destroyed: false,
      get writable() { return allowWrite; },
      write: (chunk) => {
        if (!allowWrite) throw new Error('EPIPE');
        writtenLines.push(String(chunk));
        return true;
      },
      on: () => {}
    };
    fakeChild.kill = () => {};
    return fakeChild;
  };

  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge } = require('../src/bridges/session-bridge');

  const bridge = startSessionBridge(agent, session, 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
  t.after(() => bridge.stop());

  // Poll 1: stdin NOT writable -> nothing written, nothing acked; legacy-task migrated on access and remains unread
  await bridge.pollOnce();
  assert.strictEqual(writtenLines.length, 0);
  assert.strictEqual((await readInbox(sessionTarget, { meshDir })).length, 1);
  const unreadBefore = (await readInbox(agent, { meshDir })).filter(m => !m.read);
  assert.strictEqual(unreadBefore.length, 3);
  assert.ok(unreadBefore.some(m => m.id === 'leg-1' && m.read === false));
  assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}.json`)), false);

  // Poll 2: stdin writable -> session-box-task, meta-match-task, and legacy-task delivered & acked/read; other-session-task untouched
  allowWrite = true;
  await bridge.pollOnce();

  assert.deepStrictEqual(writtenLines, [
    'session-box-task\n',
    'meta-match-task\n',
    'legacy-task\n'
  ]);

  assert.strictEqual((await readInbox(sessionTarget, { meshDir })).length, 0);
  const remainingAgentDiscrete = (await readInbox(agent, { meshDir })).filter(m => !m.read);
  assert.strictEqual(remainingAgentDiscrete.length, 1);
  assert.strictEqual(remainingAgentDiscrete[0].id, msgOtherSession.id);
});

test('SessionBridge general legacy fallback enforces matchesSessionScope across metadata, #session tags, and unscoped messages', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-legacy-scope-');
  const agent = 'claude';

  // Seed a discrete message for another session so readInbox(agent) returns discrete
  // envelopes rather than falling back to mesh/<agent>.json, directly exercising
  // the general legacy fallback loop in runPollCycle().
  const discreteOther = MessageEnvelope.create({
    sender: 'master',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'discrete-other-session' },
    metadata: { sessionId: 's99' }
  });
  await writeMessage(agent, discreteOther, { meshDir });

  writeInbox(agent, [
    { id: 'leg-s2-sid', from: 'master', to: agent, message: 'secret-for-s2-sid', metadata: { sessionId: 's2' }, read: false },
    { id: 'leg-s2-target', from: 'master', to: agent, message: 'secret-for-s2-target', metadata: { targetSession: 's2' }, read: false },
    { id: 'leg-s2-to-tag', from: 'master', to: `${agent}#s2`, message: 'secret-for-s2-to-tag', read: false },
    { id: 'leg-s2-recipient-tag', from: 'master', to: agent, recipient: `${agent}#s2`, message: 'secret-for-s2-recipient-tag', read: false },
    { id: 'leg-invalid-sid', from: 'master', to: agent, message: 'invalid-session-meta', metadata: { sessionId: '///' }, read: false },
    { id: 'leg-s1-sid', from: 'master', to: agent, message: 'for-s1-sid', metadata: { sessionId: 's1' }, read: false },
    { id: 'leg-s1-target', from: 'master', to: agent, message: 'for-s1-target', metadata: { targetSession: 's1' }, read: false },
    { id: 'leg-s1-tag', from: 'master', to: `${agent}#s1`, message: 'for-s1-tag', read: false },
    { id: 'leg-unscoped', from: 'master', to: agent, message: 'unscoped-legacy', read: false },
    { id: 'leg-ws-sid', from: 'master', to: agent, message: 'whitespace-meta-legacy', metadata: { sessionId: '   ' }, read: false }
  ], { meshDir });

  const originalSpawn = childProcess.spawn;
  const writtenByBridge = [];

  childProcess.spawn = () => {
    const lines = [];
    writtenByBridge.push(lines);
    const fakeChild = new EventEmitter();
    fakeChild.stdin = {
      destroyed: false,
      writable: true,
      write: (chunk) => {
        lines.push(String(chunk));
        return true;
      },
      on: () => {}
    };
    fakeChild.kill = () => {};
    return fakeChild;
  };

  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge } = require('../src/bridges/session-bridge');

  // Bridge for claude#s1 polls: should deliver only s1-scoped and unscoped messages
  const bridgeS1 = startSessionBridge(agent, 's1', 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
  t.after(() => bridgeS1.stop());

  await bridgeS1.pollOnce();

  assert.deepStrictEqual(writtenByBridge[0], [
    'for-s1-sid\n',
    'for-s1-target\n',
    'for-s1-tag\n',
    'unscoped-legacy\n',
    'whitespace-meta-legacy\n'
  ]);

  assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}.json`)), false);
  const remainingAfterS1 = await readInbox(agent, { meshDir });
  const remainingIdsS1 = new Set(remainingAfterS1.filter(m => !m.read).map(m => m.id));
  assert.strictEqual(remainingIdsS1.has('leg-s2-sid'), true, 's2 metadata.sessionId must stay unread');
  assert.strictEqual(remainingIdsS1.has('leg-s2-target'), true, 's2 metadata.targetSession must stay unread');
  assert.strictEqual(remainingIdsS1.has('leg-s2-to-tag'), true, 's2 #session to tag must stay unread');
  assert.strictEqual(remainingIdsS1.has('leg-s2-recipient-tag'), true, 's2 #session recipient tag must stay unread');
  assert.strictEqual(remainingIdsS1.has('leg-invalid-sid'), true, 'invalid session metadata must fail closed and stay unread');
  assert.strictEqual(remainingIdsS1.has('leg-s1-sid'), false);
  assert.strictEqual(remainingIdsS1.has('leg-s1-target'), false);
  assert.strictEqual(remainingIdsS1.has('leg-s1-tag'), false);
  assert.strictEqual(remainingIdsS1.has('leg-unscoped'), false);
  assert.strictEqual(remainingIdsS1.has('leg-ws-sid'), false);

  bridgeS1.stop();

  // Bridge for claude#s2 polls: should now receive the s2-scoped messages left unread by s1
  const bridgeS2 = startSessionBridge(agent, 's2', 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
  t.after(() => bridgeS2.stop());

  await bridgeS2.pollOnce();

  assert.deepStrictEqual(writtenByBridge[1], [
    'secret-for-s2-sid\n',
    'secret-for-s2-target\n',
    'secret-for-s2-to-tag\n',
    'secret-for-s2-recipient-tag\n'
  ]);

  const remainingAfterS2 = await readInbox(agent, { meshDir });
  const remainingIdsS2 = new Set(remainingAfterS2.filter(m => !m.read).map(m => m.id));
  assert.strictEqual(remainingIdsS2.has('leg-s2-sid'), false);
  assert.strictEqual(remainingIdsS2.has('leg-s2-target'), false);
  assert.strictEqual(remainingIdsS2.has('leg-s2-to-tag'), false);
  assert.strictEqual(remainingIdsS2.has('leg-s2-recipient-tag'), false);
  assert.strictEqual(remainingIdsS2.has('leg-invalid-sid'), true, 'invalid session metadata must remain unread for s2 too');
});

test('SessionBridge isolates cross-session legacy inbox entries when no discrete inbox exists (Repro 5)', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sbridge-repro5-');
  const agent = 'claude';

  writeInbox(agent, [
    { id: 'repro5-s2', from: 'master', to: agent, message: 'secret-for-s2-only', metadata: { sessionId: 's2' }, read: false },
    { id: 'repro5-unscoped', from: 'master', to: agent, message: 'general-for-any', read: false }
  ], { meshDir });

  const originalSpawn = childProcess.spawn;
  const writtenLines = [];

  childProcess.spawn = () => {
    const fakeChild = new EventEmitter();
    fakeChild.stdin = {
      destroyed: false,
      writable: true,
      write: (chunk) => {
        writtenLines.push(String(chunk));
        return true;
      },
      on: () => {}
    };
    fakeChild.kill = () => {};
    return fakeChild;
  };

  t.after(() => {
    childProcess.spawn = originalSpawn;
    process.stdin.pause();
  });

  delete require.cache[require.resolve('../src/bridges/session-bridge')];
  const { startSessionBridge } = require('../src/bridges/session-bridge');

  const bridgeS1 = startSessionBridge(agent, 's1', 'node', ['-v'], {
    meshDir,
    pollIntervalMs: 60000,
    allowedCommands: ['node']
  });
  t.after(() => bridgeS1.stop());

  await bridgeS1.pollOnce();

  assert.deepStrictEqual(writtenLines, ['general-for-any\n']);
  assert.strictEqual(fs.existsSync(path.join(meshDir, `${agent}.json`)), false);
  const remaining = await readInbox(agent, { meshDir });
  assert.strictEqual(remaining.length, 1);
  assert.strictEqual(remaining[0].id, 'repro5-s2');
  assert.strictEqual(remaining[0].read, false);
});

