// examples/live-mesh-dashboard.js - Hardened Live Mesh Dashboard Client (Zero innerHTML, Strict CSP)
'use strict';

const ALLOWED_STATUS_CLASSES = new Set([
  'pending',
  'delivered',
  'read',
  'failed',
  'completed',
  'processing',
  'queued'
]);

function resolveBaseUrl() {
  const fallback = 'http://127.0.0.1:4150';
  if (typeof window === 'undefined' || !window.location) return fallback;
  try {
    const params = new URLSearchParams(window.location.search || '');
    const custom = params.get('base');
    if (custom) {
      const parsed = new URL(custom);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
      ) {
        return parsed.origin;
      }
    }
  } catch {}
  return fallback;
}

const BASE = resolveBaseUrl();
let selectedAgent = null;
const activityLog = [];

function getSafeStatusClass(status) {
  if (typeof status !== 'string') return null;
  const normalized = status.trim().toLowerCase();
  return ALLOWED_STATUS_CLASSES.has(normalized) ? `status-${normalized}` : null;
}

function createEmptyState(iconText, messageLines, codeHint) {
  const wrapper = document.createElement('div');
  wrapper.className = 'empty-state';

  const icon = document.createElement('div');
  icon.className = 'icon';
  icon.textContent = iconText;
  wrapper.appendChild(icon);

  const lines = Array.isArray(messageLines) ? messageLines : [messageLines];
  lines.forEach((line, idx) => {
    if (idx > 0) wrapper.appendChild(document.createElement('br'));
    wrapper.appendChild(document.createTextNode(String(line)));
  });

  if (codeHint) {
    wrapper.appendChild(document.createElement('br'));
    const small = document.createElement('small');
    small.appendChild(document.createTextNode(codeHint.prefix || ''));
    const code = document.createElement('code');
    code.textContent = codeHint.code || '';
    small.appendChild(code);
    wrapper.appendChild(small);
  }

  return wrapper;
}

function createLoadingNote(text, className = 'loading-note') {
  const div = document.createElement('div');
  div.className = className;
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  div.appendChild(spinner);
  div.appendChild(document.createTextNode(text));
  return div;
}

function normalizePeersPayload(data) {
  if (Array.isArray(data)) {
    return data.map(p => ({
      name: String(p && p.name ? p.name : p),
      total: Number(p && p.total) || 0,
      unread: Number(p && p.unread) || 0
    }));
  }
  if (data && Array.isArray(data.peers)) {
    return data.peers.map(p => ({
      name: String(p && p.name ? p.name : p),
      total: Number(p && p.total) || 0,
      unread: Number(p && p.unread) || 0
    }));
  }
  const map = new Map();
  if (data && Array.isArray(data.connectedPeers)) {
    for (const name of data.connectedPeers) {
      const key = String(name);
      if (!map.has(key)) map.set(key, { name: key, total: 0, unread: 0 });
    }
  }
  if (data && Array.isArray(data.registeredAgents)) {
    for (const agent of data.registeredAgents) {
      const key = agent && agent.name ? String(agent.name) : null;
      if (key && !map.has(key)) map.set(key, { name: key, total: 0, unread: 0 });
    }
  }
  return Array.from(map.values());
}

// SSE connection
function connectSSE() {
  const urlDisplay = document.getElementById('sse-url-display');
  if (urlDisplay) urlDisplay.textContent = BASE;

  const es = new EventSource(`${BASE}/api/intercom/events?agent=dashboard`);
  es.onopen = () => {
    const badge = document.getElementById('conn-badge');
    if (badge) {
      badge.className = 'badge badge-online';
      badge.textContent = '● Mesh Online';
    }
  };
  es.onerror = () => {
    const badge = document.getElementById('conn-badge');
    if (badge) {
      badge.className = 'badge badge-offline';
      badge.textContent = '● Daemon Offline';
    }
  };
  ['message', 'broadcast', 'channel_message', 'task_ack'].forEach(evt => {
    es.addEventListener(evt, e => {
      try {
        const data = JSON.parse(e.data);
        const p = data.payload || data;
        const from = String(p.from || p.sender || '?').toUpperCase();
        const to = String(p.to || p.recipient || p.channel || '?').toUpperCase();
        const text = String(p.message || (p.payload && p.payload.message) || '').slice(0, 50);
        addActivity(`${from} → ${to}: ${text}`);
      } catch {}
      refreshAll();
    });
  });
}

function addActivity(msg) {
  activityLog.unshift({ msg: String(msg), ts: new Date().toLocaleTimeString() });
  if (activityLog.length > 30) activityLog.pop();
  renderActivity();
}

function renderActivity() {
  const el = document.getElementById('activity-log');
  if (!el) return;
  if (activityLog.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted-note';
    empty.textContent = 'No events yet';
    el.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const a of activityLog.slice(0, 10)) {
    const line = document.createElement('div');
    line.className = 'activity-line';
    const ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = a.ts;
    line.appendChild(ts);
    line.appendChild(document.createTextNode(a.msg));
    frag.appendChild(line);
  }
  el.replaceChildren(frag);
}

// Agents
async function loadPeersDirect() {
  try {
    const res = await fetch(`${BASE}/api/intercom/peers`);
    if (res.ok) {
      const data = await res.json();
      renderAgents(normalizePeersPayload(data));
      return;
    }
  } catch {}
  renderAgents([
    { name: 'opencode', total: 0, unread: 0 },
    { name: 'hermes', total: 0, unread: 0 }
  ]);
}

function renderAgents(peers) {
  const el = document.getElementById('agent-list');
  const countEl = document.getElementById('agent-count');
  const list = Array.isArray(peers) ? peers : [];
  if (countEl) {
    countEl.textContent = `${list.length} agent${list.length !== 1 ? 's' : ''}`;
  }
  if (!el) return;

  if (list.length === 0) {
    el.replaceChildren(
      createEmptyState('📭', ['No agent mailboxes found.', 'Send a message to create one.'])
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const p of list) {
    const name = String(p && p.name ? p.name : '');
    const unread = Number(p && p.unread) || 0;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'agent-item' + (name === selectedAgent ? ' selected' : '');
    btn.dataset.agent = name;

    const dot = document.createElement('span');
    dot.className = 'agent-dot' + (unread > 0 ? ' has-unread' : '');
    dot.setAttribute('aria-hidden', 'true');
    btn.appendChild(dot);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'agent-name';
    nameSpan.textContent = name.toUpperCase();
    btn.appendChild(nameSpan);

    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = String(unread);
      btn.appendChild(badge);
    }

    frag.appendChild(btn);
  }
  el.replaceChildren(frag);
}

function selectAgent(name) {
  selectedAgent = String(name);
  switchTab('inbox');
  document.querySelectorAll('.agent-item').forEach(el => {
    el.classList.toggle('selected', el.dataset.agent === selectedAgent);
  });
  const titleEl = document.getElementById('inbox-title');
  if (titleEl) titleEl.textContent = `${selectedAgent.toUpperCase()}'s Inbox`;
  const clearBtn = document.getElementById('clear-btn');
  const readBtn = document.getElementById('read-btn');
  if (clearBtn) clearBtn.style.display = '';
  if (readBtn) readBtn.style.display = '';
  const sTo = document.getElementById('s-to');
  const wTo = document.getElementById('w-to');
  if (sTo) sTo.value = selectedAgent;
  if (wTo) wTo.value = selectedAgent;
  loadMessages(selectedAgent);
}

function renderMessageCards(msgs) {
  const frag = document.createDocumentFragment();
  for (const m of [...msgs].reverse()) {
    const card = document.createElement('div');
    card.className = 'msg-card' + (!m.read ? ' msg-unread' : '');

    const meta = document.createElement('div');
    meta.className = 'msg-meta';

    const fromSpan = document.createElement('span');
    fromSpan.className = 'msg-from';
    const sender = String(m.from || m.sender || '?').toUpperCase();
    fromSpan.appendChild(document.createTextNode(`From: ${sender}`));

    if (m.status) {
      const statusSpan = document.createElement('span');
      statusSpan.className = 'msg-status';
      const safeStatusClass = getSafeStatusClass(m.status);
      if (safeStatusClass) {
        statusSpan.classList.add(safeStatusClass);
      }
      statusSpan.textContent = String(m.status);
      fromSpan.appendChild(statusSpan);
    }

    const tsSpan = document.createElement('span');
    tsSpan.textContent = m.timestamp ? new Date(m.timestamp).toLocaleTimeString() : '';

    meta.appendChild(fromSpan);
    meta.appendChild(tsSpan);
    card.appendChild(meta);

    const textDiv = document.createElement('div');
    textDiv.className = 'msg-text';
    textDiv.textContent = String(m.message || (m.payload && m.payload.message) || '');
    card.appendChild(textDiv);

    if (m.result) {
      const resultDiv = document.createElement('div');
      resultDiv.className = 'msg-result';
      resultDiv.textContent = `Result: ${String(m.result)}`;
      card.appendChild(resultDiv);
    }

    frag.appendChild(card);
  }
  return frag;
}

async function loadMessages(agent) {
  const el = document.getElementById('message-list');
  if (!el) return;
  if (!agent) {
    el.replaceChildren(createEmptyState('👈', 'Select an agent'));
    return;
  }
  el.replaceChildren(createLoadingNote('Loading...'));
  try {
    const res = await fetch(`${BASE}/api/intercom/inbox?agent=${encodeURIComponent(agent)}`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const msgs = await res.json();
    if (!Array.isArray(msgs) || msgs.length === 0) {
      el.replaceChildren(createEmptyState('📭', 'Empty inbox'));
      return;
    }
    el.replaceChildren(renderMessageCards(msgs));
  } catch (e) {
    el.replaceChildren(
      createEmptyState('🔴', `Error: ${e.message}`, {
        prefix: 'Is the daemon running? ',
        code: 'intercom daemon start'
      })
    );
  }
}

// Health
async function loadHealth() {
  const el = document.getElementById('health-list');
  if (el) el.replaceChildren(createLoadingNote('Probing...', 'muted-note'));
  try {
    const res = await fetch(`${BASE}/api/intercom/doctor`);
    if (res.ok) {
      const h = await res.json();
      renderHealth(h);
      return;
    }
  } catch {}
  renderHealth(null);
}

function renderHealth(h) {
  const el = document.getElementById('health-list');
  if (!el) return;
  const svcs = h && h.services ? h.services : {};
  const rows = [
    { key: 'piBroker', label: 'Pi Broker', hint: 'pi-intercom extension' },
    { key: 'opencodeApi', label: 'OpenCode :4096', hint: 'opencode serve --port 4096' },
    { key: 'hermesGateway', label: 'Hermes :8000', hint: 'hermes gateway' },
    { key: 'intercomDaemon', label: 'Daemon :4150', hint: 'intercom daemon start' }
  ];
  const frag = document.createDocumentFragment();
  for (const r of rows) {
    const svc = svcs[r.key];
    const online = Boolean(svc && svc.status === 'ONLINE');

    const row = document.createElement('div');
    row.className = 'health-row';

    const indicator = document.createElement('div');
    indicator.className = 'health-indicator ' + (online ? 'health-online' : 'health-offline');
    row.appendChild(indicator);

    const label = document.createElement('span');
    label.className = 'health-label';
    label.textContent = r.label;
    row.appendChild(label);

    if (!online) {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'health-action';
      actionBtn.title = r.hint;
      actionBtn.dataset.hint = r.hint;
      actionBtn.textContent = 'Fix';
      row.appendChild(actionBtn);
    } else {
      const okDot = document.createElement('span');
      okDot.className = 'health-ok-dot';
      okDot.textContent = '●';
      row.appendChild(okDot);
    }

    frag.appendChild(row);
  }
  el.replaceChildren(frag);
}

function copyHint(hint) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(hint).catch(() => {});
  }
  showToast('Copied: ' + hint);
}

// Channels
async function loadChannels() {
  const el = document.getElementById('channels-list');
  if (!el) return;
  try {
    const res = await fetch(`${BASE}/api/intercom/channels`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const channels = await res.json();
    if (!Array.isArray(channels) || channels.length === 0) {
      el.replaceChildren(
        createEmptyState('💬', ['No channels yet.', 'Use the Send tab to publish to a channel.'])
      );
      return;
    }
    const chansWithMsgs = await Promise.all(
      channels.map(async c => {
        try {
          const r = await fetch(`${BASE}/api/intercom/channels/${encodeURIComponent(c.name)}`);
          const msgs = r.ok ? await r.json() : [];
          return { ...c, msgs: Array.isArray(msgs) ? msgs : [] };
        } catch {
          return { ...c, msgs: [] };
        }
      })
    );

    const frag = document.createDocumentFragment();
    for (const c of chansWithMsgs) {
      const card = document.createElement('div');
      card.className = 'channel-card';

      const headerRow = document.createElement('div');
      headerRow.className = 'channel-header-row';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'channel-name';
      const rawName = String(c.name || '');
      nameSpan.textContent = rawName.startsWith('#') ? rawName : `#${rawName}`;
      headerRow.appendChild(nameSpan);

      const countSpan = document.createElement('span');
      countSpan.className = 'channel-count';
      countSpan.textContent = `${Number(c.total) || 0} messages`;
      headerRow.appendChild(countSpan);

      card.appendChild(headerRow);

      const msgsDiv = document.createElement('div');
      msgsDiv.className = 'channel-msgs';
      if (c.msgs.length === 0) {
        const emptySpan = document.createElement('span');
        emptySpan.className = 'muted-note';
        emptySpan.textContent = 'Empty';
        msgsDiv.appendChild(emptySpan);
      } else {
        for (const m of c.msgs.slice(-5)) {
          const line = document.createElement('div');
          line.className = 'channel-msg-line';

          const fromSpan = document.createElement('span');
          fromSpan.className = 'channel-msg-from';
          fromSpan.textContent = String(m.from || '?').toUpperCase();
          line.appendChild(fromSpan);
          line.appendChild(document.createTextNode(`: ${String(m.message || '').slice(0, 80)}`));
          msgsDiv.appendChild(line);
        }
      }

      card.appendChild(msgsDiv);
      frag.appendChild(card);
    }
    el.replaceChildren(frag);
  } catch {
    el.replaceChildren(
      createEmptyState('🔴', 'Cannot load channels', {
        prefix: 'Start daemon: ',
        code: 'intercom daemon start'
      })
    );
  }
}

// DLQ
async function loadDLQ() {
  const el = document.getElementById('dlq-list');
  if (!el) return;
  try {
    const res = await fetch(`${BASE}/api/intercom/dlq`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const dlq = await res.json();
    if (!Array.isArray(dlq) || dlq.length === 0) {
      const clean = document.createElement('div');
      clean.className = 'dlq-clean';
      clean.textContent = '✓ Clean — no failed messages';
      el.replaceChildren(clean);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const d of dlq.slice(0, 5)) {
      const item = document.createElement('div');
      item.className = 'dlq-item';

      const head = document.createElement('div');
      const target = document.createElement('span');
      target.className = 'dlq-target';
      target.textContent = String(d.to || '?').toUpperCase();
      head.appendChild(target);
      head.appendChild(document.createTextNode(`: ${String(d.message || '').slice(0, 60)}`));
      item.appendChild(head);

      const reason = document.createElement('div');
      reason.className = 'dlq-reason';
      const ts = d.enqueuedAt ? new Date(d.enqueuedAt).toLocaleTimeString() : '';
      reason.textContent = `↳ ${String(d.failureReason || 'Unknown')} (${ts})`;
      item.appendChild(reason);

      frag.appendChild(item);
    }
    if (dlq.length > 5) {
      const more = document.createElement('div');
      more.className = 'dlq-more';
      more.textContent = `...and ${dlq.length - 5} more`;
      frag.appendChild(more);
    }
    el.replaceChildren(frag);
  } catch {
    const unavailable = document.createElement('div');
    unavailable.className = 'muted-note';
    unavailable.textContent = 'DLQ unavailable';
    el.replaceChildren(unavailable);
  }
}

async function clearDLQ() {
  try {
    const res = await fetch(`${BASE}/api/intercom/dlq/clear`, { method: 'POST' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    showToast('DLQ cleared');
    loadDLQ();
  } catch {
    showToast('Failed — daemon offline?', true);
  }
}

// Send
async function sendMsg() {
  const from = document.getElementById('s-from').value.trim() || 'dashboard';
  const to = document.getElementById('s-to').value.trim();
  const msg = document.getElementById('s-msg').value.trim();
  if (!to || !msg) {
    showToast('Fill in To and Message fields', true);
    return;
  }
  try {
    const isBroadcast = to.includes(',') || to === 'all';
    const url = isBroadcast ? `${BASE}/api/intercom/broadcast` : `${BASE}/api/intercom/send`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, message: msg })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    showToast(`✔ Sent to ${to.toUpperCase()}`);
    document.getElementById('s-msg').value = '';
    addActivity(`Sent → ${to.toUpperCase()}: ${msg.slice(0, 40)}`);
    setTimeout(refreshAll, 400);
  } catch (e) {
    showToast('Send failed: ' + e.message, true);
  }
}

async function sendChannel() {
  const from = document.getElementById('c-from').value.trim() || 'dashboard';
  const channel = document.getElementById('c-chan').value.trim().replace(/^#/, '');
  const msg = document.getElementById('c-msg').value.trim();
  if (!channel || !msg) {
    showToast('Fill in Channel and Message', true);
    return;
  }
  try {
    const res = await fetch(`${BASE}/api/intercom/channels/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, from, message: msg })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    showToast(`✔ Published to #${channel}`);
    document.getElementById('c-msg').value = '';
    setTimeout(loadChannels, 400);
  } catch (e) {
    showToast('Failed: ' + e.message, true);
  }
}

async function wakeAgent() {
  const to = document.getElementById('w-to').value.trim();
  const msg = document.getElementById('w-msg').value.trim();
  const autoSpawn = document.getElementById('w-autospawn').checked;
  if (!to || !msg) {
    showToast('Fill in Target and Task', true);
    return;
  }
  try {
    const res = await fetch(`${BASE}/api/intercom/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'dashboard', to, message: `[AutoWake] ${msg}` })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (autoSpawn) {
      fetch(`${BASE}/api/intercom/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: to })
      }).catch(() => {});
    }
    showToast(`✔ Wake signal dispatched to ${to.toUpperCase()}`);
    document.getElementById('w-msg').value = '';
    addActivity(`Wake → ${to.toUpperCase()}: ${msg.slice(0, 40)}`);
  } catch (e) {
    showToast('Failed: ' + e.message, true);
  }
}

async function clearSelectedInbox() {
  if (!selectedAgent) return;
  try {
    const res = await fetch(`${BASE}/api/intercom/send`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: selectedAgent })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    showToast(`Cleared inbox for ${selectedAgent.toUpperCase()}`);
    await loadMessages(selectedAgent);
    await loadPeersDirect();
  } catch (e) {
    showToast(`Failed to clear inbox: ${e.message}`, true);
  }
}

async function markAllRead() {
  if (!selectedAgent) return;
  try {
    const res = await fetch(`${BASE}/api/intercom/inbox?agent=${encodeURIComponent(selectedAgent)}&markRead=true`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    await loadMessages(selectedAgent);
    await loadPeersDirect();
    showToast(`Marked ${selectedAgent.toUpperCase()}'s inbox as read`);
  } catch (e) {
    showToast(`Failed to mark read: ${e.message}`, true);
  }
}

function clearSendForm() {
  ['s-from', 's-to', 's-msg'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
}

function openSendModal() {
  switchTab('send');
  const toInput = document.getElementById('s-to');
  if (toInput) toInput.focus();
}

function switchTab(name, { focusTab = false } = {}) {
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  tabs.forEach(tab => {
    const isActive = tab.dataset.tab === name;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    tab.tabIndex = isActive ? 0 : -1;
    if (isActive && focusTab) {
      tab.focus();
    }
  });

  document.querySelectorAll('[role="tabpanel"]').forEach(panel => {
    const isActive = panel.id === `tab-${name}`;
    panel.classList.toggle('active', isActive);
    panel.hidden = !isActive;
  });

  if (name === 'channels') loadChannels();
}

function handleTabKeydown(event) {
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  if (tabs.length === 0) return;
  const currentIndex = tabs.indexOf(event.target.closest('[role="tab"]'));
  if (currentIndex === -1) return;

  let nextIndex = null;
  if (event.key === 'ArrowRight') {
    nextIndex = (currentIndex + 1) % tabs.length;
  } else if (event.key === 'ArrowLeft') {
    nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  } else if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = tabs.length - 1;
  }

  if (nextIndex !== null) {
    event.preventDefault();
    const targetTab = tabs[nextIndex];
    if (targetTab && targetTab.dataset.tab) {
      switchTab(targetTab.dataset.tab, { focusTab: true });
    }
  }
}

function refreshAll() {
  loadPeersDirect();
  if (selectedAgent) loadMessages(selectedAgent);
  loadDLQ();
  loadHealth();
}

function showToast(msg, isError = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isError ? ' error' : '');
  t.textContent = String(msg);
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

function bindEvents() {
  const agentListEl = document.getElementById('agent-list');
  if (agentListEl) {
    agentListEl.addEventListener('click', event => {
      const item = event.target.closest('.agent-item');
      if (item && item.dataset.agent !== undefined) {
        selectAgent(item.dataset.agent);
      }
    });
  }

  const healthListEl = document.getElementById('health-list');
  if (healthListEl) {
    healthListEl.addEventListener('click', event => {
      const btn = event.target.closest('.health-action');
      if (btn && btn.dataset.hint) {
        copyHint(btn.dataset.hint);
      }
    });
  }

  const tablistEl = document.querySelector('[role="tablist"]');
  if (tablistEl) {
    tablistEl.addEventListener('click', event => {
      const tab = event.target.closest('[role="tab"]');
      if (tab && tab.dataset.tab) {
        switchTab(tab.dataset.tab);
      }
    });
    tablistEl.addEventListener('keydown', handleTabKeydown);
  }

  const clickBindings = [
    ['btn-refresh-all', refreshAll],
    ['btn-open-send', openSendModal],
    ['clear-btn', clearSelectedInbox],
    ['read-btn', markAllRead],
    ['btn-clear-send', clearSendForm],
    ['btn-send-msg', sendMsg],
    ['btn-send-channel', sendChannel],
    ['btn-wake-agent', wakeAgent],
    ['btn-load-health', loadHealth],
    ['btn-clear-dlq', clearDLQ]
  ];
  for (const [id, handler] of clickBindings) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', handler);
  }
}

function bootDashboard() {
  bindEvents();
  connectSSE();
  refreshAll();
  renderActivity();
  setInterval(refreshAll, 10000);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootDashboard);
  } else {
    bootDashboard();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ALLOWED_STATUS_CLASSES,
    getSafeStatusClass,
    normalizePeersPayload,
    renderAgents,
    renderMessageCards,
    switchTab,
    handleTabKeydown
  };
}
