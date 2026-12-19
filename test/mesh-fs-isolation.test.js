// test/mesh-fs-isolation.test.js - Owner-Only (0o700/0o600) Permissions & Symlink Rejection Tests
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ensurePrivateDir,
  ensurePrivateDirSync,
  writePrivateFileAtomic,
  writePrivateFileAtomicSync
} = require('../src/core/safe-fs');
const {
  ensureMeshDirs,
  getInboxDir,
  writeMessage,
  writeMessageSync,
  acquireLock,
  releaseLock,
  acquireLockSync,
  releaseLockSync,
  getChannelFile,
  HeartbeatRegistry,
  HandoffCoordinator
} = require('../src/core/mesh');
const {
  syncDualMailboxes,
  syncDualMailboxesSync
} = require('../src/bridges/antigravity-bridge');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const IS_POSIX = process.platform !== 'win32';

function getMode(targetPath) {
  return fs.lstatSync(targetPath).mode & 0o777;
}

test('safe-fs: ensurePrivateDir & ensurePrivateDirSync enforce 0o700 on new and existing directories', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fs-iso-1-');

  const asyncDir = path.join(meshDir, 'private_async', 'nested');
  await ensurePrivateDir(asyncDir, { rootDir: meshDir });
  assert.ok(fs.existsSync(asyncDir));

  const syncDir = path.join(meshDir, 'private_sync', 'nested');
  ensurePrivateDirSync(syncDir, { rootDir: meshDir });
  assert.ok(fs.existsSync(syncDir));

  if (IS_POSIX) {
    assert.equal(getMode(asyncDir), 0o700, 'async created directory must have mode 0o700');
    assert.equal(getMode(syncDir), 0o700, 'sync created directory must have mode 0o700');

    // Pre-existing directory with permissive 0o755 must be tightened to 0o700
    const looseDir = path.join(meshDir, 'loose_dir');
    fs.mkdirSync(looseDir, { mode: 0o755 });
    fs.chmodSync(looseDir, 0o755);
    assert.equal(getMode(looseDir), 0o755);

    await ensurePrivateDir(looseDir, { rootDir: meshDir });
    assert.equal(getMode(looseDir), 0o700, 'ensurePrivateDir must tighten existing 0o755 dir to 0o700');

    fs.chmodSync(looseDir, 0o755);
    ensurePrivateDirSync(looseDir, { rootDir: meshDir });
    assert.equal(getMode(looseDir), 0o700, 'ensurePrivateDirSync must tighten existing 0o755 dir to 0o700');
  }
});

test('safe-fs: writePrivateFileAtomic & Sync enforce 0o600 on created files', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fs-iso-2-');

  const asyncFile = path.join(meshDir, 'inbox', 'agent_a', 'msg_async.json');
  await writePrivateFileAtomic(asyncFile, JSON.stringify({ ok: true }), 'utf8', { rootDir: meshDir });
  assert.equal(JSON.parse(fs.readFileSync(asyncFile, 'utf8')).ok, true);

  const syncFile = path.join(meshDir, 'inbox', 'agent_b', 'msg_sync.json');
  writePrivateFileAtomicSync(syncFile, JSON.stringify({ sync: true }), 'utf8', { rootDir: meshDir });
  assert.equal(JSON.parse(fs.readFileSync(syncFile, 'utf8')).sync, true);

  if (IS_POSIX) {
    assert.equal(getMode(asyncFile), 0o600, 'async atomic file must have mode 0o600');
    assert.equal(getMode(syncFile), 0o600, 'sync atomic file must have mode 0o600');
    assert.equal(getMode(path.dirname(asyncFile)), 0o700);
    assert.equal(getMode(path.dirname(syncFile)), 0o700);
  }
});

test('mesh.js: directories and files created via mesh APIs enforce 0o700/0o600 permissions', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fs-iso-3-');

  ensureMeshDirs(meshDir);
  const inboxDir = getInboxDir('worker_alpha', meshDir);
  const asyncMsg = await writeMessage('worker_alpha', { sender: 'tester', payload: { a: 1 } }, { meshDir });
  const syncMsg = writeMessageSync('worker_beta', { sender: 'tester', payload: { b: 2 } }, { meshDir });

  getChannelFile('general', meshDir);
  new HeartbeatRegistry(meshDir);
  new HandoffCoordinator(meshDir);

  const asyncLock = await acquireLock('perm_test_async', 5000, { meshDir });
  const syncLock = acquireLockSync('perm_test_sync', 5000, { meshDir });

  try {
    if (IS_POSIX) {
      assert.equal(getMode(meshDir), 0o700);
      assert.equal(getMode(path.join(meshDir, 'inbox')), 0o700);
      assert.equal(getMode(path.join(meshDir, 'locks')), 0o700);
      assert.equal(getMode(path.join(meshDir, 'channels')), 0o700);
      assert.equal(getMode(path.join(meshDir, 'heartbeats')), 0o700);
      assert.equal(getMode(path.join(meshDir, 'handoffs')), 0o700);
      assert.equal(getMode(inboxDir), 0o700);

      assert.equal(getMode(asyncMsg.path), 0o600, 'writeMessage envelope must be 0o600');
      assert.equal(getMode(syncMsg.path), 0o600, 'writeMessageSync envelope must be 0o600');

      assert.equal(getMode(asyncLock.lockDir), 0o700, 'async lockDir must be 0o700');
      assert.equal(getMode(path.join(asyncLock.lockDir, 'metadata.json')), 0o600, 'async lock metadata.json must be 0o600');

      assert.equal(getMode(syncLock.lockDir), 0o700, 'sync lockDir must be 0o700');
      assert.equal(getMode(path.join(syncLock.lockDir, 'metadata.json')), 0o600, 'sync lock metadata.json must be 0o600');
    }
  } finally {
    await releaseLock(asyncLock);
    releaseLockSync(syncLock);
  }
});

test('safe-fs & mesh.js: rejects pre-planted directory symlinks and file symlinks without clobbering target', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fs-iso-4-');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-fs-iso-outside-'));
  t.after(() => {
    try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
  });

  // 1. Pre-planted symlinked directory under meshDir/inbox
  const inboxBase = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxBase, { recursive: true, mode: 0o700 });
  const symlinkAgentDir = path.join(inboxBase, 'evil_agent');
  fs.symlinkSync(outsideDir, symlinkAgentDir);

  await assert.rejects(
    () => ensurePrivateDir(symlinkAgentDir, { rootDir: meshDir }),
    (err) => err && err.code === 'ELOOP'
  );
  assert.throws(
    () => ensurePrivateDirSync(symlinkAgentDir, { rootDir: meshDir }),
    (err) => err && err.code === 'ELOOP'
  );
  await assert.rejects(
    () => writeMessage('evil_agent', { sender: 'tester', payload: { x: 1 } }, { meshDir }),
    (err) => err && err.code === 'ELOOP'
  );
  assert.equal(fs.readdirSync(outsideDir).length, 0, 'symlink target directory must remain untouched');

  // 2. Pre-planted symlinked target file
  const victimFile = path.join(outsideDir, 'victim.txt');
  fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');

  const safeSubdir = path.join(meshDir, 'inbox', 'good_agent');
  ensurePrivateDirSync(safeSubdir, { rootDir: meshDir });
  const symlinkFile = path.join(safeSubdir, 'trapped.json');
  fs.symlinkSync(victimFile, symlinkFile);

  await assert.rejects(
    () => writePrivateFileAtomic(symlinkFile, '{"pwned":true}', 'utf8', { rootDir: meshDir }),
    (err) => err && err.code === 'ELOOP'
  );
  assert.throws(
    () => writePrivateFileAtomicSync(symlinkFile, '{"pwned":true}', 'utf8', { rootDir: meshDir }),
    (err) => err && err.code === 'ELOOP'
  );
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE', 'symlink target file must not be clobbered');
});

test('antigravity-bridge: syncDualMailboxes & Sync enforce 0o700 and reject symlinked mailbox dirs', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fs-iso-5-');
  const origCwd = process.cwd();
  const fakeWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-ag-ws-'));
  t.after(() => {
    process.chdir(origCwd);
    try { fs.rmSync(fakeWorkspace, { recursive: true, force: true }); } catch {}
  });
  process.chdir(fakeWorkspace);

  await syncDualMailboxes();
  const globalDir = path.join(meshDir, 'inbox', 'antigravity');
  const workspaceDir = path.join(fakeWorkspace, '.agents', 'mesh', 'inbox', 'antigravity');

  if (IS_POSIX) {
    assert.equal(getMode(globalDir), 0o700);
    assert.equal(getMode(workspaceDir), 0o700);
  }

  // Replace workspace antigravity dir with a symlink and verify rejection
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-ag-evil-'));
  t.after(() => {
    try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
  });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, workspaceDir);

  await assert.rejects(
    () => syncDualMailboxes(),
    (err) => err && err.code === 'ELOOP'
  );
  assert.throws(
    () => syncDualMailboxesSync(),
    (err) => err && err.code === 'ELOOP'
  );
});
