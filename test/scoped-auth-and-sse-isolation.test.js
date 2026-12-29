'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const {
  issueScopedToken,
  verifyScopedToken,
  authenticateRequest,
  isAuthorizedRequest,
  loadAuthToken,
  loadAgentAuthToken,
  getAuthHeaders,
  getAgentAuthHeaders
} = require('../src/core/auth');
const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { writeMessage, readInboxAsync } = require('../src/core/mesh');
const { enqueueDlq, clearDlq } = require('../src/core/dlq');
const { routes } = require('../src/routes/router');
const { JSON_RPC_ERRORS, getA2ATaskAsync, clearA2ATaskCache } = require('../src/bridges/a2a');
const { withIsolatedMeshEnv, listenEphemeral, closeServer, waitForCondition } = require('./helpers/isolated-env');

function openSseStream({ port, path: reqPath, token }) {
  return new Promise((resolve, reject) => {
    const events = [];
    const comments = [];
    let buffer = '';
    let settled = false;

    const reqHeaders = { Accept: 'text/event-stream' };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: reqHeaders
    }, (res) => {
      if (res.statusCode !== 200) {
        let errBody = '';
        res.on('data', (c) => { errBody += c.toString(); });
        res.on('end', () => {
          settled = true;
          resolve({ statusCode: res.statusCode, headers: res.headers, body: errBody, events, comments, close: () => {} });
        });
        return;
      }

      const handle = {
        statusCode: 200,
        headers: res.headers,
        events,
        comments,
        close: () => {
          try { req.destroy(); } catch {}
          try { res.destroy(); } catch {}
        }
      };

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          if (!frame.trim()) continue;
          if (frame.startsWith(':')) {
            comments.push(frame);
            if (!settled) {
              settled = true;
              resolve(handle);
            }
            continue;
          }
          const lines = frame.split('\n');
          let event = 'message';
          let dataRaw = null;
          for (const line of lines) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) dataRaw = line.slice(5).trim();
          }
          let data = dataRaw;
          try { if (dataRaw) data = JSON.parse(dataRaw); } catch {}
          events.push({ event, data });
          if (!settled) {
            settled = true;
            resolve(handle);
          }
        }
      });
    });

    req.on('error', (err) => {
      if (!settled && err.code !== 'ECONNRESET') {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

describe('Scoped HMAC-SHA256 Token Primitives (src/core/auth.js)', () => {
  const masterSecret = 'a'.repeat(64);

  test('issues and verifies agent, observer, and admin scoped tokens in ic1.<payload>.<sig> format', () => {
    const now = 1700000000;
    const agentIssued = issueScopedToken(masterSecret, { scope: 'agent', agent: 'alice', ttlSeconds: 600, nowSeconds: now });
    assert.match(agentIssued.token, /^ic1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(agentIssued.scope, 'agent');
    assert.equal(agentIssued.agent, 'alice');
    assert.equal(agentIssued.sub, 'alice');
    assert.equal(agentIssued.iat, now);
    assert.equal(agentIssued.exp, now + 600);

    const verifiedAgent = verifyScopedToken(agentIssued.token, masterSecret, { nowSeconds: now + 10 });
    assert.deepEqual(verifiedAgent, {
      role: 'agent',
      scope: 'agent',
      agent: 'alice',
      sub: 'alice',
      tokenType: 'scoped',
      isMaster: false,
      iat: now,
      exp: now + 600
    });

    const obsIssued = issueScopedToken(masterSecret, { scope: 'observer', ttlSeconds: 120, nowSeconds: now });
    assert.equal(obsIssued.sub, null);
    assert.equal(obsIssued.agent, null);
    const verifiedObs = verifyScopedToken(obsIssued.token, masterSecret, { nowSeconds: now + 10 });
    assert.equal(verifiedObs.role, 'observer');
    assert.equal(verifiedObs.agent, null);
    assert.equal(verifiedObs.sub, null);

    const adminIssued = issueScopedToken(masterSecret, { scope: 'admin', ttlSeconds: 120, nowSeconds: now });
    const verifiedAdmin = verifyScopedToken(adminIssued.token, masterSecret, { nowSeconds: now + 10 });
    assert.equal(verifiedAdmin.role, 'admin');
    assert.equal(verifiedAdmin.isMaster, false);
  });

  test('fails closed on tampered signature, tampered payload, wrong secret, malformed format, or expiry', () => {
    const now = 1700000000;
    const issued = issueScopedToken(masterSecret, { scope: 'agent', agent: 'alice', ttlSeconds: 60, nowSeconds: now });
    const [prefix, payloadB64, sigB64] = issued.token.split('.');

    // Expired at exact exp and after exp
    assert.equal(verifyScopedToken(issued.token, masterSecret, { nowSeconds: now + 60 }), null);
    assert.equal(verifyScopedToken(issued.token, masterSecret, { nowSeconds: now + 61 }), null);

    // Wrong secret
    assert.equal(verifyScopedToken(issued.token, 'b'.repeat(64), { nowSeconds: now + 1 }), null);

    // Tampered payload (alice -> bob)
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'bob', scope: 'agent', iat: now, exp: now + 60 }), 'utf8').toString('base64url');
    assert.equal(verifyScopedToken(`${prefix}.${forgedPayload}.${sigB64}`, masterSecret, { nowSeconds: now + 1 }), null);

    // Tampered signature
    const badSig = (sigB64[0] === 'A' ? 'B' : 'A') + sigB64.slice(1);
    assert.equal(verifyScopedToken(`${prefix}.${payloadB64}.${badSig}`, masterSecret, { nowSeconds: now + 1 }), null);

    // Wrong prefix / missing segments / non-base64url
    assert.equal(verifyScopedToken(`ic2.${payloadB64}.${sigB64}`, masterSecret, { nowSeconds: now + 1 }), null);
    assert.equal(verifyScopedToken(`ic1.${payloadB64}`, masterSecret, { nowSeconds: now + 1 }), null);
    assert.equal(verifyScopedToken(`ic1.${payloadB64}.${sigB64}.extra`, masterSecret, { nowSeconds: now + 1 }), null);
    assert.equal(verifyScopedToken(`ic1.not+valid!.${sigB64}`, masterSecret, { nowSeconds: now + 1 }), null);

    // Signed token with invalid agent name (path traversal) still rejected by verifier
    const badClaimsB64 = Buffer.from(JSON.stringify({ sub: '../etc', scope: 'agent', iat: now, exp: now + 60 }), 'utf8').toString('base64url');
    const badClaimsSig = crypto.createHmac('sha256', masterSecret).update(`ic1.${badClaimsB64}`).digest('base64url');
    assert.equal(verifyScopedToken(`ic1.${badClaimsB64}.${badClaimsSig}`, masterSecret, { nowSeconds: now + 1 }), null);
  });

  test('validates issuance inputs (scope, agent name, bounded TTL)', () => {
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'invalid' }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'agent' }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'agent', agent: '../escape' }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'agent', agent: 'CON' }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'observer', agent: 'alice' }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'observer', ttlSeconds: 0 }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'observer', ttlSeconds: 86401 }), (e) => e.statusCode === 400);
    assert.throws(() => issueScopedToken(masterSecret, { scope: 'observer', ttlSeconds: 12.5 }), (e) => e.statusCode === 400);
  });

  test('authenticateRequest resolves master and scoped principals and isAuthorizedRequest stays backward-compatible', () => {
    const masterReq = { headers: { authorization: `Bearer ${masterSecret}` } };
    const masterAuth = authenticateRequest(masterReq, masterSecret);
    assert.equal(masterAuth.authorized, true);
    assert.equal(masterAuth.principal.role, 'admin');
    assert.equal(masterAuth.principal.isMaster, true);
    assert.equal(isAuthorizedRequest(masterReq, masterSecret), true);

    const aliceToken = issueScopedToken(masterSecret, { scope: 'agent', agent: 'alice' }).token;
    const aliceReq = { headers: { authorization: `Bearer ${aliceToken}` } };
    const aliceAuth = authenticateRequest(aliceReq, masterSecret);
    assert.equal(aliceAuth.authorized, true);
    assert.equal(aliceAuth.principal.role, 'agent');
    assert.equal(aliceAuth.principal.agent, 'alice');
    assert.equal(aliceAuth.principal.isMaster, false);
    assert.equal(isAuthorizedRequest(aliceReq, masterSecret), true);

    const badReq = { headers: { authorization: 'Bearer wrong-token' } };
    assert.equal(authenticateRequest(badReq, masterSecret).authorized, false);
    assert.equal(isAuthorizedRequest(badReq, masterSecret), false);
  });

  test('INTERCOM_AGENT_TOKEN takes precedence ahead of INTERCOM_API_TOKEN in loadAgentAuthToken / getAgentAuthHeaders', (t) => {
    const prevAgent = process.env.INTERCOM_AGENT_TOKEN;
    const prevApi = process.env.INTERCOM_API_TOKEN;
    t.after(() => {
      if (prevAgent !== undefined) process.env.INTERCOM_AGENT_TOKEN = prevAgent;
      else delete process.env.INTERCOM_AGENT_TOKEN;
      if (prevApi !== undefined) process.env.INTERCOM_API_TOKEN = prevApi;
      else delete process.env.INTERCOM_API_TOKEN;
    });

    process.env.INTERCOM_API_TOKEN = 'master-api-token';
    process.env.INTERCOM_AGENT_TOKEN = 'scoped-agent-token';
    assert.equal(loadAgentAuthToken(), 'scoped-agent-token');
    assert.deepEqual(getAgentAuthHeaders(), { Authorization: 'Bearer scoped-agent-token' });
    // Admin loadAuthToken still prefers INTERCOM_API_TOKEN
    assert.equal(loadAuthToken(), 'master-api-token');
    assert.deepEqual(getAuthHeaders(), { Authorization: 'Bearer master-api-token' });

    // Falls back to INTERCOM_API_TOKEN when INTERCOM_AGENT_TOKEN is unset
    delete process.env.INTERCOM_AGENT_TOKEN;
    assert.equal(loadAgentAuthToken(), 'master-api-token');
    assert.deepEqual(getAgentAuthHeaders(), { Authorization: 'Bearer master-api-token' });
  });
});

describe('IntercomDaemon — Scoped Token Issuance, SSE Isolation, Inbox & Sender Binding', () => {
  test('POST /api/intercom/auth/token is admin-only and mints working agent & observer tokens', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-mint-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;

    // Admin mints alice token
    const mintAlice = await fetch(`${base}/api/intercom/auth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({ scope: 'agent', agent: 'alice', ttlSeconds: 300 })
    });
    assert.equal(mintAlice.status, 200);
    const aliceData = await mintAlice.json();
    assert.match(aliceData.token, /^ic1\./);
    assert.equal(aliceData.scope, 'agent');
    assert.equal(aliceData.agent, 'alice');

    // Admin mints observer token
    const mintObs = await fetch(`${base}/api/intercom/auth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({ scope: 'observer', ttlSeconds: 300 })
    });
    assert.equal(mintObs.status, 200);
    const obsData = await mintObs.json();
    assert.match(obsData.token, /^ic1\./);
    assert.equal(obsData.scope, 'observer');
    assert.equal(obsData.agent, null);

    // Non-admin tokens cannot mint tokens -> 403
    for (const token of [aliceData.token, obsData.token]) {
      const denied = await fetch(`${base}/api/intercom/auth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ scope: 'agent', agent: 'bob' })
      });
      assert.equal(denied.status, 403);
      const bodyText = await denied.text();
      assert.equal(bodyText.includes(token), false, 'Error response must not echo raw bearer token');
    }

    // Minting admin scope via HTTP is rejected -> 400
    const badScope = await fetch(`${base}/api/intercom/auth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({ scope: 'admin' })
    });
    assert.equal(badScope.status, 400);
  });

  test('enforces SSE isolation: agent token blocked from observer & cross-agent streams without draining inbox or burning slots', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-sse-iso-');
    const daemon = new IntercomDaemon({ port: 0, maxSseClientsPerAgent: 1 });
    await daemon.start();
    t.after(() => daemon.stop());

    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const bobToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'bob' }).token;
    const observerToken = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    // Seed unread message in bob's inbox
    await writeMessage('bob', { sender: 'charlie', recipient: 'bob', body: 'secret-for-bob' });

    // 1. agent:alice requesting ?mode=observer or no ?agent -> 403 and 0 observer sockets registered
    const obsAttempt1 = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?mode=observer',
      token: aliceToken
    });
    assert.equal(obsAttempt1.statusCode, 403);
    assert.equal(daemon.observerClients.size, 0);

    const obsAttempt2 = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events',
      token: aliceToken
    });
    assert.equal(obsAttempt2.statusCode, 403);
    assert.equal(daemon.observerClients.size, 0);

    // 2. agent:alice requesting ?agent=bob -> 403, does not drain bob's inbox, does not consume bob's slot
    const crossAgentAttempt = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=bob',
      token: aliceToken
    });
    assert.equal(crossAgentAttempt.statusCode, 403);
    assert.equal(daemon.sseClients.has('bob'), false);

    const bobInboxBefore = await readInboxAsync('bob');
    assert.equal(bobInboxBefore.length, 1);
    assert.equal(bobInboxBefore[0].payload.message, 'secret-for-bob');

    // 3. bob can still connect with its own agent:bob token (slot was not exhausted!) and receives its message
    const bobStream = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=bob',
      token: bobToken
    });
    t.after(() => bobStream.close());
    assert.equal(bobStream.statusCode, 200);
    await waitForCondition(
      () => bobStream.events.some((e) => e.data?.payload?.message === 'secret-for-bob'),
      { label: 'bob receives queued message' }
    );

    // 4. observer token cannot attach to per-agent stream (?agent=alice -> 403), but succeeds on ?mode=observer (200)
    const obsAgentAttempt = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice',
      token: observerToken
    });
    assert.equal(obsAgentAttempt.statusCode, 403);

    const obsStream = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?mode=observer',
      token: observerToken
    });
    t.after(() => obsStream.close());
    assert.equal(obsStream.statusCode, 200);
    assert.equal(daemon.observerClients.size, 1);
  });

  test('enforces sender binding, inbox isolation, and admin-only routes on IntercomDaemon', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-routes-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;
    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const observerToken = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    // Seed messages for alice and bob
    const seedBob = await writeMessage('bob', { sender: 'charlie', recipient: 'bob', body: 'bob-private' });
    const seedAlice = await writeMessage('alice', { sender: 'charlie', recipient: 'alice', body: 'alice-private' });

    // Spoofing sender: "bob" with agent:alice -> 403
    const spoofSend = await fetch(`${base}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ sender: 'bob', recipient: 'charlie', message: 'spoofed' })
    });
    assert.equal(spoofSend.status, 403);

    // Sending with sender: "alice" (or omitted sender) succeeds and binds sender to alice
    const validSend = await fetch(`${base}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ recipient: 'charlie', message: 'from-alice' })
    });
    assert.equal(validSend.status, 200);
    const validSendBody = await validSend.json();
    assert.equal(validSendBody.envelope.sender, 'alice');

    // Broadcast & channel send spoofing -> 403
    const spoofBroadcast = await fetch(`${base}/api/intercom/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ from: 'bob', to: 'charlie', message: 'spoofed' })
    });
    assert.equal(spoofBroadcast.status, 403);

    const spoofChannel = await fetch(`${base}/api/intercom/channels/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ channel: 'general', from: 'bob', message: 'spoofed' })
    });
    assert.equal(spoofChannel.status, 403);

    // Cross-agent inbox read, mark-read, clear, ack -> 403
    assert.equal((await fetch(`${base}/api/intercom/inbox?agent=bob`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    })).status, 403);

    assert.equal((await fetch(`${base}/api/intercom/inbox/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ agent: 'bob' })
    })).status, 403);

    assert.equal((await fetch(`${base}/api/intercom/inbox?agent=bob`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` }
    })).status, 403);

    assert.equal((await fetch(`${base}/api/intercom/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ agent: 'bob', messageId: seedBob.envelope.id, status: 'COMPLETED' })
    })).status, 403);

    // Own inbox read, ack, mark-read, clear -> 200
    assert.equal((await fetch(`${base}/api/intercom/inbox?agent=alice`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    })).status, 200);

    assert.equal((await fetch(`${base}/api/intercom/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ agent: 'alice', messageId: seedAlice.envelope.id, status: 'COMPLETED' })
    })).status, 200);

    assert.equal((await fetch(`${base}/api/intercom/inbox/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ agent: 'alice' })
    })).status, 200);

    assert.equal((await fetch(`${base}/api/intercom/inbox?agent=alice`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` }
    })).status, 200);

    // Observer can inspect peers and metrics (200)
    assert.equal((await fetch(`${base}/api/intercom/peers`, {
      headers: { Authorization: `Bearer ${observerToken}` }
    })).status, 200);

    assert.equal((await fetch(`${base}/metrics`, {
      headers: { Authorization: `Bearer ${observerToken}` }
    })).status, 200);

    // Observer cannot send or mutate
    assert.equal((await fetch(`${base}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({ sender: 'alice', recipient: 'bob', message: 'nope' })
    })).status, 403);

    // Neither observer nor agent can call admin-only endpoints (shutdown, spawn, dlq/clear)
    for (const token of [aliceToken, observerToken]) {
      for (const ep of ['/api/intercom/shutdown', '/api/intercom/spawn', '/api/intercom/dlq/clear']) {
        const res = await fetch(`${base}${ep}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ agent: 'opencode' })
        });
        assert.equal(res.status, 403, `${ep} must return 403 for non-admin token`);
      }
    }
  });

  test('INTERCOM_STRICT_AGENT_AUTH=true rejects raw master tokens on agent SSE & send while allowing scoped agent tokens and admin ops', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-strict-agent-');
    const prevStrict = process.env.INTERCOM_STRICT_AGENT_AUTH;
    process.env.INTERCOM_STRICT_AGENT_AUTH = 'true';
    t.after(() => {
      if (prevStrict !== undefined) process.env.INTERCOM_STRICT_AGENT_AUTH = prevStrict;
      else delete process.env.INTERCOM_STRICT_AGENT_AUTH;
    });

    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;

    // Raw master token rejected on per-agent SSE and send
    const masterAgentSse = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice',
      token: daemon.authToken
    });
    assert.equal(masterAgentSse.statusCode, 403);

    const masterSend = await fetch(`${base}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({ sender: 'alice', recipient: 'bob', message: 'blocked-in-strict-mode' })
    });
    assert.equal(masterSend.status, 403);

    // Raw master token still works for minting scoped tokens and observer SSE
    const mintRes = await fetch(`${base}/api/intercom/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({ scope: 'agent', agent: 'alice' })
    });
    assert.equal(mintRes.status, 200);
    const { token: aliceToken } = await mintRes.json();

    const masterObsSse = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?mode=observer',
      token: daemon.authToken
    });
    t.after(() => masterObsSse.close());
    assert.equal(masterObsSse.statusCode, 200);

    // Scoped agent token succeeds on per-agent SSE and send
    const aliceSse = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice',
      token: aliceToken
    });
    t.after(() => aliceSse.close());
    assert.equal(aliceSse.statusCode, 200);

    const aliceSend = await fetch(`${base}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ sender: 'alice', recipient: 'bob', message: 'allowed-with-scoped-token' })
    });
    assert.equal(aliceSend.status, 200);
  });

  test('enforces participant scoping on GET /api/intercom/dlq for agent, observer, admin, and unrecognized roles', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-dlq-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;
    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const observerToken = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    // Seed only non-alice DLQ entries first -> alice must receive []
    enqueueDlq({ id: 'dlq-bob-carol', from: 'bob', to: 'carol', message: 'secret-bob-carol' }, 'target unreachable');

    const aliceEmptyRes = await fetch(`${base}/api/intercom/dlq`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(aliceEmptyRes.status, 200);
    assert.deepEqual(await aliceEmptyRes.json(), []);

    // Seed DLQ entries matching alice across from, sender, to, and recipient fields
    enqueueDlq({ id: 'dlq-from-alice', from: 'alice', to: 'bob', message: 'from-alice-msg' }, 'delivery failed');
    enqueueDlq({ id: 'dlq-sender-alice', sender: 'alice', recipient: 'carol', message: 'sender-alice-msg' }, 'delivery failed');
    enqueueDlq({ id: 'dlq-to-alice', from: 'bob', to: 'alice', message: 'to-alice-msg' }, 'delivery failed');
    enqueueDlq({ id: 'dlq-recipient-alice', sender: 'carol', recipient: 'alice', message: 'recipient-alice-msg' }, 'delivery failed');
    enqueueDlq({ id: 'dlq-dave-eve', sender: 'dave', recipient: 'eve', message: 'secret-dave-eve' }, 'delivery failed');

    // Scoped agent:alice receives only the 4 entries involving alice
    const aliceRes = await fetch(`${base}/api/intercom/dlq`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(aliceRes.status, 200);
    const aliceDlq = await aliceRes.json();
    const aliceIds = aliceDlq.map((e) => e.id).sort();
    assert.deepEqual(aliceIds, [
      'dlq-from-alice',
      'dlq-recipient-alice',
      'dlq-sender-alice',
      'dlq-to-alice'
    ]);

    // Admin and observer receive all 6 DLQ entries across the mesh
    for (const [label, token] of [['admin', daemon.authToken], ['observer', observerToken]]) {
      const res = await fetch(`${base}/api/intercom/dlq`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(res.status, 200, `${label} must be able to read full DLQ`);
      const items = await res.json();
      assert.equal(items.length, 6, `${label} must see all DLQ entries`);
    }

    // Unrecognized role fails closed with HTTP 403
    const getDlqRoute = routes.find((r) => r.method === 'GET' && r.route === '/api/intercom/dlq');
    assert.ok(getDlqRoute);
    let capturedStatus = null;
    let capturedBody = '';
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead(code) { capturedStatus = code; this.headersSent = true; },
      end(chunk) { capturedBody = String(chunk || ''); this.writableEnded = true; }
    };
    await getDlqRoute.handler({}, fakeRes, {
      principal: { role: 'unknown-role', agent: 'alice' }
    });
    assert.equal(capturedStatus, 403);
    assert.match(capturedBody, /unsupported token scope/i);

    clearDlq();
  });

  test('enforces A2A task participant scoping across REST GET and JSON-RPC tasks/get and tasks/cancel', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-a2a-');
    clearA2ATaskCache();
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;
    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const bobToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'bob' }).token;
    const observerToken = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    // Create 3 tasks: alice->bob, bob->alice, bob->carol
    const createTask = async (token, sender, recipient, text) => {
      const res = await fetch(`${base}/a2a/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `create-${sender}-${recipient}`,
          method: 'message/send',
          params: { sender, recipient, message: { content: { text } } }
        })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.error, undefined);
      return body.result;
    };

    const aliceSentTask = await createTask(aliceToken, 'alice', 'bob', 'alice-to-bob-secret');
    const aliceRecvTask = await createTask(bobToken, 'bob', 'alice', 'bob-to-alice-secret');
    const bobCarolTask = await createTask(bobToken, 'bob', 'carol', 'bob-to-carol-confidential');

    // 1. Alice can read tasks where she is sender or recipient via REST and JSON-RPC
    for (const ownTask of [aliceSentTask, aliceRecvTask]) {
      for (const taskPath of [`/a2a/tasks/${ownTask.taskId}`, `/a2a/v1/tasks/${ownTask.taskId}`]) {
        const res = await fetch(`${base}${taskPath}`, {
          headers: { Authorization: `Bearer ${aliceToken}` }
        });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.taskId, ownTask.taskId);
      }

      const rpcGet = await fetch(`${base}/a2a/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `get-${ownTask.taskId}`,
          method: 'tasks/get',
          params: { id: ownTask.taskId }
        })
      });
      assert.equal(rpcGet.status, 200);
      const rpcGetBody = await rpcGet.json();
      assert.equal(rpcGetBody.error, undefined);
      assert.equal(rpcGetBody.result.taskId, ownTask.taskId);
    }

    // 2. Alice is blocked from reading bob->carol via REST GET (403) and JSON-RPC tasks/get (FORBIDDEN)
    for (const taskPath of [`/a2a/tasks/${bobCarolTask.taskId}`, `/a2a/v1/tasks/${bobCarolTask.taskId}`]) {
      const res = await fetch(`${base}${taskPath}`, {
        headers: { Authorization: `Bearer ${aliceToken}` }
      });
      assert.equal(res.status, 403);
      const text = await res.text();
      assert.equal(text.includes('carol'), false, '403 response must not leak task participant or payload');
      assert.equal(text.includes(bobCarolTask.metadata.meshId), false, '403 response must not leak meshId');
    }

    const aliceCrossGet = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cross-get',
        method: 'tasks/get',
        params: { id: bobCarolTask.taskId }
      })
    });
    assert.equal(aliceCrossGet.status, 200);
    const aliceCrossGetBody = await aliceCrossGet.json();
    assert.equal(aliceCrossGetBody.result, undefined);
    assert.equal(aliceCrossGetBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);
    assert.equal(JSON.stringify(aliceCrossGetBody).includes('carol'), false);

    // 3. Alice is blocked from canceling bob->carol, and task remains SUBMITTED on disk and in cache
    const aliceCrossCancel = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'cross-cancel',
        method: 'tasks/cancel',
        params: { id: bobCarolTask.taskId }
      })
    });
    assert.equal(aliceCrossCancel.status, 200);
    const aliceCrossCancelBody = await aliceCrossCancel.json();
    assert.equal(aliceCrossCancelBody.result, undefined);
    assert.equal(aliceCrossCancelBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const cachedAfterDenied = await getA2ATaskAsync(bobCarolTask.taskId);
    assert.equal(cachedAfterDenied.status, 'SUBMITTED');
    clearA2ATaskCache();
    const diskAfterDenied = await getA2ATaskAsync(bobCarolTask.taskId);
    assert.equal(diskAfterDenied.status, 'SUBMITTED');

    // 4. Alice can cancel tasks where she is sender or recipient
    for (const ownTask of [aliceSentTask, aliceRecvTask]) {
      const cancelRes = await fetch(`${base}/a2a/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `cancel-${ownTask.taskId}`,
          method: 'tasks/cancel',
          params: { id: ownTask.taskId }
        })
      });
      assert.equal(cancelRes.status, 200);
      const cancelBody = await cancelRes.json();
      assert.equal(cancelBody.error, undefined);
      assert.equal(cancelBody.result.status, 'CANCELED');
    }

    // 5. Observer can read any task via REST GET and JSON-RPC tasks/get,
    //    gets JSON-RPC FORBIDDEN on JSON-RPC message/send and tasks/cancel,
    //    and gets HTTP 403 on flat REST POST /a2a/sendMessage
    const obsGet = await fetch(`${base}/a2a/tasks/${bobCarolTask.taskId}`, {
      headers: { Authorization: `Bearer ${observerToken}` }
    });
    assert.equal(obsGet.status, 200);
    assert.equal((await obsGet.json()).taskId, bobCarolTask.taskId);

    const obsRpcGet = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'obs-rpc-get',
        method: 'tasks/get',
        params: { id: bobCarolTask.taskId }
      })
    });
    assert.equal(obsRpcGet.status, 200);
    const obsRpcGetBody = await obsRpcGet.json();
    assert.equal(obsRpcGetBody.error, undefined);
    assert.equal(obsRpcGetBody.result.taskId, bobCarolTask.taskId);

    const obsSendRpc = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'obs-send',
        method: 'message/send',
        params: { recipient: 'carol', message: { content: { text: 'observer write' } } }
      })
    });
    assert.equal(obsSendRpc.status, 200);
    const obsSendRpcBody = await obsSendRpc.json();
    assert.equal(obsSendRpcBody.result, undefined);
    assert.equal(obsSendRpcBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const obsCancelHttp = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'obs-cancel',
        method: 'tasks/cancel',
        params: { id: bobCarolTask.taskId }
      })
    });
    assert.equal(obsCancelHttp.status, 200);
    const obsCancelBody = await obsCancelHttp.json();
    assert.equal(obsCancelBody.result, undefined);
    assert.equal(obsCancelBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const obsFlatRest = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({
        recipient: 'carol',
        text: 'observer flat REST write'
      })
    });
    assert.equal(obsFlatRest.status, 403);

    // 6. Admin can read and cancel bob->carol
    const adminGet = await fetch(`${base}/a2a/tasks/${bobCarolTask.taskId}`, {
      headers: { Authorization: `Bearer ${daemon.authToken}` }
    });
    assert.equal(adminGet.status, 200);

    const adminCancel = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'admin-cancel',
        method: 'tasks/cancel',
        params: { id: bobCarolTask.taskId }
      })
    });
    assert.equal(adminCancel.status, 200);
    const adminCancelBody = await adminCancel.json();
    assert.equal(adminCancelBody.error, undefined);
    assert.equal(adminCancelBody.result.status, 'CANCELED');
  });

  test('centralizes A2A JSON-RPC auth for strict-mode master admin, omitted-sender agent binding, and 403 -> -32003 mapping', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-scoped-a2a-strict-');
    clearA2ATaskCache();
    const daemon = new IntercomDaemon({ port: 0, strictAgentAuth: true });
    await daemon.start();
    t.after(() => daemon.stop());

    const base = `http://127.0.0.1:${daemon.port}`;
    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const observerToken = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    // 1. Scoped agent omitting sender succeeds on flat REST and binds task.sender to principal.agent
    const flatOmittedRes = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        recipient: 'bob',
        text: 'flat REST omitted sender'
      })
    });
    assert.equal(flatOmittedRes.status, 200);
    const flatOmittedTask = await flatOmittedRes.json();
    assert.equal(flatOmittedTask.sender, 'alice');
    assert.equal((await getA2ATaskAsync(flatOmittedTask.taskId)).sender, 'alice');

    // 2. Scoped agent omitting sender succeeds on JSON-RPC message/send and binds task.sender to principal.agent
    const rpcOmittedRes = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'rpc-omitted-sender',
        method: 'message/send',
        params: {
          recipient: 'bob',
          message: { content: { text: 'JSON-RPC omitted sender' } }
        }
      })
    });
    assert.equal(rpcOmittedRes.status, 200);
    const rpcOmittedBody = await rpcOmittedRes.json();
    assert.equal(rpcOmittedBody.error, undefined);
    assert.equal(rpcOmittedBody.result.sender, 'alice');
    assert.equal((await getA2ATaskAsync(rpcOmittedBody.result.taskId)).sender, 'alice');

    // 3. Master admin under strictAgentAuth succeeds on JSON-RPC tasks/get,
    //    is rejected with JSON-RPC FORBIDDEN on message/send and tasks/cancel,
    //    and is rejected with HTTP 403 on flat REST POST /a2a/sendMessage
    const strictAdminGet = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-admin-get',
        method: 'tasks/get',
        params: { id: rpcOmittedBody.result.taskId }
      })
    });
    assert.equal(strictAdminGet.status, 200);
    const strictAdminGetBody = await strictAdminGet.json();
    assert.equal(strictAdminGetBody.error, undefined);
    assert.equal(strictAdminGetBody.result.taskId, rpcOmittedBody.result.taskId);

    const strictAdminSend = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-admin-send',
        method: 'message/send',
        params: { recipient: 'bob', text: 'strict admin send' }
      })
    });
    assert.equal(strictAdminSend.status, 200);
    const strictAdminSendBody = await strictAdminSend.json();
    assert.equal(strictAdminSendBody.result, undefined);
    assert.equal(strictAdminSendBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const strictAdminCancel = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-admin-cancel',
        method: 'tasks/cancel',
        params: { id: rpcOmittedBody.result.taskId }
      })
    });
    assert.equal(strictAdminCancel.status, 200);
    const strictAdminCancelBody = await strictAdminCancel.json();
    assert.equal(strictAdminCancelBody.result, undefined);
    assert.equal(strictAdminCancelBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);

    const strictAdminFlat = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.authToken}` },
      body: JSON.stringify({
        recipient: 'bob',
        text: 'strict admin flat REST'
      })
    });
    assert.equal(strictAdminFlat.status, 403);

    // 4. Observer token also succeeds on JSON-RPC tasks/get under strictAgentAuth
    const obsStrictGet = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${observerToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'obs-strict-get',
        method: 'tasks/get',
        params: { id: rpcOmittedBody.result.taskId }
      })
    });
    assert.equal(obsStrictGet.status, 200);
    const obsStrictGetBody = await obsStrictGet.json();
    assert.equal(obsStrictGetBody.error, undefined);
    assert.equal(obsStrictGetBody.result.taskId, rpcOmittedBody.result.taskId);

    // 5. Scoped agent sending mismatched explicit sender gets HTTP 403 on flat REST
    //    and JSON-RPC -32003 (FORBIDDEN) on message/send without emitting a2a_internal_error
    const flatSpoofRes = await fetch(`${base}/a2a/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        sender: 'bob',
        recipient: 'carol',
        text: 'spoofed flat REST'
      })
    });
    assert.equal(flatSpoofRes.status, 403);

    const stderrChunks = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, encoding, cb) => {
      stderrChunks.push(String(chunk));
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };
    try {
      const rpcSpoofRes = await fetch(`${base}/a2a/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-spoof-sender',
          method: 'message/send',
          params: {
            sender: 'bob',
            recipient: 'carol',
            message: { content: { text: 'spoofed JSON-RPC' } }
          }
        })
      });
      assert.equal(rpcSpoofRes.status, 200);
      const rpcSpoofBody = await rpcSpoofRes.json();
      assert.equal(rpcSpoofBody.result, undefined);
      assert.equal(rpcSpoofBody.error.code, JSON_RPC_ERRORS.FORBIDDEN);
    } finally {
      process.stderr.write = origWrite;
    }
    assert.equal(stderrChunks.join('').includes('a2a_internal_error'), false);
  });
});

describe('Legacy src/core/server.js — Per-Agent SSE Isolation & Principal Checks', () => {
  test('delivers private messages only to recipient agent SSE and authorized observer SSE, never to other agents', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-legacy-server-iso-');
    const server = createServer();
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    const aliceToken = issueScopedToken(server.authToken, { scope: 'agent', agent: 'alice' }).token;
    const bobToken = issueScopedToken(server.authToken, { scope: 'agent', agent: 'bob' }).token;
    const observerToken = issueScopedToken(server.authToken, { scope: 'observer' }).token;

    // Cross-agent and observer attempts by agent:alice -> 403
    assert.equal((await openSseStream({ port, path: '/api/intercom/events?mode=observer', token: aliceToken })).statusCode, 403);
    assert.equal((await openSseStream({ port, path: '/api/intercom/events', token: aliceToken })).statusCode, 403);
    assert.equal((await openSseStream({ port, path: '/api/intercom/events?agent=bob', token: aliceToken })).statusCode, 403);

    // Observer attempting per-agent stream -> 403
    assert.equal((await openSseStream({ port, path: '/api/intercom/events?agent=alice', token: observerToken })).statusCode, 403);

    // Connect alice, bob, and observer streams
    const aliceStream = await openSseStream({ port, path: '/api/intercom/events?agent=alice', token: aliceToken });
    const bobStream = await openSseStream({ port, path: '/api/intercom/events?agent=bob', token: bobToken });
    const obsStream = await openSseStream({ port, path: '/api/intercom/events?mode=observer', token: observerToken });
    t.after(() => {
      aliceStream.close();
      bobStream.close();
      obsStream.close();
    });

    assert.equal(aliceStream.statusCode, 200);
    assert.equal(bobStream.statusCode, 200);
    assert.equal(obsStream.statusCode, 200);

    // Send private message from bob -> alice
    const sendRes = await fetch(`http://127.0.0.1:${port}/api/intercom/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bobToken}`
      },
      body: JSON.stringify({ from: 'bob', to: 'alice', message: 'private-legacy-payload' })
    });
    assert.equal(sendRes.status, 200);

    await waitForCondition(
      () => aliceStream.events.some((e) => e.data?.payload?.message === 'private-legacy-payload'),
      { label: 'alice receives private message on legacy server' }
    );
    await waitForCondition(
      () => obsStream.events.some((e) => e.data?.payload?.message === 'private-legacy-payload'),
      { label: 'observer receives private message on legacy server' }
    );

    // Give a brief window to confirm bob never receives alice's private message
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      bobStream.events.some((e) => e.data?.payload?.message === 'private-legacy-payload'),
      false,
      'bob must NOT receive alice private message on legacy server'
    );
  });
});

describe('CLI INTERCOM_AGENT_TOKEN Integration', () => {
  test('intercom send uses INTERCOM_AGENT_TOKEN ahead of INTERCOM_API_TOKEN when daemon enforces strict agent auth', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cli-agent-token-');
    const daemon = new IntercomDaemon({ port: 0, strictAgentAuth: true });
    await daemon.start();
    t.after(() => daemon.stop());

    const aliceToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' }).token;
    const cliPath = path.join(__dirname, '..', 'bin', 'intercom.js');

    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, 'send', 'bob', 'hello-via-agent-token', '--from', 'alice'],
      {
        env: {
          ...process.env,
          INTERCOM_MESH_DIR: meshDir,
          INTERCOM_PORT: String(daemon.port),
          INTERCOM_API_TOKEN: daemon.authToken,
          INTERCOM_AGENT_TOKEN: aliceToken
        }
      }
    );

    assert.match(stdout, /DELIVERED_SAFE_PATH|DELIVERED_FAST_PATH/, 'CLI should authenticate via INTERCOM_AGENT_TOKEN and deliver through daemon');
  });
});
