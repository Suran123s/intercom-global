// test/antigravity-bridge.test.js - Unit and Integration Tests for Antigravity Bridge
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const {
  getAntigravityConfig,
  resetAntigravityConfigCache,
  getDualMailboxDirs,
  routeMessageToAntigravity,
  readAntigravityInboxSync
} = require('../src/bridges/antigravity-bridge');
const { withLock, ensureMeshDirs } = require('../src/core/mesh');
const { SecurityError } = require('../src/core/safe-fs');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const PY_SDK_PATH = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

async function startLoopbackHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address();
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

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

test('antigravity-bridge: getAntigravityConfig parses window.__APP_CONFIG__, caches online response, and honors forceRefresh', async (t) => {
  resetAntigravityConfigCache();
  t.after(() => resetAntigravityConfigCache());

  let requestCount = 0;
  const { baseUrl } = await startLoopbackHttpServer(t, (_req, res) => {
    requestCount++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<html><script>window.__APP_CONFIG__ = {"csrfToken":"tok-${requestCount}","version":"2.0"};</script></html>`
    );
  });

  const url = `${baseUrl}/app`;
  const first = await getAntigravityConfig({ url, timeoutMs: 1000 });
  assert.strictEqual(first.online, true);
  assert.strictEqual(first.csrfToken, 'tok-1');
  assert.deepStrictEqual(first.config, { csrfToken: 'tok-1', version: '2.0' });
  assert.strictEqual(first.url, url);
  assert.strictEqual(requestCount, 1);

  // Second call hits online configCache without making an HTTP request
  const cached = await getAntigravityConfig({ url, timeoutMs: 1000 });
  assert.strictEqual(cached.online, true);
  assert.strictEqual(cached.csrfToken, 'tok-1');
  assert.strictEqual(requestCount, 1);

  // forceRefresh bypasses cache and updates existing entry
  const refreshed = await getAntigravityConfig({ url, timeoutMs: 1000, forceRefresh: true });
  assert.strictEqual(refreshed.online, true);
  assert.strictEqual(refreshed.csrfToken, 'tok-2');
  assert.deepStrictEqual(refreshed.config, { csrfToken: 'tok-2', version: '2.0' });
  assert.strictEqual(requestCount, 2);
});

test('antigravity-bridge: getAntigravityConfig falls back to standalone csrfToken and handles tokenless 200 HTML', async (t) => {
  resetAntigravityConfigCache();
  t.after(() => resetAntigravityConfigCache());

  const { baseUrl } = await startLoopbackHttpServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/fallback') {
      res.end('<html><script>window.__APP_CONFIG__ = {invalid json}; const csrfToken = "fallback-csrf-99";</script></html>');
      return;
    }
    res.end('<html><body>No token here</body></html>');
  });

  const fallbackRes = await getAntigravityConfig({ url: `${baseUrl}/fallback`, timeoutMs: 1000 });
  assert.strictEqual(fallbackRes.online, true);
  assert.strictEqual(fallbackRes.csrfToken, 'fallback-csrf-99');
  assert.deepStrictEqual(fallbackRes.config, { csrfToken: 'fallback-csrf-99' });

  const emptyRes = await getAntigravityConfig({ url: `${baseUrl}/empty`, timeoutMs: 1000 });
  assert.strictEqual(emptyRes.online, true);
  assert.strictEqual(emptyRes.csrfToken, null);
  assert.deepStrictEqual(emptyRes.config, { csrfToken: null });
});

test('antigravity-bridge: getAntigravityConfig handles non-2xx responses, offline cache hits, and forceRefresh recovery', async (t) => {
  resetAntigravityConfigCache();
  t.after(() => resetAntigravityConfigCache());

  let requestCount = 0;
  let statusCode = 503;
  const { baseUrl } = await startLoopbackHttpServer(t, (_req, res) => {
    requestCount++;
    res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
    if (statusCode >= 200 && statusCode < 400) {
      res.end('<script>window.__APP_CONFIG__ = {"csrfToken":"recovered-tok"};</script>');
    } else {
      res.end('Service Unavailable');
    }
  });

  const url = `${baseUrl}/status`;
  const offlineFirst = await getAntigravityConfig({ url, timeoutMs: 1000 });
  assert.strictEqual(offlineFirst.online, false);
  assert.strictEqual(offlineFirst.csrfToken, null);
  assert.strictEqual(offlineFirst.config, null);
  assert.strictEqual(offlineFirst.error, 'HTTP 503');
  assert.strictEqual(requestCount, 1);

  // Subsequent call hits offlineCache without hitting server
  const offlineCached = await getAntigravityConfig({ url, timeoutMs: 1000 });
  assert.strictEqual(offlineCached.online, false);
  assert.strictEqual(offlineCached.error, 'HTTP 503');
  assert.strictEqual(requestCount, 1);

  // Recover with forceRefresh once server returns 200
  statusCode = 200;
  const recovered = await getAntigravityConfig({ url, timeoutMs: 1000, forceRefresh: true });
  assert.strictEqual(recovered.online, true);
  assert.strictEqual(recovered.csrfToken, 'recovered-tok');
  assert.strictEqual(requestCount, 2);
});

test('antigravity-bridge: getAntigravityConfig enforces request timeout and maxResponseBytes cap truncation', async (t) => {
  resetAntigravityConfigCache();
  t.after(() => resetAntigravityConfigCache());

  const { baseUrl } = await startLoopbackHttpServer(t, (req, res) => {
    if (req.url === '/slow') {
      // Intentionally hang without ending the response so client timeout triggers
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('x'.repeat(256));
  });

  const timedOut = await getAntigravityConfig({ url: `${baseUrl}/slow`, timeoutMs: 50 });
  assert.strictEqual(timedOut.online, false);
  assert.strictEqual(timedOut.error, 'Connection timeout');

  const truncated = await getAntigravityConfig({
    url: `${baseUrl}/large`,
    timeoutMs: 1000,
    maxResponseBytes: 64
  });
  assert.strictEqual(truncated.online, false);
  assert.strictEqual(truncated.error, 'Response exceeded 64 byte cap');
});

test('antigravity-bridge: getAntigravityConfig evicts oldest URL entries when maxCacheEntries is exceeded', async (t) => {
  resetAntigravityConfigCache();
  t.after(() => resetAntigravityConfigCache());

  const hits = new Map();
  const { baseUrl } = await startLoopbackHttpServer(t, (req, res) => {
    hits.set(req.url, (hits.get(req.url) || 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<script>window.__APP_CONFIG__ = {"csrfToken":"tok-${req.url.slice(1)}-${hits.get(req.url)}"};</script>`);
  });

  const urlA = `${baseUrl}/a`;
  const urlB = `${baseUrl}/b`;
  const urlC = `${baseUrl}/c`;

  const resA1 = await getAntigravityConfig({ url: urlA, maxCacheEntries: 2 });
  const resB1 = await getAntigravityConfig({ url: urlB, maxCacheEntries: 2 });
  assert.strictEqual(resA1.csrfToken, 'tok-a-1');
  assert.strictEqual(resB1.csrfToken, 'tok-b-1');
  assert.strictEqual(hits.get('/a'), 1);
  assert.strictEqual(hits.get('/b'), 1);

  // Adding urlC with maxCacheEntries=2 evicts oldest entry (urlA)
  const resC1 = await getAntigravityConfig({ url: urlC, maxCacheEntries: 2 });
  assert.strictEqual(resC1.csrfToken, 'tok-c-1');
  assert.strictEqual(hits.get('/c'), 1);

  // urlB is still cached (hit count remains 1)
  const resB2 = await getAntigravityConfig({ url: urlB, maxCacheEntries: 2 });
  assert.strictEqual(resB2.csrfToken, 'tok-b-1');
  assert.strictEqual(hits.get('/b'), 1);

  // urlA was evicted and must re-fetch from server (hit count becomes 2)
  const resA2 = await getAntigravityConfig({ url: urlA, maxCacheEntries: 2 });
  assert.strictEqual(resA2.csrfToken, 'tok-a-2');
  assert.strictEqual(hits.get('/a'), 2);
});

test('antigravity-bridge: getAntigravityConfig validates URL security and handles loopback HTTPS option cleanly', async (t) => {
  resetAntigravityConfigCache();
  const prevInsecureTls = process.env.ANTIGRAVITY_ALLOW_INSECURE_TLS;
  t.after(() => {
    resetAntigravityConfigCache();
    if (prevInsecureTls === undefined) delete process.env.ANTIGRAVITY_ALLOW_INSECURE_TLS;
    else process.env.ANTIGRAVITY_ALLOW_INSECURE_TLS = prevInsecureTls;
  });

  await assert.rejects(() => getAntigravityConfig({ url: 'not-a-valid-url' }), SecurityError);
  await assert.rejects(() => getAntigravityConfig({ url: 'ftp://127.0.0.1:8080/' }), SecurityError);
  await assert.rejects(() => getAntigravityConfig({ url: 'http://example.com/' }), SecurityError);

  // Obtain an unused ephemeral loopback port (bound then immediately closed) to exercise HTTPS + ECONNREFUSED path without probing any fixed port
  const probeServer = http.createServer();
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const unusedPort = probeServer.address().port;
  await new Promise((resolve) => probeServer.close(resolve));

  process.env.ANTIGRAVITY_ALLOW_INSECURE_TLS = '1';
  const offlineHttps = await getAntigravityConfig({
    url: `https://127.0.0.1:${unusedPort}/`,
    timeoutMs: 500
  });
  assert.strictEqual(offlineHttps.online, false);
  assert.strictEqual(offlineHttps.csrfToken, null);
  assert.strictEqual(typeof offlineHttps.error, 'string');
  assert.ok(offlineHttps.error.length > 0);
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
