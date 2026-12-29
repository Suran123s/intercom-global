const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const {
  getInboxFile,
  getChannelFile,
  sanitizeName,
  readInbox,
  readInboxSync,
  readInboxAsync,
  updateDiscreteEnvelopeAsync,
  writeMessage,
  writeMessageSync,
  writeMessagesBatch,
  writeMessagesBatchSync,
  acquireLock,
  acquireLockSync,
  releaseLock,
  releaseLockSync,
  resolveSafePath,
  sanitizeWindowsPath,
  HandoffCoordinator,
  HeartbeatRegistry,
  SecurityError,
  safeLstat,
  safeReaddir,
  safeReadFile,
  safeReadFileSync,
  safeWriteFile,
  safeAppendFile,
  safeAppendFileSync,
  safeRename,
  safeRenameSync,
  safeUnlink,
  safeUnlinkSync,
  safeMkdir,
  safeMkdirSync,
  atomicWriteFile,
  atomicWriteFileSync,
  clearChannel
} = require('../src/core/mesh');
const {
  safeWriteFileSync,
  safeReaddirSync,
  safeAtomicWriteFile
} = require('../src/core/safe-fs');
const { MessageEnvelope } = require('../src/core/message');
const { registerAgent, unregisterAgent, getAgentState } = require('../src/core/registry');
const {
  enqueueDlq,
  getDlq,
  getDlqAsync,
  clearDlq,
  clearDlqAsync,
  getDlqMessage,
  deleteDlqMessage,
  getMessageStatus,
  getMessageStatusAsync,
  getPoisonedDlqMessage,
  getPoisonedDlqMessageAsync,
  updateMessageStatus,
  updateMessageStatusAsync,
  VALID_MESSAGE_STATUSES
} = require('../src/core/dlq');
const {
  getA2ATask,
  getA2ATaskAsync,
  loadTaskFromDisk,
  loadTaskFromDiskAsync,
  pruneExpiredTaskFiles,
  pruneExpiredTaskFilesAsync,
  persistTaskRecord,
  clearA2ATaskCache
} = require('../src/bridges/a2a');
const { PiIntercomClient, loadOrCreateBrokerSecret } = require('../src/bridges/pi-intercom');
const { saveCacheAtomic } = require('../src/live-scraper');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');
const { SessionLedgerSync } = require('../src/core/session-sync');
const { recordSubagentUse } = require('../src/core/governance');
const { Interrupter } = require('../src/core/interrupter');
const { IntercomDaemon } = require('../src/core/daemon');
const {
  getAntigravityConfig,
  routeMessageToAntigravity,
  readAntigravityInboxSync
} = require('../src/bridges/antigravity-bridge');



test('sanitizeName strips directory traversal sequences and unsafe characters', () => {
  assert.strictEqual(sanitizeName('../../etc/passwd'), 'passwd');
  assert.strictEqual(sanitizeName('..\\..\\windows\\system32'), 'system32');
  assert.strictEqual(sanitizeName('../../../'), 'unknown');
  assert.strictEqual(sanitizeName('valid_agent-1'), 'valid_agent-1');
  assert.strictEqual(sanitizeName('agent/name'), 'name');
  assert.strictEqual(sanitizeName('session/id'), 'id');
});

test('getInboxFile restricts files inside MESH_DIR', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-inbox-');
  const file1 = getInboxFile('../../etc/passwd');
  assert.strictEqual(path.dirname(file1), path.resolve(meshDir));
  assert.strictEqual(path.basename(file1), 'passwd.json');

  const file2 = getInboxFile('../evil_agent#../evil_session');
  assert.strictEqual(path.dirname(file2), path.resolve(meshDir));
  assert.strictEqual(path.basename(file2), 'evil_agent-evil_session.json');
});

test('getChannelFile restricts files inside MESH_DIR/channels', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-chan-');
  const CHANNELS_DIR = path.join(meshDir, 'channels');
  const file = getChannelFile('../../secret');
  assert.strictEqual(path.dirname(file), path.resolve(CHANNELS_DIR));
  assert.strictEqual(path.basename(file), 'secret.jsonl');
});

test('PiIntercomClient sanitizes agent name and incoming message sender name', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-pi-');
  const client = new PiIntercomClient({ name: '../../malicious-agent', meshDir, logger: () => {} });
  assert.strictEqual(client.name, 'malicious-agent');

  // Register authenticated session for the sanitized sender
  client.handleMessage(client._signFrame({
    type: 'sessions',
    sessions: [
      { id: 'pi-attacker-1', name: 'attacker', model: 'pi' }
    ]
  }));

  const testMsg = {
    type: 'message',
    from: { id: 'pi-attacker-1', name: '../../attacker' },
    message: { content: { text: 'test payload' } },
    auth: { token: client.brokerToken }
  };

  client.sendMessage = () => {};
  client.handleMessage(testMsg);
  await client.flushInboundQueue();

  const inbox = readInbox('malicious-agent');
  assert.strictEqual(inbox.length, 1);
  assert.strictEqual(inbox[0].from, 'pi:attacker');
  assert.strictEqual(inbox[0].message, 'test payload');
});

// =====================================================================
// Solution 1: Directory CAS Lock Hardening & Fenced Reclamation
// ============================================================================

test('CAS Lock: cas_corrupt_meta_reclaim reclaims 0-byte and truncated metadata.json in async & sync paths', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lock-corrupt-');
  const locksDir = path.join(meshDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  // 1. Async path with 0-byte metadata.json
  const asyncLockDir = path.join(locksDir, 'corrupt_async.lock');
  fs.mkdirSync(asyncLockDir);
  fs.writeFileSync(path.join(asyncLockDir, 'metadata.json'), '', 'utf8');
  const pastTime = new Date(Date.now() - 2000);
  fs.utimesSync(asyncLockDir, pastTime, pastTime);

  const handleAsync = await acquireLock('corrupt_async', 300, { timeoutMs: 2500, meshDir });
  assert.ok(handleAsync && handleAsync.token);
  await releaseLock(handleAsync);
  assert.strictEqual(fs.existsSync(asyncLockDir), false);

  // 2. Sync path with truncated JSON metadata.json
  const syncLockDir = path.join(locksDir, 'corrupt_sync.lock');
  fs.mkdirSync(syncLockDir);
  fs.writeFileSync(path.join(syncLockDir, 'metadata.json'), '{"ownerPid":123,"created', 'utf8');
  fs.utimesSync(syncLockDir, pastTime, pastTime);

  const handleSync = acquireLockSync('corrupt_sync', 300, { timeoutMs: 2500, meshDir });
  assert.ok(handleSync && handleSync.token);
  releaseLockSync(handleSync);
  assert.strictEqual(fs.existsSync(syncLockDir), false);
});

test('CAS Lock: late releaseLock and releaseLockSync fail closed on ENOENT, corrupt metadata, and token mismatch', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lock-failclosed-');
  const locksDir = path.join(meshDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  // Simulate a newly created lock directory where new holder has not yet written metadata.json
  const activeLockDir = path.join(locksDir, 'shared_res.lock');
  fs.mkdirSync(activeLockDir);

  const staleHandle = {
    lockDir: activeLockDir,
    resourceName: 'shared_res',
    token: 'expired-holder-token',
    ownerPid: process.pid
  };

  // Neither async nor sync late release may delete a lock directory missing metadata.json (ENOENT)
  await releaseLock(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Async late release must not delete lock dir on ENOENT');
  releaseLockSync(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Sync late release must not delete lock dir on ENOENT');

  // Corrupt metadata.json -> must also fail closed
  fs.writeFileSync(path.join(activeLockDir, 'metadata.json'), '{broken', 'utf8');
  await releaseLock(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Async late release must not delete lock dir on corrupt metadata');
  releaseLockSync(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Sync late release must not delete lock dir on corrupt metadata');

  // Missing token in metadata.json -> must also fail closed
  fs.writeFileSync(path.join(activeLockDir, 'metadata.json'), JSON.stringify({ ownerPid: process.pid, createdAt: Date.now() }), 'utf8');
  await releaseLock(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Async late release must not delete lock dir when meta.token is missing');
  releaseLockSync(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Sync late release must not delete lock dir when meta.token is missing');

  // Active lock owned by another token -> must also fail closed
  fs.writeFileSync(path.join(activeLockDir, 'metadata.json'), JSON.stringify({
    ownerPid: process.pid,
    createdAt: Date.now(),
    ttlMs: 5000,
    resourceName: 'shared_res',
    token: 'live-new-holder-token'
  }), 'utf8');
  await releaseLock(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Async late release must not delete active lock with different token');
  releaseLockSync(staleHandle);
  assert.strictEqual(fs.existsSync(activeLockDir), true, 'Sync late release must not delete active lock with different token');
});

test('CAS Lock: expired .reclaim guard directory does not deadlock stale lock recovery', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lock-guard-ttl-');
  const locksDir = path.join(meshDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  const lockDir = path.join(locksDir, 'guarded_res.lock');
  const guardDir = `${lockDir}.reclaim`;
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'metadata.json'), JSON.stringify({
    ownerPid: process.pid,
    createdAt: Date.now() - 5000,
    ttlMs: 300,
    resourceName: 'guarded_res',
    token: 'old-token'
  }), 'utf8');

  // Simulate crashed reclaimer leaving an expired .reclaim guard directory
  fs.mkdirSync(guardDir);
  const oldTime = new Date(Date.now() - 5000);
  fs.utimesSync(guardDir, oldTime, oldTime);

  const handle = await acquireLock('guarded_res', 2000, { timeoutMs: 2500, meshDir });
  assert.ok(handle && handle.token && handle.token !== 'old-token');
  await releaseLock(handle);
  assert.strictEqual(fs.existsSync(lockDir), false);
});

// ============================================================================
// Solution 2: Safe Filesystem Wrapper, POSIX Modes, Symlinks & Path Guards
// ============================================================================

test('Safe FS: enforces owner-only POSIX modes (0o700 dirs, 0o600 files) across core modules', async (t) => {
  if (process.platform === 'win32') return;
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-modes-');

  const msgRes = await writeMessage('alice', {
    sender: 'bob',
    recipient: 'alice',
    payload: { message: 'private payload' }
  }, { meshDir });
  assert.strictEqual(fs.statSync(path.dirname(msgRes.path)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(msgRes.path).mode & 0o777, 0o600);

  const lock = await acquireLock('mode_lock', 3000, { meshDir });
  assert.strictEqual(fs.statSync(lock.lockDir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(lock.lockDir, 'metadata.json')).mode & 0o777, 0o600);
  await releaseLock(lock);

  await registerAgent({ name: 'reg_agent', meshDir });
  const regPath = path.join(meshDir, 'registry', 'reg_agent.json');
  assert.strictEqual(fs.statSync(path.dirname(regPath)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(regPath).mode & 0o777, 0o600);

  enqueueDlq({ id: 'dlq_mode_1', to: 'alice', from: 'bob', message: 'fail' }, 'EBUSY');
  const dlqPath = path.join(meshDir, 'dlq', 'dlq_mode_1.json');
  assert.strictEqual(fs.statSync(path.dirname(dlqPath)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(dlqPath).mode & 0o777, 0o600);

  recordSubagentUse('gov_worker', 'SMALL');
  const govPath = path.join(meshDir, 'registry', 'reuse-tracker.json');
  assert.strictEqual(fs.statSync(govPath).mode & 0o777, 0o600);

  const interrupter = new Interrupter({ meshDir });
  await interrupter.interruptAgent('alice', 'pivot', { mode: 'mesh', skipHttp: true });
  const flagPath = path.join(meshDir, 'interrupts', 'alice.flag');
  assert.strictEqual(fs.statSync(path.dirname(flagPath)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(flagPath).mode & 0o777, 0o600);

  const ledger = new SessionLedgerSync(meshDir);
  ledger.recordSession({ sessionId: 'sess_mode_1', agent: 'alice' });
  const sessPath = path.join(meshDir, 'sessions', 'sess_mode_1.json');
  assert.strictEqual(fs.statSync(path.dirname(sessPath)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(sessPath).mode & 0o777, 0o600);

  const daemon = new IntercomDaemon({ port: 49999 });
  daemon.writePidFile();
  const pidPath = path.join(meshDir, 'daemon.pid');
  const portPidPath = path.join(meshDir, 'daemon.49999.pid');
  assert.strictEqual(fs.statSync(pidPath).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(portPidPath).mode & 0o777, 0o600);
  daemon.removePidFile();
});

test('Safe FS: rejects planted symlinks inside meshDir before read, write, rename, or mkdir', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-symlink-');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(outsideSecret, JSON.stringify({ secret: 'do-not-touch' }), 'utf8');

  const inboxBase = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxBase, { recursive: true });

  // 1. Planted directory symlink
  const evilDirLink = path.join(inboxBase, 'evil_link');
  fs.symlinkSync(outsideDir, evilDirLink, 'dir');

  await assert.rejects(
    async () => writeMessage('evil_link', { sender: 'a', recipient: 'evil_link', payload: { message: 'hi' } }, { meshDir }),
    (err) => err instanceof SecurityError
  );
  assert.throws(
    () => readInboxSync('evil_link', { meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    async () => safeMkdir(path.join(evilDirLink, 'sub'), { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );

  // 2. Planted file symlink
  const normalDir = path.join(inboxBase, 'victim');
  fs.mkdirSync(normalDir, { recursive: true });
  const evilFileLink = path.join(normalDir, '1700000000000_link-id.json');
  fs.symlinkSync(outsideSecret, evilFileLink, 'file');

  await assert.rejects(
    async () => safeReadFile(evilFileLink, 'utf8', { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    async () => safeWriteFile(evilFileLink, 'overwrite', { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  const srcFile = path.join(normalDir, 'src.json');
  fs.writeFileSync(srcFile, '{}', 'utf8');
  await assert.rejects(
    async () => safeRename(srcFile, evilFileLink, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );

  // Verify outside secret was never modified
  assert.strictEqual(JSON.parse(fs.readFileSync(outsideSecret, 'utf8')).secret, 'do-not-touch');
});

test('Path Guards: resolveSafePath and sanitizeWindowsPath reject ".", DOS devices, and ASCII control chars', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-pathguard-');
  const badInputs = [
    '.',
    ' . ',
    'CON',
    'PRN',
    'AUX',
    'NUL',
    'COM1',
    'LPT9',
    'CONIN$',
    'con.json',
    'nul.txt',
    'agent\x00name',
    'agent\x07bell',
    'agent\x1b[31m',
    'agent\nnewline',
    'agent\x7fdel'
  ];

  for (const input of badInputs) {
    assert.throws(
      () => resolveSafePath(meshDir, input),
      (err) => err instanceof SecurityError,
      `resolveSafePath must reject "${JSON.stringify(input)}"`
    );
    assert.throws(
      () => sanitizeWindowsPath(meshDir, input),
      (err) => err instanceof SecurityError,
      `sanitizeWindowsPath must reject "${JSON.stringify(input)}"`
    );
  }
});

test('Strict ID validation: traversal IDs fail closed in locks, handoffs, DLQ, and session sync', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-strict-ids-');

  // Seed existing records that silent prefix stripping would otherwise collide with
  const existingDlq = enqueueDlq({ id: 'victim', to: 'alice', from: 'bob', message: 'original' }, 'EBUSY');
  assert.strictEqual(existingDlq.message, 'original');

  const ledger = new SessionLedgerSync(meshDir);
  ledger.recordSession({ sessionId: 'victim', agent: 'alice', status: 'active' });

  const coordinator = new HandoffCoordinator(meshDir);
  const ticket = await coordinator.initiateHandoff('alice', 'bob', 'task-1');

  // Locks fail closed
  await assert.rejects(() => acquireLock('../victim', 1000, { meshDir }), (err) => err instanceof SecurityError);
  assert.throws(() => acquireLockSync('../victim', 1000, { meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => acquireLock('CON', 1000, { meshDir }), (err) => err instanceof SecurityError);

  // Handoffs fail closed
  await assert.rejects(
    () => coordinator.confirmHandoff(`../${ticket.handoffId}`, 'bob'),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => coordinator.rejectHandoff(`../${ticket.handoffId}`, 'bob', 'spoof'),
    (err) => err instanceof SecurityError
  );
  assert.strictEqual(coordinator.getHandoff(ticket.handoffId).status, 'INITIATED');

  // DLQ fails closed and leaves existing record untouched
  assert.throws(
    () => enqueueDlq({ id: '../victim', to: 'alice', from: 'evil', message: 'overwritten' }, 'attack'),
    (err) => err instanceof SecurityError
  );
  assert.throws(() => getDlqMessage('../victim'), (err) => err instanceof SecurityError);
  assert.throws(() => deleteDlqMessage('../victim'), (err) => err instanceof SecurityError);
  assert.strictEqual(getDlqMessage('victim').message, 'original');

  // Session sync fails closed and leaves existing record untouched
  assert.throws(
    () => ledger.recordSession({ sessionId: '../victim', agent: 'evil', status: 'hijacked' }),
    (err) => err instanceof SecurityError
  );
  assert.throws(() => ledger.getSession('../victim'), (err) => err instanceof SecurityError);
  assert.strictEqual(ledger.getSession('victim').agent, 'alice');
});

test('Antigravity workspace mirroring stays inside meshDir by default and only mirrors when explicitly opted in', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-ag-mirror-');
  const prevCwd = process.cwd();
  const prevFlag = process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
  delete process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
  process.chdir(root);
  t.after(() => {
    process.chdir(prevCwd);
    if (prevFlag === undefined) delete process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
    else process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE = prevFlag;
  });

  const workspaceMirrorDir = path.join(root, '.agents', 'mesh', 'inbox', 'antigravity');

  await writeMessage('antigravity', { sender: 'tester', payload: { message: 'isolated-only' } }, { meshDir });
  writeMessageSync('antigravity', { sender: 'tester', payload: { message: 'isolated-sync' } }, { meshDir });
  assert.strictEqual(fs.existsSync(workspaceMirrorDir), false, 'Default writes to antigravity must not mirror outside meshDir');

  // Explicit opt-in enables mirroring
  await writeMessage('antigravity', { sender: 'tester', payload: { message: 'opted-in' } }, {
    meshDir,
    mirrorAntigravityWorkspace: true
  });
  assert.strictEqual(fs.existsSync(workspaceMirrorDir), true, 'Opt-in flag should allow workspace mirroring');
  const mirroredFiles = fs.readdirSync(workspaceMirrorDir).filter((f) => f.endsWith('.json'));
  assert.strictEqual(mirroredFiles.length, 1);
});

test('Antigravity workspace mirroring (async & sync) blocks symlinked .agents and .agents/mesh ancestors', async (t) => {
  for (const linkLevel of ['.agents', path.join('.agents', 'mesh')]) {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-ag-mirror-sym-');
    const workspaceRoot = path.join(root, 'workspace');
    const outsideTarget = path.join(root, 'outside-mirror');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });

    const prevCwd = process.cwd();
    const prevFlag = process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
    delete process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
    process.chdir(workspaceRoot);
    t.after(() => {
      process.chdir(prevCwd);
      if (prevFlag === undefined) delete process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE;
      else process.env.INTERCOM_MIRROR_ANTIGRAVITY_WORKSPACE = prevFlag;
    });

    if (linkLevel === '.agents') {
      fs.symlinkSync(outsideTarget, path.join(workspaceRoot, '.agents'));
    } else {
      fs.mkdirSync(path.join(workspaceRoot, '.agents'), { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(workspaceRoot, '.agents', 'mesh'));
    }

    await writeMessage('antigravity', { sender: 'tester', payload: { message: 'mirror-async-blocked' } }, {
      meshDir,
      mirrorAntigravityWorkspace: true
    });
    writeMessageSync('antigravity', { sender: 'tester', payload: { message: 'mirror-sync-blocked' } }, {
      meshDir,
      mirrorAntigravityWorkspace: true
    });

    // Primary meshDir inbox still receives the messages, but outsideTarget must remain completely empty
    const primaryInbox = path.join(meshDir, 'inbox', 'antigravity');
    const primaryFiles = fs.readdirSync(primaryInbox).filter((f) => f.endsWith('.json'));
    assert.strictEqual(primaryFiles.length, 2, 'Primary mesh delivery must still succeed');
    assert.deepStrictEqual(
      fs.readdirSync(outsideTarget),
      [],
      `mirrorAntigravityInbox must not write through symlinked ${linkLevel}`
    );

    // routeMessageToAntigravity must reject symlinked workspace ancestor with SecurityError
    await assert.rejects(
      () => routeMessageToAntigravity({ id: 'route_sym_test', sender: 'tester', message: 'blocked' }),
      (err) => err instanceof SecurityError,
      `routeMessageToAntigravity must reject symlinked ${linkLevel}`
    );
    assert.deepStrictEqual(
      fs.readdirSync(outsideTarget),
      [],
      `routeMessageToAntigravity must not write through symlinked ${linkLevel}`
    );

    process.chdir(prevCwd);
  }
});

// ============================================================================
// Solution 3: Envelope ID Validation & Antigravity Bridge Boundaries
// ============================================================================

test('Envelope Validation: all four inbox writers reject traversal envelope.id, invalid epochMs, and duck-typed toJSON()', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-envelope-');

  const badEnvelopeInstance = new MessageEnvelope({
    id: '../../escaped',
    sender: 'alice',
    recipient: 'bob',
    payload: { message: 'evil' }
  });

  const badDuckTyped = {
    id: '../duck-escape',
    epochMs: Date.now(),
    sender: 'alice',
    recipient: 'bob',
    toJSON() {
      return { id: this.id, epochMs: this.epochMs, sender: 'alice', recipient: 'bob', payload: { message: 'evil' } };
    }
  };

  const badEpochDuckTyped = {
    id: 'valid-id-123',
    epochMs: -5,
    toJSON() {
      return { id: this.id, epochMs: this.epochMs, sender: 'alice', recipient: 'bob', payload: { message: 'evil' } };
    }
  };

  const badDosInstance = new MessageEnvelope({
    id: 'CON',
    sender: 'alice',
    recipient: 'bob',
    payload: { message: 'evil' }
  });

  for (const bad of [badEnvelopeInstance, badDuckTyped, badEpochDuckTyped, badDosInstance]) {
    await assert.rejects(() => writeMessage('bob', bad, { meshDir }), (err) => err instanceof SecurityError);
    assert.throws(() => writeMessageSync('bob', bad, { meshDir }), (err) => err instanceof SecurityError);
    await assert.rejects(() => writeMessagesBatch('bob', [bad], { meshDir }), (err) => err instanceof SecurityError);
    assert.throws(() => writeMessagesBatchSync('bob', [bad], { meshDir }), (err) => err instanceof SecurityError);
  }
});

test('Antigravity Bridge JS: rejects traversal messageData.id, omits plaintext csrfToken, and blocks SSRF', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-sec-ag-bridge-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  // 1. Traversal messageData.id and invalid epochMs rejected
  await assert.rejects(
    () => routeMessageToAntigravity({ id: '../../evil', message: 'attack' }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => routeMessageToAntigravity({ id: 'CON', message: 'attack' }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => routeMessageToAntigravity({ id: 'valid_id', epochMs: -10, message: 'attack' }),
    (err) => err instanceof SecurityError
  );

  // 2. Non-loopback SSRF and non-HTTP schemes rejected
  const disallowedUrls = [
    'file:///etc/passwd',
    'ftp://127.0.0.1/secret',
    'http://169.254.169.254/latest/meta-data/',
    'https://example.com/',
    'http://[::ffff:169.254.169.254]/',
    'http://127.999.0.1/'
  ];
  for (const badUrl of disallowedUrls) {
    await assert.rejects(
      () => getAntigravityConfig({ url: badUrl, forceRefresh: true }),
      (err) => err instanceof SecurityError,
      `getAntigravityConfig must reject disallowed URL: ${badUrl}`
    );
  }

  // 3. Loopback HTTP server works and csrfToken is never persisted to mailbox files
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<script>window.__APP_CONFIG__ = {"csrfToken":"super-secret-live-token"};</script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const cfg = await getAntigravityConfig({ url: `http://127.0.0.1:${port}/`, forceRefresh: true });
  assert.strictEqual(cfg.online, true);
  assert.strictEqual(cfg.csrfToken, 'super-secret-live-token');

  // Even if caller passes metadata.csrfToken, routeMessageToAntigravity strips plaintext csrfToken before writing
  const receipt = await routeMessageToAntigravity({
    id: 'safe_ag_msg_1',
    sender: 'tester',
    message: 'hello',
    metadata: { csrfToken: 'should-not-persist', traceId: 't1' }
  });
  assert.strictEqual(receipt.success, true);
  for (const filePath of receipt.dualMailboxes) {
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.strictEqual(raw.includes('should-not-persist'), false, 'Plaintext csrfToken must not be written to disk');
    const parsed = JSON.parse(raw);
    assert.strictEqual(parsed.metadata.csrfToken, undefined);
    assert.strictEqual(parsed.metadata.traceId, 't1');
  }
});

test('Antigravity Bridge Python SDK: check_inbox rejects traversal/absolute agent_name and contains paths', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-ag-py-');
  const sdkPath = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

  // Plant a valid message inside meshDir/inbox/valid_agent
  const validInbox = path.join(meshDir, 'inbox', 'valid_agent');
  fs.mkdirSync(validInbox, { recursive: true });
  fs.writeFileSync(
    path.join(validInbox, '1700000000000_msg1.json'),
    JSON.stringify({ id: 'msg1', sender: 'tester', payload: { message: 'hello py' } }),
    'utf8'
  );

  // Plant an outside secret JSON that traversal would try to read
  fs.writeFileSync(path.join(root, 'outside.json'), JSON.stringify([{ id: 'secret', read: false, message: 'leak' }]), 'utf8');

  const pyScript = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

bad_names = ["../outside", "../../etc/passwd", "/etc/passwd", "a/b", "a\\\\b", "CON", "NUL", "agent\\x00bad", ""]
for bad in bad_names:
    try:
        mod.check_inbox(bad)
        raise AssertionError(f"Expected ValueError for {bad!r}")
    except ValueError:
        pass

msgs = mod.check_inbox("valid_agent")
assert len(msgs) == 1 and msgs[0]["id"] == "msg1", f"Unexpected msgs: {msgs}"
print("PY_SECURITY_OK")
`;

  const out = execFileSync('python3', ['-B', '-c', pyScript, sdkPath], {
    cwd: root,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  });
  assert.ok(out.includes('PY_SECURITY_OK'));
});

test('Antigravity Bridge Python SDK: check_inbox rejects symlinked .agents/.agents/mesh ancestors and symlinked message files', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-ag-py-sym-');
  const sdkPath = path.resolve(__dirname, '..', 'src', 'bridges', 'antigravity-sdk.py');

  // Plant a legitimate global message
  const globalInbox = path.join(meshDir, 'inbox', 'antigravity');
  fs.mkdirSync(globalInbox, { recursive: true });
  fs.writeFileSync(
    path.join(globalInbox, '1700000000001_global-ok.json'),
    JSON.stringify({ id: 'global-ok', sender: 'tester', payload: { message: 'hello global py' } }),
    'utf8'
  );

  // Outside secret directory with a message that must never be read via symlink
  const outsideDir = path.join(root, 'outside-py');
  const outsideInbox = path.join(outsideDir, 'mesh', 'inbox', 'antigravity');
  fs.mkdirSync(outsideInbox, { recursive: true });
  const outsideSecretMsg = path.join(outsideInbox, '1700000000002_outside-secret.json');
  fs.writeFileSync(
    outsideSecretMsg,
    JSON.stringify({ id: 'outside-secret', sender: 'attacker', payload: { message: 'EXFIL' } }),
    'utf8'
  );

  const pyCheck = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
msgs = mod.check_inbox("antigravity")
print(json.dumps([m["id"] for m in msgs]))
`;

  // Case 1: symlinked .agents ancestor
  const ws1 = path.join(root, 'ws-agents-sym');
  fs.mkdirSync(ws1, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(ws1, '.agents'));
  const ids1 = JSON.parse(execFileSync('python3', ['-B', '-c', pyCheck, sdkPath], {
    cwd: ws1,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  }).trim());
  assert.deepStrictEqual(ids1, ['global-ok'], 'Python check_inbox must reject symlinked .agents ancestor');

  // Case 2: symlinked .agents/mesh ancestor
  const ws2 = path.join(root, 'ws-mesh-sym');
  fs.mkdirSync(path.join(ws2, '.agents'), { recursive: true });
  fs.symlinkSync(path.join(outsideDir, 'mesh'), path.join(ws2, '.agents', 'mesh'));
  const ids2 = JSON.parse(execFileSync('python3', ['-B', '-c', pyCheck, sdkPath], {
    cwd: ws2,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  }).trim());
  assert.deepStrictEqual(ids2, ['global-ok'], 'Python check_inbox must reject symlinked .agents/mesh ancestor');

  // Case 3: symlinked message file inside legitimate workspace inbox
  const ws3 = path.join(root, 'ws-file-sym');
  const ws3Inbox = path.join(ws3, '.agents', 'mesh', 'inbox', 'antigravity');
  fs.mkdirSync(ws3Inbox, { recursive: true });
  fs.symlinkSync(outsideSecretMsg, path.join(ws3Inbox, '1700000000003_linked-secret.json'));
  fs.writeFileSync(
    path.join(ws3Inbox, '1700000000004_ws-legit.json'),
    JSON.stringify({ id: 'ws-legit', sender: 'tester', payload: { message: 'legit ws py' } }),
    'utf8'
  );
  const ids3 = JSON.parse(execFileSync('python3', ['-B', '-c', pyCheck, sdkPath], {
    cwd: ws3,
    env: { ...process.env, INTERCOM_MESH_DIR: meshDir },
    encoding: 'utf8'
  }).trim());
  assert.deepStrictEqual(ids3, ['global-ok', 'ws-legit'], 'Python check_inbox must skip symlinked message files while keeping valid ones');
});

test('live-mesh-dashboard.html enforces CSP meta tag, external JS, zero inline onclick, and WCAG landmarks', () => {
  const htmlPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf8');

  // Strict Content-Security-Policy meta tag
  assert.match(html, /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*default-src 'self'[^"]*script-src 'self'[^"]*style-src[^"]*connect-src[^"]*"/i);

  // Externalized script, no inline script bodies
  assert.match(html, /<script\s+src="\.\/live-mesh-dashboard\.js"\s+defer><\/script>/);
  assert.doesNotMatch(html, /<script(?:\s[^>]*)?>\s*[^<\s]/i);

  // Zero inline event handlers (onclick, onerror, onload, etc.)
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);

  // Accessible tablist, labels, focus-visible, and responsive media queries
  assert.match(html, /role="tablist"/);
  assert.match(html, /<button[^>]+role="tab"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /<label[^>]+for="s-from"/);
  assert.match(html, /<label[^>]+for="s-to"/);
  assert.match(html, /<label[^>]+for="s-msg"/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media\s*\(max-width:/);

  // Split inbox controls: #read-btn is labeled Mark All Read and #refresh-inbox-btn is separate
  assert.match(html, /<button[^>]+id="read-btn"[^>]*>Mark All Read<\/button>/);
  assert.match(html, /<button[^>]+id="refresh-inbox-btn"[^>]*>Refresh Inbox<\/button>/);

  // Polled panels omit aria-live="polite"; dedicated #sr-status live region is present
  assert.match(html, /<div\s+id="message-list"\s*>/);
  assert.match(html, /<div\s+id="channels-list"\s*>/);
  assert.match(html, /<div\s+id="health-list"\s*>/);
  assert.match(html, /<div\s+id="dlq-list"\s*>/);
  assert.doesNotMatch(html, /id="(?:message-list|channels-list|health-list|dlq-list)"[^>]*aria-live=/i);
  assert.match(html, /<div[^>]+id="sr-status"[^>]+role="status"[^>]+aria-live="polite"/);

  // Accessible header token UI with masked password input, Save & Connect, and Clear
  assert.match(html, /<button[^>]+id="btn-token-toggle"[^>]+aria-controls="token-panel"/);
  assert.match(html, /<form[^>]+id="token-panel"/);
  assert.match(html, /<label[^>]+for="token-input"/);
  assert.match(html, /<input[^>]+id="token-input"[^>]+type="password"/);
  assert.match(html, /<button[^>]+id="btn-token-save"/);
  assert.match(html, /<button[^>]+id="btn-token-clear"/);

  // WCAG 2.1 AA: prefers-reduced-motion disables animations and transitions
  assert.match(html, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?animation:\s*none[\s\S]*?transition:\s*none[\s\S]*?\}/);

  // WCAG 2.1 AA: .btn-primary:hover achieves >= 4.5:1 contrast with #ffffff text
  const hoverMatch = html.match(/\.btn-primary:hover\s*\{[^}]*background:\s*(#[0-9a-fA-F]{6})/);
  assert.ok(hoverMatch, 'Expected hex background color on .btn-primary:hover');
  const hexToRgb = (hex) => [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16)
  ];
  const relativeLuminance = ([r, g, b]) => {
    const [rs, gs, bs] = [r, g, b].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
  };
  const bgLum = relativeLuminance(hexToRgb(hoverMatch[1]));
  const whiteLum = relativeLuminance([255, 255, 255]);
  const contrastRatio = (Math.max(bgLum, whiteLum) + 0.05) / (Math.min(bgLum, whiteLum) + 0.05);
  assert.ok(
    contrastRatio >= 4.5,
    `Expected .btn-primary:hover (${hoverMatch[1]}) contrast with #ffffff to be >= 4.5:1, got ${contrastRatio.toFixed(2)}:1`
  );
});

test('live-mesh-dashboard.js avoids innerHTML interpolation, escapes single quotes in escHtml, and allowlists statuses', () => {
  const jsPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.js');
  const js = fs.readFileSync(jsPath, 'utf8');

  // Zero innerHTML or inline onclick usage
  assert.doesNotMatch(js, /\.innerHTML\s*[+]?=/);
  assert.doesNotMatch(js, /onclick=/i);

  // Never uses EventSource (cannot send Authorization header) or localStorage for tokens
  assert.doesNotMatch(js, /\bnew\s+EventSource\b/);
  assert.doesNotMatch(js, /\blocalStorage\b/);

  // Execute escHtml in a minimal sandboxed context to verify escaping behavior
  const sandbox = {
    window: { location: { search: '' } },
    document: { readyState: 'loading', addEventListener: () => {} },
    URLSearchParams
  };
  vm.runInNewContext(js, sandbox);
  assert.ok(sandbox.window.IntercomDashboard, 'IntercomDashboard helper should be exposed');

  const { escHtml, ALLOWED_STATUSES } = sandbox.window.IntercomDashboard;
  assert.strictEqual(
    escHtml(`<img src=x onerror='alert("xss")'> & test`),
    '&lt;img src=x onerror=&#39;alert(&quot;xss&quot;)&#39;&gt; &amp; test'
  );
  assert.deepStrictEqual(
    Array.from(ALLOWED_STATUSES).sort(),
    [...VALID_MESSAGE_STATUSES].sort()
  );
});

test('updateMessageStatus enforces status allowlist and rejects arbitrary XSS strings', (t) => {
  withIsolatedMeshEnv(t, 'intercom-sec-status-');
  const env = MessageEnvelope.create({
    sender: 'orchestrator',
    recipient: 'worker_sec',
    type: 'task_dispatch',
    payload: { message: 'Run audit' }
  });
  writeMessageSync('worker_sec', env);

  // Valid allowlisted statuses succeed
  for (const status of VALID_MESSAGE_STATUSES) {
    const updated = updateMessageStatus('worker_sec', env.id, status);
    assert.ok(updated);
    assert.strictEqual(updated.status, status);
  }

  // Arbitrary / XSS status strings are strictly rejected with statusCode 400
  const malicious = [
    'COMPLETED"><script>alert(1)</script>',
    'UNKNOWN_STATUS',
    'failed',
    '',
    null,
    123
  ];
  for (const badStatus of malicious) {
    assert.throws(
      () => updateMessageStatus('worker_sec', env.id, badStatus),
      (err) => err && err.statusCode === 400
    );
  }
});

test('Safe FS: readInboxAsync, updateDiscreteEnvelopeAsync, updateMessageStatusAsync, and HTTP inbox reject symlinks', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-async-symlink-');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsidePayload = [{ id: 'leak-1', sender: 'ext', recipient: 'victim', payload: { secret: 'do-not-leak' } }];
  const outsideFile = path.join(outsideDir, '1700000000000_leak-1.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'leak-1', sender: 'ext', recipient: 'victim', payload: { secret: 'do-not-leak' } }), 'utf8');
  const outsideLegacy = path.join(outsideDir, 'legacy.json');
  fs.writeFileSync(outsideLegacy, JSON.stringify(outsidePayload), 'utf8');

  const inboxBase = path.join(meshDir, 'inbox');
  fs.mkdirSync(inboxBase, { recursive: true, mode: 0o700 });

  // Missing inbox still returns empty array cleanly
  assert.deepStrictEqual(await readInboxAsync('nonexistent_agent', { meshDir }), []);

  // 1. Directory symlink
  const dirLink = path.join(inboxBase, 'evil_dir_async');
  fs.symlinkSync(outsideDir, dirLink, 'dir');
  await assert.rejects(() => readInboxAsync('evil_dir_async', { meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => updateDiscreteEnvelopeAsync('evil_dir_async', 'leak-1', (m) => m, { meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => updateMessageStatusAsync('evil_dir_async', 'leak-1', 'COMPLETED'), (err) => err instanceof SecurityError);

  // 2. Discrete file symlink
  const fileAgentDir = path.join(inboxBase, 'evil_file_async');
  fs.mkdirSync(fileAgentDir, { recursive: true, mode: 0o700 });
  const fileLink = path.join(fileAgentDir, '1700000000000_leak-1.json');
  fs.symlinkSync(outsideFile, fileLink, 'file');
  await assert.rejects(() => readInboxAsync('evil_file_async', { meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => updateDiscreteEnvelopeAsync('evil_file_async', 'leak-1', (m) => ({ ...m, read: true }), { meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => updateMessageStatusAsync('evil_file_async', 'leak-1', 'COMPLETED'), (err) => err instanceof SecurityError);

  // 3. Legacy file symlink
  const legacyLink = path.join(meshDir, 'evil_legacy_async.json');
  fs.symlinkSync(outsideLegacy, legacyLink, 'file');
  await assert.rejects(() => readInboxAsync('evil_legacy_async', { meshDir }), (err) => err instanceof SecurityError);

  // 4. Live HTTP GET /api/intercom/inbox rejects all three with HTTP 400 and leaks nothing
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  t.after(async () => { await daemon.stop(); });
  await daemon.start();
  const headers = { Authorization: `Bearer ${daemon.authToken}` };

  for (const agent of ['evil_dir_async', 'evil_file_async', 'evil_legacy_async']) {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/inbox?agent=${agent}`, { headers });
    assert.strictEqual(res.status, 400, `GET /api/intercom/inbox?agent=${agent} must return 400 on symlink`);
    const body = await res.text();
    assert.ok(!body.includes('do-not-leak'), 'HTTP error response must never leak out-of-jail payload');
  }

  // Verify outside file was never modified
  assert.strictEqual(JSON.parse(fs.readFileSync(outsideFile, 'utf8')).read, undefined);
});

test('Safe FS: safeAppendFile and safeAppendFileSync enforce O_NOFOLLOW and 0o600 mode', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-append-');
  const outsideFile = path.join(root, 'outside.log');
  fs.writeFileSync(outsideFile, 'untouched\n', 'utf8');

  const logFile = path.join(meshDir, 'channels', 'append-test.jsonl');
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });

  safeAppendFileSync(logFile, '{"line":1}\n', { baseDir: meshDir });
  await safeAppendFile(logFile, '{"line":2}\n', { baseDir: meshDir });

  assert.strictEqual(fs.readFileSync(logFile, 'utf8'), '{"line":1}\n{"line":2}\n');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(logFile).mode & 0o777, 0o600);
  }

  const symlinkLog = path.join(meshDir, 'channels', 'symlink-append.jsonl');
  fs.symlinkSync(outsideFile, symlinkLog, 'file');

  assert.throws(
    () => safeAppendFileSync(symlinkLog, 'pwned\n', { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => safeAppendFile(symlinkLog, 'pwned\n', { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), 'untouched\n');
});

test('Safe FS: getDlqAsync, clearDlqAsync, saveCacheAtomic, and loadOrCreateBrokerSecret enforce modes and symlink checks', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-secondary-');
  const outsideFile = path.join(root, 'outside-secret.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'stolen', secret: 'keep-safe' }), 'utf8');

  // 1. DLQ async dir creation mode 0o700 and symlink skipping
  const dlqItems = await getDlqAsync();
  assert.deepStrictEqual(dlqItems, []);
  const dlqDir = path.join(meshDir, 'dlq');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(dlqDir).mode & 0o777, 0o700);
  }
  const dlqSymlink = path.join(dlqDir, 'linked.json');
  fs.symlinkSync(outsideFile, dlqSymlink, 'file');
  await assert.rejects(
    () => getDlqAsync(),
    (err) => err instanceof SecurityError,
    'getDlqAsync must reject symlinked DLQ files with SecurityError'
  );
  fs.unlinkSync(dlqSymlink);
  await clearDlqAsync();

  // 2. saveCacheAtomic enforces 0o700/0o600 and rejects symlink targets
  const cachePath = path.join(root, 'cache-dir', 'purified.json');
  assert.strictEqual(saveCacheAtomic(cachePath, { ok: true }), true);
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.dirname(cachePath)).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(cachePath).mode & 0o777, 0o600);
  }
  const cacheLink = path.join(root, 'cache-dir', 'linked-cache.json');
  fs.symlinkSync(outsideFile, cacheLink, 'file');
  assert.strictEqual(saveCacheAtomic(cacheLink, { overwritten: true }), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(outsideFile, 'utf8')).secret, 'keep-safe');

  // 3. loadOrCreateBrokerSecret enforces 0o700/0o600 on external path and refuses symlink read/write
  const prevToken = process.env.PI_INTERCOM_TOKEN;
  delete process.env.PI_INTERCOM_TOKEN;
  t.after(() => {
    if (prevToken === undefined) delete process.env.PI_INTERCOM_TOKEN;
    else process.env.PI_INTERCOM_TOKEN = prevToken;
  });

  const extSecretPath = path.join(root, 'ext-broker', 'broker.secret');
  const secret1 = loadOrCreateBrokerSecret({ secretFile: extSecretPath });
  assert.match(secret1, /^[0-9a-f]{64}$/);
  assert.strictEqual(loadOrCreateBrokerSecret({ secretFile: extSecretPath }), secret1);
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(path.dirname(extSecretPath)).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(extSecretPath).mode & 0o777, 0o600);
  }

  const symlinkSecret = path.join(root, 'ext-broker', 'linked.secret');
  fs.symlinkSync(outsideFile, symlinkSecret, 'file');
  const fallbackSecret = loadOrCreateBrokerSecret({ secretFile: symlinkSecret });
  assert.match(fallbackSecret, /^[0-9a-f]{64}$/);
  assert.strictEqual(JSON.parse(fs.readFileSync(outsideFile, 'utf8')).secret, 'keep-safe');
});

test('Safe FS: nested baseDir inside meshDir enforces mesh-root ancestor symlink checks while preserving sibling confinement and external baseDir', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-ancestor-');

  // External target directory containing a real subdirectory "poison" and secret file
  const outsideDir = path.join(root, 'outside-dlq');
  const outsidePoison = path.join(outsideDir, 'poison');
  fs.mkdirSync(outsidePoison, { recursive: true, mode: 0o700 });
  const outsideSecret = path.join(outsidePoison, 'secret.json');
  fs.writeFileSync(outsideSecret, JSON.stringify({ id: 'secret', secret: 'top-secret' }), 'utf8');

  // Plant symlink at <meshDir>/dlq -> outsideDir so nested baseDir <meshDir>/dlq/poison is a real dir behind a symlinked ancestor
  const dlqLink = path.join(meshDir, 'dlq');
  fs.symlinkSync(outsideDir, dlqLink, 'dir');

  const nestedBase = path.join(meshDir, 'dlq', 'poison');
  const targetFile = path.join(nestedBase, 'secret.json');
  const writeTarget = path.join(nestedBase, 'new-file.json');
  const renameDest = path.join(nestedBase, 'renamed.json');
  const nestedSubdir = path.join(nestedBase, 'sub');

  // All safe-fs helpers with nested baseDir must reject the symlinked ancestor <meshDir>/dlq
  assert.throws(() => safeReadFileSync(targetFile, 'utf8', { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeReadFile(targetFile, 'utf8', { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  assert.throws(() => safeMkdirSync(nestedSubdir, { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeMkdir(nestedSubdir, { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  assert.throws(() => safeRenameSync(targetFile, renameDest, { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeRename(targetFile, renameDest, { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  assert.throws(() => atomicWriteFileSync(writeTarget, '{"x":1}', { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => atomicWriteFile(writeTarget, '{"x":1}', { baseDir: nestedBase }), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(path.join(outsidePoison, 'new-file.json')), false);
  assert.strictEqual(fs.existsSync(path.join(outsidePoison, 'sub')), false);

  // Sibling escape from a legitimate nested baseDir inside meshDir must still be rejected
  const legitBase = path.join(meshDir, 'legit', 'sub');
  const siblingDir = path.join(meshDir, 'legit', 'other');
  fs.mkdirSync(legitBase, { recursive: true, mode: 0o700 });
  fs.mkdirSync(siblingDir, { recursive: true, mode: 0o700 });
  const siblingFile = path.join(siblingDir, 'escape.json');
  fs.writeFileSync(siblingFile, '{"escape":true}', 'utf8');
  assert.throws(() => safeReadFileSync(siblingFile, 'utf8', { baseDir: legitBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeReadFile(siblingFile, 'utf8', { baseDir: legitBase }), (err) => err instanceof SecurityError);
  await assert.rejects(() => atomicWriteFile(siblingFile, '{"pwn":1}', { baseDir: legitBase }), (err) => err instanceof SecurityError);

  // Valid external baseDir outside meshDir must continue working normally
  const externalBase = path.join(root, 'valid-external');
  fs.mkdirSync(externalBase, { recursive: true, mode: 0o700 });
  const externalFile = path.join(externalBase, 'ok.json');
  await atomicWriteFile(externalFile, '{"ok":true}', { baseDir: externalBase });
  assert.strictEqual(await safeReadFile(externalFile, 'utf8', { baseDir: externalBase }), '{"ok":true}');
  assert.strictEqual(safeReadFileSync(externalFile, 'utf8', { baseDir: externalBase }), '{"ok":true}');
});

test('DLQ Status & HTTP Status API reject symlinked dlq and dlq/poison ancestors with SecurityError / HTTP 400', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-status-');

  const outsideDir = path.join(root, 'outside-status-dlq');
  const outsidePoison = path.join(outsideDir, 'poison');
  fs.mkdirSync(outsidePoison, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(outsidePoison, 'msg_secret.json'),
    JSON.stringify({ id: 'msg_secret', payload: { secret: 'do-not-disclose' } }),
    'utf8'
  );

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  t.after(async () => { await daemon.stop(); });
  await daemon.start();
  const headers = { Authorization: `Bearer ${daemon.authToken}` };

  // Case 1: <meshDir>/dlq is a symlink to outsideDir
  const dlqPath = path.join(meshDir, 'dlq');
  fs.symlinkSync(outsideDir, dlqPath, 'dir');

  assert.throws(() => getMessageStatus('alice', 'msg_secret'), (err) => err instanceof SecurityError);
  await assert.rejects(() => getMessageStatusAsync('alice', 'msg_secret'), (err) => err instanceof SecurityError);
  assert.throws(() => getPoisonedDlqMessage('msg_secret'), (err) => err instanceof SecurityError);
  await assert.rejects(() => getPoisonedDlqMessageAsync('msg_secret'), (err) => err instanceof SecurityError);
  assert.throws(() => getDlq(), (err) => err instanceof SecurityError);
  await assert.rejects(() => getDlqAsync(), (err) => err instanceof SecurityError);

  const res1 = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/status/alice/msg_secret`, { headers });
  assert.strictEqual(res1.status, 400, 'HTTP status API must return 400 when <meshDir>/dlq is a symlink');
  const body1 = await res1.text();
  assert.ok(!body1.includes('do-not-disclose'), 'HTTP status API must never leak external JSON');

  // Case 2: <meshDir>/dlq is real, but <meshDir>/dlq/poison is a symlink to outsidePoison
  fs.unlinkSync(dlqPath);
  fs.mkdirSync(dlqPath, { recursive: true, mode: 0o700 });
  fs.symlinkSync(outsidePoison, path.join(dlqPath, 'poison'), 'dir');

  assert.throws(() => getMessageStatus('alice', 'msg_secret'), (err) => err instanceof SecurityError);
  await assert.rejects(() => getMessageStatusAsync('alice', 'msg_secret'), (err) => err instanceof SecurityError);
  assert.throws(() => getPoisonedDlqMessage('msg_secret'), (err) => err instanceof SecurityError);
  await assert.rejects(() => getPoisonedDlqMessageAsync('msg_secret'), (err) => err instanceof SecurityError);

  const res2 = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/status/alice/msg_secret`, { headers });
  assert.strictEqual(res2.status, 400, 'HTTP status API must return 400 when <meshDir>/dlq/poison is a symlink');
  const body2 = await res2.text();
  assert.ok(!body2.includes('do-not-disclose'), 'HTTP status API must never leak external poison JSON');
});

test('DLQ clearDlq, clearDlqAsync, and deleteDlqMessage reject symlinked dlq dir and symlinked files without touching external files', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-dlq-del-');

  const outsideDir = path.join(root, 'outside-dlq-victim');
  fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const victimJson = path.join(outsideDir, 'victim1.json');
  const victimTmp = path.join(outsideDir, '.tmp_victim');
  fs.writeFileSync(victimJson, JSON.stringify({ id: 'victim1', important: true }), 'utf8');
  fs.writeFileSync(victimTmp, 'keep-tmp', 'utf8');

  // 1. Symlinked <meshDir>/dlq directory
  const dlqPath = path.join(meshDir, 'dlq');
  fs.symlinkSync(outsideDir, dlqPath, 'dir');

  assert.throws(() => clearDlq(), (err) => err instanceof SecurityError);
  await assert.rejects(() => clearDlqAsync(), (err) => err instanceof SecurityError);
  assert.throws(() => deleteDlqMessage('victim1'), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(victimJson), true, 'External JSON must not be deleted through symlinked dlq dir');
  assert.strictEqual(fs.existsSync(victimTmp), true, 'External .tmp must not be deleted through symlinked dlq dir');

  // 2. Real <meshDir>/dlq with symlinked .json and .tmp files inside
  fs.unlinkSync(dlqPath);
  fs.mkdirSync(dlqPath, { recursive: true, mode: 0o700 });
  const linkedJson = path.join(dlqPath, 'victim1.json');
  const linkedTmp = path.join(dlqPath, '.tmp_linked');
  fs.symlinkSync(victimJson, linkedJson, 'file');
  fs.symlinkSync(victimTmp, linkedTmp, 'file');

  assert.throws(() => deleteDlqMessage('victim1'), (err) => err instanceof SecurityError);
  assert.throws(() => clearDlq(), (err) => err instanceof SecurityError);
  await assert.rejects(() => clearDlqAsync(), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(victimJson), true, 'External JSON target must stay intact');
  assert.strictEqual(fs.existsSync(victimTmp), true, 'External .tmp target must stay intact');
  assert.strictEqual(fs.lstatSync(linkedJson).isSymbolicLink(), true, 'Symlinked .json must not be unlinked');
  assert.strictEqual(fs.lstatSync(linkedTmp).isSymbolicLink(), true, 'Symlinked .tmp must not be unlinked');

  // 3. Clean up symlinks and verify missing ID returns false cleanly
  fs.unlinkSync(linkedJson);
  fs.unlinkSync(linkedTmp);
  assert.strictEqual(deleteDlqMessage('nonexistent_id'), false);
});

test('Safe FS: safeUnlink and safeUnlinkSync delete regular files and reject symlinks and symlinked ancestors', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-unlink-');

  const outsideFile = path.join(root, 'outside-keep.txt');
  fs.writeFileSync(outsideFile, 'do-not-delete', 'utf8');

  const subDir = path.join(meshDir, 'sub');
  fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
  const regular1 = path.join(subDir, 'reg1.txt');
  const regular2 = path.join(subDir, 'reg2.txt');
  fs.writeFileSync(regular1, 'bye1', 'utf8');
  fs.writeFileSync(regular2, 'bye2', 'utf8');

  safeUnlinkSync(regular1, { baseDir: meshDir });
  assert.strictEqual(fs.existsSync(regular1), false);
  await safeUnlink(regular2, { baseDir: meshDir });
  assert.strictEqual(fs.existsSync(regular2), false);

  // ENOENT propagates cleanly
  assert.throws(() => safeUnlinkSync(regular1, { baseDir: meshDir }), (err) => err && err.code === 'ENOENT');
  await assert.rejects(() => safeUnlink(regular2, { baseDir: meshDir }), (err) => err && err.code === 'ENOENT');

  // Symlinked file rejected
  const fileLink = path.join(subDir, 'link.txt');
  fs.symlinkSync(outsideFile, fileLink, 'file');
  assert.throws(() => safeUnlinkSync(fileLink, { baseDir: meshDir }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeUnlink(fileLink, { baseDir: meshDir }), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideFile), true);

  // Symlinked ancestor rejected even with nested baseDir
  const outsideDir = path.join(root, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const outsideChild = path.join(outsideDir, 'child.txt');
  fs.writeFileSync(outsideChild, 'keep-child', 'utf8');
  const dirLink = path.join(meshDir, 'linked-dir');
  fs.symlinkSync(outsideDir, dirLink, 'dir');

  assert.throws(() => safeUnlinkSync(path.join(dirLink, 'child.txt'), { baseDir: dirLink }), (err) => err instanceof SecurityError);
  await assert.rejects(() => safeUnlink(path.join(dirLink, 'child.txt'), { baseDir: dirLink }), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideChild), true);
});

test('Cleanup paths: symlinked a2a-tasks, a2a-tasks/by-mesh, registry, channels, and heartbeats reject with SecurityError and keep external files intact', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-cleanup-');
  const prevTtl = process.env.INTERCOM_A2A_TASK_TTL_MS;
  process.env.INTERCOM_A2A_TASK_TTL_MS = '1';
  t.after(() => {
    clearA2ATaskCache();
    if (prevTtl === undefined) delete process.env.INTERCOM_A2A_TASK_TTL_MS;
    else process.env.INTERCOM_A2A_TASK_TTL_MS = prevTtl;
  });

  // 1. Symlinked a2a-tasks directory
  const outsideA2a = path.join(root, 'outside-a2a');
  fs.mkdirSync(outsideA2a, { recursive: true, mode: 0o700 });
  const outsideTask = path.join(outsideA2a, 'task_old.json');
  fs.writeFileSync(outsideTask, JSON.stringify({
    taskId: 'task_old',
    status: 'SUBMITTED',
    createdTime: '2020-01-01T00:00:00.000Z',
    updatedTime: '2020-01-01T00:00:00.000Z',
    metadata: { meshId: 'mesh_old' }
  }), 'utf8');
  const a2aDir = path.join(meshDir, 'a2a-tasks');
  fs.symlinkSync(outsideA2a, a2aDir, 'dir');

  assert.throws(() => pruneExpiredTaskFiles(a2aDir, true), (err) => err instanceof SecurityError);
  await assert.rejects(() => pruneExpiredTaskFilesAsync(a2aDir, true), (err) => err instanceof SecurityError);
  assert.throws(() => loadTaskFromDisk(a2aDir, 'task_old'), (err) => err instanceof SecurityError);
  await assert.rejects(() => loadTaskFromDiskAsync(a2aDir, 'task_old'), (err) => err instanceof SecurityError);
  assert.throws(() => getA2ATask('task_old'), (err) => err instanceof SecurityError);
  await assert.rejects(() => getA2ATaskAsync('task_old'), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideTask), true, 'External task file must remain untouched');

  // 2. Real a2a-tasks with symlinked by-mesh subdirectory
  fs.unlinkSync(a2aDir);
  fs.mkdirSync(a2aDir, { recursive: true, mode: 0o700 });
  const outsideByMesh = path.join(root, 'outside-by-mesh');
  fs.mkdirSync(outsideByMesh, { recursive: true, mode: 0o700 });
  const outsideIndex = path.join(outsideByMesh, 'mesh_old.json');
  fs.writeFileSync(outsideIndex, JSON.stringify({ taskId: 'task_old', meshId: 'mesh_old' }), 'utf8');
  fs.symlinkSync(outsideByMesh, path.join(a2aDir, 'by-mesh'), 'dir');
  fs.writeFileSync(path.join(a2aDir, 'task_old.json'), JSON.stringify({
    taskId: 'task_old',
    status: 'SUBMITTED',
    createdTime: '2020-01-01T00:00:00.000Z',
    updatedTime: '2020-01-01T00:00:00.000Z',
    metadata: { meshId: 'mesh_old' }
  }), 'utf8');

  assert.throws(() => loadTaskFromDisk(a2aDir, 'task_old'), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideIndex), true, 'External by-mesh index file must remain untouched');

  // 3. Symlinked registry directory
  const outsideRegistry = path.join(root, 'outside-registry');
  fs.mkdirSync(outsideRegistry, { recursive: true, mode: 0o700 });
  const outsideAgentCard = path.join(outsideRegistry, 'victim_agent.json');
  fs.writeFileSync(outsideAgentCard, JSON.stringify({ name: 'victim_agent', status: 'IDLE' }), 'utf8');
  fs.symlinkSync(outsideRegistry, path.join(meshDir, 'registry'), 'dir');

  await assert.rejects(() => getAgentState('victim_agent'), (err) => err instanceof SecurityError);
  await assert.rejects(() => unregisterAgent('victim_agent', true), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideAgentCard), true, 'External registry file must remain untouched');

  // 4. Symlinked channels directory
  const outsideChannels = path.join(root, 'outside-channels');
  fs.mkdirSync(outsideChannels, { recursive: true, mode: 0o700 });
  const outsideChannelFile = path.join(outsideChannels, 'general.jsonl');
  fs.writeFileSync(outsideChannelFile, '{"text":"keep"}\n', 'utf8');
  fs.symlinkSync(outsideChannels, path.join(meshDir, 'channels'), 'dir');

  assert.throws(() => getChannelFile('general', meshDir), (err) => err instanceof SecurityError);
  assert.throws(() => clearChannel('general', { meshDir }), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideChannelFile), true, 'External channel file must remain untouched');

  // 5. Symlinked heartbeats directory (both at construction and post-construction)
  const outsideHeartbeats = path.join(root, 'outside-heartbeats');
  fs.mkdirSync(outsideHeartbeats, { recursive: true, mode: 0o700 });
  const outsideHbFile = path.join(outsideHeartbeats, 'stale_peer.json');
  fs.writeFileSync(outsideHbFile, JSON.stringify({ agent: 'stale_peer', epochMs: 1 }), 'utf8');
  const hbPath = path.join(meshDir, 'heartbeats');
  fs.symlinkSync(outsideHeartbeats, hbPath, 'dir');

  assert.throws(() => new HeartbeatRegistry(meshDir), (err) => err instanceof SecurityError);

  // Swap to symlink after valid construction
  fs.unlinkSync(hbPath);
  const hbReg = new HeartbeatRegistry(meshDir);
  fs.rmSync(hbPath, { recursive: true, force: true });
  fs.symlinkSync(outsideHeartbeats, hbPath, 'dir');

  assert.throws(() => hbReg.getPeerStatus('stale_peer'), (err) => err instanceof SecurityError);
  assert.throws(() => hbReg.listLivePeers(), (err) => err instanceof SecurityError);
  assert.throws(() => hbReg.evictStalePeers(1), (err) => err instanceof SecurityError);
  assert.strictEqual(fs.existsSync(outsideHbFile), true, 'External heartbeat file must remain untouched');
});

test('Safe FS: safeLstat and safeReaddir enforce baseDir confinement and reject symlinks with SecurityError', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-safelstat-');

  const outsideDir = path.join(root, 'outside-lstat');
  fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const outsideFile = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(outsideFile, '{"secret":"classified"}', 'utf8');

  const subDir = path.join(meshDir, 'sub');
  fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
  const legitFile = path.join(subDir, 'ok.json');
  fs.writeFileSync(legitFile, '{"ok":true}', 'utf8');

  // Valid stats & directory reads within baseDir succeed
  const fileStat = await safeLstat(legitFile, { baseDir: meshDir });
  assert.strictEqual(fileStat.isFile(), true);
  const dirStat = await safeLstat(subDir, { baseDir: meshDir });
  assert.strictEqual(dirStat.isDirectory(), true);

  const entries = await safeReaddir(subDir, { baseDir: meshDir });
  assert.deepStrictEqual(entries, ['ok.json']);
  const dirents = await safeReaddir(subDir, { baseDir: meshDir, withFileTypes: true });
  assert.strictEqual(dirents.length, 1);
  assert.strictEqual(dirents[0].name, 'ok.json');

  // Missing path propagates ENOENT (not SecurityError)
  await assert.rejects(
    () => safeLstat(path.join(subDir, 'missing.json'), { baseDir: meshDir }),
    (err) => err && err.code === 'ENOENT' && !(err instanceof SecurityError)
  );
  await assert.rejects(
    () => safeReaddir(path.join(meshDir, 'missing-dir'), { baseDir: meshDir }),
    (err) => err && err.code === 'ENOENT' && !(err instanceof SecurityError)
  );

  // Path outside explicit baseDir is rejected with SecurityError
  await assert.rejects(
    () => safeLstat(outsideFile, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => safeReaddir(outsideDir, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );

  // Symlinked file and symlinked directory are rejected with SecurityError
  const linkedFile = path.join(subDir, 'linked.json');
  const linkedDir = path.join(meshDir, 'linked-dir');
  fs.symlinkSync(outsideFile, linkedFile, 'file');
  fs.symlinkSync(outsideDir, linkedDir, 'dir');

  await assert.rejects(
    () => safeLstat(linkedFile, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => safeLstat(linkedDir, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => safeLstat(path.join(linkedDir, 'secret.json'), { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => safeReaddir(linkedDir, { baseDir: meshDir }),
    (err) => err instanceof SecurityError
  );
});

test('Safe FS: safeWriteFile, safeWriteFileSync, safeAppendFile, and safeAppendFileSync tighten pre-existing 0o644 files to 0o600 on POSIX', async (t) => {
  if (process.platform === 'win32') return;
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-fchmod-');

  const targets = [
    { name: 'write-async.txt', fn: (p) => safeWriteFile(p, 'updated-async', { baseDir: meshDir }) },
    { name: 'write-sync.txt', fn: (p) => safeWriteFileSync(p, 'updated-sync', { baseDir: meshDir }) },
    { name: 'append-async.txt', fn: (p) => safeAppendFile(p, '\nappended-async', { baseDir: meshDir }) },
    { name: 'append-sync.txt', fn: (p) => safeAppendFileSync(p, '\nappended-sync', { baseDir: meshDir }) }
  ];

  for (const { name, fn } of targets) {
    const filePath = path.join(meshDir, name);
    fs.writeFileSync(filePath, 'initial', { mode: 0o644 });
    fs.chmodSync(filePath, 0o644);
    assert.strictEqual(fs.lstatSync(filePath).mode & 0o777, 0o644, `${name} should start at 0o644`);

    await fn(filePath);
    const modeAfter = fs.lstatSync(filePath).mode & 0o777;
    assert.strictEqual(modeAfter, 0o600, `${name} must be tightened to 0o600, got 0o${modeAfter.toString(8)}`);
  }
});

test('Safe FS: recursive safeMkdir, safeMkdirSync, and safeAtomicWriteFile tighten intermediate directories inside baseDir without modifying directories outside baseDir', async (t) => {
  if (process.platform === 'win32') return;
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-dirchain-');

  const outsideParent = path.join(root, 'outside-parent');
  fs.mkdirSync(outsideParent, { recursive: true, mode: 0o755 });
  fs.chmodSync(outsideParent, 0o755);

  // 1. Async recursive safeMkdir
  const asyncBase = path.join(outsideParent, 'async-base');
  const asyncMid = path.join(asyncBase, 'mid-a', 'mid-b');
  fs.mkdirSync(asyncMid, { recursive: true, mode: 0o755 });
  fs.chmodSync(asyncBase, 0o755);
  fs.chmodSync(path.join(asyncBase, 'mid-a'), 0o755);
  fs.chmodSync(asyncMid, 0o755);

  const asyncLeaf = path.join(asyncMid, 'leaf');
  await safeMkdir(asyncLeaf, { recursive: true, baseDir: asyncBase });

  assert.strictEqual(fs.lstatSync(outsideParent).mode & 0o777, 0o755, 'Directory outside baseDir must remain untouched');
  assert.strictEqual(fs.lstatSync(asyncBase).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(path.join(asyncBase, 'mid-a')).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(asyncMid).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(asyncLeaf).mode & 0o777, 0o700);

  // 2. Sync recursive safeMkdirSync
  const syncBase = path.join(outsideParent, 'sync-base');
  const syncMid = path.join(syncBase, 'mid-x', 'mid-y');
  fs.mkdirSync(syncMid, { recursive: true, mode: 0o755 });
  fs.chmodSync(syncBase, 0o755);
  fs.chmodSync(path.join(syncBase, 'mid-x'), 0o755);
  fs.chmodSync(syncMid, 0o755);

  const syncLeaf = path.join(syncMid, 'leaf');
  safeMkdirSync(syncLeaf, { recursive: true, baseDir: syncBase });

  assert.strictEqual(fs.lstatSync(outsideParent).mode & 0o777, 0o755, 'Directory outside baseDir must remain untouched');
  assert.strictEqual(fs.lstatSync(syncBase).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(path.join(syncBase, 'mid-x')).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(syncMid).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(syncLeaf).mode & 0o777, 0o700);

  // 3. safeAtomicWriteFile (_verifyAtomicTargetAndEnsureDir) tightens intermediate dirs inside meshDir
  const atomicMid = path.join(meshDir, 'atomic-a', 'atomic-b');
  fs.mkdirSync(atomicMid, { recursive: true, mode: 0o755 });
  fs.chmodSync(path.join(meshDir, 'atomic-a'), 0o755);
  fs.chmodSync(atomicMid, 0o755);

  await safeAtomicWriteFile(path.join(atomicMid, 'nested', 'data.json'), '{"ok":true}', { baseDir: meshDir });
  assert.strictEqual(fs.lstatSync(path.join(meshDir, 'atomic-a')).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(atomicMid).mode & 0o777, 0o700);
  assert.strictEqual(fs.lstatSync(path.join(atomicMid, 'nested')).mode & 0o777, 0o700);
});

test('Safe FS: single safeReaddir declaration and string encoding support for safeReaddir and safeReaddirSync', async (t) => {
  const safeFsSrc = fs.readFileSync(path.resolve(__dirname, '../src/core/safe-fs.js'), 'utf8');
  const decls = safeFsSrc.match(/async\s+function\s+safeReaddir\s*\(/g) || [];
  assert.strictEqual(decls.length, 1, `Expected exactly 1 safeReaddir declaration in src/core/safe-fs.js, found ${decls.length}`);

  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-readdir-enc-');
  const subDir = path.join(meshDir, 'enc-dir');
  fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(subDir, 'item.json'), '{}', 'utf8');

  // String encoding options ('utf8' and 'buffer') work for both async and sync variants
  const asyncUtf8 = await safeReaddir(subDir, 'utf8');
  const syncUtf8 = safeReaddirSync(subDir, 'utf8');
  assert.deepStrictEqual(asyncUtf8, ['item.json']);
  assert.deepStrictEqual(syncUtf8, ['item.json']);

  const asyncBuf = await safeReaddir(subDir, 'buffer');
  const syncBuf = safeReaddirSync(subDir, 'buffer');
  assert.strictEqual(asyncBuf.length, 1);
  assert.strictEqual(Buffer.isBuffer(asyncBuf[0]), true);
  assert.strictEqual(asyncBuf[0].toString('utf8'), 'item.json');
  assert.strictEqual(syncBuf.length, 1);
  assert.strictEqual(Buffer.isBuffer(syncBuf[0]), true);
  assert.strictEqual(syncBuf[0].toString('utf8'), 'item.json');

  if (process.platform !== 'win32') {
    const outsideDir = path.join(root, 'outside-enc');
    fs.mkdirSync(path.join(outsideDir, 'child'), { recursive: true, mode: 0o700 });
    const linkedDir = path.join(meshDir, 'linked-enc');
    fs.symlinkSync(outsideDir, linkedDir, 'dir');

    await assert.rejects(() => safeReaddir(linkedDir, 'utf8'), (err) => err instanceof SecurityError);
    assert.throws(() => safeReaddirSync(linkedDir, 'utf8'), (err) => err instanceof SecurityError);
    await assert.rejects(() => safeReaddir(path.join(linkedDir, 'child'), 'utf8'), (err) => err instanceof SecurityError);
    assert.throws(() => safeReaddirSync(path.join(linkedDir, 'child'), 'utf8'), (err) => err instanceof SecurityError);
  }
});

