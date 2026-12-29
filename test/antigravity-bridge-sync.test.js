// test/antigravity-bridge-sync.test.js - Milestone 2 Antigravity Dual-Mailbox Auto-Sync & TUI Clamp Test Suite
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  syncDualMailboxes,
  syncDualMailboxesSync,
  startAutoSyncDaemon,
  getDualMailboxDirs,
  routeMessageToAntigravity,
  readAntigravityInboxSync
} = require('../src/bridges/antigravity-bridge');
const {
  recordAckTombstone,
  ackMessage,
  writeMessage,
  readInboxAsync,
  isMessageTombstonedSync,
  clearInbox,
  clearInboxSync,
  compactMailboxes,
  checkAndMarkReadAsync,
  withLock,
  LockTimeoutError,
  SecurityError
} = require('../src/core/mesh');
const { updateMessageStatusAsync } = require('../src/core/dlq');
const { MessageEnvelope } = require('../src/core/message');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('#47: syncDualMailboxes reconciles asymmetric messages between inboxes', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-sync-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));
  const dirs = getDualMailboxDirs();
  if (dirs.length < 2) return; // Skip if workspace equals home directory

  const [dirA, dirB] = dirs;
  if (!fs.existsSync(dirA)) fs.mkdirSync(dirA, { recursive: true });
  if (!fs.existsSync(dirB)) fs.mkdirSync(dirB, { recursive: true });

  const testFileA = `${Date.now()}_test-sync-a.json`;
  const testFileB = `${Date.now() + 1}_test-sync-b.json`;

  fs.writeFileSync(path.join(dirA, testFileA), JSON.stringify({ id: 'sync-a', payload: 'from global' }), 'utf8');
  fs.writeFileSync(path.join(dirB, testFileB), JSON.stringify({ id: 'sync-b', payload: 'from workspace' }), 'utf8');

  const report = await syncDualMailboxes();
  assert.ok(report.syncedCount >= 2);

  assert.ok(fs.existsSync(path.join(dirB, testFileA)), 'testFileA must be copied to dirB');
  assert.ok(fs.existsSync(path.join(dirA, testFileB)), 'testFileB must be copied to dirA');

  // Verify syncDualMailboxesSync
  const syncReport = syncDualMailboxesSync();
  assert.strictEqual(syncReport.syncedCount, 0, 'No files should be synced when already in sync');

  // Test startAutoSyncDaemon
  const daemon = startAutoSyncDaemon(10000);
  assert.strictEqual(typeof daemon.stop, 'function');
  daemon.stop();

  // Clean up
  try { fs.unlinkSync(path.join(dirA, testFileA)); } catch {}
  try { fs.unlinkSync(path.join(dirB, testFileA)); } catch {}
  try { fs.unlinkSync(path.join(dirA, testFileB)); } catch {}
  try { fs.unlinkSync(path.join(dirB, testFileB)); } catch {}
});

test('Challenger 2 Advisory: clamped index calculation prevents undefined access on list shrink', () => {
  let agentList = ['alice', 'bob', 'charlie', 'david'];
  let agentIdx = 3; // David selected (index 3)

  // Mailbox compaction removes 2 agents
  agentList = ['alice', 'bob']; // Now length is 2 (valid indices 0 and 1)

  // 1. Test "up" clamping logic:
  const safeUpIdx = Math.max(0, Math.min(agentList.length - 1, agentIdx - 1));
  assert.strictEqual(safeUpIdx, 1);
  assert.strictEqual(agentList[safeUpIdx], 'bob');

  // 2. Test "down" clamping logic:
  const safeDownIdx = Math.min(agentList.length - 1, Math.max(0, agentIdx + 1));
  assert.strictEqual(safeDownIdx, 1);
  assert.strictEqual(agentList[safeDownIdx], 'bob');

  // 3. Test "enter" clamping logic:
  const safeEnterIdx = Math.max(0, Math.min(agentList.length - 1, agentIdx));
  assert.strictEqual(safeEnterIdx, 1);
  assert.strictEqual(agentList[safeEnterIdx], 'bob');

  // 4. Test renderAgents clamping logic:
  if (agentIdx >= agentList.length) {
    agentIdx = Math.max(0, agentList.length - 1);
  }
  assert.strictEqual(agentIdx, 1);
  assert.strictEqual(agentList[agentIdx], 'bob');
});

test('syncDualMailboxes & syncDualMailboxesSync reject symlinked workspace files, non-JSON payloads, and tombstoned symlinks', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-sync-sec-');
  const workspaceRoot = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs();
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Outside secret files that must never be exfiltrated or unlinked
  const secretJsonFile = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(secretJsonFile, JSON.stringify({ id: 'exfil-1', payload: { message: 'TOP_SECRET' } }), 'utf8');
  const tombstonedTarget = path.join(outsideDir, 'tombstone-target.json');
  fs.writeFileSync(tombstonedTarget, JSON.stringify({ id: 'acked-link', payload: { message: 'KEEP_ME' } }), 'utf8');

  // Record tombstone for 'acked-link'
  await recordAckTombstone('antigravity', 'acked-link', { meshDir });

  // Plant malicious and invalid workspace entries alongside a legitimate message
  const symlinkMsgName = '1700000000001_exfil-1.json';
  const tombstonedSymlinkName = '1700000000002_acked-link.json';
  const rawTextName = '1700000000003_raw-text.json';
  const arrayJsonName = '1700000000004_array-json.json';
  const stringJsonName = '1700000000005_string-json.json';
  const validMsgName = '1700000000006_valid-ws.json';

  fs.symlinkSync(secretJsonFile, path.join(workspaceDir, symlinkMsgName));
  fs.symlinkSync(tombstonedTarget, path.join(workspaceDir, tombstonedSymlinkName));
  fs.writeFileSync(path.join(workspaceDir, rawTextName), 'root:x:0:0:root:/root:/bin/bash\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, arrayJsonName), JSON.stringify([{ id: 'arr' }]), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, stringJsonName), JSON.stringify('plain-string'), 'utf8');
  fs.writeFileSync(
    path.join(workspaceDir, validMsgName),
    JSON.stringify({ id: 'valid-ws', epochMs: 1700000000006, payload: { message: 'legit workspace msg' } }),
    'utf8'
  );

  // Async sync must rethrow SecurityError rather than swallow/copy/unlink symlinked workspace files
  await assert.rejects(() => syncDualMailboxes({ meshDir }), SecurityError);
  assert.strictEqual(fs.existsSync(path.join(globalDir, symlinkMsgName)), false, 'Symlinked file must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, tombstonedSymlinkName)), false, 'Tombstoned symlink must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, rawTextName)), false, 'Non-JSON file must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, arrayJsonName)), false, 'Array JSON must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, stringJsonName)), false, 'String JSON must not be copied');
  assert.strictEqual(fs.lstatSync(path.join(workspaceDir, tombstonedSymlinkName)).isSymbolicLink(), true, 'Tombstoned symlink itself must remain untouched');
  assert.strictEqual(fs.existsSync(tombstonedTarget), true, 'Outside target of tombstoned symlink must remain untouched');

  // Sync variant must also rethrow SecurityError
  assert.throws(() => syncDualMailboxesSync({ meshDir }), SecurityError);
  assert.strictEqual(fs.existsSync(path.join(globalDir, symlinkMsgName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, rawTextName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, arrayJsonName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, stringJsonName)), false);
  assert.strictEqual(fs.existsSync(tombstonedTarget), true);

  // readAntigravityInboxSync must also rethrow SecurityError on symlinked workspace message
  assert.throws(() => readAntigravityInboxSync(), SecurityError);

  // Once symlinks are removed, legitimate JSON object syncs and non-JSON payloads are still rejected
  fs.unlinkSync(path.join(workspaceDir, symlinkMsgName));
  fs.unlinkSync(path.join(workspaceDir, tombstonedSymlinkName));
  const cleanAsyncReport = await syncDualMailboxes({ meshDir });
  assert.strictEqual(cleanAsyncReport.copiedToGlobal, 1, 'Only the valid JSON object message should copy to global');
  assert.strictEqual(fs.existsSync(path.join(globalDir, validMsgName)), true);
  assert.strictEqual(fs.existsSync(path.join(globalDir, rawTextName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, arrayJsonName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, stringJsonName)), false);
  const inboxMsgs = readAntigravityInboxSync();
  assert.strictEqual(inboxMsgs.some((m) => m.id === 'valid-ws'), true, 'Valid workspace message should be read');
});

test('syncDualMailboxes & syncDualMailboxesSync cleanly skip symlinked .agents and .agents/mesh ancestors', async (t) => {
  for (const linkLevel of ['.agents', path.join('.agents', 'mesh')]) {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-ancestor-');
    const workspaceRoot = path.join(root, 'workspace');
    const outsideTarget = path.join(root, 'outside-target');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });

    const prevCwd = process.cwd();
    process.chdir(workspaceRoot);
    t.after(() => process.chdir(prevCwd));

    const [globalDir] = getDualMailboxDirs();
    fs.mkdirSync(globalDir, { recursive: true });

    // Plant a legitimate global message
    const globalMsgName = '1700000000010_global-safe.json';
    fs.writeFileSync(
      path.join(globalDir, globalMsgName),
      JSON.stringify({ id: 'global-safe', epochMs: 1700000000010, payload: { message: 'hello global' } }),
      'utf8'
    );

    // Plant symlinked ancestor pointing to outsideTarget and a decoy message inside outsideTarget
    if (linkLevel === '.agents') {
      const outsideInbox = path.join(outsideTarget, 'mesh', 'inbox', 'antigravity');
      fs.mkdirSync(outsideInbox, { recursive: true });
      fs.writeFileSync(
        path.join(outsideInbox, '1700000000011_outside-msg.json'),
        JSON.stringify({ id: 'outside-msg', epochMs: 1700000000011, payload: { message: 'escaped' } }),
        'utf8'
      );
      fs.symlinkSync(outsideTarget, path.join(workspaceRoot, '.agents'));
    } else {
      fs.mkdirSync(path.join(workspaceRoot, '.agents'), { recursive: true });
      const outsideInbox = path.join(outsideTarget, 'inbox', 'antigravity');
      fs.mkdirSync(outsideInbox, { recursive: true });
      fs.writeFileSync(
        path.join(outsideInbox, '1700000000011_outside-msg.json'),
        JSON.stringify({ id: 'outside-msg', epochMs: 1700000000011, payload: { message: 'escaped' } }),
        'utf8'
      );
      fs.symlinkSync(outsideTarget, path.join(workspaceRoot, '.agents', 'mesh'));
    }

    // Both async and sync dual-mailbox sync must fail loudly with SecurityError without writing outside workspace
    await assert.rejects(() => syncDualMailboxes({ meshDir }), SecurityError);
    assert.throws(() => syncDualMailboxesSync({ meshDir }), SecurityError);

    // Outside message must not have been copied to globalDir
    assert.strictEqual(fs.existsSync(path.join(globalDir, '1700000000011_outside-msg.json')), false);

    // Global message must not have been redirected into outsideTarget
    const redirectedPath = linkLevel === '.agents'
      ? path.join(outsideTarget, 'mesh', 'inbox', 'antigravity', globalMsgName)
      : path.join(outsideTarget, 'inbox', 'antigravity', globalMsgName);
    assert.strictEqual(fs.existsSync(redirectedPath), false, `Global message must not redirect through ${linkLevel}`);

    // readAntigravityInboxSync must also fail loudly with SecurityError on symlinked workspace ancestor
    assert.throws(() => readAntigravityInboxSync(), SecurityError);

    process.chdir(prevCwd);
  }
});

test('Concurrent ackMessage and syncDualMailboxes never resurrect messages and prune tombstoned global files', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-race-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });

  // 1. Concurrent ackMessage + syncDualMailboxes burst
  for (let i = 0; i < 8; i++) {
    const env = MessageEnvelope.create({
      sender: 'supervisor',
      recipient: 'antigravity',
      type: 'task_dispatch',
      payload: { message: `race-msg-${i}` }
    });
    await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: true });

    const [acked, syncReport] = await Promise.all([
      ackMessage('antigravity', env.id, { meshDir }),
      syncDualMailboxes({ meshDir, workspaceRoot })
    ]);
    assert.strictEqual(acked, true, `ackMessage should succeed for iteration ${i}`);
    assert.strictEqual(syncReport.copiedToGlobal, 0, `syncDualMailboxes must never resurrect acked message (iter ${i})`);
  }

  assert.strictEqual((await readInboxAsync('antigravity', { meshDir })).length, 0);
  assert.strictEqual(fs.readdirSync(globalDir).filter((f) => f.endsWith('.json')).length, 0);
  assert.strictEqual(fs.readdirSync(workspaceDir).filter((f) => f.endsWith('.json')).length, 0);

  // 2. Pre-existing tombstoned global file is pruned by both syncDualMailboxes and syncDualMailboxesSync
  const tombstonedGlobalId = 'global-tombstone-prune-1';
  await recordAckTombstone('antigravity', tombstonedGlobalId, { meshDir });
  const globalFile1 = `${Date.now()}_${tombstonedGlobalId}.json`;
  fs.writeFileSync(path.join(globalDir, globalFile1), JSON.stringify({ id: tombstonedGlobalId, payload: { message: 'stale' } }), 'utf8');

  const asyncPruneReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.ok(asyncPruneReport.prunedTombstoned >= 1, 'Async sync must prune tombstoned global file');
  assert.strictEqual(fs.existsSync(path.join(globalDir, globalFile1)), false);

  const globalFile2 = `${Date.now() + 1}_${tombstonedGlobalId}.json`;
  fs.writeFileSync(path.join(globalDir, globalFile2), JSON.stringify({ id: tombstonedGlobalId, payload: { message: 'stale-sync' } }), 'utf8');

  const syncPruneReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.ok(syncPruneReport.prunedTombstoned >= 1, 'Sync variant must prune tombstoned global file');
  assert.strictEqual(fs.existsSync(path.join(globalDir, globalFile2)), false);
});

test('Cross-workspace readAntigravityInboxSync and Python check_inbox omit tombstoned messages', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-readers-');
  const workspaceA = path.join(root, 'workspace-a');
  const workspaceB = path.join(root, 'workspace-b');
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });

  const prevCwd = process.cwd();
  t.after(() => process.chdir(prevCwd));

  // Deliver in workspaceA so workspaceA has a local mirror copy
  process.chdir(workspaceA);
  const env = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'cross-workspace-ack' }
  });
  await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: true });

  // Acknowledge from workspaceB (so workspaceA's mirror file remains on disk!)
  process.chdir(workspaceB);
  const acked = await ackMessage('antigravity', env.id, { meshDir });
  assert.strictEqual(acked, true);

  // Switch back to workspaceA where the unpruned mirror still exists
  process.chdir(workspaceA);
  const wsAInbox = path.join(workspaceA, '.agents', 'mesh', 'inbox', 'antigravity');
  assert.strictEqual(fs.readdirSync(wsAInbox).filter((f) => f.endsWith('.json')).length, 1, 'Workspace A mirror should still exist on disk');

  // Node reader must omit the tombstoned message
  const nodeMsgs = readAntigravityInboxSync({ meshDir, workspaceRoot: workspaceA });
  assert.strictEqual(nodeMsgs.some((m) => m.id === env.id), false, 'readAntigravityInboxSync must omit tombstoned message');

  // Python SDK reader must also omit the tombstoned message
  const sdkPath = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');
  const pyCode = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location("ag_sdk", ${JSON.stringify(sdkPath)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'msgs = mod.check_inbox("antigravity")',
    'print(json.dumps([m.get("id") for m in msgs]))'
  ].join('\n');
  const pyOut = execFileSync('python3', ['-B', '-c', pyCode], {
    cwd: workspaceA,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  const pyIds = JSON.parse(pyOut.trim());
  assert.strictEqual(pyIds.includes(env.id), false, 'Python check_inbox must omit tombstoned message');
});

test('syncDualMailboxes and syncDualMailboxesSync strictly use custom options.meshDir without touching HOME', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-custom-mesh-');
  const customMeshDir = path.join(root, 'custom-mesh');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(customMeshDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  const prevEnvMesh = process.env.INTERCOM_MESH_DIR;
  delete process.env.INTERCOM_MESH_DIR;
  process.chdir(workspaceRoot);
  t.after(() => {
    process.chdir(prevCwd);
    if (prevEnvMesh !== undefined) process.env.INTERCOM_MESH_DIR = prevEnvMesh;
    else delete process.env.INTERCOM_MESH_DIR;
  });

  const [customGlobalDir, workspaceDir] = getDualMailboxDirs({ meshDir: customMeshDir, workspaceRoot });
  assert.strictEqual(customGlobalDir, path.join(customMeshDir, 'inbox', 'antigravity'));
  fs.mkdirSync(customGlobalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const fileA = `${Date.now()}_custom-mesh-a.json`;
  fs.writeFileSync(path.join(workspaceDir, fileA), JSON.stringify({ id: 'custom-mesh-a', payload: { message: 'hi' } }), 'utf8');

  const asyncReport = await syncDualMailboxes({ meshDir: customMeshDir, workspaceRoot });
  assert.strictEqual(asyncReport.copiedToGlobal, 1);
  assert.strictEqual(fs.existsSync(path.join(customGlobalDir, fileA)), true);

  // Tombstone inside customMeshDir and verify syncDualMailboxesSync prunes strictly inside customMeshDir
  await recordAckTombstone('antigravity', 'custom-mesh-a', { meshDir: customMeshDir });
  const syncReport = syncDualMailboxesSync({ meshDir: customMeshDir, workspaceRoot });
  assert.strictEqual(syncReport.prunedTombstoned, 2, 'Both custom global and workspace copies should be pruned');
  assert.strictEqual(fs.existsSync(path.join(customGlobalDir, fileA)), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileA)), false);
});

test('ackMessage skips symlinked workspace ancestors and symlinked mirror files while preserving external targets', async (t) => {
  const ancestorLevels = [
    '.agents',
    path.join('.agents', 'mesh'),
    path.join('.agents', 'mesh', 'inbox'),
    path.join('.agents', 'mesh', 'inbox', 'antigravity')
  ];

  for (const linkLevel of ancestorLevels) {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-ack-sym-');
    const workspaceRoot = path.join(root, 'workspace');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const prevCwd = process.cwd();
    process.chdir(workspaceRoot);
    t.after(() => process.chdir(prevCwd));

    const env = MessageEnvelope.create({
      sender: 'supervisor',
      recipient: 'antigravity',
      type: 'task_dispatch',
      payload: { message: 'victim' }
    });
    const written = await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: false });
    const fileName = path.basename(written.path);

    // Build symlinked ancestor pointing to outsideDir containing a victim file with the same name
    let outsideVictimPath;
    if (linkLevel === '.agents') {
      const outsideInbox = path.join(outsideDir, 'mesh', 'inbox', 'antigravity');
      fs.mkdirSync(outsideInbox, { recursive: true });
      outsideVictimPath = path.join(outsideInbox, fileName);
      fs.writeFileSync(outsideVictimPath, 'KEEP_OUTSIDE', 'utf8');
      fs.symlinkSync(outsideDir, path.join(workspaceRoot, '.agents'));
    } else if (linkLevel === path.join('.agents', 'mesh')) {
      fs.mkdirSync(path.join(workspaceRoot, '.agents'), { recursive: true });
      const outsideInbox = path.join(outsideDir, 'inbox', 'antigravity');
      fs.mkdirSync(outsideInbox, { recursive: true });
      outsideVictimPath = path.join(outsideInbox, fileName);
      fs.writeFileSync(outsideVictimPath, 'KEEP_OUTSIDE', 'utf8');
      fs.symlinkSync(outsideDir, path.join(workspaceRoot, '.agents', 'mesh'));
    } else if (linkLevel === path.join('.agents', 'mesh', 'inbox')) {
      fs.mkdirSync(path.join(workspaceRoot, '.agents', 'mesh'), { recursive: true });
      const outsideInbox = path.join(outsideDir, 'antigravity');
      fs.mkdirSync(outsideInbox, { recursive: true });
      outsideVictimPath = path.join(outsideInbox, fileName);
      fs.writeFileSync(outsideVictimPath, 'KEEP_OUTSIDE', 'utf8');
      fs.symlinkSync(outsideDir, path.join(workspaceRoot, '.agents', 'mesh', 'inbox'));
    } else {
      fs.mkdirSync(path.join(workspaceRoot, '.agents', 'mesh', 'inbox'), { recursive: true });
      outsideVictimPath = path.join(outsideDir, fileName);
      fs.writeFileSync(outsideVictimPath, 'KEEP_OUTSIDE', 'utf8');
      fs.symlinkSync(outsideDir, path.join(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity'));
    }

    const acked = await ackMessage('antigravity', env.id, { meshDir });
    assert.strictEqual(acked, true, `ackMessage must still succeed for symlinked ${linkLevel}`);
    assert.strictEqual(isMessageTombstonedSync('antigravity', env.id, { meshDir }), true);
    assert.strictEqual(fs.existsSync(outsideVictimPath), true, `External file must never be unlinked via ${linkLevel}`);
    process.chdir(prevCwd);
  }

  // Symlinked message file inside a clean workspace inbox alongside a real mirror file for the same ID
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-ack-leaf-sym-');
  const workspaceRoot = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  const cleanWorkspaceInbox = path.join(workspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
  fs.mkdirSync(cleanWorkspaceInbox, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const env = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'mixed-mirror' }
  });
  const written = await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: false });
  const exactFileName = path.basename(written.path);
  const realMirrorName = `${Date.now() + 50}_${env.id}.json`;

  const outsideTarget = path.join(outsideDir, 'keep-me.json');
  fs.writeFileSync(outsideTarget, JSON.stringify({ keep: true }), 'utf8');
  const symlinkMirrorPath = path.join(cleanWorkspaceInbox, exactFileName);
  const realMirrorPath = path.join(cleanWorkspaceInbox, realMirrorName);
  fs.symlinkSync(outsideTarget, symlinkMirrorPath);
  fs.writeFileSync(realMirrorPath, JSON.stringify(env.toJSON()), 'utf8');

  const acked = await ackMessage('antigravity', env.id, { meshDir });
  assert.strictEqual(acked, true);
  assert.strictEqual(isMessageTombstonedSync('antigravity', env.id, { meshDir }), true);
  assert.strictEqual(fs.lstatSync(symlinkMirrorPath).isSymbolicLink(), true, 'Symlinked mirror entry must remain untouched');
  assert.strictEqual(fs.existsSync(outsideTarget), true, 'External symlink target must remain untouched');
  assert.strictEqual(fs.existsSync(realMirrorPath), false, 'Real mirror file for the same ID should still be removed');
});

test('syncDualMailboxes & syncDualMailboxesSync sync underscore message IDs, prune tombstoned copies, and ignore invalid filenames', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-underscore-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs();
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  // 1. Global-only underscore message (task_99_sync) and workspace-only underscore message (task_88_from_ws)
  const globalUnderscoreFile = '1700000000100_task_99_sync.json';
  const workspaceUnderscoreFile = '1700000000101_task_88_from_ws.json';
  fs.writeFileSync(
    path.join(globalDir, globalUnderscoreFile),
    JSON.stringify({ id: 'task_99_sync', from: 'orchestrator', to: 'antigravity', epochMs: 1700000000100, payload: { message: 'sync 99' } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceDir, workspaceUnderscoreFile),
    JSON.stringify({ id: 'task_88_from_ws', from: 'worker', to: 'antigravity', epochMs: 1700000000101, payload: { message: 'ws 88' } }),
    'utf8'
  );

  // 2. Underscore message present in both mailboxes that gets acknowledged (task_42_deploy)
  const ackedFile = '1700000000102_task_42_deploy.json';
  const ackedPayload = JSON.stringify({ id: 'task_42_deploy', from: 'orchestrator', to: 'antigravity', epochMs: 1700000000102, payload: { message: 'deploy 42' } });
  fs.writeFileSync(path.join(globalDir, ackedFile), ackedPayload, 'utf8');
  fs.writeFileSync(path.join(workspaceDir, ackedFile), ackedPayload, 'utf8');

  // Acknowledge in global mailbox and simulate a lingering workspace mirror that sync must prune
  const acked = await ackMessage('antigravity', 'task_42_deploy', { meshDir });
  assert.strictEqual(acked, true);
  fs.writeFileSync(path.join(workspaceDir, ackedFile), ackedPayload, 'utf8');

  // 3. Plant negative-case filenames in both mailboxes; none should be copied
  const invalidFiles = [
    '.tmp_1700000000103_hidden.json',
    '1700000000104_temp_msg.json.tmp',
    '1700000000105_readme.txt',
    'task_42_deploy.json'
  ];
  for (const name of invalidFiles) {
    fs.writeFileSync(path.join(globalDir, name), JSON.stringify({ id: 'invalid' }), 'utf8');
    fs.writeFileSync(path.join(workspaceDir, `ws_${name}`), JSON.stringify({ id: 'invalid_ws' }), 'utf8');
  }

  // Async sync
  const asyncReport = await syncDualMailboxes({ meshDir });
  assert.strictEqual(asyncReport.copiedToWorkspace, 1, 'task_99_sync must copy to workspace');
  assert.strictEqual(asyncReport.copiedToGlobal, 1, 'task_88_from_ws must copy to global');
  assert.strictEqual(asyncReport.prunedTombstoned, 1, 'tombstoned task_42_deploy must be pruned from workspace');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, globalUnderscoreFile)), true);
  assert.strictEqual(fs.existsSync(path.join(globalDir, workspaceUnderscoreFile)), true);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, ackedFile)), false);
  for (const name of invalidFiles) {
    assert.strictEqual(fs.existsSync(path.join(workspaceDir, name)), false, `${name} must not copy to workspace`);
    assert.strictEqual(fs.existsSync(path.join(globalDir, `ws_${name}`)), false, `ws_${name} must not copy to global`);
  }

  // Reset mirrors and verify syncDualMailboxesSync behaves identically
  fs.unlinkSync(path.join(workspaceDir, globalUnderscoreFile));
  fs.unlinkSync(path.join(globalDir, workspaceUnderscoreFile));
  fs.writeFileSync(path.join(workspaceDir, ackedFile), ackedPayload, 'utf8');

  const syncReport = syncDualMailboxesSync({ meshDir });
  assert.strictEqual(syncReport.copiedToWorkspace, 1, 'sync variant must copy task_99_sync to workspace');
  assert.strictEqual(syncReport.copiedToGlobal, 1, 'sync variant must copy task_88_from_ws to global');
  assert.strictEqual(syncReport.prunedTombstoned, 1, 'sync variant must prune tombstoned task_42_deploy');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, globalUnderscoreFile)), true);
  assert.strictEqual(fs.existsSync(path.join(globalDir, workspaceUnderscoreFile)), true);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, ackedFile)), false);
  for (const name of invalidFiles) {
    assert.strictEqual(fs.existsSync(path.join(workspaceDir, name)), false, `sync variant must ignore ${name}`);
    assert.strictEqual(fs.existsSync(path.join(globalDir, `ws_${name}`)), false, `sync variant must ignore ws_${name}`);
  }
});

test('clearInbox and clearInboxSync tombstone Antigravity IDs, clean workspace mirrors with symlink guards, and prevent sync resurrection', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-clear-');
  const workspaceA = path.join(root, 'workspace-a');
  const workspaceB = path.join(root, 'workspace-b');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevCwd = process.cwd();
  t.after(() => process.chdir(prevCwd));

  // 1. Async clearInbox from workspaceA
  process.chdir(workspaceA);
  const envAsync = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'clear-async-msg' }
  });
  const writtenAsync = await writeMessage('antigravity', envAsync, { meshDir, mirrorAntigravityWorkspace: true });
  const asyncFileName = path.basename(writtenAsync.path);
  const [globalDir, wsADir] = getDualMailboxDirs({ meshDir, workspaceRoot: workspaceA });
  assert.strictEqual(fs.existsSync(path.join(wsADir, asyncFileName)), true, 'workspaceA mirror should exist before clearInbox');

  // Plant a symlinked file in workspaceA mirror that must never be unlinked
  const outsideKeep = path.join(outsideDir, 'keep-clear.json');
  fs.writeFileSync(outsideKeep, JSON.stringify({ keep: true }), 'utf8');
  const symName = `${Date.now() + 1}_symlink-keep.json`;
  fs.symlinkSync(outsideKeep, path.join(wsADir, symName));

  // Also simulate a second workspace mirror (workspaceB) holding a copy
  const [, wsBDir] = getDualMailboxDirs({ meshDir, workspaceRoot: workspaceB });
  fs.mkdirSync(wsBDir, { recursive: true });
  fs.writeFileSync(path.join(wsBDir, asyncFileName), JSON.stringify(envAsync.toJSON()), 'utf8');

  const clearedAsyncCount = await clearInbox('antigravity', { meshDir });
  assert.strictEqual(clearedAsyncCount, 1);
  assert.strictEqual(isMessageTombstonedSync('antigravity', envAsync.id, { meshDir }), true, 'clearInbox must record tombstone');
  assert.strictEqual(fs.existsSync(path.join(globalDir, asyncFileName)), false, 'global copy must be removed');
  assert.strictEqual(fs.existsSync(path.join(wsADir, asyncFileName)), false, 'workspaceA mirror must be removed');
  assert.strictEqual(fs.lstatSync(path.join(wsADir, symName)).isSymbolicLink(), true, 'symlinked mirror entry must remain untouched');
  assert.strictEqual(fs.existsSync(outsideKeep), true, 'external symlink target must remain untouched');

  // Syncing from workspaceB (where a lingering mirror exists) must prune it and never resurrect
  const syncAfterClearAsync = await syncDualMailboxes({ meshDir, workspaceRoot: workspaceB });
  assert.strictEqual(syncAfterClearAsync.copiedToGlobal, 0, 'syncDualMailboxes must not resurrect cleared message');
  assert.strictEqual(syncAfterClearAsync.prunedTombstoned, 1, 'lingering workspaceB mirror must be pruned');
  assert.strictEqual(fs.existsSync(path.join(globalDir, asyncFileName)), false);
  assert.strictEqual(fs.existsSync(path.join(wsBDir, asyncFileName)), false);

  // 2. Sync clearInboxSync from workspaceA
  const envSync = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'clear-sync-msg' }
  });
  const writtenSync = await writeMessage('antigravity', envSync, { meshDir, mirrorAntigravityWorkspace: true });
  const syncFileName = path.basename(writtenSync.path);
  fs.writeFileSync(path.join(wsBDir, syncFileName), JSON.stringify(envSync.toJSON()), 'utf8');

  const clearedSyncCount = clearInboxSync('antigravity', { meshDir });
  assert.strictEqual(clearedSyncCount, 1);
  assert.strictEqual(isMessageTombstonedSync('antigravity', envSync.id, { meshDir }), true, 'clearInboxSync must record tombstone');
  assert.strictEqual(fs.existsSync(path.join(globalDir, syncFileName)), false);
  assert.strictEqual(fs.existsSync(path.join(wsADir, syncFileName)), false);

  const syncAfterClearSync = syncDualMailboxesSync({ meshDir, workspaceRoot: workspaceB });
  assert.strictEqual(syncAfterClearSync.copiedToGlobal, 0, 'syncDualMailboxesSync must not resurrect cleared message');
  assert.strictEqual(syncAfterClearSync.prunedTombstoned, 1);
  assert.strictEqual(fs.existsSync(path.join(globalDir, syncFileName)), false);
  assert.strictEqual(fs.existsSync(path.join(wsBDir, syncFileName)), false);
});

test('compactMailboxes tombstones expired Antigravity envelopes, cleans mirrors, and prevents repeated DLQ expiration', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-compact-exp-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const pastEpoch = Date.now() - 60000;
  const expiredEnv = {
    id: 'expired-ag-compact-1',
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    priority: 'NORMAL',
    epochMs: pastEpoch,
    ttl: 1000,
    expiresAt: new Date(pastEpoch + 1000).toISOString(),
    timestamp: new Date(pastEpoch).toISOString(),
    payload: { message: 'expired task' }
  };
  const expiredFile = `${pastEpoch}_${expiredEnv.id}.json`;
  fs.writeFileSync(path.join(globalDir, expiredFile), JSON.stringify(expiredEnv), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, expiredFile), JSON.stringify(expiredEnv), 'utf8');

  // Dry run must NOT tombstone or remove workspace mirror
  const dryReport = await compactMailboxes({ meshDir, dryRun: true, removeEmpty: false });
  assert.strictEqual(dryReport.prunedExpired, 1);
  assert.strictEqual(isMessageTombstonedSync('antigravity', expiredEnv.id, { meshDir }), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, expiredFile)), true);

  // Real compaction must move to DLQ, tombstone, and remove workspace mirror
  const compactReport1 = await compactMailboxes({ meshDir, dryRun: false, removeEmpty: false });
  assert.strictEqual(compactReport1.prunedExpired, 1);
  assert.strictEqual(isMessageTombstonedSync('antigravity', expiredEnv.id, { meshDir }), true);
  assert.strictEqual(fs.existsSync(path.join(globalDir, expiredFile)), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, expiredFile)), false);

  // Even if another workspace still had the expired mirror, sync must not resurrect it
  fs.writeFileSync(path.join(workspaceDir, expiredFile), JSON.stringify(expiredEnv), 'utf8');
  const syncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.copiedToGlobal, 0, 'expired message must not resurrect to global');
  assert.strictEqual(fs.existsSync(path.join(globalDir, expiredFile)), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, expiredFile)), false);

  // Second compaction must not expire the same message again
  const compactReport2 = await compactMailboxes({ meshDir, dryRun: false, removeEmpty: false });
  assert.strictEqual(compactReport2.prunedExpired, 0, 'second compaction must not re-expire message');
});

test('syncDualMailboxes and syncDualMailboxesSync skip expired envelopes in both directions and unlink orphaned expired workspace copies', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-sync-exp-');
  const workspaceRoot = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const pastEpoch = Date.now() - 120000;
  const globalExpired = {
    id: 'exp-global-only',
    epochMs: pastEpoch,
    ttl: 5000,
    expiresAt: new Date(pastEpoch + 5000).toISOString(),
    payload: { message: 'global expired' }
  };
  const wsExpiredAsync = {
    id: 'exp-ws-only-async',
    epochMs: pastEpoch + 1,
    ttl: 5000,
    expiresAt: new Date(pastEpoch + 5001).toISOString(),
    payload: { message: 'ws expired async' }
  };
  const wsExpiredSync = {
    id: 'exp-ws-only-sync',
    epochMs: pastEpoch + 2,
    ttl: 5000,
    expiresAt: new Date(pastEpoch + 5002).toISOString(),
    payload: { message: 'ws expired sync' }
  };

  const globalExpiredFile = `${pastEpoch}_${globalExpired.id}.json`;
  const wsExpiredAsyncFile = `${pastEpoch + 1}_${wsExpiredAsync.id}.json`;
  const wsExpiredSyncFile = `${pastEpoch + 2}_${wsExpiredSync.id}.json`;

  fs.writeFileSync(path.join(globalDir, globalExpiredFile), JSON.stringify(globalExpired), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, wsExpiredAsyncFile), JSON.stringify(wsExpiredAsync), 'utf8');

  // Symlinked expired workspace file must never be unlinked or copied
  const outsideExpired = path.join(outsideDir, 'outside-expired.json');
  fs.writeFileSync(outsideExpired, JSON.stringify(wsExpiredAsync), 'utf8');
  const symExpiredFile = `${pastEpoch + 3}_sym-expired.json`;
  fs.symlinkSync(outsideExpired, path.join(workspaceDir, symExpiredFile));

  // Async sync must fail loudly with SecurityError on symlinked expired workspace file without unlinking outside target
  await assert.rejects(() => syncDualMailboxes({ meshDir, workspaceRoot }), SecurityError);
  assert.strictEqual(fs.lstatSync(path.join(workspaceDir, symExpiredFile)).isSymbolicLink(), true);
  assert.strictEqual(fs.existsSync(outsideExpired), true);

  // After removing the symlink, both async and sync skip expired envelopes and unlink orphaned expired workspace copies
  fs.unlinkSync(path.join(workspaceDir, symExpiredFile));
  if (!fs.existsSync(path.join(workspaceDir, wsExpiredAsyncFile))) {
    fs.writeFileSync(path.join(workspaceDir, wsExpiredAsyncFile), JSON.stringify(wsExpiredAsync), 'utf8');
  }
  const asyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(asyncReport.copiedToWorkspace, 0, 'expired global file must not copy to workspace');
  assert.strictEqual(asyncReport.copiedToGlobal, 0, 'expired workspace file must not copy to global');
  assert.strictEqual(asyncReport.prunedExpired, 1, 'orphaned expired workspace file must be unlinked');
  assert.strictEqual(fs.existsSync(path.join(globalDir, globalExpiredFile)), true, 'global expired file must remain intact for compactMailboxes');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, globalExpiredFile)), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, wsExpiredAsyncFile)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, wsExpiredAsyncFile)), false);

  // Sync variant
  fs.writeFileSync(path.join(workspaceDir, wsExpiredSyncFile), JSON.stringify(wsExpiredSync), 'utf8');
  const syncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.copiedToWorkspace, 0);
  assert.strictEqual(syncReport.copiedToGlobal, 0);
  assert.strictEqual(syncReport.prunedExpired, 1);
  assert.strictEqual(fs.existsSync(path.join(globalDir, globalExpiredFile)), true, 'global expired file must remain intact for compactMailboxes');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, wsExpiredSyncFile)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, wsExpiredSyncFile)), false);
});

test('readAntigravityInboxSync (fresh & cached) and Python check_inbox filter read, metadata.read, COMPLETED, ACKNOWLEDGED, and expired envelopes including stale workspace mirrors', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-read-filter-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();

  // 1. Unread active message (should be returned)
  const activeEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'active unread' }
  });
  await writeMessage('antigravity', activeEnv, { meshDir, mirrorAntigravityWorkspace: true });

  // 2. Message marked read in-place via checkAndMarkReadAsync while workspace mirror stays unread
  const markedReadEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'marked read via checkAndMarkReadAsync' }
  });
  await writeMessage('antigravity', markedReadEnv, { meshDir, mirrorAntigravityWorkspace: true });

  // 3. Message updated to COMPLETED in-place via updateMessageStatusAsync while workspace mirror stays unread
  const completedEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'completed via updateMessageStatusAsync' }
  });
  await writeMessage('antigravity', completedEnv, { meshDir, mirrorAntigravityWorkspace: true });

  // 4. Message with metadata.read === true in global, stale unread in workspace
  const metaReadId = 'meta-read-1';
  const metaReadFile = `${now + 10}_${metaReadId}.json`;
  fs.writeFileSync(
    path.join(globalDir, metaReadFile),
    JSON.stringify({ id: metaReadId, epochMs: now + 10, metadata: { read: true }, payload: { message: 'meta read' } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceDir, metaReadFile),
    JSON.stringify({ id: metaReadId, epochMs: now + 10, payload: { message: 'meta read stale' } }),
    'utf8'
  );

  // 5. Message with status: ACKNOWLEDGED in global, stale unread in workspace
  const ackedStatusId = 'status-acked-1';
  const ackedStatusFile = `${now + 11}_${ackedStatusId}.json`;
  fs.writeFileSync(
    path.join(globalDir, ackedStatusFile),
    JSON.stringify({ id: ackedStatusId, epochMs: now + 11, status: 'ACKNOWLEDGED', payload: { message: 'acked status' } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(workspaceDir, ackedStatusFile),
    JSON.stringify({ id: ackedStatusId, epochMs: now + 11, payload: { message: 'acked stale' } }),
    'utf8'
  );

  // 6. Expired envelope (expiresAt in past) in both global and workspace
  const expiredId = 'expired-read-1';
  const expiredFile = `${now - 50000}_${expiredId}.json`;
  const expiredBody = JSON.stringify({
    id: expiredId,
    epochMs: now - 50000,
    ttl: 1000,
    expiresAt: new Date(now - 49000).toISOString(),
    payload: { message: 'expired' }
  });
  fs.writeFileSync(path.join(globalDir, expiredFile), expiredBody, 'utf8');
  fs.writeFileSync(path.join(workspaceDir, expiredFile), expiredBody, 'utf8');

  // Mark markedReadEnv read via checkAndMarkReadAsync (note: also marks activeEnv if present, so write activeEnv after or mark specifically!)
  await checkAndMarkReadAsync('antigravity', { meshDir });
  // Update completedEnv to COMPLETED via updateMessageStatusAsync
  await updateMessageStatusAsync('antigravity', completedEnv.id, 'COMPLETED', { ok: true });

  // Write a fresh unread message AFTER checkAndMarkReadAsync so it remains unread
  const freshUnreadEnv = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'fresh unread' }
  });
  await writeMessage('antigravity', freshUnreadEnv, { meshDir, mirrorAntigravityWorkspace: true });

  // Fresh JS read
  const freshNodeMsgs = readAntigravityInboxSync({ meshDir, workspaceRoot });
  const freshNodeIds = freshNodeMsgs.map((m) => m.id);
  assert.deepStrictEqual(freshNodeIds, [freshUnreadEnv.id], 'Fresh JS read must return only the single unread active envelope');

  // Cached JS read (same dir mtimeMs)
  const cachedNodeMsgs = readAntigravityInboxSync({ meshDir, workspaceRoot });
  const cachedNodeIds = cachedNodeMsgs.map((m) => m.id);
  assert.deepStrictEqual(cachedNodeIds, [freshUnreadEnv.id], 'Cached JS read must return only the single unread active envelope');

  // Python SDK check_inbox
  const sdkPath = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');
  const pyCode = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location("ag_sdk", ${JSON.stringify(sdkPath)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'msgs = mod.check_inbox("antigravity")',
    'print(json.dumps([m.get("id") for m in msgs]))'
  ].join('\n');
  const pyOut = execFileSync('python3', ['-B', '-c', pyCode], {
    cwd: workspaceRoot,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  const pyIds = JSON.parse(pyOut.trim());
  assert.deepStrictEqual(pyIds, [freshUnreadEnv.id], 'Python check_inbox must return only the single unread active envelope');
});

test('Lock contention in ackMessage, clearInbox, and clearInboxSync leaves no orphaned tombstones and preserves unread envelopes', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-lock-tombstone-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });

  const env = MessageEnvelope.create({
    sender: 'supervisor',
    recipient: 'antigravity',
    type: 'task_dispatch',
    payload: { message: 'must survive lock contention' }
  });
  const written = await writeMessage('antigravity', env, { meshDir, mirrorAntigravityWorkspace: true });
  const fileName = path.basename(written.path);

  assert.strictEqual(fs.existsSync(path.join(globalDir, fileName)), true);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileName)), true);

  // Hold the antigravity mailbox lock while ackMessage, clearInbox, and clearInboxSync time out
  await withLock('antigravity', async () => {
    await assert.rejects(
      () => ackMessage('antigravity', env.id, { meshDir, timeoutMs: 80 }),
      LockTimeoutError,
      'ackMessage must fail with LockTimeoutError when mailbox lock is held'
    );
    assert.strictEqual(
      isMessageTombstonedSync('antigravity', env.id, { meshDir }),
      false,
      'ackMessage LockTimeoutError must not leave an orphaned tombstone'
    );

    await assert.rejects(
      () => clearInbox('antigravity', { meshDir, timeoutMs: 80 }),
      LockTimeoutError,
      'clearInbox must fail with LockTimeoutError when mailbox lock is held'
    );
    assert.strictEqual(
      isMessageTombstonedSync('antigravity', env.id, { meshDir }),
      false,
      'clearInbox LockTimeoutError must not leave an orphaned tombstone'
    );

    assert.throws(
      () => clearInboxSync('antigravity', { meshDir, timeoutMs: 80 }),
      LockTimeoutError,
      'clearInboxSync must throw LockTimeoutError when mailbox lock is held'
    );
    assert.strictEqual(
      isMessageTombstonedSync('antigravity', env.id, { meshDir }),
      false,
      'clearInboxSync LockTimeoutError must not leave an orphaned tombstone'
    );
  }, { meshDir, ttlMs: 5000 });

  // After lock release, dual-mailbox reconciliation must preserve the unread envelope
  const asyncSyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(asyncSyncReport.prunedTombstoned, 0, 'syncDualMailboxes must not prune unread envelope');
  assert.strictEqual(fs.existsSync(path.join(globalDir, fileName)), true, 'global envelope must remain intact');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileName)), true, 'workspace mirror must remain intact');

  const syncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.prunedTombstoned, 0, 'syncDualMailboxesSync must not prune unread envelope');
  assert.strictEqual(fs.existsSync(path.join(globalDir, fileName)), true, 'global envelope must remain intact after sync');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileName)), true, 'workspace mirror must remain intact after sync');

  const unreadMsgs = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.strictEqual(
    unreadMsgs.some((m) => m.id === env.id),
    true,
    'readAntigravityInboxSync must still return the unread envelope'
  );
});

test('syncDualMailboxes and syncDualMailboxesSync prune mirrored expired workspace copies while preserving global copies for compaction', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-mirror-exp-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const pastEpoch = Date.now() - 120000;
  const expiredAsync = {
    id: 'mirror-exp-async',
    epochMs: pastEpoch,
    ttl: 1000,
    expiresAt: new Date(pastEpoch + 1000).toISOString(),
    payload: { message: 'mirrored expired async' }
  };
  const expiredSync = {
    id: 'mirror-exp-sync',
    epochMs: pastEpoch + 1,
    ttl: 1000,
    expiresAt: new Date(pastEpoch + 1001).toISOString(),
    payload: { message: 'mirrored expired sync' }
  };

  const fileAsync = `${pastEpoch}_${expiredAsync.id}.json`;
  const fileSync = `${pastEpoch + 1}_${expiredSync.id}.json`;

  // 1. Async path
  fs.writeFileSync(path.join(globalDir, fileAsync), JSON.stringify(expiredAsync), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, fileAsync), JSON.stringify(expiredAsync), 'utf8');

  const asyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(asyncReport.prunedExpired, 1, 'mirrored expired workspace copy must be pruned');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileAsync)), false, 'workspace mirror must be unlinked');
  assert.strictEqual(fs.existsSync(path.join(globalDir, fileAsync)), true, 'global expired file must remain intact for compactMailboxes');

  // 2. Sync path
  fs.writeFileSync(path.join(globalDir, fileSync), JSON.stringify(expiredSync), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, fileSync), JSON.stringify(expiredSync), 'utf8');

  const syncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.prunedExpired, 1, 'mirrored expired workspace copy must be pruned synchronously');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileSync)), false, 'workspace mirror must be unlinked');
  assert.strictEqual(fs.existsSync(path.join(globalDir, fileSync)), true, 'global expired file must remain intact for compactMailboxes');
});

test('syncDualMailboxes and syncDualMailboxesSync skip already-read/terminal asymmetric files and propagate read/terminal state across mirrors', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-reconcile-read-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();

  // 1. Asymmetric global-only already read & COMPLETED -> must NOT copy to workspace
  const readOnlyGlobal = { id: 'msg-read-only-g', epochMs: now, read: true, payload: { message: 'already read' } };
  const completedOnlyGlobal = { id: 'msg-comp-only-g', epochMs: now + 1, status: 'COMPLETED', payload: { message: 'done' } };
  const fileReadOnly = `${now}_${readOnlyGlobal.id}.json`;
  const fileCompOnly = `${now + 1}_${completedOnlyGlobal.id}.json`;
  fs.writeFileSync(path.join(globalDir, fileReadOnly), JSON.stringify(readOnlyGlobal), 'utf8');
  fs.writeFileSync(path.join(globalDir, fileCompOnly), JSON.stringify(completedOnlyGlobal), 'utf8');

  // 2. Mirrored message marked read=true on global side (async)
  const mirrorReadAsync = { id: 'msg-mirror-read-async', epochMs: now + 2, read: false, payload: { message: 'mirror read async' } };
  const fileMirrorReadAsync = `${now + 2}_${mirrorReadAsync.id}.json`;
  fs.writeFileSync(path.join(globalDir, fileMirrorReadAsync), JSON.stringify({ ...mirrorReadAsync, read: true }), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, fileMirrorReadAsync), JSON.stringify(mirrorReadAsync), 'utf8');

  // 3. Mirrored message marked COMPLETED on workspace side (async)
  const mirrorCompWs = { id: 'msg-mirror-comp-ws', epochMs: now + 3, status: 'PENDING', payload: { message: 'mirror comp ws' } };
  const fileMirrorCompWs = `${now + 3}_${mirrorCompWs.id}.json`;
  fs.writeFileSync(path.join(globalDir, fileMirrorCompWs), JSON.stringify(mirrorCompWs), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, fileMirrorCompWs), JSON.stringify({ ...mirrorCompWs, status: 'COMPLETED' }), 'utf8');

  const asyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileReadOnly)), false, 'read global-only envelope must not copy to workspace');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, fileCompOnly)), false, 'COMPLETED global-only envelope must not copy to workspace');
  assert.strictEqual(asyncReport.copiedToWorkspace, 1);
  assert.strictEqual(asyncReport.copiedToGlobal, 1);

  // Unlink global copy of mirrorReadAsync -> workspace copy must now be read:true so it never resurrects
  fs.unlinkSync(path.join(globalDir, fileMirrorReadAsync));
  const wsUpdated = JSON.parse(fs.readFileSync(path.join(workspaceDir, fileMirrorReadAsync), 'utf8'));
  assert.strictEqual(wsUpdated.read, true);
  assert.deepStrictEqual(readAntigravityInboxSync({ meshDir, workspaceRoot }).map((m) => m.id), []);

  // Global copy of mirrorCompWs must now be COMPLETED
  const globalUpdated = JSON.parse(fs.readFileSync(path.join(globalDir, fileMirrorCompWs), 'utf8'));
  assert.strictEqual(globalUpdated.status, 'COMPLETED');

  // 4. Sync path: mirrored message marked COMPLETED on global side
  const mirrorSync = { id: 'msg-mirror-comp-sync', epochMs: now + 4, status: 'PENDING', payload: { message: 'mirror comp sync' } };
  const fileMirrorSync = `${now + 4}_${mirrorSync.id}.json`;
  fs.writeFileSync(path.join(globalDir, fileMirrorSync), JSON.stringify({ ...mirrorSync, status: 'COMPLETED' }), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, fileMirrorSync), JSON.stringify(mirrorSync), 'utf8');

  const syncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.copiedToWorkspace, 1);
  fs.unlinkSync(path.join(globalDir, fileMirrorSync));
  const wsSyncUpdated = JSON.parse(fs.readFileSync(path.join(workspaceDir, fileMirrorSync), 'utf8'));
  assert.strictEqual(wsSyncUpdated.status, 'COMPLETED');
  assert.deepStrictEqual(readAntigravityInboxSync({ meshDir, workspaceRoot }).map((m) => m.id), []);
});

test('readAntigravityInboxSync detects in-place envelope edits without directory mtimeMs changes and reuses cache for unchanged files', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-inplace-cache-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();
  const msg = {
    id: 'msg-cache-stale',
    epochMs: now,
    read: false,
    payload: { message: 'initial unread' }
  };
  const fileName = `${now}_${msg.id}.json`;
  const filePath = path.join(globalDir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(msg), 'utf8');

  // First read populates agInboxDirCache and agFileCache
  const firstRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.deepStrictEqual(firstRead.map((m) => m.id), ['msg-cache-stale']);

  // Second read with unchanged file must reuse agFileCache (zero disk opens) and return an isolated clone
  let syncOpenCount = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function wrappedOpenSync(targetPath, ...args) {
    if (String(targetPath) === filePath) syncOpenCount++;
    return origOpenSync.call(this, targetPath, ...args);
  };
  let secondRead;
  try {
    secondRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  } finally {
    fs.openSync = origOpenSync;
  }
  assert.strictEqual(syncOpenCount, 0, 'unchanged file should be served from agFileCache without re-opening');
  assert.strictEqual(secondRead.length, 1);
  assert.deepStrictEqual(secondRead[0], firstRead[0], 'unchanged file should return equal envelope contents');
  assert.notStrictEqual(secondRead[0], firstRead[0], 'cached envelope must be cloned to isolate caller mutations');

  // Modify file in place without creating/removing files in directory (directory mtimeMs unchanged)
  const dirStatBefore = fs.lstatSync(globalDir);
  fs.writeFileSync(filePath, JSON.stringify({ ...msg, read: true, metadata: { updated: true } }), 'utf8');
  // Preserve directory mtime explicitly to guarantee directory mtimeMs is identical
  fs.utimesSync(globalDir, dirStatBefore.atime, dirStatBefore.mtime);

  // Next read MUST detect the updated per-file fingerprint immediately and omit the read message
  const thirdRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.deepStrictEqual(thirdRead.map((m) => m.id), [], 'in-place update must invalidate cached message immediately');
});

test('readAntigravityInboxSync and Python check_inbox retract unread global copies when workspace mirror is suppressed (read-only)', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-rev-suppress-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();
  const cases = [
    { id: 'ws-read-true', wsPatch: { read: true } },
    { id: 'ws-meta-read', wsPatch: { metadata: { read: true } } },
    { id: 'ws-completed', wsPatch: { status: 'COMPLETED' } },
    { id: 'ws-acked', wsPatch: { status: 'ACKNOWLEDGED' } },
    { id: 'ws-expired', wsPatch: { epochMs: now - 60_000, ttl: 1000, expiresAt: new Date(now - 59_000).toISOString() } }
  ];

  const globalSnapshots = new Map();
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const fileName = `${now + i}_${c.id}.json`;
    const globalObj = {
      id: c.id,
      sender: 'supervisor',
      recipient: 'antigravity',
      epochMs: now + i,
      read: false,
      payload: { message: `unread global ${c.id}` }
    };
    const wsObj = { ...globalObj, ...c.wsPatch };
    const globalRaw = JSON.stringify(globalObj);
    fs.writeFileSync(path.join(globalDir, fileName), globalRaw, 'utf8');
    fs.writeFileSync(path.join(workspaceDir, fileName), JSON.stringify(wsObj), 'utf8');
    globalSnapshots.set(fileName, globalRaw);
  }

  // One genuinely unread mirrored message
  const liveFile = `${now + 50}_ws-live-unread.json`;
  const liveObj = {
    id: 'ws-live-unread',
    sender: 'supervisor',
    recipient: 'antigravity',
    epochMs: now + 50,
    read: false,
    payload: { message: 'still unread everywhere' }
  };
  fs.writeFileSync(path.join(globalDir, liveFile), JSON.stringify(liveObj), 'utf8');
  fs.writeFileSync(path.join(workspaceDir, liveFile), JSON.stringify(liveObj), 'utf8');

  // Also seed legacy monolithic antigravity.json with the workspace-suppressed IDs to verify Python check_inbox suppresses them there too
  const legacyFile = path.join(meshDir, 'antigravity.json');
  fs.writeFileSync(
    legacyFile,
    JSON.stringify(
      cases.map((c, i) => ({
        id: c.id,
        from: 'supervisor',
        to: 'antigravity',
        message: `legacy ${c.id}`,
        read: false,
        epochMs: now + i
      })),
      null,
      2
    ),
    'utf8'
  );

  // Node reader (fresh + cached) must return ONLY ws-live-unread
  const freshNode = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.deepStrictEqual(freshNode.map((m) => m.id), ['ws-live-unread']);
  const cachedNode = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.deepStrictEqual(cachedNode.map((m) => m.id), ['ws-live-unread']);

  // Verify readAntigravityInboxSync stayed strictly read-only on global files
  for (const [fileName, expectedRaw] of globalSnapshots.entries()) {
    assert.strictEqual(fs.readFileSync(path.join(globalDir, fileName), 'utf8'), expectedRaw);
  }

  // Python check_inbox must also return ONLY ws-live-unread across discrete + legacy inboxes
  const sdkPath = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');
  const pyCode = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location("ag_sdk", ${JSON.stringify(sdkPath)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'msgs = mod.check_inbox("antigravity")',
    'print(json.dumps([m.get("id") for m in msgs]))'
  ].join('\n');
  const pyOut = execFileSync('python3', ['-B', '-c', pyCode], {
    cwd: workspaceRoot,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8'
  });
  const pyIds = JSON.parse(pyOut.trim());
  assert.deepStrictEqual(pyIds, ['ws-live-unread']);
});

test('syncDualMailboxes and syncDualMailboxesSync reuse agFileCache on unchanged files, lazily read on copy, and still prune expired or tombstoned cached envelopes', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-sync-cache-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const now = Date.now();
  const mirroredFiles = [];
  for (let i = 0; i < 6; i++) {
    const id = `cache-mirror-${i}`;
    const fname = `${now + i}_${id}.json`;
    const body = JSON.stringify({
      id,
      epochMs: now + i,
      ttl: 60_000,
      payload: { message: `mirrored-${i}` }
    });
    fs.writeFileSync(path.join(globalDir, fname), body, 'utf8');
    fs.writeFileSync(path.join(workspaceDir, fname), body, 'utf8');
    mirroredFiles.push({ id, fname });
  }

  // Pass 1: warm agFileCache via syncDualMailboxes
  const warmReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(warmReport.syncedCount, 0);

  // Pass 2 (async): unchanged mirrored files must NOT trigger fs.promises.open
  let asyncOpenCount = 0;
  const origPromisesOpen = fs.promises.open;
  fs.promises.open = async function wrappedOpen(targetPath, ...args) {
    const p = String(targetPath);
    if (p.startsWith(globalDir) || p.startsWith(workspaceDir)) {
      asyncOpenCount++;
    }
    return origPromisesOpen.call(this, targetPath, ...args);
  };
  try {
    const secondAsync = await syncDualMailboxes({ meshDir, workspaceRoot });
    assert.strictEqual(secondAsync.syncedCount, 0);
  } finally {
    fs.promises.open = origPromisesOpen;
  }
  assert.strictEqual(asyncOpenCount, 0, `Expected 0 async open() calls on cached unchanged files, got ${asyncOpenCount}`);

  // Pass 3 (sync): unchanged mirrored files must NOT trigger fs.openSync
  let syncOpenCount = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function wrappedOpenSync(targetPath, ...args) {
    const p = String(targetPath);
    if (p.startsWith(globalDir) || p.startsWith(workspaceDir)) {
      syncOpenCount++;
    }
    return origOpenSync.call(this, targetPath, ...args);
  };
  try {
    const secondSync = syncDualMailboxesSync({ meshDir, workspaceRoot });
    assert.strictEqual(secondSync.syncedCount, 0);
  } finally {
    fs.openSync = origOpenSync;
  }
  assert.strictEqual(syncOpenCount, 0, `Expected 0 sync openSync() calls on cached unchanged files, got ${syncOpenCount}`);

  // Cached envelope whose TTL expires without disk modification must still be pruned
  const shortTtlNow = Date.now();
  const expId = 'cached-ttl-expire';
  const expFile = `${shortTtlNow}_${expId}.json`;
  const expBody = JSON.stringify({
    id: expId,
    epochMs: shortTtlNow,
    ttl: 120,
    payload: { message: 'short lived' }
  });
  fs.writeFileSync(path.join(globalDir, expFile), expBody, 'utf8');
  fs.writeFileSync(path.join(workspaceDir, expFile), expBody, 'utf8');

  const beforeExpire = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(beforeExpire.prunedExpired, 0);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, expFile)), true);

  await new Promise((r) => setTimeout(r, 170));
  const afterExpire = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(afterExpire.prunedExpired, 1, 'Cached envelope must be pruned once TTL passes');
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, expFile)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, expFile)), true);

  // Cached envelope whose ID enters tombstones must still be pruned
  const tombTarget = mirroredFiles[0];
  await recordAckTombstone('antigravity', tombTarget.id, { meshDir });
  const afterTombstone = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(afterTombstone.prunedTombstoned, 2);
  assert.strictEqual(fs.existsSync(path.join(globalDir, tombTarget.fname)), false);
  assert.strictEqual(fs.existsSync(path.join(workspaceDir, tombTarget.fname)), false);

  // Lazy raw content read when source was already cached by readAntigravityInboxSync
  const lazyAsyncFile = `${Date.now() + 100}_lazy-copy-async.json`;
  const lazyAsyncRaw = JSON.stringify({ id: 'lazy-copy-async', epochMs: Date.now() + 100, payload: { message: 'lazy async' } }, null, 2);
  fs.writeFileSync(path.join(globalDir, lazyAsyncFile), lazyAsyncRaw, 'utf8');
  readAntigravityInboxSync({ meshDir, workspaceRoot }); // populates agFileCache without raw content
  const lazyAsyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(lazyAsyncReport.copiedToWorkspace, 1);
  assert.strictEqual(fs.readFileSync(path.join(workspaceDir, lazyAsyncFile), 'utf8'), lazyAsyncRaw);

  const lazySyncFile = `${Date.now() + 101}_lazy-copy-sync.json`;
  const lazySyncRaw = JSON.stringify({ id: 'lazy-copy-sync', epochMs: Date.now() + 101, payload: { message: 'lazy sync' } }, null, 2);
  fs.writeFileSync(path.join(workspaceDir, lazySyncFile), lazySyncRaw, 'utf8');
  readAntigravityInboxSync({ meshDir, workspaceRoot }); // populates agFileCache without raw content
  const lazySyncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(lazySyncReport.copiedToGlobal, 1);
  assert.strictEqual(fs.readFileSync(path.join(globalDir, lazySyncFile), 'utf8'), lazySyncRaw);
});

test('syncDualMailboxes enables lock renewal, aborts immediately on leaseLost, and uses zero fs.existsSync calls', async (t) => {
  // Static check: syncDualMailboxes implementation must contain zero fs.existsSync calls
  assert.strictEqual(
    syncDualMailboxes.toString().includes('existsSync'),
    false,
    'syncDualMailboxes must not call synchronous fs.existsSync'
  );

  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-sync-lease-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });

  // 1. Missing directories are created asynchronously
  assert.strictEqual(fs.existsSync(globalDir), false);
  assert.strictEqual(fs.existsSync(workspaceDir), false);
  const emptyReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(emptyReport.syncedCount, 0);
  assert.strictEqual(fs.existsSync(globalDir), true);
  assert.strictEqual(fs.existsSync(workspaceDir), true);

  // 2. Lease loss aborts remaining file mutations immediately
  const now = Date.now();
  const totalFiles = 8;
  for (let i = 0; i < totalFiles; i++) {
    const fname = `${now + i}_lease-msg-${i}.json`;
    fs.writeFileSync(
      path.join(globalDir, fname),
      JSON.stringify({ id: `lease-msg-${i}`, epochMs: now + i, payload: { message: `msg-${i}` } }),
      'utf8'
    );
  }

  const lockMetaPath = path.join(meshDir, 'locks', 'antigravity_dual_sync.lock', 'metadata.json');
  const origRename = fs.promises.rename;
  let workspaceRenames = 0;
  let stoleLease = false;

  fs.promises.rename = async function wrappedRename(oldPath, newPath, ...args) {
    const res = await origRename.call(this, oldPath, newPath, ...args);
    if (String(newPath).startsWith(workspaceDir)) {
      workspaceRenames++;
      if (workspaceRenames === 1 && !stoleLease) {
        stoleLease = true;
        if (fs.existsSync(lockMetaPath)) {
          const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
          meta.token = 'stolen-by-contender';
          fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        }
        // Wait past renewIntervalMs (25ms) so withLock heartbeat fails renewal and sets leaseLost = true
        await new Promise((r) => setTimeout(r, 90));
      }
    }
    return res;
  };

  let leaseLostReport;
  try {
    leaseLostReport = await syncDualMailboxes({
      meshDir,
      workspaceRoot,
      ttlMs: 120,
      renewIntervalMs: 25
    });
  } finally {
    fs.promises.rename = origRename;
  }

  assert.strictEqual(
    leaseLostReport.copiedToWorkspace,
    1,
    `Expected syncDualMailboxes to stop immediately after leaseLost (1 file copied), got ${leaseLostReport.copiedToWorkspace}`
  );
  const wsFilesAfterAbort = fs.readdirSync(workspaceDir).filter((f) => f.endsWith('.json'));
  assert.strictEqual(wsFilesAfterAbort.length, 1, 'Remaining files must not be mutated after leaseLost');
});

test('agFileCache isolates caller mutations from subsequent readAntigravityInboxSync, syncDualMailboxesSync, and syncDualMailboxes calls', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-cache-clone-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(workspaceRoot);
  t.after(() => process.chdir(prevCwd));

  const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  // 1. Sync path: populate globalDir only, read twice, mutate both cache-miss and cache-hit results
  const syncFileName = `${Date.now()}_cache-iso-sync.json`;
  const syncOriginal = {
    id: 'cache-iso-sync',
    epochMs: Date.now(),
    status: 'PENDING',
    payload: { message: 'original-sync-msg', nested: { count: 1, tags: ['a'] } },
    metadata: { source: 'global' }
  };
  fs.writeFileSync(path.join(globalDir, syncFileName), JSON.stringify(syncOriginal, null, 2), 'utf8');

  const firstRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.strictEqual(firstRead.length, 1);
  assert.strictEqual(firstRead[0].id, 'cache-iso-sync');

  // Returned objects must remain mutable, and mutating them must not poison agFileCache
  firstRead[0].status = 'COMPLETED';
  firstRead[0].read = true;
  firstRead[0].payload.message = 'poisoned-on-miss';
  firstRead[0].payload.nested.count = 999;
  firstRead[0].payload.nested.tags.push('poison');
  firstRead[0].metadata.read = true;

  const secondRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.strictEqual(secondRead.length, 1, 'Mutation on cache-miss read must not hide message on next read');
  assert.strictEqual(secondRead[0].status, 'PENDING');
  assert.strictEqual(secondRead[0].read, undefined);
  assert.strictEqual(secondRead[0].payload.message, 'original-sync-msg');
  assert.strictEqual(secondRead[0].payload.nested.count, 1);
  assert.deepStrictEqual(secondRead[0].payload.nested.tags, ['a']);
  assert.strictEqual(secondRead[0].metadata.read, undefined);

  // Mutate the cache-hit object as well
  secondRead[0].status = 'ACKNOWLEDGED';
  secondRead[0].read = true;
  secondRead[0].payload.message = 'poisoned-on-hit';
  secondRead[0].payload.nested.count = 777;

  const thirdRead = readAntigravityInboxSync({ meshDir, workspaceRoot });
  assert.strictEqual(thirdRead.length, 1, 'Mutation on cache-hit read must not hide message on subsequent read');
  assert.strictEqual(thirdRead[0].status, 'PENDING');
  assert.strictEqual(thirdRead[0].payload.message, 'original-sync-msg');
  assert.strictEqual(thirdRead[0].payload.nested.count, 1);

  // syncDualMailboxesSync must still see PENDING/unread in agFileCache and replicate to workspaceDir
  const syncReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
  assert.strictEqual(syncReport.copiedToWorkspace, 1, 'syncDualMailboxesSync must replicate unpoisoned envelope');
  const replicatedWorkspace = JSON.parse(fs.readFileSync(path.join(workspaceDir, syncFileName), 'utf8'));
  assert.strictEqual(replicatedWorkspace.status, 'PENDING');
  assert.strictEqual(replicatedWorkspace.payload.message, 'original-sync-msg');

  // 2. Async path: populate workspaceDir only, read and mutate, then verify syncDualMailboxes replicates to globalDir
  const asyncFileName = `${Date.now() + 10}_cache-iso-async.json`;
  const asyncOriginal = {
    id: 'cache-iso-async',
    epochMs: Date.now() + 10,
    status: 'PENDING',
    payload: { message: 'original-async-msg', nested: { ok: true } },
    metadata: { source: 'workspace' }
  };
  fs.writeFileSync(path.join(workspaceDir, asyncFileName), JSON.stringify(asyncOriginal, null, 2), 'utf8');

  const asyncRead1 = readAntigravityInboxSync({ meshDir, workspaceRoot }).find(m => m.id === 'cache-iso-async');
  assert.ok(asyncRead1);
  asyncRead1.status = 'COMPLETED';
  asyncRead1.read = true;
  asyncRead1.payload.message = 'poisoned-async-miss';
  asyncRead1.payload.nested.ok = false;

  const asyncRead2 = readAntigravityInboxSync({ meshDir, workspaceRoot }).find(m => m.id === 'cache-iso-async');
  assert.ok(asyncRead2);
  assert.strictEqual(asyncRead2.status, 'PENDING');
  assert.strictEqual(asyncRead2.payload.message, 'original-async-msg');
  assert.strictEqual(asyncRead2.payload.nested.ok, true);
  asyncRead2.status = 'ACKNOWLEDGED';
  asyncRead2.payload.message = 'poisoned-async-hit';

  const asyncReport = await syncDualMailboxes({ meshDir, workspaceRoot });
  assert.strictEqual(asyncReport.copiedToGlobal, 1, 'syncDualMailboxes must replicate unpoisoned envelope');
  const replicatedGlobal = JSON.parse(fs.readFileSync(path.join(globalDir, asyncFileName), 'utf8'));
  assert.strictEqual(replicatedGlobal.status, 'PENDING');
  assert.strictEqual(replicatedGlobal.payload.message, 'original-async-msg');
  assert.strictEqual(replicatedGlobal.payload.nested.ok, true);
});


