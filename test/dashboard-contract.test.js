'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { IntercomDaemon } = require('../src/core/daemon');
const { issueScopedToken } = require('../src/core/auth');
const { withIsolatedMeshEnv, waitForCondition } = require('./helpers/isolated-env');

const DASHBOARD_JS_PATH = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.js');

function createMockElement(tag, id = null) {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  let textContentVal = '';
  let textWriteCount = 0;
  let replaceChildrenCount = 0;

  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    dataset: {},
    style: {},
    value: '',
    placeholder: '',
    hidden: false,
    type: '',
    tabIndex: 0,
    title: '',
    children,
    classList: {
      add: (...cls) => cls.forEach((c) => classes.add(c)),
      remove: (...cls) => cls.forEach((c) => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains: (c) => classes.has(c)
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    get textContent() {
      return textContentVal;
    },
    set textContent(val) {
      textWriteCount += 1;
      textContentVal = String(val == null ? '' : val);
    },
    get _textWriteCount() {
      return textWriteCount;
    },
    get _replaceChildrenCount() {
      return replaceChildrenCount;
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    appendChild: (child) => {
      if (child && child._isFragment) {
        children.push(...child.children);
      } else {
        children.push(child);
      }
      return child;
    },
    replaceChildren: (...nodes) => {
      replaceChildrenCount += 1;
      children.length = 0;
      for (const n of nodes) {
        if (n && n._isFragment) children.push(...n.children);
        else if (n !== undefined) children.push(n);
      }
    },
    addEventListener: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    dispatchEvent: (evt) => {
      const fns = listeners.get(evt.type) || [];
      for (const fn of fns) fn(evt);
    },
    click: () => {
      const fns = listeners.get('click') || [];
      for (const fn of fns) fn({ type: 'click', target: el, preventDefault: () => {} });
    },
    focus: () => {},
    remove: () => {}
  };
  return el;
}

function createDashboardHarness({ baseUrl, fetchImpl = fetch, initialToken = '' } = {}) {
  const storageMap = new Map();
  if (initialToken) storageMap.set('intercom_api_token', initialToken);

  const elements = new Map();
  const ids = [
    'conn-badge', 'sse-url-display', 'btn-token-toggle', 'token-panel', 'token-input',
    'btn-token-save', 'btn-token-clear', 'btn-refresh-all', 'btn-open-send', 'btn-clear-dlq',
    'agent-count', 'agent-list', 'inbox-title', 'refresh-inbox-btn', 'read-btn', 'clear-btn',
    'message-list', 'channels-list', 'health-list', 'dlq-list', 'activity-log',
    'sr-status', 'toast-container', 's-from', 's-to', 's-msg', 'c-from', 'c-chan', 'c-msg',
    'w-from', 'w-to', 'w-msg', 'w-autospawn', 'tab-inbox', 'tab-channels', 'tab-send'
  ];
  for (const id of ids) {
    elements.set(id, createMockElement('div', id));
  }
  elements.get('w-autospawn').checked = false;
  elements.get('token-panel').classList.add('hidden');
  elements.get('refresh-inbox-btn').classList.add('hidden');
  elements.get('read-btn').classList.add('hidden');
  elements.get('clear-btn').classList.add('hidden');

  const timers = [];
  const intervals = [];
  const windowListeners = new Map();

  const sandbox = {
    window: {
      location: { search: '' },
      INTERCOM_API_BASE: baseUrl || 'http://127.0.0.1:4150',
      sessionStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k)
      },
      addEventListener: (evt, fn) => {
        if (!windowListeners.has(evt)) windowListeners.set(evt, []);
        windowListeners.get(evt).push(fn);
      }
    },
    document: {
      readyState: 'loading',
      body: createMockElement('body'),
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => createMockElement(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
      addEventListener: (evt, fn) => {
        if (evt === 'DOMContentLoaded') sandbox._onDomReady = fn;
      }
    },
    fetch: fetchImpl,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
    setTimeout: (fn, delay) => {
      const id = timers.length + 1;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: (fn, delay) => {
      const id = intervals.length + 1;
      intervals.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const t = intervals.find((x) => x.id === id);
      if (t) t.cleared = true;
    }
  };

  const js = fs.readFileSync(DASHBOARD_JS_PATH, 'utf8');
  vm.runInNewContext(js, sandbox);
  return {
    sandbox,
    api: sandbox.window.IntercomDashboard,
    elements,
    storageMap,
    timers,
    intervals,
    windowListeners
  };
}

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

test('Dashboard SSE parser handles comments, event names, multi-line data, LF/CRLF, and arbitrary chunk boundaries', () => {
  const { api } = createDashboardHarness();
  const parsed = [];
  const parser = api.createSseParser((evt) => parsed.push(evt));

  const streamPayload = [
    ': connected observer\n\n',
    'event: message\r\n',
    'data: {"from":"alice","to":"bob","message":"line1"}\r\n',
    '\r\n',
    'event: broadcast\n',
    'data: first line\n',
    'data: second line\n',
    '\n',
    'data: default-event-payload\r\n\r\n',
    'event: shutdown\r\n',
    'data: {"reason":"stop"}\r\n\r\n'
  ].join('');

  // Feed 1 character at a time to exercise every possible chunk boundary including split \r|\n
  for (let i = 0; i < streamPayload.length; i += 1) {
    parser.feed(streamPayload[i]);
  }
  parser.flush();

  assert.equal(parsed.length, 4);
  assert.deepEqual({ ...parsed[0] }, {
    event: 'message',
    data: '{"from":"alice","to":"bob","message":"line1"}'
  });
  assert.deepEqual({ ...parsed[1] }, {
    event: 'broadcast',
    data: 'first line\nsecond line'
  });
  assert.deepEqual({ ...parsed[2] }, {
    event: 'message',
    data: 'default-event-payload'
  });
  assert.deepEqual({ ...parsed[3] }, {
    event: 'shutdown',
    data: '{"reason":"stop"}'
  });

  // parseRetryAfterMs supports integer seconds and HTTP-date values
  assert.equal(api.parseRetryAfterMs('5'), 5000);
  assert.equal(api.parseRetryAfterMs('0'), 1000);
  assert.equal(api.parseRetryAfterMs('invalid'), null);
  const futureDate = new Date(Date.now() + 8000).toUTCString();
  const dateMs = api.parseRetryAfterMs(futureDate);
  assert.ok(dateMs >= 1000 && dateMs <= 10000);
});

test('Dashboard fetch SSE client authenticates with Bearer header, stops retry on 401, honors 429 Retry-After, and streams live events', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-sse-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const authHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  const harness = createDashboardHarness({ baseUrl, fetchImpl: fetch });
  t.after(async () => {
    harness.api.disconnectSSE();
    await daemon.stop();
  });

  // 1. Without a token, connectSSE gets HTTP 401, shows Auth Required, and schedules zero reconnect timers
  await harness.api.connectSSE();
  assert.match(harness.elements.get('conn-badge').textContent, /Auth Required/);
  assert.ok(harness.elements.get('conn-badge').classList.contains('badge-warn'));
  assert.equal(harness.timers.filter((tm) => !tm.cleared).length, 0, 'Must not schedule reconnect loop on HTTP 401');

  // 2. Saving a valid token stores it in sessionStorage, connects SSE with Bearer auth, and shows Mesh Online
  const saved = harness.api.setAuthToken(daemon.authToken);
  assert.equal(saved, true);
  assert.equal(harness.storageMap.get('intercom_api_token'), daemon.authToken);

  const connected = await waitForCondition(
    () => harness.elements.get('conn-badge').textContent.includes('Mesh Online'),
    { timeoutMs: 2500, intervalMs: 25 }
  );
  assert.equal(connected, true, 'Dashboard must reach Mesh Online via authenticated fetch SSE');

  // 3. Live message, broadcast, channel_message, and task_ack events update activity log
  const sendRes = await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes', message: 'Live SSE test' })
  });
  assert.equal(sendRes.status, 200);

  const gotActivity = await waitForCondition(
    () => harness.elements.get('activity-log').children.some((line) =>
      line.children.some((c) => String(c.textContent || '').includes('Live SSE test'))
    ),
    { timeoutMs: 2500, intervalMs: 25 }
  );
  assert.equal(gotActivity, true, 'Live SSE message event must appear in activity log');

  // 4. Clearing token aborts SSE stream, removes sessionStorage entry, and transitions badge to Auth Required
  harness.api.clearAuthToken();
  assert.equal(harness.storageMap.has('intercom_api_token'), false);
  assert.match(harness.elements.get('conn-badge').textContent, /Auth Required/);
  assert.ok(harness.elements.get('conn-badge').classList.contains('badge-warn'));

  // 5. HTTP 429 honors Retry-After header
  const rateLimitHarness = createDashboardHarness({
    baseUrl,
    initialToken: daemon.authToken,
    fetchImpl: async () => ({
      status: 429,
      ok: false,
      headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '7' : null) }
    })
  });
  await rateLimitHarness.api.connectSSE();
  const activeTimers = rateLimitHarness.timers.filter((tm) => !tm.cleared);
  assert.equal(activeTimers.length, 1);
  assert.equal(activeTimers[0].delay, 7000);
  rateLimitHarness.api.disconnectSSE();
});

test('Dashboard splits Refresh Inbox from Mark All Read and skips replaceChildren on unchanged polls', async (t) => {
  const iso = withIsolatedMeshEnv(t, 'intercom-dashboard-dom-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const authHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  t.after(async () => {
    await daemon.stop();
  });

  // Seed a direct message and a channel message
  await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes', message: 'Unread check' })
  });
  await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: '#general', from: 'operator', message: 'Channel steady' })
  });

  const requests = [];
  const trackingFetch = async (url, opts = {}) => {
    requests.push({ method: (opts.method || 'GET').toUpperCase(), url: String(url) });
    return fetch(url, opts);
  };

  const harness = createDashboardHarness({
    baseUrl,
    fetchImpl: trackingFetch,
    initialToken: daemon.authToken
  });
  // Bind event listeners (without starting background intervals/SSE)
  harness.sandbox._onDomReady && (() => {
    // Call selectAgent and panel loaders directly after binding listeners
  })();

  // Verify #agent-count only updates when count text changes
  const agentCountEl = harness.elements.get('agent-count');
  harness.api.renderAgents([{ name: 'hermes', total: 1, unread: 1, online: true }]);
  const writesAfterFirst = agentCountEl._textWriteCount;
  assert.equal(agentCountEl.textContent, '1 agent');
  harness.api.renderAgents([{ name: 'hermes', total: 1, unread: 1, online: true }]);
  assert.equal(agentCountEl._textWriteCount, writesAfterFirst, '#agent-count must not rewrite identical text');

  // Verify renderHealth skips replaceChildren on identical data and announces transitions via #sr-status
  const healthEl = harness.elements.get('health-list');
  harness.api.renderHealth({ services: { intercomDaemon: { status: 'ONLINE' } } });
  const healthWrites1 = healthEl._replaceChildrenCount;
  harness.api.renderHealth({ services: { intercomDaemon: { status: 'ONLINE' } } });
  assert.equal(healthEl._replaceChildrenCount, healthWrites1, 'renderHealth must skip replaceChildren when unchanged');
  harness.api.renderHealth({ services: { intercomDaemon: { status: 'OFFLINE' } } });
  assert.equal(healthEl._replaceChildrenCount, healthWrites1 + 1);
  assert.match(harness.elements.get('sr-status').textContent, new RegExp(`Daemon :${daemon.port} offline`));

  // Verify selectAgent reveals #refresh-inbox-btn, #read-btn, #clear-btn and loads messages
  harness.api.selectAgent('hermes');
  assert.equal(harness.elements.get('refresh-inbox-btn').classList.contains('hidden'), false);
  assert.equal(harness.elements.get('read-btn').classList.contains('hidden'), false);
  assert.equal(harness.elements.get('clear-btn').classList.contains('hidden'), false);

  const msgEl = harness.elements.get('message-list');
  await waitForCondition(() => msgEl.children.some((c) => c.classList && c.classList.contains('msg-card')), {
    timeoutMs: 2000,
    intervalMs: 20
  });
  const msgWrites1 = msgEl._replaceChildrenCount;

  // Passive reload leaves unread flag intact, skips replaceChildren when unchanged, and never posts /inbox/read
  await harness.api.loadMessages('hermes', { showLoading: true, announce: true });
  assert.equal(msgEl._replaceChildrenCount, msgWrites1, 'Identical inbox poll must skip replaceChildren');
  assert.equal(
    requests.some((r) => r.method === 'POST' && r.url.includes('/api/intercom/inbox/read')),
    false,
    'Passive inbox refresh must not call POST /api/intercom/inbox/read'
  );
  assert.match(harness.elements.get('sr-status').textContent, /HERMES inbox refreshed/);

  const inboxBeforeRead = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, { headers: authHeaders }).then((r) => r.json());
  assert.notEqual(inboxBeforeRead[0].read, true, 'Unread flag must remain intact after passive refresh');

  // Identical channels & DLQ polls skip replaceChildren
  const chanEl = harness.elements.get('channels-list');
  await harness.api.loadChannels();
  const chanWrites1 = chanEl._replaceChildrenCount;
  await harness.api.loadChannels();
  assert.equal(chanEl._replaceChildrenCount, chanWrites1, 'Identical channels poll must skip replaceChildren');

  const dlqEl = harness.elements.get('dlq-list');
  await harness.api.loadDLQ();
  const dlqWrites1 = dlqEl._replaceChildrenCount;
  await harness.api.loadDLQ();
  assert.equal(dlqEl._replaceChildrenCount, dlqWrites1, 'Identical DLQ poll must skip replaceChildren');

  // Send a second message so hermes has 2 unread v2 envelopes before Mark All Read
  await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes', message: 'Second unread message before mark read' })
  });
  await harness.api.loadMessages('hermes');
  const msgWritesBeforeRead = msgEl._replaceChildrenCount;

  const peersBeforeRead = await fetch(`${baseUrl}/api/intercom/peers`, { headers: authHeaders }).then((r) => r.json());
  const hermesBeforeRead = (peersBeforeRead.mailboxes || []).find((m) => m.name === 'hermes');
  assert.ok(hermesBeforeRead, 'Expected hermes mailbox in /api/intercom/peers');
  assert.equal(hermesBeforeRead.total, 2);
  assert.equal(hermesBeforeRead.unread, 2);

  // markAllRead sends POST /api/intercom/inbox/read AND refreshes peers + messages
  requests.length = 0;
  await harness.api.markAllRead();
  assert.ok(requests.some((r) => r.method === 'POST' && r.url.includes('/api/intercom/inbox/read')));
  assert.ok(requests.some((r) => r.method === 'GET' && r.url.includes('/api/intercom/peers')), 'markAllRead must refresh peers to clear sidebar unread badges');
  assert.ok(requests.some((r) => r.method === 'GET' && r.url.includes('/api/intercom/inbox?agent=hermes')));

  // Verify GET /api/intercom/inbox now reports read: true on all envelopes
  const inboxAfterRead = await fetch(`${baseUrl}/api/intercom/inbox?agent=hermes`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(inboxAfterRead.length, 2);
  assert.ok(inboxAfterRead.every((m) => m.read === true), 'All messages must be marked read: true after Mark All Read');

  // Verify GET /api/intercom/peers now reports total: 2, unread: 0
  const peersAfterRead = await fetch(`${baseUrl}/api/intercom/peers`, { headers: authHeaders }).then((r) => r.json());
  const hermesAfterRead = (peersAfterRead.mailboxes || []).find((m) => m.name === 'hermes');
  assert.equal(hermesAfterRead.total, 2, 'Mark All Read must preserve total message count');
  assert.equal(hermesAfterRead.unread, 0, 'Mark All Read must clear unread count to 0');

  // Verify second POST /api/intercom/inbox/read is idempotent (count: 0) and does not rewrite already-read files
  const hermesInboxDir = path.join(iso.meshDir, 'inbox', 'hermes');
  const mtimesBeforeSecondRead = new Map(
    fs.readdirSync(hermesInboxDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => [f, fs.statSync(path.join(hermesInboxDir, f)).mtimeMs])
  );
  await new Promise((r) => setTimeout(r, 20));
  const secondMarkRes = await fetch(`${baseUrl}/api/intercom/inbox/read`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'hermes' })
  });
  assert.equal(secondMarkRes.status, 200);
  const secondMarkBody = await secondMarkRes.json();
  assert.equal(secondMarkBody.agent, 'hermes');
  assert.equal(secondMarkBody.count, 0, 'Second Mark All Read must be idempotent with count: 0');
  for (const [f, prevMtime] of mtimesBeforeSecondRead.entries()) {
    assert.equal(
      fs.statSync(path.join(hermesInboxDir, f)).mtimeMs,
      prevMtime,
      `Already-read envelope ${f} must not be rewritten on repeated Mark All Read`
    );
  }

  // Verify invalid agent name returns HTTP 400 on POST /api/intercom/inbox/read
  const invalidMarkRes = await fetch(`${baseUrl}/api/intercom/inbox/read`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: '../escape' })
  });
  assert.equal(invalidMarkRes.status, 400, 'Invalid agent name on POST /api/intercom/inbox/read must return HTTP 400');

  const msgWritesAfterRead = msgEl._replaceChildrenCount;
  assert.equal(msgWritesAfterRead, msgWritesBeforeRead + 1, 'markAllRead must re-render message list when read state flips to true');

  // Sending a third message increments unread to 1 (total: 3), invalidates snapshot, and re-renders #message-list
  await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'operator', to: 'hermes', message: 'Third message after mark read' })
  });
  const peersAfterThird = await fetch(`${baseUrl}/api/intercom/peers`, { headers: authHeaders }).then((r) => r.json());
  const hermesAfterThird = (peersAfterThird.mailboxes || []).find((m) => m.name === 'hermes');
  assert.equal(hermesAfterThird.total, 3);
  assert.equal(hermesAfterThird.unread, 1, 'New message after Mark All Read must increment unread to 1');

  // Verify direct POST /api/intercom/inbox/read returns exact count: 1 with normalized agent and read: true
  const thirdMarkRes = await fetch(`${baseUrl}/api/intercom/inbox/read`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: '  hermes  ' })
  });
  assert.equal(thirdMarkRes.status, 200);
  const thirdMarkBody = await thirdMarkRes.json();
  assert.equal(thirdMarkBody.agent, 'hermes');
  assert.equal(thirdMarkBody.count, 1);
  assert.equal(thirdMarkBody.messages.length, 1);
  assert.equal(thirdMarkBody.messages[0].read, true);

  await harness.api.loadMessages('hermes');
  assert.equal(msgEl._replaceChildrenCount, msgWritesAfterRead + 1, 'Message list must re-render when inbox data changes');

  // Error recovery: failed poll resets snapshot so next healthy poll replaces error banner
  const origFetch = harness.sandbox.fetch;
  harness.sandbox.fetch = async () => ({ ok: false, status: 503 });
  await harness.api.loadMessages('hermes');
  assert.equal(msgEl._replaceChildrenCount, msgWritesAfterRead + 2);
  harness.sandbox.fetch = origFetch;
  await harness.api.loadMessages('hermes');
  assert.equal(msgEl._replaceChildrenCount, msgWritesAfterRead + 3, 'Healthy poll after error must replace error banner');
});

test('Dashboard Agents panel shows role="alert" on initial network/401 error with pre-populated placeholder, recovers on healthy poll, and preserves rows on transient error', async () => {
  function seedAgentPlaceholder(harness) {
    const agentList = harness.elements.get('agent-list');
    const placeholder = createMockElement('div');
    placeholder.className = 'empty-state';
    placeholder.textContent = 'No agents yet';
    agentList.appendChild(placeholder);
    assert.equal(agentList.children.length, 1);
    return agentList;
  }

  // 1. Initial network error replaces pre-populated .empty-state with role="alert" error banner
  let nextFetch = async () => {
    throw new TypeError('fetch failed');
  };
  const netHarness = createDashboardHarness({
    fetchImpl: (...args) => nextFetch(...args)
  });
  const netAgentList = seedAgentPlaceholder(netHarness);

  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList.children.length, 1);
  assert.equal(netAgentList.children[0].classList.contains('error-state'), true);
  assert.equal(netAgentList.children[0].getAttribute('role'), 'alert');

  // Overlapping AbortError does not overwrite or mark peers loaded
  nextFetch = async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  };
  const replaceCountBeforeAbort = netAgentList._replaceChildrenCount;
  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList._replaceChildrenCount, replaceCountBeforeAbort, 'AbortError must return early without mutating #agent-list');

  // 2. Subsequent healthy poll replaces error banner with rendered agent buttons
  nextFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      connectedPeers: ['hermes'],
      registeredAgents: [],
      mailboxes: [{ name: 'hermes', total: 2, unread: 1 }]
    })
  });
  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList.children.length, 1);
  assert.equal(netAgentList.children[0].classList.contains('agent-item'), true);
  assert.equal(netAgentList.children[0].dataset.agent, 'hermes');
  assert.equal(netAgentList.children[0].getAttribute('role'), null);

  // 3. Subsequent transient poll error preserves already-rendered agent rows
  const replaceCountAfterLoad = netAgentList._replaceChildrenCount;
  nextFetch = async () => ({ ok: false, status: 503 });
  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList._replaceChildrenCount, replaceCountAfterLoad, 'Transient error after peers loaded must not replace rendered agent rows');
  assert.equal(netAgentList.children.length, 1);
  assert.equal(netAgentList.children[0].classList.contains('agent-item'), true);
  assert.equal(netAgentList.children[0].dataset.agent, 'hermes');
  assert.equal(netHarness.elements.get('agent-count').textContent, '1 agent');

  // 3b. Post-load HTTP 401 after populated peers unconditionally replaces #agent-list and resets #agent-count
  nextFetch = async () => ({ ok: false, status: 401 });
  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList.children.length, 1);
  assert.equal(netAgentList.children[0].classList.contains('error-state'), true);
  assert.equal(netAgentList.children[0].getAttribute('role'), 'alert');
  assert.match(collectText(netAgentList), /Authentication required/i);
  assert.equal(netHarness.elements.get('agent-count').textContent, '0 agents');

  // Recovering with the exact same peer list after 401 re-renders peers and count
  nextFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      connectedPeers: ['hermes'],
      registeredAgents: [],
      mailboxes: [{ name: 'hermes', total: 2, unread: 1 }]
    })
  });
  await netHarness.api.loadPeersDirect();
  assert.equal(netAgentList.children.length, 1);
  assert.equal(netAgentList.children[0].classList.contains('agent-item'), true);
  assert.equal(netAgentList.children[0].dataset.agent, 'hermes');
  assert.equal(netHarness.elements.get('agent-count').textContent, '1 agent');

  // 4. Initial HTTP 401 error also replaces pre-populated .empty-state with role="alert" error banner
  let authFetch = async () => ({ ok: false, status: 401 });
  const authHarness = createDashboardHarness({
    fetchImpl: (...args) => authFetch(...args)
  });
  const authAgentList = seedAgentPlaceholder(authHarness);

  await authHarness.api.loadPeersDirect();
  assert.equal(authAgentList.children.length, 1);
  assert.equal(authAgentList.children[0].classList.contains('error-state'), true);
  assert.equal(authAgentList.children[0].getAttribute('role'), 'alert');
  assert.equal(authHarness.elements.get('agent-count').textContent, '0 agents');

  // Recovery into empty mailbox state marks peers as loaded and preserves empty state on later transient failure
  authFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ connectedPeers: [], registeredAgents: [], mailboxes: [] })
  });
  await authHarness.api.loadPeersDirect();
  assert.equal(authAgentList.children.length, 1);
  assert.equal(authAgentList.children[0].classList.contains('empty-state'), true);
  assert.equal(authAgentList.children[0].getAttribute('role'), null);

  const emptyStateReplaceCount = authAgentList._replaceChildrenCount;
  authFetch = async () => {
    throw new TypeError('temporary disconnect');
  };
  await authHarness.api.loadPeersDirect();
  assert.equal(authAgentList._replaceChildrenCount, emptyStateReplaceCount, 'Transient error after initial empty-state load must preserve rendered state');
  assert.equal(authAgentList.children[0].classList.contains('empty-state'), true);

  // Post-load HTTP 401 after an empty peer list also replaces #agent-list with auth-required notice and resets hasLoadedPeers
  authFetch = async () => ({ ok: false, status: 401 });
  await authHarness.api.loadPeersDirect();
  assert.equal(authAgentList.children.length, 1);
  assert.equal(authAgentList.children[0].classList.contains('error-state'), true);
  assert.equal(authAgentList.children[0].getAttribute('role'), 'alert');
  assert.match(collectText(authAgentList), /Authentication required/i);
  assert.equal(authHarness.elements.get('agent-count').textContent, '0 agents');

  // Transient network error after auth loss replaces auth notice because hasLoadedPeers was reset to false
  authFetch = async () => {
    throw new TypeError('daemon offline');
  };
  await authHarness.api.loadPeersDirect();
  assert.equal(authAgentList.children[0].classList.contains('error-state'), true);
  assert.match(collectText(authAgentList), /Unable to load agents/i);
});

function collectElements(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) {
      collectElements(child, predicate, out);
    }
  }
  return out;
}

function collectText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.textContent || '');
  let out = String(node.textContent || '');
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      out += ' ' + collectText(child);
    }
  }
  return out.trim();
}

test('Dashboard WCAG 2.1 AA: renderAgents and renderHealth avoid aria-label on spans and provide sr-only status/unread text', () => {
  const harness = createDashboardHarness();

  // 1. renderAgents: online/offline sr-only status (even with unread > 0) and singular/plural unread sr-only text
  harness.api.renderAgents([
    { name: 'alpha', total: 0, unread: 0, online: true },
    { name: 'beta', total: 1, unread: 1, online: false },
    { name: 'gamma', total: 3, unread: 3, online: true }
  ]);

  const agentButtons = harness.elements.get('agent-list').children;
  assert.equal(agentButtons.length, 3);

  // alpha: online, 0 unread
  const alphaDot = collectElements(agentButtons[0], (el) => el.classList && el.classList.contains('agent-dot'))[0];
  assert.equal(alphaDot.getAttribute('aria-hidden'), 'true');
  const alphaSr = collectElements(agentButtons[0], (el) => el.classList && el.classList.contains('sr-only')).map((el) => el.textContent);
  assert.deepEqual(alphaSr, ['online']);

  // beta: offline, 1 unread (singular)
  const betaDot = collectElements(agentButtons[1], (el) => el.classList && el.classList.contains('agent-dot'))[0];
  const betaBadge = collectElements(agentButtons[1], (el) => el.classList && el.classList.contains('unread-badge'))[0];
  assert.equal(betaDot.getAttribute('aria-hidden'), 'true');
  assert.equal(betaBadge.getAttribute('aria-hidden'), 'true');
  assert.equal(betaBadge.getAttribute('aria-label'), null, 'Roleless .unread-badge span must not have aria-label');
  const betaSr = collectElements(agentButtons[1], (el) => el.classList && el.classList.contains('sr-only')).map((el) => el.textContent);
  assert.deepEqual(betaSr, ['offline', '1 unread message']);

  // gamma: online, 3 unread (plural; unread styling must not hide online status)
  const gammaDot = collectElements(agentButtons[2], (el) => el.classList && el.classList.contains('agent-dot'))[0];
  const gammaBadge = collectElements(agentButtons[2], (el) => el.classList && el.classList.contains('unread-badge'))[0];
  assert.equal(gammaDot.classList.contains('has-unread'), true);
  assert.equal(gammaDot.getAttribute('aria-hidden'), 'true');
  assert.equal(gammaBadge.getAttribute('aria-hidden'), 'true');
  assert.equal(gammaBadge.getAttribute('aria-label'), null, 'Roleless .unread-badge span must not have aria-label');
  const gammaSr = collectElements(agentButtons[2], (el) => el.classList && el.classList.contains('sr-only')).map((el) => el.textContent);
  assert.deepEqual(gammaSr, ['online', '3 unread messages']);

  // 2. renderHealth: .health-ok uses aria-hidden="true" + .sr-only text, zero aria-label on spans
  harness.api.renderHealth({
    services: {
      intercomDaemon: { status: 'ONLINE' },
      opencodeApi: { status: 'OFFLINE' }
    }
  });
  const healthList = harness.elements.get('health-list');
  const healthOkSpans = collectElements(healthList, (el) => el.classList && el.classList.contains('health-ok'));
  assert.equal(healthOkSpans.length, 1);
  assert.equal(healthOkSpans[0].getAttribute('aria-hidden'), 'true');
  assert.equal(healthOkSpans[0].getAttribute('aria-label'), null, 'Roleless .health-ok span must not have aria-label');

  const healthSr = collectElements(healthList, (el) => el.classList && el.classList.contains('sr-only')).map((el) => el.textContent);
  assert.deepEqual(healthSr, ['Daemon :4150 online']);

  const labeledSpans = collectElements(healthList, (el) => el.tagName === 'SPAN' && el.getAttribute('aria-label') !== null);
  assert.equal(labeledSpans.length, 0, 'No roleless span in #health-list may carry aria-label');
});

test('Dashboard refreshes channels from refreshAll when Channels tab is active, on channel_message SSE, and after setAuthToken recovery', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-channels-refresh-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const authHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: '#general', from: 'operator', message: 'Initial channel note' })
  });

  const requestedUrls = [];
  const trackingFetch = async (url, opts = {}) => {
    requestedUrls.push(String(url));
    return fetch(url, opts);
  };

  const harness = createDashboardHarness({
    baseUrl,
    fetchImpl: trackingFetch,
    initialToken: daemon.authToken
  });

  t.after(async () => {
    harness.api.disconnectSSE();
    await daemon.stop();
  });

  // 1. Default Inbox tab: refreshAll() skips /api/intercom/channels
  requestedUrls.length = 0;
  harness.api.refreshAll();
  await waitForCondition(
    () => requestedUrls.some((u) => u.includes('/api/intercom/doctor')),
    { timeoutMs: 2000, intervalMs: 20 }
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/channels')),
    false,
    'refreshAll() must skip /api/intercom/channels while on the Inbox tab'
  );

  // 2. Channels tab active: refreshAll() fetches /api/intercom/channels
  harness.api.switchTab('channels');
  await waitForCondition(
    () => collectText(harness.elements.get('channels-list')).includes('Initial channel note'),
    { timeoutMs: 2000, intervalMs: 20 }
  );

  await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: '#general', from: 'operator', message: 'Manual refresh note' })
  });

  requestedUrls.length = 0;
  harness.api.refreshAll();
  await waitForCondition(
    () => collectText(harness.elements.get('channels-list')).includes('Manual refresh note'),
    { timeoutMs: 2000, intervalMs: 20 }
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/channels')),
    true,
    'refreshAll() must fetch /api/intercom/channels when Channels tab is active'
  );

  // 3. Live SSE channel_message event refreshes channels even while Inbox tab is active
  harness.api.switchTab('inbox');
  harness.api.connectSSE();
  await waitForCondition(
    () => harness.elements.get('conn-badge').textContent.includes('Mesh Online'),
    { timeoutMs: 2500, intervalMs: 25 }
  );

  requestedUrls.length = 0;
  await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: '#general', from: 'operator', message: 'Live SSE channel msg' })
  });

  await waitForCondition(
    () => collectText(harness.elements.get('channels-list')).includes('Live SSE channel msg'),
    { timeoutMs: 2500, intervalMs: 25 }
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/channels')),
    true,
    'channel_message SSE event must trigger channel refresh via refreshAll({ includeChannels: true })'
  );

  // 4. Post-401 recovery on Channels tab renders auth-required notice (no unauthenticated fetch or daemon-start hint) and recovers after setAuthToken()
  harness.api.clearAuthToken();
  requestedUrls.length = 0;
  harness.api.switchTab('channels');
  const channelsAuthText = collectText(harness.elements.get('channels-list'));
  assert.match(channelsAuthText, /Authentication required/i);
  assert.equal(channelsAuthText.includes('Cannot load channels'), false);
  assert.equal(channelsAuthText.includes('intercom daemon start'), false);
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/channels')),
    false,
    'switchTab("channels") must not fetch /api/intercom/channels while auth is required'
  );

  harness.api.setAuthToken(daemon.authToken);
  await waitForCondition(
    () => collectText(harness.elements.get('channels-list')).includes('Live SSE channel msg'),
    { timeoutMs: 2500, intervalMs: 25 }
  );
});

test('Dashboard pauses polling on HTTP 401 and guards health, peers, DLQ, channels, and inbox panels', async () => {
  let mode = '401';
  const requests = [];

  const mockFetch = async (url) => {
    const u = String(url);
    requests.push(u);
    if (mode === '401') {
      return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
    }
    if (mode === 'channel-msg-401') {
      if (u.includes('/api/intercom/channels/')) {
        return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
      }
      if (u.includes('/api/intercom/channels')) {
        return { ok: true, status: 200, json: async () => [{ name: 'general', total: 1 }] };
      }
    }
    if (mode === '503') {
      return { ok: false, status: 503, json: async () => ({ error: 'Unavailable' }) };
    }
    if (mode === 'network') {
      throw new TypeError('fetch failed');
    }
    if (u.includes('/api/intercom/events')) {
      return { ok: false, status: 401 };
    }
    if (u.includes('/api/intercom/doctor')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ services: { intercomDaemon: { status: 'ONLINE' } } })
      };
    }
    if (u.includes('/api/intercom/peers')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ connectedPeers: ['hermes'], registeredAgents: [], mailboxes: [] })
      };
    }
    if (u.includes('/api/intercom/dlq')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (u.includes('/api/intercom/channels/')) {
      return { ok: true, status: 200, json: async () => [{ from: 'operator', message: 'Recovered channel msg' }] };
    }
    if (u.includes('/api/intercom/channels')) {
      return { ok: true, status: 200, json: async () => [{ name: 'general', total: 1 }] };
    }
    if (u.includes('/api/intercom/inbox')) {
      return { ok: true, status: 200, json: async () => [{ sender: 'operator', payload: { message: 'Recovered inbox msg' } }] };
    }
    return { ok: true, status: 200, json: async () => [] };
  };

  const harness = createDashboardHarness({ fetchImpl: mockFetch });
  // Seed initial HTML placeholders mirroring live-mesh-dashboard.html
  const dlqInit = createMockElement('div');
  dlqInit.className = 'muted-note';
  dlqInit.textContent = 'Loading...';
  harness.elements.get('dlq-list').replaceChildren(dlqInit);

  const msgInit = createMockElement('div');
  msgInit.className = 'empty-state';
  msgInit.textContent = 'Select an agent from the left panel';
  harness.elements.get('message-list').replaceChildren(msgInit);

  // Trigger boot so the 10-second polling interval is registered
  harness.sandbox._onDomReady();

  assert.equal(harness.intervals.length, 1, 'boot() should register a 10-second refreshAll interval');
  assert.equal(harness.intervals[0].delay, 10000);
  const pollTick = harness.intervals[0].fn;

  // Allow initial boot fetches to settle (all return 401)
  await new Promise((r) => setTimeout(r, 20));

  // Verify auth-required badge & button highlight
  assert.match(harness.elements.get('conn-badge').textContent, /Auth Required/);
  assert.equal(harness.elements.get('btn-token-toggle').classList.contains('btn-auth-needed'), true);

  // Verify #dlq-list replaced initial "Loading..." with auth-required notice and unselected #message-list preserved prompt
  const dlqList = harness.elements.get('dlq-list');
  const channelsList = harness.elements.get('channels-list');
  const messageList = harness.elements.get('message-list');
  assert.match(collectText(dlqList), /Authentication required/i);
  assert.equal(collectText(dlqList).includes('Loading...'), false);
  assert.match(collectText(channelsList), /Authentication required/i);
  assert.match(collectText(messageList), /Select an agent from the left panel/);

  // 1. 10-second interval ticks send ZERO requests while auth is required
  requests.length = 0;
  pollTick();
  pollTick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requests.length, 0, 'Interval ticks must send zero requests after HTTP 401');

  // 1b. switchTab('channels') and selectAgent('bob') skip fetches and show auth-required notices
  requests.length = 0;
  harness.api.switchTab('channels');
  assert.equal(requests.length, 0, 'switchTab("channels") must send zero requests while auth is required');
  assert.match(collectText(channelsList), /Authentication required/i);
  assert.equal(collectText(channelsList).includes('Cannot load channels'), false);

  harness.api.selectAgent('bob');
  assert.equal(requests.length, 0, 'selectAgent() must send zero requests while auth is required');
  assert.match(collectText(messageList), /Authentication required/i);
  assert.equal(collectText(messageList).includes('intercom daemon start'), false);

  // 2. #health-list shows auth-required notice with zero .health-offline and zero Fix buttons
  await harness.api.loadHealth();
  const healthList = harness.elements.get('health-list');
  assert.match(collectText(healthList), /Authentication required/i);
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-offline')).length, 0);
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-action')).length, 0);

  // 3. Direct loader 401s (peers, DLQ, channels list, per-channel messages, inbox) enter auth-required state cleanly
  await harness.api.loadPeersDirect();
  const agentList = harness.elements.get('agent-list');
  assert.match(collectText(agentList), /Authentication required/i);
  assert.equal(collectText(agentList).includes('intercom daemon start'), false);

  await harness.api.loadDLQ();
  assert.match(collectText(dlqList), /Authentication required/i);
  assert.equal(collectText(dlqList).includes('DLQ unavailable'), false);

  await harness.api.loadChannels();
  assert.match(collectText(channelsList), /Authentication required/i);
  assert.equal(collectText(channelsList).includes('Cannot load channels'), false);

  await harness.api.loadMessages('bob');
  assert.match(collectText(messageList), /Authentication required/i);
  assert.equal(collectText(messageList).includes('intercom daemon start'), false);

  // Mid-load per-channel 401 triggers auth-required instead of rendering empty channel cards
  mode = 'channel-msg-401';
  await harness.api.loadChannels();
  assert.match(collectText(channelsList), /Authentication required/i);
  assert.equal(collectElements(channelsList, (el) => el.classList && el.classList.contains('channel-card')).length, 0);

  // 4. Recovery via setAuthToken replaces auth-required notices across all panels and avoids false health transition announcement
  mode = '200';
  harness.elements.get('sr-status').textContent = '';
  const healthyFetch = async (url) => {
    const u = String(url);
    requests.push(u);
    if (u.includes('/api/intercom/events')) {
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () => new Promise(() => {}),
            releaseLock: () => {}
          })
        }
      };
    }
    return mockFetch(url);
  };
  harness.sandbox.fetch = healthyFetch;
  harness.api.switchTab('channels');
  harness.api.setAuthToken('valid-token');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-ok')).length, 1);
  assert.equal(collectElements(agentList, (el) => el.classList && el.classList.contains('agent-item')).length, 1);
  assert.equal(harness.elements.get('agent-count').textContent, '1 agent');
  assert.match(collectText(dlqList), /Clean — no failed messages/);
  assert.match(collectText(channelsList), /Recovered channel msg/);
  assert.match(collectText(messageList), /Recovered inbox msg/);
  assert.equal(
    harness.elements.get('sr-status').textContent.includes('Runtime health changed'),
    false,
    'Recovering from HTTP 401 must not emit a false Runtime health changed announcement'
  );

  // 5. clearAuthToken() pauses subsequent interval ticks and updates Agents/DLQ/Channels/Inbox to auth-required
  harness.api.clearAuthToken();
  assert.equal(agentList.children.length, 1);
  assert.equal(agentList.children[0].getAttribute('role'), 'alert');
  assert.match(collectText(agentList), /Authentication required/i);
  assert.equal(collectElements(agentList, (el) => el.classList && el.classList.contains('agent-item')).length, 0);
  assert.equal(harness.elements.get('agent-count').textContent, '0 agents');
  assert.match(collectText(dlqList), /Authentication required/i);
  assert.match(collectText(channelsList), /Authentication required/i);
  assert.match(collectText(messageList), /Authentication required/i);
  requests.length = 0;
  pollTick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(requests.length, 0, 'Interval ticks must send zero requests after clearAuthToken()');

  // 5b. Clicking #btn-refresh-all from auth-required state resets sseAuthRequired and retries
  requests.length = 0;
  harness.elements.get('btn-refresh-all').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(requests.some((u) => u.includes('/api/intercom/events')), 'Manual refresh from auth-required must retry SSE');
  assert.equal(collectElements(agentList, (el) => el.classList && el.classList.contains('agent-item')).length, 1);
  assert.equal(harness.elements.get('agent-count').textContent, '1 agent');
  assert.match(collectText(dlqList), /Clean — no failed messages/);
  harness.api.disconnectSSE();

  // 6. Non-401 failures (network error and HTTP 503) still render offline/error states
  harness.sandbox.fetch = mockFetch;
  mode = '503';
  await harness.api.loadHealth();
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-offline')).length, 4);
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-action')).length, 4);
  await harness.api.loadDLQ();
  assert.match(collectText(dlqList), /DLQ unavailable/);
  await harness.api.loadChannels();
  assert.match(collectText(channelsList), /Cannot load channels/);

  mode = 'network';
  await harness.api.loadHealth();
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-offline')).length, 4);
  assert.equal(collectElements(healthList, (el) => el.classList && el.classList.contains('health-action')).length, 4);
});

test('Doctor probes active custom daemon port without INTERCOM_PORT and renderHealth displays active port', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-doctor-port-');
  const prevPort = process.env.INTERCOM_PORT;
  delete process.env.INTERCOM_PORT;

  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const authHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  t.after(async () => {
    if (prevPort === undefined) delete process.env.INTERCOM_PORT;
    else process.env.INTERCOM_PORT = prevPort;
    await daemon.stop();
  });

  assert.notEqual(daemon.port, 4150, 'Expected ephemeral port different from default 4150');

  // 1. GET /api/intercom/doctor probes the listening daemon port and reports ONLINE with port & url
  const doctorRes = await fetch(`${baseUrl}/api/intercom/doctor`, { headers: authHeaders });
  assert.equal(doctorRes.status, 200);
  const doctor = await doctorRes.json();
  assert.equal(doctor.status, 'HEALTHY');
  assert.deepEqual(doctor.issues, []);
  assert.equal(doctor.storage.writable, true);
  assert.equal(doctor.storage.securityOk, true);
  assert.equal(doctor.activeLocks, 0);
  assert.equal(doctor.dlqCount, 0);
  assert.equal(doctor.dlqPoisonCount, 0);
  assert.ok(Array.isArray(doctor.mailboxes));
  assert.equal(doctor.services.intercomDaemon.status, 'ONLINE');
  assert.equal(doctor.services.intercomDaemon.port, daemon.port);
  assert.equal(doctor.services.intercomDaemon.url, baseUrl);

  // 2. renderHealth renders Daemon :<port> as online with live doctor data
  const harness = createDashboardHarness({ baseUrl, fetchImpl: fetch, initialToken: daemon.authToken });
  const healthEl = harness.elements.get('health-list');

  const findDaemonRow = (container) =>
    container.children.find((row) =>
      row.children.some((c) => c.classList && c.classList.contains('health-label') && /^Daemon :/.test(c.textContent))
    );

  harness.api.renderHealth(doctor);
  const onlineRow = findDaemonRow(healthEl);
  assert.ok(onlineRow, 'Expected Daemon health row to be rendered');
  assert.equal(onlineRow.children[0].classList.contains('health-online'), true);
  assert.equal(onlineRow.children[1].textContent, `Daemon :${daemon.port}`);

  // 3. Changing daemon port in doctor payload triggers re-render (label included in snapshotKey)
  const writesBeforePortChange = healthEl._replaceChildrenCount;
  harness.api.renderHealth({
    services: {
      intercomDaemon: { status: 'ONLINE', url: 'http://127.0.0.1:4299' }
    }
  });
  assert.equal(healthEl._replaceChildrenCount, writesBeforePortChange + 1, 'Port change must trigger renderHealth re-render');
  const urlDerivedRow = findDaemonRow(healthEl);
  assert.equal(urlDerivedRow.children[1].textContent, 'Daemon :4299');

  // 4. renderHealth(null) falls back to custom port from BASE and renders offline
  harness.api.renderHealth(null);
  const offlineRow = findDaemonRow(healthEl);
  assert.ok(offlineRow, 'Expected Daemon health row when h is null');
  assert.equal(offlineRow.children[0].classList.contains('health-offline'), true);
  assert.equal(offlineRow.children[1].textContent, `Daemon :${daemon.port}`);

  // 5. Invalid URL and invalid BASE fall back cleanly to 4150
  const fallbackHarness = createDashboardHarness({ baseUrl: 'not-a-valid-url' });
  fallbackHarness.api.renderHealth({
    services: {
      intercomDaemon: { status: 'OFFLINE', port: 'invalid', url: ':::bad:::' }
    }
  });
  const fallbackRow = findDaemonRow(fallbackHarness.elements.get('health-list'));
  assert.equal(fallbackRow.children[1].textContent, 'Daemon :4150');
});

test('Dashboard handles HTTP 403 scoped-token responses without SSE reconnect loops or daemon-offline hints', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-scoped-403-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const adminHeaders = { Authorization: `Bearer ${daemon.authToken}`, 'Content-Type': 'application/json' };

  const agentIssued = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alpha' });
  const observerIssued = issueScopedToken(daemon.authToken, { scope: 'observer' });

  // Seed messages in alpha and beta inboxes
  await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ from: 'operator', to: 'alpha', message: 'Alpha task' })
  });
  await fetch(`${baseUrl}/api/intercom/send`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ from: 'operator', to: 'beta', message: 'Beta secret' })
  });

  const requestedUrls = [];
  const trackingFetch = async (url, opts = {}) => {
    requestedUrls.push(String(url));
    return fetch(url, opts);
  };

  const harness = createDashboardHarness({
    baseUrl,
    fetchImpl: trackingFetch,
    initialToken: agentIssued.token
  });

  t.after(async () => {
    harness.api.disconnectSSE();
    await daemon.stop();
  });

  // Boot with agent-scoped token
  harness.sandbox._onDomReady();

  // 1. connectSSE receives HTTP 403 -> stops SSE retries, sets badge-warn polling label, announces restriction
  await waitForCondition(
    () => harness.elements.get('conn-badge').textContent.includes('Polling Only'),
    { timeoutMs: 2500, intervalMs: 25 }
  );
  const badge = harness.elements.get('conn-badge');
  assert.equal(badge.classList.contains('badge-warn'), true, 'Scoped-token 403 must set badge-warn');
  assert.match(badge.textContent, /Polling Only \(Scoped Token\)/);
  assert.equal(harness.elements.get('btn-token-toggle').classList.contains('btn-auth-needed'), false);
  assert.match(harness.elements.get('sr-status').textContent, /SSE restricted/i);
  assert.equal(
    harness.timers.filter((tm) => !tm.cleared).length,
    0,
    'HTTP 403 on SSE must not schedule reconnect timers'
  );

  // 2. Polling remains active and clicking #btn-refresh-all does NOT retry /api/intercom/events while restricted
  requestedUrls.length = 0;
  harness.elements.get('btn-refresh-all').click();
  await waitForCondition(
    () => requestedUrls.some((u) => u.includes('/api/intercom/doctor')),
    { timeoutMs: 2000, intervalMs: 20 }
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/events')),
    false,
    'btn-refresh-all must not retry SSE while sseScopeRestricted is true'
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/intercom/peers')),
    true,
    'Polling must remain active while sseScopeRestricted is true'
  );

  // 3. Agent token can read its own inbox (alpha) but gets HTTP 403 permission message without daemon-start hint on beta
  harness.api.selectAgent('alpha');
  const msgEl = harness.elements.get('message-list');
  await waitForCondition(
    () => collectText(msgEl).includes('Alpha task'),
    { timeoutMs: 2000, intervalMs: 20 }
  );

  harness.api.selectAgent('beta');
  await waitForCondition(
    () => collectText(msgEl).includes('Forbidden'),
    { timeoutMs: 2000, intervalMs: 20 }
  );
  const forbiddenInboxText = collectText(msgEl);
  assert.match(forbiddenInboxText, /Forbidden/i);
  assert.equal(forbiddenInboxText.includes('intercom daemon start'), false, 'HTTP 403 inbox error must omit intercom daemon start hint');
  assert.equal(msgEl.children[0].getAttribute('role'), 'alert');

  // 4. Upgrading token via setAuthToken(observerToken) resets sseScopeRestricted and reconnects live SSE
  harness.api.setAuthToken(observerIssued.token);
  await waitForCondition(
    () => harness.elements.get('conn-badge').textContent.includes('Mesh Online'),
    { timeoutMs: 2500, intervalMs: 25 }
  );
  assert.equal(harness.elements.get('conn-badge').classList.contains('badge-online'), true);

  // 5. Observer token write actions surface server HTTP 403 reasons in toasts (no "Failed — daemon offline?")
  const toastContainer = harness.elements.get('toast-container');
  const lastToastText = () => {
    const last = toastContainer.children[toastContainer.children.length - 1];
    return last ? collectText(last) : '';
  };

  await harness.api.clearDLQ();
  assert.match(lastToastText(), /Forbidden: master admin token required/i);
  assert.equal(lastToastText().includes('daemon offline'), false);

  harness.elements.get('s-from').value = 'dashboard';
  harness.elements.get('s-to').value = 'alpha';
  harness.elements.get('s-msg').value = 'Should fail';
  await harness.api.sendMsg();
  assert.match(lastToastText(), /Forbidden: observer token is read-only/i);

  harness.elements.get('c-from').value = 'dashboard';
  harness.elements.get('c-chan').value = 'general';
  harness.elements.get('c-msg').value = 'Should fail';
  await harness.api.sendChannel();
  assert.match(lastToastText(), /Forbidden: observer token is read-only/i);

  harness.elements.get('w-to').value = 'alpha';
  harness.elements.get('w-msg').value = 'Should fail';
  await harness.api.wakeAgent();
  assert.match(lastToastText(), /Forbidden: observer token is read-only/i);

  harness.api.selectAgent('alpha');
  await waitForCondition(() => collectText(msgEl).includes('Alpha task'), { timeoutMs: 2000, intervalMs: 20 });
  await harness.api.clearSelectedInbox();
  assert.match(lastToastText(), /Forbidden: observer token is read-only/i);

  // 6. Non-JSON / empty HTTP 403 bodies fall back cleanly to "HTTP 403 Forbidden"
  const fallbackHarness = createDashboardHarness({
    baseUrl,
    initialToken: agentIssued.token,
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      }
    })
  });
  await fallbackHarness.api.connectSSE();
  assert.equal(fallbackHarness.elements.get('conn-badge').classList.contains('badge-warn'), true);
  assert.match(fallbackHarness.elements.get('sr-status').textContent, /HTTP 403 Forbidden/);

  fallbackHarness.api.selectAgent('beta');
  await waitForCondition(
    () => collectText(fallbackHarness.elements.get('message-list')).includes('HTTP 403 Forbidden'),
    { timeoutMs: 2000, intervalMs: 20 }
  );
  assert.equal(collectText(fallbackHarness.elements.get('message-list')).includes('intercom daemon start'), false);

  await fallbackHarness.api.clearDLQ();
  const fallbackToasts = fallbackHarness.elements.get('toast-container').children;
  assert.match(collectText(fallbackToasts[fallbackToasts.length - 1]), /HTTP 403 Forbidden/);
});

test('Dashboard omits blank sender for agent-scoped tokens, preserves dashboard default for admin tokens, and surfaces Wake spawn failures', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-dashboard-sender-spawn-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const adminHeaders = { Authorization: `Bearer ${daemon.authToken}` };

  t.after(async () => {
    await daemon.stop();
  });

  // Verify live-mesh-dashboard.html includes the optional #w-from input in #form-wake-agent
  const html = fs.readFileSync(path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.html'), 'utf8');
  assert.match(html, /<form[^>]*id="form-wake-agent"[\s\S]*?<input[^>]*id="w-from"[^>]*name="from"[^>]*type="text"/i);

  const aliceIssued = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'alice' });
  const adminScopedIssued = issueScopedToken(daemon.authToken, { scope: 'admin' });

  const recordedBodies = [];
  const recordingFetch = async (url, opts = {}) => {
    if (opts && typeof opts.body === 'string') {
      try {
        recordedBodies.push({ url: String(url), body: JSON.parse(opts.body) });
      } catch {}
    }
    return fetch(url, opts);
  };

  // 1. Agent-scoped token with blank From succeeds on Send, Broadcast, Channel, and Wake (omitting `from`)
  const agentHarness = createDashboardHarness({
    baseUrl,
    fetchImpl: recordingFetch,
    initialToken: aliceIssued.token
  });
  const agentToasts = agentHarness.elements.get('toast-container');
  const clearToasts = (container) => { container.children.length = 0; };

  // Direct send with blank From
  agentHarness.elements.get('s-from').value = '   ';
  agentHarness.elements.get('s-to').value = 'bob';
  agentHarness.elements.get('s-msg').value = 'Hello from scoped alice';
  await agentHarness.api.sendMsg();
  assert.equal(agentToasts.children.length, 1);
  assert.equal(agentToasts.children[0].classList.contains('error'), false);
  assert.match(collectText(agentToasts.children[0]), /Sent to BOB/);
  assert.equal(agentHarness.elements.get('s-msg').value, '');
  assert.equal('from' in recordedBodies[recordedBodies.length - 1].body, false, 'Agent-scoped send with blank From must omit `from`');

  // Broadcast with blank From
  clearToasts(agentToasts);
  agentHarness.elements.get('s-from').value = '';
  agentHarness.elements.get('s-to').value = 'bob,carol';
  agentHarness.elements.get('s-msg').value = 'Broadcast from scoped alice';
  await agentHarness.api.sendMsg();
  assert.equal(agentToasts.children.length, 1);
  assert.equal(agentToasts.children[0].classList.contains('error'), false);
  assert.match(collectText(agentToasts.children[0]), /Sent to BOB,CAROL/);
  assert.equal('from' in recordedBodies[recordedBodies.length - 1].body, false, 'Agent-scoped broadcast with blank From must omit `from`');

  // Channel send with blank From
  clearToasts(agentToasts);
  agentHarness.elements.get('c-from').value = '';
  agentHarness.elements.get('c-chan').value = '#ops';
  agentHarness.elements.get('c-msg').value = 'Channel update from scoped alice';
  await agentHarness.api.sendChannel();
  assert.equal(agentToasts.children.length, 1);
  assert.equal(agentToasts.children[0].classList.contains('error'), false);
  assert.match(collectText(agentToasts.children[0]), /Published to #ops/);
  assert.equal('from' in recordedBodies[recordedBodies.length - 1].body, false, 'Agent-scoped channel send with blank From must omit `from`');

  // Wake send (without autoSpawn) with blank #w-from
  clearToasts(agentToasts);
  agentHarness.elements.get('w-from').value = '';
  agentHarness.elements.get('w-to').value = 'bob';
  agentHarness.elements.get('w-msg').value = 'Wake without spawn';
  agentHarness.elements.get('w-autospawn').checked = false;
  await agentHarness.api.wakeAgent();
  assert.equal(agentToasts.children.length, 1);
  assert.equal(agentToasts.children[0].classList.contains('error'), false);
  assert.match(collectText(agentToasts.children[0]), /Wake signal dispatched to BOB/);
  assert.equal(agentHarness.elements.get('w-msg').value, '');
  assert.equal('from' in recordedBodies[recordedBodies.length - 1].body, false, 'Agent-scoped wake with blank From must omit `from`');

  // Verify daemon bound principal.agent ("alice") on bob's inbox and #ops channel
  const bobInboxRes = await fetch(`${baseUrl}/api/intercom/inbox?agent=bob`, { headers: adminHeaders });
  assert.equal(bobInboxRes.status, 200);
  const bobInbox = await bobInboxRes.json();
  assert.equal(bobInbox.length, 3);
  assert.ok(bobInbox.every((m) => (m.sender || m.from) === 'alice'));

  const opsChanRes = await fetch(`${baseUrl}/api/intercom/channels/ops`, { headers: adminHeaders });
  assert.equal(opsChanRes.status, 200);
  const opsChan = await opsChanRes.json();
  assert.equal(opsChan.length, 1);
  assert.equal(opsChan[0].from, 'alice');

  // Explicit mismatched From still sends `from` and fails with HTTP 403
  clearToasts(agentToasts);
  agentHarness.elements.get('s-from').value = 'mallory';
  agentHarness.elements.get('s-to').value = 'bob';
  agentHarness.elements.get('s-msg').value = 'Impersonation attempt';
  await agentHarness.api.sendMsg();
  assert.equal(recordedBodies[recordedBodies.length - 1].body.from, 'mallory');
  assert.equal(agentToasts.children[0].classList.contains('error'), true);
  assert.match(collectText(agentToasts.children[0]), /Forbidden/i);

  // Wake with autoSpawn under agent-scoped token -> send succeeds (200), spawn fails (403) -> error toast only, #w-msg cleared
  clearToasts(agentToasts);
  agentHarness.elements.get('w-from').value = '';
  agentHarness.elements.get('w-to').value = 'bob';
  agentHarness.elements.get('w-msg').value = 'Wake with forbidden spawn';
  agentHarness.elements.get('w-autospawn').checked = true;
  await agentHarness.api.wakeAgent();
  assert.equal(agentToasts.children.length, 1, 'Failed spawn must emit only an error toast, never a green success toast');
  assert.equal(agentToasts.children[0].classList.contains('error'), true);
  assert.equal(agentToasts.children[0].getAttribute('role'), 'alert');
  assert.match(collectText(agentToasts.children[0]), /Wake sent to BOB, but auto-spawn failed:/i);
  assert.match(collectText(agentToasts.children[0]), /Forbidden/i);
  assert.equal(agentHarness.elements.get('w-msg').value, '', '#w-msg must be cleared after send succeeds even when spawn fails');
  assert.match(collectText(agentHarness.elements.get('activity-log')), /auto-spawn failed/i);

  // Defensive #w-from absence in DOM still treats From as blank
  agentHarness.elements.delete('w-from');
  clearToasts(agentToasts);
  agentHarness.elements.get('w-to').value = 'carol';
  agentHarness.elements.get('w-msg').value = 'Wake without w-from element';
  agentHarness.elements.get('w-autospawn').checked = false;
  await agentHarness.api.wakeAgent();
  assert.equal(agentToasts.children.length, 1);
  assert.equal(agentToasts.children[0].classList.contains('error'), false);
  assert.equal('from' in recordedBodies[recordedBodies.length - 1].body, false);

  // 2. Admin tokens (master + admin-scoped) preserve 'dashboard' default when From is blank
  for (const token of [daemon.authToken, adminScopedIssued.token]) {
    const adminHarness = createDashboardHarness({
      baseUrl,
      fetchImpl: recordingFetch,
      initialToken: token
    });
    const adminToasts = adminHarness.elements.get('toast-container');

    adminHarness.elements.get('s-from').value = '';
    adminHarness.elements.get('s-to').value = 'dave';
    adminHarness.elements.get('s-msg').value = 'Admin direct';
    await adminHarness.api.sendMsg();
    assert.equal(adminToasts.children[0].classList.contains('error'), false);
    assert.equal(recordedBodies[recordedBodies.length - 1].body.from, 'dashboard');

    clearToasts(adminToasts);
    adminHarness.elements.get('c-from').value = '';
    adminHarness.elements.get('c-chan').value = 'admin-chan';
    adminHarness.elements.get('c-msg').value = 'Admin channel';
    await adminHarness.api.sendChannel();
    assert.equal(adminToasts.children[0].classList.contains('error'), false);
    assert.equal(recordedBodies[recordedBodies.length - 1].body.from, 'dashboard');

    clearToasts(adminToasts);
    adminHarness.elements.get('w-from').value = '';
    adminHarness.elements.get('w-to').value = 'unknown-spawn-profile-xyz';
    adminHarness.elements.get('w-msg').value = 'Admin wake with failing spawn';
    adminHarness.elements.get('w-autospawn').checked = true;
    await adminHarness.api.wakeAgent();
    assert.equal(adminToasts.children.length, 1, 'HTTP 500 from /api/intercom/spawn must show error toast only');
    assert.equal(adminToasts.children[0].classList.contains('error'), true);
    assert.match(collectText(adminToasts.children[0]), /Wake sent to UNKNOWN-SPAWN-PROFILE-XYZ, but auto-spawn failed:/i);
    assert.equal(adminHarness.elements.get('w-msg').value, '');
  }

  // 3. HTTP 401 and network rejection on /api/intercom/spawn enter auth-required state / show error toast
  let spawnMode = '401';
  const mockSpawnHarness = createDashboardHarness({
    baseUrl,
    initialToken: daemon.authToken,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/intercom/send')) {
        return { ok: true, status: 200, json: async () => ({ status: 'delivered' }) };
      }
      if (u.includes('/api/intercom/spawn')) {
        if (spawnMode === '401') {
          return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
        }
        throw new TypeError('spawn network down');
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  mockSpawnHarness.api.renderAgents([{ name: 'bob', total: 1, unread: 1, online: true }]);
  assert.equal(mockSpawnHarness.elements.get('agent-count').textContent, '1 agent');

  mockSpawnHarness.elements.get('w-to').value = 'bob';
  mockSpawnHarness.elements.get('w-msg').value = 'Wake 401 spawn';
  mockSpawnHarness.elements.get('w-autospawn').checked = true;
  await mockSpawnHarness.api.wakeAgent();
  const mockToasts = mockSpawnHarness.elements.get('toast-container');
  assert.equal(mockToasts.children.length, 1);
  assert.equal(mockToasts.children[0].classList.contains('error'), true);
  assert.match(mockSpawnHarness.elements.get('conn-badge').textContent, /Auth Required/);
  assert.equal(mockSpawnHarness.elements.get('agent-count').textContent, '0 agents');
  assert.match(collectText(mockSpawnHarness.elements.get('agent-list')), /Authentication required/i);
  assert.equal(mockSpawnHarness.elements.get('w-msg').value, '');

  spawnMode = 'network';
  mockToasts.children.length = 0;
  mockSpawnHarness.elements.get('w-msg').value = 'Wake network error spawn';
  await mockSpawnHarness.api.wakeAgent();
  assert.equal(mockToasts.children.length, 1);
  assert.equal(mockToasts.children[0].classList.contains('error'), true);
  assert.match(collectText(mockToasts.children[0]), /spawn network down/i);
  assert.equal(mockSpawnHarness.elements.get('w-msg').value, '');
});

