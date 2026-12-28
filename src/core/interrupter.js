// src/core/interrupter.js - 3-Tier Real-Time Agent Interruption Engine
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { getMeshDir, getPort } = require('../config');
const { MessageEnvelope } = require('./message');
const {
  writeMessage,
  validateAgentName,
  retryNtfsOperation,
  atomicWriteFile,
  safeMkdir,
  safeReadFile,
  safeRename,
  DIR_MODE
} = require('./mesh');
const { getAgentAuthHeaders } = require('./auth');
const { metrics, logStructuredError } = require('./metrics');

const MAX_HTTP_RESPONSE_BYTES = 64 * 1024; // 64 KB bounded daemon response cap

/**
 * Verifies that an interruptAgent result durably persisted both Safe-Path artifacts
 * (inbox envelope and .flag file) with no mesh error.
 * @param {object} interruptResult
 * @returns {boolean}
 */
function isSafePathInterruptPersisted(interruptResult) {
  if (!interruptResult || interruptResult.interrupted !== true) return false;
  const d = interruptResult.details;
  if (!d || typeof d !== 'object') return false;
  if (d.meshError) return false;
  const tiers = Array.isArray(d.tiersExecuted) ? d.tiersExecuted : [];
  return tiers.includes('safe_path_envelope') && tiers.includes('safe_path_flag_file');
}

/**
 * Builds a structured HTTP error for failed Safe-Path interrupt persistence.
 * SecurityError maps to HTTP 400; other filesystem errors map to HTTP 500.
 * @param {object} interruptResult
 * @returns {Error}
 */
function createSafePathInterruptError(interruptResult) {
  const d = interruptResult && interruptResult.details ? interruptResult.details : {};
  const isSecurity = d.meshErrorName === 'SecurityError';
  const message = d.meshError || 'Safe-Path interrupt persistence failed (envelope or flag file missing)';
  const err = new Error(message);
  err.name = isSecurity ? 'SecurityError' : 'Error';
  err.statusCode = isSecurity ? 400 : 500;
  err.details = interruptResult;
  return err;
}

/**
 * Strips ANSI escape sequences and ASCII control characters from PTY steering text.
 * @param {string} text
 * @returns {string}
 */
function sanitizePtyText(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
}

class Interrupter {
  constructor(options = {}) {
    this._explicitPort = options.port !== undefined ? options.port : undefined;
    this._explicitDaemonUrl = options.daemonUrl || undefined;
    this._explicitMeshDir = options.meshDir || undefined;
  }

  get port() {
    return this._explicitPort !== undefined ? this._explicitPort : getPort();
  }

  get daemonUrl() {
    return this._explicitDaemonUrl || `http://127.0.0.1:${this.port}`;
  }

  get interruptsDir() {
    return path.join(this._explicitMeshDir || getMeshDir(), 'interrupts');
  }

  /**
   * 3-tier agent interruption
   * @param {string} target Target agent identifier
   * @param {string} reason Interruption reason / steering instructions
   * @param {object} options { mode: 'auto'|'pty'|'jsonrpc'|'mesh', childProcess, stream, requestId }
   * @returns {Promise<{ interrupted: boolean, method: string, details: object }>}
   */
  async interruptAgent(target, reason, options = {}) {
    const cleanTarget = validateAgentName(target);
    const hasExplicitSender = options.sender !== undefined && options.sender !== null && String(options.sender).trim() !== '';
    const cleanSender = hasExplicitSender ? validateAgentName(String(options.sender)) : 'supervisor';
    const mode = options.mode || 'auto';
    const timestamp = new Date().toISOString();
    const details = { target: cleanTarget, sender: cleanSender, reason, timestamp, tiersAttempted: [], tiersExecuted: [] };

    // --- Tier 1: PTY / Terminal Mode (Stdin Preemption) ---
    if (mode === 'pty' || (mode === 'auto' && options.childProcess && options.childProcess.stdin && !options.isJsonRpc)) {
      details.tiersAttempted.push('pty_stdin_preemption');
      metrics.recordInterruptOutcome('pty_stdin_preemption', 'attempted');
      try {
        const child = options.childProcess;
        if (child && child.stdin && !child.stdin.destroyed) {
          // ASCII 0x03 (Ctrl+C / End-of-Text)
          child.stdin.write('\x03');
          // Steering payload (sanitized against control/escape sequence injection)
          const safeReason = sanitizePtyText(reason);
          child.stdin.write(`\n[INTERRUPT]: User commanded pivot: ${safeReason}\n`);
          details.tiersExecuted.push('pty_stdin_preemption');
          metrics.recordInterruptOutcome('pty_stdin_preemption', 'succeeded');
        } else {
          metrics.recordInterruptOutcome('pty_stdin_preemption', 'failed');
        }
      } catch (e) {
        details.ptyError = e.message;
        metrics.recordInterruptOutcome('pty_stdin_preemption', 'failed');
        logStructuredError({
          event: 'interrupt_pty_failed',
          subsystem: 'interrupter',
          err: e,
          message: `PTY stdin preemption failed for ${cleanTarget}: ${e.message}`
        });
      }
    }

    // --- Tier 2: Headless Stdio / JSON-RPC Mode ---
    // CRITICAL INVARIANT: Strictly NO raw \x03 on JSON-RPC pipes!
    const hasLiveStream = Boolean(options.stream && !options.stream.destroyed);
    if (mode === 'jsonrpc' || (mode === 'auto' && (options.isJsonRpc || options.stream))) {
      details.tiersAttempted.push('jsonrpc_in_band_cancellation');
      metrics.recordInterruptOutcome('jsonrpc_in_band_cancellation', 'attempted');
      try {
        if (hasLiveStream) {
          const cancelEnvelope = {
            jsonrpc: "2.0",
            method: "$/cancelRequest",
            params: { id: options.requestId || "active" }
          };
          options.stream.write(JSON.stringify(cancelEnvelope) + '\n');
          details.tiersExecuted.push('jsonrpc_in_band_cancellation');
          metrics.recordInterruptOutcome('jsonrpc_in_band_cancellation', 'succeeded');
        } else {
          metrics.recordInterruptOutcome('jsonrpc_in_band_cancellation', 'failed');
        }
      } catch (e) {
        details.jsonRpcError = e.message;
        metrics.recordInterruptOutcome('jsonrpc_in_band_cancellation', 'failed');
        logStructuredError({
          event: 'interrupt_jsonrpc_failed',
          subsystem: 'interrupter',
          err: e,
          message: `JSON-RPC cancellation failed for ${cleanTarget}: ${e.message}`
        });
      }
    }

    // Out-of-band HTTP Daemon Interruption
    let httpSuccess = false;
    let httpAuthDenied = false;
    if (!options.skipHttp && (mode === 'auto' || mode === 'jsonrpc')) {
      details.tiersAttempted.push('out_of_band_http_daemon');
      metrics.recordInterruptOutcome('out_of_band_http_daemon', 'attempted');
      const httpResult = await this.sendHttpInterrupt(cleanTarget, reason, { ...options, sender: cleanSender });
      if (httpResult && httpResult.ok) {
        httpSuccess = true;
        details.tiersExecuted.push('out_of_band_http_daemon');
        // Record only tiers confirmed in the verified HTTP 200 daemon response
        for (const tier of httpResult.tiersExecuted) {
          if (!details.tiersExecuted.includes(tier)) {
            details.tiersExecuted.push(tier);
          }
        }
      } else if (httpResult && httpResult.unreachable) {
        details.httpDaemonNotice = 'Daemon offline or unreachable; Safe-Path file-mesh will deliver interrupt';
      } else if (httpResult && (httpResult.statusCode === 401 || httpResult.statusCode === 403)) {
        httpAuthDenied = true;
        const errMsg = httpResult.error || `HTTP ${httpResult.statusCode}`;
        details.httpError = errMsg;
        details.httpStatusCode = httpResult.statusCode;
        details.httpDaemonNotice = `Daemon HTTP interrupt rejected with HTTP ${httpResult.statusCode} (${errMsg}); refusing Safe-Path file-mesh fallback`;
      } else {
        const errMsg = (httpResult && httpResult.error) ||
          (httpResult && httpResult.statusCode ? `HTTP ${httpResult.statusCode}` : 'Daemon HTTP interrupt failed');
        details.httpError = errMsg;
        if (httpResult && Number.isInteger(httpResult.statusCode)) {
          details.httpStatusCode = httpResult.statusCode;
        }
        details.httpDaemonNotice = `Daemon HTTP interrupt failed (${errMsg}); Safe-Path file-mesh will attempt fallback`;
      }
    }

    // --- Tier 3: Safe-Path File-Mesh Interrupt Flag (Zero-Loss Guarantee) ---
    const jsonRpcFallbackNeeded = mode === 'jsonrpc' && !hasLiveStream;
    if (!httpAuthDenied && (mode === 'mesh' || mode === 'auto' || jsonRpcFallbackNeeded || options.fallbackToMesh)) {
      details.tiersAttempted.push('mesh');
      metrics.recordInterruptOutcome('mesh', 'attempted');
      try {
        if (!httpSuccess) {
          const meshDir = this._explicitMeshDir || getMeshDir();
          // 1. Write high-priority interrupt envelope to inbox only if not already written by daemon
          const interruptEnvelope = MessageEnvelope.create({
            sender: cleanSender,
            recipient: cleanTarget,
            type: 'interrupt',
            priority: 'CRITICAL',
            payload: {
              action: 'ABORT_ACTIVE_TASK',
              reason: reason || 'Immediate user redirection requested',
              timestamp
            }
          });

          await writeMessage(cleanTarget, interruptEnvelope, { meshDir });
          if (!details.tiersExecuted.includes('mesh')) {
            details.tiersExecuted.push('mesh');
          }
          details.tiersExecuted.push('safe_path_envelope');

          // 2. Write atomic interrupt flag file only if not already written by daemon
          const dir = this.interruptsDir;
          await safeMkdir(dir, { recursive: true, mode: DIR_MODE, baseDir: meshDir });
          const flagFile = path.join(dir, `${cleanTarget}.flag`);
          const flagContent = JSON.stringify({
            target: cleanTarget,
            sender: cleanSender,
            reason,
            timestamp,
            active: true
          }, null, 2);

          await atomicWriteFile(flagFile, flagContent, { baseDir: meshDir });
          if (!details.tiersExecuted.includes('mesh')) {
            details.tiersExecuted.push('mesh');
          }
          if (!details.tiersExecuted.includes('safe_path_flag_file')) {
            details.tiersExecuted.push('safe_path_flag_file');
          }
          metrics.recordInterruptOutcome('mesh', 'succeeded');
        }
      } catch (e) {
        details.meshError = e && e.message ? e.message : String(e);
        if (e && e.name) {
          details.meshErrorName = e.name;
        }
        if (e && e.code) {
          details.meshErrorCode = e.code;
        }
        metrics.recordInterruptOutcome('mesh', 'failed');
        logStructuredError({
          event: 'interrupt_mesh_failed',
          subsystem: 'interrupter',
          err: e,
          message: `Safe-Path file-mesh interrupt failed for ${cleanTarget}: ${details.meshError}`
        });
      }
    }

    const interrupted = details.tiersExecuted.length > 0;
    return {
      interrupted,
      method: details.tiersExecuted.join('+') || 'none',
      details
    };
  }

  /**
   * Sends an out-of-band interrupt via local loopback HTTP daemon and verifies
   * the bounded JSON response body confirms Safe-Path persistence.
   * @returns {Promise<{ ok: boolean, statusCode: number|null, body: object|null, tiersExecuted: string[], error: string|null, unreachable: boolean }>}
   */
  async sendHttpInterrupt(target, reason, options = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result, meta = {}) => {
        if (settled) return;
        settled = true;
        if (result && result.ok) {
          metrics.recordInterruptOutcome('out_of_band_http_daemon', 'succeeded');
        } else if (meta.outcome === 'timeout') {
          metrics.recordInterruptOutcome('out_of_band_http_daemon', 'timeout');
          logStructuredError({
            event: 'interrupt_http_timeout',
            subsystem: 'interrupter',
            errorCode: 'ETIMEDOUT',
            message: `HTTP daemon interrupt timed out for ${target}`
          });
        } else {
          metrics.recordInterruptOutcome('out_of_band_http_daemon', 'failed');
          logStructuredError({
            event: 'interrupt_http_failed',
            subsystem: 'interrupter',
            ...(result && Number.isInteger(result.statusCode) ? { statusCode: result.statusCode } : {}),
            ...(meta.err ? { err: meta.err } : {}),
            message: `HTTP daemon interrupt failed for ${target}: ${(result && result.error) || 'request error'}`
          });
        }
        resolve(result);
      };

      const payload = JSON.stringify({
        agent: target,
        reason,
        options: { ...options, childProcess: undefined, stream: undefined }
      });

      const req = http.request({
        hostname: '127.0.0.1',
        port: this.port,
        path: '/api/intercom/interrupt',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...getAgentAuthHeaders(this.port, this._explicitMeshDir)
        },
        timeout: Number.isFinite(options.httpTimeoutMs) && options.httpTimeoutMs > 0 ? options.httpTimeoutMs : 1500
      }, (res) => {
        const statusCode = res.statusCode || 0;
        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
            res.destroy();
            req.destroy();
            finish({
              ok: false,
              statusCode,
              body: null,
              tiersExecuted: [],
              error: 'Daemon interrupt response exceeded maximum size',
              unreachable: false
            });
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          if (rawBody.length > 0) {
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              finish({
                ok: false,
                statusCode,
                body: null,
                tiersExecuted: [],
                error: statusCode >= 200 && statusCode < 300
                  ? 'Invalid JSON response from daemon interrupt endpoint'
                  : `HTTP ${statusCode}`,
                unreachable: false
              });
              return;
            }
          }

          if (statusCode !== 200) {
            const errMsg = (parsed && typeof parsed === 'object' && (
              (typeof parsed.error === 'string' && parsed.error) ||
              (parsed.details && parsed.details.details && parsed.details.details.meshError)
            )) || `HTTP ${statusCode}`;
            finish({
              ok: false,
              statusCode,
              body: parsed,
              tiersExecuted: [],
              error: errMsg,
              unreachable: false
            });
            return;
          }

          if (
            !parsed ||
            typeof parsed !== 'object' ||
            parsed.status !== 'INTERRUPTED' ||
            !isSafePathInterruptPersisted(parsed.details)
          ) {
            const errMsg = (parsed && parsed.details && parsed.details.details && parsed.details.details.meshError) ||
              (parsed && typeof parsed.error === 'string' && parsed.error) ||
              'Daemon interrupt response did not confirm Safe-Path persistence';
            finish({
              ok: false,
              statusCode,
              body: parsed,
              tiersExecuted: [],
              error: errMsg,
              unreachable: false
            });
            return;
          }

          const confirmedTiers = parsed.details.details.tiersExecuted.filter((t) => typeof t === 'string');
          finish({
            ok: true,
            statusCode: 200,
            body: parsed,
            tiersExecuted: confirmedTiers,
            error: null,
            unreachable: false
          });
        });

        res.on('error', (err) => {
          finish({
            ok: false,
            statusCode: null,
            body: null,
            tiersExecuted: [],
            error: (err && err.message) || 'HTTP interrupt response error',
            unreachable: true
          }, { err });
        });

        res.on('close', () => {
          if (!settled && !res.complete) {
            finish({
              ok: false,
              statusCode: null,
              body: null,
              tiersExecuted: [],
              error: 'Daemon closed connection before interrupt response completed',
              unreachable: true
            });
          }
        });
      });

      req.on('error', (err) => {
        finish({
          ok: false,
          statusCode: null,
          body: null,
          tiersExecuted: [],
          error: (err && err.message) || 'Daemon unreachable',
          unreachable: true
        }, { err });
      });

      req.on('timeout', () => {
        finish({
          ok: false,
          statusCode: null,
          body: null,
          tiersExecuted: [],
          error: 'HTTP interrupt request timed out',
          unreachable: true
        }, { outcome: 'timeout' });
        req.destroy();
      });

      req.write(payload);
      req.end();
    });
  }

  /**
   * Checks whether an active interrupt flag exists for the given agent
   */
  hasInterruptFlag(target) {
    const cleanTarget = validateAgentName(target);
    const flagFile = path.join(this.interruptsDir, `${cleanTarget}.flag`);
    return fs.existsSync(flagFile);
  }

  /**
   * Reads and consumes (clears) the interrupt flag for an agent atomically
   */
  async consumeInterruptFlag(target) {
    const cleanTarget = validateAgentName(target);
    const dir = this.interruptsDir;
    const flagFile = path.join(dir, `${cleanTarget}.flag`);
    const claimingFile = path.join(
      dir,
      `.${cleanTarget}.flag.consuming.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    );

    const meshDir = this._explicitMeshDir || getMeshDir();
    try {
      await retryNtfsOperation(() => safeRename(flagFile, claimingFile, { baseDir: meshDir }));
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        metrics.recordInterruptOutcome('flag_consume', 'failed');
        logStructuredError({
          event: 'interrupt_flag_claim_failed',
          subsystem: 'interrupter',
          err,
          message: `Failed to claim interrupt flag for ${cleanTarget}: ${err && err.message ? err.message : 'rename error'}`
        });
      }
      return null;
    }

    try {
      const content = await retryNtfsOperation(() => safeReadFile(claimingFile, 'utf8', { baseDir: meshDir }));
      const parsed = JSON.parse(content);
      metrics.recordInterruptOutcome('flag_consume', 'succeeded');
      return parsed;
    } catch (err) {
      metrics.recordInterruptOutcome('flag_consume', 'failed');
      logStructuredError({
        event: 'interrupt_flag_parse_failed',
        subsystem: 'interrupter',
        err,
        message: `Failed to read or parse interrupt flag for ${cleanTarget}: ${err && err.message ? err.message : 'parse error'}`
      });
      return null;
    } finally {
      try {
        await retryNtfsOperation(() => fs.promises.unlink(claimingFile));
      } catch {}
    }
  }
}

const defaultInterrupter = new Interrupter();

module.exports = {
  Interrupter,
  interruptAgent: (target, reason, options) => defaultInterrupter.interruptAgent(target, reason, options),
  hasInterruptFlag: (target) => defaultInterrupter.hasInterruptFlag(target),
  consumeInterruptFlag: (target) => defaultInterrupter.consumeInterruptFlag(target),
  isSafePathInterruptPersisted,
  createSafePathInterruptError
};
