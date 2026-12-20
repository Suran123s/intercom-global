'use strict';

(function () {
  const ALLOWED_STATUSES = new Set([
    'QUEUED',
    'PROCESSING',
    'COMPLETED',
    'ACKNOWLEDGED',
    'FAILED',
    'DLQ_FAILED'
  ]);

  const TAB_ORDER = ['inbox', 'channels', 'send'];
  const SSE_BASE_DELAY_MS = 1000;
  const SSE_MAX_DELAY_MS = 30000;
  const SSE_JITTER_MS = 500;

  function resolveBaseUrl() {
    if (typeof window !== 'undefined' && typeof window.INTERCOM_API_BASE === 'string' && window.INTERCOM_API_BASE) {
      return window.INTERCOM_API_BASE.replace(/\/+$/, '');
    }
    try {
      const params = new URLSearchParams(window.location.search);
      const port = params.get('port');
      if (port && /^\d+$/.test(port)) {
        const portNum = Number(port);
        if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
          return `http://127.0.0.1:${portNum}`;
        }
      }
    } catch {}
    return 'http://127.0.0.1:4150';
  }

  const BASE = resolveBaseUrl();
  let selectedAgent = null;
  const activityLog = [];

  let eventSource = null;
  let sseReconnectTimer = null;
  let sseAttempt = 0;

  let peersController = null;
  let messagesController = null;
  let healthController = null;
  let channelsController = null;
  let dlqController = null;
  let hasLoadedMessages = false;
  let hasLoadedHealth = false;

  /**
   * Defense-in-depth HTML escaping (including single quotes).
   */
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function createEmptyState(icon, lines) {
    const wrap = createEl('div', 'empty-state');
    const iconEl = createEl('div', 'icon', icon);
    iconEl.setAttribute('aria-hidden', 'true');
    wrap.appendChild(iconEl);
    lines.forEach((line, idx) => {
      if (idx > 0) wrap.appendChild(document.createElement('br'));
      wrap.appendChild(document.createTextNode(line));
    });
    return wrap;
  }

  function createErrorState(message, hintCommand) {
    const wrap = createEl('div', 'error-state');
    wrap.setAttribute('role', 'alert');
    wrap.appendChild(createEl('div', null, message));
    if (hintCommand) {
      const small = document.createElement('small');
      small.appendChild(document.createTextNode('Is the daemon running? '));
      small.appendChild(createEl('code', null, hintCommand));
      wrap.appendChild(small);
    }
    return wrap;
  }

  function setConnBadge(stateClass, text) {
    const badge = document.getElementById('conn-badge');
    if (!badge) return;
    badge.className = `badge ${stateClass}`;
    badge.textContent = text;
  }

  function normalizeEventPayload(raw) {
    const container = raw && typeof raw === 'object' ? raw : {};
    const inner = container.payload && typeof container.payload === 'object' && !Array.isArray(container.payload)
      ? container.payload
      : container;

    const from = container.sender || inner.sender || inner.from || container.from || '?';
    let target = container.recipient || inner.recipient || inner.to || container.to || inner.channel || container.channel || '';
    if (!target && inner.targets !== undefined) {
      target = Array.isArray(inner.targets) ? inner.targets.join(', ') : String(inner.targets);
    }
    if (!target) target = '?';

    const nestedPayload = inner.payload && typeof inner.payload === 'object' ? inner.payload : null;
    const message = (nestedPayload && nestedPayload.message)
      || (typeof inner.message === 'string' ? inner.message : '')
      || (typeof container.message === 'string' ? container.message : '')
      || (inner.status ? `status=${inner.status}` : '');

    return {
      from: String(from),
      target: String(target),
      message: String(message)
    };
  }

  function normalizeInboxMessage(m) {
    const msg = m && typeof m === 'object' ? m : {};
    const from = msg.sender || msg.from || '?';
    const text = (msg.payload && typeof msg.payload === 'object' && msg.payload.message !== undefined)
      ? String(msg.payload.message)
      : String(msg.message || '');
    const read = Boolean(msg.read || (msg.metadata && msg.metadata.read));
    const status = typeof msg.status === 'string' && msg.status.trim() ? msg.status.trim() : '';
    const result = msg.result !== undefined && msg.result !== null
      ? (typeof msg.result === 'string' ? msg.result : JSON.stringify(msg.result))
      : '';
    return {
      from: String(from),
      text,
      read,
      status,
      result,
      timestamp: msg.timestamp || ''
    };
  }

  function normalizePeers(data) {
    const byName = new Map();

    const upsert = (name, patch) => {
      if (!name || typeof name !== 'string') return;
      const existing = byName.get(name) || { name, total: 0, unread: 0, online: false };
      if (patch.total !== undefined && Number.isFinite(Number(patch.total))) {
        existing.total = Number(patch.total);
      }
      if (patch.unread !== undefined && Number.isFinite(Number(patch.unread))) {
        existing.unread = Number(patch.unread);
      }
      if (patch.online) {
        existing.online = true;
      }
      byName.set(name, existing);
    };

    if (Array.isArray(data)) {
      data.forEach((item) => {
        if (typeof item === 'string') {
          upsert(item, { online: true });
        } else if (item && typeof item === 'object') {
          const name = item.name || item.agent || item.id;
          upsert(name, {
            total: item.total ?? 0,
            unread: item.unread ?? 0,
            online: Boolean(item.online)
          });
        }
      });
    } else if (data && typeof data === 'object') {
      if (Array.isArray(data.mailboxes)) {
        data.mailboxes.forEach((mb) => {
          if (mb && typeof mb === 'object' && mb.name) {
            upsert(mb.name, { total: mb.total ?? 0, unread: mb.unread ?? 0 });
          }
        });
      }
      if (Array.isArray(data.registeredAgents)) {
        data.registeredAgents.forEach((reg) => {
          if (typeof reg === 'string') {
            upsert(reg, {});
          } else if (reg && typeof reg === 'object') {
            const name = reg.agent || reg.name || reg.id;
            upsert(name, { online: reg.status === 'ONLINE' || reg.online === true });
          }
        });
      }
      if (Array.isArray(data.connectedPeers)) {
        data.connectedPeers.forEach((peer) => {
          if (typeof peer === 'string') {
            upsert(peer, { online: true });
          } else if (peer && typeof peer === 'object') {
            upsert(peer.name || peer.agent, { online: true });
          }
        });
      }
    }

    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  function scheduleSseReconnect() {
    if (sseReconnectTimer) return;
    const expDelay = Math.min(SSE_MAX_DELAY_MS, SSE_BASE_DELAY_MS * Math.pow(2, sseAttempt));
    const jitter = Math.floor(Math.random() * SSE_JITTER_MS);
    const delay = expDelay + jitter;
    sseAttempt = Math.min(sseAttempt + 1, 10);
    setConnBadge('badge-offline', `● Daemon Offline (retrying in ${Math.ceil(delay / 1000)}s)`);
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectSSE();
    }, delay);
  }

  function connectSSE() {
    if (eventSource) {
      try { eventSource.close(); } catch {}
      eventSource = null;
    }

    const es = new EventSource(`${BASE}/api/intercom/events`);
    eventSource = es;

    es.onopen = () => {
      sseAttempt = 0;
      if (sseReconnectTimer) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
      }
      setConnBadge('badge-online', '● Mesh Online');
    };

    es.onerror = () => {
      try { es.close(); } catch {}
      if (eventSource === es) {
        eventSource = null;
      }
      scheduleSseReconnect();
    };

    ['message', 'broadcast', 'channel_message', 'task_ack'].forEach((evt) => {
      es.addEventListener(evt, (e) => {
        try {
          const data = JSON.parse(e.data);
          const norm = normalizeEventPayload(data);
          addActivity(`${norm.from.toUpperCase()} → ${norm.target.toUpperCase()}: ${norm.message.slice(0, 50)}`);
        } catch {}
        refreshAll();
      });
    });
  }

  function addActivity(msg) {
    activityLog.unshift({ msg: String(msg || ''), ts: new Date().toLocaleTimeString() });
    if (activityLog.length > 30) activityLog.pop();
    renderActivity();
  }

  function renderActivity() {
    const el = document.getElementById('activity-log');
    if (!el) return;
    if (activityLog.length === 0) {
      el.replaceChildren(createEl('div', 'muted-note', 'No events yet'));
      return;
    }
    const frag = document.createDocumentFragment();
    activityLog.slice(0, 10).forEach((entry) => {
      const line = createEl('div', 'activity-line');
      line.appendChild(createEl('span', 'ts', entry.ts));
      line.appendChild(document.createTextNode(entry.msg));
      frag.appendChild(line);
    });
    el.replaceChildren(frag);
  }

  async function loadPeersDirect() {
    if (peersController) peersController.abort();
    peersController = new AbortController();
    try {
      const res = await apiFetch(`${BASE}/api/intercom/peers`, { signal: peersController.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      renderAgents(normalizePeers(payload));
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      const el = document.getElementById('agent-list');
      if (el && el.children.length === 0) {
        el.replaceChildren(createErrorState('Unable to load agents', 'intercom daemon start'));
      }
    }
  }

  function renderAgents(peers) {
    const list = Array.isArray(peers) ? peers : normalizePeers(peers);
    const el = document.getElementById('agent-list');
    const countEl = document.getElementById('agent-count');
    if (countEl) {
      countEl.textContent = `${list.length} agent${list.length !== 1 ? 's' : ''}`;
    }
    if (!el) return;

    if (list.length === 0) {
      el.replaceChildren(createEmptyState('📭', ['No agent mailboxes found.', 'Send a message to create one.']));
      return;
    }

    const frag = document.createDocumentFragment();
    list.forEach((peer) => {
      const name = String(peer.name || '');
      const unread = Number.isFinite(Number(peer.unread)) ? Number(peer.unread) : 0;
      const isSelected = name === selectedAgent;

      const btn = createEl('button', `agent-item${isSelected ? ' selected' : ''}`);
      btn.type = 'button';
      btn.dataset.agent = name;
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      const dotClass = unread > 0
        ? 'agent-dot has-unread'
        : (peer.online ? 'agent-dot is-online' : 'agent-dot');
      const dot = createEl('span', dotClass);
      dot.setAttribute('aria-hidden', 'true');

      const label = createEl('span', 'agent-name', name.toUpperCase());

      btn.appendChild(dot);
      btn.appendChild(label);

      if (unread > 0) {
        const badge = createEl('span', 'unread-badge', String(unread));
        badge.setAttribute('aria-label', `${unread} unread messages`);
        btn.appendChild(badge);
      }

      frag.appendChild(btn);
    });

    el.replaceChildren(frag);
  }

  function selectAgent(name) {
    selectedAgent = name;
    hasLoadedMessages = false;
    switchTab('inbox');

    document.querySelectorAll('.agent-item').forEach((btn) => {
      const match = btn.dataset.agent === name;
      btn.classList.toggle('selected', match);
      btn.setAttribute('aria-pressed', match ? 'true' : 'false');
    });

    const titleEl = document.getElementById('inbox-title');
    if (titleEl) titleEl.textContent = `${name.toUpperCase()}'s Inbox`;
    const clearBtn = document.getElementById('clear-btn');
    if (clearBtn) clearBtn.classList.remove('hidden');
    const readBtn = document.getElementById('read-btn');
    if (readBtn) readBtn.classList.remove('hidden');

    const sTo = document.getElementById('s-to');
    if (sTo) sTo.value = name;
    const wTo = document.getElementById('w-to');
    if (wTo) wTo.value = name;

    loadMessages(name, { showLoading: true });
  }

  async function loadMessages(agent, options = {}) {
    const el = document.getElementById('message-list');
    if (!el) return;
    if (!agent) {
      el.replaceChildren(createEmptyState('👈', ['Select an agent from the left panel']));
      return;
    }

    if (messagesController) messagesController.abort();
    messagesController = new AbortController();

    if (options.showLoading && !hasLoadedMessages) {
      const loading = createEl('div', 'muted-note');
      const spinner = createEl('span', 'spinner');
      spinner.setAttribute('aria-hidden', 'true');
      loading.appendChild(spinner);
      loading.appendChild(document.createTextNode('Loading...'));
      el.replaceChildren(loading);
    }

    try {
      const res = await apiFetch(`${BASE}/api/intercom/inbox?agent=${encodeURIComponent(agent)}`, {
        signal: messagesController.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const msgs = await res.json();
      if (agent !== selectedAgent) return;

      hasLoadedMessages = true;
      if (!Array.isArray(msgs) || msgs.length === 0) {
        el.replaceChildren(createEmptyState('📭', ['Empty inbox']));
        return;
      }

      const frag = document.createDocumentFragment();
      [...msgs].reverse().forEach((raw) => {
        const m = normalizeInboxMessage(raw);
        const card = createEl('article', `msg-card${!m.read ? ' msg-unread' : ''}`);

        const meta = createEl('div', 'msg-meta');
        const fromWrap = createEl('span', 'msg-from', `From: ${m.from.toUpperCase()}`);
        if (m.status) {
          const safeStatusClass = ALLOWED_STATUSES.has(m.status) ? ` status-${m.status}` : '';
          const statusBadge = createEl('span', `msg-status${safeStatusClass}`, m.status);
          fromWrap.appendChild(statusBadge);
        }

        const timeText = m.timestamp ? new Date(m.timestamp).toLocaleTimeString() : '';
        const timeEl = createEl('span', null, timeText);

        meta.appendChild(fromWrap);
        meta.appendChild(timeEl);
        card.appendChild(meta);

        card.appendChild(createEl('div', 'msg-text', m.text));

        if (m.result) {
          card.appendChild(createEl('div', 'msg-result', `Result: ${m.result}`));
        }

        frag.appendChild(card);
      });

      el.replaceChildren(frag);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      el.replaceChildren(createErrorState(`Error: ${err.message}`, 'intercom daemon start'));
    }
  }

  async function loadHealth(options = {}) {
    const el = document.getElementById('health-list');
    if (healthController) healthController.abort();
    healthController = new AbortController();

    if (el && options.showLoading && !hasLoadedHealth) {
      const loading = createEl('div', 'muted-note');
      const spinner = createEl('span', 'spinner');
      spinner.setAttribute('aria-hidden', 'true');
      loading.appendChild(spinner);
      loading.appendChild(document.createTextNode('Probing...'));
      el.replaceChildren(loading);
    }

    try {
      const res = await apiFetch(`${BASE}/api/intercom/doctor`, { signal: healthController.signal });
      if (res.ok) {
        const h = await res.json();
        hasLoadedHealth = true;
        renderHealth(h);
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }

    hasLoadedHealth = true;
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
    rows.forEach((r) => {
      const svc = svcs[r.key];
      const online = Boolean(svc && svc.status === 'ONLINE');

      const row = createEl('div', 'health-row');
      const indicator = createEl('span', `health-indicator ${online ? 'health-online' : 'health-offline'}`);
      indicator.setAttribute('aria-hidden', 'true');

      const label = createEl('span', 'health-label', r.label);
      row.appendChild(indicator);
      row.appendChild(label);

      if (online) {
        const ok = createEl('span', 'health-ok', '●');
        ok.setAttribute('aria-label', `${r.label} online`);
        row.appendChild(ok);
      } else {
        const fixBtn = createEl('button', 'health-action', 'Fix');
        fixBtn.type = 'button';
        fixBtn.dataset.hint = r.hint;
        fixBtn.title = r.hint;
        fixBtn.setAttribute('aria-label', `Copy remediation command for ${r.label}`);
        row.appendChild(fixBtn);
      }

      frag.appendChild(row);
    });

    el.replaceChildren(frag);
  }

  function copyHint(hint) {
    const text = String(hint || '');
    const fallbackCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const copied = document.execCommand('copy');
        ta.remove();
        return copied;
      } catch {
        return false;
      }
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text)
        .then(() => showToast(`Copied: ${text}`))
        .catch(() => {
          const ok = fallbackCopy();
          showToast(ok ? `Copied: ${text}` : `Command: ${text}`);
        });
    } else {
      const ok = fallbackCopy();
      showToast(ok ? `Copied: ${text}` : `Command: ${text}`);
    }
  }

  async function loadChannels() {
    const el = document.getElementById('channels-list');
    if (!el) return;
    if (channelsController) channelsController.abort();
    channelsController = new AbortController();

    try {
      const res = await apiFetch(`${BASE}/api/intercom/channels`, { signal: channelsController.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const channels = await res.json();

      if (!Array.isArray(channels) || channels.length === 0) {
        el.replaceChildren(createEmptyState('💬', ['No channels yet.', 'Use the Send tab to publish to a channel.']));
        return;
      }

      const chansWithMsgs = await Promise.all(channels.map(async (c) => {
        try {
          const r = await apiFetch(`${BASE}/api/intercom/channels/${encodeURIComponent(c.name)}`, {
            signal: channelsController.signal
          });
          const msgs = r.ok ? await r.json() : [];
          return { ...c, msgs: Array.isArray(msgs) ? msgs : [] };
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          return { ...c, msgs: [] };
        }
      }));

      const frag = document.createDocumentFragment();
      chansWithMsgs.forEach((c) => {
        const cleanName = String(c.name || '').replace(/^#+/, '');
        const total = Number.isFinite(Number(c.total)) ? Number(c.total) : c.msgs.length;

        const card = createEl('article', 'channel-card');
        const headerRow = createEl('div', 'channel-header-row');
        headerRow.appendChild(createEl('span', 'channel-name', `#${cleanName}`));
        headerRow.appendChild(createEl('span', 'channel-count', `${total} message${total !== 1 ? 's' : ''}`));
        card.appendChild(headerRow);

        const msgsWrap = createEl('div', 'channel-msgs');
        if (c.msgs.length === 0) {
          msgsWrap.appendChild(createEl('span', 'muted-note', 'Empty'));
        } else {
          c.msgs.slice(-5).forEach((m) => {
            const line = createEl('div', 'channel-msg-line');
            line.appendChild(createEl('span', 'channel-msg-from', String(m.from || m.sender || '?').toUpperCase()));
            const msgText = String(m.message || (m.payload && m.payload.message) || '').slice(0, 80);
            line.appendChild(document.createTextNode(`: ${msgText}`));
            msgsWrap.appendChild(line);
          });
        }
        card.appendChild(msgsWrap);
        frag.appendChild(card);
      });

      el.replaceChildren(frag);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      el.replaceChildren(createErrorState('Cannot load channels', 'intercom daemon start'));
    }
  }

  async function loadDLQ() {
    const el = document.getElementById('dlq-list');
    if (!el) return;
    if (dlqController) dlqController.abort();
    dlqController = new AbortController();

    try {
      const res = await apiFetch(`${BASE}/api/intercom/dlq`, { signal: dlqController.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dlq = await res.json();

      if (!Array.isArray(dlq) || dlq.length === 0) {
        el.replaceChildren(createEl('div', 'dlq-clean', '✓ Clean — no failed messages'));
        return;
      }

      const frag = document.createDocumentFragment();
      dlq.slice(0, 5).forEach((d) => {
        const item = createEl('div', 'dlq-item');
        const top = document.createElement('div');
        top.appendChild(createEl('span', 'dlq-target', String(d.to || d.recipient || '?').toUpperCase()));
        top.appendChild(document.createTextNode(`: ${String(d.message || '').slice(0, 60)}`));
        item.appendChild(top);

        const ts = d.enqueuedAt ? new Date(d.enqueuedAt).toLocaleTimeString() : '';
        const reason = createEl('div', 'dlq-reason', `↳ ${String(d.failureReason || 'Unknown')}${ts ? ` (${ts})` : ''}`);
        item.appendChild(reason);
        frag.appendChild(item);
      });

      if (dlq.length > 5) {
        frag.appendChild(createEl('div', 'dlq-more', `...and ${dlq.length - 5} more`));
      }

      el.replaceChildren(frag);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      el.replaceChildren(createEl('div', 'muted-note', 'DLQ unavailable'));
    }
  }

  async function clearDLQ() {
    try {
      const res = await apiFetch(`${BASE}/api/intercom/dlq/clear`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast('DLQ cleared');
      loadDLQ();
    } catch {
      showToast('Failed — daemon offline?', true);
    }
  }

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
      const res = await apiFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to, message: msg })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(`✔ Sent to ${to.toUpperCase()}`);
      document.getElementById('s-msg').value = '';
      addActivity(`Sent → ${to.toUpperCase()}: ${msg.slice(0, 40)}`);
      setTimeout(refreshAll, 300);
    } catch (e) {
      showToast(`Send failed: ${e.message}`, true);
    }
  }

  async function sendChannel() {
    const from = document.getElementById('c-from').value.trim() || 'dashboard';
    const channel = document.getElementById('c-chan').value.trim().replace(/^#+/, '');
    const msg = document.getElementById('c-msg').value.trim();
    if (!channel || !msg) {
      showToast('Fill in Channel and Message', true);
      return;
    }
    try {
      const res = await apiFetch(`${BASE}/api/intercom/channels/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, from, message: msg })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(`✔ Published to #${channel}`);
      document.getElementById('c-msg').value = '';
      setTimeout(loadChannels, 300);
    } catch (e) {
      showToast(`Failed: ${e.message}`, true);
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
      const res = await apiFetch(`${BASE}/api/intercom/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'dashboard', to, message: `[AutoWake] ${msg}` })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (autoSpawn) {
        apiFetch(`${BASE}/api/intercom/spawn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent: to })
        }).catch(() => {});
      }
      showToast(`✔ Wake signal dispatched to ${to.toUpperCase()}`);
      document.getElementById('w-msg').value = '';
      addActivity(`Wake → ${to.toUpperCase()}: ${msg.slice(0, 40)}`);
    } catch (e) {
      showToast(`Failed: ${e.message}`, true);
    }
  }

  async function clearSelectedInbox() {
    if (!selectedAgent) return;
    try {
      const res = await apiFetch(`${BASE}/api/intercom/inbox?agent=${encodeURIComponent(selectedAgent)}`, {
        method: 'DELETE'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(`✔ Cleared ${selectedAgent.toUpperCase()}'s inbox`);
      await Promise.all([loadPeersDirect(), loadMessages(selectedAgent)]);
    } catch (e) {
      showToast(`Clear failed: ${e.message}`, true);
    }
  }

  function getAuthToken() {
    if (typeof window !== 'undefined' && typeof window.INTERCOM_API_TOKEN === 'string' && window.INTERCOM_API_TOKEN) {
      return window.INTERCOM_API_TOKEN;
    }
    try {
      const stored = window.sessionStorage && window.sessionStorage.getItem('intercom_api_token');
      if (stored) return stored;
    } catch {}
    return '';
  }

  function getAuthHeaders(extra = {}) {
    const token = getAuthToken();
    const headers = { ...extra };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  function apiFetch(urlOrPath, opts = {}) {
    const url = urlOrPath.startsWith('http') ? urlOrPath : `${BASE}${urlOrPath}`;
    const hasBody = opts.body !== undefined && opts.body !== null;
    const baseHeaders = hasBody ? { 'Content-Type': 'application/json' } : {};
    return fetch(url, {
      ...opts,
      headers: getAuthHeaders({ ...baseHeaders, ...(opts.headers || {}) })
    });
  }

  async function markAllRead() {
    if (!selectedAgent) return;
    try {
      const r = await apiFetch('/api/intercom/inbox/read', {
        method: 'POST',
        body: JSON.stringify({ agent: selectedAgent })
      });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        throw new Error(e.error || r.status);
      }
      await loadMessages(selectedAgent);
      showToast(`Inbox for ${selectedAgent.toUpperCase()} marked read`);
    } catch (e) {
      showToast(`Mark read failed: ${e.message}`, true);
    }
  }

  function clearSendForm() {
    ['s-from', 's-to', 's-msg'].forEach((id) => {
      const input = document.getElementById(id);
      if (input) input.value = '';
    });
  }

  function openSendModal() {
    switchTab('send');
    const toInput = document.getElementById('s-to');
    const msgInput = document.getElementById('s-msg');
    if (toInput && !toInput.value.trim()) {
      toInput.focus();
    } else if (msgInput) {
      msgInput.focus();
    }
  }

  function switchTab(name, focusTabButton = false) {
    if (!TAB_ORDER.includes(name)) return;
    document.querySelectorAll('[role="tab"]').forEach((tabBtn) => {
      const isActive = tabBtn.dataset.tab === name;
      tabBtn.classList.toggle('active', isActive);
      tabBtn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      tabBtn.tabIndex = isActive ? 0 : -1;
      if (isActive && focusTabButton) {
        tabBtn.focus();
      }
    });

    TAB_ORDER.forEach((tabName) => {
      const panel = document.getElementById(`tab-${tabName}`);
      if (!panel) return;
      const isActive = tabName === name;
      panel.classList.toggle('active', isActive);
      panel.hidden = !isActive;
    });

    if (name === 'channels') {
      loadChannels();
    }
  }

  function refreshAll() {
    loadPeersDirect();
    if (selectedAgent) loadMessages(selectedAgent);
    loadDLQ();
    loadHealth();
  }

  function showToast(msg, isError = false) {
    const container = document.getElementById('toast-container') || document.body;
    const t = createEl('div', `toast${isError ? ' error' : ''}`, msg);
    t.setAttribute('role', isError ? 'alert' : 'status');
    container.appendChild(t);
    setTimeout(() => t.remove(), 3000);
  }

  function bindEventListeners() {
    const urlDisplay = document.getElementById('sse-url-display');
    if (urlDisplay) urlDisplay.textContent = BASE;

    const btnRefreshAll = document.getElementById('btn-refresh-all');
    if (btnRefreshAll) btnRefreshAll.addEventListener('click', refreshAll);

    const btnOpenSend = document.getElementById('btn-open-send');
    if (btnOpenSend) btnOpenSend.addEventListener('click', openSendModal);

    const btnClearInbox = document.getElementById('clear-btn');
    if (btnClearInbox) btnClearInbox.addEventListener('click', clearSelectedInbox);

    const btnReadInbox = document.getElementById('read-btn');
    if (btnReadInbox) btnReadInbox.addEventListener('click', markAllRead);

    const btnClearSend = document.getElementById('btn-clear-send');
    if (btnClearSend) btnClearSend.addEventListener('click', clearSendForm);

    const btnRefreshHealth = document.getElementById('btn-refresh-health');
    if (btnRefreshHealth) btnRefreshHealth.addEventListener('click', () => loadHealth({ showLoading: true }));

    const btnClearDlq = document.getElementById('btn-clear-dlq');
    if (btnClearDlq) btnClearDlq.addEventListener('click', clearDLQ);

    const formDirect = document.getElementById('form-direct-send');
    if (formDirect) {
      formDirect.addEventListener('submit', (e) => {
        e.preventDefault();
        sendMsg();
      });
    }

    const formChannel = document.getElementById('form-channel-send');
    if (formChannel) {
      formChannel.addEventListener('submit', (e) => {
        e.preventDefault();
        sendChannel();
      });
    }

    const formWake = document.getElementById('form-wake-agent');
    if (formWake) {
      formWake.addEventListener('submit', (e) => {
        e.preventDefault();
        wakeAgent();
      });
    }

    // Delegated agent selection
    const agentList = document.getElementById('agent-list');
    if (agentList) {
      agentList.addEventListener('click', (e) => {
        const btn = e.target.closest('button.agent-item[data-agent]');
        if (btn) selectAgent(btn.dataset.agent);
      });
    }

    // Delegated health hint copy
    const healthList = document.getElementById('health-list');
    if (healthList) {
      healthList.addEventListener('click', (e) => {
        const btn = e.target.closest('button.health-action[data-hint]');
        if (btn) copyHint(btn.dataset.hint);
      });
    }

    // Accessible tablist click + keyboard navigation
    const tabList = document.querySelector('[role="tablist"]');
    if (tabList) {
      tabList.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('[role="tab"][data-tab]');
        if (tabBtn) switchTab(tabBtn.dataset.tab);
      });

      tabList.addEventListener('keydown', (e) => {
        const current = e.target.closest('[role="tab"][data-tab]');
        if (!current) return;
        const idx = TAB_ORDER.indexOf(current.dataset.tab);
        if (idx === -1) return;

        let nextIdx = null;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = TAB_ORDER.length - 1;

        if (nextIdx !== null) {
          e.preventDefault();
          switchTab(TAB_ORDER[nextIdx], true);
        }
      });
    }
  }

  // Expose safe helpers for automated verification/tests
  window.IntercomDashboard = {
    escHtml,
    normalizePeers,
    normalizeInboxMessage,
    normalizeEventPayload,
    ALLOWED_STATUSES: Array.from(ALLOWED_STATUSES),
    openSendModal,
    switchTab,
    selectAgent
  };

  function boot() {
    bindEventListeners();
    connectSSE();
    refreshAll();
    renderActivity();
    setInterval(refreshAll, 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
