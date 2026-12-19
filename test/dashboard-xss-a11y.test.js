const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.html');
const jsPath = path.join(__dirname, '..', 'examples', 'live-mesh-dashboard.js');

const html = fs.readFileSync(htmlPath, 'utf8');
const js = fs.readFileSync(jsPath, 'utf8');

test('Dashboard HTML enforces strict Content-Security-Policy and eliminates inline onclick handlers', () => {
  // Must declare a CSP meta tag with script-src 'self' and no unsafe-inline in script-src
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'Expected <meta http-equiv="Content-Security-Policy"> in live-mesh-dashboard.html');
  const csp = cspMatch[1];
  assert.ok(/default-src\s+'self'/.test(csp), 'CSP must include default-src \'self\'');
  assert.ok(/script-src\s+'self'/.test(csp), 'CSP must include script-src \'self\'');
  const scriptSrcDirective = csp.split(';').find(d => d.trim().startsWith('script-src')) || '';
  assert.ok(!scriptSrcDirective.includes('unsafe-inline'), 'script-src must not allow unsafe-inline');

  // Zero inline event handler attributes (onclick=, onerror=, onload=, etc.)
  assert.strictEqual(/\son[a-z]+\s*=/i.test(html), false, 'HTML must not contain inline event handlers such as onclick=');

  // Zero innerHTML sinks in HTML or JS
  assert.strictEqual(/\.innerHTML\s*[+=]?/.test(html), false, 'HTML must not use innerHTML');
  assert.strictEqual(/\.innerHTML\s*[+=]?/.test(js), false, 'JS must not use innerHTML');
});

test('Dashboard HTML exposes semantic ARIA tablist and button tabs with keyboard navigation', () => {
  assert.ok(/<div[^>]*role=["']tablist["'][^>]*>/i.test(html), 'Expected <div role="tablist"> container');

  const tabButtons = html.match(/<button[^>]*role=["']tab["'][^>]*>/gi) || [];
  assert.strictEqual(tabButtons.length, 3, 'Expected 3 semantic <button role="tab"> elements');

  // Verify aria-selected and tabindex attributes on tab buttons
  assert.ok(tabButtons.some(b => /aria-selected=["']true["']/.test(b) && /tabindex=["']0["']/.test(b)));
  assert.ok(tabButtons.some(b => /aria-selected=["']false["']/.test(b) && /tabindex=["']-1["']/.test(b)));

  // Verify corresponding tabpanels exist
  const tabPanels = html.match(/role=["']tabpanel["']/gi) || [];
  assert.strictEqual(tabPanels.length, 3, 'Expected 3 role="tabpanel" elements');

  // Verify keyboard navigation supports ArrowLeft, ArrowRight, Home, and End
  assert.ok(js.includes("'ArrowLeft'"), 'Expected ArrowLeft keyboard navigation');
  assert.ok(js.includes("'ArrowRight'"), 'Expected ArrowRight keyboard navigation');
  assert.ok(js.includes("'Home'"), 'Expected Home keyboard navigation');
  assert.ok(js.includes("'End'"), 'Expected End keyboard navigation');
});

test('Dashboard JS renders malicious peer names and status tokens as inert DOM text without XSS', () => {
  // Lightweight DOM harness to exercise renderAgents and renderMessageCards directly
  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      textContent: '',
      dataset: {},
      attributes: {},
      children: [],
      classList: {
        add(cls) {
          const parts = node.className ? node.className.split(/\s+/).filter(Boolean) : [];
          if (!parts.includes(cls)) parts.push(cls);
          node.className = parts.join(' ');
        },
        toggle(cls, force) {
          const parts = node.className ? node.className.split(/\s+/).filter(Boolean) : [];
          const has = parts.includes(cls);
          const shouldAdd = force !== undefined ? Boolean(force) : !has;
          if (shouldAdd && !has) parts.push(cls);
          if (!shouldAdd && has) parts.splice(parts.indexOf(cls), 1);
          node.className = parts.join(' ');
        }
      },
      setAttribute(k, v) { node.attributes[k] = String(v); },
      appendChild(child) {
        if (child && child.tagName === '#FRAGMENT') {
          node.children.push(...child.children);
        } else {
          node.children.push(child);
        }
        return child;
      },
      replaceChildren(...nodes) {
        node.children = [];
        for (const n of nodes) node.appendChild(n);
      }
    };
    return node;
  }

  const agentListEl = makeNode('div');
  const agentCountEl = makeNode('span');
  const prevDoc = global.document;
  global.document = {
    readyState: 'complete',
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text) }),
    createDocumentFragment: () => makeNode('#FRAGMENT'),
    getElementById: (id) => {
      if (id === 'agent-list') return agentListEl;
      if (id === 'agent-count') return agentCountEl;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  try {
    // Require dashboard module cleanly without booting SSE
    delete require.cache[require.resolve(jsPath)];
    // Temporarily suppress boot by setting readyState to 'loading' so DOMContentLoaded does not fire
    global.document.readyState = 'loading';
    const dash = require(jsPath);

    // 1. Malicious peer name payload
    const xssPeerName = "');alert(1);//<img src=x onerror=alert(1)>";
    dash.renderAgents([{ name: xssPeerName, total: 1, unread: 1 }]);

    assert.strictEqual(agentListEl.children.length, 1);
    const peerBtn = agentListEl.children[0];
    assert.strictEqual(peerBtn.tagName, 'BUTTON');
    assert.strictEqual(peerBtn.dataset.agent, xssPeerName);
    assert.strictEqual(peerBtn.attributes.onclick, undefined);
    const nameSpan = peerBtn.children.find(c => c.className === 'agent-name');
    assert.ok(nameSpan);
    assert.strictEqual(nameSpan.textContent, xssPeerName.toUpperCase());

    // 2. Status class allowlist validation
    assert.strictEqual(dash.getSafeStatusClass('pending'), 'status-pending');
    assert.strictEqual(dash.getSafeStatusClass('delivered'), 'status-delivered');
    assert.strictEqual(dash.getSafeStatusClass('read'), 'status-read');
    assert.strictEqual(dash.getSafeStatusClass('failed'), 'status-failed');
    assert.strictEqual(dash.getSafeStatusClass('"><img src=x onerror=alert(1)>'), null);

    const frag = dash.renderMessageCards([
      {
        from: 'attacker',
        message: '<script>alert(1)</script>',
        status: '"><img src=x onerror=alert(1)>',
        read: false
      }
    ]);
    assert.strictEqual(frag.children.length, 1);
    const card = frag.children[0];
    const meta = card.children[0];
    const fromSpan = meta.children[0];
    const statusSpan = fromSpan.children.find(c => c.className && c.className.includes('msg-status'));
    assert.ok(statusSpan);
    // Must NOT contain any injected status-* class
    assert.strictEqual(statusSpan.className, 'msg-status');
    assert.strictEqual(statusSpan.textContent, '"><img src=x onerror=alert(1)>');
  } finally {
    global.document = prevDoc;
  }
});
