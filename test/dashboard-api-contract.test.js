const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { IntercomDaemon } = require('../src/core/daemon');
const { MessageEnvelope } = require('../src/core/message');
const { writeMessage, sendChannelMessage } = require('../src/core/mesh');
const { withIsolatedMeshEnv, getFreePort } = require('./helpers/isolated-env');

function openSseAndWaitFirstChunk(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path }, (res) => {
      let buffer = '';
      const onData = (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('\n\n')) {
          res.removeListener('data', onData);
          resolve({ statusCode: res.statusCode, headers: res.headers, firstChunk: buffer, req, res });
        }
      };
      res.on('data', onData);
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function waitForSseEvent(res, expectedSubstring, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      res.removeListener('data', onData);
      reject(new Error(`Timed out waiting for SSE data containing "${expectedSubstring}". Got: ${buffer}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes(expectedSubstring)) {
        clearTimeout(timer);
        res.removeListener('data', onData);
        resolve(buffer);
      }
    };
    res.on('data', onData);
  });
}

test('Dashboard API contract: all 7 endpoints + DELETE work against live IntercomDaemon', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-contract-');
  const port = await getFreePort();
  const daemon = new IntercomDaemon({ port });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  // Seed discrete v2 inbox message for alice and #general channel traffic
  const seededEnvelope = MessageEnvelope.create({
    sender: 'bob',
    recipient: 'alice',
    type: 'task_dispatch',
    payload: { message: 'Seeded v2 task for alice' }
  });
  await writeMessage('alice', seededEnvelope);
  sendChannelMessage('#general', 'bob', 'Hello #general channel');

  // 1a. GET /api/intercom/events?agent=dashboard
  const dashSse = await openSseAndWaitFirstChunk(port, '/api/intercom/events?agent=dashboard');
  t.after(() => {
    try { dashSse.req.destroy(); } catch {}
  });
  assert.strictEqual(dashSse.statusCode, 200);
  assert.ok(String(dashSse.headers['content-type']).includes('text/event-stream'));

  // 1b. GET /api/intercom/events (observer mode without ?agent)
  const observerSse = await openSseAndWaitFirstChunk(port, '/api/intercom/events');
  t.after(() => {
    try { observerSse.req.destroy(); } catch {}
  });
  assert.strictEqual(observerSse.statusCode, 200);
  assert.ok(String(observerSse.headers['content-type']).includes('text/event-stream'));

  // Verify observer SSE receives live message fanout when sending to another agent
  const observerEventPromise = waitForSseEvent(observerSse.res, 'Live fanout check');
  const postSendRes = await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'bob', to: 'alice', message: 'Live fanout check' })
  });
  assert.strictEqual(postSendRes.status, 200);
  const sendBody = await postSendRes.json();
  const secondMsgId = sendBody.messageId;
  assert.ok(secondMsgId);

  const observerChunk = await observerEventPromise;
  assert.ok(observerChunk.includes('event: message'));

  // 2. GET /api/intercom/peers (preserves connectedPeers & registeredAgents + normalized peers array)
  const peersRes = await fetch(`${baseUrl}/api/intercom/peers`);
  assert.strictEqual(peersRes.status, 200);
  const peersData = await peersRes.json();
  assert.ok(Array.isArray(peersData.connectedPeers));
  assert.ok(Array.isArray(peersData.registeredAgents));
  assert.ok(Array.isArray(peersData.peers));
  const alicePeer = peersData.peers.find(p => p.name === 'alice');
  assert.ok(alicePeer, 'Expected normalized peers array to contain alice');
  assert.strictEqual(alicePeer.total, 2);
  assert.strictEqual(alicePeer.unread, 2);

  // 3. GET /api/intercom/inbox?agent=alice (reads discrete v2 envelopes)
  const inboxRes = await fetch(`${baseUrl}/api/intercom/inbox?agent=alice`);
  assert.strictEqual(inboxRes.status, 200);
  const inboxMsgs = await inboxRes.json();
  assert.strictEqual(inboxMsgs.length, 2);
  assert.ok(inboxMsgs.some(m => m.id === seededEnvelope.id && m.message === 'Seeded v2 task for alice'));

  // 4. GET /api/intercom/channels
  const channelsRes = await fetch(`${baseUrl}/api/intercom/channels`);
  assert.strictEqual(channelsRes.status, 200);
  const channels = await channelsRes.json();
  assert.ok(Array.isArray(channels));
  assert.ok(channels.some(c => c.name === '#general' && c.total >= 1));

  // 5. GET /api/intercom/channels/%23general (URL-encoded #general decoded properly)
  const chanReadRes = await fetch(`${baseUrl}/api/intercom/channels/${encodeURIComponent('#general')}`);
  assert.strictEqual(chanReadRes.status, 200);
  const chanMsgs = await chanReadRes.json();
  assert.ok(Array.isArray(chanMsgs));
  assert.strictEqual(chanMsgs.length, 1);
  assert.strictEqual(chanMsgs[0].message, 'Hello #general channel');

  // 6. GET /api/intercom/dlq
  const dlqRes = await fetch(`${baseUrl}/api/intercom/dlq`);
  assert.strictEqual(dlqRes.status, 200);
  const dlq = await dlqRes.json();
  assert.ok(Array.isArray(dlq));

  // 7. GET /api/intercom/doctor
  const doctorRes = await fetch(`${baseUrl}/api/intercom/doctor`);
  assert.strictEqual(doctorRes.status, 200);
  const doctor = await doctorRes.json();
  assert.strictEqual(typeof doctor, 'object');
  assert.ok(doctor !== null);

  // 8a. OPTIONS CORS preflight includes DELETE
  const optionsRes = await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1:4150' }
  });
  assert.strictEqual(optionsRes.status, 204);
  assert.ok(String(optionsRes.headers.get('access-control-allow-methods')).includes('DELETE'));

  // 8b. DELETE /api/intercom/messages/:id deletes a single discrete message
  const delOneRes = await fetch(`${baseUrl}/api/intercom/messages/${encodeURIComponent(secondMsgId)}?agent=alice`, {
    method: 'DELETE'
  });
  assert.strictEqual(delOneRes.status, 200);
  const delOneData = await delOneRes.json();
  assert.strictEqual(delOneData.status, 'deleted');
  assert.strictEqual(delOneData.deleted, true);

  const afterDelOne = await (await fetch(`${baseUrl}/api/intercom/inbox?agent=alice`)).json();
  assert.strictEqual(afterDelOne.length, 1);
  assert.strictEqual(afterDelOne[0].id, seededEnvelope.id);

  // 8c. DELETE /api/intercom/send clears the agent's inbox (dashboard contract)
  const delInboxRes = await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'alice' })
  });
  assert.strictEqual(delInboxRes.status, 200);
  const delInboxData = await delInboxRes.json();
  assert.strictEqual(delInboxData.status, 'cleared');
  assert.strictEqual(delInboxData.agent, 'alice');

  const afterClear = await (await fetch(`${baseUrl}/api/intercom/inbox?agent=alice`)).json();
  assert.deepStrictEqual(afterClear, []);
});
