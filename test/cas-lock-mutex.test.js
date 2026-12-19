// test/cas-lock-mutex.test.js - Fail-Closed Ownership Verification & 16-Worker Contention Tests
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  acquireLock,
  releaseLock,
  acquireLockSync,
  releaseLockSync,
  verifyLockOwnershipAsync,
  verifyLockOwnershipSync
} = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const IS_POSIX = process.platform !== 'win32';

test('verifyLockOwnershipAsync & Sync fail closed on ENOENT, EACCES, missing token, and token mismatch', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cas-mutex-1-');
  const lockDir = path.join(meshDir, 'locks', 'fail_closed.lock');
  const metaFile = path.join(lockDir, 'metadata.json');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });

  // 1. ENOENT on metadata.json (even when lockDir exists!) MUST return false
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, 'tok-1'), false);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, 'tok-1'), false);

  // 2. Missing/empty token argument MUST return false
  fs.writeFileSync(metaFile, JSON.stringify({ token: 'tok-1', pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, ''), false);
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, null), false);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, ''), false);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, undefined), false);

  // 3. Mismatched token MUST return false
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, 'tok-other'), false);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, 'tok-other'), false);

  // 4. Metadata missing token field MUST return false
  fs.writeFileSync(metaFile, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, 'tok-1'), false);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, 'tok-1'), false);

  // 5. Exact matching token MUST return true
  fs.writeFileSync(metaFile, JSON.stringify({ token: 'tok-1', pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, 'tok-1'), true);
  assert.equal(verifyLockOwnershipSync(metaFile, lockDir, 'tok-1'), true);

  // 6. EACCES (unreadable metadata.json) MUST return false on POSIX (non-root)
  if (IS_POSIX && typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(metaFile, 0o000);
    try {
      assert.equal(await verifyLockOwnershipAsync(metaFile, lockDir, 'tok-1'), false);
      assert.equal(verifyLockOwnershipSync(metaFile, lockDir, 'tok-1'), false);
    } finally {
      fs.chmodSync(metaFile, 0o600);
    }
  }
});

test('CAS lock acquisition writes { token, pid, acquiredAt } metadata and release fails closed on wrong token', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cas-mutex-2-');
  const handle = await acquireLock('meta_schema_res', 5000, { meshDir });

  try {
    const metaPath = path.join(handle.lockDir, 'metadata.json');
    assert.ok(fs.existsSync(metaPath), 'metadata.json must exist immediately after acquireLock');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    assert.equal(meta.token, handle.token);
    assert.equal(meta.pid, process.pid);
    assert.equal(typeof meta.acquiredAt, 'number');

    // Attempt release with wrong token must NOT remove the lock
    await releaseLock({ lockDir: handle.lockDir, token: 'wrong-token' });
    assert.ok(fs.existsSync(handle.lockDir), 'releaseLock with wrong token must not delete live lock');

    // Attempt sync release with missing token must NOT remove the lock
    releaseLockSync({ lockDir: handle.lockDir, token: '' });
    assert.ok(fs.existsSync(handle.lockDir), 'releaseLockSync with empty token must not delete live lock');
  } finally {
    await releaseLock(handle);
  }
  assert.equal(fs.existsSync(handle.lockDir), false, 'lockDir must be removed after valid release');
});

test('16-worker concurrent contention: zero overlapping critical sections', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cas-mutex-16w-');
  const resource = 'mutex_16_workers';
  const WORKERS = 16;
  const CYCLES = 3;

  let active = 0;
  let maxConcurrent = 0;
  let totalSections = 0;

  const worker = async () => {
    for (let i = 0; i < CYCLES; i++) {
      const handle = await acquireLock(resource, 3000, { timeoutMs: 15000, meshDir });
      active++;
      if (active > maxConcurrent) maxConcurrent = active;
      totalSections++;

      // Hold lock briefly to expose any overlap
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 6)));

      // Verify we still exclusively own metadata.json before releasing
      const metaFile = path.join(handle.lockDir, 'metadata.json');
      const stillOwned = await verifyLockOwnershipAsync(metaFile, handle.lockDir, handle.token);
      assert.equal(stillOwned, true, 'Live lock was stolen during critical section');

      active--;
      await releaseLock(handle);
    }
  };

  await Promise.all(Array.from({ length: WORKERS }, () => worker()));

  assert.equal(maxConcurrent, 1, `Expected maxConcurrent === 1, got ${maxConcurrent}`);
  assert.equal(active, 0, 'Active holder count must return to 0');
  assert.equal(totalSections, WORKERS * CYCLES, 'All 16 workers must complete all cycles');
});

test('16-worker simultaneous stale lock reclamation: zero overlapping critical sections and zero stolen locks', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cas-stale-16w-');
  const resource = 'stale_16_workers';
  const STALE_TTL_MS = 300;
  const WORKERS = 16;

  // Abandon a lock and wait for TTL expiry
  const abandoned = await acquireLock(resource, STALE_TTL_MS, { meshDir });
  assert.ok(fs.existsSync(abandoned.lockDir));
  await new Promise((r) => setTimeout(r, STALE_TTL_MS + 120));

  let active = 0;
  let maxConcurrent = 0;
  let completed = 0;
  let stolenCount = 0;

  const contender = async () => {
    const handle = await acquireLock(resource, 3000, { timeoutMs: 15000, meshDir });
    active++;
    if (active > maxConcurrent) maxConcurrent = active;

    await new Promise((r) => setTimeout(r, 8 + Math.floor(Math.random() * 8)));

    const metaFile = path.join(handle.lockDir, 'metadata.json');
    const stillOwned = await verifyLockOwnershipAsync(metaFile, handle.lockDir, handle.token);
    if (!stillOwned) stolenCount++;

    completed++;
    active--;
    await releaseLock(handle);
  };

  await Promise.all(Array.from({ length: WORKERS }, () => contender()));

  assert.equal(maxConcurrent, 1, `Stale reclamation race: maxConcurrent was ${maxConcurrent}`);
  assert.equal(stolenCount, 0, `Detected ${stolenCount} stolen lock(s) during stale reclamation`);
  assert.equal(completed, WORKERS, `Expected all ${WORKERS} workers to acquire and release sequentially`);
  assert.equal(active, 0);
});

test('Sync stale lock reclamation recovers expired lock and preserves ownership token', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cas-sync-stale-');
  const resource = 'sync_stale_res';
  const abandoned = acquireLockSync(resource, 250, { meshDir });
  assert.ok(fs.existsSync(abandoned.lockDir));

  await new Promise((r) => setTimeout(r, 350));

  const recovered = acquireLockSync(resource, 3000, { timeoutMs: 3000, meshDir });
  assert.notEqual(recovered.token, abandoned.token);
  const metaFile = path.join(recovered.lockDir, 'metadata.json');
  assert.equal(verifyLockOwnershipSync(metaFile, recovered.lockDir, recovered.token), true);
  assert.equal(verifyLockOwnershipSync(metaFile, recovered.lockDir, abandoned.token), false);

  // Old holder attempting release must not touch recovered lock
  releaseLockSync(abandoned);
  assert.ok(fs.existsSync(recovered.lockDir), 'Abandoned holder must not release recovered lock');

  releaseLockSync(recovered);
  assert.equal(fs.existsSync(recovered.lockDir), false);
});
