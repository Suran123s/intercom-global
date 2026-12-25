// test/legacy-mailbox-locks-and-routing.test.js
// Regression tests for unified legacy CAS lock keys, serialized sync/clear/migration,
// Node/Python lock-key parity, and session-scoped ('#') / dotted ('.') fallback routing.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { execFileSync } = require('child_process');

const {
  validateLegacyAgentName,
  getLegacyInboxLockKey,
  getInboxFile,
  writeInbox,
  checkAndMarkRead,
  checkAndMarkReadAsync,
  clearInbox,
  clearInboxSync,
  migrateLegacyMailboxSync,
  migrateLegacyMailboxAsync,
  readInbox,
  acquireLock,
  releaseLock,
  withLock,
  SecurityError
} = require('../src/core/mesh');
const {
  updateMessageStatus,
  updateMessageStatusAsync
} = require('../src/core/dlq');
const { dispatchMessage, createServer } = require('../src/core/server');
const { PiIntercomClient } = require('../src/bridges/pi-intercom');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer
} = require('./helpers/isolated-env');

function httpJsonRequest({ port, method = 'POST', reqPath, body, authToken }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload)
    };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: data, json });
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('Canonical legacy validation and lock-key helpers', () => {
  test('validateLegacyAgentName accepts valid plain, session-scoped (#), and dotted (.) identifiers', () => {
    assert.strictEqual(validateLegacyAgentName('legacyplain'), 'legacyplain');
    assert.strictEqual(validateLegacyAgentName('claude#session1'), 'claude#session1');
    assert.strictEqual(validateLegacyAgentName('Claude#Session-1'), 'Claude#Session-1');
    assert.strictEqual(validateLegacyAgentName('agent.v1'), 'agent.v1');
    assert.strictEqual(validateLegacyAgentName('  agent_1-beta.2  '), 'agent_1-beta.2');
  });

  test('validateLegacyAgentName rejects traversal, DOS devices, leading dots, null bytes, and illegal chars', () => {
    const invalidNames = [
      '',
      '   ',
      null,
      undefined,
      '../evil#1',
      '..\\evil#1',
      'agent/sub',
      'agent\\sub',
      'agent..v1',
      '%2e%2e#1',
      '.hidden',
      'claude#.hidden',
      'claude#',
      '#session1',
      'CON',
      'CON.txt',
      'CON#session',
      'claude#NUL',
      'agent\0name',
      'agent name'
    ];
    for (const bad of invalidNames) {
      assert.throws(
        () => validateLegacyAgentName(bad),
        (err) => err instanceof SecurityError,
        `Expected SecurityError for ${JSON.stringify(bad)}`
      );
    }
  });

  test('getLegacyInboxLockKey normalizes case, # separators, and dotted characters identically to getInboxFile', () => {
    assert.strictEqual(getLegacyInboxLockKey('antigravity'), 'legacy_inbox_antigravity');
    assert.strictEqual(getLegacyInboxLockKey('Antigravity'), 'legacy_inbox_antigravity');
    assert.strictEqual(getLegacyInboxLockKey('claude#session1'), 'legacy_inbox_claude-session1');
    assert.strictEqual(getLegacyInboxLockKey('Claude#Session1'), 'legacy_inbox_claude-session1');
    assert.strictEqual(getLegacyInboxLockKey('claude-session1'), 'legacy_inbox_claude-session1');
    assert.strictEqual(getLegacyInboxLockKey('agent.v1'), 'legacy_inbox_agent_v1');
    assert.strictEqual(getLegacyInboxLockKey('Agent.V1'), 'legacy_inbox_agent_v1');
    assert.strictEqual(getLegacyInboxLockKey('legacyplain'), 'legacy_inbox_legacyplain');
  });

  test('Node.js getLegacyInboxLockKey matches Python antigravity-sdk.py get_legacy_inbox_lock_key', () => {
    const samples = [
      'antigravity',
      'Antigravity',
      'my-agent_1',
      'claude#session1',
      'Claude#Session-1',
      'agent.v1',
      'Agent.V1',
      'legacyplain',
      'CON',
      'CON#session'
    ];
    const sdkPath = path.resolve(__dirname, '../src/bridges/antigravity-sdk.py');
    const pyScript = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("ag_sdk", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'samples = json.loads(sys.argv[2])',
      'print(json.dumps({s: mod.get_legacy_inbox_lock_key(s) for s in samples}))'
    ].join('\n');

    const stdout = execFileSync('python3', ['-B', '-c', pyScript, sdkPath, JSON.stringify(samples)], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    });
    const pyResults = JSON.parse(stdout);
    for (const s of samples) {
      assert.strictEqual(
        pyResults[s],
        getLegacyInboxLockKey(s),
        `Lock key mismatch between Node and Python for "${s}"`
      );
    }
  });
});

describe('Deterministic two-lock ordering and migration field preservation', () => {
  test('clearInbox acquires <agent> lock before legacy_inbox_<agent> lock', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lock-order-clear-');
    const agent = 'orderclear';
    const legacyFile = getInboxFile(agent, meshDir);
    fs.writeFileSync(legacyFile, JSON.stringify([{ id: crypto.randomUUID(), from: 'tester', message: 'hi', read: false }]));

    // Hold legacy lock first; clearInbox must acquire <agent> lock before blocking on legacy lock.
    const legacyHandle = await acquireLock(getLegacyInboxLockKey(agent), { meshDir, ttlMs: 5000, timeoutMs: 5000 });
    const clearPromise = clearInbox(agent, { meshDir });

    const discreteLockDir = path.join(meshDir, 'locks', `${agent}.lock`);
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(discreteLockDir) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(fs.existsSync(discreteLockDir), 'clearInbox must acquire <agent> lock before legacy_inbox_<agent> lock');

    await releaseLock(legacyHandle);
    const removed = await clearPromise;
    assert.strictEqual(removed, 1);
    assert.strictEqual(fs.existsSync(legacyFile), false);
    assert.strictEqual(fs.existsSync(discreteLockDir), false);
  });

  test('migrateLegacyMailboxAsync acquires <agent> lock before legacy_inbox_<agent> lock', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-lock-order-mig-');
    const agent = 'ordermigrate';
    const legacyFile = getInboxFile(agent, meshDir);
    fs.writeFileSync(legacyFile, JSON.stringify([{ id: crypto.randomUUID(), from: 'tester', message: 'hi', read: false }]));

    // Hold discrete lock first; migrateLegacyMailboxAsync must NOT acquire legacy lock while waiting on <agent>.
    const discreteHandle = await acquireLock(agent, { meshDir, ttlMs: 5000, timeoutMs: 5000 });
    const migPromise = migrateLegacyMailboxAsync(agent, { meshDir });

    await new Promise((r) => setTimeout(r, 60));
    const legacyLockDir = path.join(meshDir, 'locks', `${getLegacyInboxLockKey(agent)}.lock`);
    assert.strictEqual(
      fs.existsSync(legacyLockDir),
      false,
      'migrateLegacyMailboxAsync must NOT acquire legacy lock before <agent> lock'
    );

    await releaseLock(discreteHandle);
    const migrated = await migPromise;
    assert.strictEqual(migrated, 1);
    assert.strictEqual(fs.existsSync(legacyFile), false);
  });

  test('migrateLegacyMailboxSync and migrateLegacyMailboxAsync preserve id, read, readAt, status, statusUpdatedAt, result, priority, and type', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mig-fields-');
    const msgIdSync = crypto.randomUUID();
    const msgIdAsync = crypto.randomUUID();
    const readAtIso = '2026-01-01T12:00:00.000Z';
    const statusAtIso = '2026-01-01T12:05:00.000Z';

    const syncAgent = 'migsync';
    fs.writeFileSync(getInboxFile(syncAgent, meshDir), JSON.stringify([{
      id: msgIdSync,
      from: 'orchestrator',
      message: 'sync task',
      timestamp: '2026-01-01T11:55:00.000Z',
      read: true,
      readAt: readAtIso,
      status: 'COMPLETED',
      statusUpdatedAt: statusAtIso,
      result: { ok: true, score: 42 },
      priority: 'HIGH',
      type: 'task_response'
    }]));

    const syncCount = migrateLegacyMailboxSync(syncAgent, { meshDir });
    assert.strictEqual(syncCount, 1);
    assert.strictEqual(fs.existsSync(getInboxFile(syncAgent, meshDir)), false);
    const syncEnvelopes = await readInbox(syncAgent, { meshDir });
    assert.strictEqual(syncEnvelopes.length, 1);
    assert.strictEqual(syncEnvelopes[0].id, msgIdSync);
    assert.strictEqual(syncEnvelopes[0].read, true);
    assert.strictEqual(syncEnvelopes[0].readAt, readAtIso);
    assert.strictEqual(syncEnvelopes[0].status, 'COMPLETED');
    assert.strictEqual(syncEnvelopes[0].statusUpdatedAt, statusAtIso);
    assert.deepStrictEqual(syncEnvelopes[0].result, { ok: true, score: 42 });
    assert.strictEqual(syncEnvelopes[0].priority, 'HIGH');
    assert.strictEqual(syncEnvelopes[0].type, 'task_response');

    const asyncAgent = 'migasync';
    fs.writeFileSync(getInboxFile(asyncAgent, meshDir), JSON.stringify([{
      id: msgIdAsync,
      from: 'orchestrator',
      message: 'async task',
      timestamp: '2026-01-01T11:56:00.000Z',
      read: true,
      readAt: readAtIso,
      status: 'ACKNOWLEDGED',
      statusUpdatedAt: statusAtIso,
      result: 'done',
      priority: 'CRITICAL',
      type: 'interrupt'
    }]));

    const asyncCount = await migrateLegacyMailboxAsync(asyncAgent, { meshDir });
    assert.strictEqual(asyncCount, 1);
    assert.strictEqual(fs.existsSync(getInboxFile(asyncAgent, meshDir)), false);
    const asyncEnvelopes = await readInbox(asyncAgent, { meshDir });
    assert.strictEqual(asyncEnvelopes.length, 1);
    assert.strictEqual(asyncEnvelopes[0].id, msgIdAsync);
    assert.strictEqual(asyncEnvelopes[0].read, true);
    assert.strictEqual(asyncEnvelopes[0].readAt, readAtIso);
    assert.strictEqual(asyncEnvelopes[0].status, 'ACKNOWLEDGED');
    assert.strictEqual(asyncEnvelopes[0].statusUpdatedAt, statusAtIso);
    assert.strictEqual(asyncEnvelopes[0].result, 'done');
    assert.strictEqual(asyncEnvelopes[0].priority, 'CRITICAL');
    assert.strictEqual(asyncEnvelopes[0].type, 'interrupt');
  });
});

describe('Concurrent legacy mailbox integrity (zero lost updates, resurrections, or duplicates)', () => {
  test('concurrent bridge/core reads and DLQ status acknowledgments lose zero status updates', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-conc-ack-');
    const agent = 'concack';
    const msgId = crypto.randomUUID();
    const legacyFile = getInboxFile(agent, meshDir);

    writeInbox(agent, [{
      id: msgId,
      from: 'planner',
      message: 'concurrent ack task',
      timestamp: new Date().toISOString(),
      read: false
    }]);

    // Simulate a slow bridge reader holding the canonical legacy lock while updateMessageStatusAsync runs
    const slowBridgeRead = withLock(getLegacyInboxLockKey(agent), async () => {
      const list = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 40));
      list[0].read = true;
      fs.writeFileSync(legacyFile, JSON.stringify(list, null, 2));
    }, { meshDir });

    await new Promise((r) => setTimeout(r, 10));
    const ackPromise = updateMessageStatusAsync(agent, msgId, 'COMPLETED', { verified: true });
    const markPromise = checkAndMarkReadAsync(agent, { meshDir });

    await Promise.all([slowBridgeRead, ackPromise, markPromise]);

    const finalList = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.strictEqual(finalList.length, 1);
    assert.strictEqual(finalList[0].read, true);
    assert.strictEqual(finalList[0].status, 'COMPLETED', 'COMPLETED status must not be overwritten');
    assert.deepStrictEqual(finalList[0].result, { verified: true });
  });

  test('concurrent clearInbox and legacy checkAndMarkReadAsync leave zero resurrected legacy files', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-conc-clear-');
    const agent = 'concclear';
    const legacyFile = getInboxFile(agent, meshDir);

    writeInbox(agent, [{
      id: crypto.randomUUID(),
      from: 'planner',
      message: 'do not resurrect',
      timestamp: new Date().toISOString(),
      read: false
    }]);

    await Promise.all([
      clearInbox(agent, { meshDir }),
      checkAndMarkReadAsync(agent, { meshDir }),
      checkAndMarkReadAsync(agent, { meshDir })
    ]);

    assert.strictEqual(fs.existsSync(legacyFile), false, 'Legacy file must not be resurrected after clearInbox');
  });

  test('sync clearInboxSync and checkAndMarkRead serialize cleanly without resurrecting legacy files', (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-clear-');
    const agent = 'syncclear';
    const legacyFile = getInboxFile(agent, meshDir);

    writeInbox(agent, [{
      id: crypto.randomUUID(),
      from: 'planner',
      message: 'sync read',
      timestamp: new Date().toISOString(),
      read: false
    }]);

    const unread = checkAndMarkRead(agent);
    assert.strictEqual(unread.length, 1);
    const secondUnread = checkAndMarkRead(agent);
    assert.strictEqual(secondUnread.length, 0);

    const cleared = clearInboxSync(agent, { meshDir });
    assert.strictEqual(cleared, 1);
    assert.strictEqual(fs.existsSync(legacyFile), false);
    assert.deepStrictEqual(checkAndMarkRead(agent), []);
  });

  test('concurrent migrateLegacyMailboxAsync / dispatchMessageAsync produce one envelope per legacy message and preserve read state', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-conc-mig-');
    const agent = 'concmig';
    const legacyId = crypto.randomUUID();
    const legacyFile = getInboxFile(agent, meshDir);

    writeInbox(agent, [{
      id: legacyId,
      from: 'planner',
      message: 'already read legacy task',
      timestamp: '2026-01-01T10:00:00.000Z',
      read: true,
      status: 'COMPLETED'
    }]);

    const results = await Promise.all([
      migrateLegacyMailboxAsync(agent, { meshDir }),
      migrateLegacyMailboxAsync(agent, { meshDir }),
      Promise.resolve().then(() => dispatchMessage('sender1', agent, 'new discrete task'))
    ]);

    const asyncMigrated = results[0] + results[1];
    assert.ok(asyncMigrated <= 1, `At most one async migration should win, got ${asyncMigrated}`);
    assert.strictEqual(fs.existsSync(legacyFile), false, 'Legacy file must be unlinked after migration');

    const envelopes = await readInbox(agent, { meshDir });
    const migratedMatches = envelopes.filter((e) => e.id === legacyId);
    assert.strictEqual(migratedMatches.length, 1, 'Legacy message must be migrated exactly once without duplicates');
    assert.strictEqual(migratedMatches[0].read, true, 'Original read: true state must be preserved');
    assert.strictEqual(migratedMatches[0].status, 'COMPLETED', 'Original status must be preserved');
  });
});

describe('Session-scoped (#) and dotted (.) legacy mailbox fallback routing and HTTP ack', () => {
  test('checkAndMarkReadAsync, updateMessageStatus, and updateMessageStatusAsync succeed for claude#session1, agent.v1, and legacyplain', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-legacy-routing-');

    for (const agent of ['claude#session1', 'agent.v1', 'legacyplain']) {
      const id1 = crypto.randomUUID();
      const id2 = crypto.randomUUID();
      const legacyFile = getInboxFile(agent, meshDir);
      fs.writeFileSync(legacyFile, JSON.stringify([
        { id: id1, from: 'orchestrator', message: 'msg1', timestamp: new Date().toISOString(), read: false },
        { id: id2, from: 'orchestrator', message: 'msg2', timestamp: new Date().toISOString(), read: false }
      ], null, 2));

      const marked = await checkAndMarkReadAsync(agent, { meshDir });
      assert.strictEqual(marked.length, 2, `checkAndMarkReadAsync should mark 2 messages for ${agent}`);

      const syncUpdated = updateMessageStatus(agent, id1, 'ACKNOWLEDGED', 'sync-ok');
      assert.ok(syncUpdated, `updateMessageStatus should update ${agent}`);
      assert.strictEqual(syncUpdated.status, 'ACKNOWLEDGED');
      assert.strictEqual(syncUpdated.result, 'sync-ok');

      const asyncUpdated = await updateMessageStatusAsync(agent, id2, 'COMPLETED', { ok: true });
      assert.ok(asyncUpdated, `updateMessageStatusAsync should update ${agent}`);
      assert.strictEqual(asyncUpdated.status, 'COMPLETED');
      assert.deepStrictEqual(asyncUpdated.result, { ok: true });
    }
  });

  test('PiIntercomClient.syncOnce delivers and marks read messages for claude#session1 and agent.v1', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-legacy-');
    const sentPayloads = [];

    for (const target of ['claude#session1', 'agent.v1']) {
      const msgId = crypto.randomUUID();
      const legacyFile = getInboxFile(target, meshDir);
      fs.writeFileSync(legacyFile, JSON.stringify([{
        id: msgId,
        from: 'supervisor',
        message: `hello ${target}`,
        timestamp: new Date().toISOString(),
        read: false
      }], null, 2));

      const client = new PiIntercomClient({
        name: target,
        meshDir,
        brokerToken: 'test-token-legacy-sync-123456',
        logger: () => {}
      });
      t.after(() => client.disconnect());
      client.connected = true;
      client.manuallyDisconnected = false;
      client.sendMessage = (to, text) => {
        sentPayloads.push({ to, text });
        return 'sent-1';
      };

      await client.syncOnce();

      const after = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
      assert.strictEqual(after[0].read, true, `PiIntercomClient.syncOnce must mark ${target} message read`);
    }

    assert.strictEqual(sentPayloads.length, 2);
    assert.ok(sentPayloads.some((p) => p.to === 'claude#session1' && p.text.includes('hello claude#session1')));
    assert.ok(sentPayloads.some((p) => p.to === 'agent.v1' && p.text.includes('hello agent.v1')));
  });

  test('POST /api/intercom/ack returns 200 for claude#session1, agent.v1, legacyplain and 400 for traversal/DOS/symlink escapes', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-http-ack-legacy-');

    const server = createServer();
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));
    const authToken = server.authToken;

    // 1. Valid legacy mailboxes: claude#session1, agent.v1, legacyplain
    for (const agent of ['claude#session1', 'agent.v1', 'legacyplain']) {
      const msgId = crypto.randomUUID();
      const legacyFile = getInboxFile(agent, meshDir);
      fs.writeFileSync(legacyFile, JSON.stringify([{
        id: msgId,
        from: 'tester',
        message: 'ack me',
        timestamp: new Date().toISOString(),
        read: false
      }], null, 2));

      const res = await httpJsonRequest({
        port,
        reqPath: '/api/intercom/ack',
        body: { agent, messageId: msgId, status: 'COMPLETED', result: 'ok' },
        authToken
      });
      assert.strictEqual(res.status, 200, `Expected 200 for ${agent}, got ${res.status}: ${res.body}`);
      assert.strictEqual(res.json.status, 'COMPLETED');
      assert.strictEqual(res.json.read, true);
    }

    // 2. Traversal and DOS device payloads must return 400
    for (const badAgent of ['../evil#1', 'CON#session', '.hidden']) {
      const res = await httpJsonRequest({
        port,
        reqPath: '/api/intercom/ack',
        body: { agent: badAgent, messageId: 'msg-1', status: 'COMPLETED' },
        authToken
      });
      assert.strictEqual(res.status, 400, `Expected 400 for ${badAgent}, got ${res.status}`);
    }

    // 3. Symlink escapes (both discrete inbox dir symlink and legacy file symlink) must throw SecurityError / HTTP 400
    if (process.platform !== 'win32') {
      const outsideDir = path.join(path.dirname(meshDir), 'outside');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, 'escaped.json');
      fs.writeFileSync(outsideFile, JSON.stringify([{ id: 'esc-1', read: false }]));

      // Discrete inbox directory symlink
      const discreteInboxRoot = path.join(meshDir, 'inbox');
      fs.mkdirSync(discreteInboxRoot, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(discreteInboxRoot, 'symdiscrete'));

      assert.throws(
        () => updateMessageStatus('symdiscrete', 'esc-1', 'COMPLETED'),
        (err) => err instanceof SecurityError
      );
      await assert.rejects(
        () => updateMessageStatusAsync('symdiscrete', 'esc-1', 'COMPLETED'),
        (err) => err instanceof SecurityError
      );
      await assert.rejects(
        () => checkAndMarkReadAsync('symdiscrete', { meshDir }),
        (err) => err instanceof SecurityError
      );
      const symDiscreteRes = await httpJsonRequest({
        port,
        reqPath: '/api/intercom/ack',
        body: { agent: 'symdiscrete', messageId: 'esc-1', status: 'COMPLETED' },
        authToken
      });
      assert.strictEqual(symDiscreteRes.status, 400, 'Discrete symlink escape must return HTTP 400');

      // Legacy session file symlink
      fs.symlinkSync(outsideFile, getInboxFile('symleg#s1', meshDir));
      assert.throws(
        () => updateMessageStatus('symleg#s1', 'esc-1', 'COMPLETED'),
        (err) => err instanceof SecurityError
      );
      await assert.rejects(
        () => updateMessageStatusAsync('symleg#s1', 'esc-1', 'COMPLETED'),
        (err) => err instanceof SecurityError
      );
      await assert.rejects(
        () => checkAndMarkReadAsync('symleg#s1', { meshDir }),
        (err) => err instanceof SecurityError
      );
      const symLegacyRes = await httpJsonRequest({
        port,
        reqPath: '/api/intercom/ack',
        body: { agent: 'symleg#s1', messageId: 'esc-1', status: 'COMPLETED' },
        authToken
      });
      assert.strictEqual(symLegacyRes.status, 400, 'Legacy symlink escape must return HTTP 400');
    }
  });
});
