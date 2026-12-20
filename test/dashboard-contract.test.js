'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { IntercomDaemon } = require('../src/core/daemon');
const { withIsolatedMeshEnv, waitForCondition } = require('./helpers/isolated-env');

function connectSse(port, path, token = null) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = '';

    const headers = { Accept: 'text/event-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers
    }, (res) => {
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const frames = buffer.split('\n\n');
        buffer = frames.pop();

        for (const frame of frames) {
          if (!frame.trim()) continue;
          let eventType = 'message';
          let data = null;
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) {
              eventType = line.slice(7).trim();
            } else if (line.startsWith('data: ')) {
              try {
                data = JSON.parse(line.slice(6));
              } catch {
                data = line.slice(6);
              }
            }
          }
          if (data !== null) {
            events.push({ type: eventType, data });
          }
        }
      });

      resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        events,
        close: () => {
          try { req.destroy(); } catch {}
          try { res.destroy(); } catch {}
        }
      });
    });

    req.on('error', reject);
    req.end();
  });
}

test('Dashboard API Contract: all 7 endpoints unify with IntercomDaemon', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-contract-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const authHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  const sseHandles = [];
  t.after(async () => {
    for (const h of sseHandles) {
      try { h.close(); } catch {}
    }
    await daemon.stop();
  });

  // 1. Observer SSE connects without ?agent= and returns HTTP 200 without polluting connectedPeers
  const observer = await connectSse(daemon.port, '/api/intercom/events', daemon.authToken);
  sseHandles.push(observer);
  assert.equal(observer.statusCode, 200);
  assert.match(observer.headers['content-type'], /text\/event-stream/);

  // 2. Send a v2 discrete message and verify observer receives live `message` event
  const sendRes = await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes', message: 'Check telemetry' })
  });
  assert.equal(sendRes.status, 200);
  const sendBody = await sendRes.json();
  assert.ok(sendBody.messageId);

  const gotDirect = await waitForCondition(
    () => observer.events.some(e => e.type === 'message' && e.data?.payload?.message === 'Check telemetry'),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  assert.equal(gotDirect, true, 'Observer SSE must receive live direct message events');

  // 3. GET /api/intercom/peers returns connectedPeers, registeredAgents, AND mailboxes
  const peersRes = await fetch(`${baseUrl}/api/intercom/peers`, { headers: authHeaders });
  assert.equal(peersRes.status, 200);
  const peers = await peersRes.json();
  assert.ok(Array.isArray(peers.connectedPeers));
  assert.ok(Array.isArray(peers.registeredAgents));
  assert.ok(Array.isArray(peers.mailboxes));
  assert.equal(peers.connectedPeers.length, 0, 'Observer SSE must not appear in connectedPeers');
  const hermesMailbox = peers.mailboxes.find(m => m.name === 'hermes');
  assert.ok(hermesMailbox, 'hermes mailbox should be returned in peers.mailboxes');
  assert.equal(hermesMailbox.total, 1);

  // 4. GET /api/intercom/inbox?agent=hermes reads v2 discrete envelopes non-destructively across repeated polls
  const poll1 = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, { headers: authHeaders });
  assert.equal(poll1.status, 200);
  const msgs1 = await poll1.json();
  assert.equal(msgs1.length, 1);
  assert.equal(msgs1[0].sender, 'operator');
  assert.equal(msgs1[0].recipient, 'hermes');
  assert.equal(msgs1[0].payload.message, 'Check telemetry');
  assert.notEqual(msgs1[0].read, true);

  const poll2 = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, { headers: authHeaders });
  assert.equal(poll2.status, 200);
  const msgs2 = await poll2.json();
  assert.equal(msgs2.length, 1, 'Repeated inbox poll must remain non-destructive');
  assert.notEqual(msgs2[0].read, true, 'Repeated inbox poll must not mark message read');

  // Invalid agent name rejected with 400
  const badInbox = await fetch(`${baseUrl}/api/intercom/inbox?agent=../../etc/passwd`, { headers: authHeaders });
  assert.equal(badInbox.status, 400);

  // 5. POST /api/intercom/ack enforces allowlist & defaults omitted status to COMPLETED
  const badAck = await fetch(`${baseUrl}/api/intercom/ack`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent: 'hermes',
      messageId: sendBody.messageId,
      status: 'COMPLETED"><img src=x onerror=alert(1)>'
    })
  });
  assert.equal(badAck.status, 400);

  const defaultAck = await fetch(`${baseUrl}/api/intercom/ack`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent: 'hermes',
      messageId: sendBody.messageId,
      result: 'Telemetry OK'
    })
  });
  assert.equal(defaultAck.status, 200);
  const ackData = await defaultAck.json();
  assert.equal(ackData.status, 'COMPLETED');

  const gotAck = await waitForCondition(
    () => observer.events.some(e => e.type === 'task_ack'),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  assert.equal(gotAck, true, 'Observer SSE must receive task_ack events');

  // 6. Channels: URI-encoded %23general decodes properly; malformed URI returns 400
  const chanSend = await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: '#general', from: 'operator', message: 'Channel hello' })
  });
  assert.equal(chanSend.status, 200);

  const gotChan = await waitForCondition(
    () => observer.events.some(e => e.type === 'channel_message'),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  assert.equal(gotChan, true, 'Observer SSE must receive channel_message events');

  const chanRead = await fetch(`${baseUrl}/api/intercom/channels/%23general`, { headers: authHeaders });
  assert.equal(chanRead.status, 200);
  const chanMsgs = await chanRead.json();
  assert.equal(chanMsgs.length, 1);
  assert.equal(chanMsgs[0].message, 'Channel hello');

  const badChan = await fetch(`${baseUrl}/api/intercom/channels/%E0%A4%A`, { headers: authHeaders });
  assert.equal(badChan.status, 400);

  // 7. Broadcast fans out to observer SSE
  const bcastRes = await fetch(`${baseUrl}/api/intercom/broadcast`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes,opencode', message: 'All hands' })
  });
  assert.equal(bcastRes.status, 200);
  const gotBroadcast = await waitForCondition(
    () => observer.events.some(e => e.type === 'broadcast'),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  assert.equal(gotBroadcast, true, 'Observer SSE must receive broadcast events');

  // 8. DELETE /api/intercom/inbox + CORS preflight allows DELETE and clears mailbox
  const preflight = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1:8080' }
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /DELETE/);

  const clearRes = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, {
    method: 'DELETE',
    headers: { ...authHeaders, Origin: 'http://127.0.0.1:8080' }
  });
  assert.equal(clearRes.status, 200);
  const clearBody = await clearRes.json();
  assert.equal(clearBody.status, 'cleared');
  assert.equal(clearBody.agent, 'hermes');

  const afterClear = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, { headers: authHeaders }).then(r => r.json());
  assert.equal(afterClear.length, 0);

  // 9. Fast-Path per-agent SSE (?agent=opencode) still works, registers in connectedPeers, and drains backlog
  const agentSse = await connectSse(daemon.port, '/api/intercom/events?agent=opencode', daemon.authToken);
  sseHandles.push(agentSse);
  assert.equal(agentSse.statusCode, 200);

  const drained = await waitForCondition(
    () => agentSse.events.some(e => e.type === 'message' && e.data?.payload?.message === 'All hands'),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  assert.equal(drained, true, 'Per-agent SSE must still drain existing discrete inbox messages');

  const peersAfterAgent = await fetch(`${baseUrl}/api/intercom/peers`, { headers: authHeaders }).then(r => r.json());
  assert.ok(peersAfterAgent.connectedPeers.includes('opencode'));

  // 10. Doctor & DLQ endpoints remain healthy
  const [doctorRes, dlqRes] = await Promise.all([
    fetch(`${baseUrl}/api/intercom/doctor`, { headers: authHeaders }),
    fetch(`${baseUrl}/api/intercom/dlq`, { headers: authHeaders })
  ]);
  assert.equal(doctorRes.status, 200);
  assert.equal(dlqRes.status, 200);
});
