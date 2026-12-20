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
const { writeMessage } = require('../src/core/mesh');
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
    await waitForCondition(
      () => stream.events.some((e) => e.event === 'broadcast' && e.data?.payload?.message === 'broadcast-ping'),
      { label: 'broadcast SSE event' }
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
});
