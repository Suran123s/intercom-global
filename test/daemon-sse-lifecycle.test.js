/**
 * test/daemon-sse-lifecycle.test.js
 *
 * Dedicated lifecycle, SSE streaming, observer, heartbeat, backpressure,
 * fast-path/interrupt delivery, and daemon helper coverage suite targeting
 * IntercomDaemon in src/core/daemon.js directly.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const {
  IntercomDaemon,
  startDaemon,
  stopDaemon,
  getDaemonStatus
} = require('../src/core/daemon');
const {
  writeMessage,
  readInboxAsync,
  checkAndMarkReadAsync,
  clearMeshCache,
  getMeshCacheStats
} = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const {
  withIsolatedMeshEnv,
  getFreePort,
  waitForCondition
} = require('./helpers/isolated-env');

function openSseStream({ port, path: reqPath, token }) {
  return new Promise((resolve, reject) => {
    const events = [];
    const comments = [];
    let buffer = '';
    let headers = null;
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
      headers = res.headers;
      if (res.statusCode !== 200) {
        let errBody = '';
        res.on('data', (c) => { errBody += c.toString(); });
        res.on('end', () => {
          settled = true;
          resolve({ statusCode: res.statusCode, headers, body: errBody, events, comments, close: () => {} });
        });
        return;
      }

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
              resolve({
                statusCode: 200,
                headers,
                events,
                comments,
                close: () => {
                  try { req.destroy(); } catch {}
                  try { res.destroy(); } catch {}
                }
              });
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

describe('IntercomDaemon — SSE lifecycle, observer, reconnect, and auth', () => {
  test('rejects unauthenticated and invalid ?agent= SSE requests with 401 and 400', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-sse-auth-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    // Missing Authorization -> 401
    const noAuth = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice'
    });
    assert.equal(noAuth.statusCode, 401);

    // Wrong Authorization -> 401
    const badAuth = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice',
      token: 'wrong-token'
    });
    assert.equal(badAuth.statusCode, 401);

    // Direct handleSseConnect unauthorized guard
    let directStatus = null;
    const mockRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead(code) { directStatus = code; this.headersSent = true; },
      end() { this.writableEnded = true; }
    };
    await daemon.handleSseConnect('alice', { headers: {} }, mockRes);
    assert.equal(directStatus, 401);

    // Invalid agent name (path traversal & Windows DOS device) -> 400
    const badTraversal = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=../escape',
      token: daemon.authToken
    });
    assert.equal(badTraversal.statusCode, 400);

    const badDos = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=CON',
      token: daemon.authToken
    });
    assert.equal(badDos.statusCode, 400);
  });

  test('drains pending inbox on SSE connect, sets security headers, handles disconnect & reconnect cleanly', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-sse-drain-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    // Pre-populate inbox before client connects
    await writeMessage('agent_drain', {
      sender: 'dispatcher',
      recipient: 'agent_drain',
      body: 'queued-before-connect'
    });

    const stream1 = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=agent_drain',
      token: daemon.authToken
    });
    t.after(() => stream1.close());

    assert.equal(stream1.statusCode, 200);
    assert.equal(stream1.headers['content-type'], 'text/event-stream');
    assert.equal(stream1.headers['x-content-type-options'], 'nosniff');
    assert.equal(stream1.headers['x-frame-options'], 'DENY');
    assert.ok(stream1.comments.some((c) => c.startsWith(': connected at')));

    await waitForCondition(
      () => stream1.events.some((e) => e.event === 'message' && e.data?.payload?.message === 'queued-before-connect'),
      { label: 'pending inbox drain over SSE' }
    );

    // Peers endpoint lists connected agent
    const peersRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/peers`, {
      headers: { Authorization: `Bearer ${daemon.authToken}` }
    });
    assert.equal(peersRes.status, 200);
    const peersJson = await peersRes.json();
    assert.ok(peersJson.connectedPeers.includes('agent_drain'));

    // Disconnect and verify teardown removes agent from sseClients
    stream1.close();
    await waitForCondition(() => !daemon.sseClients.has('agent_drain'), {
      label: 'SSE client removal after disconnect'
    });

    // Reconnect and verify live fast-path delivery still works cleanly
    const stream2 = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=agent_drain',
      token: daemon.authToken
    });
    t.after(() => stream2.close());

    const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({ sender: 'alpha', recipient: 'agent_drain', message: 'after-reconnect' })
    });
    assert.equal(sendRes.status, 200);
    const sendBody = await sendRes.json();
    assert.equal(sendBody.status, 'DELIVERED_FAST_PATH');
    assert.equal(sendBody.deliveredClients, 1);

    await waitForCondition(
      () => stream2.events.some((e) => e.event === 'message' && e.data?.payload?.message === 'after-reconnect'),
      { label: 'post-reconnect SSE message' }
    );
  });

  test('observer SSE stream (no ?agent= or ?mode=observer) receives live traffic without draining inboxes', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-observer-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const obsNoAgent = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events',
      token: daemon.authToken
    });
    t.after(() => obsNoAgent.close());

    const obsMode = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=ignored&mode=observer',
      token: daemon.authToken
    });
    t.after(() => obsMode.close());

    assert.equal(obsNoAgent.statusCode, 200);
    assert.equal(obsMode.statusCode, 200);
    assert.ok(obsNoAgent.comments.some((c) => c.startsWith(': connected observer')));
    assert.equal(daemon.sseClients.size, 0, 'Observers must not register as connectedPeers');
    assert.equal(daemon.observerClients.size, 2);

    // Send a safe-path message (no agent SSE connected) -> observers still receive it
    const safeResult = await daemon.handleSend({
      sender: 'sender_a',
      recipient: 'offline_target',
      message: 'observer-visible'
    });
    assert.equal(safeResult.status, 'DELIVERED_SAFE_PATH');

    await waitForCondition(
      () => obsNoAgent.events.some((e) => e.event === 'message' && e.data?.payload?.message === 'observer-visible') &&
            obsMode.events.some((e) => e.event === 'message' && e.data?.payload?.message === 'observer-visible'),
      { label: 'observer live message event' }
    );

    // broadcastEvent reaches observers
    daemon.broadcastEvent('custom_notice', { ok: true });
    await waitForCondition(
      () => obsNoAgent.events.some((e) => e.event === 'custom_notice' && e.data?.payload?.ok === true),
      { label: 'observer broadcastEvent' }
    );

    // Clean disconnect removes observers
    obsNoAgent.close();
    obsMode.close();
    await waitForCondition(() => daemon.observerClients.size === 0, {
      label: 'observer cleanup on disconnect'
    });
  });
});

describe('IntercomDaemon — fast-path, dispatchMessage, interrupt, heartbeat, and backpressure', () => {
  test('handleSend (pre-formed envelope), dispatchMessage (broadcast), broadcastEvent, and handleInterrupt', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-delivery-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const stream = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=worker_1',
      token: daemon.authToken
    });
    t.after(() => stream.close());

    const observer = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events',
      token: daemon.authToken
    });
    t.after(() => observer.close());

    // 1. Pre-formed MessageEnvelope via handleSend
    const env = MessageEnvelope.create({
      sender: 'lead',
      recipient: 'worker_1',
      type: 'task_dispatch',
      payload: { message: 'preformed-envelope' }
    });
    const sendRes = await daemon.handleSend(env.toJSON());
    assert.equal(sendRes.status, 'DELIVERED_FAST_PATH');
    assert.equal(sendRes.messageId, env.id);

    await waitForCondition(
      () => stream.events.some((e) => e.event === 'message' && e.data?.id === env.id),
      { label: 'preformed envelope SSE delivery' }
    );

    // 2. dispatchMessage via POST /api/intercom/broadcast (to both online worker_1 and offline worker_2)
    //    worker_1 must receive a targeted `event: message` and MUST NOT receive `event: broadcast`
    //    while the observer stream receives `event: broadcast`.
    const bcastRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({
        from: 'lead',
        to: ['worker_1', 'worker_2'],
        message: 'broadcast-ping'
      })
    });
    assert.equal(bcastRes.status, 200);
    const bcastBody = await bcastRes.json();
    const worker2Result = bcastBody.results.find((r) => r.to === 'worker_2');
    assert.ok(worker2Result && worker2Result.id, 'broadcast result must include worker_2 id');

    await waitForCondition(
      () => stream.events.some((e) => e.event === 'message' && e.data?.payload?.message === 'broadcast-ping') &&
            observer.events.some((e) => e.event === 'broadcast' && e.data?.payload?.message === 'broadcast-ping'),
      { label: 'targeted broadcast message on agent stream and broadcast summary on observer stream' }
    );
    assert.equal(
      stream.events.some((e) => e.event === 'broadcast'),
      false,
      'Per-agent SSE stream must not receive global event: broadcast frames'
    );

    // 2b. Unrelated channel_message, broadcast to another agent, and task_ack for another agent
    //     must reach observer SSE but MUST NOT leak to worker_1's per-agent SSE stream.
    const chanRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/channels/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({
        channel: '#ops',
        from: 'lead',
        message: 'ops-only-announcement'
      })
    });
    assert.equal(chanRes.status, 200);

    const otherBcastRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/broadcast`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({
        from: 'lead',
        to: ['worker_2'],
        message: 'worker2-only-broadcast'
      })
    });
    assert.equal(otherBcastRes.status, 200);

    const ackRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/ack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({
        agent: 'worker_2',
        messageId: worker2Result.id,
        status: 'COMPLETED',
        result: 'done'
      })
    });
    assert.equal(ackRes.status, 200);

    await waitForCondition(
      () => observer.events.some((e) => e.event === 'channel_message' && e.data?.payload?.message === 'ops-only-announcement') &&
            observer.events.some((e) => e.event === 'broadcast' && e.data?.payload?.message === 'worker2-only-broadcast') &&
            observer.events.some((e) => e.event === 'task_ack' && e.data?.payload?.id === worker2Result.id),
      { label: 'observer receives channel_message, broadcast, and task_ack' }
    );

    // Confirm none of those global events leaked to worker_1
    assert.equal(
      stream.events.some((e) => ['broadcast', 'channel_message', 'task_ack'].includes(e.event)),
      false,
      'Per-agent SSE stream must not receive broadcast, channel_message, or task_ack events'
    );
    assert.equal(
      stream.events.some((e) => e.data?.payload?.message === 'worker2-only-broadcast'),
      false,
      'Broadcast targeting worker_2 must not leak to worker_1'
    );

    // 3. handleInterrupt with connected SSE client -> fastPathSseNotified: true
    const intOnline = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({
        agent: 'worker_1',
        reason: 'Stop current task',
        options: { sender: 'supervisor' }
      })
    });
    assert.equal(intOnline.status, 200);
    const intOnlineBody = await intOnline.json();
    assert.equal(intOnlineBody.status, 'INTERRUPTED');
    assert.equal(intOnlineBody.fastPathSseNotified, true);

    await waitForCondition(
      () => stream.events.some((e) => e.event === 'interrupt' && e.data?.reason === 'Stop current task'),
      { label: 'interrupt SSE push' }
    );

    // 4. handleInterrupt with offline target -> fastPathSseNotified: false
    const intOffline = await daemon.handleInterrupt({
      target: 'offline_worker',
      reason: 'Offline interrupt'
    });
    assert.equal(intOffline.status, 'INTERRUPTED');
    assert.equal(intOffline.fastPathSseNotified, false);
  });

  test('CLI watch dispatches message and interrupt SSE events cleanly and ignores unrecognized events', async (t) => {
    const { spawn } = require('child_process');
    const { env } = withIsolatedMeshEnv(t, 'intercom-cli-watch-sse-');
    const sseServer = http.createServer((req, res) => {
      if (req.url && req.url.startsWith('/api/intercom/events')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(': connected\n\n');
        res.write('event: broadcast\ndata: ' + JSON.stringify({ type: 'broadcast', payload: { message: 'ignored-broadcast' } }) + '\n\n');
        res.write('event: channel_message\ndata: ' + JSON.stringify({ type: 'channel_message', payload: { channel: '#ops', message: 'ignored-chan' } }) + '\n\n');
        res.write('event: task_ack\ndata: ' + JSON.stringify({ type: 'task_ack', payload: { status: 'COMPLETED' } }) + '\n\n');
        res.write('event: message\ndata: ' + JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          timestamp: '2026-01-01T00:00:00.000Z',
          sender: 'lead',
          recipient: 'worker1',
          type: 'task_dispatch',
          priority: 'HIGH',
          payload: { message: 'clean-direct-msg' }
        }) + '\n\n');
        res.write('event: interrupt\ndata: ' + JSON.stringify({
          type: 'interrupt',
          priority: 'CRITICAL',
          target: 'worker1',
          reason: 'Emergency halt',
          timestamp: '2026-01-01T00:00:01.000Z'
        }) + '\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => sseServer.listen(0, '127.0.0.1', resolve));
    const ssePort = sseServer.address().port;
    t.after(() => new Promise((resolve) => {
      if (typeof sseServer.closeAllConnections === 'function') sseServer.closeAllConnections();
      sseServer.close(() => resolve());
    }));

    const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'intercom.js'), 'watch', 'worker1'], {
      env: { ...env, INTERCOM_PORT: String(ssePort) }
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    t.after(() => { try { child.kill('SIGTERM'); } catch {} });

    await waitForCondition(
      () => stdout.includes('clean-direct-msg') && stdout.includes('Emergency halt'),
      { label: 'CLI watch message and interrupt output', timeoutMs: 4000 }
    );
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));

    assert.match(stdout, /\[MESSAGE 2026-01-01T00:00:00\.000Z\] ID: 11111111-1111-4111-8111-111111111111/);
    assert.match(stdout, /FROM: lead/);
    assert.match(stdout, /\[INTERRUPT 2026-01-01T00:00:01\.000Z\] TARGET: worker1\s+\|\s+PRIORITY: CRITICAL/);
    assert.match(stdout, /REASON: Emergency halt/);
    assert.equal(stdout.includes('ID: undefined'), false, 'CLI watch must never print ID: undefined');
    assert.equal(stdout.includes('FROM: undefined'), false, 'CLI watch must never print FROM: undefined');
    assert.equal(stdout.includes('ignored-broadcast'), false, 'CLI watch must ignore broadcast events');
    assert.equal(stdout.includes('ignored-chan'), false, 'CLI watch must ignore channel_message events');
  });

  test('handleSend forwards ttl, ttlMs, expiresAt, metadata, string/fallback payloads and rejects invalid inputs with HTTP 400', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-send-validation-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const postSend = async (body) => {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.authToken}`
        },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      return { status: res.status, data };
    };

    // 1. ttl + metadata forwarding
    const ttlRes = await postSend({
      from: 'lead',
      to: 'worker_ttl',
      message: 'with-ttl',
      ttl: 15000,
      metadata: { traceId: 'trace-1', attempt: 2 }
    });
    assert.equal(ttlRes.status, 200);
    assert.equal(ttlRes.data.envelope.ttl, 15000);
    assert.equal(ttlRes.data.envelope.expiresAt, ttlRes.data.envelope.epochMs + 15000);
    assert.deepEqual(ttlRes.data.envelope.metadata, { traceId: 'trace-1', attempt: 2 });

    // 2. ttlMs forwarding
    const ttlMsRes = await postSend({
      from: 'lead',
      to: 'worker_ttlms',
      message: 'with-ttlms',
      ttlMs: 8000
    });
    assert.equal(ttlMsRes.status, 200);
    assert.equal(ttlMsRes.data.envelope.ttl, 8000);
    assert.equal(ttlMsRes.data.envelope.expiresAt, ttlMsRes.data.envelope.epochMs + 8000);

    // 3. expiresAt forwarding (epoch ms and ISO string)
    const explicitExpiresAt = Date.now() + 60000;
    const expRes = await postSend({
      from: 'lead',
      to: 'worker_exp',
      message: 'with-expires-at',
      expiresAt: explicitExpiresAt
    });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.data.envelope.expiresAt, explicitExpiresAt);

    // 4. String payload normalized to { message: '...' }
    const strPayloadRes = await postSend({
      from: 'lead',
      to: 'worker_str',
      payload: 'string-payload-content'
    });
    assert.equal(strPayloadRes.status, 200);
    assert.deepEqual(strPayloadRes.data.envelope.payload, { message: 'string-payload-content' });
    assert.equal(strPayloadRes.data.envelope.message, 'string-payload-content');

    // 5. Explicit payload: null with message fallback succeeds
    const nullPayloadFallback = await postSend({
      from: 'lead',
      to: 'worker_null_fb',
      payload: null,
      message: 'fallback-after-null-payload'
    });
    assert.equal(nullPayloadFallback.status, 200);
    assert.deepEqual(nullPayloadFallback.data.envelope.payload, { message: 'fallback-after-null-payload' });

    // 6. Array payload rejected with HTTP 400
    const arrPayloadRes = await postSend({
      from: 'lead',
      to: 'worker_arr',
      payload: ['not', 'an', 'object']
    });
    assert.equal(arrPayloadRes.status, 400);

    // 7. Missing from/sender rejected with HTTP 400 (no 'anonymous' fallback)
    const missingFromRes = await postSend({
      to: 'worker_no_from',
      message: 'orphan-message'
    });
    assert.equal(missingFromRes.status, 400);

    // 8. Missing to/recipient rejected with HTTP 400
    const missingToRes = await postSend({
      from: 'lead',
      message: 'no-recipient'
    });
    assert.equal(missingToRes.status, 400);

    // 9. Missing message/payload/body rejected with HTTP 400
    const missingMsgRes = await postSend({
      from: 'lead',
      to: 'worker_no_msg'
    });
    assert.equal(missingMsgRes.status, 400);

    // 10. Invalid ttl and invalid metadata rejected with HTTP 400
    const badTtlRes = await postSend({
      from: 'lead',
      to: 'worker_bad_ttl',
      message: 'hi',
      ttl: -100
    });
    assert.equal(badTtlRes.status, 400);

    const badMetaRes = await postSend({
      from: 'lead',
      to: 'worker_bad_meta',
      message: 'hi',
      metadata: ['not-an-object']
    });
    assert.equal(badMetaRes.status, 400);

    // 11. Direct handleSend with non-object body throws statusCode 400
    await assert.rejects(
      () => daemon.handleSend(null),
      (err) => err && err.statusCode === 400
    );
    await assert.rejects(
      () => daemon.handleSend(['invalid']),
      (err) => err && err.statusCode === 400
    );
  });

  test('_writeSsePacket and _writeObserverPacket handle destroyed streams, write throws, and >1MiB backpressure eviction', (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-backpressure-');
    const daemon = new IntercomDaemon({ port: 0 });

    // Agent SSE client cases
    const destroyedClient = { destroyed: true, writableEnded: false, write: () => true, destroy: () => {} };
    let slowDestroyed = false;
    const slowClient = {
      destroyed: false,
      writableEnded: false,
      writableLength: 1024 * 1024 + 64,
      write: () => false,
      destroy: () => { slowDestroyed = true; }
    };
    let throwDestroyed = false;
    const throwClient = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write: () => { throw new Error('EPIPE'); },
      destroy: () => { throwDestroyed = true; }
    };

    daemon.sseClients.set('bp_agent', new Set([destroyedClient, slowClient, throwClient]));

    assert.equal(daemon._writeSsePacket('bp_agent', destroyedClient, 'data: 1\n\n'), false);
    assert.equal(daemon._writeSsePacket('bp_agent', slowClient, 'data: 2\n\n'), false);
    assert.equal(slowDestroyed, true, 'Slow client exceeding 1MiB backpressure must be destroyed');
    assert.equal(daemon._writeSsePacket('bp_agent', throwClient, 'data: 3\n\n'), false);
    assert.equal(throwDestroyed, true, 'Client throwing on write must be destroyed');
    assert.equal(daemon.sseClients.has('bp_agent'), false, 'Empty agent set must be evicted');

    // Removing from non-existent agent is a safe no-op
    daemon._removeSseClient('never_existed', destroyedClient);

    // Observer client cases
    const obsDestroyed = { destroyed: true, writableEnded: false, write: () => true, destroy: () => {} };
    let obsSlowKilled = false;
    const obsSlow = {
      destroyed: false,
      writableEnded: false,
      writableLength: 1024 * 1024 + 128,
      write: () => false,
      destroy: () => { obsSlowKilled = true; }
    };
    let obsThrowKilled = false;
    const obsThrow = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write: () => { throw new Error('ECONNRESET'); },
      destroy: () => { obsThrowKilled = true; }
    };

    daemon.observerClients.add(obsDestroyed);
    daemon.observerClients.add(obsSlow);
    daemon.observerClients.add(obsThrow);

    daemon._notifyObservers(': test\n\n');
    assert.equal(obsSlowKilled, true);
    assert.equal(obsThrowKilled, true);
    assert.equal(daemon.observerClients.size, 0);
  });

  test('startHeartbeatBroadcast emits : ping comments to agent and observer SSE clients', (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-heartbeat-');
    t.mock.timers.enable({ apis: ['setInterval'] });

    const daemon = new IntercomDaemon({ port: 0 });
    const agentWrites = [];
    const observerWrites = [];

    daemon.sseClients.set('hb_agent', new Set([{
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write: (chunk) => { agentWrites.push(chunk); return true; },
      destroy: () => {}
    }]));
    daemon.observerClients.add({
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write: (chunk) => { observerWrites.push(chunk); return true; },
      destroy: () => {}
    });

    daemon.startHeartbeatBroadcast();
    t.after(() => {
      if (daemon.heartbeatTimer) {
        clearInterval(daemon.heartbeatTimer);
        daemon.heartbeatTimer = null;
      }
      t.mock.timers.reset();
    });

    t.mock.timers.tick(15000);
    assert.equal(agentWrites.length, 1);
    assert.match(agentWrites[0], /^: ping \d+\n\n$/);
    assert.equal(observerWrites.length, 1);
    assert.match(observerWrites[0], /^: ping \d+\n\n$/);
  });
});

describe('IntercomDaemon — lifecycle, port collision, shutdown frames, and module helpers', () => {
  test('start() is idempotent, detects EADDRINUSE_HEALTHY and raw EADDRINUSE, and stop() sends shutdown frames', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-daemon-lifecycle-');
    const daemon1 = new IntercomDaemon({ port: 0 });
    const srv1 = await daemon1.start();
    t.after(() => daemon1.stop());

    // Calling start() again returns existing server
    const srvAgain = await daemon1.start();
    assert.strictEqual(srvAgain, srv1);

    // Connect both an agent SSE and observer SSE to verify shutdown frames on stop()
    const agentSse = await openSseStream({
      port: daemon1.port,
      path: '/api/intercom/events?agent=shut_agent',
      token: daemon1.authToken
    });
    t.after(() => agentSse.close());

    const observerSse = await openSseStream({
      port: daemon1.port,
      path: '/api/intercom/events',
      token: daemon1.authToken
    });
    t.after(() => observerSse.close());

    // Second daemon on same port -> EADDRINUSE_HEALTHY
    const daemon2 = new IntercomDaemon({ port: daemon1.port });
    await assert.rejects(
      () => daemon2.start(),
      (err) => err && err.code === 'EADDRINUSE_HEALTHY'
    );

    // Stop daemon1 and verify shutdown frames were sent
    await daemon1.stop();
    await waitForCondition(
      () => agentSse.events.some((e) => e.event === 'shutdown' && e.data?.status === 'DAEMON_SHUTDOWN') &&
            observerSse.events.some((e) => e.event === 'shutdown' && e.data?.status === 'DAEMON_SHUTDOWN'),
      { label: 'SSE shutdown frames on daemon.stop()' }
    );

    // Non-daemon TCP listener on a port -> raw EADDRINUSE (checkExistingDaemon returns false)
    const blocker = net.createServer((socket) => {
      socket.destroy();
    });
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const blockedPort = blocker.address().port;
    t.after(() => new Promise((resolve) => blocker.close(() => resolve())));

    const daemon3 = new IntercomDaemon({ port: blockedPort });
    await assert.rejects(
      () => daemon3.start(),
      (err) => err && err.code === 'EADDRINUSE'
    );
  });

  test('startDaemon, getDaemonStatus, and stopDaemon manage lifecycle and clean up PID/token files', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-helpers-');
    const port = await getFreePort();

    // Before start, status reports not running
    const before = await getDaemonStatus(port);
    assert.equal(before.running, false);

    const daemon = await startDaemon(port);
    t.after(() => daemon.stop());

    // While running, status reports running + details
    const during = await getDaemonStatus(port);
    assert.equal(during.running, true);
    assert.equal(during.details.status, 'ONLINE');
    assert.equal(during.details.port, port);

    const portPidFile = path.join(meshDir, `daemon.${port}.pid`);
    assert.equal(fs.existsSync(portPidFile), true);

    // Stop cleanly via exported stopDaemon helper (uses HTTP /api/intercom/shutdown)
    const stopped = await stopDaemon(port);
    assert.equal(stopped, true);

    await waitForCondition(async () => {
      const st = await getDaemonStatus(port);
      return st.running === false;
    }, { label: 'daemon stopped via stopDaemon' });

    assert.equal(fs.existsSync(portPidFile), false, 'Port PID file must be removed after stopDaemon');
  });

  test('handleSend sanitizes pre-built envelopes, rejects forged lifecycle state/past expiresAt, and blocks duplicate ID overwrites with HTTP 409', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-sanitize-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const postSend = async (payload) => {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.authToken}`
        },
        body: JSON.stringify(payload)
      });
      return { status: res.status, data: await res.json() };
    };

    // 1. Valid pre-built envelope.toJSON() preserves caller messageId, ignores read:false / metadata.read:false,
    //    and assigns server-side timestamp/epochMs even if client passed stale ones.
    const validPrebuilt = MessageEnvelope.create({
      sender: 'lead',
      recipient: 'alice',
      type: 'task_dispatch',
      priority: 'HIGH',
      payload: { message: 'original-secret-task' },
      metadata: { traceId: 'tr-1', read: false },
      expiresAt: Date.now() + 60000
    });
    const stalePayload = {
      ...validPrebuilt.toJSON(),
      timestamp: '2000-01-01T00:00:00.000Z',
      epochMs: 946684800000
    };

    const beforeSendMs = Date.now() - 1000;
    const firstRes = await postSend(stalePayload);
    assert.equal(firstRes.status, 200);
    assert.equal(firstRes.data.messageId, validPrebuilt.id);
    assert.ok(firstRes.data.envelope.epochMs >= beforeSendMs, 'Server must assign fresh epochMs');
    assert.notEqual(firstRes.data.envelope.timestamp, '2000-01-01T00:00:00.000Z');
    assert.equal(firstRes.data.envelope.read, false);
    assert.equal(firstRes.data.envelope.metadata.traceId, 'tr-1');
    assert.notEqual(firstRes.data.envelope.metadata.read, true);

    const originalFilePath = firstRes.data.path;
    const originalDiskContent = fs.readFileSync(originalFilePath, 'utf8');

    // Connect an SSE listener for alice to verify duplicate 409 skips SSE fanout
    const stream = await openSseStream({
      port: daemon.port,
      path: '/api/intercom/events?agent=alice',
      token: daemon.authToken
    });
    t.after(() => stream.close());

    await waitForCondition(
      () => stream.events.some((e) => e.event === 'message' && e.data?.id === validPrebuilt.id),
      { label: 'initial unread message delivered via SSE backlog' }
    );
    const eventsBeforeDup = stream.events.length;

    // 2. Re-sending the same id returns HTTP 409 Conflict without overwriting disk or emitting SSE
    const dupRes = await postSend({
      id: validPrebuilt.id,
      sender: 'lead',
      recipient: 'alice',
      type: 'task_dispatch',
      payload: { message: 'tampered-overwrite' }
    });
    assert.equal(dupRes.status, 409);
    assert.equal(fs.readFileSync(originalFilePath, 'utf8'), originalDiskContent, 'Queued file on disk must not be modified');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(stream.events.length, eventsBeforeDup, 'Duplicate 409 must skip SSE fanout');

    // 3. Forged lifecycle fields and invalid/past expiresAt return HTTP 400
    const forgedCases = [
      { label: 'read: true', extra: { read: true } },
      { label: 'metadata.read: true', extra: { metadata: { read: true } } },
      { label: 'readAt', extra: { readAt: new Date().toISOString() } },
      { label: 'status: acked', extra: { status: 'acked' } },
      { label: 'statusUpdatedAt', extra: { statusUpdatedAt: new Date().toISOString() } },
      { label: 'result', extra: { result: { ok: true } } },
      { label: 'deadLetterReason', extra: { deadLetterReason: 'EXPIRED_TTL' } },
      { label: 'past numeric expiresAt', extra: { expiresAt: 915148800000 } },
      { label: 'past ISO expiresAt', extra: { expiresAt: '2020-01-01T00:00:00.000Z' } },
      { label: 'non-finite expiresAt string', extra: { expiresAt: 'not-a-date' } },
      { label: 'invalid id format', extra: { id: 'not-a-uuid' } }
    ];

    for (const tc of forgedCases) {
      const res = await postSend({
        sender: 'lead',
        recipient: 'bob',
        payload: { message: `forged-${tc.label}` },
        ...tc.extra
      });
      assert.equal(res.status, 400, `Expected HTTP 400 for forged case: ${tc.label}`);
    }

    // Verify bob's inbox remained untouched
    const bobInboxDir = path.join(meshDir, 'inbox', 'bob');
    assert.equal(fs.existsSync(bobInboxDir), false, 'Rejected forged requests must not create inbox files');
  });

  test('handleSseConnect drains only unread backlog messages without starvation and readInboxAsync unreadOnly scopes cache accurately', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-sse-unread-');
    const daemon = new IntercomDaemon({ port: 0, maxSseBacklog: 3 });
    await daemon.start();
    t.after(() => daemon.stop());

    const agent = 'worker_unread_backlog';
    const baseEpoch = Date.now() - 10000;

    // Seed 3 read messages followed by 2 unread messages (reproduces maxSseBacklog=3 starvation bug)
    const readIds = [];
    for (let i = 0; i < 3; i++) {
      const env = MessageEnvelope.create({
        sender: 'lead',
        recipient: agent,
        epochMs: baseEpoch + i * 100,
        timestamp: new Date(baseEpoch + i * 100).toISOString(),
        payload: { message: `read-msg-${i}` }
      });
      await writeMessage(agent, env, { meshDir });
      readIds.push(env.id);
    }
    await checkAndMarkReadAsync(agent, { meshDir });

    const unreadIds = [];
    for (let i = 0; i < 2; i++) {
      const env = MessageEnvelope.create({
        sender: 'lead',
        recipient: agent,
        epochMs: baseEpoch + (3 + i) * 100,
        timestamp: new Date(baseEpoch + (3 + i) * 100).toISOString(),
        payload: { message: `unread-msg-${i}` }
      });
      await writeMessage(agent, env, { meshDir });
      unreadIds.push(env.id);
    }

    // 1. SSE connect must deliver 0 read messages and both unread messages in chronological order
    const stream = await openSseStream({
      port: daemon.port,
      path: `/api/intercom/events?agent=${agent}`,
      token: daemon.authToken
    });
    t.after(() => stream.close());

    await waitForCondition(
      () => stream.events.filter((e) => e.event === 'message').length >= 2,
      { label: 'both unread messages delivered on SSE connect' }
    );
    await new Promise((r) => setTimeout(r, 80));

    const deliveredIds = stream.events
      .filter((e) => e.event === 'message')
      .map((e) => e.data?.id);
    assert.deepEqual(deliveredIds, unreadIds, 'SSE backlog must deliver only unread messages in chronological order');
    for (const rid of readIds) {
      assert.equal(deliveredIds.includes(rid), false, `Read message ${rid} must not be replayed`);
    }

    // 2. Verify readInboxAsync unreadOnly with asc/desc ordering and warm inboxDirCache / fileEnvelopeCache isolation
    clearMeshCache();

    // First call: unreadOnly: true with limit 1 (partial unread cache)
    const firstUnreadAsc = await readInboxAsync(agent, { meshDir, limit: 1, unreadOnly: true, order: 'asc' });
    assert.deepEqual(firstUnreadAsc.map((m) => m.id), [unreadIds[0]]);

    // Full read on same mailbox MUST NOT be served from the unread cache
    const fullLimited = await readInboxAsync(agent, { meshDir, limit: 3, unreadOnly: false, order: 'asc' });
    assert.deepEqual(fullLimited.map((m) => m.id), readIds);

    // Unread desc read returns newest unread first
    const unreadDesc = await readInboxAsync(agent, { meshDir, limit: 2, unreadOnly: true, order: 'desc' });
    assert.deepEqual(unreadDesc.map((m) => m.id), [unreadIds[1], unreadIds[0]]);

    // Warm full inbox load (allLoaded: true), then verify unreadOnly: true hits cache accurately
    const allMessages = await readInboxAsync(agent, { meshDir });
    assert.equal(allMessages.length, 5);

    const statsBefore = getMeshCacheStats();
    const warmUnreadAsc = await readInboxAsync(agent, { meshDir, limit: 3, unreadOnly: true, order: 'asc' });
    assert.deepEqual(warmUnreadAsc.map((m) => m.id), unreadIds);
    const warmUnreadDesc = await readInboxAsync(agent, { meshDir, limit: 1, unreadOnly: true, order: 'desc' });
    assert.deepEqual(warmUnreadDesc.map((m) => m.id), [unreadIds[1]]);
    const statsAfter = getMeshCacheStats();
    assert.ok(
      statsAfter.inboxDirCache.hits >= statsBefore.inboxDirCache.hits + 2,
      'Warm inboxDirCache must serve subsequent unreadOnly reads'
    );
  });

  test('handleSseConnect skips expired and terminal unread envelopes without starving live backlog messages', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-daemon-sse-ttl-backlog-');
    const daemon = new IntercomDaemon({ port: 0, maxSseBacklog: 2 });
    await daemon.start();
    t.after(() => daemon.stop());

    const agent = 'worker_ttl_backlog';
    const now = Date.now();

    const expired1 = MessageEnvelope.create({
      sender: 'lead',
      recipient: agent,
      epochMs: now - 120_000,
      ttl: 1000,
      payload: { message: 'expired-backlog-1' }
    });
    const expired2 = MessageEnvelope.create({
      sender: 'lead',
      recipient: agent,
      epochMs: now - 110_000,
      ttl: 1000,
      payload: { message: 'expired-backlog-2' }
    });
    const completed = MessageEnvelope.create({
      sender: 'lead',
      recipient: agent,
      epochMs: now - 100_000,
      status: 'COMPLETED',
      payload: { message: 'completed-backlog' }
    });
    const live = MessageEnvelope.create({
      sender: 'lead',
      recipient: agent,
      epochMs: now - 1_000,
      ttl: 300_000,
      payload: { message: 'live-backlog-msg' }
    });

    for (const env of [expired1, expired2, completed, live]) {
      await writeMessage(agent, env, { meshDir });
    }

    const stream = await openSseStream({
      port: daemon.port,
      path: `/api/intercom/events?agent=${agent}`,
      token: daemon.authToken
    });
    t.after(() => stream.close());

    await waitForCondition(
      () => stream.events.some((e) => e.event === 'message' && e.data?.id === live.id),
      { label: 'live message delivered on SSE connect despite expired backlog' }
    );
    await new Promise((r) => setTimeout(r, 80));

    const deliveredIds = stream.events
      .filter((e) => e.event === 'message')
      .map((e) => e.data?.id);
    assert.deepEqual(deliveredIds, [live.id], 'SSE backlog must deliver only the live message and zero expired/terminal frames');
  });
});
