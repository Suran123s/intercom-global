const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { getInboxFile, getChannelFile, sanitizeName, readInbox, writeMessageSync } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { updateMessageStatus, VALID_MESSAGE_STATUSES } = require('../src/core/dlq');
const { PiIntercomClient } = require('../src/bridges/pi-intercom');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('sanitizeName strips directory traversal sequences and unsafe characters', () => {
  assert.strictEqual(sanitizeName('../../etc/passwd'), 'passwd');
  assert.strictEqual(sanitizeName('..\\..\\windows\\system32'), 'system32');
  assert.strictEqual(sanitizeName('../../../'), 'unknown');
  assert.strictEqual(sanitizeName('valid_agent-1'), 'valid_agent-1');
  assert.strictEqual(sanitizeName('agent/name'), 'name');
  assert.strictEqual(sanitizeName('session/id'), 'id');
});

test('getInboxFile restricts files inside MESH_DIR', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-inbox-');
  const file1 = getInboxFile('../../etc/passwd');
  assert.strictEqual(path.dirname(file1), path.resolve(meshDir));
  assert.strictEqual(path.basename(file1), 'passwd.json');

  const file2 = getInboxFile('../evil_agent#../evil_session');
  assert.strictEqual(path.dirname(file2), path.resolve(meshDir));
  assert.strictEqual(path.basename(file2), 'evil_agent-evil_session.json');
});

test('getChannelFile restricts files inside MESH_DIR/channels', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sec-chan-');
  const CHANNELS_DIR = path.join(meshDir, 'channels');
  const file = getChannelFile('../../secret');
  assert.strictEqual(path.dirname(file), path.resolve(CHANNELS_DIR));
  assert.strictEqual(path.basename(file), 'secret.json');
});

test('PiIntercomClient sanitizes agent name and incoming message sender name', (t) => {
  withIsolatedMeshEnv(t, 'intercom-sec-pi-');
  const client = new PiIntercomClient({ name: '../../malicious-agent' });
  assert.strictEqual(client.name, 'malicious-agent');

  const testMsg = {
    type: 'message',
    from: { name: '../../attacker' },
    message: { content: { text: 'test payload' } }
  };

  client.sendMessage = () => {};
  client.handleMessage(testMsg);

  const inbox = readInbox('malicious-agent');
  assert.strictEqual(inbox.length, 1);
  assert.strictEqual(inbox[0].from, 'pi:attacker');
  assert.strictEqual(inbox[0].message, 'test payload');
});

test('live-mesh-dashboard.html enforces CSP meta tag, external JS, zero inline onclick, and WCAG landmarks', () => {
  const htmlPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf8');

  // Strict Content-Security-Policy meta tag
  assert.match(html, /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*default-src 'self'[^"]*script-src 'self'[^"]*style-src[^"]*connect-src[^"]*"/i);

  // Externalized script, no inline script bodies
  assert.match(html, /<script\s+src="\.\/live-mesh-dashboard\.js"\s+defer><\/script>/);
  assert.doesNotMatch(html, /<script(?:\s[^>]*)?>\s*[^<\s]/i);

  // Zero inline event handlers (onclick, onerror, onload, etc.)
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);

  // Accessible tablist, labels, focus-visible, and responsive media queries
  assert.match(html, /role="tablist"/);
  assert.match(html, /<button[^>]+role="tab"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /<label[^>]+for="s-from"/);
  assert.match(html, /<label[^>]+for="s-to"/);
  assert.match(html, /<label[^>]+for="s-msg"/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media\s*\(max-width:/);
});

test('live-mesh-dashboard.js avoids innerHTML interpolation, escapes single quotes in escHtml, and allowlists statuses', () => {
  const jsPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.js');
  const js = fs.readFileSync(jsPath, 'utf8');

  // Zero innerHTML or inline onclick usage
  assert.doesNotMatch(js, /\.innerHTML\s*[+]?=/);
  assert.doesNotMatch(js, /onclick=/i);

  // Execute escHtml in a minimal sandboxed context to verify escaping behavior
  const sandbox = {
    window: { location: { search: '' } },
    document: { readyState: 'loading', addEventListener: () => {} },
    URLSearchParams
  };
  vm.runInNewContext(js, sandbox);
  assert.ok(sandbox.window.IntercomDashboard, 'IntercomDashboard helper should be exposed');

  const { escHtml, ALLOWED_STATUSES } = sandbox.window.IntercomDashboard;
  assert.strictEqual(
    escHtml(`<img src=x onerror='alert("xss")'> & test`),
    '&lt;img src=x onerror=&#39;alert(&quot;xss&quot;)&#39;&gt; &amp; test'
  );
  assert.deepStrictEqual(
    Array.from(ALLOWED_STATUSES).sort(),
    [...VALID_MESSAGE_STATUSES].sort()
  );
});

test('updateMessageStatus enforces status allowlist and rejects arbitrary XSS strings', (t) => {
  withIsolatedMeshEnv(t, 'intercom-sec-status-');
  const env = MessageEnvelope.create({
    sender: 'orchestrator',
    recipient: 'worker_sec',
    type: 'task_dispatch',
    payload: { message: 'Run audit' }
  });
  writeMessageSync('worker_sec', env);

  // Valid allowlisted statuses succeed
  for (const status of VALID_MESSAGE_STATUSES) {
    const updated = updateMessageStatus('worker_sec', env.id, status);
    assert.ok(updated);
    assert.strictEqual(updated.status, status);
  }

  // Arbitrary / XSS status strings are strictly rejected with statusCode 400
  const malicious = [
    'COMPLETED"><script>alert(1)</script>',
    'UNKNOWN_STATUS',
    'failed',
    '',
    null,
    123
  ];
  for (const badStatus of malicious) {
    assert.throws(
      () => updateMessageStatus('worker_sec', env.id, badStatus),
      (err) => err && err.statusCode === 400
    );
  }
});
