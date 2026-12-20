const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { IntercomDaemon } = require('../src/core/daemon');
const { readInboxSync, clearInbox, writeMessage } = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function connectAgentSse({ port, agent, token, onMessage }) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/intercom/events?agent=${encodeURIComponent(agent)}`,
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Expected 200 from SSE, got ${res.statusCode}`));
        return;
      }
      let resolved = false;
      res.on('data', (chunk) => {
        buffer += chunk.toString();
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          if (!resolved && frame.startsWith(': connected')) {
            resolved = true;
            resolve({
              close: () => {
                try { req.destroy(); } catch {}
                try { res.destroy(); } catch {}
              }
            });
            continue;
          }
          const lines = frame.split('\n');
          let eventType = 'message';
          let dataLine = null;
          for (const line of lines) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine = line.slice(5).trim();
          }
          if (eventType === 'message' && dataLine && typeof onMessage === 'function') {
            try {
              onMessage(JSON.parse(dataLine));
            } catch {}
          }
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
}

test('Persist-before-publish: disk inbox already contains envelope when SSE client receives message event', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-sse-order-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const agent = 'bob';
  let diskSnapshotOnSse = null;
  let resolveReceived;
  const receivedPromise = new Promise(resolve => { resolveReceived = resolve; });

  const sse = await connectAgentSse({
    port: daemon.port,
    agent,
    token: daemon.authToken,
    onMessage: (env) => {
      // Immediately read disk inbox synchronously upon SSE frame receipt
      const onDisk = readInboxSync(agent);
      diskSnapshotOnSse = { env, onDisk };
      resolveReceived();
    }
  });
  t.after(() => sse.close());

  const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      sender: 'alice',
      recipient: agent,
      message: 'Persist before SSE fanout'
    })
  });

  assert.equal(sendRes.status, 200);
  const sendJson = await sendRes.json();
  assert.equal(sendJson.status, 'DELIVERED_FAST_PATH');

  await receivedPromise;
  assert.ok(diskSnapshotOnSse, 'SSE client must receive message event');
  assert.equal(
    diskSnapshotOnSse.onDisk.some(m => m.id === diskSnapshotOnSse.env.id),
    true,
    'Envelope must already be durably persisted on disk when SSE message frame arrives'
  );

  await clearInbox(agent);
});

test('Persist-before-publish: simulated writeMessage failure returns HTTP 500 and emits zero SSE frames', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-sse-fail-');
  const daemon = new IntercomDaemon({
    port: 0,
    writeMessage: async () => {
      const err = new Error('Simulated disk I/O failure (ENOSPC)');
      err.code = 'ENOSPC';
      throw err;
    }
  });
  await daemon.start();
  t.after(() => daemon.stop());

  const agent = 'charlie';
  const receivedEvents = [];

  const sse = await connectAgentSse({
    port: daemon.port,
    agent,
    token: daemon.authToken,
    onMessage: (env) => receivedEvents.push(env)
  });
  t.after(() => sse.close());

  const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      sender: 'alice',
      recipient: agent,
      message: 'This write will fail'
    })
  });

  assert.equal(sendRes.status, 500, 'Persistence failure must return HTTP 500');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(receivedEvents.length, 0, 'Zero SSE events must be emitted when writeMessage fails');
});

test('Persist-before-publish: SSE p95 delivery latency remains under 10 ms target', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-sse-latency-');
  const persistCompletedAt = new Map();
  const daemon = new IntercomDaemon({
    port: 0,
    writeMessage: async (recipient, envelope, opts) => {
      const result = await writeMessage(recipient, envelope, opts);
      const tag = envelope && envelope.payload && envelope.payload.message;
      if (tag) {
        persistCompletedAt.set(tag, performance.now());
      }
      return result;
    }
  });
  await daemon.start();
  t.after(() => daemon.stop());

  const agent = 'latency_peer';
  const pendingResolvers = new Map();
  const latenciesMs = [];

  const sse = await connectAgentSse({
    port: daemon.port,
    agent,
    token: daemon.authToken,
    onMessage: (env) => {
      const resolver = pendingResolvers.get(env.payload?.message);
      if (resolver) {
        pendingResolvers.delete(env.payload.message);
        resolver(performance.now());
      }
    }
  });
  t.after(() => sse.close());

  const samples = 25;
  for (let i = 0; i < samples; i++) {
    const tag = `lat-${i}`;
    const arrivalPromise = new Promise(resolve => pendingResolvers.set(tag, resolve));
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.authToken}`
      },
      body: JSON.stringify({ sender: 'bench', recipient: agent, message: tag })
    });
    assert.equal(res.status, 200);
    const t1 = await arrivalPromise;
    const tPersist = persistCompletedAt.get(tag);
    assert.ok(typeof tPersist === 'number', `Expected persistence completion timestamp for ${tag}`);
    assert.ok(t1 >= tPersist, `Expected SSE delivery after durable persistence for ${tag}`);
    latenciesMs.push(t1 - tPersist);
  }

  latenciesMs.sort((a, b) => a - b);
  const p95 = latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))];
  assert.ok(p95 < 10, `Expected SSE p95 latency < 10 ms, measured ${p95.toFixed(2)} ms`);

  await clearInbox(agent);
});
