// test/antigravity-bridge.test.js - Unit and Integration Tests for Antigravity Bridge
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const {
  getAntigravityConfig,
  getDualMailboxDirs,
  routeMessageToAntigravity,
  readAntigravityInboxSync
} = require('../src/bridges/antigravity-bridge');
const {
  withLock,
  ensureMeshDirs,
  writeMessageSync,
  recordAckTombstonesSync,
  getInboxFile
} = require('../src/core/mesh');
const { SecurityError } = require('../src/core/safe-fs');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const PY_SDK_PATH = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

function runPythonAsync(pyScript, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', '-c', pyScript, ...args], {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

test('antigravity-bridge: getDualMailboxDirs returns user and workspace inboxes', (t) => {
  withIsolatedMeshEnv(t, 'intercom-ag-dirs-');
  const dirs = getDualMailboxDirs();
  assert(Array.isArray(dirs), 'getDualMailboxDirs should return an array');
  assert(dirs.length >= 2, 'Should contain at least user and workspace inboxes');
  assert(dirs.some(d => d.includes('antigravity')), 'Should point to antigravity inbox');
});

test('antigravity-bridge: getAntigravityConfig probes 58055 and extracts csrfToken if live', async () => {
  const result = await getAntigravityConfig({ timeoutMs: 2000 });
  assert(typeof result === 'object', 'Result should be an object');
  assert('online' in result, 'Result should have online flag');
  if (result.online) {
    assert(result.csrfToken, 'If online, csrfToken should be extracted from window.__APP_CONFIG__');
    assert.strictEqual(typeof result.csrfToken, 'string');
    assert(result.config, 'Config object should be populated');
  }
});

test('antigravity-bridge: routeMessageToAntigravity delivers to dual mailboxes', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-route-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));
  const testMsg = {
    id: `test_ag_${Date.now()}`,
    sender: 'test_parent',
    message: 'Hello Antigravity supervisor',
    type: 'task_dispatch',
    priority: 'HIGH'
  };

  const receipt = await routeMessageToAntigravity(testMsg);
  assert.strictEqual(receipt.success, true, 'Delivery should report success');
  assert(receipt.dualMailboxes.length >= 1, 'At least one mailbox path should be written');

  for (const mPath of receipt.dualMailboxes) {
    assert(fs.existsSync(mPath), `File should exist on disk: ${mPath}`);
    const raw = fs.readFileSync(mPath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.id, testMsg.id);
    assert.strictEqual(parsed.recipient, 'antigravity');
    assert.strictEqual(parsed.payload.message, testMsg.message);
    // Cleanup
    try { fs.unlinkSync(mPath); } catch {}
  }
});

test('antigravity-bridge: readAntigravityInboxSync reads and sorts messages', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-read-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));
  const testMsg = {
    id: `test_read_${Date.now()}`,
    sender: 'test_harness',
    message: 'Synchronous read test',
    type: 'status_update'
  };

  const receipt = await routeMessageToAntigravity(testMsg);
  assert.strictEqual(receipt.success, true);

  const messages = readAntigravityInboxSync();
  assert(Array.isArray(messages), 'readAntigravityInboxSync should return an array');
  const found = messages.find(m => m.id === testMsg.id);
  assert(found, 'Should find the routed message in inbox');

  // Cleanup
  for (const mPath of receipt.dualMailboxes) {
    try { fs.unlinkSync(mPath); } catch {}
  }
});

test('antigravity-sdk.py: waits for Node legacy_inbox lock and preserves concurrent Node appends', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-py-cas-race-');
  const legacyFile = path.join(meshDir, 'antigravity.json');

  fs.writeFileSync(
    legacyFile,
    JSON.stringify([
      {
        id: 'legacy-1',
        from: 'node-seed',
        message: 'Initial legacy message',
        timestamp: new Date().toISOString(),
        read: false
      }
    ], null, 2),
    'utf8'
  );

  const pyScript = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

started_ms = int(time.time() * 1000)
msgs = mod.check_inbox("antigravity", lock_timeout_ms=5000, lock_ttl_ms=5000)
finished_ms = int(time.time() * 1000)
print(json.dumps({
    "startedMs": started_ms,
    "finishedMs": finished_ms,
    "ids": [m.get("id") for m in msgs]
}))
`;

  let nodeReleasedAt = 0;
  let pyPromise;

  await withLock('legacy_inbox_antigravity', async () => {
    // Launch Python while Node holds the CAS directory lock
    pyPromise = runPythonAsync(pyScript, [PY_SDK_PATH], {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: meshDir }
    });

    // Hold lock long enough for Python to contend on mesh/locks/legacy_inbox_antigravity.lock
    await new Promise(resolve => setTimeout(resolve, 200));

    // Append legacy-2-from-node while still holding the lock
    const list = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    list.push({
      id: 'legacy-2-from-node',
      from: 'node-writer',
      message: 'Concurrent append under lock',
      timestamp: new Date().toISOString(),
      read: false
    });
    fs.writeFileSync(legacyFile, JSON.stringify(list, null, 2), 'utf8');
    nodeReleasedAt = Date.now();
  }, { meshDir, ttlMs: 5000 });

  const pyResult = await pyPromise;
  assert.strictEqual(pyResult.code, 0, `Python failed: ${pyResult.stderr}`);
  const parsedOut = JSON.parse(pyResult.stdout.trim());

  assert.ok(
    parsedOut.finishedMs >= nodeReleasedAt - 5,
    `Python should finish after Node releases lock (finishedMs=${parsedOut.finishedMs}, nodeReleasedAt=${nodeReleasedAt})`
  );
  assert.ok(parsedOut.ids.includes('legacy-1'), 'Python should return legacy-1');
  assert.ok(parsedOut.ids.includes('legacy-2-from-node'), 'Python should return legacy-2-from-node');

  const finalLegacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  const ids = finalLegacy.map(m => m.id);
  assert.deepStrictEqual(ids, ['legacy-1', 'legacy-2-from-node'], 'Concurrent Node append must be preserved');
  assert.strictEqual(finalLegacy.every(m => m.read === true), true, 'Both legacy messages should be marked read');

  // Lock directory should be cleanly released
  const lockDir = path.join(meshDir, 'locks', 'legacy_inbox_antigravity.lock');
  assert.strictEqual(fs.existsSync(lockDir), false, 'Lock directory should be cleaned up after release');
});

test('antigravity-sdk.py: lock timeout leaves legacy file untouched and still returns discrete messages', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-py-cas-timeout-');
  const legacyFile = path.join(meshDir, 'antigravity.json');
  const discreteInbox = path.join(meshDir, 'inbox', 'antigravity');
  fs.mkdirSync(discreteInbox, { recursive: true });

  fs.writeFileSync(
    path.join(discreteInbox, '1700000000001_discrete-1.json'),
    JSON.stringify({
      id: 'discrete-1',
      sender: 'tester',
      payload: { message: 'Unread discrete message' }
    }),
    'utf8'
  );

  const initialLegacy = [
    {
      id: 'legacy-unread-1',
      from: 'node-writer',
      message: 'Should remain unread on timeout',
      read: false
    }
  ];
  fs.writeFileSync(legacyFile, JSON.stringify(initialLegacy, null, 2), 'utf8');

  const pyScript = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

msgs = mod.check_inbox("antigravity", lock_timeout_ms=150, lock_ttl_ms=5000)
print(json.dumps([m.get("id") for m in msgs]))
`;

  let pyResult;
  await withLock('legacy_inbox_antigravity', async () => {
    pyResult = await runPythonAsync(pyScript, [PY_SDK_PATH], {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: meshDir }
    });
  }, { meshDir, ttlMs: 5000 });

  assert.strictEqual(pyResult.code, 0, `Python failed: ${pyResult.stderr}`);
  const returnedIds = JSON.parse(pyResult.stdout.trim());
  assert.deepStrictEqual(returnedIds, ['discrete-1'], 'Should still return unread discrete messages on lock timeout');

  const afterLegacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  assert.strictEqual(afterLegacy.length, 1);
  assert.strictEqual(afterLegacy[0].id, 'legacy-unread-1');
  assert.strictEqual(afterLegacy[0].read, false, 'Legacy file must remain untouched when lock times out');
});

test('antigravity-sdk.py: reclaims expired lock via .reclaim guard and enforces fail-closed release', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-py-cas-reclaim-');
  const legacyFile = path.join(meshDir, 'antigravity.json');
  const lockDir = path.join(meshDir, 'locks', 'legacy_inbox_antigravity.lock');
  fs.mkdirSync(lockDir, { recursive: true });

  // Plant an expired lock owned by a live PID (process.pid) so reclamation relies on TTL expiry
  fs.writeFileSync(
    path.join(lockDir, 'metadata.json'),
    JSON.stringify({
      ownerPid: process.pid,
      createdAt: Date.now() - 60000,
      ttlMs: 1000,
      resourceName: 'legacy_inbox_antigravity',
      token: 'expired-stale-token'
    }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    legacyFile,
    JSON.stringify([
      { id: 'legacy-after-reclaim', from: 'node', message: 'Reclaim test', read: false }
    ], null, 2),
    'utf8'
  );

  const pyScript = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mesh_dir = Path(sys.argv[2])
msgs = mod.check_inbox("antigravity", lock_timeout_ms=3000, lock_ttl_ms=1000)
assert [m.get("id") for m in msgs] == ["legacy-after-reclaim"], f"Unexpected msgs: {msgs}"

# Verify fail-closed token check on release_lock
handle = mod.acquire_lock("token_guard_test", ttl_ms=5000, timeout_ms=2000, mesh_dir=mesh_dir)
meta_path = handle["lockDir"] / "metadata.json"
meta = json.loads(meta_path.read_text(encoding="utf-8"))
meta["token"] = "someone-elses-token"
meta_path.write_text(json.dumps(meta), encoding="utf-8")

# Release with stale/mismatched token must NOT delete the lock directory
mod.release_lock(handle)
assert handle["lockDir"].exists(), "release_lock must fail closed on token mismatch"

# Release with matching token cleans up the lock directory
handle["token"] = "someone-elses-token"
mod.release_lock(handle)
assert not handle["lockDir"].exists(), "release_lock should remove lock when token matches"
print("PY_RECLAIM_AND_FAIL_CLOSED_OK")
`;

  const out = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, meshDir], {
    cwd: root,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  assert.ok(out.includes('PY_RECLAIM_AND_FAIL_CLOSED_OK'));

  const finalLegacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  assert.strictEqual(finalLegacy[0].read, true, 'Legacy message should be marked read after stale lock reclamation');
  assert.strictEqual(fs.existsSync(lockDir), false, 'Reclaimed lock directory should be released');
});

test('antigravity-sdk.py: rejects symlinked locks directory and symlinked lock directory', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-py-cas-symlink-');
  const outsideLocks = path.join(root, 'outside-locks');
  fs.mkdirSync(outsideLocks, { recursive: true });

  const discreteInbox = path.join(meshDir, 'inbox', 'antigravity');
  fs.mkdirSync(discreteInbox, { recursive: true });
  fs.writeFileSync(
    path.join(discreteInbox, '1700000000002_discrete-sym.json'),
    JSON.stringify({ id: 'discrete-sym', sender: 'tester', payload: { message: 'safe discrete' } }),
    'utf8'
  );

  const legacyFile = path.join(meshDir, 'antigravity.json');
  fs.writeFileSync(
    legacyFile,
    JSON.stringify([{ id: 'legacy-sym', from: 'node', message: 'do not mutate', read: false }], null, 2),
    'utf8'
  );

  const locksLink = path.join(meshDir, 'locks');
  fs.symlinkSync(outsideLocks, locksLink, 'dir');

  const pyScript = `
import importlib.util, json, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mesh_dir = Path(sys.argv[2])
try:
    with mod.with_lock("legacy_inbox_antigravity", ttl_ms=2000, timeout_ms=500, mesh_dir=mesh_dir):
        raise AssertionError("Expected SecurityError for symlinked lock path")
except mod.SecurityError:
    pass

msgs = mod.check_inbox("antigravity", lock_timeout_ms=500, lock_ttl_ms=2000)
print(json.dumps([m.get("id") for m in msgs]))
`;

  // Case 1: mesh/locks itself is a symlink
  const out1 = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, meshDir], {
    cwd: root,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  assert.deepStrictEqual(JSON.parse(out1.trim()), ['discrete-sym']);
  assert.strictEqual(JSON.parse(fs.readFileSync(legacyFile, 'utf8'))[0].read, false);

  // Case 2: mesh/locks is real, but mesh/locks/legacy_inbox_antigravity.lock is a symlink
  fs.unlinkSync(locksLink);
  fs.mkdirSync(locksLink, { recursive: true });
  const outsideLockTarget = path.join(root, 'outside-lock-target');
  fs.mkdirSync(outsideLockTarget, { recursive: true });
  fs.symlinkSync(outsideLockTarget, path.join(locksLink, 'legacy_inbox_antigravity.lock'), 'dir');

  const out2 = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, meshDir], {
    cwd: root,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  assert.deepStrictEqual(JSON.parse(out2.trim()), ['discrete-sym']);
  assert.strictEqual(JSON.parse(fs.readFileSync(legacyFile, 'utf8'))[0].read, false);
});

test('antigravity-sdk.py & mesh.js: enforces 0o700 on fresh mesh dirs and tightens existing 0o755 dirs', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-mesh-perms-');
  const isPosix = process.platform !== 'win32';

  const assertMode700 = (dirPath, label) => {
    assert.strictEqual(fs.existsSync(dirPath), true, `${label} should exist`);
    if (isPosix) {
      const mode = fs.lstatSync(dirPath).mode & 0o777;
      assert.strictEqual(
        mode,
        0o700,
        `${label} expected mode 0o700, got 0o${mode.toString(8)}`
      );
    }
  };

  // 1. Python module import: fresh creation and existing 0o755 tightening
  const pyImportFresh = path.join(root, 'py-import-fresh', 'mesh');
  const pyImportLoose = path.join(root, 'py-import-loose');
  fs.mkdirSync(pyImportLoose, { recursive: true, mode: 0o755 });
  if (isPosix) fs.chmodSync(pyImportLoose, 0o755);

  const importScript = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print("IMPORT_OK")
`;
  for (const [targetDir, label] of [
    [pyImportFresh, 'python import fresh mesh_dir'],
    [pyImportLoose, 'python import existing 0o755 mesh_dir']
  ]) {
    const out = execFileSync('python3', ['-B', '-c', importScript, PY_SDK_PATH], {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: targetDir },
      encoding: 'utf8'
    });
    assert.ok(out.includes('IMPORT_OK'));
    assertMode700(targetDir, label);
  }

  // 2. Python acquire_lock & main: fresh creation and existing 0o755 tightening
  const pyLockFresh = path.join(root, 'py-lock-fresh', 'mesh');
  const pyLockLoose = path.join(root, 'py-lock-loose');
  fs.mkdirSync(pyLockLoose, { recursive: true, mode: 0o755 });
  if (isPosix) fs.chmodSync(pyLockLoose, 0o755);

  const pyMainFresh = path.join(root, 'py-main-fresh', 'mesh');
  const pyMainLoose = path.join(root, 'py-main-loose');
  fs.mkdirSync(pyMainLoose, { recursive: true, mode: 0o755 });
  if (isPosix) fs.chmodSync(pyMainLoose, 0o755);

  const lockAndMainScript = `
import importlib.util, os, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

for lock_target in (Path(sys.argv[2]), Path(sys.argv[3])):
    handle = mod.acquire_lock("perm_check", ttl_ms=2000, timeout_ms=2000, mesh_dir=lock_target)
    mod.release_lock(handle)

for main_target in (sys.argv[4], sys.argv[5]):
    os.environ["INTERCOM_MESH_DIR"] = main_target
    mod.main()

print("LOCK_AND_MAIN_OK")
`;
  const lockMainOut = execFileSync(
    'python3',
    ['-B', '-c', lockAndMainScript, PY_SDK_PATH, pyLockFresh, pyLockLoose, pyMainFresh, pyMainLoose],
    {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
      encoding: 'utf8'
    }
  );
  assert.ok(lockMainOut.includes('LOCK_AND_MAIN_OK'));
  assertMode700(pyLockFresh, 'python acquire_lock fresh mesh_dir');
  assertMode700(pyLockLoose, 'python acquire_lock existing 0o755 mesh_dir');
  assertMode700(pyMainFresh, 'python main fresh mesh_dir');
  assertMode700(pyMainLoose, 'python main existing 0o755 mesh_dir');

  // 3. Node ensureMeshDirs: fresh creation and existing 0o755 tightening
  const nodeFresh = path.join(root, 'node-fresh', 'mesh');
  ensureMeshDirs(nodeFresh);
  assertMode700(nodeFresh, 'node ensureMeshDirs fresh meshDir');
  assertMode700(path.join(nodeFresh, 'inbox'), 'node ensureMeshDirs fresh inbox');

  const nodeLoose = path.join(root, 'node-loose');
  const nodeLooseInbox = path.join(nodeLoose, 'inbox');
  fs.mkdirSync(nodeLooseInbox, { recursive: true, mode: 0o755 });
  if (isPosix) {
    fs.chmodSync(nodeLoose, 0o755);
    fs.chmodSync(nodeLooseInbox, 0o755);
  }
  ensureMeshDirs(nodeLoose);
  assertMode700(nodeLoose, 'node ensureMeshDirs existing 0o755 meshDir');
  assertMode700(nodeLooseInbox, 'node ensureMeshDirs existing 0o755 inbox');
});

test('antigravity-sdk.py & mesh.js: rejects symlinked, dangling-symlink, and non-directory mesh roots', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-mesh-symlink-');
  const outsideTarget = path.join(root, 'outside-mesh-target');
  fs.mkdirSync(outsideTarget, { recursive: true });

  const symlinkMesh = path.join(root, 'mesh-symlink');
  fs.symlinkSync(outsideTarget, symlinkMesh, 'dir');

  const danglingMesh = path.join(root, 'mesh-dangling-symlink');
  fs.symlinkSync(path.join(root, 'does-not-exist-target'), danglingMesh, 'dir');

  const fileMesh = path.join(root, 'mesh-regular-file');
  fs.writeFileSync(fileMesh, 'not a directory', 'utf8');

  // 1. Python module import rejects symlink, dangling symlink, and regular file with SecurityError
  const importRejectScript = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
try:
    spec.loader.exec_module(mod)
    raise AssertionError("Expected SecurityError during module import")
except Exception as err:
    assert type(err).__name__ == "SecurityError", f"Expected SecurityError, got {type(err).__name__}: {err}"
    print("IMPORT_REJECTED_OK")
`;
  for (const badPath of [symlinkMesh, danglingMesh, fileMesh]) {
    const out = execFileSync('python3', ['-B', '-c', importRejectScript, PY_SDK_PATH], {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: badPath },
      encoding: 'utf8'
    });
    assert.ok(out.includes('IMPORT_REJECTED_OK'), `Import should reject ${badPath}`);
  }

  // 2. Python acquire_lock and main reject symlink, dangling symlink, and regular file with SecurityError
  const runtimeRejectScript = `
import importlib.util, os, sys
from pathlib import Path

spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

for bad in sys.argv[2:]:
    bad_path = Path(bad)
    try:
        mod.acquire_lock("symlink_check", ttl_ms=1000, timeout_ms=500, mesh_dir=bad_path)
        raise AssertionError(f"Expected SecurityError from acquire_lock for {bad}")
    except mod.SecurityError:
        pass

    os.environ["INTERCOM_MESH_DIR"] = bad
    try:
        mod.main()
        raise AssertionError(f"Expected SecurityError from main for {bad}")
    except mod.SecurityError:
        pass

print("RUNTIME_REJECTED_OK")
`;
  const runtimeOut = execFileSync(
    'python3',
    ['-B', '-c', runtimeRejectScript, PY_SDK_PATH, symlinkMesh, danglingMesh, fileMesh],
    {
      cwd: root,
      env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
      encoding: 'utf8'
    }
  );
  assert.ok(runtimeOut.includes('RUNTIME_REJECTED_OK'));

  // 3. Node ensureMeshDirs rejects symlink and dangling symlink with SecurityError
  assert.throws(() => ensureMeshDirs(symlinkMesh), SecurityError);
  assert.throws(() => ensureMeshDirs(danglingMesh), SecurityError);
});

test('antigravity-sdk.py: preserves exact mixed-case agent names for discrete inboxes and tombstones while keeping lowercase legacy fallback', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-py-mixed-case-');
  const workspaceRoot = path.join(root, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const agentName = 'AgentAlpha';
  const msgGlobalKeep = writeMessageSync(
    agentName,
    { sender: 'node-orch', payload: { message: 'Keep global' } },
    { meshDir }
  );
  const msgGlobalTomb = writeMessageSync(
    agentName,
    { sender: 'node-orch', payload: { message: 'Tombstoned global' } },
    { meshDir }
  );

  // Verify Node wrote using exact validated casing
  assert.ok(
    msgGlobalKeep.path.includes(path.join('inbox', agentName)),
    `Expected exact-case discrete inbox path, got ${msgGlobalKeep.path}`
  );

  // Write a workspace discrete message using exact validated casing
  const wsInbox = path.join(workspaceRoot, '.agents', 'mesh', 'inbox', agentName);
  fs.mkdirSync(wsInbox, { recursive: true });
  fs.writeFileSync(
    path.join(wsInbox, '1700000000003_mixed-ws-keep.json'),
    JSON.stringify({
      id: 'mixed-ws-keep',
      sender: 'ws-orch',
      payload: { message: 'Keep workspace' }
    }),
    'utf8'
  );

  // Record tombstone via Node (writes tombstones/AgentAlpha.json)
  recordAckTombstonesSync(agentName, [msgGlobalTomb.messageId], { meshDir });
  assert.strictEqual(
    fs.existsSync(path.join(meshDir, 'tombstones', `${agentName}.json`)),
    true,
    'Node should write exact-case tombstone file'
  );

  // Write legacy monolithic file via Node getInboxFile (lowercase agentalpha.json)
  const legacyPath = getInboxFile(agentName, meshDir);
  assert.strictEqual(path.basename(legacyPath), 'agentalpha.json');
  fs.writeFileSync(
    legacyPath,
    JSON.stringify(
      [
        {
          id: 'mixed-legacy-keep',
          from: 'legacy-sender',
          message: 'Legacy lowercase fallback message',
          read: false
        }
      ],
      null,
      2
    ),
    'utf8'
  );

  const pyScript = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
msgs = mod.check_inbox(sys.argv[2])
print(json.dumps([m.get("id") for m in msgs]))
`;

  const out = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, agentName], {
    cwd: workspaceRoot,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  const ids = JSON.parse(out.trim());
  assert.ok(ids.includes(msgGlobalKeep.messageId), `Expected ${msgGlobalKeep.messageId} in ${JSON.stringify(ids)}`);
  assert.ok(ids.includes('mixed-ws-keep'), `Expected mixed-ws-keep in ${JSON.stringify(ids)}`);
  assert.ok(ids.includes('mixed-legacy-keep'), `Expected mixed-legacy-keep in ${JSON.stringify(ids)}`);
  assert.strictEqual(
    ids.includes(msgGlobalTomb.messageId),
    false,
    `Expected tombstoned message to be suppressed, got ${JSON.stringify(ids)}`
  );

  // Legacy monolithic file should be marked read after Python check_inbox
  const legacyAfter = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
  assert.strictEqual(legacyAfter[0].read, true);

  // Verify home mesh fallback (when INTERCOM_MESH_DIR is unset) also preserves exact casing
  const fakeHome = path.join(root, 'fake-home');
  const homeMeshDir = path.join(fakeHome, '.intercom-global', 'mesh');
  ensureMeshDirs(homeMeshDir);
  const homeKeep = writeMessageSync(
    agentName,
    { sender: 'home-orch', payload: { message: 'Home keep' } },
    { meshDir: homeMeshDir }
  );
  const homeTomb = writeMessageSync(
    agentName,
    { sender: 'home-orch', payload: { message: 'Home tomb' } },
    { meshDir: homeMeshDir }
  );
  recordAckTombstonesSync(agentName, [homeTomb.messageId], { meshDir: homeMeshDir });

  const envWithoutMeshDir = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  delete envWithoutMeshDir.INTERCOM_MESH_DIR;
  const emptyCwd = path.join(root, 'empty-cwd');
  fs.mkdirSync(emptyCwd, { recursive: true });

  const homeOut = execFileSync('python3', ['-B', '-c', pyScript, PY_SDK_PATH, agentName], {
    cwd: emptyCwd,
    env: envWithoutMeshDir,
    encoding: 'utf8'
  });
  const homeIds = JSON.parse(homeOut.trim());
  assert.deepStrictEqual(homeIds, [homeKeep.messageId]);
});
