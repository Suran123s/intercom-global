/**
 * test/fuzz-http-and-parsers.test.js
 *
 * Deterministic fuzzing suite for HTTP routes, headers, query params,
 * JSON body guards, SSE ?agent= validation, MessageEnvelope, mesh sanitizers,
 * pub/sub channels, and DLQ records.
 *
 * Seed is fixed by default and overridable via FUZZ_SEED=<int> for reproducible
 * corpus replay; failures always report the active seed.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const http = require('http');
const fs = require('fs');
const path = require('path');

const { IntercomDaemon } = require('../src/core/daemon');
const { parseJsonBody } = require('../src/routes/router');
const { MessageEnvelope, validateMessage } = require('../src/core/message');
const {
  validateAgentName,
  sanitizeAgentName,
  resolveSafePath,
  sendChannelMessageAsync,
  readChannelAsync,
  listChannelsAsync,
  getChannelFile
} = require('../src/core/mesh');
const {
  enqueueDlq,
  getDlq,
  getDlqAsync,
  getDlqDir,
  normalizeDlqRecord,
  validateMessageStatus,
  isTransientError
} = require('../src/core/dlq');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

const FUZZ_SEED = Number.parseInt(process.env.FUZZ_SEED || '133742', 10) || 133742;

function createPrng(seed) {
  let state = seed >>> 0;
  return {
    next() {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
    string(len, alphabet) {
      let out = '';
      for (let i = 0; i < len; i++) {
        out += alphabet[this.int(0, alphabet.length - 1)];
      }
      return out;
    }
  };
}

function sendRawHttp({ port, method = 'POST', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', (err) => {
      // Server closing early on 413/408 is expected
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        resolve({ status: 413, headers: {}, body: '', closedEarly: true });
        return;
      }
      reject(err);
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

const ADVERSARIAL_STRINGS = [
  '',
  '   ',
  '../etc/passwd',
  '..\\..\\windows\\system32',
  '%2e%2e%2fsecret',
  '%E0%A4%A',
  'CON',
  'NUL.json',
  'COM1',
  'LPT9',
  'CONIN$',
  'agent\0null',
  'agent/sub',
  'agent\\sub',
  '__proto__',
  'constructor',
  'prototype',
  '🚀🔥\u200d💻',
  'a'.repeat(512)
];

describe(`HTTP & Parser Fuzzing Suite (FUZZ_SEED=${FUZZ_SEED})`, () => {
  test('Fuzz HTTP routes, malformed JSON bodies, query params, Host/Auth headers, and oversized payloads (>2 MiB)', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-fuzz-http-');
    const rng = createPrng(FUZZ_SEED);
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const authHeader = { Authorization: `Bearer ${daemon.authToken}` };
    const jsonAuthHeaders = { ...authHeader, 'Content-Type': 'application/json' };

    // 1. Oversized payload (> 2 MiB) -> 413 (or early socket close)
    const oversized = JSON.stringify({ sender: 'a', recipient: 'b', message: 'X'.repeat(2 * 1024 * 1024 + 1024) });
    const res413 = await sendRawHttp({
      port: daemon.port,
      method: 'POST',
      reqPath: '/api/intercom/send',
      headers: { ...jsonAuthHeaders, 'Content-Length': Buffer.byteLength(oversized) },
      body: oversized
    });
    assert.ok(
      res413.status === 413 || res413.closedEarly,
      `[FUZZ_SEED=${FUZZ_SEED}] Expected 413 on >2MiB body, got ${res413.status}`
    );

    // 2. Short-timeout 408 slowloris simulation on parseJsonBody directly
    const slowReq = new EventEmitter();
    slowReq.headers = { 'content-type': 'application/json' };
    slowReq.destroy = () => {};
    const keepAlive = setTimeout(() => {}, 200);
    try {
      await assert.rejects(
        parseJsonBody(slowReq, { timeoutMs: 30 }),
        (err) => err.statusCode === 408,
        `[FUZZ_SEED=${FUZZ_SEED}] Expected 408 timeout`
      );
    } finally {
      clearTimeout(keepAlive);
    }

    // 3. Aborted stream on parseJsonBody -> 400
    const abortReq = new EventEmitter();
    abortReq.headers = { 'content-type': 'application/json' };
    abortReq.complete = false;
    const abortPromise = parseJsonBody(abortReq);
    abortReq.emit('close');
    await assert.rejects(abortPromise, (err) => err.statusCode === 400);

    // 4. Fuzz POST endpoints with malformed, truncated, type-confused, and adversarial JSON bodies
    const postRoutes = [
      '/api/intercom/send',
      '/api/intercom/broadcast',
      '/a2a/sendMessage',
      '/api/intercom/channels/send',
      '/api/intercom/ack',
      '/api/intercom/interrupt',
      '/api/intercom/inbox/read',
      '/api/intercom/inbox/clear'
    ];
    const malformedBodies = [
      '{',
      '{"sender":',
      'null',
      '[]',
      '12345',
      '"just-a-string"',
      '{"__proto__":{"polluted":true}}',
      '{"sender":"../bad","recipient":"CON","message":123}',
      '{"agent":"../etc","messageId":"1","status":"INVALID_ENUM"}',
      '{"channel":"../../evil","from":"a","message":"b"}',
      '{"agent":"NUL","reason":"fuzz","options":{"mode":"shell","cmd":"whoami"}}'
    ];

    const allowedStatuses = new Set([200, 400, 404, 413, 415]);
    for (let i = 0; i < 40; i++) {
      const route = rng.pick(postRoutes);
      const body = i < malformedBodies.length
        ? malformedBodies[i]
        : rng.string(rng.int(1, 64), '{}[]":,0123456789abcdef\\/\0');
      const ct = i % 7 === 0 ? 'text/plain' : 'application/json';
      const res = await sendRawHttp({
        port: daemon.port,
        method: 'POST',
        reqPath: route,
        headers: { ...authHeader, 'Content-Type': ct },
        body
      });
      assert.ok(
        allowedStatuses.has(res.status),
        `[FUZZ_SEED=${FUZZ_SEED}] POST ${route} returned unexpected status ${res.status} (body=${JSON.stringify(body.slice(0, 40))})`
      );
    }

    // 5. Fuzz GET routes & query/path params (channels/*, status/*, inbox, unknown paths)
    const getPaths = [
      '/api/intercom/channels/%E0%A4%A',
      '/api/intercom/channels/..%2f..%2fetc',
      '/api/intercom/channels/a%00b',
      '/api/intercom/status/',
      '/api/intercom/status/../bad/123',
      '/api/intercom/status/CON/123',
      '/api/intercom/inbox?agent=../bad',
      '/api/intercom/inbox?agent=NUL',
      '/api/intercom/inbox',
      '/api/intercom/unknown/' + rng.string(16, 'abc123%._-')
    ];
    for (const reqPath of getPaths) {
      const res = await sendRawHttp({
        port: daemon.port,
        method: 'GET',
        reqPath,
        headers: authHeader
      });
      assert.ok(
        res.status === 400 || res.status === 404,
        `[FUZZ_SEED=${FUZZ_SEED}] GET ${reqPath} expected 400/404, got ${res.status}`
      );
    }

    // 6. Fuzz adversarial Host & Authorization headers
    const badHosts = ['evil.com:4150', '127.0.0.1:99999', 'localhost@evil.com', '127.0.0.1/path'];
    for (const badHost of badHosts) {
      const res = await sendRawHttp({
        port: daemon.port,
        method: 'GET',
        reqPath: '/health',
        headers: { Host: badHost }
      });
      assert.equal(res.status, 403, `[FUZZ_SEED=${FUZZ_SEED}] Bad Host "${badHost}" must return 403`);
    }

    const badAuths = ['', 'Basic dXNlcjpwYXNz', 'Bearer ', 'Bearer wrong-token-123'];
    for (const badAuth of badAuths) {
      const res = await sendRawHttp({
        port: daemon.port,
        method: 'GET',
        reqPath: '/api/intercom/peers',
        headers: { Authorization: badAuth }
      });
      assert.equal(res.status, 401, `[FUZZ_SEED=${FUZZ_SEED}] Bad Auth "${badAuth}" must return 401`);
    }

    // Verify prototype was never polluted
    assert.equal(({}).polluted, undefined);
  });

  test('Fuzz SSE ?agent= query validation in IntercomDaemon', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-fuzz-sse-');
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const invalidAgents = [
      '../etc/passwd',
      '..\\windows',
      '%2e%2e%2fsecret',
      'CON',
      'PRN',
      'AUX',
      'NUL',
      'COM1',
      'LPT1',
      'agent/sub',
      'agent\\sub',
      'agent\0null',
      'bad space name'
    ];

    for (const bad of invalidAgents) {
      const res = await sendRawHttp({
        port: daemon.port,
        method: 'GET',
        reqPath: `/api/intercom/events?agent=${encodeURIComponent(bad)}`,
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${daemon.authToken}`
        }
      });
      assert.equal(
        res.status,
        400,
        `[FUZZ_SEED=${FUZZ_SEED}] SSE ?agent=${JSON.stringify(bad)} must return 400, got ${res.status}`
      );
    }
  });

  test('Fuzz MessageEnvelope, mesh sanitizers, channel files, and DLQ parsers', async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-fuzz-parsers-');
    const rng = createPrng(FUZZ_SEED + 1);

    // 1. MessageEnvelope.validate & fromJSON against adversarial inputs
    const envelopeInputs = [
      null,
      undefined,
      42,
      'not-json{',
      '[]',
      {},
      { id: 'not-a-uuid', timestamp: 'bad-date', sender: 'CON', recipient: '../x', type: 'evil', priority: 'MAX', payload: 'str', ttl: -5 },
      { id: '00000000-0000-4000-8000-000000000000', timestamp: new Date().toISOString(), sender: 'a', recipient: 'b', type: 'task_dispatch', priority: 'NORMAL', payload: {}, correlationId: 123, parentId: {}, metadata: [] }
    ];
    for (const input of envelopeInputs) {
      const res = MessageEnvelope.validate(input);
      assert.equal(res.valid, false, `[FUZZ_SEED=${FUZZ_SEED}] Expected invalid envelope for ${JSON.stringify(input)}`);
      assert.ok(Array.isArray(res.errors) && res.errors.length > 0);
      assert.throws(() => MessageEnvelope.fromJSON(input));
    }

    // 2. Mesh sanitizers (validateAgentName, sanitizeAgentName, resolveSafePath)
    const baseDir = path.join(meshDir, 'sandbox');
    fs.mkdirSync(baseDir, { recursive: true });
    for (const sample of ADVERSARIAL_STRINGS) {
      const sanitized = sanitizeAgentName(sample);
      assert.equal(typeof sanitized, 'string');
      assert.ok(sanitized.length > 0);

      try {
        const validated = validateAgentName(sample);
        const resolved = resolveSafePath(baseDir, validated);
        assert.ok(resolved.startsWith(baseDir), `[FUZZ_SEED=${FUZZ_SEED}] Escaped jail: ${resolved}`);
      } catch (err) {
        assert.equal(err.name, 'SecurityError', `[FUZZ_SEED=${FUZZ_SEED}] Unexpected error type: ${err.name}`);
      }
    }

    // 3. Channels with fuzzed messages & corrupted channel file on disk
    for (let i = 0; i < 10; i++) {
      const chName = `fuzz_chan_${i}`;
      const msg = rng.pick(ADVERSARIAL_STRINGS) + '_' + rng.string(16, 'abcXYZ012!@#$%');
      await sendChannelMessageAsync(chName, 'fuzzer', msg);
      const msgs = await readChannelAsync(chName);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].message, msg);
    }
    const corruptChanPath = getChannelFile('corrupt_fuzz_channel');
    fs.mkdirSync(path.dirname(corruptChanPath), { recursive: true });
    fs.writeFileSync(corruptChanPath, '{truncated-json', 'utf8');
    const corruptRead = await readChannelAsync('corrupt_fuzz_channel');
    assert.ok(Array.isArray(corruptRead));
    const listedChannels = await listChannelsAsync();
    assert.ok(Array.isArray(listedChannels));

    // 4. DLQ parser fuzzing (corrupted files + adversarial records + status validator)
    const dlqDir = getDlqDir();
    fs.mkdirSync(dlqDir, { recursive: true });
    fs.writeFileSync(path.join(dlqDir, 'corrupt_1.json'), '{not valid', 'utf8');
    fs.writeFileSync(path.join(dlqDir, 'corrupt_2.json'), '', 'utf8');

    enqueueDlq({ id: 'fuzz_dlq_ok', to: 'worker', message: 'payload\0with\x1fctrl' }, 'ETIMEDOUT');
    assert.throws(() => enqueueDlq({ id: '../evil_dlq', to: 'worker' }, 'err'), /SecurityError|path traversal|invalid/i);

    const syncDlq = getDlq();
    const asyncDlq = await getDlqAsync();
    assert.equal(syncDlq.length, 1);
    assert.equal(asyncDlq.length, 1);

    // normalizeDlqRecord & isTransientError & validateMessageStatus
    for (let i = 0; i < 15; i++) {
      const reason = rng.pick(['EBUSY', 'MALFORMED_JSON', '503_OVERLOAD', 'SECURITY_VIOLATION', '', rng.string(12, 'abc123')]);
      const rec = normalizeDlqRecord({ retries: rng.int(-5, 5), failureReason: reason });
      assert.equal(typeof rec.isTransient, 'boolean');
      assert.equal(typeof isTransientError(reason), 'boolean');
      assert.throws(() => validateMessageStatus(`BAD_${i}`), (err) => err.statusCode === 400);
    }
  });
});
