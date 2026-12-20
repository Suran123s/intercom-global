/**
 * test/sse-multiclient.test.js
 *
 * Improvement #92: Multi-Client Fast-Path Server-Sent Events (SSE) Real-Time Integration Test Suite.
 * Validates real-time Server-Sent Events stream under multiple concurrent listeners:
 * - Multi-client connection and handshake (text/event-stream)
 * - Broadcast fan-out to all active SSE listeners without cross-talk or message loss
 * - Clean client disconnect and set pruning without memory leaks or broadcast crashes
 * - Multi-subscriber in-memory fast queue integration
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { createServer, dispatchMessage } = require('../src/core/server');
const { FastQueue, SubscriptionFilter } = require('../src/core/fast-queue');
const { clearInbox } = require('../src/core/mesh');
const { createIsolatedMeshEnv, closeServer, waitForCondition } = require('./helpers/isolated-env');

describe('Milestone 4 — #92: Multi-Client Fast-Path SSE Real-Time Integration', () => {
  let iso;
  let server;
  let serverPort;
  let testAgent;
  const connectedClients = new Set();

  beforeEach(async () => {
    iso = createIsolatedMeshEnv('intercom-sse-');
    testAgent = `sse-test-${Date.now()}`;
    server = createServer();
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        serverPort = server.address().port;
        resolve();
      });
    });
  });

  afterEach(async () => {
    for (const c of connectedClients) {
      try { c.close(); } catch {}
    }
    connectedClients.clear();

    await closeServer(server);
    try { await clearInbox(testAgent); } catch {}
    iso.cleanup();
  });

  /**
   * Helper to create an SSE client connection
   * @param {number} port
   * @returns {Promise<{ req: http.ClientRequest, res: http.IncomingMessage, events: Array<object>, close: Function }>}
   */
  function connectSseClient(port) {
    return new Promise((resolve, reject) => {
      const events = [];
      let buffer = '';

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/intercom/events',
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Connection: 'keep-alive',
            Authorization: `Bearer ${server.authToken}`
          }
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(res.headers['content-type'], /text\/event-stream/);

          res.on('data', (chunk) => {
            buffer += chunk.toString();
            const parts = buffer.split('\n\n');
            buffer = parts.pop(); // Keep incomplete tail

            for (const part of parts) {
              if (!part.trim()) continue;
              const lines = part.split('\n');
              let eventType = 'message';
              let eventData = null;

              for (const line of lines) {
                if (line.startsWith('event: ')) {
                  eventType = line.slice(7).trim();
                } else if (line.startsWith('data: ')) {
                  try {
                    eventData = JSON.parse(line.slice(6));
                  } catch {
                    eventData = line.slice(6);
                  }
                }
              }

              if (eventData !== null) {
                events.push({ type: eventType, data: eventData });
              }
            }
          });

          const clientHandle = {
            req,
            res,
            events,
            close: () => {
              try { req.destroy(); } catch {}
              try { res.destroy(); } catch {}
            }
          };
          connectedClients.add(clientHandle);
          resolve(clientHandle);
        }
      );

      req.on('error', reject);
      req.end();
    });
  }

  test('Multi-Client SSE Handshake: Multiple clients connect and receive initial handshake event', async () => {
    const clientCount = 4;
    const clients = [];

    for (let i = 0; i < clientCount; i++) {
      clients.push(await connectSseClient(serverPort));
    }

    // Wait for connection event
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(clients.length, clientCount);
    for (const c of clients) {
      assert.ok(c.events.length >= 1, 'Client must receive initial connected event');
      assert.equal(c.events[0].data.type, 'connected');
      c.close();
    }
  });

  test('Broadcast Fan-Out: Dispatched message is received concurrently by all connected SSE listeners', async () => {
    const clientCount = 3;
    const clients = [];

    for (let i = 0; i < clientCount; i++) {
      clients.push(await connectSseClient(serverPort));
    }

    await new Promise((r) => setTimeout(r, 50));

    // Dispatch message through server
    const dispatched = dispatchMessage('coordinator', testAgent, 'Real-time broadcast payload across SSE mesh');
    assert.ok(dispatched && dispatched.id);

    // Wait for broadcast propagation
    await new Promise((r) => setTimeout(r, 150));

    for (let i = 0; i < clientCount; i++) {
      const c = clients[i];
      const msgEvent = c.events.find((e) => {
        const d = e.data;
        const text = d?.payload?.message || d?.message;
        return text === 'Real-time broadcast payload across SSE mesh';
      });
      assert.ok(msgEvent, `Client ${i} must receive the dispatched broadcast message`);
      const recipient = msgEvent.data.payload?.to || msgEvent.data.to;
      const sender = msgEvent.data.payload?.from || msgEvent.data.from;
      assert.equal(recipient, testAgent);
      assert.equal(sender, 'coordinator');
      c.close();
    }
  });

  test('Graceful Disconnection: Dropping client does not crash server or disrupt remaining listeners', async () => {
    const clientA = await connectSseClient(serverPort);
    const clientB = await connectSseClient(serverPort);

    await new Promise((r) => setTimeout(r, 50));

    // Abruptly disconnect client A
    clientA.close();
    await new Promise((r) => setTimeout(r, 50));

    // Dispatch another message to client B
    dispatchMessage('coordinator', testAgent, 'Message after client A disconnect');
    await new Promise((r) => setTimeout(r, 150));

    const msgEvent = clientB.events.find((e) => {
      const d = e.data;
      const text = d?.payload?.message || d?.message;
      return text === 'Message after client A disconnect';
    });
    assert.ok(msgEvent, 'Remaining client B must receive message cleanly');

    clientB.close();
  });

  test('FastQueue In-Memory Multi-Subscriber Fan-Out', async () => {
    const fastQueue = new FastQueue({ maxQueueDepth: 50 });
    const subscriberCount = 3;
    const receivedMessages = [[], [], []];

    fastQueue.registerLocalAgent('target-worker');

    for (let i = 0; i < subscriberCount; i++) {
      fastQueue.subscribe('target-worker', null, (msg) => {
        receivedMessages[i].push(msg);
      });
    }

    await fastQueue.dispatch('target-worker', {
      sender: 'coordinator',
      type: 'task_event',
      payload: { code: 'READY' }
    });

    for (let i = 0; i < subscriberCount; i++) {
      assert.equal(receivedMessages[i].length, 1, `Subscriber ${i} must receive in-memory event`);
      assert.equal(receivedMessages[i][0].payload.code, 'READY');
    }
  });
});

describe('Bounded SSE Connection Limits & Slot Cleanup', () => {
  const { IntercomDaemon } = require('../src/core/daemon');
  const { writeMessage } = require('../src/core/mesh');

  function openRawSse(port, pathStr, token) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: pathStr,
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${token}`
          }
        },
        (res) => {
          resolve({ req, res });
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  test('IntercomDaemon enforces per-agent and global SSE limits with HTTP 429 + Retry-After and recovers slots on disconnect', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-sse-bounds-daemon-');
    const daemon = new IntercomDaemon({
      port: 0,
      maxSseClients: 3,
      maxSseClientsPerAgent: 2,
      maxSseBacklog: 5,
      compactIntervalMs: 0
    });
    const openHandles = [];
    t.after(async () => {
      for (const h of openHandles) {
        try { h.req.destroy(); } catch {}
        try { h.res.destroy(); } catch {}
      }
      await daemon.stop();
      iso.cleanup();
    });

    await daemon.start();

    // Connect 2 clients for agent-alpha (reaches per-agent limit of 2)
    const a1 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-alpha', daemon.authToken);
    openHandles.push(a1);
    assert.equal(a1.res.statusCode, 200);

    const a2 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-alpha', daemon.authToken);
    openHandles.push(a2);
    assert.equal(a2.res.statusCode, 200);

    // 3rd client for agent-alpha must be rejected with 429 + Retry-After
    const a3 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-alpha', daemon.authToken);
    openHandles.push(a3);
    assert.equal(a3.res.statusCode, 429);
    assert.ok(a3.res.headers['retry-after'], '429 response must include Retry-After header');
    a3.res.resume();

    // Connect 1 client for agent-beta (reaches global limit of 3)
    const b1 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-beta', daemon.authToken);
    openHandles.push(b1);
    assert.equal(b1.res.statusCode, 200);

    // 4th client (agent-gamma) must be rejected with 429 + Retry-After (global limit)
    const g1 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-gamma', daemon.authToken);
    openHandles.push(g1);
    assert.equal(g1.res.statusCode, 429);
    assert.ok(g1.res.headers['retry-after'], 'Global 429 response must include Retry-After header');
    g1.res.resume();

    // Disconnect a1 and verify slot is immediately freed for a new connection
    a1.req.destroy();
    a1.res.destroy();
    await waitForCondition(() => {
      const set = daemon.sseClients.get('agent-alpha');
      return !set || set.size === 1;
    }, { timeoutMs: 2000, intervalMs: 15, label: 'SSE slot freed after disconnect' });

    const g2 = await openRawSse(daemon.port, '/api/intercom/events?agent=agent-gamma', daemon.authToken);
    openHandles.push(g2);
    assert.equal(g2.res.statusCode, 200, 'New client must succeed after disconnected client frees slot');
  });

  test('IntercomDaemon bounds initial inbox backlog replay to maxSseBacklog', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-sse-backlog-');
    const daemon = new IntercomDaemon({
      port: 0,
      maxSseBacklog: 3,
      compactIntervalMs: 0
    });
    let handle = null;
    t.after(async () => {
      if (handle) {
        try { handle.req.destroy(); } catch {}
        try { handle.res.destroy(); } catch {}
      }
      await daemon.stop();
      iso.cleanup();
    });

    await daemon.start();

    for (let i = 0; i < 8; i++) {
      await writeMessage('backlog-agent', {
        sender: 'tester',
        recipient: 'backlog-agent',
        payload: { index: i }
      });
    }

    handle = await openRawSse(daemon.port, '/api/intercom/events?agent=backlog-agent', daemon.authToken);
    assert.equal(handle.res.statusCode, 200);

    let raw = '';
    handle.res.on('data', (chunk) => { raw += chunk.toString(); });
    await new Promise(r => setTimeout(r, 200));

    const messageFrames = raw.split('\n\n').filter(f => f.includes('event: message'));
    assert.equal(messageFrames.length, 3, `Expected at most 3 replayed backlog messages, got ${messageFrames.length}`);
  });

  test('createServer enforces global maxSseClients with HTTP 429 + Retry-After and frees slots on disconnect', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-sse-bounds-server-');
    const boundedServer = createServer({ maxSseClients: 2 });
    const port = await new Promise((resolve) => {
      boundedServer.listen(0, '127.0.0.1', () => resolve(boundedServer.address().port));
    });
    const openHandles = [];
    t.after(async () => {
      for (const h of openHandles) {
        try { h.req.destroy(); } catch {}
        try { h.res.destroy(); } catch {}
      }
      await closeServer(boundedServer);
      iso.cleanup();
    });

    const c1 = await openRawSse(port, '/api/intercom/events', boundedServer.authToken);
    openHandles.push(c1);
    assert.equal(c1.res.statusCode, 200);

    const c2 = await openRawSse(port, '/api/intercom/events', boundedServer.authToken);
    openHandles.push(c2);
    assert.equal(c2.res.statusCode, 200);

    const c3 = await openRawSse(port, '/api/intercom/events', boundedServer.authToken);
    openHandles.push(c3);
    assert.equal(c3.res.statusCode, 429);
    assert.ok(c3.res.headers['retry-after'], 'createServer 429 response must include Retry-After header');
    c3.res.resume();

    // Close c1 and verify c4 succeeds
    c1.req.destroy();
    c1.res.destroy();
    await new Promise(r => setTimeout(r, 100));

    const c4 = await openRawSse(port, '/api/intercom/events', boundedServer.authToken);
    openHandles.push(c4);
    assert.equal(c4.res.statusCode, 200, 'Slot must be recovered on createServer after client disconnect');
  });
});
