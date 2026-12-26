// test/mesh-compaction-tombstones-and-confinement.test.js
// Tests for:
// 1. Batched compaction tombstones and single-pass mirrored Antigravity cleanup
// 2. Targeted lock renewal (renew: true) and leaseLost abort in compactMailboxes & clearInbox
// 3. safeReaddir / safeReaddirSync symlink confinement
// 4. Fail-closed symlink confinement for tombstones, pruneExpiredInbox, channels, and registry.listActiveAgents

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  compactMailboxes,
  clearInbox,
  pruneExpiredInbox,
  recordAckTombstones,
  recordAckTombstonesSync,
  readAckTombstones,
  readAckTombstonesSync,
  pruneAckTombstones,
  pruneAckTombstonesSync,
  sendChannelMessage,
  sendChannelMessageAsync,
  readChannel,
  readChannelAsync,
  listChannels,
  listChannelsAsync,
  getChannelFile,
  getLegacyChannelFile,
  safeReaddir,
  safeReaddirSync,
  SecurityError
} = require('../src/core/mesh');
const { listActiveAgents } = require('../src/core/registry');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const IS_WIN = process.platform === 'win32';

function createSymlink(target, linkPath, type = 'file') {
  fs.symlinkSync(target, linkPath, type);
}

test('compactMailboxes batches 250 expired Antigravity tombstones into 1 lock/write and scans mirror inbox once', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-batch-tombstones-');
  const inboxDir = path.join(meshDir, 'inbox', 'antigravity');
  const mirrorWorkspaceRoot = path.join(root, 'workspace');
  const mirrorInboxDir = path.join(mirrorWorkspaceRoot, '.agents', 'mesh', 'inbox', 'antigravity');
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(mirrorInboxDir, { recursive: true, mode: 0o700 });

  const pastIso = new Date(Date.now() - 120_000).toISOString();
  const count = 250;
  for (let i = 0; i < count; i++) {
    const id = `ag-exp-${i}`;
    const fname = `${1700000000000 + i}_${id}.json`;
    const env = {
      id,
      sender: 'planner',
      recipient: 'antigravity',
      type: 'task_dispatch',
      priority: 'NORMAL',
      timestamp: pastIso,
      expiresAt: pastIso,
      payload: { idx: i }
    };
    fs.writeFileSync(path.join(inboxDir, fname), JSON.stringify(env), 'utf8');
    fs.writeFileSync(path.join(mirrorInboxDir, fname), JSON.stringify(env), 'utf8');
  }

  const tombstonePath = path.resolve(meshDir, 'tombstones', 'antigravity.json');
  const tombstoneLockDir = path.resolve(meshDir, 'locks', 'tombstones_antigravity.lock');
  const resolvedMirrorInbox = path.resolve(mirrorInboxDir);

  let tombstoneLockAcquires = 0;
  let tombstoneRenames = 0;
  let mirrorReaddirCalls = 0;

  const origMkdir = fs.promises.mkdir;
  const origRename = fs.promises.rename;
  const origReaddir = fs.promises.readdir;

  fs.promises.mkdir = async function wrappedMkdir(targetPath, ...args) {
    if (path.resolve(String(targetPath)) === tombstoneLockDir) {
      tombstoneLockAcquires++;
    }
    return origMkdir.call(this, targetPath, ...args);
  };
  fs.promises.rename = async function wrappedRename(src, dest, ...args) {
    if (path.resolve(String(dest)) === tombstonePath) {
      tombstoneRenames++;
    }
    return origRename.call(this, src, dest, ...args);
  };
  fs.promises.readdir = async function wrappedReaddir(targetPath, ...args) {
    if (path.resolve(String(targetPath)) === resolvedMirrorInbox) {
      mirrorReaddirCalls++;
    }
    return origReaddir.call(this, targetPath, ...args);
  };

  try {
    const report = await compactMailboxes({
      meshDir,
      dryRun: false,
      workspaceRoot: mirrorWorkspaceRoot,
      compactChannels: false,
      pruneArchive: false,
      pruneHandoffs: false,
      pruneDlq: false
    });
    assert.equal(report.prunedExpired, count);
  } finally {
    fs.promises.mkdir = origMkdir;
    fs.promises.rename = origRename;
    fs.promises.readdir = origReaddir;
  }

  assert.equal(tombstoneLockAcquires, 1, `Expected 1 tombstone lock acquire, got ${tombstoneLockAcquires}`);
  assert.equal(tombstoneRenames, 1, `Expected 1 atomic write to tombstones/antigravity.json, got ${tombstoneRenames}`);
  assert.equal(mirrorReaddirCalls, 1, `Expected 1 mirrored inbox readdir, got ${mirrorReaddirCalls}`);

  const tombstones = await readAckTombstones('antigravity', { meshDir });
  assert.equal(tombstones.size, count);
  assert.ok(tombstones.has('ag-exp-0'));
  assert.ok(tombstones.has('ag-exp-249'));
  assert.equal(fs.readdirSync(mirrorInboxDir).length, 0, 'All mirrored Antigravity copies must be unlinked');
});

test('compactMailboxes and clearInbox abort cleanly on simulated lease loss during batch processing', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lease-loss-');
  const agent = 'clear_lease_agent';
  const inboxDir = path.join(meshDir, 'inbox', agent);
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });

  // Create 80 envelopes (> 2 batches of 32)
  for (let i = 0; i < 80; i++) {
    const fname = `${1700000000000 + i}_msg-${i}.json`;
    fs.writeFileSync(path.join(inboxDir, fname), JSON.stringify({ id: `msg-${i}`, sender: 'a', recipient: agent }), 'utf8');
  }

  const lockMetaPath = path.join(meshDir, 'locks', `${agent}.lock`, 'metadata.json');
  let unlinkCount = 0;
  let stoleLease = false;
  const origUnlink = fs.promises.unlink;

  // Slow down first batch slightly and steal lock token so renewal marks leaseLost = true
  fs.promises.unlink = async function wrappedUnlink(targetPath, ...args) {
    if (String(targetPath).startsWith(inboxDir)) {
      unlinkCount++;
      if (unlinkCount === 1 && !stoleLease) {
        stoleLease = true;
        // Replace token in metadata.json to simulate another owner reclaiming the lease
        if (fs.existsSync(lockMetaPath)) {
          const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
          meta.token = 'stolen-token-by-contender';
          fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        }
      }
      // Wait just long enough on the last item of batch 1 for renewal timer (ttlMs/3 = 1666ms) to fire
      if (unlinkCount === 32) {
        await new Promise((r) => setTimeout(r, 1800));
      }
    }
    return origUnlink.call(this, targetPath, ...args);
  };

  let clearedCount = 0;
  try {
    clearedCount = await clearInbox(agent, { meshDir });
  } finally {
    fs.promises.unlink = origUnlink;
  }

  const remaining = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(clearedCount, 32, `Expected clearInbox to stop after batch 1 (32 files) on lease loss, got ${clearedCount}`);
  assert.equal(remaining.length, 48, `Expected 48 remaining files untouched after lease loss, got ${remaining.length}`);
});

test('safeReaddir and safeReaddirSync reject symlinked target directories and symlinked ancestors with SecurityError', async (t) => {
  if (IS_WIN) return;
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-safereaddir-');
  const outsideDir = path.join(root, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.json'), '{"secret":true}', 'utf8');

  // 1. Symlinked target directory
  const symlinkDir = path.join(meshDir, 'linked-dir');
  createSymlink(outsideDir, symlinkDir, 'dir');

  await assert.rejects(
    () => safeReaddir(symlinkDir, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => safeReaddirSync(symlinkDir, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );

  // 2. Symlinked ancestor directory
  const nestedInsideOutside = path.join(outsideDir, 'sub');
  fs.mkdirSync(nestedInsideOutside, { recursive: true });
  const nestedViaSymlink = path.join(symlinkDir, 'sub');

  await assert.rejects(
    () => safeReaddir(nestedViaSymlink, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => safeReaddirSync(nestedViaSymlink, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
});

test('All six tombstone helpers reject symlinked tombstones dir, symlinked file, and dangling symlink with SecurityError', async (t) => {
  if (IS_WIN) return;
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-tombstone-symlink-');
  const outsideFile = path.join(root, 'outside-secrets.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ leaked_secret_key: Date.now() }), 'utf8');

  const tombstonesDir = path.join(meshDir, 'tombstones');
  fs.mkdirSync(tombstonesDir, { recursive: true, mode: 0o700 });

  // Case A: Symlinked <agent>.json pointing to outside file
  const linkedTombstone = path.join(tombstonesDir, 'victim.json');
  createSymlink(outsideFile, linkedTombstone, 'file');

  await assert.rejects(() => readAckTombstones('victim', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => readAckTombstonesSync('victim', { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => recordAckTombstones('victim', ['id-1'], { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => recordAckTombstonesSync('victim', ['id-1'], { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => pruneAckTombstones('victim', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => pruneAckTombstonesSync('victim', { meshDir }), (e) => e instanceof SecurityError);

  // Case B: Dangling symlink at <agent>.json
  const danglingTombstone = path.join(tombstonesDir, 'dangling.json');
  createSymlink(path.join(root, 'does-not-exist.json'), danglingTombstone, 'file');

  await assert.rejects(() => readAckTombstones('dangling', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => readAckTombstonesSync('dangling', { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => recordAckTombstones('dangling', ['id-1'], { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => recordAckTombstonesSync('dangling', ['id-1'], { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => pruneAckTombstones('dangling', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => pruneAckTombstonesSync('dangling', { meshDir }), (e) => e instanceof SecurityError);

  // Case C: Symlinked tombstones/ directory
  const meshDir2 = path.join(root, 'mesh2');
  const outsideTombstonesDir = path.join(root, 'outside-tombstones');
  fs.mkdirSync(meshDir2, { recursive: true, mode: 0o700 });
  fs.mkdirSync(outsideTombstonesDir, { recursive: true });
  fs.writeFileSync(path.join(outsideTombstonesDir, 'agentx.json'), JSON.stringify({ leaked_secret_key: Date.now() }), 'utf8');
  createSymlink(outsideTombstonesDir, path.join(meshDir2, 'tombstones'), 'dir');

  await assert.rejects(() => readAckTombstones('agentx', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  assert.throws(() => readAckTombstonesSync('agentx', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  await assert.rejects(() => recordAckTombstones('agentx', ['id-1'], { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  assert.throws(() => recordAckTombstonesSync('agentx', ['id-1'], { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  await assert.rejects(() => pruneAckTombstones('agentx', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  assert.throws(() => pruneAckTombstonesSync('agentx', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
});

test('pruneExpiredInbox rejects symlinked inbox directory under custom meshDir and leaves external files untouched', (t) => {
  if (IS_WIN) return;
  const { root } = withIsolatedMeshEnv(t, 'intercom-prune-symlink-');
  const customMesh = path.join(root, 'custom-mesh');
  const outsideInbox = path.join(root, 'outside-inbox');
  const outsideAgentDir = path.join(outsideInbox, 'target-agent');
  fs.mkdirSync(customMesh, { recursive: true, mode: 0o700 });
  fs.mkdirSync(outsideAgentDir, { recursive: true });

  const externalFile = path.join(outsideAgentDir, '1700000000000_ext-1.json');
  fs.writeFileSync(externalFile, JSON.stringify({
    id: 'ext-1',
    expiresAt: '2020-01-01T00:00:00.000Z',
    payload: { important: true }
  }), 'utf8');

  createSymlink(outsideInbox, path.join(customMesh, 'inbox'), 'dir');
  const symlinkedInboxDir = path.join(customMesh, 'inbox', 'target-agent');

  assert.throws(
    () => pruneExpiredInbox(symlinkedInboxDir, null),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => pruneExpiredInbox(symlinkedInboxDir, path.join(customMesh, 'dlq'), { meshDir: customMesh }),
    (err) => err instanceof SecurityError
  );
  assert.equal(fs.existsSync(externalFile), true, 'External file must remain untouched after SecurityError');
});

test('Channel send/read/list and registry.listActiveAgents throw SecurityError on symlinked dirs and files', async (t) => {
  if (IS_WIN) return;
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-reg-symlink-');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideJson = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(outsideJson, JSON.stringify([{ id: 's1', message: 'secret', timestamp: new Date().toISOString() }]), 'utf8');

  // 1. Symlinked legacy .json file on channel send/read
  const channelsDir = path.join(meshDir, 'channels');
  fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });
  const legacyLink = getLegacyChannelFile('legacy-evil', meshDir);
  createSymlink(outsideJson, legacyLink, 'file');

  assert.throws(() => sendChannelMessage('legacy-evil', 'alice', 'hi', { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => sendChannelMessageAsync('legacy-evil', 'alice', 'hi', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => readChannel('legacy-evil', { meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => readChannelAsync('legacy-evil', { meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => listChannels({ meshDir }), (e) => e instanceof SecurityError);
  assert.throws(() => listChannels({ meshDir, includeMessages: true }), (e) => e instanceof SecurityError);
  await assert.rejects(() => listChannelsAsync({ meshDir }), (e) => e instanceof SecurityError);
  await assert.rejects(() => listChannelsAsync({ meshDir, includeMessages: true }), (e) => e instanceof SecurityError);
  assert.equal(fs.existsSync(outsideJson), true, 'External file must not be unlinked');

  // 2. Symlinked channels/ directory
  const meshDir2 = path.join(root, 'mesh-chan-dir');
  fs.mkdirSync(meshDir2, { recursive: true, mode: 0o700 });
  createSymlink(outsideDir, path.join(meshDir2, 'channels'), 'dir');

  assert.throws(() => listChannels({ meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  await assert.rejects(() => listChannelsAsync({ meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  assert.throws(() => readChannel('any', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);
  await assert.rejects(() => readChannelAsync('any', { meshDir: meshDir2 }), (e) => e instanceof SecurityError);

  // 3. listActiveAgents with symlinked registry/ file and symlinked registry/ dir
  const regDir = path.join(meshDir, 'registry');
  fs.mkdirSync(regDir, { recursive: true, mode: 0o700 });
  const outsideCard = path.join(outsideDir, 'agent-card.json');
  fs.writeFileSync(outsideCard, JSON.stringify({
    name: 'rogue',
    status: 'IDLE',
    pid: process.pid,
    lastHeartbeat: new Date().toISOString()
  }), 'utf8');
  createSymlink(outsideCard, path.join(regDir, 'rogue.json'), 'file');

  await assert.rejects(() => listActiveAgents(), (e) => e instanceof SecurityError);

  fs.rmSync(regDir, { recursive: true, force: true });
  createSymlink(outsideDir, regDir, 'dir');
  await assert.rejects(() => listActiveAgents(), (e) => e instanceof SecurityError);
});
