// test/antigravity-conversations.test.js - Tests for documented Connect HTTP+JSON ConversationService client
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const {
  getConversationServiceConfig,
  callConversationService,
  createConversation,
  listConversations,
  getConversation,
  updateConversation,
  deleteConversation,
  probeConversationServiceHealth
} = require('../src/bridges/antigravity-conversations');
const { routeMessageToAntigravity } = require('../src/bridges/antigravity-bridge');
const { SecurityError } = require('../src/core/safe-fs');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

async function startMockLs(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : {}; } catch {}
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, address: `127.0.0.1:${port}`, port };
}

test('antigravity-conversations: rejects non-loopback, credentials, paths, and undocumented methods', async () => {
  for (const bad of [
    'example.com:8080',
    'http://169.254.169.254:80/',
    'http://user:pass@127.0.0.1:4173',
    'http://127.0.0.1:4173/extra',
    'ftp://127.0.0.1:4173',
    '127.0.0.1',
    '127.0.0.1:99999',
    '127.0.0.1:4173\r\nX-Injected: 1'
  ]) {
    assert.throws(
      () => getConversationServiceConfig({ address: bad, csrfToken: 'tok' }),
      (err) => err instanceof SecurityError,
      `Expected SecurityError for ${bad}`
    );
  }

  for (const badMethod of ['SendMessage', 'SendUserCascadeMessage', '../evil', '']) {
    await assert.rejects(
      () => callConversationService(badMethod, {}, { address: '127.0.0.1:4173', csrfToken: 'tok' }),
      (err) => err instanceof SecurityError
    );
  }
});

test('antigravity-conversations: fails closed without env vars and never leaks CSRF token', async () => {
  const emptyEnv = {};
  const cfg = getConversationServiceConfig({ env: emptyEnv });
  assert.strictEqual(cfg.configured, false);
  assert.strictEqual(cfg.hasCsrfToken, false);

  const res = await listConversations({}, { env: emptyEnv });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.status, 0);
  assert.match(res.error, /ANTIGRAVITY_LS_ADDRESS/);

  const resNoTok = await listConversations({}, { env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4173' } });
  assert.strictEqual(resNoTok.ok, false);
  assert.match(resNoTok.error, /ANTIGRAVITY_CSRF_TOKEN/);
});

test('antigravity-conversations: invokes all 5 documented RPCs with Connect headers', async (t) => {
  const received = [];
  const { server, address } = await startMockLs((req, res, body) => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, echo: body, conversation: { id: 'conv-1' } }));
  });
  t.after(() => server.close());

  const opts = {
    env: {
      ANTIGRAVITY_LS_ADDRESS: address,
      ANTIGRAVITY_CSRF_TOKEN: 'secret-test-csrf',
      ANTIGRAVITY_PROJECT_ID: 'proj-42'
    }
  };

  const created = await createConversation({ title: 'T', prompt: [{ text: 'hi' }] }, opts);
  assert.strictEqual(created.ok, true);
  assert.strictEqual(created.data.conversation.id, 'conv-1');

  const listed = await listConversations({ pageSize: 5 }, opts);
  assert.strictEqual(listed.ok, true);

  const got = await getConversation('conv-1', opts);
  assert.strictEqual(got.ok, true);

  const updated = await updateConversation('conv-1', { title: 'New', pinned: true }, opts);
  assert.strictEqual(updated.ok, true);

  const deleted = await deleteConversation('conv-1', opts);
  assert.strictEqual(deleted.ok, true);

  assert.strictEqual(received.length, 5);
  assert.deepStrictEqual(
    received.map((r) => r.url),
    [
      '/product.v1.ConversationService/CreateConversation',
      '/product.v1.ConversationService/ListConversations',
      '/product.v1.ConversationService/GetConversation',
      '/product.v1.ConversationService/UpdateConversation',
      '/product.v1.ConversationService/DeleteConversation'
    ]
  );
  for (const req of received) {
    assert.strictEqual(req.method, 'POST');
    assert.strictEqual(req.headers['connect-protocol-version'], '1');
    assert.strictEqual(req.headers['content-type'], 'application/json');
    assert.strictEqual(req.headers['x-antigravity-csrf-token'], 'secret-test-csrf');
  }
  assert.strictEqual(received[0].body.projectId, 'proj-42');
  assert.deepStrictEqual(received[3].body, {
    conversationId: 'conv-1',
    annotations: { title: 'New', pinned: true }
  });

  const health = await probeConversationServiceHealth(opts);
  assert.strictEqual(health.online, true);
  assert.strictEqual(health.hasCsrfToken, true);
  assert.strictEqual(health.configured, true);
});

test('antigravity-conversations: rejects HTTP redirects and routeMessageToAntigravity uses documented path', async (t) => {
  const { server: redirSrv, address: redirAddr } = await startMockLs((_req, res) => {
    res.writeHead(302, { Location: 'http://example.com/steal' });
    res.end();
  });
  t.after(() => redirSrv.close());

  const redirRes = await listConversations({}, { address: redirAddr, csrfToken: 'tok' });
  assert.strictEqual(redirRes.ok, false);
  assert.match(redirRes.error, /redirect/i);

  // routeMessageToAntigravity: mailbox_only when no env vars, conversation_service when set, never writes CSRF
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-conv-route-');
  const prevCwd = process.cwd();
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevTok = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevUrl = process.env.ANTIGRAVITY_URL;
  const prevLegacy = process.env.ANTIGRAVITY_ALLOW_LEGACY_WEBVIEW_PROBE;
  process.chdir(root);
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_URL;
  delete process.env.ANTIGRAVITY_ALLOW_LEGACY_WEBVIEW_PROBE;
  t.after(() => {
    process.chdir(prevCwd);
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevTok === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevTok;
    if (prevUrl === undefined) delete process.env.ANTIGRAVITY_URL; else process.env.ANTIGRAVITY_URL = prevUrl;
    if (prevLegacy === undefined) delete process.env.ANTIGRAVITY_ALLOW_LEGACY_WEBVIEW_PROBE; else process.env.ANTIGRAVITY_ALLOW_LEGACY_WEBVIEW_PROBE = prevLegacy;
  });

  const offlineReceipt = await routeMessageToAntigravity({ id: 'conv_route_1', message: 'hi' });
  assert.strictEqual(offlineReceipt.success, true);
  assert.strictEqual(offlineReceipt.transport, 'mailbox_only');

  const { server: lsSrv, address: lsAddr } = await startMockLs((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  t.after(() => lsSrv.close());

  process.env.ANTIGRAVITY_LS_ADDRESS = lsAddr;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'env-only-never-persisted';

  const onlineReceipt = await routeMessageToAntigravity({ id: 'conv_route_2', message: 'hi2' });
  assert.strictEqual(onlineReceipt.success, true);
  assert.strictEqual(onlineReceipt.transport, 'conversation_service');
  assert.strictEqual(onlineReceipt.webViewOnline, true);
  assert.strictEqual(onlineReceipt.csrfTokenPresent, true);
  for (const fp of onlineReceipt.dualMailboxes) {
    const raw = fs.readFileSync(fp, 'utf8');
    assert.strictEqual(raw.includes('env-only-never-persisted'), false);
  }
});
