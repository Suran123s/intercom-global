/**
 * test/m3-fast-queue.test.js
 *
 * Milestone 3 Suite 5: Fast-Path In-Memory Queue & Subscription Filtering.
 * Validates Improvements:
 * - #67: Fast-path in-memory queue for same-process workers (<1ms latency) with mesh fallback
 * - #68: Event stream subscription filters (type, channel, sender pattern, correlationId)
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { writeMessage, readInbox, clearInbox } = require('../src/core/mesh');
const { FastQueue, SubscriptionFilter } = require('../src/core/fast-queue');
const { MessageEnvelope } = require('../src/core/message');

describe('Milestone 3 Suite 5: Fast-Path Queue & Subscription Filtering (#67, #68)', () => {
  let fastQueue;
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-queue-m3-test-'));
    process.env.INTERCOM_MESH_DIR = tempDir;
    fastQueue = new FastQueue({ maxQueueDepth: 100 });
  });

  afterEach(() => {
    delete process.env.INTERCOM_MESH_DIR;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // #67: Fast-Path In-Memory Dispatch
  test('#67: Delivers in-memory message to same-process local worker without disk I/O', async () => {
    const localWorker = 'worker_inproc_01';
    fastQueue.registerLocalAgent(localWorker);

    let receivedMsg = null;

    fastQueue.subscribe(localWorker, null, (msg) => {
      receivedMsg = msg;
    });

    const result = await fastQueue.dispatch(localWorker, {
      sender: 'coordinator',
      type: 'task_dispatch',
      payload: { instruction: 'Perform fast AST transformation' }
    });

    assert.equal(result.mode, 'fast-path-memory');
    assert.ok(receivedMsg);
    assert.equal(receivedMsg.payload.instruction, 'Perform fast AST transformation');
    assert.equal(fastQueue.stats.inMemoryDelivered, 1);
  });

  // #67: Transparent Fallback to File-Mesh for External Agents
  test('#67: Automatically falls back to discrete file-mesh write when recipient is not registered locally', async () => {
    const externalAgent = 'agent_remote_' + crypto.randomUUID().slice(0, 6);
    assert.equal(fastQueue.isLocal(externalAgent), false);

    const result = await fastQueue.dispatch(externalAgent, {
      sender: 'local_worker',
      type: 'task_dispatch',
      priority: 'HIGH',
      payload: { remoteSync: true }
    });

    assert.equal(result.mode, 'safe-path-file-mesh');
    assert.equal(fastQueue.stats.fallbackDelivered, 1);

    // Verify written to discrete mailbox on disk
    const inbox = await readInbox(externalAgent, { limit: 10 });
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].payload.remoteSync, true);
  });

  // #67: Bounded Queue Capacity & Eviction
  test('#67: Enforces maxQueueDepth boundary and evicts oldest items to prevent memory bloat', async () => {
    const boundedAgent = 'bounded_worker';
    const smallQueue = new FastQueue({ maxQueueDepth: 5 });
    smallQueue.registerLocalAgent(boundedAgent);

    // Dispatch 8 messages (exceeding bound of 5)
    for (let i = 0; i < 8; i++) {
      await smallQueue.dispatch(boundedAgent, {
        sender: 'sender',
        type: 'task_dispatch',
        payload: { seq: i }
      });
    }

    const q = smallQueue.agentQueues.get(boundedAgent);
    assert.equal(q.length, 5, 'Queue length clamped at maxQueueDepth = 5');
    assert.equal(q[0].payload.seq, 3, 'Oldest messages (0, 1, 2) evicted');
    assert.equal(q[4].payload.seq, 7, 'Newest message retained');
  });

  // #68: Subscription Filter by Message Type & Priority
  test('#68: Subscription filter filters by message type and minimum priority threshold', async () => {
    const agent = 'filtered_worker';
    fastQueue.registerLocalAgent(agent);

    const received = [];
    fastQueue.subscribe(agent, { type: 'interrupt', minPriority: 'HIGH' }, (msg) => {
      received.push(msg);
    });

    // 1. Should be dropped: type is task_dispatch (not interrupt)
    await fastQueue.dispatch(agent, {
      sender: 'orchestrator',
      type: 'task_dispatch',
      priority: 'HIGH',
      payload: { test: 1 }
    });

    // 2. Should be dropped: type is interrupt, but priority is NORMAL (< HIGH)
    await fastQueue.dispatch(agent, {
      sender: 'orchestrator',
      type: 'interrupt',
      priority: 'NORMAL',
      payload: { test: 2 }
    });

    // 3. Should match: type is interrupt and priority is CRITICAL (>= HIGH)
    await fastQueue.dispatch(agent, {
      sender: 'orchestrator',
      type: 'interrupt',
      priority: 'CRITICAL',
      payload: { test: 3 }
    });

    assert.equal(received.length, 1, 'Exactly one message matched criteria');
    assert.equal(received[0].payload.test, 3);
    assert.equal(fastQueue.stats.filteredOut, 2);
  });

  // #68: Wildcard Sender Pattern & Correlation ID Filtering
  test('#68: Filters messages using wildcard sender patterns (worker_*) and correlation ID', async () => {
    const agent = 'subscriber_agent';
    fastQueue.registerLocalAgent(agent);

    const received = [];
    fastQueue.subscribe(agent, { sender: 'worker_*', correlationId: 'corr_xyz_123' }, (msg) => {
      received.push(msg);
    });

    // 1. Dropped: sender matches pattern, but correlationId doesn't match
    await fastQueue.dispatch(agent, {
      sender: 'worker_01',
      type: 'task_dispatch',
      correlationId: 'other_id',
      payload: { note: 'mismatch' }
    });

    // 2. Dropped: correlationId matches, but sender is manager (not worker_*)
    await fastQueue.dispatch(agent, {
      sender: 'manager_01',
      type: 'task_dispatch',
      correlationId: 'corr_xyz_123',
      payload: { note: 'mismatch_sender' }
    });

    // 3. Matched: worker_05 matches worker_* AND correlationId matches
    await fastQueue.dispatch(agent, {
      sender: 'worker_05',
      type: 'task_dispatch',
      correlationId: 'corr_xyz_123',
      payload: { note: 'matched' }
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].payload.note, 'matched');
  });

  // #68: Regex Metacharacter Escaping in Wildcard Patterns
  test('#68: Wildcard pattern matching safely escapes regex metacharacters and prevents syntax errors', () => {
    const unclosedPattern = 'worker_*(unclosed';
    const msg1 = { sender: 'worker_01(unclosed', type: 'task_dispatch' };
    const msg2 = { sender: 'worker_01', type: 'task_dispatch' };

    assert.doesNotThrow(() => {
      assert.equal(SubscriptionFilter.matches(msg1, { sender: unclosedPattern }), true);
      assert.equal(SubscriptionFilter.matches(msg2, { sender: unclosedPattern }), false);
    });

    const complexPattern = 'agent+[test]*?^$';
    const msg3 = { sender: 'agent+[test]extra?^$', type: 'task_dispatch' };
    const msg4 = { sender: 'agent1[test]extra?^$', type: 'task_dispatch' };

    assert.equal(SubscriptionFilter.matches(msg3, { sender: complexPattern }), true);
    assert.equal(SubscriptionFilter.matches(msg4, { sender: complexPattern }), false);
  });

  // #67: Fresh-Process Cold-Start Regression Test
  test('#67: Cold-start import caches metrics.js eagerly and keeps mesh.js lazy on first in-memory dispatch', () => {
    const fastQueuePath = path.resolve(__dirname, '../src/core/fast-queue.js');
    const metricsPath = path.resolve(__dirname, '../src/core/metrics.js');
    const meshPath = path.resolve(__dirname, '../src/core/mesh.js');

    const childScript = `
      const [fastQueuePath, metricsPath, meshPath] = process.argv.slice(1);
      const { FastQueue } = require(fastQueuePath);
      const metricsCachedOnImport = Boolean(require.cache[require.resolve(metricsPath)]);
      const meshCachedOnImport = Boolean(require.cache[require.resolve(meshPath)]);

      (async () => {
        const fq = new FastQueue({ maxQueueDepth: 100 });
        fq.registerLocalAgent('cold_worker');
        let received = null;
        fq.subscribe('cold_worker', null, (msg) => {
          received = msg;
        });

        const result = await fq.dispatch('cold_worker', {
          sender: 'coordinator',
          type: 'task_dispatch',
          payload: { coldStart: true }
        });

        process.stdout.write(JSON.stringify({
          metricsCachedOnImport,
          meshCachedOnImport,
          mode: result.mode,
          received: Boolean(received && received.payload && received.payload.coldStart)
        }));
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const stdout = execFileSync(
      process.execPath,
      ['-e', childScript, fastQueuePath, metricsPath, meshPath],
      {
        encoding: 'utf8',
        env: { ...process.env, INTERCOM_MESH_DIR: tempDir }
      }
    );

    const outcome = JSON.parse(stdout);
    assert.equal(outcome.metricsCachedOnImport, true, 'src/core/metrics.js must be cached when fast-queue.js is imported');
    assert.equal(outcome.meshCachedOnImport, false, 'src/core/mesh.js should not be pre-imported before dispatch');
    assert.equal(outcome.mode, 'fast-path-memory');
    assert.equal(outcome.received, true);
  });

  test('SubscriptionFilter.fromQuery parses URLSearchParams, plain objects, and guards nullish/malformed inputs', () => {
    const usp = new URLSearchParams({
      types: 'task_dispatch, interrupt ',
      senders: 'worker_*, manager',
      excludeSenders: 'noisy_*',
      minPriority: 'high',
      channels: 'backend, ops',
      correlationId: 'corr-42'
    });
    assert.deepEqual(SubscriptionFilter.fromQuery(usp), {
      types: ['task_dispatch', 'interrupt'],
      senders: ['worker_*', 'manager'],
      excludeSenders: ['noisy_*'],
      minPriority: 'HIGH',
      channels: ['backend', 'ops'],
      correlationId: 'corr-42'
    });

    const plain = {
      type: 'heartbeat',
      from: 'monitor_1',
      exclude: 'ignored_1',
      priority: 'critical',
      channel: 'alerts',
      correlationId: 'corr-99'
    };
    assert.deepEqual(SubscriptionFilter.fromQuery(plain), {
      types: ['heartbeat'],
      senders: ['monitor_1'],
      excludeSenders: ['ignored_1'],
      minPriority: 'CRITICAL',
      channels: ['alerts'],
      correlationId: 'corr-99'
    });

    // Nullish, primitive, array, and non-string values must not throw
    assert.deepEqual(SubscriptionFilter.fromQuery(null), {});
    assert.deepEqual(SubscriptionFilter.fromQuery(undefined), {});
    assert.deepEqual(SubscriptionFilter.fromQuery('not-an-object'), {});
    assert.deepEqual(SubscriptionFilter.fromQuery(42), {});
    assert.deepEqual(SubscriptionFilter.fromQuery(['a', 'b']), {});
    assert.deepEqual(
      SubscriptionFilter.fromQuery({
        types: 123,
        senders: { bad: true },
        excludeSenders: false,
        minPriority: 99,
        channels: ['arr'],
        correlationId: 404
      }),
      {}
    );
  });

  test('matchWildcardLinear handles patterns with more than 8 wildcards and prevents ReDoS', () => {
    const manyStars = 'a*b*c*d*e*f*g*h*i*j';
    assert.equal(
      SubscriptionFilter.matches({ sender: 'a1b2c3d4e5f6g7h8i9j' }, { sender: manyStars }),
      true
    );
    assert.equal(
      SubscriptionFilter.matches({ sender: 'a1b2c3d4e5f6g7h8i9x' }, { sender: manyStars }),
      false
    );
    // Trailing wildcard and backtracking
    const trailingStars = 'a*b*c*d*e*f*g*h*i*';
    assert.equal(
      SubscriptionFilter.matches({ sender: 'a-b-c-d-e-f-g-h-i-tail' }, { sender: trailingStars }),
      true
    );
    assert.equal(
      SubscriptionFilter.matches({ sender: 'ab_ab_c_d_e_f_g_h_i_end' }, { sender: trailingStars }),
      true
    );
  });

  test('wildcardRegexCache evicts oldest entries past 500 patterns without error', () => {
    for (let i = 0; i < 520; i++) {
      const pattern = `evict_sender_${i}_*`;
      assert.equal(
        SubscriptionFilter.matches({ sender: `evict_sender_${i}_node` }, { sender: pattern }),
        true
      );
    }
    // Re-evaluate an early pattern after eviction to confirm re-compilation works
    assert.equal(
      SubscriptionFilter.matches({ sender: 'evict_sender_0_node' }, { sender: 'evict_sender_0_*' }),
      true
    );
  });

  test('unregisterWorker flushes pending queue items to diskFallbackFn and tolerates callback errors', async () => {
    const agent = 'flush_worker';
    fastQueue.registerLocalAgent(agent);

    await fastQueue.dispatch(agent, { sender: 'sys', type: 'task_dispatch', payload: { seq: 1 } });
    await fastQueue.dispatch(agent, { sender: 'sys', type: 'task_dispatch', payload: { seq: 2 } });

    // Register worker while items are buffered in agentQueues
    fastQueue.registerWorker(agent, async () => {});
    assert.equal(fastQueue.isLocalWorker(agent), true);

    const flushed = [];
    const removed = await fastQueue.unregisterWorker(agent, async (target, env) => {
      if (env.payload.seq === 1) {
        flushed.push({ target, seq: env.payload.seq });
        return;
      }
      throw new Error('simulated disk flush error');
    });

    assert.equal(removed, true);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].target, agent);
    assert.equal(fastQueue.stats.fallbackDelivered, 1);
    assert.equal(fastQueue.isLocal(agent), false);
  });

  test('dispatchLocal delegates to dispatch and delivers in-memory', async () => {
    const agent = 'local_dispatch_worker';
    fastQueue.registerLocalAgent(agent);

    let received = null;
    fastQueue.subscribe(agent, {}, (msg) => {
      received = msg;
    });

    const result = await fastQueue.dispatchLocal(agent, {
      sender: 'boss',
      type: 'task_dispatch',
      payload: { via: 'dispatchLocal' }
    });

    assert.equal(result.mode, 'fast-path-memory');
    assert.equal(received.payload.via, 'dispatchLocal');
  });

  test('subscribe isolates synchronous throws and async rejections and emits subscriber:error', async () => {
    const agent = 'error_iso_worker';
    fastQueue.registerLocalAgent(agent);

    assert.throws(() => fastQueue.subscribe(agent, {}, 'not-a-fn'), TypeError);
    assert.throws(() => fastQueue.registerWorker(agent, 'not-a-fn'), TypeError);

    const errors = [];
    fastQueue.on('subscriber:error', (evt) => errors.push(evt));

    let healthyReceived = 0;
    fastQueue.subscribe(agent, {}, () => {
      throw new Error('sync boom');
    });
    fastQueue.subscribe(agent, {}, async () => {
      throw new Error('async boom');
    });
    fastQueue.subscribe(agent, {}, () => {
      healthyReceived++;
    });

    await fastQueue.dispatch(agent, {
      sender: 'tester',
      type: 'task_dispatch',
      payload: { ok: true }
    });

    // Wait a microtask/tick for async rejection handler
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(healthyReceived, 1);
    assert.equal(fastQueue.stats.errorsCaught, 2);
    assert.equal(errors.length, 2);
    assert.ok(errors.some((e) => e.error === 'sync boom'));
    assert.ok(errors.some((e) => e.error === 'async boom'));
  });

  test('getStats reports activeWorkers, globalStats, and per-worker metrics', async () => {
    const agent = 'stats_worker';
    let handled = 0;
    fastQueue.registerWorker(agent, async () => {
      handled++;
    });

    await fastQueue.dispatch(agent, {
      sender: 'orchestrator',
      type: 'task_dispatch',
      payload: { work: 1 }
    });

    const stats = fastQueue.getStats();
    assert.equal(handled, 1);
    assert.equal(stats.activeWorkers, 1);
    assert.equal(stats.globalStats.inMemoryDelivered, 1);
    assert.ok(stats.workers[agent]);
    assert.equal(stats.workers[agent].delivered, 1);
    assert.equal(stats.workers[agent].queueLength, 0);
    assert.equal(stats.workers[agent].droppedToDisk, 0);
    assert.ok(stats.workers[agent].registeredAt);
  });

  test('Safe-Path fallback preserves plain-object envelope fields (id, from, correlationId, parentId, ttl, expiresAt, metadata, timestamp, epochMs)', async () => {
    const externalAgent = 'agent_preserve_' + crypto.randomUUID().slice(0, 6);
    const customId = crypto.randomUUID();
    const customTimestamp = '2026-06-15T12:34:56.789Z';
    const customEpochMs = Date.parse(customTimestamp);
    const customTtl = 300000;
    const customExpiresAt = customEpochMs + customTtl;

    const result = await fastQueue.dispatch(externalAgent, {
      id: customId,
      from: 'orchestrator_alpha',
      type: 'interrupt',
      priority: 'HIGH',
      correlationId: 'corr-preserve-001',
      parentId: 'parent-preserve-002',
      ttl: customTtl,
      expiresAt: customExpiresAt,
      metadata: { traceId: 'trace-xyz', attempt: 2 },
      timestamp: customTimestamp,
      epochMs: customEpochMs,
      payload: { action: 'checkpoint', step: 7 }
    });

    assert.equal(result.mode, 'safe-path-file-mesh');
    const inbox = await readInbox(externalAgent, { limit: 10 });
    assert.equal(inbox.length, 1);

    const saved = inbox[0];
    assert.equal(saved.id, customId);
    assert.equal(saved.sender, 'orchestrator_alpha');
    assert.equal(saved.from, 'orchestrator_alpha');
    assert.equal(saved.type, 'interrupt');
    assert.equal(saved.priority, 'HIGH');
    assert.equal(saved.correlationId, 'corr-preserve-001');
    assert.equal(saved.parentId, 'parent-preserve-002');
    assert.equal(saved.ttl, customTtl);
    assert.equal(saved.expiresAt, customExpiresAt);
    assert.deepEqual(saved.metadata, { traceId: 'trace-xyz', attempt: 2 });
    assert.equal(saved.timestamp, customTimestamp);
    assert.equal(saved.epochMs, customEpochMs);
    assert.deepEqual(saved.payload, { action: 'checkpoint', step: 7 });
  });

  test('Safe-Path fallback preserves defaults for minimal inputs, raw payloads, and message/body shorthands', async () => {
    const rawAgent = 'agent_raw_' + crypto.randomUUID().slice(0, 6);
    await fastQueue.dispatch(rawAgent, { task: 'raw_payload_only', count: 3 });

    const rawInbox = await readInbox(rawAgent, { limit: 10 });
    assert.equal(rawInbox.length, 1);
    assert.equal(rawInbox[0].sender, 'local_worker');
    assert.equal(rawInbox[0].type, 'task_dispatch');
    assert.equal(rawInbox[0].priority, 'NORMAL');
    assert.deepEqual(rawInbox[0].payload, { task: 'raw_payload_only', count: 3 });

    const shorthandAgent = 'agent_shorthand_' + crypto.randomUUID().slice(0, 6);
    await fastQueue.dispatch(shorthandAgent, { from: 'sender_msg', message: 'hello via message' });
    await fastQueue.dispatch(shorthandAgent, { from: 'sender_body', body: 'hello via body' });

    const shorthandInbox = await readInbox(shorthandAgent, { limit: 10 });
    assert.equal(shorthandInbox.length, 2);
    const bySender = new Map(shorthandInbox.map((m) => [m.sender, m]));
    assert.deepEqual(bySender.get('sender_msg').payload, { message: 'hello via message' });
    assert.deepEqual(bySender.get('sender_body').payload, { message: 'hello via body' });
  });

  test('Safe-Path fallback passes MessageEnvelope instances and toJSON objects unchanged', async () => {
    const envAgent = 'agent_env_' + crypto.randomUUID().slice(0, 6);
    const envId = crypto.randomUUID();
    const env = MessageEnvelope.create({
      id: envId,
      sender: 'env_sender',
      recipient: envAgent,
      type: 'task_dispatch',
      priority: 'CRITICAL',
      correlationId: 'corr-env-1',
      payload: { direct: true }
    });

    await fastQueue.dispatch(envAgent, env);
    const envInbox = await readInbox(envAgent, { limit: 10 });
    assert.equal(envInbox.length, 1);
    assert.equal(envInbox[0].id, envId);
    assert.equal(envInbox[0].sender, 'env_sender');
    assert.equal(envInbox[0].priority, 'CRITICAL');
    assert.equal(envInbox[0].correlationId, 'corr-env-1');

    const jsonAgent = 'agent_tojson_' + crypto.randomUUID().slice(0, 6);
    const customId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const nowEpoch = Date.parse(nowIso);
    let toJsonCalls = 0;
    const customEnvelope = {
      id: customId,
      timestamp: nowIso,
      epochMs: nowEpoch,
      sender: 'custom_tojson_sender',
      recipient: jsonAgent,
      type: 'task_response',
      priority: 'LOW',
      payload: { custom: true },
      toJSON() {
        toJsonCalls++;
        return {
          id: this.id,
          timestamp: this.timestamp,
          epochMs: this.epochMs,
          sender: this.sender,
          recipient: this.recipient,
          type: this.type,
          priority: this.priority,
          payload: this.payload
        };
      }
    };

    await fastQueue.dispatch(jsonAgent, customEnvelope);
    assert.ok(toJsonCalls >= 1, 'Expected custom toJSON() method to be invoked by writeMessage');
    const jsonInbox = await readInbox(jsonAgent, { limit: 10 });
    assert.equal(jsonInbox.length, 1);
    assert.equal(jsonInbox[0].id, customId);
    assert.equal(jsonInbox[0].sender, 'custom_tojson_sender');
    assert.equal(jsonInbox[0].type, 'task_response');
  });

  test('Safe-Path fallback guards null/non-object inputs and rejects non-UUID custom ids', async () => {
    const nullAgent = 'agent_null_' + crypto.randomUUID().slice(0, 6);
    await fastQueue.dispatch(nullAgent, null);
    await fastQueue.dispatch(nullAgent, undefined);
    await fastQueue.dispatch(nullAgent, 'plain string message');

    const inbox = await readInbox(nullAgent, { limit: 10 });
    assert.equal(inbox.length, 3);
    assert.ok(inbox.every((m) => m.sender === 'local_worker' && m.type === 'task_dispatch'));
    assert.ok(inbox.some((m) => m.payload && m.payload.message === 'plain string message'));

    const badIdAgent = 'agent_badid_' + crypto.randomUUID().slice(0, 6);
    await assert.rejects(
      () => fastQueue.dispatch(badIdAgent, { id: 'not-a-uuid', sender: 'caller', payload: { ok: true } }),
      /not a valid UUID format/
    );
  });
});
