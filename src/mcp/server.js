// src/mcp/server.js - Model Context Protocol (MCP) Stdio Server for Intercom Tools
const fs = require('fs');
const path = require('path');
const util = require('util');
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");

const { MessageEnvelope } = require('../core/message');
const {
  writeMessage,
  readInboxAsync,
  ackMessage,
  listActiveMailboxes,
  waitForUnread,
  clearInbox,
  getInboxFile,
  getLegacyInboxLockKey,
  sanitizeName,
  validateAgentName,
  withLock,
  atomicWriteFile,
  assertNoSymlinkPath,
  safeReadFile,
  SecurityError,
  DIR_MODE,
  FILE_MODE
} = require('../core/mesh');
const {
  getAgentState,
  listActiveAgents
} = require('../core/registry');
const { interruptAgent } = require('../core/interrupter');
const { getAuthHeaders } = require('../core/auth');
const { assertSafeConfigFile } = require('../core/policy');
const { safeReadFileSync, safeAtomicWriteFileSync } = require('../core/safe-fs');
const { getPort, getMeshDir } = require('../config');
const { metrics, logStructuredError } = require('../core/metrics');

const MCP_TOOLS = [
    {
      name: "send_message",
      description: "Dispatch a message or task to another AI companion or supervisor across IDEs and terminal harnesses",
      inputSchema: {
        type: "object",
        properties: {
          sender: { type: "string", description: "Sending agent identifier (must match bound caller identity if provided)" },
          recipient: { type: "string", description: "Target receiving agent identifier" },
          message: { type: "string", description: "Task description, instruction, or data payload" },
          type: {
            type: "string",
            enum: ["task_dispatch", "task_response", "interrupt", "heartbeat", "ack"],
            description: "Semantic message type (default: task_dispatch)"
          },
          priority: {
            type: "string",
            enum: ["LOW", "NORMAL", "HIGH", "CRITICAL"],
            description: "Message priority (default: NORMAL)"
          },
          correlationId: { type: "string", description: "Correlation UUID linking task to response" },
          parentId: { type: "string", description: "Supervisor session UUID" }
        },
        required: ["recipient", "message"]
      }
    },
    {
      name: "receive_messages",
      description: "Read incoming discrete messages from this agent's inbox",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Target agent identifier (defaults to bound caller identity)" },
          limit: { type: "number", description: "Maximum messages to return (default: 50)" },
          ack: { type: "boolean", description: "Automatically acknowledge and archive read messages (default: false)" }
        }
      }
    },
    {
      name: "interrupt_agent",
      description: "Issue a 3-tier real-time interruption to halt or redirect an agent workflow",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Target agent to interrupt" },
          reason: { type: "string", description: "Reason for interruption or new steering instruction" },
          mode: {
            type: "string",
            enum: ["auto", "pty", "jsonrpc", "mesh"],
            description: "Interruption mode (default: auto)"
          }
        },
        required: ["target", "reason"]
      }
    },
    {
      name: "get_agent_status",
      description: "Retrieve an agent's registered state card, IDE, role, PID, and capabilities",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Agent identifier" }
        },
        required: ["agent"]
      }
    },
    {
      name: "list_agents",
      description: "Discover all active registered agents and mailbox queues",
      inputSchema: {
        type: "object",
        properties: {
          role: { type: "string", description: "Filter by agent role (worker, reviewer, auditor, etc.)" },
          ide: { type: "string", description: "Filter by IDE environment" },
          include_ephemeral: { type: "boolean", description: "Include ephemeral test/temporary mailboxes (default: false)" }
        }
      }
    },
    // Backwards Compatibility Aliases
    {
      name: "intercom_send",
      description: "Send a message or delegate a task (legacy alias)",
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "string" },
          to: { type: "string" },
          message: { type: "string" }
        },
        required: ["to", "message"]
      }
    },
    {
      name: "intercom_wake",
      description: "Wake a target agent (legacy alias)",
      inputSchema: {
        type: "object",
        properties: {
          targetAgent: { type: "string" },
          target: { type: "string", description: "Alias for targetAgent" },
          reason: { type: "string" }
        },
        required: ["targetAgent"]
      }
    },
    {
      name: "intercom_watch",
      description: "Wait reactively for incoming unread messages",
      inputSchema: {
        type: "object",
        properties: {
          forAgent: { type: "string" },
          timeoutSeconds: { type: "number" }
        }
      }
    },
    {
      name: "intercom_read",
      description: "Read messages from agent inbox (legacy alias)",
      inputSchema: {
        type: "object",
        properties: {
          forAgent: { type: "string" }
        }
      }
    },
    {
      name: "intercom_clear",
      description: "Clear agent inbox (legacy alias)",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string" }
        }
      }
    },
    {
      name: "intercom_list_peers",
      description: "List all known peers (legacy alias)",
      inputSchema: {
        type: "object",
        properties: {
          include_ephemeral: { type: "boolean", description: "Include ephemeral test/temporary mailboxes (default: false)" }
        }
      }
    }
];

function resolveBoundPrincipal(options = {}) {
  const candidates = [
    options.agentId,
    options.agentName,
    process.env.INTERCOM_AGENT_ID,
    process.env.INTERCOM_AGENT_NAME
  ];
  let raw = null;
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      raw = String(candidate);
      break;
    }
  }
  if (!raw) {
    return {
      principal: null,
      error: 'MCP caller identity is not bound. Set INTERCOM_AGENT_ID or INTERCOM_AGENT_NAME.'
    };
  }
  try {
    const clean = validateAgentName(raw);
    return { principal: clean, error: null };
  } catch (err) {
    return {
      principal: null,
      error: `Invalid bound MCP caller identity: ${err.message}`
    };
  }
}

function getDefaultAclPath(meshDir = getMeshDir()) {
  return path.join(meshDir, 'mcp-acl.json');
}

function writeMcpAclFile(filePath, aclData) {
  const targetPath = filePath || getDefaultAclPath();
  const content = JSON.stringify(aclData, null, 2);
  safeAtomicWriteFileSync(targetPath, content, { encoding: 'utf8', mode: FILE_MODE });
  return targetPath;
}

function normalizeAclRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  const caller = typeof rule.caller === 'string' ? rule.caller.trim() : '';
  if (!caller) return null;

  const rawActions = Array.isArray(rule.actions)
    ? rule.actions
    : (typeof rule.action === 'string' ? [rule.action] : []);
  const actions = rawActions
    .filter(a => typeof a === 'string' && a.trim() !== '')
    .map(a => a.trim().toLowerCase());

  const rawTargets = Array.isArray(rule.targets)
    ? rule.targets
    : (typeof rule.target === 'string' ? [rule.target] : []);
  const targets = rawTargets
    .filter(t => typeof t === 'string' && t.trim() !== '')
    .map(t => t.trim());

  if (actions.length === 0 || targets.length === 0) return null;
  return { caller, actions, targets };
}

function normalizeAclConfig(raw) {
  const rules = [];
  if (!raw || typeof raw !== 'object') {
    return { rules };
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizeAclRule(item);
      if (normalized) rules.push(normalized);
    }
    return { rules };
  }

  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      const normalized = normalizeAclRule(item);
      if (normalized) rules.push(normalized);
    }
    return { rules };
  }

  // Shorthand map format: { "supervisor": { "read": ["worker-1"], "interrupt": ["*"] } }
  for (const [caller, actionMap] of Object.entries(raw)) {
    if (!actionMap || typeof actionMap !== 'object' || Array.isArray(actionMap)) continue;
    for (const [action, targetsVal] of Object.entries(actionMap)) {
      const targets = Array.isArray(targetsVal)
        ? targetsVal
        : (typeof targetsVal === 'string' ? [targetsVal] : []);
      const normalized = normalizeAclRule({ caller, actions: [action], targets });
      if (normalized) rules.push(normalized);
    }
  }
  return { rules };
}

function loadMcpAcl(options = {}) {
  const auditLogger = typeof options.auditLogger === 'function' ? options.auditLogger : (...a) => console.error(...a);
  if (options.acl !== undefined && options.acl !== null) {
    return normalizeAclConfig(options.acl);
  }

  const inlineAcl = process.env.INTERCOM_MCP_ACL && process.env.INTERCOM_MCP_ACL.trim();
  if (inlineAcl) {
    try {
      return normalizeAclConfig(JSON.parse(inlineAcl));
    } catch (err) {
      auditLogger(`[MCP AUDIT ERROR] Failed to parse INTERCOM_MCP_ACL: ${err.message}`);
      return { rules: [] };
    }
  }

  const explicitAclFile = (typeof options.aclFile === 'string' && options.aclFile.trim())
    ? options.aclFile.trim()
    : (process.env.INTERCOM_MCP_ACL_FILE && process.env.INTERCOM_MCP_ACL_FILE.trim());
  const aclPath = explicitAclFile || getDefaultAclPath(options.meshDir || getMeshDir());

  try {
    fs.lstatSync(aclPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { rules: [] };
    }
    auditLogger(`[MCP AUDIT ERROR] Failed to stat MCP ACL file "${aclPath}": ${err.message}`);
    return { rules: [] };
  }

  const safety = assertSafeConfigFile(aclPath);
  if (!safety.ok) {
    auditLogger(`[MCP AUDIT ERROR] Rejected unsafe MCP ACL file "${aclPath}": ${safety.reason}`);
    return { rules: [] };
  }

  try {
    const raw = safeReadFileSync(aclPath, 'utf8');
    return normalizeAclConfig(JSON.parse(raw));
  } catch (err) {
    auditLogger(`[MCP AUDIT ERROR] Failed to load MCP ACL file "${aclPath}": ${err.message}`);
    return { rules: [] };
  }
}

function isAclAuthorized(acl, caller, action, target) {
  if (!caller || !target || !action) return false;
  if (caller === target) return true;

  const rules = (acl && Array.isArray(acl.rules)) ? acl.rules : [];
  const normalizedAction = String(action).trim().toLowerCase();
  const acceptedActions = new Set(['*', normalizedAction]);
  if (normalizedAction === 'watch') acceptedActions.add('read');
  if (normalizedAction === 'ack') acceptedActions.add('clear');

  for (const rule of rules) {
    const callerMatch = rule.caller === '*' || rule.caller === caller;
    if (!callerMatch) continue;
    const actionMatch = rule.actions.some(a => acceptedActions.has(a));
    if (!actionMatch) continue;
    const targetMatch = rule.targets.includes('*') || rule.targets.includes(target);
    if (targetMatch) return true;
  }

  return false;
}

function createMcpToolHandler(options = {}) {
  const auditLogger = typeof options.auditLogger === 'function' ? options.auditLogger : (...a) => console.error(...a);
  const { principal: boundPrincipal, error: principalError } = resolveBoundPrincipal(options);

  const deny = (tool, action, target, reason) => {
    metrics.recordMcpToolCall(tool, 'denied');
    auditLogger(
      `[MCP AUDIT DENY] caller=${boundPrincipal || 'UNBOUND'} tool=${tool} action=${action} target=${target || 'none'} reason=${reason}`
    );
    return {
      isError: true,
      content: [{
        type: "text",
        text: `Authorization denied: ${reason}`
      }]
    };
  };

  const getAcl = () => loadMcpAcl({ ...options, auditLogger });

  const handler = async (request) => {
    const { name } = request.params;
    const args = request.params.arguments || {};

    if (!boundPrincipal) {
      return deny(name, 'authenticate', args.agent || args.forAgent || args.target || args.targetAgent || args.recipient || args.to, principalError);
    }

    try {
      if (name === "send_message" || name === "intercom_send") {
        const rawProvidedSender = name === "send_message"
          ? (args.sender !== undefined ? args.sender : args.from)
          : (args.from !== undefined ? args.from : args.sender);
        if (rawProvidedSender !== undefined && rawProvidedSender !== null && String(rawProvidedSender).trim() !== '') {
          const providedSender = String(rawProvidedSender).trim();
          if (providedSender !== boundPrincipal) {
            return deny(
              name,
              'send',
              args.recipient || args.to,
              `caller "${boundPrincipal}" cannot spoof sender "${providedSender}"`
            );
          }
        }

        const sender = boundPrincipal;
        const recipient = validateAgentName(args.recipient || args.to);
        const message = args.message;
        const type = args.type || 'task_dispatch';
        const priority = args.priority || 'NORMAL';
        const correlationId = args.correlationId;
        const parentId = args.parentId;

        if (String(type).trim().toLowerCase() === 'interrupt' && recipient !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'interrupt', recipient)) {
            return deny(
              name,
              'interrupt',
              recipient,
              `caller "${boundPrincipal}" is not authorized to interrupt "${recipient}"`
            );
          }
        }

        const envelope = MessageEnvelope.create({
          sender,
          recipient,
          type,
          priority,
          payload: { message },
          correlationId,
          parentId
        });

        // Fast-Path attempt via daemon with strict timeout
        try {
          const daemonPort = getPort();
          const res = await fetch(`http://127.0.0.1:${daemonPort}/api/intercom/send`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...getAuthHeaders(daemonPort)
            },
            body: JSON.stringify(envelope.toJSON()),
            signal: AbortSignal.timeout(1500)
          });
          if (res.ok) {
            const data = await res.json();
            metrics.recordMcpToolCall(name, 'success');
            if (name === "intercom_send") {
              return {
                content: [{
                  type: "text",
                  text: `Delivered message to ${recipient} (ID: ${envelope.id})`
                }]
              };
            }
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  status: data.status,
                  messageId: envelope.id,
                  envelope: envelope.toJSON()
                }, null, 2)
              }]
            };
          }
          if (res.status === 401 || res.status === 403) {
            metrics.recordMcpToolCall(name, 'denied');
            logStructuredError({
              subsystem: 'mcp_server',
              event: 'mcp_daemon_auth_rejected',
              tool: name,
              operation: 'daemon_fast_path',
              statusCode: res.status,
              message: `Daemon fast-path rejected request with HTTP ${res.status}; refusing safe-path disk fallback`
            });
            return {
              content: [{
                type: "text",
                text: `Error: Daemon rejected ${name} with HTTP ${res.status} (authentication/authorization denied).`
              }],
              isError: true
            };
          }
          metrics.recordMcpFallback(name, 'http_error');
          metrics.recordBackgroundError('mcp_server');
          logStructuredError({
            subsystem: 'mcp_server',
            event: 'mcp_daemon_fallback',
            tool: name,
            operation: 'daemon_fast_path',
            statusCode: res.status,
            message: `Daemon fast-path returned HTTP ${res.status}; falling back to safe-path disk`
          });
        } catch (err) {
          const isTimeout = Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR'));
          metrics.recordMcpFallback(name, isTimeout ? 'timeout' : 'network_error');
          metrics.recordBackgroundError('mcp_server');
          logStructuredError({
            subsystem: 'mcp_server',
            event: 'mcp_daemon_fallback',
            tool: name,
            operation: 'daemon_fast_path',
            err
          });
        }

        // Safe-Path fallback
        const result = await writeMessage(recipient, envelope);
        metrics.recordMcpToolCall(name, 'success');
        if (name === "intercom_send") {
          return {
            content: [{
              type: "text",
              text: `Delivered message to ${recipient} (ID: ${envelope.id})`
            }]
          };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              status: "DELIVERED_SAFE_PATH",
              messageId: envelope.id,
              path: result.path,
              envelope: envelope.toJSON()
            }, null, 2)
          }]
        };
      }

      if (name === "receive_messages") {
        const rawTarget = args.agent;
        const agent = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '')
          ? validateAgentName(String(rawTarget))
          : boundPrincipal;
        const limit = (typeof args.limit === 'number' && args.limit > 0) ? Math.floor(args.limit) : 50;
        const shouldAck = args.ack === true;

        if (agent !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'read', agent)) {
            return deny(name, 'read', agent, `caller "${boundPrincipal}" is not authorized to read inbox "${agent}"`);
          }
          if (shouldAck && !isAclAuthorized(acl, boundPrincipal, 'ack', agent)) {
            return deny(name, 'ack', agent, `caller "${boundPrincipal}" is not authorized to acknowledge messages in inbox "${agent}"`);
          }
        }

        const envelopes = await readInboxAsync(agent, { limit, excludeExpired: true });
        const sliced = envelopes.slice(0, limit);

        if (shouldAck && sliced.length > 0) {
          const legacyAckIds = new Set();
          for (const env of sliced) {
            let acked = false;
            if (env && env.id) {
              acked = await ackMessage(agent, String(env.id));
            }
            if (!acked && env && env.id !== undefined && env.id !== null) {
              legacyAckIds.add(String(env.id));
            }
          }

          if (legacyAckIds.size > 0) {
            const meshDir = getMeshDir();
            const legacyFile = getInboxFile(agent, meshDir);
            if (fs.existsSync(legacyFile)) {
              await withLock(getLegacyInboxLockKey(agent), async () => {
                try {
                  await assertNoSymlinkPath(legacyFile, meshDir);
                  if (!fs.existsSync(legacyFile)) return;
                  const raw = await safeReadFile(legacyFile, 'utf8', { baseDir: meshDir });
                  const list = JSON.parse(raw);
                  if (Array.isArray(list)) {
                    let changed = false;
                    for (const item of list) {
                      if (item && item.id !== undefined && legacyAckIds.has(String(item.id)) && !item.read) {
                        item.read = true;
                        changed = true;
                      }
                    }
                    if (changed) {
                      await atomicWriteFile(legacyFile, JSON.stringify(list, null, 2), { baseDir: meshDir });
                    }
                  }
                } catch (err) {
                  if (err instanceof SecurityError) throw err;
                  metrics.recordBackgroundError('mcp_server');
                  logStructuredError({
                    subsystem: 'mcp_server',
                    event: 'mcp_legacy_ack_error',
                    tool: name,
                    operation: 'legacy_ack',
                    err
                  });
                }
              }, { meshDir });
            }
          }
        }

        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              count: sliced.length,
              messages: sliced.map(e => (e && typeof e.toJSON === 'function' ? e.toJSON() : e))
            }, null, 2)
          }]
        };
      }

      if (name === "interrupt_agent") {
        const target = validateAgentName(args.target);
        const reason = args.reason;
        const mode = args.mode || 'auto';

        if (target !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'interrupt', target)) {
            return deny(name, 'interrupt', target, `caller "${boundPrincipal}" is not authorized to interrupt "${target}"`);
          }
        }

        const result = await interruptAgent(target, reason, { mode, sender: boundPrincipal });
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2)
          }]
        };
      }

      if (name === "get_agent_status") {
        const agent = args.agent;
        const card = await getAgentState(agent);
        metrics.recordMcpToolCall(name, 'success');
        if (!card) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ error: `Agent "${agent}" is not registered in registry` }, null, 2)
            }]
          };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify(card, null, 2)
          }]
        };
      }

      if (name === "list_agents") {
        const active = await listActiveAgents();
        const mailboxes = await listActiveMailboxes({ excludeEphemeral: args.include_ephemeral !== true });

        let filtered = active;
        if (args.role) filtered = filtered.filter(a => a.role === args.role);
        if (args.ide) filtered = filtered.filter(a => a.ide === args.ide);

        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              activeAgents: filtered,
              mailboxes
            }, null, 2)
          }]
        };
      }

      if (name === "intercom_watch") {
        const rawTarget = args.forAgent !== undefined ? args.forAgent : args.agent;
        const forAgent = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '')
          ? validateAgentName(String(rawTarget))
          : boundPrincipal;

        if (forAgent !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'watch', forAgent)) {
            return deny(name, 'watch', forAgent, `caller "${boundPrincipal}" is not authorized to watch inbox "${forAgent}"`);
          }
        }

        const timeoutMs = (args.timeoutSeconds || 30) * 1000;
        const msgs = await waitForUnread(forAgent, timeoutMs);
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify(msgs.map(m => (m && typeof m.toJSON === 'function' ? m.toJSON() : m)), null, 2)
          }]
        };
      }

      if (name === "intercom_wake") {
        const target = validateAgentName(args.targetAgent || args.target);
        const reason = args.reason || "Wake requested";

        if (target !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'interrupt', target)) {
            return deny(name, 'interrupt', target, `caller "${boundPrincipal}" is not authorized to wake/interrupt "${target}"`);
          }
        }

        const result = await interruptAgent(target, reason, { mode: 'mesh', sender: boundPrincipal });
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: `Woke agent ${target} via ${result.method}`
          }]
        };
      }

      if (name === "intercom_read") {
        const rawTarget = args.forAgent !== undefined ? args.forAgent : args.agent;
        const forAgent = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '')
          ? validateAgentName(String(rawTarget))
          : boundPrincipal;

        if (forAgent !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'read', forAgent)) {
            return deny(name, 'read', forAgent, `caller "${boundPrincipal}" is not authorized to read inbox "${forAgent}"`);
          }
        }

        const envelopes = await readInboxAsync(forAgent, { excludeExpired: true });
        const formatted = envelopes.map(e => {
          const raw = (e && typeof e.toJSON === 'function') ? e.toJSON() : e;
          return {
            ...raw,
            message: (raw.payload && raw.payload.message) || raw.message || ''
          };
        });
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify(formatted, null, 2)
          }]
        };
      }

      if (name === "intercom_clear") {
        const rawTarget = args.agent !== undefined ? args.agent : args.forAgent;
        const agent = (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '')
          ? validateAgentName(String(rawTarget))
          : boundPrincipal;

        if (agent !== boundPrincipal) {
          const acl = getAcl();
          if (!isAclAuthorized(acl, boundPrincipal, 'clear', agent)) {
            return deny(name, 'clear', agent, `caller "${boundPrincipal}" is not authorized to clear inbox "${agent}"`);
          }
        }

        const count = await clearInbox(agent);
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: `Cleared inbox: ${count} messages removed for "${agent}".`
          }]
        };
      }

      if (name === "intercom_list_peers") {
        const active = await listActiveAgents();
        const mailboxes = await listActiveMailboxes({ excludeEphemeral: args.include_ephemeral !== true, mode: 'names' });
        const allPeers = Array.from(new Set([
          ...active.map(a => a.name),
          ...mailboxes.map(m => m.name)
        ]));
        metrics.recordMcpToolCall(name, 'success');
        return {
          content: [{
            type: "text",
            text: JSON.stringify(allPeers)
          }]
        };
      }

      metrics.recordMcpToolCall(name, 'unknown_tool');
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }]
      };
    } catch (err) {
      metrics.recordMcpToolCall(name, 'error');
      metrics.recordBackgroundError('mcp_server');
      logStructuredError({
        subsystem: 'mcp_server',
        event: 'mcp_tool_error',
        tool: name,
        operation: 'call_tool',
        err
      });
      return {
        isError: true,
        content: [{ type: "text", text: `Error executing ${name}: ${err.message}` }]
      };
    }
  };

  return { handler, boundPrincipal, principalError };
}

function startMcpServer(options = {}) {
  // CRITICAL INVARIANT: Isolate stdout strictly for MCP JSON-RPC protocol
  const redirectToStderr = (...logArgs) => console.error(...logArgs);
  console.log = redirectToStderr;
  console.info = redirectToStderr;
  console.debug = redirectToStderr;
  console.dir = (obj, opts) => console.error(util.inspect(obj, opts));
  console.table = redirectToStderr;
  console.trace = redirectToStderr;

  const { handler, boundPrincipal, principalError } = createMcpToolHandler(options);
  if (principalError) {
    console.error(`[MCP AUDIT DENY] startup caller=UNBOUND reason=${principalError}`);
    if (options.strictStartup === true) {
      throw new Error(principalError);
    }
  }

  const server = new Server(
    { name: "intercom-global", version: "2.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS
  }));

  server.setRequestHandler(CallToolRequestSchema, handler);

  if (options.connect !== false) {
    const transport = new StdioServerTransport();
    server.connect(transport).catch((err) => {
      console.error("Fatal MCP Server Error:", err);
    });
  }

  return { server, boundPrincipal, principalError };
}

module.exports = {
  startMcpServer,
  createMcpToolHandler,
  resolveBoundPrincipal,
  loadMcpAcl,
  isAclAuthorized,
  writeMcpAclFile,
  getDefaultAclPath,
  MCP_TOOLS
};

if (require.main === module) {
  startMcpServer();
}
