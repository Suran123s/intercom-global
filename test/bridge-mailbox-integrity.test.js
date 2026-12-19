// test/bridge-mailbox-integrity.test.js - Session Mailbox Isolation & Dual-Mailbox Ack Tombstone Tests
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { writeMessage, readInbox, ackMessage } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const {
  getDualMailboxDirs,
  routeMessageToAntigravity,
  syncDualMailboxes,
  syncDualMailboxesSync,
  ackAntigravityMessage,
  loadTombstonesSync,
  pruneTombstoneMap,
  TOMBSTONE_FILE_NAME
} = require('../src/bridges/antigravity-bridge');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('session-bridge: two concurrent session bridges do not steal safeAgent messages', async (t) => {
  const { root, env } = withIsolatedMeshEnv(t, 'intercom-sbridge-iso-');
  const agent = 'shared-worker';
  const sessionA = 'sess-a';
  const sessionB = 'sess-b';
  const tagA = `${agent}-${sessionA}`;
  const tagB = `${agent}-${sessionB}`;

  const helperScript = path.join(root, 'echo_one.js');
  fs.writeFileSync(
    helperScript,
    [
      'const readline = require("readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const timer = setTimeout(() => process.exit(1), 8000);',
      'rl.on("line", (line) => {',
      '  console.log("GOT:" + line.trim());',
      '  clearTimeout(timer);',
      '  setTimeout(() => { rl.close(); process.exit(0); }, 150);',
      '});'
    ].join('\n')
  );

  // Queue a message for the base safeAgent mailbox BEFORE starting both session bridges
  const baseMsg = MessageEnvelope.create({
    sender: 'dispatcher',
    recipient: agent,
    type: 'task_dispatch',
    payload: { message: 'base-mailbox-only-task' }
  });
  await writeMessage(agent, baseMsg);

  const procA = spawn('node', [
    path.join(__dirname, '../src/bridges/session-bridge.js'),
    '--agent', agent,
    '--session', sessionA,
    '--',
    'node', helperScript
  ], { env });

  const procB = spawn('node', [
    path.join(__dirname, '../src/bridges/session-bridge.js'),
    '--agent', agent,
    '--session', sessionB,
    '--',
    'node', helperScript
  ], { env });

  t.after(() => {
    try { procA.kill('SIGTERM'); } catch {}
    try { procB.kill('SIGTERM'); } catch {}
  });

  let outA = '';
  let outB = '';
  let readyA = false;
  let readyB = false;
  let sentScoped = false;

  const maybeSendScoped = async () => {
    if (sentScoped || !readyA || !readyB) return;
    sentScoped = true;
    // Wait one poll cycle to verify neither bridge steals the base mailbox message
    await new Promise((r) => setTimeout(r, 1200));
    await writeMessage(tagA, MessageEnvelope.create({
      sender: 'dispatcher',
      recipient: tagA,
      type: 'task_dispatch',
      payload: { message: 'task-for-a' }
    }));
    await writeMessage(tagB, MessageEnvelope.create({
      sender: 'dispatcher',
      recipient: tagB,
      type: 'task_dispatch',
      payload: { message: 'task-for-b' }
    }));
  };

  procA.stdout.on('data', (d) => {
    outA += d.toString();
    if (!readyA && outA.includes('GLOBAL INTERCOM SESSION BRIDGE ACTIVE')) {
      readyA = true;
      maybeSendScoped();
    }
  });

  procB.stdout.on('data', (d) => {
    outB += d.toString();
    if (!readyB && outB.includes('GLOBAL INTERCOM SESSION BRIDGE ACTIVE')) {
      readyB = true;
      maybeSendScoped();
    }
  });

  const [codeA, codeB] = await Promise.all([
    new Promise((resolve, reject) => {
      procA.on('error', reject);
      procA.on('close', resolve);
    }),
    new Promise((resolve, reject) => {
      procB.on('error', reject);
      procB.on('close', resolve);
    })
  ]);

  assert.strictEqual(codeA, 0, `Bridge A exited with ${codeA}: ${outA}`);
  assert.strictEqual(codeB, 0, `Bridge B exited with ${codeB}: ${outB}`);
  assert.match(outA, /GOT:task-for-a/);
  assert.match(outB, /GOT:task-for-b/);
  assert.doesNotMatch(outA, /base-mailbox-only-task/, 'Session A must not steal safeAgent message');
  assert.doesNotMatch(outB, /base-mailbox-only-task/, 'Session B must not steal safeAgent message');

  // Verify the base safeAgent message is still intact and unread in safeAgent's discrete inbox
  const remainingBase = await readInbox(agent);
  assert.strictEqual(remainingBase.length, 1, 'safeAgent message must remain untouched');
  assert.strictEqual(remainingBase[0].id, baseMsg.id);
});

test('antigravity-bridge: acked messages stay deleted across 5 sync cycles (archive & tombstone)', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-tombstone-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const dirs = getDualMailboxDirs();
  assert.ok(dirs.length >= 2, 'Expected two distinct dual mailbox directories');
  const [globalDir, workspaceDir] = dirs;

  // 1. Route two messages to both mailboxes
  const msgArchived = await routeMessageToAntigravity({
    id: 'msg-acked-via-archive',
    sender: 'worker',
    message: 'ack me via mesh archive'
  });
  const msgTombstoned = await routeMessageToAntigravity({
    id: 'msg-acked-via-tombstone',
    sender: 'worker',
    message: 'ack me via tombstone'
  });
  const msgActive = await routeMessageToAntigravity({
    id: 'msg-still-active',
    sender: 'worker',
    message: 'keep me alive'
  });

  assert.strictEqual(msgArchived.success, true);
  assert.strictEqual(msgTombstoned.success, true);
  assert.strictEqual(msgActive.success, true);

  // 2. Ack msgArchived ONLY on globalDir via mesh.ackMessage (moves to <meshDir>/archive/<date>/antigravity/)
  //    workspaceDir still holds the stale copy!
  const acked = await ackMessage('antigravity', 'msg-acked-via-archive', { unlink: false, meshDir });
  assert.strictEqual(acked, true);

  // 3. Ack msgTombstoned via ackAntigravityMessage (archives + writes .acked.json)
  await ackAntigravityMessage('msg-acked-via-tombstone');

  // Simulate a stale copy of msg-acked-via-tombstone reappearing in workspaceDir before sync
  const stalePath = path.join(workspaceDir, `${Date.now()}_msg-acked-via-tombstone.json`);
  fs.writeFileSync(stalePath, JSON.stringify({ id: 'msg-acked-via-tombstone', payload: { message: 'stale' } }), 'utf8');

  // 4. Run 5 bidirectional sync cycles (mix of async and sync)
  for (let cycle = 1; cycle <= 5; cycle++) {
    if (cycle % 2 === 1) {
      await syncDualMailboxes();
    } else {
      syncDualMailboxesSync();
    }

    const gFiles = fs.readdirSync(globalDir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    const wFiles = fs.readdirSync(workspaceDir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));

    assert.ok(
      !gFiles.some((f) => f.includes('msg-acked-via-archive')),
      `Cycle ${cycle}: msg-acked-via-archive resurrected in globalDir`
    );
    assert.ok(
      !wFiles.some((f) => f.includes('msg-acked-via-archive')),
      `Cycle ${cycle}: msg-acked-via-archive stale copy survived in workspaceDir`
    );
    assert.ok(
      !gFiles.some((f) => f.includes('msg-acked-via-tombstone')),
      `Cycle ${cycle}: msg-acked-via-tombstone resurrected in globalDir`
    );
    assert.ok(
      !wFiles.some((f) => f.includes('msg-acked-via-tombstone')),
      `Cycle ${cycle}: msg-acked-via-tombstone stale copy survived in workspaceDir`
    );

    // Active message must remain present in both mailboxes
    assert.ok(gFiles.some((f) => f.includes('msg-still-active')), `Cycle ${cycle}: active message missing in globalDir`);
    assert.ok(wFiles.some((f) => f.includes('msg-still-active')), `Cycle ${cycle}: active message missing in workspaceDir`);
  }

  // Verify .acked.json tombstone log exists in both peers and contains both acked IDs
  assert.ok(fs.existsSync(path.join(globalDir, TOMBSTONE_FILE_NAME)));
  assert.ok(fs.existsSync(path.join(workspaceDir, TOMBSTONE_FILE_NAME)));
  const globalTombs = loadTombstonesSync(globalDir);
  const workspaceTombs = loadTombstonesSync(workspaceDir);
  assert.ok(globalTombs.has('msg-acked-via-archive'));
  assert.ok(globalTombs.has('msg-acked-via-tombstone'));
  assert.ok(workspaceTombs.has('msg-acked-via-archive'));
  assert.ok(workspaceTombs.has('msg-acked-via-tombstone'));
});

test('antigravity-bridge: tombstone map enforces TTL and max entry bounds', () => {
  const now = 1_700_000_000_000;
  const ttlMs = 1000;
  const maxEntries = 5;

  const map = new Map();
  map.set('expired-1', now - 2000);
  map.set('expired-2', now - 1001);
  for (let i = 1; i <= 8; i++) {
    map.set(`fresh-${i}`, now - (100 - i * 10));
  }

  pruneTombstoneMap(map, { now, ttlMs, maxEntries });

  assert.strictEqual(map.size, 5, 'Tombstone map must be bounded to maxEntries');
  assert.strictEqual(map.has('expired-1'), false);
  assert.strictEqual(map.has('expired-2'), false);
  // Oldest fresh entries (fresh-1..3) evicted, newest (fresh-4..8) retained
  assert.strictEqual(map.has('fresh-1'), false);
  assert.strictEqual(map.has('fresh-3'), false);
  assert.strictEqual(map.has('fresh-4'), true);
  assert.strictEqual(map.has('fresh-8'), true);
});
