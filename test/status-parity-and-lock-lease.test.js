// test/status-parity-and-lock-lease.test.js
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const {
  writeMessage,
  readInboxAsync,
  readInboxMessageSync,
  readInboxMessageAsync,
  updateDiscreteEnvelopeAsync,
  checkAndMarkReadAsync,
  withLock,
  getInboxFile,
  getLegacyInboxLockKey,
  safeWriteJson,
  clearMeshCache,
  SecurityError,
  LockLeaseLostError
} = require('../src/core/mesh');
const {
  getDlqDir,
  getDlqMessage,
  getDlqMessageAsync,
  updateMessageStatus,
  updateMessageStatusAsync,
  getMessageStatus,
  getMessageStatusAsync,
  isTransientError
} = require('../src/core/dlq');
const { dispatchMessage } = require('../src/core/server');
const { handleRequest } = require('../src/routes/router');
const {
  withIsolatedMeshEnv,
  listenEphemeral,
  closeServer
} = require('./helpers/isolated-env');

function httpRequestJson(port, method, reqPath, token, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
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
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw: data });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('Solution 1: Status lookup & async update parity', () => {
  test('dotted and session-scoped legacy agents work consistently across ack, status sync/async, DLQ, and HTTP while rejecting unsafe names', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-legacy-status-parity-');
    clearMeshCache();

    const token = 'test-token-status-parity';
    const server = http.createServer((req, res) => {
      handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage, broadcastEvent: () => {} });
    });
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    // Seed legacy dotted agent mailbox mesh/agent.v2.json
    const dottedAgent = 'agent.v2';
    const dottedFile = getInboxFile(dottedAgent, ctx.meshDir);
    safeWriteJson(dottedFile, [
      {
        id: 'msg-dotted-1',
        from: 'planner',
        to: dottedAgent,
        message: 'legacy dotted task',
        status: 'QUEUED',
        read: false
      }
    ]);

    // Seed legacy session-scoped agent mailbox mesh/claude-s1.json
    const sessionAgent = 'claude#s1';
    const sessionFile = getInboxFile(sessionAgent, ctx.meshDir);
    safeWriteJson(sessionFile, [
      {
        id: 'msg-session-1',
        from: 'planner',
        to: sessionAgent,
        message: 'legacy session task',
        status: 'QUEUED',
        read: false
      }
    ]);

    // Seed a DLQ entry for dottedAgent to verify non-discrete agents still inspect DLQ
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dlqDir, 'dlq-dotted-1.json'),
      JSON.stringify({
        id: 'dlq-dotted-1',
        from: 'planner',
        to: dottedAgent,
        failureReason: 'ETIMEDOUT'
      }),
      { mode: 0o600 }
    );

    // 1. POST /api/intercom/ack and GET /api/intercom/status/agent.v2/msg-dotted-1 both return HTTP 200 COMPLETED
    const ackRes = await httpRequestJson(port, 'POST', '/api/intercom/ack', token, {
      agent: dottedAgent,
      messageId: 'msg-dotted-1',
      status: 'COMPLETED',
      result: { ok: true }
    });
    assert.equal(ackRes.status, 200);
    assert.equal(ackRes.body.status, 'COMPLETED');
    assert.deepEqual(ackRes.body.result, { ok: true });

    const statusRes = await httpRequestJson(
      port,
      'GET',
      `/api/intercom/status/${encodeURIComponent(dottedAgent)}/msg-dotted-1`,
      token
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.id, 'msg-dotted-1');
    assert.equal(statusRes.body.status, 'COMPLETED');
    assert.equal(statusRes.body.read, true);

    // Sync and async parity for dotted and session-scoped agents
    const syncDotted = getMessageStatus(dottedAgent, 'msg-dotted-1');
    const asyncDotted = await getMessageStatusAsync(dottedAgent, 'msg-dotted-1');
    assert.equal(syncDotted.status, 'COMPLETED');
    assert.equal(asyncDotted.status, 'COMPLETED');

    const syncSession = getMessageStatus(sessionAgent, 'msg-session-1');
    const asyncSession = await getMessageStatusAsync(sessionAgent, 'msg-session-1');
    assert.equal(syncSession.id, 'msg-session-1');
    assert.equal(asyncSession.id, 'msg-session-1');

    // DLQ lookup works for dotted legacy agent
    const syncDlq = getMessageStatus(dottedAgent, 'dlq-dotted-1');
    const asyncDlq = await getMessageStatusAsync(dottedAgent, 'dlq-dotted-1');
    assert.equal(syncDlq.status, 'DLQ_FAILED');
    assert.equal(asyncDlq.status, 'DLQ_FAILED');

    // Missing message for dotted agent returns null cleanly (skips discrete archive/tombstone dirs without throwing)
    assert.equal(getMessageStatus(dottedAgent, 'does-not-exist'), null);
    assert.equal(await getMessageStatusAsync(dottedAgent, 'does-not-exist'), null);

    // Unsafe identifiers still rejected with SecurityError and HTTP 400
    for (const badAgent of ['.hidden', '../escape', 'CON', 'bad\0name']) {
      assert.throws(() => getMessageStatus(badAgent, 'msg-1'), (err) => err instanceof SecurityError);
      await assert.rejects(() => getMessageStatusAsync(badAgent, 'msg-1'), (err) => err instanceof SecurityError);
    }
    const badHttp = await httpRequestJson(port, 'GET', `/api/intercom/status/${encodeURIComponent('.hidden')}/msg-1`, token);
    assert.equal(badHttp.status, 400);
  });

  test('mixed mailbox falls back to legacy mesh/<agent>.json on both cold cache and warm inboxDirCache', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-mixed-mailbox-');
    clearMeshCache();

    const token = 'test-token-mixed';
    const server = http.createServer((req, res) => {
      handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage });
    });
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    const agent = 'worker-1';
    // Create discrete envelope in mesh/inbox/worker-1/
    const discreteMsg = await writeMessage(agent, {
      from: 'lead',
      to: agent,
      message: 'discrete envelope message'
    });

    // Also create legacy message in mesh/worker-1.json
    const legacyFile = getInboxFile(agent, ctx.meshDir);
    safeWriteJson(legacyFile, [
      {
        id: 'msg-legacy-1',
        from: 'lead',
        to: agent,
        message: 'older legacy message',
        status: 'QUEUED',
        read: false
      }
    ]);

    // Cold cache: discrete message resolves, AND legacy message resolves via fallback
    clearMeshCache();
    assert.equal(readInboxMessageSync(agent, discreteMsg.messageId).id, discreteMsg.messageId);
    assert.equal((await readInboxMessageAsync(agent, discreteMsg.messageId)).id, discreteMsg.messageId);
    assert.equal(getMessageStatus(agent, 'msg-legacy-1').id, 'msg-legacy-1');
    assert.equal((await getMessageStatusAsync(agent, 'msg-legacy-1')).id, 'msg-legacy-1');

    // Warm inboxDirCache: load discrete inbox into cache, then verify legacy fallback still succeeds
    await readInboxAsync(agent);
    assert.equal(getMessageStatus(agent, 'msg-legacy-1').id, 'msg-legacy-1');
    assert.equal((await getMessageStatusAsync(agent, 'msg-legacy-1')).id, 'msg-legacy-1');

    const httpRes = await httpRequestJson(port, 'GET', `/api/intercom/status/${agent}/msg-legacy-1`, token);
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.id, 'msg-legacy-1');
  });

  test('getDlqMessageAsync and GET /api/intercom/status resolve legacy expired_<epochMs>_<id>.json files with DLQ_FAILED', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-expired-dlq-');
    clearMeshCache();

    const token = 'test-token-expired-dlq';
    const server = http.createServer((req, res) => {
      handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage });
    });
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    const agent = 'worker-1';
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true, mode: 0o700 });
    const expiredFile = path.join(dlqDir, `expired_${Date.now()}_exp-1.json`);
    fs.writeFileSync(
      expiredFile,
      JSON.stringify({
        id: 'exp-1',
        from: 'sender',
        to: agent,
        failureReason: 'TTL_EXPIRED',
        retries: 0
      }),
      { mode: 0o600 }
    );

    const syncDlq = getDlqMessage('exp-1');
    const asyncDlq = await getDlqMessageAsync('exp-1');
    assert.ok(syncDlq && syncDlq.id === 'exp-1');
    assert.ok(asyncDlq && asyncDlq.id === 'exp-1');

    const syncStatus = getMessageStatus(agent, 'exp-1');
    const asyncStatus = await getMessageStatusAsync(agent, 'exp-1');
    assert.equal(syncStatus.status, 'DLQ_FAILED');
    assert.equal(asyncStatus.status, 'DLQ_FAILED');

    const httpRes = await httpRequestJson(port, 'GET', `/api/intercom/status/${agent}/exp-1`, token);
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.id, 'exp-1');
    assert.equal(httpRes.body.status, 'DLQ_FAILED');

    // Direct DLQ hit must NOT scan dlqDir
    const directId = 'direct-dlq-1';
    fs.writeFileSync(
      path.join(dlqDir, `${directId}.json`),
      JSON.stringify({ id: directId, from: 'sender', to: agent, failureReason: 'EBUSY' }),
      { mode: 0o600 }
    );
    const origReaddir = fs.promises.readdir;
    let dlqReaddirCount = 0;
    fs.promises.readdir = async function patchedReaddir(p, ...args) {
      if (path.resolve(String(p)) === path.resolve(dlqDir)) dlqReaddirCount++;
      return origReaddir.call(this, p, ...args);
    };
    try {
      const directHit = await getDlqMessageAsync(directId);
      assert.equal(directHit.id, directId);
      assert.equal(dlqReaddirCount, 0, 'Direct DLQ hit must not scan dlqDir');
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });

  test('updateMessageStatusAsync rejects invalid status with HTTP 400 error matching updateMessageStatus and leaves disk untouched', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-invalid-status-');
    clearMeshCache();

    const agent = 'validator_worker';
    const written = await writeMessage(agent, {
      from: 'lead',
      to: agent,
      message: 'do not corrupt me'
    });
    const inboxDir = path.join(ctx.meshDir, 'inbox', agent);
    const files = fs.readdirSync(inboxDir);
    assert.equal(files.length, 1);
    const envelopePath = path.join(inboxDir, files[0]);
    const beforeRaw = fs.readFileSync(envelopePath, 'utf8');

    let syncErr = null;
    try {
      updateMessageStatus(agent, written.messageId, 'BOGUS_STATUS');
    } catch (err) {
      syncErr = err;
    }
    assert.ok(syncErr);
    assert.equal(syncErr.statusCode, 400);

    let asyncErr = null;
    try {
      await updateMessageStatusAsync(agent, written.messageId, 'BOGUS_STATUS');
    } catch (err) {
      asyncErr = err;
    }
    assert.ok(asyncErr);
    assert.equal(asyncErr.statusCode, 400);
    assert.equal(asyncErr.message, syncErr.message);

    // Envelope on disk must remain completely unchanged
    const afterRaw = fs.readFileSync(envelopePath, 'utf8');
    assert.equal(afterRaw, beforeRaw);
  });
});

describe('Solution 2: Typed LockLeaseLostError fail-fast propagation', () => {
  test('LockLeaseLostError has name, statusCode 409, is exported, and is classified as transient in DLQ', () => {
    const err = new LockLeaseLostError('lease expired');
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'LockLeaseLostError');
    assert.equal(err.statusCode, 409);
    assert.equal(err.message, 'lease expired');

    assert.equal(isTransientError(err), true);
    assert.equal(isTransientError('LockLeaseLostError: Lock lease lost for resource "worker-1"'), true);
  });

  test('withLock records LockLeaseLostError on lockHandle.leaseError when lock token is stolen', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-withlock-lease-err-');
    let observedHandle = null;
    let callbackErr = null;

    await withLock('stolen_res', async (lockHandle) => {
      observedHandle = lockHandle;
      // Steal lock token in metadata.json
      const metaFile = path.join(lockHandle.lockDir, 'metadata.json');
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      meta.token = crypto.randomUUID();
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), 'utf8');

      // Wait for renewal tick to detect stolen token
      await new Promise((r) => setTimeout(r, 90));
    }, {
      meshDir: ctx.meshDir,
      ttlMs: 120,
      renew: true,
      renewIntervalMs: 25,
      onLeaseLost: (_handle, err) => { callbackErr = err; }
    });

    assert.equal(observedHandle.leaseLost, true);
    assert.ok(observedHandle.leaseError instanceof LockLeaseLostError);
    assert.equal(observedHandle.leaseError.statusCode, 409);
    assert.ok(callbackErr instanceof LockLeaseLostError);
  });

  test('updateDiscreteEnvelopeAsync rejects with LockLeaseLostError on lease loss without writing, and propagates updaterFn errors', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-update-lease-loss-');
    clearMeshCache();

    const agent = 'lease_ack_agent';
    const written = await writeMessage(agent, {
      from: 'planner',
      to: agent,
      message: 'must not silently return null'
    });
    const inboxDir = path.join(ctx.meshDir, 'inbox', agent);
    const envelopePath = path.join(inboxDir, fs.readdirSync(inboxDir)[0]);
    const beforeRaw = fs.readFileSync(envelopePath, 'utf8');

    // 1. Plain Error from updaterFn must propagate (not return null)
    await assert.rejects(
      () => updateDiscreteEnvelopeAsync(agent, written.messageId, () => {
        throw new Error('custom updater failure');
      }, { meshDir: ctx.meshDir }),
      (err) => err instanceof Error && err.message === 'custom updater failure'
    );
    assert.equal(fs.readFileSync(envelopePath, 'utf8'), beforeRaw);

    // 2. Stolen lock token during read causes LockLeaseLostError (statusCode 409) and leaves envelope unchanged
    const lockMetaPath = path.join(ctx.meshDir, 'locks', `${agent}.lock`, 'metadata.json');
    const origOpen = fs.promises.open;
    let stoleToken = false;
    fs.promises.open = async function patchedOpen(p, ...args) {
      const result = await origOpen.call(this, p, ...args);
      if (!stoleToken && String(p) === envelopePath) {
        stoleToken = true;
        const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
        meta.token = crypto.randomUUID();
        fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        await new Promise((r) => setTimeout(r, 80));
      }
      return result;
    };

    try {
      await assert.rejects(
        () => updateDiscreteEnvelopeAsync(
          agent,
          written.messageId,
          (m) => ({ ...m, status: 'COMPLETED' }),
          { meshDir: ctx.meshDir, ttlMs: 120, renewIntervalMs: 25 }
        ),
        (err) => err instanceof LockLeaseLostError && err.statusCode === 409
      );
    } finally {
      fs.promises.open = origOpen;
    }

    assert.equal(fs.readFileSync(envelopePath, 'utf8'), beforeRaw, 'Envelope must remain unchanged on lease loss');
  });

  test('checkAndMarkReadAsync aborts immediately on chunk 1 lease loss without marking chunk 2, and retry marks remaining cleanly', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-markread-lease-loss-');
    clearMeshCache();

    const agent = 'lease_markread_agent';
    const baseEpoch = Date.now() - 1000;
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const res = await writeMessage(agent, {
        from: 'planner',
        to: agent,
        message: `msg-${i}`,
        epochMs: baseEpoch + i
      });
      ids.push(res.messageId);
    }

    // With chunkSize: 2, chunk 1 has [msg-0, msg-1] and chunk 2 has [msg-2, msg-3].
    // Steal the lock token after the first envelope rename (msg-0 committed) and pause so renewal detects loss before msg-1.
    const lockMetaPath = path.join(ctx.meshDir, 'locks', `${agent}.lock`, 'metadata.json');
    const origRename = fs.promises.rename;
    let renameCount = 0;
    fs.promises.rename = async function patchedRename(src, dest) {
      const res = await origRename.call(this, src, dest);
      if (String(dest).includes(path.join('inbox', agent)) && String(dest).endsWith('.json')) {
        renameCount++;
        if (renameCount === 1 && fs.existsSync(lockMetaPath)) {
          const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
          meta.token = crypto.randomUUID();
          fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
          await new Promise((r) => setTimeout(r, 80));
        }
      }
      return res;
    };

    try {
      await assert.rejects(
        () => checkAndMarkReadAsync(agent, {
          meshDir: ctx.meshDir,
          chunkSize: 2,
          ttlMs: 120,
          renewIntervalMs: 25,
          fsync: false
        }),
        (err) => err instanceof LockLeaseLostError && err.statusCode === 409
      );
    } finally {
      fs.promises.rename = origRename;
    }

    // Clean up stolen lock directory so retry can acquire cleanly
    fs.rmSync(path.dirname(lockMetaPath), { recursive: true, force: true });

    // Verify msg-0 is read, while msg-1, msg-2, msg-3 are ALL still unread (no chunk-2 gap!)
    const afterAbort = await readInboxAsync(agent, { meshDir: ctx.meshDir });
    const byId = new Map(afterAbort.map((m) => [m.id, m]));
    assert.equal(byId.get(ids[0]).read, true, 'msg-0 was committed before lease loss');
    assert.equal(byId.get(ids[1]).read, false, 'msg-1 must remain unread');
    assert.equal(byId.get(ids[2]).read, false, 'chunk 2 msg-2 must NOT be marked read after chunk 1 lease loss');
    assert.equal(byId.get(ids[3]).read, false, 'chunk 2 msg-3 must NOT be marked read after chunk 1 lease loss');

    // Retry marks all remaining 3 unread messages cleanly in FIFO order
    const retryMarked = await checkAndMarkReadAsync(agent, {
      meshDir: ctx.meshDir,
      chunkSize: 2,
      fsync: false
    });
    assert.deepEqual(retryMarked.map((m) => m.id), [ids[1], ids[2], ids[3]]);
  });

  test('checkAndMarkReadAsync legacy inbox branch throws LockLeaseLostError on lease loss before writing', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-legacy-markread-lease-');
    clearMeshCache();

    const agent = 'legacy.lease.agent';
    const legacyFile = getInboxFile(agent, ctx.meshDir);
    safeWriteJson(legacyFile, [
      { id: 'leg-1', from: 'planner', to: agent, message: 'legacy unread', read: false }
    ]);
    const beforeRaw = fs.readFileSync(legacyFile, 'utf8');

    const lockKey = getLegacyInboxLockKey(agent);
    const lockMetaPath = path.join(ctx.meshDir, 'locks', `${lockKey}.lock`, 'metadata.json');
    const origOpen = fs.promises.open;
    let stole = false;
    fs.promises.open = async function patchedOpen(p, ...args) {
      const res = await origOpen.call(this, p, ...args);
      if (!stole && String(p) === legacyFile) {
        stole = true;
        const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
        meta.token = crypto.randomUUID();
        fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        await new Promise((r) => setTimeout(r, 80));
      }
      return res;
    };

    try {
      await assert.rejects(
        () => checkAndMarkReadAsync(agent, {
          meshDir: ctx.meshDir,
          ttlMs: 120,
          renewIntervalMs: 25,
          fsync: false
        }),
        (err) => err instanceof LockLeaseLostError && err.statusCode === 409
      );
    } finally {
      fs.promises.open = origOpen;
    }

    assert.equal(fs.readFileSync(legacyFile, 'utf8'), beforeRaw, 'Legacy inbox must not be written after lease loss');
  });

  test('handleTaskAck and handleMarkInboxRead return HTTP 409 when LockLeaseLostError is thrown', async (t) => {
    const ctx = withIsolatedMeshEnv(t, 'intercom-http-409-lease-');
    clearMeshCache();

    const token = 'test-token-http-409';
    const server = http.createServer((req, res) => {
      handleRequest(req, res, { port: server.address().port, authToken: token, dispatchMessage, broadcastEvent: () => {} });
    });
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    const agent = 'http_lease_agent';
    const written = await writeMessage(agent, {
      from: 'planner',
      to: agent,
      message: 'http lease test'
    });
    const inboxDir = path.join(ctx.meshDir, 'inbox', agent);
    const envelopePath = path.join(inboxDir, fs.readdirSync(inboxDir)[0]);
    const lockMetaPath = path.join(ctx.meshDir, 'locks', `${agent}.lock`, 'metadata.json');

    // Trigger LockLeaseLostError in POST /api/intercom/ack by stealing lock token and waiting for renewal
    const origSetTimeout = global.setTimeout;
    const origOpen = fs.promises.open;

    // Speed up renewal timer inside withLock (default 1666ms -> 25ms) for fast deterministic HTTP test
    global.setTimeout = function fastRenewalTimer(fn, delay, ...args) {
      const effectiveDelay = (typeof delay === 'number' && delay >= 1000 && delay <= 2000) ? 25 : delay;
      return origSetTimeout.call(this, fn, effectiveDelay, ...args);
    };

    let stealOnOpen = true;
    fs.promises.open = async function patchedOpen(p, ...args) {
      const res = await origOpen.call(this, p, ...args);
      if (stealOnOpen && String(p) === envelopePath && fs.existsSync(lockMetaPath)) {
        stealOnOpen = false;
        const meta = JSON.parse(fs.readFileSync(lockMetaPath, 'utf8'));
        meta.token = crypto.randomUUID();
        fs.writeFileSync(lockMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        await new Promise((r) => origSetTimeout(r, 80));
      }
      return res;
    };

    try {
      const ackRes = await httpRequestJson(port, 'POST', '/api/intercom/ack', token, {
        agent,
        messageId: written.messageId,
        status: 'COMPLETED'
      });
      assert.equal(ackRes.status, 409, `Expected HTTP 409 on ack lease loss, got ${ackRes.status}: ${ackRes.raw}`);
      assert.match(ackRes.body.error, /lease/i);

      // Clean up stolen lock dir before testing POST /api/intercom/inbox/read
      fs.rmSync(path.dirname(lockMetaPath), { recursive: true, force: true });
      clearMeshCache();

      stealOnOpen = true;
      const readRes = await httpRequestJson(port, 'POST', '/api/intercom/inbox/read', token, {
        agent
      });
      assert.equal(readRes.status, 409, `Expected HTTP 409 on mark-read lease loss, got ${readRes.status}: ${readRes.raw}`);
      assert.match(readRes.body.error, /lease/i);
    } finally {
      global.setTimeout = origSetTimeout;
      fs.promises.open = origOpen;
    }
  });
});
