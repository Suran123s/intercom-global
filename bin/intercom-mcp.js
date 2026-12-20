#!/usr/bin/env node
// bin/intercom-mcp.js - MCP Server Executable Binary
const { startMcpServer } = require('../src/mcp/server');

// Start MCP server first (installs stdout -> stderr guard).
// Background scraping is strictly opt-in via INTERCOM_ENABLE_LIVE_SYNC=1|true.
startMcpServer();
if (process.env.INTERCOM_ENABLE_LIVE_SYNC === '1' || process.env.INTERCOM_ENABLE_LIVE_SYNC === 'true') {
  try {
    const { scheduleBackgroundSync } = require('../src/live-scraper');
    scheduleBackgroundSync({ mode: 'subprocess' });
  } catch {}
}
