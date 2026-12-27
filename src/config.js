// src/config.js - Central Configuration & Environment Resolver
const path = require('path');
const os = require('os');
const { isLoopbackHostname, readSafeJsonConfigSync } = require('./core/policy');

const USER_HOME = os.homedir();
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_PORT = 4150;

/**
 * Resolves the active mesh directory dynamically from INTERCOM_MESH_DIR or default ROOT_DIR/mesh.
 * @returns {string}
 */
function getMeshDir() {
  const configured = process.env.INTERCOM_MESH_DIR && process.env.INTERCOM_MESH_DIR.trim();
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
  }
  return path.join(ROOT_DIR, 'mesh');
}

/**
 * Resolves the active daemon HTTP port dynamically from INTERCOM_PORT with numeric validation.
 * @returns {number}
 */
function getPort() {
  const raw = process.env.INTERCOM_PORT;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = parseInt(String(raw).trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_PORT;
}

/**
 * Resolves the durability fsync policy from INTERCOM_FSYNC_MODE.
 * Supports 'relaxed' (default for local inbox writes) and 'strict' (per-message handle.sync()).
 * @returns {'relaxed'|'strict'}
 */
function getFsyncMode() {
  const raw = process.env.INTERCOM_FSYNC_MODE;
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'strict') {
    return 'strict';
  }
  return 'relaxed';
}

function sanitizePipeSegment(value) {
  return value
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase() || 'default';
}

function getAgentDirPath() {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) {
    return path.join(USER_HOME, '.pi', 'agent');
  }
  return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
}

function getBrokerConnectTarget(options = {}) {
  const agentDir = getAgentDirPath();
  const intercomDir = path.join(agentDir, 'intercom');
  const platform = (options && options.platform) || process.platform;

  // Check if TCP mode is configured or port file exists
  const isTcp = (platform === 'win32' && (process.env.PI_INTERCOM_TRANSPORT === 'tcp' || process.env.PI_INTERCOM_TCP === '1' || process.env.PI_INTERCOM_TCP === 'true'));
  const portFile = path.join(intercomDir, 'broker.port.json');

  if (isTcp) {
    const loaded = readSafeJsonConfigSync(portFile, { baseDir: agentDir });
    if (loaded.ok && loaded.data && typeof loaded.data === 'object' && !Array.isArray(loaded.data)) {
      const host = typeof loaded.data.host === 'string' ? loaded.data.host.trim() : '';
      const port = loaded.data.port;
      if (isLoopbackHostname(host) && Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { host, port };
      }
      console.warn(`[Config] Ignoring invalid broker.port.json endpoint: host="${host}" port=${String(port)}`);
    } else if (!loaded.ok && loaded.code !== 'ENOENT') {
      console.warn(`[Config] Ignoring unsafe broker.port.json: ${loaded.reason}`);
    }
  }

  if (platform === 'win32') {
    return `\\\\.\\pipe\\pi-intercom-${sanitizePipeSegment(agentDir)}`;
  }

  return path.join(intercomDir, 'broker.sock');
}

module.exports = {
  USER_HOME,
  ROOT_DIR,
  getMeshDir,
  getPort,
  getFsyncMode,
  getAgentDirPath,
  getBrokerConnectTarget,
  get MESH_DIR() {
    return getMeshDir();
  },
  get PORT() {
    return getPort();
  },
  get FSYNC_MODE() {
    return getFsyncMode();
  },
  get PI_PIPE_NAME() {
    return getBrokerConnectTarget();
  }
};
