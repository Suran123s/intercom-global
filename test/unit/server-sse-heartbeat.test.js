const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { createServer, _internals } = require('../../src/core/server');
const { metrics } = require('../../src/core/metrics');
const { withIsolatedMeshEnv, listenEphemeral, closeServer, waitForCondition } = require('../helpers/isolated-env');

const {
  agentSseClients,
  observerSseClients,
  getTotalSseClientCount,
  writeToClientSet,
  parsePositiveIntOption,
  broadcastEvent,
  MAX_SSE_BACKPRESSURE_BYTES,
  DEFAULT_SSE_HEARTBEAT_MS
} = _internals;

function resetSseSets() {
  agentSseClients.clear();
  observerSseClients.clear();
}

describe('src/core/server.js SSE heartbeat, backpressure, and client eviction', () => {
  test('parsePositiveIntOption handles explicit option, INTERCOM_SSE_HEARTBEAT_MS env fallback, and invalid values', (t) => {
    const prevEnv = process.env.INTERCOM_SSE_HEARTBEAT_MS;
    t.after(() => {
      if (prevEnv === undefined) delete process.env.INTERCOM_SSE_HEARTBEAT_MS;
      else process.env.INTERCOM_SSE_HEARTBEAT_MS = prevEnv;
    });

    delete process.env.INTERCOM_SSE_HEARTBEAT_MS;
    assert.equal(DEFAULT_SSE_HEARTBEAT_MS, 15000);
    assert.equal(parsePositiveIntOption(undefined, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 15000);
    assert.equal(parsePositiveIntOption(250, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 250);

    process.env.INTERCOM_SSE_HEARTBEAT_MS = '750';
    assert.equal(parsePositiveIntOption(undefined, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 750);
    assert.equal(parsePositiveIntOption(400, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 400);

    // Invalid values fall back to default
    for (const bad of [0, -5, 1.5, NaN, Infinity, '', 'not-a-num']) {
      assert.equal(parsePositiveIntOption(bad, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 15000);
    }
    process.env.INTERCOM_SSE_HEARTBEAT_MS = '-100';
    assert.equal(parsePositiveIntOption(undefined, 'INTERCOM_SSE_HEARTBEAT_MS', DEFAULT_SSE_HEARTBEAT_MS), 15000);
  });

  test('getTotalSseClientCount sums observer and per-agent SSE client sets', (t) => {
    t.after(resetSseSets);
    resetSseSets();

    assert.equal(getTotalSseClientCount(), 0);
    observerSseClients.add({ id: 'obs-1' });
    observerSseClients.add({ id: 'obs-2' });
    agentSseClients.set('alice', new Set([{ id: 'a-1' }]));
    agentSseClients.set('bob', new Set([{ id: 'b-1' }, { id: 'b-2' }]));

    assert.equal(getTotalSseClientCount(), 5);
  });

  test('writeToClientSet handles destroyed/ended, backpressure, write errors, and onEmpty cleanup', () => {
    let emptyCalls = 0;
    const onEmpty = () => { emptyCalls += 1; };

    const writtenPackets = [];
    const liveClient = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write(pkt) {
        writtenPackets.push(pkt);
        return true;
      },
      destroy() {}
    };
    const destroyedClient = { destroyed: true, writableEnded: false, write() { throw new Error('should not write'); } };
    const endedClient = { destroyed: false, writableEnded: true, write() { throw new Error('should not write'); } };

    let backpressureDestroyed = false;
    const backpressureClient = {
      destroyed: false,
      writableEnded: false,
      writableLength: MAX_SSE_BACKPRESSURE_BYTES + 1,
      write() { return false; },
      destroy() { backpressureDestroyed = true; }
    };
    const errorClient = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write() { throw new Error('EPIPE'); },
      destroy() {}
    };

    const set = new Set([liveClient, destroyedClient, endedClient, backpressureClient, errorClient]);
    const removed = writeToClientSet(set, ': ping\n\n', onEmpty);

    assert.equal(removed, true);
    assert.equal(set.size, 1);
    assert.ok(set.has(liveClient));
    assert.equal(backpressureDestroyed, true);
    assert.deepEqual(writtenPackets, [': ping\n\n']);
    assert.equal(emptyCalls, 0);

    // Now mark the last live client ended and verify onEmpty fires
    liveClient.writableEnded = true;
    const removedLast = writeToClientSet(set, ': ping2\n\n', onEmpty);
    assert.equal(removedLast, true);
    assert.equal(set.size, 0);
    assert.equal(emptyCalls, 1);
  });

  test('broadcastEvent evicts dead agent and observer clients, deletes empty agent map key, and updates metrics', (t) => {
    t.after(resetSseSets);
    resetSseSets();

    const recordedCounts = [];
    const origRecordCount = metrics.recordSseClientCount.bind(metrics);
    metrics.recordSseClientCount = (count) => {
      recordedCounts.push(count);
      return origRecordCount(count);
    };
    t.after(() => {
      metrics.recordSseClientCount = origRecordCount;
    });

    const liveObserverPackets = [];
    const liveObserver = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write(pkt) { liveObserverPackets.push(pkt); return true; },
      destroy() {}
    };
    const deadObserver = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write() { throw new Error('observer broken pipe'); },
      destroy() {}
    };
    const deadAgentClient = {
      destroyed: true,
      writableEnded: false,
      writableLength: 0,
      write() { return true; },
      destroy() {}
    };

    observerSseClients.add(liveObserver);
    observerSseClients.add(deadObserver);
    agentSseClients.set('worker-1', new Set([deadAgentClient]));

    broadcastEvent('message', { to: 'worker-1', text: 'hello' });

    assert.equal(agentSseClients.has('worker-1'), false, 'Empty agent set should be deleted via onEmpty');
    assert.equal(observerSseClients.size, 1);
    assert.ok(observerSseClients.has(liveObserver));
    assert.equal(liveObserverPackets.length, 1);
    assert.match(liveObserverPackets[0], /^event: message\ndata: /);
    assert.deepEqual(recordedCounts, [1]);
  });

  test('createServer real-timer heartbeatTimer sends pings and sweeps dead agent and observer clients under 1s', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-sse-hb-');
    t.after(resetSseSets);
    resetSseSets();

    const recordedCounts = [];
    const origRecordCount = metrics.recordSseClientCount.bind(metrics);
    metrics.recordSseClientCount = (count) => {
      recordedCounts.push(count);
      return origRecordCount(count);
    };
    t.after(() => {
      metrics.recordSseClientCount = origRecordCount;
    });

    const startMs = Date.now();
    const server = createServer({ heartbeatIntervalMs: 25 });
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    // 1. Connect a real SSE observer client and verify real ': ping' comment arrives
    let receivedRaw = '';
    const sseReq = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/intercom/events',
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${server.authToken}`
      }
    });

    const sseRes = await new Promise((resolve, reject) => {
      sseReq.on('response', resolve);
      sseReq.on('error', reject);
      sseReq.end();
    });
    t.after(() => {
      try { sseReq.destroy(); } catch {}
      try { sseRes.destroy(); } catch {}
    });
    assert.equal(sseRes.statusCode, 200);
    sseRes.on('data', (chunk) => {
      receivedRaw += chunk.toString('utf8');
    });

    // 2. Inject dead agent and dead observer clients so heartbeatTimer sweep evicts both
    const deadAgent = {
      destroyed: false,
      writableEnded: false,
      writableLength: MAX_SSE_BACKPRESSURE_BYTES + 16,
      write() { return false; },
      destroy() {}
    };
    const deadObs = {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      write() { throw new Error('dead observer'); },
      destroy() {}
    };
    agentSseClients.set('stale-agent', new Set([deadAgent]));
    observerSseClients.add(deadObs);

    await waitForCondition(
      () => receivedRaw.includes(': ping ') && !agentSseClients.has('stale-agent') && !observerSseClients.has(deadObs),
      800,
      15
    );

    assert.match(receivedRaw, /: ping \d+\n\n/);
    assert.equal(agentSseClients.has('stale-agent'), false);
    assert.equal(observerSseClients.has(deadObs), false);
    assert.ok(recordedCounts.length >= 1, 'Expected metrics.recordSseClientCount to be called after sweep');
    assert.ok(Date.now() - startMs < 1000, 'Real-timer heartbeat test must finish in under 1 second');
  });

  test('createServer honors INTERCOM_SSE_HEARTBEAT_MS environment variable fallback', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-sse-hb-env-');
    const prevEnv = process.env.INTERCOM_SSE_HEARTBEAT_MS;
    process.env.INTERCOM_SSE_HEARTBEAT_MS = '25';
    t.after(() => {
      if (prevEnv === undefined) delete process.env.INTERCOM_SSE_HEARTBEAT_MS;
      else process.env.INTERCOM_SSE_HEARTBEAT_MS = prevEnv;
    });

    const server = createServer();
    const port = await listenEphemeral(server);
    t.after(() => closeServer(server));

    let receivedRaw = '';
    const sseReq = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/intercom/events',
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${server.authToken}`
      }
    });
    const sseRes = await new Promise((resolve, reject) => {
      sseReq.on('response', resolve);
      sseReq.on('error', reject);
      sseReq.end();
    });
    t.after(() => {
      try { sseReq.destroy(); } catch {}
      try { sseRes.destroy(); } catch {}
    });
    sseRes.on('data', (chunk) => { receivedRaw += chunk.toString('utf8'); });

    await waitForCondition(() => receivedRaw.includes(': ping '), 800, 15);
    assert.match(receivedRaw, /: ping \d+\n\n/);
  });
});
