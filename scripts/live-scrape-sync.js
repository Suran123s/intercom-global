#!/usr/bin/env node
// scripts/live-scrape-sync.js - Thin compatibility shim forwarding to src/live-scrape-sync.js
const syncRunner = require('../src/live-scrape-sync');

module.exports = syncRunner;

if (require.main === module) {
  syncRunner.runSyncCli().catch((err) => {
    if (!process.argv.includes('--quiet') && !process.argv.includes('-q')) {
      console.error(`[LIVE SCRAPE SYNC ERROR]: ${err.message}`);
    }
    process.exitCode = 1;
  });
}
