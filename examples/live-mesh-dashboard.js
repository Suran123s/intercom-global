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
  let activeTab = 'inbox';
  const activityLog = [];

  let sseController = null;
  let sseReconnectTimer = null;
  let sseAttempt = 0;
  let sseConnectionId = 0;
  let sseAuthRequired = false;
  let sseScopeRestricted = false;

  let peersController = null;
  let messagesController = null;
  let healthController = null;
  let channelsController = null;
  let dlqController = null;
  let hasLoadedPeers = false;
  let hasLoadedMessages = false;
  let hasLoadedHealth = false;

  const lastRenderSnapshots = {
    agents: null,
    messages: null,
    channels: null,
    health: null,
    dlq: null
  };
  let lastHealthStates = null;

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

  async function createApiError(res) {
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0;
    let message = '';
    if (res && typeof res.json === 'function') {
      try {
        const body = await res.json();
        if (body && typeof body.error === 'string' && body.error.trim()) {
          message = body.error.trim();
        }
      } catch {}
    }
    if (!message) {
      message = status === 403 ? 'HTTP 403 Forbidden' : `HTTP ${status || 'Error'}`;
    }
    const err = new Error(message);
    err.status = status;
    return err;
  }

  function setConnBadge(stateClass, text) {
    const badge = document.getElementById('conn-badge');
    if (!badge) return;
    badge.className = `badge ${stateClass}`;
    badge.textContent = text;
  }

  function announceStatus(message) {
    const el = document.getElementById('sr-status');
    if (!el) return;
    const text = String(message || '').trim();
    if (!text) return;
    if (el.textContent === text) {
      el.textContent = '';
    }
    el.textContent = text;
  }

  function setTokenToggleAttention(needsAuth) {
    const toggleBtn = document.getElementById('btn-token-toggle');
    if (!toggleBtn) return;
    toggleBtn.classList.toggle('btn-auth-needed', Boolean(needsAuth));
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

  function parseRetryAfterMs(headerValue) {
    if (headerValue == null) return null;
    const raw = String(headerValue).trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      return Math.max(1000, Number(raw) * 1000);
    }
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      return Math.max(1000, parsedDate - Date.now());
    }
    return null;
  }

  function createSseParser(onEvent) {
    let buffer = '';
    let eventName = '';
    let dataLines = [];

    function dispatchFrame() {
      if (dataLines.length === 0) {
        eventName = '';
        return;
      }
      const evt = {
        event: eventName || 'message',
        data: dataLines.join('\n')
      };
      eventName = '';
      dataLines = [];
      if (typeof onEvent === 'function') {
        onEvent(evt);
      }
    }

    function processLine(line) {
      if (line === '') {
        dispatchFrame();
        return;
      }
      if (line.startsWith(':')) {
        return;
      }
      const colonIdx = line.indexOf(':');
      let field;
      let value;
      if (colonIdx === -1) {
        field = line;
        value = '';
      } else {
        field = line.slice(0, colonIdx);
        value = line.slice(colonIdx + 1);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }
      }
      if (field === 'event') {
        eventName = value;
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }

    function feed(chunk, isFinal = false) {
      if (chunk) {
        buffer += String(chunk);
      }
      let i = 0;
      let lineStart = 0;
      while (i < buffer.length) {
        const ch = buffer.charCodeAt(i);
        if (ch === 13) {
          if (i + 1 < buffer.length) {
            processLine(buffer.slice(lineStart, i));
            i += buffer.charCodeAt(i + 1) === 10 ? 2 : 1;
            lineStart = i;
            continue;
          }
          if (isFinal) {
            processLine(buffer.slice(lineStart, i));
            i += 1;
            lineStart = i;
            continue;
          }
          break;
        }
        if (ch === 10) {
          processLine(buffer.slice(lineStart, i));
          i += 1;
          lineStart = i;
          continue;
        }
        i += 1;
      }
      buffer = buffer.slice(lineStart);
      if (isFinal) {
        if (buffer.length > 0) {
          processLine(buffer);
          buffer = '';
        }
        dispatchFrame();
      }
    }

    return {
      feed: (chunk) => feed(chunk, false),
      flush: () => feed('', true)
    };
  }

  function clearSseReconnectTimer() {
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
  }

  function abortPanelControllers(excludeController = null) {
    if (peersController && peersController !== excludeController) {
      try { peersController.abort(); } catch {}
      peersController = null;
    }
    if (messagesController && messagesController !== excludeController) {
      try { messagesController.abort(); } catch {}
      messagesController = null;
    }
    if (healthController && healthController !== excludeController) {
      try { healthController.abort(); } catch {}
      healthController = null;
    }
    if (channelsController && channelsController !== excludeController) {
      try { channelsController.abort(); } catch {}
      channelsController = null;
    }
    if (dlqController && dlqController !== excludeController) {
      try { dlqController.abort(); } catch {}
      dlqController = null;
    }
  }

  function renderPeersAuthRequired() {
    hasLoadedPeers = false;
    const countEl = document.getElementById('agent-count');
    if (countEl && countEl.textContent !== '0 agents') {
      countEl.textContent = '0 agents';
    }
    const el = document.getElementById('agent-list');
    if (!el) return;
    if (lastRenderSnapshots.agents === '__AUTH_REQUIRED__') return;
    lastRenderSnapshots.agents = '__AUTH_REQUIRED__';
    el.replaceChildren(createErrorState('Authentication required — enter Bearer token to load agents'));
  }

  function renderDlqAuthRequired() {
    const el = document.getElementById('dlq-list');
    if (!el) return;
    if (lastRenderSnapshots.dlq === '__AUTH_REQUIRED__') return;
    lastRenderSnapshots.dlq = '__AUTH_REQUIRED__';
    el.replaceChildren(createEl('div', 'muted-note', 'Authentication required — enter Bearer token to inspect DLQ.'));
  }

  function renderChannelsAuthRequired() {
    const el = document.getElementById('channels-list');
    if (!el) return;
    if (lastRenderSnapshots.channels === '__AUTH_REQUIRED__') return;
    lastRenderSnapshots.channels = '__AUTH_REQUIRED__';
    el.replaceChildren(createErrorState('Authentication required — enter Bearer token to load channels'));
  }

  function renderMessagesAuthRequired() {
    if (!selectedAgent) return;
    const el = document.getElementById('message-list');
    if (!el) return;
    if (lastRenderSnapshots.messages === '__AUTH_REQUIRED__') return;
    lastRenderSnapshots.messages = '__AUTH_REQUIRED__';
    el.replaceChildren(createErrorState('Authentication required — enter Bearer token to load messages'));
  }

  function enterAuthRequiredState(announcement = null, excludeController = null) {
    const wasAuthRequired = sseAuthRequired;
    sseAuthRequired = true;
    sseScopeRestricted = false;
    clearSseReconnectTimer();
    setConnBadge('badge-warn', '● Auth Required');
    setTokenToggleAttention(true);
    abortPanelControllers(excludeController);
    renderHealthAuthRequired();
    renderPeersAuthRequired();
    renderDlqAuthRequired();
    renderChannelsAuthRequired();
    renderMessagesAuthRequired();
    if (announcement && !wasAuthRequired) {
      announceStatus(announcement);
    }
  }

  function disconnectSSE() {
    sseConnectionId += 1;
    clearSseReconnectTimer();
    if (sseController) {
      try { sseController.abort(); } catch {}
      sseController = null;
    }
  }

  function handleSseEvent(evt) {
    const type = evt && evt.event ? evt.event : 'message';
    if (type === 'shutdown') {
      addActivity('DAEMON → MESH: Daemon shutting down');
      announceStatus('Daemon shutting down');
      return;
    }
    if (type === 'message' || type === 'broadcast' || type === 'channel_message' || type === 'task_ack') {
      try {
        const data = JSON.parse(evt.data);
        const norm = normalizeEventPayload(data);
        addActivity(`${norm.from.toUpperCase()} → ${norm.target.toUpperCase()}: ${norm.message.slice(0, 50)}`);
      } catch {}
      refreshAll({ includeChannels: type === 'channel_message' });
    }
  }

  function scheduleSseReconnect(overrideDelayMs = null, label = 'Daemon Offline') {
    if (sseReconnectTimer || sseAuthRequired || sseScopeRestricted) return;
    let delay;
    if (Number.isFinite(overrideDelayMs) && overrideDelayMs > 0) {
      delay = overrideDelayMs;
    } else {
      const expDelay = Math.min(SSE_MAX_DELAY_MS, SSE_BASE_DELAY_MS * Math.pow(2, sseAttempt));
      const jitter = Math.floor(Math.random() * SSE_JITTER_MS);
      delay = expDelay + jitter;
    }
    sseAttempt = Math.min(sseAttempt + 1, 10);
    setConnBadge('badge-offline', `● ${label} (retrying in ${Math.ceil(delay / 1000)}s)`);
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectSSE();
    }, delay);
  }

  async function connectSSE() {
    disconnectSSE();
    const connId = sseConnectionId;
    const controller = new AbortController();
    sseController = controller;
    sseAuthRequired = false;
    sseScopeRestricted = false;

    try {
      const res = await apiFetch(`${BASE}/api/intercom/events`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal
      });

      if (connId !== sseConnectionId) return;

      if (res.status === 401) {
        sseController = null;
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        return;
      }

      if (res.status === 403) {
        const apiErr = await createApiError(res);
        if (connId !== sseConnectionId) return;
        sseController = null;
        sseScopeRestricted = true;
        sseAttempt = 0;
        clearSseReconnectTimer();
        setTokenToggleAttention(false);
        setConnBadge('badge-warn', '● Polling Only (Scoped Token)');
        announceStatus(`Live SSE restricted: ${apiErr.message}. Polling remains active.`);
        return;
      }

      if (res.status === 429) {
        sseController = null;
        const retryHeader = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('retry-after')
          : null;
        const retryMs = parseRetryAfterMs(retryHeader);
        scheduleSseReconnect(retryMs, 'Rate Limited');
        return;
      }

      if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
        sseController = null;
        scheduleSseReconnect();
        return;
      }

      sseAttempt = 0;
      clearSseReconnectTimer();
      setTokenToggleAttention(false);
      setConnBadge('badge-online', '● Mesh Online');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const parser = createSseParser(handleSseEvent);

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (connId !== sseConnectionId) break;
          if (done) {
            const tail = decoder.decode();
            if (tail) parser.feed(tail);
            parser.flush();
            break;
          }
          if (value) {
            parser.feed(decoder.decode(value, { stream: true }));
          }
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }

      if (connId === sseConnectionId) {
        sseController = null;
        scheduleSseReconnect();
      }
    } catch (err) {
      if (connId !== sseConnectionId) return;
      if (err && err.name === 'AbortError') return;
      if (sseController === controller) {
        sseController = null;
      }
      scheduleSseReconnect();
    }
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
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', peersController);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      renderAgents(normalizePeers(payload));
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      lastRenderSnapshots.agents = null;
      const el = document.getElementById('agent-list');
      if (el && (!hasLoadedPeers || el.children.length === 0)) {
        el.replaceChildren(createErrorState('Unable to load agents', 'intercom daemon start'));
      }
    }
  }

  function renderAgents(peers) {
    const list = Array.isArray(peers) ? peers : normalizePeers(peers);
    const el = document.getElementById('agent-list');
    const countEl = document.getElementById('agent-count');
    const nextCountText = `${list.length} agent${list.length !== 1 ? 's' : ''}`;
    if (countEl && countEl.textContent !== nextCountText) {
      countEl.textContent = nextCountText;
    }
    if (!el) return;

    const snapshotKey = JSON.stringify({ selectedAgent, list });
    if (lastRenderSnapshots.agents === snapshotKey) return;
    lastRenderSnapshots.agents = snapshotKey;

    if (list.length === 0) {
      el.replaceChildren(createEmptyState('📭', ['No agent mailboxes found.', 'Send a message to create one.']));
      hasLoadedPeers = true;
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
      const statusSr = createEl('span', 'sr-only', peer.online ? 'online' : 'offline');

      btn.appendChild(dot);
      btn.appendChild(label);
      btn.appendChild(statusSr);

      if (unread > 0) {
        const badge = createEl('span', 'unread-badge', String(unread));
        badge.setAttribute('aria-hidden', 'true');
        const unreadSr = createEl('span', 'sr-only', `${unread} unread message${unread === 1 ? '' : 's'}`);
        btn.appendChild(badge);
        btn.appendChild(unreadSr);
      }

      frag.appendChild(btn);
    });

    el.replaceChildren(frag);
    hasLoadedPeers = true;
  }

  function selectAgent(name) {
    selectedAgent = name;
    hasLoadedMessages = false;
    lastRenderSnapshots.messages = null;
    lastRenderSnapshots.agents = null;
    switchTab('inbox');

    document.querySelectorAll('.agent-item').forEach((btn) => {
      const match = btn.dataset.agent === name;
      btn.classList.toggle('selected', match);
      btn.setAttribute('aria-pressed', match ? 'true' : 'false');
    });

    const titleEl = document.getElementById('inbox-title');
    if (titleEl) titleEl.textContent = `${name.toUpperCase()}'s Inbox`;
    const refreshBtn = document.getElementById('refresh-inbox-btn');
    if (refreshBtn) refreshBtn.classList.remove('hidden');
    const clearBtn = document.getElementById('clear-btn');
    if (clearBtn) clearBtn.classList.remove('hidden');
    const readBtn = document.getElementById('read-btn');
    if (readBtn) readBtn.classList.remove('hidden');

    const sTo = document.getElementById('s-to');
    if (sTo) sTo.value = name;
    const wTo = document.getElementById('w-to');
    if (wTo) wTo.value = name;

    if (sseAuthRequired) {
      renderMessagesAuthRequired();
      return;
    }

    loadMessages(name, { showLoading: true });
  }

  async function loadMessages(agent, options = {}) {
    const el = document.getElementById('message-list');
    if (!el) return;
    if (!agent) {
      if (lastRenderSnapshots.messages === '__NO_AGENT__') return;
      lastRenderSnapshots.messages = '__NO_AGENT__';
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
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', messagesController);
        return;
      }
      if (res.status === 403) {
        const apiErr = await createApiError(res);
        if (agent !== selectedAgent) return;
        const forbiddenKey = JSON.stringify({ agent, forbidden: apiErr.message });
        if (lastRenderSnapshots.messages === forbiddenKey) return;
        lastRenderSnapshots.messages = forbiddenKey;
        el.replaceChildren(createErrorState(apiErr.message));
        return;
      }
      if (!res.ok) throw await createApiError(res);
      const msgs = await res.json();
      if (agent !== selectedAgent) return;

      hasLoadedMessages = true;
      const normalized = Array.isArray(msgs) ? msgs.map(normalizeInboxMessage) : [];
      const snapshotKey = JSON.stringify({ agent, msgs: normalized });

      if (lastRenderSnapshots.messages === snapshotKey) {
        if (options.announce) {
          announceStatus(`${agent.toUpperCase()} inbox refreshed (${normalized.length} message${normalized.length !== 1 ? 's' : ''})`);
        }
        return;
      }
      lastRenderSnapshots.messages = snapshotKey;

      if (normalized.length === 0) {
        el.replaceChildren(createEmptyState('📭', ['Empty inbox']));
        if (options.announce) {
          announceStatus(`${agent.toUpperCase()} inbox refreshed (0 messages)`);
        }
        return;
      }

      const frag = document.createDocumentFragment();
      [...normalized].reverse().forEach((m) => {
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
      if (options.announce) {
        announceStatus(`${agent.toUpperCase()} inbox refreshed (${normalized.length} message${normalized.length !== 1 ? 's' : ''})`);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      lastRenderSnapshots.messages = null;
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
      if (res.status === 401) {
        hasLoadedHealth = true;
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', healthController);
        return;
      }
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

  function renderHealthAuthRequired() {
    const el = document.getElementById('health-list');
    if (!el) return;
    lastHealthStates = null;
    if (lastRenderSnapshots.health === '__AUTH_REQUIRED__') return;
    lastRenderSnapshots.health = '__AUTH_REQUIRED__';
    el.replaceChildren(createEl('div', 'muted-note', 'Authentication required — enter Bearer token to inspect runtime health.'));
  }

  function parseValidPort(val) {
    if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 65535) {
      return val;
    }
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      const num = Number(val.trim());
      if (Number.isInteger(num) && num >= 1 && num <= 65535) {
        return num;
      }
    }
    return null;
  }

  function extractPortFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    const trimmed = rawUrl.trim();
    if (typeof URL === 'function') {
      try {
        const parsed = new URL(trimmed);
        const explicit = parseValidPort(parsed.port);
        if (explicit !== null) return explicit;
        if (parsed.protocol === 'https:') return 443;
        if (parsed.protocol === 'http:') return 80;
        return null;
      } catch {
        return null;
      }
    }
    const match = trimmed.match(/^https?:\/\/(?:\[[^\]]+\]|[^/:?#]+):(\d+)(?:[/?#]|$)/i);
    if (match) {
      return parseValidPort(match[1]);
    }
    return null;
  }

  function resolveDaemonPort(daemonSvc) {
    const direct = daemonSvc ? parseValidPort(daemonSvc.port) : null;
    if (direct !== null) return direct;
    const fromUrl = daemonSvc ? extractPortFromUrl(daemonSvc.url) : null;
    if (fromUrl !== null) return fromUrl;
    const fromBase = extractPortFromUrl(BASE);
    if (fromBase !== null) return fromBase;
    return 4150;
  }

  function renderHealth(h) {
    const el = document.getElementById('health-list');
    if (!el) return;
    const svcs = h && h.services ? h.services : {};
    const daemonPort = resolveDaemonPort(svcs.intercomDaemon);
    const rows = [
      { key: 'piBroker', label: 'Pi Broker', hint: 'pi-intercom extension' },
      { key: 'opencodeApi', label: 'OpenCode :4096', hint: 'opencode serve --port 4096' },
      { key: 'hermesGateway', label: 'Hermes :8000', hint: 'hermes gateway' },
      { key: 'intercomDaemon', label: `Daemon :${daemonPort}`, hint: 'intercom daemon start' }
    ];

    const states = rows.map((r) => {
      const svc = svcs[r.key];
      return {
        ...r,
        online: Boolean(svc && svc.status === 'ONLINE')
      };
    });

    const snapshotKey = JSON.stringify(states.map((r) => [r.key, r.label, r.online]));
    if (lastRenderSnapshots.health === snapshotKey) return;

    if (lastHealthStates) {
      const transitions = states
        .filter((r, idx) => lastHealthStates[idx] && lastHealthStates[idx].online !== r.online)
        .map((r) => `${r.label} ${r.online ? 'online' : 'offline'}`);
      if (transitions.length > 0) {
        announceStatus(`Runtime health changed: ${transitions.join(', ')}`);
      }
    }
    lastHealthStates = states.map((r) => ({ key: r.key, online: r.online }));
    lastRenderSnapshots.health = snapshotKey;

    const frag = document.createDocumentFragment();
    states.forEach((r) => {
      const online = r.online;

      const row = createEl('div', 'health-row');
      const indicator = createEl('span', `health-indicator ${online ? 'health-online' : 'health-offline'}`);
      indicator.setAttribute('aria-hidden', 'true');

      const label = createEl('span', 'health-label', r.label);
      row.appendChild(indicator);
      row.appendChild(label);

      if (online) {
        const ok = createEl('span', 'health-ok', '●');
        ok.setAttribute('aria-hidden', 'true');
        row.appendChild(ok);
        row.appendChild(createEl('span', 'sr-only', `${r.label} online`));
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
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', channelsController);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const channels = await res.json();

      if (!Array.isArray(channels) || channels.length === 0) {
        if (lastRenderSnapshots.channels === '__EMPTY__') return;
        lastRenderSnapshots.channels = '__EMPTY__';
        el.replaceChildren(createEmptyState('💬', ['No channels yet.', 'Use the Send tab to publish to a channel.']));
        return;
      }

      let sawUnauthorized = false;
      const chansWithMsgs = await Promise.all(channels.map(async (c) => {
        try {
          const r = await apiFetch(`${BASE}/api/intercom/channels/${encodeURIComponent(c.name)}`, {
            signal: channelsController.signal
          });
          if (r.status === 401) {
            sawUnauthorized = true;
            return { ...c, msgs: [] };
          }
          const msgs = r.ok ? await r.json() : [];
          return { ...c, msgs: Array.isArray(msgs) ? msgs : [] };
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          return { ...c, msgs: [] };
        }
      }));
      if (sawUnauthorized) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', channelsController);
        return;
      }

      const snapshotKey = JSON.stringify(chansWithMsgs.map((c) => ({
        name: String(c.name || '').replace(/^#+/, ''),
        total: Number.isFinite(Number(c.total)) ? Number(c.total) : c.msgs.length,
        msgs: c.msgs.slice(-5).map((m) => ({
          from: String(m.from || m.sender || '?'),
          text: String(m.message || (m.payload && m.payload.message) || '').slice(0, 80)
        }))
      })));
      if (lastRenderSnapshots.channels === snapshotKey) return;
      lastRenderSnapshots.channels = snapshotKey;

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
      lastRenderSnapshots.channels = null;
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
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.', dlqController);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dlq = await res.json();

      if (!Array.isArray(dlq) || dlq.length === 0) {
        if (lastRenderSnapshots.dlq === '__EMPTY__') return;
        lastRenderSnapshots.dlq = '__EMPTY__';
        el.replaceChildren(createEl('div', 'dlq-clean', '✓ Clean — no failed messages'));
        return;
      }

      const snapshotKey = JSON.stringify({
        length: dlq.length,
        items: dlq.slice(0, 5).map((d) => ({
          target: String(d.to || d.recipient || '?'),
          message: String(d.message || '').slice(0, 60),
          enqueuedAt: d.enqueuedAt || '',
          failureReason: String(d.failureReason || 'Unknown')
        }))
      });
      if (lastRenderSnapshots.dlq === snapshotKey) return;
      lastRenderSnapshots.dlq = snapshotKey;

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
      lastRenderSnapshots.dlq = null;
      el.replaceChildren(createEl('div', 'muted-note', 'DLQ unavailable'));
    }
  }

  async function clearDLQ() {
    try {
      const res = await apiFetch(`${BASE}/api/intercom/dlq/clear`, { method: 'POST' });
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!res.ok) throw await createApiError(res);
      showToast('DLQ cleared');
      loadDLQ();
    } catch (e) {
      if (e && e.status === 403) {
        showToast(e.message, true);
        return;
      }
      showToast(e && e.status ? `Failed: ${e.message}` : 'Failed — daemon offline?', true);
    }
  }

  function decodeBase64UrlToString(b64url) {
    if (typeof b64url !== 'string' || !b64url || b64url.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(b64url)) {
      return null;
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const bytes = [];
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < b64url.length; i += 1) {
      const val = alphabet.indexOf(b64url[i]);
      if (val === -1) return null;
      buffer = (buffer << 6) | val;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
      return null;
    }
    const uint8 = new Uint8Array(bytes);
    if (typeof TextDecoder === 'function') {
      try {
        return new TextDecoder('utf-8').decode(uint8);
      } catch {
        return null;
      }
    }
    let out = '';
    for (let i = 0; i < uint8.length; i += 1) {
      out += String.fromCharCode(uint8[i]);
    }
    return out;
  }

  function decodeScopedTokenClaims(token) {
    if (typeof token !== 'string') return null;
    const trimmed = token.trim();
    if (!trimmed.startsWith('ic1.')) return null;
    const parts = trimmed.split('.');
    if (parts.length !== 3 || parts[0] !== 'ic1' || !parts[1] || !parts[2]) return null;
    try {
      const jsonStr = decodeBase64UrlToString(parts[1]);
      if (!jsonStr) return null;
      const claims = JSON.parse(jsonStr);
      if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
      return claims;
    } catch {
      return null;
    }
  }

  function isAgentScopedToken(token = getAuthToken()) {
    const claims = decodeScopedTokenClaims(token);
    return Boolean(claims && typeof claims.scope === 'string' && claims.scope.trim().toLowerCase() === 'agent');
  }

  function withResolvedSender(payload, rawFrom) {
    const from = typeof rawFrom === 'string' ? rawFrom.trim() : '';
    if (from) {
      return { ...payload, from };
    }
    if (isAgentScopedToken()) {
      return { ...payload };
    }
    return { ...payload, from: 'dashboard' };
  }

  async function sendMsg() {
    const fromEl = document.getElementById('s-from');
    const rawFrom = fromEl ? fromEl.value : '';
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
        body: JSON.stringify(withResolvedSender({ to, message: msg }, rawFrom))
      });
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!res.ok) throw await createApiError(res);
      showToast(`✔ Sent to ${to.toUpperCase()}`);
      document.getElementById('s-msg').value = '';
      addActivity(`Sent → ${to.toUpperCase()}: ${msg.slice(0, 40)}`);
      setTimeout(refreshAll, 300);
    } catch (e) {
      showToast(`Send failed: ${e.message}`, true);
    }
  }

  async function sendChannel() {
    const fromEl = document.getElementById('c-from');
    const rawFrom = fromEl ? fromEl.value : '';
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
        body: JSON.stringify(withResolvedSender({ channel, message: msg }, rawFrom))
      });
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!res.ok) throw await createApiError(res);
      showToast(`✔ Published to #${channel}`);
      document.getElementById('c-msg').value = '';
      setTimeout(loadChannels, 300);
    } catch (e) {
      showToast(`Failed: ${e.message}`, true);
    }
  }

  async function wakeAgent() {
    const fromEl = document.getElementById('w-from');
    const rawFrom = fromEl ? fromEl.value : '';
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
        body: JSON.stringify(withResolvedSender({ to, message: `[AutoWake] ${msg}` }, rawFrom))
      });
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!res.ok) throw await createApiError(res);
      if (autoSpawn) {
        try {
          const spawnRes = await apiFetch(`${BASE}/api/intercom/spawn`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent: to })
          });
          if (spawnRes.status === 401) {
            document.getElementById('w-msg').value = '';
            addActivity(`Wake → ${to.toUpperCase()} (auto-spawn failed: Authentication required)`);
            enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
            showToast(`Wake sent to ${to.toUpperCase()}, but auto-spawn requires authentication`, true);
            return;
          }
          if (!spawnRes.ok) throw await createApiError(spawnRes);
        } catch (spawnErr) {
          const errMsg = spawnErr && spawnErr.message ? spawnErr.message : 'Spawn request failed';
          document.getElementById('w-msg').value = '';
          addActivity(`Wake → ${to.toUpperCase()} (auto-spawn failed: ${errMsg})`);
          showToast(`Wake sent to ${to.toUpperCase()}, but auto-spawn failed: ${errMsg}`, true);
          return;
        }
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
      if (res.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!res.ok) throw await createApiError(res);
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

  function setTokenPanelOpen(isOpen) {
    const panel = document.getElementById('token-panel');
    const toggleBtn = document.getElementById('btn-token-toggle');
    if (!panel || !toggleBtn) return;
    panel.classList.toggle('hidden', !isOpen);
    toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen) {
      const input = document.getElementById('token-input');
      if (input) {
        input.placeholder = getAuthToken()
          ? 'Token configured (paste to replace)...'
          : 'Paste daemon Bearer token...';
        if (typeof input.focus === 'function') input.focus();
      }
    }
  }

  function setAuthToken(rawToken) {
    const token = String(rawToken == null ? '' : rawToken).trim();
    if (!token) {
      showToast('Enter a Bearer token', true);
      const input = document.getElementById('token-input');
      if (input && typeof input.focus === 'function') input.focus();
      return false;
    }
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.setItem('intercom_api_token', token);
      }
      if (typeof window !== 'undefined' && typeof window.INTERCOM_API_TOKEN === 'string') {
        window.INTERCOM_API_TOKEN = token;
      }
    } catch {}
    const input = document.getElementById('token-input');
    if (input) input.value = '';
    setTokenPanelOpen(false);
    setTokenToggleAttention(false);
    sseAttempt = 0;
    sseAuthRequired = false;
    sseScopeRestricted = false;
    setConnBadge('badge-offline', '● Connecting...');
    announceStatus('Token saved. Connecting to daemon.');
    showToast('Token saved — connecting...');
    connectSSE();
    refreshAll();
    return true;
  }

  function clearAuthToken() {
    disconnectSSE();
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.removeItem('intercom_api_token');
      }
      if (typeof window !== 'undefined' && typeof window.INTERCOM_API_TOKEN === 'string') {
        window.INTERCOM_API_TOKEN = '';
      }
    } catch {}
    const input = document.getElementById('token-input');
    if (input) input.value = '';
    enterAuthRequiredState();
    announceStatus('Token cleared. Authentication required.');
    showToast('Token cleared');
  }

  async function markAllRead() {
    if (!selectedAgent) return;
    try {
      const r = await apiFetch('/api/intercom/inbox/read', {
        method: 'POST',
        body: JSON.stringify({ agent: selectedAgent })
      });
      if (r.status === 401) {
        enterAuthRequiredState('Authentication required. Enter daemon Bearer token.');
        showToast('Authentication required', true);
        return;
      }
      if (!r.ok) {
        throw await createApiError(r);
      }
      await Promise.all([loadPeersDirect(), loadMessages(selectedAgent)]);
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
    activeTab = name;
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
      if (sseAuthRequired) {
        renderChannelsAuthRequired();
      } else {
        loadChannels();
      }
    }
  }

  function refreshAll(options = {}) {
    if (sseAuthRequired) return;
    loadPeersDirect();
    if (selectedAgent) loadMessages(selectedAgent);
    if (activeTab === 'channels' || Boolean(options && options.includeChannels === true)) {
      loadChannels();
    }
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
    if (btnRefreshAll) {
      btnRefreshAll.addEventListener('click', () => {
        if (sseAuthRequired || (!sseController && !sseScopeRestricted)) {
          sseAttempt = 0;
          sseAuthRequired = false;
          connectSSE();
        }
        refreshAll();
      });
    }

    const btnTokenToggle = document.getElementById('btn-token-toggle');
    const tokenPanel = document.getElementById('token-panel');
    if (btnTokenToggle && tokenPanel) {
      btnTokenToggle.addEventListener('click', () => {
        const isCurrentlyHidden = tokenPanel.classList.contains('hidden');
        setTokenPanelOpen(isCurrentlyHidden);
      });
      tokenPanel.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = document.getElementById('token-input');
        setAuthToken(input ? input.value : '');
      });
      tokenPanel.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          setTokenPanelOpen(false);
          if (typeof btnTokenToggle.focus === 'function') btnTokenToggle.focus();
        }
      });
    }

    const btnTokenClear = document.getElementById('btn-token-clear');
    if (btnTokenClear) btnTokenClear.addEventListener('click', clearAuthToken);

    const btnOpenSend = document.getElementById('btn-open-send');
    if (btnOpenSend) btnOpenSend.addEventListener('click', openSendModal);

    const btnRefreshInbox = document.getElementById('refresh-inbox-btn');
    if (btnRefreshInbox) {
      btnRefreshInbox.addEventListener('click', () => {
        if (!selectedAgent) return;
        loadMessages(selectedAgent, { showLoading: true, announce: true });
      });
    }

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
    createSseParser,
    parseRetryAfterMs,
    connectSSE,
    disconnectSSE,
    setAuthToken,
    clearAuthToken,
    loadPeersDirect,
    loadMessages,
    loadChannels,
    loadHealth,
    loadDLQ,
    renderHealth,
    renderAgents,
    clearDLQ,
    sendMsg,
    sendChannel,
    wakeAgent,
    clearSelectedInbox,
    markAllRead,
    refreshAll,
    ALLOWED_STATUSES: Array.from(ALLOWED_STATUSES),
    openSendModal,
    switchTab,
    selectAgent
  };

  function boot() {
    bindEventListeners();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('beforeunload', disconnectSSE);
      window.addEventListener('pagehide', disconnectSSE);
    }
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
