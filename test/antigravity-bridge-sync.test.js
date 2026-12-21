// test/antigravity-bridge-sync.test.js - Milestone 2 Antigravity Dual-Mailbox Auto-Sync & TUI Clamp Test Suite
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  syncDualMailboxes,
  syncDualMailboxesSync,
  startAutoSyncDaemon,
  getDualMailboxDirs,
  routeMessageToAntigravity,
  readAntigravityInboxSync
} = require('../src/bridges/antigravity-bridge');
const { ackMessage, recordAckTombstone } = require('../src/core/mesh');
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

  // Async sync
  const asyncReport = await syncDualMailboxes({ meshDir });
  assert.strictEqual(asyncReport.copiedToGlobal, 1, 'Only the valid JSON object message should copy to global');
  assert.strictEqual(asyncReport.prunedTombstoned, 0, 'Tombstoned workspace symlink must not be unlinked');
  assert.strictEqual(fs.existsSync(path.join(globalDir, validMsgName)), true);
  assert.strictEqual(fs.existsSync(path.join(globalDir, symlinkMsgName)), false, 'Symlinked file must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, tombstonedSymlinkName)), false, 'Tombstoned symlink must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, rawTextName)), false, 'Non-JSON file must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, arrayJsonName)), false, 'Array JSON must not be copied');
  assert.strictEqual(fs.existsSync(path.join(globalDir, stringJsonName)), false, 'String JSON must not be copied');
  assert.strictEqual(fs.lstatSync(path.join(workspaceDir, tombstonedSymlinkName)).isSymbolicLink(), true, 'Tombstoned symlink itself must remain untouched');
  assert.strictEqual(fs.existsSync(tombstonedTarget), true, 'Outside target of tombstoned symlink must remain untouched');

  // Remove valid message from global and verify syncDualMailboxesSync enforces the exact same guards
  fs.unlinkSync(path.join(globalDir, validMsgName));
  const syncReport = syncDualMailboxesSync({ meshDir });
  assert.strictEqual(syncReport.copiedToGlobal, 1, 'Sync variant must copy only the valid JSON object');
  assert.strictEqual(syncReport.prunedTombstoned, 0, 'Sync variant must not unlink tombstoned symlink');
  assert.strictEqual(fs.existsSync(path.join(globalDir, symlinkMsgName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, rawTextName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, arrayJsonName)), false);
  assert.strictEqual(fs.existsSync(path.join(globalDir, stringJsonName)), false);
  assert.strictEqual(fs.existsSync(tombstonedTarget), true);

  // readAntigravityInboxSync must also ignore symlinked workspace message and non-JSON files
  const inboxMsgs = readAntigravityInboxSync();
  assert.strictEqual(inboxMsgs.some((m) => m.id === 'exfil-1'), false, 'Symlinked workspace message must not be read');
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

    // Both async and sync dual-mailbox sync must skip cleanly without throwing or writing outside workspace
    const asyncReport = await syncDualMailboxes({ meshDir });
    assert.strictEqual(asyncReport.syncedCount, 0, `Async sync must skip symlinked ${linkLevel}`);
    assert.strictEqual(asyncReport.copiedToWorkspace, 0);
    assert.strictEqual(asyncReport.copiedToGlobal, 0);

    const syncReport = syncDualMailboxesSync({ meshDir });
    assert.strictEqual(syncReport.syncedCount, 0, `Sync must skip symlinked ${linkLevel}`);
    assert.strictEqual(syncReport.copiedToWorkspace, 0);
    assert.strictEqual(syncReport.copiedToGlobal, 0);

    // Outside message must not have been copied to globalDir
    assert.strictEqual(fs.existsSync(path.join(globalDir, '1700000000011_outside-msg.json')), false);

    // Global message must not have been redirected into outsideTarget
    const redirectedPath = linkLevel === '.agents'
      ? path.join(outsideTarget, 'mesh', 'inbox', 'antigravity', globalMsgName)
      : path.join(outsideTarget, 'inbox', 'antigravity', globalMsgName);
    assert.strictEqual(fs.existsSync(redirectedPath), false, `Global message must not redirect through ${linkLevel}`);

    // readAntigravityInboxSync must skip symlinked workspace while still returning valid global message
    const msgs = readAntigravityInboxSync();
    assert.strictEqual(msgs.some((m) => m.id === 'global-safe'), true, 'Global message must still be readable');
    assert.strictEqual(msgs.some((m) => m.id === 'outside-msg'), false, 'Outside symlinked workspace message must be rejected');

    process.chdir(prevCwd);
  }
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
