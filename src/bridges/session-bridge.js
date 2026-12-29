// src/bridges/session-bridge.js - Live Stdin/Stdout Bridge for Interactive CLI Sessions
const { spawn } = require('child_process');
const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const readline = require('readline');
const { getMeshDir } = require('../config');
const {
  getInboxFile,
  getLegacyInboxLockKey,
  readInboxAsync,
  isSuppressedEnvelope,
  ackMessage,
  withLock,
  atomicWriteFile,
  assertNoSymlinkPath,
  safeReadFile,
  SecurityError,
  validateAgentName
} = require('../core/mesh');
const {
  DEFAULT_ALLOWED_BRIDGE_COMMANDS,
  validateAllowedCommand,
  validateSpawnArgs,
  sanitizeChildEnv,
  validateTrustedSender,
  sanitizeStdinPayload
} = require('../core/policy');
const { metrics, logStructuredError, createErrorLogThrottler } = require('../core/metrics');

const MAX_PROCESSED_MESSAGE_IDS = 2000;
const DOS_DEVICE_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]|CONIN\$|CONOUT\$|CLOCK\$)(\..*)?$/i;

async function pathExistsAsync(filePath) {
  try {
    await fsPromises.lstat(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
}

function sanitizeName(name, fallback = "default") {
  if (typeof name !== "string") return fallback;
  const safeBasename = path.basename(name.replace(/\0/g, '').replace(/\\/g, "/"));
  const clean = safeBasename.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
  if (!clean || DOS_DEVICE_REGEX.test(clean)) {
    return fallback;
  }
  return clean;
}

function trackProcessedId(processedSet, id) {
  if (!id) return;
  if (processedSet.has(id)) return;
  if (processedSet.size >= MAX_PROCESSED_MESSAGE_IDS) {
    const oldest = processedSet.values().next().value;
    if (oldest !== undefined) {
      processedSet.delete(oldest);
    }
  }
  processedSet.add(id);
}

function matchesSessionScope(msg, safeAgent, safeSession, fullAgentTag) {
  if (!msg || typeof msg !== 'object') return false;
  const metaSession = msg.metadata && (msg.metadata.sessionId || msg.metadata.targetSession);
  if (typeof metaSession === 'string' && metaSession.trim()) {
    return sanitizeName(metaSession, '') === safeSession;
  }
  const targetTo = typeof msg.to === 'string' ? msg.to.trim().toLowerCase() : '';
  if (targetTo && targetTo.includes('#')) {
    return targetTo === fullAgentTag;
  }
  const recipient = typeof msg.recipient === 'string' ? msg.recipient.trim().toLowerCase() : '';
  if (recipient && recipient.includes('#')) {
    return recipient === fullAgentTag;
  }
  return true;
}

function startSessionBridge(agentName = 'cli-agent', sessionId = 's-' + Math.random().toString(36).substring(2, 8), command = '', cmdArgs = [], options = {}) {
  const cmdCheck = validateAllowedCommand(command, {
    baseAllowlist: DEFAULT_ALLOWED_BRIDGE_COMMANDS,
    allowedCommands: options && options.allowedCommands,
    envVar: 'INTERCOM_ALLOWED_BRIDGE_COMMANDS',
    context: 'session-bridge command'
  });
  if (!cmdCheck.ok) {
    throw new Error(cmdCheck.reason);
  }

  const argsCheck = validateSpawnArgs(cmdArgs, { command: cmdCheck.basename });
  if (!argsCheck.ok) {
    throw new Error(argsCheck.reason);
  }

  const validatedCommand = cmdCheck.command;
  const validatedArgs = argsCheck.args;

  const safeAgent = sanitizeName(agentName, 'cli-agent');
  const safeSession = sanitizeName(sessionId, 's-' + Math.random().toString(36).substring(2, 8));
  const fullAgentTag = `${safeAgent}#${safeSession}`;
  const sessionDiscreteTarget = validateAgentName(`${safeAgent}-${safeSession}`);
  const agentDiscreteTarget = validateAgentName(safeAgent);
  const meshDir = (options && options.meshDir) || getMeshDir();
  const pollIntervalMs = Number.isFinite(options && options.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : 1000;
  const inboxFile = getInboxFile(safeAgent, meshDir);
  const sessionInboxFile = getInboxFile(`${safeAgent}#${safeSession}`, meshDir);

  console.log(`\n=============================================================`);
  console.log(`🚀 [GLOBAL INTERCOM SESSION BRIDGE ACTIVE]`);
  console.log(`👤 Agent Tag     : ${fullAgentTag.toUpperCase()}`);
  console.log(`🆔 Session ID    : ${sessionId}`);
  console.log(`📁 Session Inbox : ${path.basename(sessionInboxFile)}`);
  console.log(`▶️  Running CLI   : ${validatedCommand} ${validatedArgs.join(' ')}`);
  console.log(`=============================================================\n`);

  const child = spawn(validatedCommand, validatedArgs, {
    stdio: ['pipe', process.stdout, process.stderr],
    shell: false,
    env: sanitizeChildEnv(process.env)
  });

  let closed = false;
  let childClosed = false;
  let errorNotified = false;
  let activePollPromise = null;

  const safeWriteStdin = (line) => {
    if (closed || childClosed || !child.stdin || typeof child.stdin.write !== 'function') return false;
    if (child.stdin.destroyed || child.stdin.writable === false) return false;
    const sanitized = sanitizeStdinPayload(String(line ?? ''));
    if (!sanitized.ok) {
      console.error(`[Session Bridge] ${sanitized.reason}`);
      return false;
    }
    try {
      child.stdin.write(sanitized.value + '\n');
      return true;
    } catch {
      return false;
    }
  };

  if (child.stdin && typeof child.stdin.on === 'function') {
    child.stdin.on('error', (err) => {
      if (err && err.code !== 'EPIPE') {
        console.error(`[Session Bridge stdin error]: ${err.message}`);
      }
    });
  }

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    safeWriteStdin(line);
  });

  const processedMessageIds = new Set();
  const rejectedMessageIds = new Set();
  const pollLogThrottler = createErrorLogThrottler();
  let isPolling = false;

  const recordPollError = (event, operation, key, err) => {
    metrics.recordBackgroundError('session_bridge');
    pollLogThrottler.log(`${event}:${key}`, {
      subsystem: 'session_bridge',
      event,
      operation,
      err
    });
  };

  const logRejectedOnce = (msgId, reason) => {
    const key = msgId ? String(msgId) : reason;
    if (rejectedMessageIds.has(key)) return;
    trackProcessedId(rejectedMessageIds, key);
    console.error(`[Session Bridge] ${reason}`);
  };

  async function markLegacyIdsRead(filePath, lockKey, idsSet) {
    if (!idsSet || idsSet.size === 0 || !(await pathExistsAsync(filePath))) return;
    await withLock(lockKey, async () => {
      try {
        await assertNoSymlinkPath(filePath, meshDir);
        if (!(await pathExistsAsync(filePath))) return;
        const raw = await safeReadFile(filePath, 'utf8', { baseDir: meshDir });
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return;
        let changed = false;
        for (const item of list) {
          if (item && item.id !== undefined && item.id !== null && idsSet.has(String(item.id)) && !item.read) {
            item.read = true;
            changed = true;
          }
        }
        if (changed) {
          await atomicWriteFile(filePath, JSON.stringify(list, null, 2), { baseDir: meshDir });
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        recordPollError('legacy_mark_read_error', 'markLegacyIdsRead', filePath, err);
      }
    }, { meshDir });
  }

  async function runPollCycle() {
    try {
      // 0. Discrete Inbox Polling (Safe-Path Mesh) using validated identifiers only
      const discreteTargets = sessionDiscreteTarget === agentDiscreteTarget
        ? [agentDiscreteTarget]
        : [sessionDiscreteTarget, agentDiscreteTarget];

      for (const target of discreteTargets) {
        if (closed || childClosed) break;
        try {
          const now = Date.now();
          const discreteMsgs = await readInboxAsync(target, { meshDir, deliverableOnly: true, now });
          const legacyReadIds = new Set();
          for (const msg of discreteMsgs) {
            if (isSuppressedEnvelope(msg, now)) continue;
            if (target === agentDiscreteTarget && !matchesSessionScope(msg, safeAgent, safeSession, fullAgentTag)) {
              continue;
            }
            if (msg.id && processedMessageIds.has(msg.id)) continue;

            const rawSender = msg.sender || msg.from;
            const senderCheck = validateTrustedSender(rawSender, { trustedSenders: options && options.trustedSenders });
            if (!senderCheck.ok) {
              logRejectedOnce(msg.id, senderCheck.reason);
              continue;
            }

            const rawText = (msg.payload && msg.payload.message)
              || msg.message
              || (typeof msg.payload === 'string' ? msg.payload : (msg.payload && msg.payload.text ? msg.payload.text : JSON.stringify(msg.payload || '')));

            const payloadCheck = sanitizeStdinPayload(String(rawText ?? ''));
            if (!payloadCheck.ok) {
              logRejectedOnce(msg.id, payloadCheck.reason);
              continue;
            }

            console.log(`\n⚡ [INJECTING TASK FROM ${senderCheck.sender.toUpperCase()}] ──► ${fullAgentTag}`);
            const written = safeWriteStdin(payloadCheck.value);
            if (!written) {
              continue;
            }

            if (msg.id) {
              trackProcessedId(processedMessageIds, msg.id);
              // Acknowledge discrete message only after confirmed stdin write
              let acked = false;
              try {
                acked = await ackMessage(target, String(msg.id), { unlink: false, meshDir });
              } catch (err) {
                if (err instanceof SecurityError) throw err;
                recordPollError('discrete_ack_error', 'ackMessage', `${target}:${msg.id}`, err);
              }
              if (!acked) {
                legacyReadIds.add(String(msg.id));
              }
            }
          }

          if (legacyReadIds.size > 0) {
            const legacyFile = target === sessionDiscreteTarget ? sessionInboxFile : inboxFile;
            const lockKey = target === sessionDiscreteTarget
              ? getLegacyInboxLockKey(`${safeAgent}#${safeSession}`)
              : getLegacyInboxLockKey(safeAgent);
            await markLegacyIdsRead(legacyFile, lockKey, legacyReadIds);
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
          recordPollError('discrete_poll_error', 'pollDiscreteInbox', target, err);
        }
      }

      // 1. Session specific legacy fallback (write-gated persistence)
      if (!closed && !childClosed && (await pathExistsAsync(sessionInboxFile))) {
        await withLock(getLegacyInboxLockKey(`${safeAgent}#${safeSession}`), async () => {
          try {
            await assertNoSymlinkPath(sessionInboxFile, meshDir);
            if (!(await pathExistsAsync(sessionInboxFile))) return;
            const dataStr = await safeReadFile(sessionInboxFile, 'utf8', { baseDir: meshDir });
            const data = JSON.parse(dataStr);
            if (!Array.isArray(data)) return;
            let modified = false;

            const now = Date.now();
            for (const msg of data) {
              if (isSuppressedEnvelope(msg, now)) continue;
              if (msg.id && processedMessageIds.has(msg.id)) continue;

              const rawSender = msg.sender || msg.from;
              const senderCheck = validateTrustedSender(rawSender, { trustedSenders: options && options.trustedSenders });
              if (!senderCheck.ok) {
                logRejectedOnce(msg.id, senderCheck.reason);
                continue;
              }

              const payloadCheck = sanitizeStdinPayload(String(msg.message || ''));
              if (!payloadCheck.ok) {
                logRejectedOnce(msg.id, payloadCheck.reason);
                continue;
              }

              console.log(`\n⚡ [INJECTING TASK FROM ${senderCheck.sender.toUpperCase()}] ──► ${fullAgentTag}`);
              const written = safeWriteStdin(payloadCheck.value);
              if (!written) {
                continue;
              }

              if (msg.id) trackProcessedId(processedMessageIds, msg.id);
              msg.read = true;
              modified = true;
            }

            if (modified) {
              await atomicWriteFile(sessionInboxFile, JSON.stringify(data, null, 2), { baseDir: meshDir });
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordPollError('session_legacy_poll_error', 'pollSessionLegacyInbox', sessionInboxFile, err);
          }
        }, { meshDir });
      }

      // 2. Targeted general legacy fallback (write-gated persistence)
      if (!closed && !childClosed && (await pathExistsAsync(inboxFile))) {
        await withLock(getLegacyInboxLockKey(safeAgent), async () => {
          try {
            await assertNoSymlinkPath(inboxFile, meshDir);
            if (!(await pathExistsAsync(inboxFile))) return;
            const allMsgsStr = await safeReadFile(inboxFile, 'utf8', { baseDir: meshDir });
            const allMsgs = JSON.parse(allMsgsStr);
            if (!Array.isArray(allMsgs)) return;
            let modified = false;
            const agentLower = String(agentName || safeAgent).toLowerCase();

            const now = Date.now();
            for (const m of allMsgs) {
              if (isSuppressedEnvelope(m, now)) continue;
              if (!matchesSessionScope(m, safeAgent, safeSession, fullAgentTag)) {
                continue;
              }
              const targetTo = typeof m.to === 'string' ? m.to.toLowerCase() : '';
              if (!targetTo) continue;

              if (targetTo === fullAgentTag || targetTo === agentLower || targetTo === safeAgent) {
                if (targetTo === fullAgentTag || !targetTo.includes('#')) {
                  if (m.id && processedMessageIds.has(m.id)) {
                    m.read = true;
                    modified = true;
                    continue;
                  }

                  const rawSender = m.sender || m.from;
                  const senderCheck = validateTrustedSender(rawSender, { trustedSenders: options && options.trustedSenders });
                  if (!senderCheck.ok) {
                    logRejectedOnce(m.id, senderCheck.reason);
                    continue;
                  }

                  const payloadCheck = sanitizeStdinPayload(String(m.message || ''));
                  if (!payloadCheck.ok) {
                    logRejectedOnce(m.id, payloadCheck.reason);
                    continue;
                  }

                  console.log(`\n⚡ [INJECTING TASK FROM ${senderCheck.sender.toUpperCase()}] ──► ${fullAgentTag}`);
                  const written = safeWriteStdin(payloadCheck.value);
                  if (!written) {
                    continue;
                  }

                  if (m.id) trackProcessedId(processedMessageIds, m.id);
                  m.read = true;
                  modified = true;
                }
              }
            }

            if (modified) {
              await atomicWriteFile(inboxFile, JSON.stringify(allMsgs, null, 2), { baseDir: meshDir });
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            recordPollError('general_legacy_poll_error', 'pollGeneralLegacyInbox', inboxFile, err);
          }
        }, { meshDir });
      }
    } finally {
      isPolling = false;
    }
  }

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pollInterval);
    try { rl.close(); } catch {}
    try { process.stdin.pause(); } catch {}
  };

  const notifyErrorOnce = (err) => {
    if (errorNotified) return;
    errorNotified = true;
    if (options && typeof options.onError === 'function') {
      options.onError(err);
    }
  };

  const handlePollError = (err) => {
    childClosed = true;
    cleanup();
    try { child.kill('SIGTERM'); } catch {}
    metrics.recordBackgroundError('session_bridge');
    logStructuredError({
      subsystem: 'session_bridge',
      event: 'poll_fatal_error',
      operation: 'runPollCycle',
      err
    });
    console.error(`\n[Session Bridge] Polling error: ${err && err.message ? err.message : String(err)}`);
    notifyErrorOnce(err);
  };

  const pollInterval = setInterval(() => {
    if (closed || childClosed || isPolling) return;
    isPolling = true;
    const p = runPollCycle()
      .catch(handlePollError)
      .finally(() => {
        if (activePollPromise === p) {
          activePollPromise = null;
        }
      });
    activePollPromise = p;
  }, pollIntervalMs);
  if (typeof pollInterval.unref === 'function') {
    pollInterval.unref();
  }

  child.on('error', (err) => {
    childClosed = true;
    cleanup();
    console.error(`\n[Session Bridge] Child process error: ${err.message}`);
    notifyErrorOnce(err);
  });

  child.on('close', (code) => {
    childClosed = true;
    clearInterval(pollInterval);
    const finishClose = () => {
      cleanup();
      console.log(`\n[Session Bridge] Process closed with exit code ${code}`);
      if (options && typeof options.onClose === 'function') {
        options.onClose(code);
      }
    };
    if (activePollPromise) {
      activePollPromise.then(finishClose, finishClose);
    } else {
      finishClose();
    }
  });

  return {
    child,
    pollOnce: () => {
      if (closed || childClosed) return Promise.resolve();
      if (activePollPromise) return activePollPromise;
      isPolling = true;
      const p = runPollCycle().finally(() => {
        if (activePollPromise === p) {
          activePollPromise = null;
        }
      });
      activePollPromise = p;
      return p;
    },
    stop: () => {
      childClosed = true;
      cleanup();
      try { child.kill('SIGTERM'); } catch {}
    }
  };
}

module.exports = { startSessionBridge, sanitizeName, trackProcessedId, matchesSessionScope };

if (require.main === module) {
  const args = process.argv.slice(2);
  let agent = 'cli-agent';
  let sessionId = 's-' + Math.random().toString(36).substring(2, 8);
  let trustedSenders;
  let cmdIndex = args.indexOf('--');

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--agent' && args[i + 1]) agent = args[i + 1].toLowerCase();
    if (args[i] === '--session' && args[i + 1]) sessionId = args[i + 1];
    if (args[i] === '--trusted-senders' && args[i + 1]) {
      trustedSenders = args[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }

  const commandArgs = cmdIndex !== -1 ? args.slice(cmdIndex + 1) : [];
  if (commandArgs.length === 0) {
    console.error('[Session Bridge] Policy guardrail rejected startup: an explicit allowlisted command is required after "--"');
    process.exit(1);
  }

  try {
    startSessionBridge(agent, sessionId, commandArgs[0], commandArgs.slice(1), {
      trustedSenders,
      onClose: (code) => process.exit(code ?? 0),
      onError: () => process.exit(1)
    });
  } catch (err) {
    console.error(`[Session Bridge] ${err.message}`);
    process.exit(1);
  }
}
