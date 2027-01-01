/**
 * test/tui-mouse-clickability.test.js
 *
 * Wave 6 Standalone Intercom TUI — Minimalist UX, SGR Mouse Clickability & Layout Suite.
 *
 * Verifies:
 * 1. SGR 1006 Extended Mouse Tracking startup/exit escapes & raw sequence decoding.
 * 2. Full Row-1 Top Bar (top-left sub-tabs, [ + New ], close ×, Tab key, top-right [ ☰ Menu ]).
 * 3. Eliminated fixed left-sidebar clutter by default & Centered `✉ Intercom` Composer.
 * 4. Collapsible RIGHT-side sidebar (hidden by default; right-aligned hitboxes when opened).
 * 5. Target Selector Dropdown (`To: [ @target ▾ ]`) & Live `/` Slash-Command Dropdown.
 * 6. Info [ ↻ Refresh ], Settings telemetry toggles & toggleable Lower-Corner Stats.
 * 7. Deep dark charcoal background palette (`48;5;234m` / `48;5;233m`) & Pure Messaging Invariant.
 */

const { describe, it, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { writeMessage } = require("../src/core/mesh");
const { withIsolatedMeshEnv } = require("./helpers/isolated-env");
const tui = require("../bin/intercom-tui.js");

const TUI_PATH = path.resolve(__dirname, "..", "bin", "intercom-tui.js");
const stripAnsi = (str) => String(str || "").replace(/\x1b\[[0-9;]*m/g, "");

describe("Intercom Global TUI — Wave 6 Minimalist UX & Full Mouse Clickability Suite", () => {
  after(() => {
    tui.destroyScreen();
  });

  beforeEach(() => {
    tui.clearHitboxes();
    tui.setState({
      activeNav: 0,
      rightSidebarOpen: false,
      selectedType: "peer",
      selectedAgent: "jules",
      selectedChannel: "general",
      agentList: ["antigravity", "opencode", "jules", "sentinel", "coordinator"],
      channelList: ["general", "alerts", "handoffs"],
      agentIdx: 2,
      channelIdx: 0,
      subTabs: [{ id: "home", kind: "home", label: "✦ Home", closable: false }],
      activeSubTabIndex: 0,
      composerBuffer: "",
      composerFocused: true,
      targetDropdownOpen: false,
      targetDropdownIndex: 0,
      slashMenuDismissed: false,
      slashSelectedIndex: 0,
      settings: {
        showCornerStats: true,
        readReceipts: true,
        showTimestamps: true,
        darkTheme: true,
        sidebarDefaultOpen: false
      },
      selectedSettingIndex: 0,
      scrollOffset: 0,
      selectedMessageIndex: -1,
      peerFilterActive: false,
      peerFilterQuery: "",
      composerFocusZone: "input",
      zenMode: false,
      agentMeta: {},
      activityLog: [],
      meshStats: { peers: 5, unread: 2, channels: 3, dlq: 0 }
    });
  });

  describe("1. SGR Mouse Protocol Initialization & Source Escapes", () => {
    it("Enables SGR 1006 extended mouse tracking on startup", () => {
      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.match(src, /\\x1b\[\?1000h/, "Must enable SGR basic mouse tracking");
      assert.match(src, /\\x1b\[\?1002h/, "Must enable cell motion mouse tracking");
      assert.match(src, /\\x1b\[\?1006h/, "Must enable SGR 1006 extended mouse coordinates");
    });

    it("Cleans up SGR mouse modes on exit", () => {
      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.match(src, /\\x1b\[\?1000l/);
      assert.match(src, /\\x1b\[\?1002l/);
      assert.match(src, /\\x1b\[\?1006l/);
    });

    it("Decodes raw SGR mouse sequences accurately via parseSgrSequence & sgrRegex", () => {
      const rawPress = "\x1b[<0;24;12M";
      const rawWheel = "\x1b[<64;40;15M";
      const rawRelease = "\x1b[<0;24;12m";

      const press = tui.parseSgrSequence(rawPress);
      assert.equal(press.length, 1);
      assert.deepEqual(press[0], { rawBtn: 0, col: 24, row: 12, isRelease: false });

      const wheel = tui.parseSgrSequence(rawWheel);
      assert.equal(wheel.length, 1);
      assert.equal(wheel[0].rawBtn, 64);

      const rel = tui.parseSgrSequence(rawRelease);
      assert.equal(rel[0].isRelease, true);
    });
  });

  describe("2. Row-1 Full Top Bar (Top-Left Sub-Tabs & Top-Right [ ☰ Menu ])", () => {
    it("Renders top-left sub-tabs, [ + New ], and top-right [ ☰ Menu ] on Row 1", () => {
      const frame = tui.renderFrame(100, 30);
      assert.equal(frame.length, 30);
      const topLine = stripAnsi(frame[0]);

      assert.ok(topLine.includes("[ ✦ Home ]"), "Row 1 must include [ ✦ Home ] sub-tab");
      assert.ok(topLine.includes("[ + New ]"), "Row 1 must include [ + New ] button");
      assert.ok(topLine.includes("[ ☰ Menu ]"), "Row 1 must include top-right [ ☰ Menu ] button");

      const hits = tui.getHitboxes().filter((h) => h.row === 1);
      assert.ok(hits.some((h) => h.action === "switch_subtab"), "Must register switch_subtab hitbox");
      assert.ok(hits.some((h) => h.action === "new_subtab"), "Must register new_subtab hitbox");
      const menuHit = hits.find((h) => h.action === "toggle_sidebar");
      assert.ok(menuHit, "Must register toggle_sidebar hitbox");
      assert.ok(menuHit.startCol > 70, "Menu button must be right-aligned on Row 1");
    });

    it("Clicking [ + New ], sub-tab close ×, and pressing Tab manages sub-tabs cleanly", async () => {
      tui.renderFrame(100, 30);
      const newHit = tui.getHitboxes().find((h) => h.action === "new_subtab");
      assert.ok(newHit);
      await tui.handleHit(newHit.row, newHit.startCol + 1);

      let state = tui.getState();
      assert.equal(state.subTabs.length, 2, "Must open a second sub-tab");
      assert.equal(state.activeSubTabIndex, 1);

      // Tab key cycles back to Home (index 0) and forward again
      await tui.handleKey("", { name: "tab" });
      state = tui.getState();
      assert.equal(state.activeSubTabIndex, 0, "Tab must cycle to [ ✦ Home ]");
      assert.equal(state.activeNav, 0);

      // Re-render to inspect closable sub-tab hitboxes
      tui.renderFrame(100, 30);
      const closeHit = tui.getHitboxes().find((h) => h.action === "close_subtab");
      assert.ok(closeHit, "Closable conversation sub-tab must expose × hitbox");
      await tui.handleHit(closeHit.row, closeHit.startCol);

      state = tui.getState();
      assert.equal(state.subTabs.length, 1, "Closing sub-tab removes it while keeping Home");
      assert.equal(state.subTabs[0].kind, "home");
    });
  });

  describe("3. Eliminated Fixed Left-Sidebar & Centered Composer UX", () => {
    it("Hides sidebar by default and centers composer box on Home view", () => {
      assert.equal(tui.getState().rightSidebarOpen, false, "rightSidebarOpen must default to false");
      assert.deepEqual(tui.renderSidebar(), [], "renderSidebar must return [] when collapsed");

      const frame = tui.renderFrame(100, 30);
      const plainFrame = frame.map(stripAnsi).join("\n");

      assert.ok(!plainFrame.includes("MAILBOXES"), "Fixed left-sidebar clutter must be hidden by default");
      assert.ok(plainFrame.includes("✉ Intercom"), "Centered Home view must show ✉ Intercom heading");
      assert.ok(plainFrame.includes("To: [ @jules ▾ ]"), "Centered composer must render target selector pill");
      assert.ok(plainFrame.includes("[ ↵ Send ]"), "Centered composer must render [ ↵ Send ] button");

      const hits = tui.getHitboxes();
      const targetHit = hits.find((h) => h.action === "toggle_target_dropdown");
      const sendHit = hits.find((h) => h.action === "btn_send");
      const focusHit = hits.find((h) => h.action === "focus_compose");
      assert.ok(targetHit && sendHit && focusHit, "Composer must expose clickable target, send, and input hitboxes");
      // Centered horizontally: target dropdown should start away from col 1 edge
      assert.ok(focusHit.startCol > 10, `Composer box must be horizontally centered (startCol=${focusHit.startCol})`);
    });
  });

  describe("4. Collapsible RIGHT-Side Sidebar (Menu Button & Ctrl+B)", () => {
    it("Opens on the RIGHT side via [ ☰ Menu ] click or Ctrl+B and exposes clickable nav, peers, and channels", async () => {
      tui.renderFrame(100, 30);
      const menuHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      await tui.handleHit(menuHit.row, menuHit.startCol);

      assert.equal(tui.getState().rightSidebarOpen, true);
      tui.renderFrame(100, 30);

      const hits = tui.getHitboxes();
      const navHits = hits.filter((h) => h.action === "nav");
      const peerHits = hits.filter((h) => h.action === "select_agent");
      const chHits = hits.filter((h) => h.action === "select_channel");

      assert.equal(navHits.length, 7, "Right sidebar must expose all 7 navigation categories");
      assert.equal(peerHits.length, 5, "Right sidebar must expose all 5 agent peers");
      assert.equal(chHits.length, 3, "Right sidebar must expose all 3 topic channels");

      // Verify strict RIGHT-side placement (cols > 50 on a 100-col screen)
      for (const h of [...navHits, ...peerHits, ...chHits]) {
        assert.ok(h.startCol > 60, `Sidebar hitbox ${h.action} must render on RIGHT side (startCol=${h.startCol})`);
      }

      // Clicking a peer opens Inbox thread and sub-tab
      const opencodeHit = peerHits.find((h) => h.payload.name === "opencode");
      assert.ok(opencodeHit);
      await tui.handleHit(opencodeHit.row, opencodeHit.startCol + 2);
      assert.equal(tui.getState().selectedAgent, "opencode");
      assert.equal(tui.getState().activeNav, 1);

      // Ctrl+B closes right sidebar
      await tui.handleKey("", { name: "b", ctrl: true });
      assert.equal(tui.getState().rightSidebarOpen, false);
    });
  });

  describe("5. Target Selector Dropdown & Live `/` Slash-Command Dropdown", () => {
    it("Clicking To: [ @target ▾ ] opens real dropdown with Peers, Channels & Refresh", async () => {
      tui.renderFrame(100, 30);
      const toggleHit = tui.getHitboxes().find((h) => h.action === "toggle_target_dropdown");
      await tui.handleHit(toggleHit.row, toggleHit.startCol + 1);
      assert.equal(tui.getState().targetDropdownOpen, true);

      const frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("Select Target"), "Target dropdown overlay must render");
      assert.ok(frame.includes("↻ Refresh"), "Target dropdown must include [ ↻ Refresh ]");

      const alertsHit = tui.getHitboxes().find(
        (h) => h.action === "select_target_option" && h.payload.type === "channel" && h.payload.name === "alerts"
      );
      assert.ok(alertsHit, "Must register hitbox for #alerts inside target dropdown");
      await tui.handleHit(alertsHit.row, alertsHit.startCol + 1);

      const state = tui.getState();
      assert.equal(state.selectedType, "channel");
      assert.equal(state.selectedChannel, "alerts");
      assert.equal(state.targetDropdownOpen, false);
    });

    it("Typing `/` displays live filterable slash-command menu navigable by arrows/click/Enter", async () => {
      tui.setState({ composerBuffer: "/s" });
      const filtered = tui.getFilteredSlashCommands("/s");
      assert.ok(filtered.some((c) => c.cmd === "/settings"), "Filter `/s` must include /settings");
      assert.ok(!filtered.some((c) => c.cmd === "/peers"), "Filter `/s` must exclude /peers");

      const frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("/ Commands"), "Composer starting with `/` must render live slash dropdown");
      assert.ok(frame.includes("/settings"), "Filtered slash command must be visible in dropdown");

      const setHit = tui.getHitboxes().find(
        (h) => h.action === "select_slash_command" && h.payload.cmd === "/settings"
      );
      assert.ok(setHit, "Slash command row must have clickable hitbox");
      await tui.handleHit(setHit.row, setHit.startCol + 1);

      assert.equal(tui.getState().activeNav, 5, "Selecting /settings opens Settings view");
      assert.equal(tui.getState().composerBuffer, "", "Executing non-arg slash command clears prompt");
    });
  });

  describe("6. Info Refresh, Settings Toggles & Toggleable Lower-Corner Stats", () => {
    it("Info view renders mesh stats and clickable [ ↻ Refresh ] button", async () => {
      tui.setState({ activeNav: 4 }); // Info
      const frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("Intercom Mesh Health & System Info"));
      assert.ok(frame.includes("[ ↻ Refresh ]"));
      assert.ok(tui.getHitboxes().some((h) => h.action === "btn_refresh"));
    });

    it("Settings view toggles Lower-Corner Stats ON/OFF interactively", async () => {
      let frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("Peers: 5 · Unread: 2 · Ch: 3 · DLQ: 0"), "Lower-corner stats visible when enabled");

      tui.setState({ activeNav: 5 }); // Settings
      tui.renderFrame(100, 30);
      const statsToggleHit = tui.getHitboxes().find(
        (h) => h.action === "toggle_setting" && h.payload.key === "showCornerStats"
      );
      assert.ok(statsToggleHit, "Corner Stats toggle row must be clickable");
      await tui.handleHit(statsToggleHit.row, statsToggleHit.startCol + 2);

      assert.equal(tui.getState().settings.showCornerStats, false);
      frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(!frame.includes("Peers: 5 · Unread: 2"), "Lower-corner stats hidden when toggled OFF");
    });
  });

  describe("7. Aesthetics & Pure Messaging Invariants", () => {
    it("Uses deep dark charcoal background palette (color 234 / #0d1117)", () => {
      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.ok(src.includes("48;5;234m"), "Main panel must use #0d1117 / xterm-234 background");
      assert.ok(src.includes("48;5;233m"), "Sidebar / header must use deep contrast 233 background");
    });

    it("Maintains 100% pure messaging focus without delegation or execution flags", () => {
      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.ok(!src.includes("--async-execution"), "TUI must never contain --async-execution");
      assert.ok(!src.includes("execute_dispatch"), "TUI must never contain execute_dispatch");
      assert.ok(!src.includes("task_flags"), "TUI must never contain task_flags");
    });
  });

  describe("8. Hitbox Precision, Narrow Panes & Dropdown Z-Order Fixes", () => {
    it("Info view [ View Activity ] trailing bracket is clickable and opens Activity view", async () => {
      tui.setState({
        activeNav: 4,
        activityLog: ["[10:00:00] Sent -> @jules: ping"]
      });
      const frame = tui.renderFrame(100, 30).map(stripAnsi);
      const actHit = tui.getHitboxes().find((h) => h.action === "open_activity");
      assert.ok(actHit, "open_activity hitbox must be registered");

      const rowStr = frame[actHit.row - 1];
      assert.equal(rowStr.slice(actHit.startCol - 1, actHit.endCol), "[ View Activity ]");

      // Specifically test the trailing `]` column
      const matched = tui.hitTest(actHit.row, actHit.endCol);
      assert.ok(matched && matched.action === "open_activity", "Trailing ] of [ View Activity ] must hit open_activity");
      await tui.handleHit(actHit.row, actHit.endCol);
      assert.equal(tui.getState().activeNav, 7);
    });

    it("Narrow panes (cols < 60, mainWidth < 55) render responsive labels without overflowing sidebar or shifting hitboxes", () => {
      tui.setState({
        activeNav: 1,
        rightSidebarOpen: true,
        selectedAgent: "very_long_peer_agent_name",
        threadMessages: {
          "peer:very_long_peer_agent_name": [
            { from: "very_long_peer_agent_name", message: "Checking narrow pane layout alignment", timestamp: "2026-11-25T10:00:00Z", read: false }
          ]
        }
      });

      const frame = tui.renderFrame(50, 24);
      const sidebarW = Math.min(28, Math.max(18, Math.floor(50 * 0.26)));
      const mainWidth = 50 - sidebarW;
      assert.ok(mainWidth < 55, `Expected mainWidth < 55, got ${mainWidth}`);

      for (const line of frame) {
        assert.equal(tui.stringWidth(line), 50, "Every frame row must fit exact 50 cols without overflowing sidebar");
      }

      const mainHits = tui.getHitboxes().filter((h) =>
        ["btn_refresh", "btn_mark_read", "btn_send", "btn_clear", "toggle_target_dropdown"].includes(h.action)
      );
      assert.ok(mainHits.length >= 4, "All thread/composer buttons must register hitboxes on narrow panes");
      for (const h of mainHits) {
        assert.ok(h.startCol >= 1 && h.endCol <= mainWidth, `Hitbox ${h.action} (${h.startCol}..${h.endCol}) must not cross sidebar col ${mainWidth}`);
        const plainRow = stripAnsi(frame[h.row - 1]);
        const slice = plainRow.slice(h.startCol - 1, h.endCol);
        assert.ok(slice.includes("[") && slice.includes("]"), `Hitbox ${h.action} must align with rendered brackets, got "${slice}"`);
      }
    });

    it("Active-thread Target Dropdown never overlaps Row 0 [ ↻ Refresh ] and preserves z-order", () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        targetDropdownOpen: true,
        agentList: ["antigravity", "opencode", "jules", "sentinel", "coordinator", "hermes", "claude", "codex"],
        threadMessages: {
          "peer:jules": [
            { from: "jules", message: "Message 1", timestamp: "2026-11-25T10:00:00Z", read: false },
            { from: "jules", message: "Message 2", timestamp: "2026-11-25T10:01:00Z", read: false }
          ]
        }
      });

      const frame = tui.renderFrame(90, 18).map(stripAnsi);
      assert.ok(frame[1].includes("[ ↻ Refresh ]"), "Row 2 (thread header) must keep [ ↻ Refresh ] visible");

      const refHit = tui.getHitboxes().find((h) => h.action === "btn_refresh" && h.row === 2);
      assert.ok(refHit, "Row 2 must expose btn_refresh hitbox");
      const topMatch = tui.hitTest(refHit.row, refHit.startCol + 1);
      assert.equal(topMatch.action, "btn_refresh", "Target dropdown must not steal clicks on Row 2 [ ↻ Refresh ]");

      const dropHit = tui.getHitboxes().find((h) => h.action === "select_target_option");
      assert.ok(dropHit, "Target dropdown options must register hitboxes");
      assert.ok(dropHit.row > 2, "Dropdown options must stay below thread header Row 2");
      assert.equal(tui.hitTest(dropHit.row, dropHit.startCol + 1).action, "select_target_option");
    });

    it("Help view passes screenStartRow, exposes [ × Close ] + clickable slash rows, includes /activity & /zen, and fixes Home hint", async () => {
      assert.ok(tui.SLASH_COMMANDS.some((c) => c.cmd === "/activity"));
      assert.ok(tui.SLASH_COMMANDS.some((c) => c.cmd === "/zen"));

      const homeFrame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(homeFrame.includes("Esc then z"), "Home hint must read 'Esc then z'");
      assert.ok(!homeFrame.includes("[Esc+z]"), "Home hint must not contain [Esc+z] typo");

      tui.setState({ activeNav: 6 });
      const helpFrame = tui.renderFrame(100, 30).map(stripAnsi);
      const helpText = helpFrame.join("\n");
      assert.ok(helpText.includes("[ × Close ]"), "Help view must render [ × Close ] button");
      assert.ok(helpText.includes("/activity"), "Help view must list /activity");
      assert.ok(helpText.includes("/zen"), "Help view must list /zen");

      const closeHit = tui.getHitboxes().find((h) => h.action === "close_help");
      assert.ok(closeHit, "Help view must register close_help hitbox");
      assert.equal(helpFrame[closeHit.row - 1].slice(closeHit.startCol - 1, closeHit.endCol), "[ × Close ]");

      const actSlashHit = tui.getHitboxes().find(
        (h) => h.action === "select_slash_command" && h.payload.cmd === "/activity"
      );
      assert.ok(actSlashHit, "Help view must register clickable slash-command row for /activity");
      await tui.handleHit(actSlashHit.row, actSlashHit.startCol + 2);
      assert.equal(tui.getState().activeNav, 7, "Clicking /activity row in Help opens Activity view");

      tui.setState({ activeNav: 6 });
      tui.renderFrame(100, 30);
      const closeHit2 = tui.getHitboxes().find((h) => h.action === "close_help");
      await tui.handleHit(closeHit2.row, closeHit2.endCol);
      assert.notEqual(tui.getState().activeNav, 6, "Clicking [ × Close ] exits Help view");
    });

    it("Row-1 sub-tabs render ◀ / ▶ overflow indicators and sidebar nav syncs activeSubTabIndex", async () => {
      const manyTabs = [
        { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
        { id: "peer:antigravity", kind: "peer", target: "antigravity", label: "@antigravity", closable: true },
        { id: "peer:opencode", kind: "peer", target: "opencode", label: "@opencode", closable: true },
        { id: "peer:jules", kind: "peer", target: "jules", label: "@jules", closable: true },
        { id: "peer:sentinel", kind: "peer", target: "sentinel", label: "@sentinel", closable: true },
        { id: "peer:coordinator", kind: "peer", target: "coordinator", label: "@coordinator", closable: true },
        { id: "channel:general", kind: "channel", target: "general", label: "#general", closable: true }
      ];
      tui.setState({ subTabs: manyTabs, activeSubTabIndex: 0, subTabScrollOffset: 0 });
      let top = stripAnsi(tui.renderFrame(75, 24)[0]);
      assert.ok(top.includes("▶"), "Overflowing sub-tabs must render ▶ indicator");

      const nextInd = tui.getHitboxes().find((h) => h.action === "scroll_subtabs" && h.payload.delta === 1);
      assert.ok(nextInd, "Must register scroll_subtabs forward hitbox");
      await tui.handleHit(nextInd.row, nextInd.startCol + 1);

      top = stripAnsi(tui.renderFrame(75, 24)[0]);
      assert.ok(top.includes("◀"), "Scrolled sub-tabs must render ◀ indicator");

      // Navigating via sidebar nav to Inbox or Channels must sync activeSubTabIndex away from Home
      tui.setState({ rightSidebarOpen: true, activeNav: 0, activeSubTabIndex: 0, selectedAgent: "jules" });
      tui.renderFrame(100, 30);
      const inboxNav = tui.getHitboxes().find((h) => h.action === "nav" && h.payload.index === 1);
      await tui.handleHit(inboxNav.row, inboxNav.startCol + 2);
      assert.equal(tui.getState().activeNav, 1);
      assert.notEqual(tui.getState().activeSubTabIndex, 0, "Sidebar nav to Inbox must sync activeSubTabIndex");
    });
  });

  describe("9. Visual Contrast & Light Theme Readability", () => {
    it("fitToWidth restores surface background after inner ANSI resets", () => {
      const bg = "\x1b[48;5;234m";
      const out = tui.fitToWidth("\x1b[97mHello\x1b[0m", 12, bg);
      assert.ok(out.includes(`\x1b[0m${bg}`), "fitToWidth must restore bg after inner reset");
      assert.equal(tui.stringWidth(out), 12);
    });

    it("LIGHT_THEME uses fgOnActive on ON pill and fgMuted on [READ] and dropdown headers", () => {
      tui.setState({
        activeNav: 5,
        settings: { darkTheme: false, readReceipts: true, showTimestamps: true, showCornerStats: true }
      });
      const settingsFrame = tui.renderFrame(100, 30).join("\n");
      assert.ok(settingsFrame.includes("\x1b[48;5;32m\x1b[1m\x1b[97m ON  "), "Light theme ON pill must use fgOnActive (97m) on bgActiveNav");
      assert.ok(!settingsFrame.includes("\x1b[48;5;32m\x1b[1m\x1b[38;5;28m ON"), "Light theme ON pill must not use dark green on blue");

      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        targetDropdownOpen: true,
        threadMessages: {
          "peer:jules": [{ from: "jules", message: "Ack", timestamp: "2026-11-25T10:00:00Z", read: true }]
        }
      });
      const threadFrame = tui.renderFrame(100, 30).join("\n");
      assert.ok(threadFrame.includes("\x1b[38;5;240m[READ]"), "Light theme [READ] receipt must use theme.fgMuted");
      assert.ok(threadFrame.includes("\x1b[38;5;240m\x1b[1mPEERS"), "Light theme dropdown PEERS header must use theme.fgMuted");
      assert.ok(threadFrame.includes("\x1b[38;5;240m\x1b[1mCHANNELS"), "Light theme dropdown CHANNELS header must use theme.fgMuted");
    });
  });

  describe("10. Functional Controls: Unread Badges, Mark Read, Scroll/Filter, Channels, Reply/Forward & Focus Ring", () => {
    it("Shows unread count badge on @peer sub-tab and marks inbox read via [ ✓ Mark Read ] and /read", async () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        subTabs: [
          { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
          { id: "peer:jules", kind: "peer", target: "jules", label: "@jules", closable: true }
        ],
        activeSubTabIndex: 1,
        agentMeta: { jules: { total: 2, unread: 2, online: true } },
        threadMessages: {
          "peer:jules": [
            { from: "jules", message: "First unread", timestamp: "2026-11-25T10:00:00Z", read: false },
            { from: "jules", message: "Second unread", timestamp: "2026-11-25T10:01:00Z", read: false }
          ]
        }
      });

      let frame = tui.renderFrame(100, 30).map(stripAnsi);
      assert.ok(frame[0].includes("@jules (2)"), "Row-1 @peer sub-tab must show unread count badge");
      assert.ok(frame[1].includes("[ ✓ Mark Read ]"), "Peer thread header must show [ ✓ Mark Read ] button");

      const markHit = tui.getHitboxes().find((h) => h.action === "btn_mark_read");
      assert.ok(markHit);
      await tui.handleHit(markHit.row, markHit.startCol + 1);

      frame = tui.renderFrame(100, 30).map(stripAnsi);
      assert.ok(!frame[0].includes("@jules (2)"), "Unread badge clears after Mark Read");
      assert.ok(frame.join("\n").includes("[READ]"), "Messages display [READ] after Mark Read");

      // Also verify /read slash command
      tui.setState({
        agentMeta: { jules: { total: 1, unread: 1, online: true } },
        threadMessages: { "peer:jules": [{ from: "jules", message: "New ping", read: false }] }
      });
      await tui.executeSlashCommand("/read");
      assert.equal(tui.getState().meshStats.unread, 0);
    });

    it("Peers and Activity lists scroll with overflow hints, and Peers view filters by /", async () => {
      const manyPeers = Array.from({ length: 25 }, (_, i) => `peer_${String(i).padStart(2, "0")}`);
      manyPeers.push("jules_special");
      tui.setState({ activeNav: 3, agentList: manyPeers, selectedAgent: "peer_00", scrollOffset: 0 });

      let frame = tui.renderFrame(90, 18).map(stripAnsi).join("\n");
      assert.ok(frame.includes("↓"), "Peers list must render ↓ overflow hint");

      await tui.handleMouseWheel(65);
      assert.ok(tui.getState().scrollOffset > 0, "Mouse wheel down scrolls Peers list");
      frame = tui.renderFrame(90, 18).map(stripAnsi).join("\n");
      assert.ok(frame.includes("↑"), "Scrolled Peers list must render ↑ overflow hint");

      // Activate Peer Filter with / and type "jules"
      await tui.handleKey("/", { name: "/" });
      assert.equal(tui.getState().peerFilterActive, true);
      for (const ch of "jules") {
        await tui.handleKey(ch, { name: ch });
      }
      assert.equal(tui.getState().peerFilterQuery, "jules");
      frame = tui.renderFrame(90, 18).map(stripAnsi).join("\n");
      assert.ok(frame.includes("@jules_special"), "Filtered Peers view shows matching peer");
      assert.ok(!frame.includes("@peer_00"), "Filtered Peers view hides non-matching peers");

      // Activity view scrolling
      const logs = Array.from({ length: 25 }, (_, i) => `[10:00:${String(i).padStart(2, "0")}] Event ${i}`);
      tui.setState({ activeNav: 7, activityLog: logs, scrollOffset: 0 });
      let actFrame = tui.renderFrame(90, 18).map(stripAnsi).join("\n");
      assert.ok(actFrame.includes("↓"), "Activity list must render ↓ overflow hint");
      await tui.handleMouseWheel(65);
      assert.ok(tui.getState().scrollOffset > 0);
      actFrame = tui.renderFrame(90, 18).map(stripAnsi).join("\n");
      assert.ok(actFrame.includes("↑"), "Scrolled Activity list must render ↑ overflow hint");
    });

    it("Channels bar exposes [ + Channel ] and /channel <name> quick-opens channel", async () => {
      tui.setState({ activeNav: 2, selectedType: "channel", selectedChannel: "general" });
      const frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("[ #general ]"), "Channels bar renders channel pills");
      assert.ok(frame.includes("[ + Channel ]"), "Channels bar renders [ + Channel ] button");

      const addChHit = tui.getHitboxes().find((h) => h.action === "new_channel_prompt");
      assert.ok(addChHit);
      await tui.handleHit(addChHit.row, addChHit.startCol + 1);
      assert.equal(tui.getState().composerBuffer, "/channel ");

      const res = await tui.executeSlashCommand("/channel devops");
      assert.equal(res.action, "slash_channel_open");
      const st = tui.getState();
      assert.equal(st.selectedChannel, "devops");
      assert.ok(st.channelList.includes("devops"));
      assert.ok(st.subTabs.some((t) => t.id === "channel:devops"));
    });

    it("Thread view supports Message Selection, [ ↩ Reply ] / [ ↪ Forward ], and Tab focus ring", async () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        subTabs: [
          { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
          { id: "peer:jules", kind: "peer", target: "jules", label: "@jules", closable: true }
        ],
        activeSubTabIndex: 1,
        threadMessages: {
          "peer:jules": [
            { from: "jules", message: "Deploy check complete", timestamp: "2026-11-25T10:00:00Z", read: false }
          ]
        }
      });

      tui.renderFrame(100, 30);
      const msgHit = tui.getHitboxes().find((h) => h.action === "select_message");
      assert.ok(msgHit, "Message bubble must expose select_message hitbox");
      await tui.handleHit(msgHit.row, msgHit.startCol + 2);
      assert.equal(tui.getState().selectedMessageIndex, 0);

      const frame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(frame.includes("[ ↩ Reply ]"), "Selected message must show [ ↩ Reply ]");
      assert.ok(frame.includes("[ ↪ Forward ]"), "Selected message must show [ ↪ Forward ]");

      const replyHit = tui.getHitboxes().find((h) => h.action === "reply_message");
      assert.ok(replyHit);
      await tui.handleHit(replyHit.row, replyHit.startCol + 1);
      assert.equal(tui.getState().composerBuffer, "@jules ");

      tui.renderFrame(100, 30);
      const fwdHit = tui.getHitboxes().find((h) => h.action === "forward_message");
      assert.ok(fwdHit);
      await tui.handleHit(fwdHit.row, fwdHit.startCol + 1);
      assert.equal(tui.getState().composerBuffer, "/msg  [Fwd from @jules]: Deploy check complete");
      assert.equal(tui.getState().composerCursor, 5);

      // Tab focus ring between Composer Input -> To: -> Send -> Clear -> Input
      tui.setState({ composerBuffer: "hello world", composerFocusZone: "input", composerFocused: true });
      await tui.handleKey("", { name: "tab" });
      assert.equal(tui.getState().composerFocusZone, "target");
      await tui.handleKey("", { name: "tab" });
      assert.equal(tui.getState().composerFocusZone, "send");
      await tui.handleKey("", { name: "tab" });
      assert.equal(tui.getState().composerFocusZone, "clear");
      await tui.handleKey("", { name: "tab" });
      assert.equal(tui.getState().composerFocusZone, "input");

      // Shift+Tab steps backward and Enter on target opens dropdown
      await tui.handleKey("", { name: "tab", shift: true });
      assert.equal(tui.getState().composerFocusZone, "clear");
      await tui.handleKey("", { name: "left" }); // send
      await tui.handleKey("", { name: "left" }); // target
      assert.equal(tui.getState().composerFocusZone, "target");
      await tui.handleKey("", { name: "return" });
      assert.equal(tui.getState().targetDropdownOpen, true);
    });
  });

  describe("11. Phase 2 UX Upgrades: Two-Way Threads, Unread Badges, Light Sidebar, Help Padding & True Zen Mode", () => {
    it("Loads & merges two-way conversation messages (incoming in inbox/<self> + outgoing in inbox/<peer>) chronologically", async (t) => {
      withIsolatedMeshEnv(t, "intercom-tui-twoway-");
      const prevAgent = process.env.INTERCOM_AGENT;
      process.env.INTERCOM_AGENT = "operator";
      t.after(() => {
        if (prevAgent === undefined) delete process.env.INTERCOM_AGENT;
        else process.env.INTERCOM_AGENT = prevAgent;
      });

      await writeMessage("opencode", {
        sender: "operator",
        recipient: "opencode",
        type: "task_dispatch",
        timestamp: "2026-11-25T10:00:00.000Z",
        payload: { message: "Outbound question to opencode" }
      });
      await writeMessage("operator", {
        sender: "opencode",
        recipient: "operator",
        type: "task_response",
        timestamp: "2026-11-25T10:01:00.000Z",
        payload: { message: "Inbound reply from opencode" }
      });

      const merged = await tui.loadThreadMessages(false, "opencode", { force: true });
      assert.equal(merged.length, 2, "Must merge outgoing and incoming messages");
      assert.equal(merged[0].from || merged[0].sender, "operator");
      assert.equal(merged[1].from || merged[1].sender, "opencode");

      tui.setState({
        activeNav: 1,
        selectedAgent: "opencode",
        subTabs: [
          { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
          { id: "peer:opencode", kind: "peer", target: "opencode", label: "@opencode", closable: true }
        ],
        activeSubTabIndex: 1
      });
      await tui.loadLists();
      const frame = tui.renderFrame(100, 30).map(stripAnsi);
      const text = frame.join("\n");
      assert.ok(text.includes("@operator"), "Must render outgoing self bubble");
      assert.ok(text.includes("Outbound question to opencode"));
      assert.ok(text.includes("@opencode"), "Must render incoming peer bubble");
      assert.ok(text.includes("Inbound reply from opencode"));
      assert.ok(text.includes("[UNREAD]"), "Must render unread receipt badges");
      assert.ok(frame[0].includes("@opencode (2)"), "Row-1 tab reflects merged unread count before mark-read");

      await tui.markPeerInboxRead("opencode");
      const reloaded = await tui.loadThreadMessages(false, "opencode", { force: true });
      assert.ok(reloaded.every((m) => m.read || (m.metadata && m.metadata.read)), "Mark Read must persist across both inboxes");
      const afterFrame = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(afterFrame.includes("[READ]"));
      assert.ok(!afterFrame.includes("[UNREAD]"));
    });

    it("Preserves accurate unread counts for threads with >25 messages across Peers view, sidebar, sub-tabs, corner stats, and markPeerInboxRead", async (t) => {
      for (const scenario of [
        { name: "20 read + 6 unread", peer: "alpha", readCount: 20, unreadCount: 6 },
        { name: "5 read + 21 unread", peer: "beta", readCount: 5, unreadCount: 21 }
      ]) {
        await t.test(scenario.name, async (st) => {
          withIsolatedMeshEnv(st, `intercom-tui-unread-${scenario.peer}-`);
          const prevAgent = process.env.INTERCOM_AGENT;
          process.env.INTERCOM_AGENT = "operator";
          st.after(() => {
            if (prevAgent === undefined) delete process.env.INTERCOM_AGENT;
            else process.env.INTERCOM_AGENT = prevAgent;
          });

          tui.setState({
            activeNav: 1,
            selectedAgent: scenario.peer,
            rightSidebarOpen: true,
            subTabs: [
              { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
              { id: `peer:${scenario.peer}`, kind: "peer", target: scenario.peer, label: `@${scenario.peer}`, closable: true }
            ],
            activeSubTabIndex: 1,
            threadMessages: {}
          });

          const baseEpoch = Date.parse("2026-11-25T10:00:00.000Z");
          for (let i = 0; i < scenario.readCount; i++) {
            await writeMessage(scenario.peer, {
              sender: "operator",
              recipient: scenario.peer,
              type: "task_dispatch",
              timestamp: new Date(baseEpoch + i * 1000).toISOString(),
              payload: { message: `Read message ${i + 1}` }
            });
          }
          await tui.markPeerInboxRead(scenario.peer);

          for (let i = 0; i < scenario.unreadCount; i++) {
            await writeMessage(scenario.peer, {
              sender: "operator",
              recipient: scenario.peer,
              type: "task_dispatch",
              timestamp: new Date(baseEpoch + (scenario.readCount + i) * 1000).toISOString(),
              payload: { message: `Unread message ${i + 1}` }
            });
          }

          // Before opening/caching the thread
          await tui.loadLists();
          assert.equal(tui.getState().meshStats.unread, scenario.unreadCount, "Unread count must match before caching thread");

          // Open/cache the thread (capped at 25 messages) and reload lists
          const cachedMsgs = await tui.loadThreadMessages(false, scenario.peer, { force: true });
          assert.equal(cachedMsgs.length, 25, "Thread cache must be capped at 25 messages");
          await tui.loadLists();

          assert.equal(
            tui.getState().meshStats.unread,
            scenario.unreadCount,
            "Unread count must not double-subtract readInCache when total > 25"
          );

          // Verify Row-1 sub-tab, right sidebar, and corner stats on Inbox view
          tui.setState({ activeNav: 1, rightSidebarOpen: true, settings: { showCornerStats: true } });
          const inboxFrame = tui.renderFrame(110, 30).map(stripAnsi);
          const inboxText = inboxFrame.join("\n");
          assert.ok(
            inboxFrame[0].includes(`@${scenario.peer} (${scenario.unreadCount})`),
            `Sub-tab must display @${scenario.peer} (${scenario.unreadCount})`
          );
          assert.ok(
            inboxText.includes(`${scenario.peer} (${scenario.unreadCount})`),
            `Sidebar must display ${scenario.peer} (${scenario.unreadCount})`
          );
          assert.ok(
            inboxText.includes(`Unread: ${scenario.unreadCount}`),
            `Corner stats must display Unread: ${scenario.unreadCount}`
          );

          // Verify Peers view badge
          tui.setState({ activeNav: 3, rightSidebarOpen: false });
          const peersText = tui.renderFrame(110, 30).map(stripAnsi).join("\n");
          assert.ok(
            peersText.includes(`[${scenario.unreadCount} unread]`),
            `Peers view must display [${scenario.unreadCount} unread]`
          );

          // Marking inbox read must clear unread count to 0 across all surfaces
          await tui.markPeerInboxRead(scenario.peer);
          await tui.loadThreadMessages(false, scenario.peer, { force: true });
          await tui.loadLists();
          assert.equal(tui.getState().meshStats.unread, 0, "markPeerInboxRead must clear unread count to 0");

          tui.setState({ activeNav: 1, rightSidebarOpen: true, settings: { showCornerStats: true } });
          const clearedInboxFrame = tui.renderFrame(110, 30).map(stripAnsi);
          const clearedInboxText = clearedInboxFrame.join("\n");
          assert.ok(
            !clearedInboxFrame[0].includes(`@${scenario.peer} (`),
            "Sub-tab must clear unread badge after markPeerInboxRead"
          );
          assert.ok(
            !clearedInboxText.includes(`${scenario.peer} (`),
            "Sidebar must clear unread badge after markPeerInboxRead"
          );
          assert.ok(
            clearedInboxText.includes("Unread: 0"),
            "Corner stats must show Unread: 0 after markPeerInboxRead"
          );

          tui.setState({ activeNav: 3, rightSidebarOpen: false });
          const clearedPeersText = tui.renderFrame(110, 30).map(stripAnsi).join("\n");
          assert.ok(
            !clearedPeersText.includes("unread]"),
            "Peers view must clear unread badge after markPeerInboxRead"
          );
        });
      }
    });

    it("Row-1 @peer sub-tab renders unread badge from meshStats.unread for matched active inbox with exact hitboxes", () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "opencode",
        subTabs: [
          { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
          { id: "peer:opencode", kind: "peer", target: "opencode", label: "@opencode", closable: true }
        ],
        activeSubTabIndex: 1,
        agentMeta: {},
        meshStats: { peers: 5, unread: 1, channels: 3, dlq: 0 }
      });

      const frame = tui.renderFrame(100, 30).map(stripAnsi);
      const topLine = frame[0];
      assert.ok(topLine.includes("@opencode (1)"), "Active matched @peer sub-tab must show unread count from meshStats");

      const switchHit = tui.getHitboxes().find((h) => h.row === 1 && h.action === "switch_subtab" && h.payload.id === "peer:opencode");
      const closeHit = tui.getHitboxes().find((h) => h.row === 1 && h.action === "close_subtab" && h.payload.id === "peer:opencode");
      assert.ok(switchHit && closeHit, "Must register switch_subtab and close_subtab hitboxes");
      assert.equal(topLine.slice(switchHit.startCol - 1, switchHit.endCol), "[ @opencode (1) ");
      assert.equal(topLine.slice(closeHit.startCol - 1, closeHit.endCol), "× ]");
    });

    it("Sidebar [ Activity ] uses sharp accent/subtle foreground and Light Theme unused rows have no box stripes", () => {
      for (const darkTheme of [true, false]) {
        tui.setState({
          activeNav: 0,
          rightSidebarOpen: true,
          settings: { darkTheme }
        });
        const sb = tui.renderSidebar(26, 28, 2, 100);
        const actLine = sb.find((l) => stripAnsi(l).includes("[ Activity ]"));
        assert.ok(actLine, "Sidebar must render [ Activity ]");
        assert.ok(!actLine.includes("\x1b[38;5;240m[ Activity ]"), "[ Activity ] must not use muted 240 fg");
        assert.ok(!actLine.includes("\x1b[38;5;244m[ Activity ]"), "[ Activity ] must not use muted 244 fg");

        if (!darkTheme) {
          // Last several rows below Channels must be clean bgSidebar padding without vertical borders or bottom stripes
          const unusedRows = sb.slice(-4);
          for (const row of unusedRows) {
            assert.equal(stripAnsi(row).trim(), "", "Light Theme unused sidebar rows below Channels must be clean padding");
            assert.ok(row.includes("\x1b[48;5;252m"), "Light Theme unused rows must use theme.bgSidebar");
            assert.ok(!row.includes("│") && !row.includes("─"), "Unused sidebar rows must not draw border stripes");
          }
        }
      }
    });

    it("Help overlay adds internal padding before Keys footer and True Zen Mode suppresses mid-screen headers", () => {
      tui.setState({ activeNav: 6, zenMode: false });
      const helpFrame = tui.renderFrame(100, 30).map(stripAnsi);
      const helpCmdIdx = helpFrame.findIndex((l) => l.includes("/help"));
      const keysIdx = helpFrame.findIndex((l) => l.includes("Keys:"));
      assert.ok(helpCmdIdx > 0 && keysIdx > helpCmdIdx + 1, "Help box must have blank internal padding row between commands and Keys footer");
      assert.equal(stripAnsi(helpFrame[helpCmdIdx + 1]).replace(/[│\s]/g, ""), "", "Row between /help and Keys must be clean internal padding");
      assert.ok(helpFrame[keysIdx].includes("[q] Quit") || helpFrame[keysIdx + 1].includes("[q] Quit"), "Keys footer must not clip [q] Quit");

      // Align [ × Close ] right edge with Help card border right edge
      const closeHit = tui.getHitboxes().find((h) => h.action === "close_help");
      const topBorderRow = helpFrame.find((l) => l.includes("╭") && l.includes("╮"));
      assert.ok(closeHit && topBorderRow);
      const rightBorderCol1 = topBorderRow.indexOf("╮") + 1;
      assert.equal(closeHit.endCol, rightBorderCol1, "[ × Close ] right edge must align with Help card border");

      // True Zen Mode: empty home/peer and active thread both suppress redundant header separators
      tui.setState({ activeNav: 0, zenMode: true, selectedAgent: "jules" });
      const zenHome = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(!zenHome.includes("✉ Intercom"), "Zen Mode Home must suppress ✉ Intercom header");
      assert.ok(zenHome.includes("[ ↵ Send ]"), "Zen Mode Home keeps composer controls");

      tui.setState({
        activeNav: 1,
        zenMode: true,
        selectedAgent: "jules",
        threadMessages: {
          "peer:jules": [{ from: "jules", message: "Focus stream check", timestamp: "2026-11-25T10:00:00Z", read: false }]
        }
      });
      const zenThread = tui.renderFrame(100, 30).map(stripAnsi).join("\n");
      assert.ok(!zenThread.includes("○ Offline"), "Zen Mode thread must suppress status header row");
      assert.ok(!zenThread.includes("✉ Intercom"), "Zen Mode thread must suppress ✉ Intercom header");
      assert.ok(zenThread.includes("Focus stream check"), "Zen Mode thread renders clean message bubble");
      assert.ok(zenThread.includes("[ ↵ Send ]"), "Zen Mode thread renders composer box");
    });
  });

  describe("12. Overlay Hitbox Isolation, Wheel Routing, Stateful SGR & Narrow Top Bar", () => {
    it("Registers z=10 overlay_noop hitboxes on dropdown chrome and blocks click-through to background", async () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        targetDropdownOpen: true,
        selectedMessageIndex: -1,
        threadMessages: {
          "peer:jules": [
            { from: "jules", message: "Background message 1", timestamp: "2026-11-25T10:00:00Z", read: false },
            { from: "jules", message: "Background message 2", timestamp: "2026-11-25T10:01:00Z", read: false },
            { from: "jules", message: "Background message 3", timestamp: "2026-11-25T10:02:00Z", read: false }
          ]
        }
      });

      tui.renderFrame(90, 22);
      const noopHits = tui.getHitboxes().filter((h) => h.action === "overlay_noop" && h.z === 10);
      assert.ok(noopHits.length >= 4, "Target dropdown borders, PEERS/CHANNELS headers, and divider must register z=10 overlay_noop hitboxes");

      // Clicking a non-action overlay chrome row must keep dropdown open and NOT select a background message
      const chromeHit = noopHits[0];
      const topHit = tui.hitTest(chromeHit.row, chromeHit.startCol + 1);
      assert.equal(topHit.action, "overlay_noop");
      assert.equal(topHit.z, 10);
      await tui.handleHit(chromeHit.row, chromeHit.startCol + 1);
      assert.equal(tui.getState().targetDropdownOpen, true, "Clicking overlay chrome must keep dropdown open");
      assert.equal(tui.getState().selectedMessageIndex, -1, "Clicking overlay chrome must not leak to background messages");
    });

    it("Outside clicks dismiss Target Dropdown and Slash Menu without triggering background controls", async () => {
      // 1. Target Dropdown open -> clicking Row 1 [ ☰ Menu ] dismisses dropdown without opening sidebar
      tui.setState({ activeNav: 0, rightSidebarOpen: false, targetDropdownOpen: true });
      tui.renderFrame(100, 30);
      const menuHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      assert.ok(menuHit);
      await tui.handleHit(menuHit.row, menuHit.startCol + 1);
      assert.equal(tui.getState().targetDropdownOpen, false, "Outside click must dismiss target dropdown");
      assert.equal(tui.getState().rightSidebarOpen, false, "Outside click must NOT leak to toggle_sidebar");

      // 2. Slash Menu open -> clicking Row 1 [ + New ] dismisses slash menu without opening a new tab
      tui.setState({ activeNav: 0, composerBuffer: "/", slashMenuDismissed: false });
      tui.renderFrame(100, 30);
      assert.equal(tui.getState().slashMenuOpen, true);
      const newHit = tui.getHitboxes().find((h) => h.action === "new_subtab");
      assert.ok(newHit);
      await tui.handleHit(newHit.row, newHit.startCol + 1);
      assert.equal(tui.getState().slashMenuOpen, false, "Outside click must dismiss slash menu");
      assert.equal(tui.getState().subTabs.length, 1, "Outside click must NOT leak to new_subtab");
    });

    it("Routes mouse wheel events to open Target Dropdown and Slash Menu without scrolling background", async () => {
      // Populate enough thread messages so maxScroll > 4
      const manyMsgs = Array.from({ length: 12 }, (_, i) => ({
        from: "jules",
        message: `Scrollable message ${i + 1}`,
        timestamp: `2026-11-25T10:${String(i).padStart(2, "0")}:00Z`,
        read: false
      }));
      // Target Dropdown wheel routing
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        targetDropdownOpen: true,
        targetDropdownIndex: 0,
        scrollOffset: 4,
        threadMessages: { "peer:jules": manyMsgs }
      });
      await tui.handleMouseWheel(65); // Wheel down
      assert.equal(tui.getState().targetDropdownIndex, 1, "Wheel down must advance targetDropdownIndex");
      assert.equal(tui.getState().scrollOffset, 4, "Wheel must not scroll background thread while target dropdown is open");
      await tui.handleMouseWheel(64 | 4); // Shift+Wheel up
      assert.equal(tui.getState().targetDropdownIndex, 0, "Modifier-flagged wheel up must decrement targetDropdownIndex");

      // Slash Menu wheel routing
      tui.setState({ activeNav: 0, targetDropdownOpen: false, composerBuffer: "/", slashMenuDismissed: false, slashSelectedIndex: 0, scrollOffset: 2 });
      await tui.handleMouseWheel(65); // Wheel down
      assert.equal(tui.getState().slashSelectedIndex, 1, "Wheel down must advance slashSelectedIndex");
      assert.equal(tui.getState().scrollOffset, 2, "Wheel must not scroll background while slash menu is open");
      await tui.handleMouseWheel(64); // Wheel up
      assert.equal(tui.getState().slashSelectedIndex, 0, "Wheel up must decrement slashSelectedIndex");
    });

    it("Decodes coalesced, split-chunk, and modifier-flagged SGR 1006 events, filters motion, and resets ?1003l", () => {
      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.match(src, /\\x1b\[\?1003l/, "Teardown must disable ?1003l allMotion tracking");

      tui.resetSgrBuffer();
      // Coalesced batch in single chunk
      const batch = tui.decodeSgrChunk("\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<65;12;6M");
      assert.equal(batch.length, 3);
      assert.deepEqual(batch[0], { rawBtn: 0, col: 10, row: 5, isRelease: false });
      assert.deepEqual(batch[1], { rawBtn: 0, col: 10, row: 5, isRelease: true });
      assert.deepEqual(batch[2], { rawBtn: 65, col: 12, row: 6, isRelease: false });

      // Split SGR sequence across 3 chunks
      assert.deepEqual(tui.decodeSgrChunk("\x1b[<16"), []);
      assert.deepEqual(tui.decodeSgrChunk(";25;"), []);
      const splitDone = tui.decodeSgrChunk("8M");
      assert.equal(splitDone.length, 1);
      assert.deepEqual(splitDone[0], { rawBtn: 16, col: 25, row: 8, isRelease: false });

      // Malformed / non-SGR escape garbage must not stall subsequent SGR events
      assert.deepEqual(tui.decodeSgrChunk("\x1b[Ahello"), []);
      const afterGarbage = tui.decodeSgrChunk("\x1b[<0;3;4M");
      assert.equal(afterGarbage.length, 1);
      assert.deepEqual(afterGarbage[0], { rawBtn: 0, col: 3, row: 4, isRelease: false });

      // Modifier-flagged left click (Ctrl=16 -> rawBtn=16) dispatches; motion (32) and release are ignored
      tui.setState({ activeNav: 0, rightSidebarOpen: false });
      tui.renderFrame(100, 30);
      const menuHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      assert.equal(tui.dispatchSgrEvent({ rawBtn: 32, col: menuHit.startCol, row: menuHit.row, isRelease: false }), false, "Motion bit 32 must be ignored for clicks");
      assert.equal(tui.dispatchSgrEvent({ rawBtn: 0, col: menuHit.startCol, row: menuHit.row, isRelease: true }), false, "Release events must be ignored");
      assert.equal(tui.dispatchSgrEvent({ rawBtn: 16, col: menuHit.startCol, row: menuHit.row, isRelease: false }), true, "Ctrl+Left click (rawBtn=16) must dispatch");
      assert.equal(tui.getState().rightSidebarOpen, true, "Modifier-flagged left click must trigger toggle_sidebar");
    });

    it("Aligns toggle_sidebar hitbox accurately on narrow 22-column top bar", () => {
      tui.setState({ rightSidebarOpen: true });
      tui.clearHitboxes();
      const topLine = stripAnsi(tui.renderTopBar(22));
      assert.equal(tui.stringWidth(topLine), 22);
      const menuHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      assert.ok(menuHit, "22-col top bar must register toggle_sidebar hitbox");
      assert.equal(topLine.slice(menuHit.startCol - 1, menuHit.endCol), "[ ☰·Open ]", "Menu hitbox must match exact rendered columns at 22 cols");

      // Ultra-narrow (< menuW) must not throw RangeError and must clamp hitbox to cols
      tui.clearHitboxes();
      const ultraNarrow = stripAnsi(tui.renderTopBar(8));
      assert.equal(tui.stringWidth(ultraNarrow), 8);
      const ultraHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      if (ultraHit) {
        assert.ok(ultraHit.endCol <= 8, "Ultra-narrow hitbox must clamp endCol to cols");
      }
    });
  });

  describe("13. Terminal Resize Listeners & Responsive Narrow-Viewport Layout", () => {
    it("Registers resize listeners on screen, stdout, and SIGWINCH and cleans them up in destroyScreen", () => {
      const beforeStdout = process.stdout.listenerCount("resize");
      const beforeSigwinch = process.listenerCount("SIGWINCH");

      tui.registerResizeListeners();
      assert.equal(process.stdout.listenerCount("resize"), beforeStdout + 1, "Must register stdout resize listener");
      assert.equal(process.listenerCount("SIGWINCH"), beforeSigwinch + 1, "Must register SIGWINCH listener");

      tui.destroyScreen();
      assert.equal(process.stdout.listenerCount("resize"), beforeStdout, "destroyScreen must remove stdout resize listener");
      assert.equal(process.listenerCount("SIGWINCH"), beforeSigwinch, "destroyScreen must remove SIGWINCH listener");
    });

    it("Renders exact-sized compact fallback below 36x12 (30x10) across views and Zen mode without overflow", () => {
      for (const zenMode of [false, true]) {
        for (const activeNav of [0, 1, 2, 3, 4, 5, 6, 7]) {
          tui.setState({ activeNav, zenMode, rightSidebarOpen: true });
          const frame = tui.renderFrame(30, 10);
          assert.equal(frame.length, 10, `30x10 frame must have exact 10 rows (nav=${activeNav}, zen=${zenMode})`);
          for (const line of frame) {
            assert.equal(tui.stringWidth(line), 30, `30x10 row must have exact width 30 (nav=${activeNav}, zen=${zenMode})`);
          }
          const plain = frame.map(stripAnsi).join("\n");
          assert.ok(plain.includes("30x10"), "Fallback view must report current terminal dimensions");
        }
      }
    });

    it("Fits cards, borders, dropdowns, and Settings ON/OFF pills cleanly at 36-40 columns", () => {
      // Settings view at 40x24 must keep ON/OFF toggle pills visible
      tui.setState({
        activeNav: 5,
        rightSidebarOpen: false,
        settings: { showCornerStats: true, readReceipts: false, showTimestamps: true, darkTheme: true, sidebarDefaultOpen: false }
      });
      const settingsFrame = tui.renderFrame(40, 24);
      assert.equal(settingsFrame.length, 24);
      for (const line of settingsFrame) {
        assert.equal(tui.stringWidth(line), 40, "40-col Settings row must fit exact 40 cols");
      }
      const settingsPlain = settingsFrame.map(stripAnsi).join("\n");
      assert.ok(settingsPlain.includes(" ON "), "40-col Settings view must keep ON toggle pill visible");
      assert.ok(settingsPlain.includes(" OFF "), "40-col Settings view must keep OFF toggle pill visible");

      // All views at 36x20 (even with rightSidebarOpen: true -> auto-collapsed below 44 cols) must keep borders intact
      for (const activeNav of [0, 1, 2, 3, 4, 5, 6, 7]) {
        tui.setState({ activeNav, rightSidebarOpen: true, targetDropdownOpen: activeNav === 0 });
        const frame = tui.renderFrame(36, 20);
        assert.equal(frame.length, 20);
        for (const line of frame) {
          assert.equal(tui.stringWidth(line), 36, `36-col row must fit exact 36 cols (nav=${activeNav})`);
        }
        const plainLines = frame.map(stripAnsi);
        const topBorder = plainLines.find((l) => l.includes("╭"));
        if (topBorder) {
          assert.ok(topBorder.includes("╮"), `36-col top border must not clip closing ╮ (nav=${activeNav})`);
        }
      }
    });

    it("Keeps PEERS visible in sidebar at 80x14 and fits narrow 16-col sidebar labels without clipping", () => {
      tui.setState({
        activeNav: 0,
        rightSidebarOpen: true,
        agentList: ["antigravity", "opencode", "jules"],
        channelList: ["general", "alerts"]
      });

      // 80x14 -> sH = 12, PEERS header and at least one peer must remain visible
      const shortFrame = tui.renderFrame(80, 14).map(stripAnsi);
      assert.equal(shortFrame.length, 14);
      const shortText = shortFrame.join("\n");
      assert.ok(shortText.includes("PEERS"), "80x14 sidebar must keep PEERS section visible");
      assert.ok(shortText.includes("antigravity"), "80x14 sidebar must render at least one peer under PEERS");

      // Narrow 16-col sidebar (inner=14) uses compact brackets so [Settings] and [Activity] do not clip
      const narrowSb = tui.renderSidebar(16, 20, 2, 80).map(stripAnsi);
      for (const row of narrowSb) {
        assert.equal(tui.stringWidth(row), 16, "16-col sidebar row must have exact width 16");
      }
      assert.ok(narrowSb.some((r) => r.includes("[Settings]")), "16-col sidebar must render [Settings] without clipping");
      assert.ok(narrowSb.some((r) => r.includes("[Activity]")), "16-col sidebar must render [Activity] without clipping");
    });

    it("Caps slash and target dropdown overlays strictly inside available rows on short terminals (80x12, 80x14, 80x15, 36x12)", () => {
      const viewports = [
        [80, 12],
        [80, 14],
        [80, 15],
        [36, 12]
      ];
      const views = [
        { name: "Channels", activeNav: 2, selectedType: "channel", headerRows: 2 },
        { name: "Inbox", activeNav: 1, selectedType: "peer", headerRows: 1 }
      ];
      const modes = [
        { name: "slash", composerBuffer: "/", targetDropdownOpen: false, optionAction: "select_slash_command" },
        { name: "target", composerBuffer: "", targetDropdownOpen: true, optionAction: "select_target_option" }
      ];

      for (const [cols, rows] of viewports) {
        for (const view of views) {
          for (const mode of modes) {
            tui.setState({
              activeNav: view.activeNav,
              selectedType: view.selectedType,
              selectedAgent: "jules",
              selectedChannel: "general",
              rightSidebarOpen: false,
              zenMode: false,
              composerBuffer: mode.composerBuffer,
              slashMenuDismissed: false,
              slashSelectedIndex: 0,
              targetDropdownOpen: mode.targetDropdownOpen,
              targetDropdownIndex: 0,
              agentList: ["antigravity", "opencode", "jules", "sentinel", "coordinator", "hermes", "claude", "codex"],
              channelList: ["general", "backend", "alerts"],
              threadMessages: {
                "channel:general": [{ from: "jules", message: "Channel msg", timestamp: "2026-11-25T10:00:00Z", read: false }],
                "peer:jules": [{ from: "jules", message: "Inbox msg", timestamp: "2026-11-25T10:00:00Z", read: false }]
              }
            });

            const label = `${cols}x${rows} ${view.name} ${mode.name}`;
            const frame = tui.renderFrame(cols, rows);
            assert.equal(frame.length, rows, `${label}: frame must have exact ${rows} rows`);
            for (const line of frame) {
              assert.equal(tui.stringWidth(line), cols, `${label}: row must fit exact ${cols} cols`);
            }
            const plain = frame.map(stripAnsi);

            const hitboxes = tui.getHitboxes();
            const focusHit = hitboxes.find((h) => h.action === "focus_compose");
            const targetBtn = hitboxes.find((h) => h.action === "toggle_target_dropdown");
            const sendBtn = hitboxes.find((h) => h.action === "btn_send");
            const clearBtn = hitboxes.find((h) => h.action === "btn_clear");
            const refreshHit = hitboxes.find((h) => h.action === "btn_refresh" && h.row === 2);

            assert.ok(focusHit, `${label}: focus_compose hitbox must exist`);
            assert.ok(targetBtn && sendBtn && clearBtn, `${label}: controls hitboxes must exist`);
            assert.ok(refreshHit, `${label}: header btn_refresh hitbox must exist on row 2`);

            // Header [ ↻ Refresh ] must remain clickable at z=0
            const refreshTop = tui.hitTest(refreshHit.row, refreshHit.startCol + 1);
            assert.equal(refreshTop.action, "btn_refresh", `${label}: overlay must not cover header btn_refresh`);
            assert.equal(refreshTop.z, 0, `${label}: header btn_refresh must remain z=0`);

            // Overlay z=10 hitboxes must sit strictly between header rows and focus_compose
            const minOverlayScreenRow = 2 + view.headerRows; // Row 1 is top bar, Row 2.. are body headers
            const z10Hits = hitboxes.filter((h) => h.z === 10);
            assert.ok(z10Hits.length >= 3, `${label}: dropdown must render borders and at least 1 option`);
            for (const h of z10Hits) {
              assert.ok(
                h.row >= minOverlayScreenRow && h.row < focusHit.row,
                `${label}: z=10 row ${h.row} (${h.action}) must stay in [${minOverlayScreenRow}, ${focusHit.row})`
              );
            }

            // Dropdown top and bottom borders must be intact inside the overlay region
            const topOverlayRow = Math.min(...z10Hits.map((h) => h.row));
            const botOverlayRow = Math.max(...z10Hits.map((h) => h.row));
            assert.ok(plain[topOverlayRow - 1].includes("╭") && plain[topOverlayRow - 1].includes("╮"), `${label}: overlay top border must be intact`);
            assert.ok(plain[botOverlayRow - 1].includes("╰") && plain[botOverlayRow - 1].includes("╯"), `${label}: overlay bottom border must be intact`);

            // Option hitbox resolves at z=10
            const optHit = z10Hits.find((h) => h.action === mode.optionAction);
            assert.ok(optHit, `${label}: must expose ${mode.optionAction} at z=10`);
            const optTop = tui.hitTest(optHit.row, optHit.startCol + 1);
            assert.equal(optTop.action, mode.optionAction);
            assert.equal(optTop.z, 10);

            // Composer rows and controls row must resolve to z=0 actions (never hijacked by z=10)
            for (let r = focusHit.row; r <= focusHit.endRow; r++) {
              const hit = tui.hitTest(r, focusHit.startCol + 2);
              assert.equal(hit.action, "focus_compose", `${label}: composer row ${r} must resolve to focus_compose`);
              assert.equal(hit.z, 0, `${label}: composer row ${r} must be z=0`);
            }
            for (const ctrl of [targetBtn, sendBtn, clearBtn]) {
              const hit = tui.hitTest(ctrl.row, ctrl.startCol + 1);
              assert.equal(hit.action, ctrl.action, `${label}: control ${ctrl.action} must resolve cleanly`);
              assert.equal(hit.z, 0, `${label}: control ${ctrl.action} must be z=0`);
            }
          }
        }
      }
    });

    it("Anchors downward dropdowns below controlsRowIdx + 1 on short Home/empty views, scrolls compact target window, and skips when budget < 3", () => {
      // 1. Short Home (80x12) with Slash Menu and Target Dropdown must anchor strictly below controls
      for (const mode of [
        { name: "slash", composerBuffer: "/", targetDropdownOpen: false, optionAction: "select_slash_command" },
        { name: "target", composerBuffer: "", targetDropdownOpen: true, optionAction: "select_target_option" }
      ]) {
        tui.setState({
          activeNav: 0,
          rightSidebarOpen: false,
          zenMode: false,
          composerBuffer: mode.composerBuffer,
          slashMenuDismissed: false,
          slashSelectedIndex: 0,
          targetDropdownOpen: mode.targetDropdownOpen,
          targetDropdownIndex: 0,
          agentList: ["antigravity", "opencode", "jules", "sentinel"],
          channelList: ["general", "backend"]
        });

        const frame = tui.renderFrame(80, 12).map(stripAnsi);
        const hitboxes = tui.getHitboxes();
        const focusHit = hitboxes.find((h) => h.action === "focus_compose");
        const sendBtn = hitboxes.find((h) => h.action === "btn_send");
        const targetBtn = hitboxes.find((h) => h.action === "toggle_target_dropdown");
        const z10Hits = hitboxes.filter((h) => h.z === 10);

        assert.ok(focusHit && sendBtn && targetBtn, `80x12 Home ${mode.name}: composer and controls must exist`);
        assert.ok(z10Hits.length >= 3, `80x12 Home ${mode.name}: dropdown must render below controls`);
        for (const h of z10Hits) {
          assert.ok(
            h.row > sendBtn.row && h.row < 12,
            `80x12 Home ${mode.name}: z=10 row ${h.row} must stay strictly below controls row ${sendBtn.row} and above bottom bar`
          );
        }
        const botOverlayRow = Math.max(...z10Hits.map((h) => h.row));
        assert.ok(frame[botOverlayRow - 1].includes("╰") && frame[botOverlayRow - 1].includes("╯"), `80x12 Home ${mode.name}: bottom border must remain visible`);
        assert.equal(tui.hitTest(sendBtn.row, sendBtn.startCol + 1).action, "btn_send");
        assert.equal(tui.hitTest(targetBtn.row, targetBtn.startCol + 1).action, "toggle_target_dropdown");
        assert.equal(tui.hitTest(focusHit.row + 1, focusHit.startCol + 2).action, "focus_compose");
      }

      // 2. Compact target dropdown sliding window keeps the selected item (including [ ↻ Refresh ]) visible on 80x12 Channels
      tui.setState({
        activeNav: 2,
        selectedType: "channel",
        selectedChannel: "general",
        rightSidebarOpen: false,
        zenMode: false,
        targetDropdownOpen: true,
        agentList: ["antigravity", "opencode", "jules", "sentinel"],
        channelList: ["general", "backend"],
        threadMessages: {
          "channel:general": [{ from: "jules", message: "Msg", timestamp: "2026-11-25T10:00:00Z", read: false }]
        }
      });
      const allTargets = tui.getTargetDropdownItems();
      tui.setState({ targetDropdownIndex: allTargets.length - 1 });
      const compactFrame = tui.renderFrame(80, 12).map(stripAnsi);
      const compactHits = tui.getHitboxes().filter((h) => h.z === 10);
      assert.equal(compactHits.length, 4, "80x12 Channels has 4 free rows above composer -> 4-row compact target dropdown");
      assert.ok(
        compactHits.some((h) => h.action === "btn_refresh"),
        "Compact sliding window must keep selected [ ↻ Refresh ] action visible and clickable"
      );
      assert.ok(
        compactFrame.slice(3, 7).some((l) => l.includes("↻ Refresh")),
        "Compact sliding window must render [ ↻ Refresh ] inside rows 4..7"
      );

      // 3. Budget < 3 returns [] and skips overlay rendering rather than drawing over composer
      tui.setState({ composerBuffer: "/", slashMenuDismissed: false, targetDropdownOpen: false });
      assert.deepEqual(tui.buildSlashDropdownBox(40, 2), [], "buildSlashDropdownBox must return [] when maxBoxRows < 3");
      tui.setState({ composerBuffer: "", targetDropdownOpen: true });
      assert.deepEqual(tui.buildTargetDropdownBox(36, 2), [], "buildTargetDropdownBox must return [] when maxBoxRows < 3");

      tui.clearHitboxes();
      tui.renderComposerPanel(60, 6, 2, { centeredVertically: false, showHeading: false, minOverlayRow: 0 });
      assert.equal(
        tui.getHitboxes().filter((h) => h.z === 10).length,
        0,
        "renderComposerPanel must skip overlay when both roomAbove and roomBelow are under 3 rows"
      );
      assert.ok(tui.getHitboxes().some((h) => h.action === "focus_compose"), "Composer remains intact when overlay is skipped");
    });

    it("Truncates overflowing sub-tab pills on 36-col and 44-col top bars while keeping active tab, close ×, and Menu hitboxes aligned", () => {
      const longTabs = [
        { id: "home", kind: "home", label: "✦ Home", closable: false },
        { id: "peer:super-long-distributed-coordinator-agent", kind: "peer", target: "super-long-distributed-coordinator-agent", label: "@super-long-distributed-coordinator-agent", closable: true },
        { id: "channel:very-long-production-incidents-channel", kind: "channel", target: "very-long-production-incidents-channel", label: "#very-long-production-incidents-channel", closable: true },
        { id: "peer:🚀ワイドエージェント名前テスト", kind: "peer", target: "🚀ワイドエージェント名前テスト", label: "@🚀ワイドエージェント名前テスト", closable: true }
      ];

      for (const cols of [36, 44]) {
        for (const rightSidebarOpen of [false, true]) {
          for (const activeSubTabIndex of [1, 2, 3]) {
            const activeTab = longTabs[activeSubTabIndex];
            tui.setState({
              activeNav: activeTab.kind === "channel" ? 2 : 1,
              selectedType: activeTab.kind,
              selectedAgent: activeTab.kind === "peer" ? activeTab.target : "antigravity",
              selectedChannel: activeTab.kind === "channel" ? activeTab.target : "general",
              rightSidebarOpen,
              subTabs: longTabs,
              activeSubTabIndex,
              agentMeta: {
                "super-long-distributed-coordinator-agent": { total: 12, unread: 5 },
                "🚀ワイドエージェント名前テスト": { total: 3, unread: 2 }
              }
            });

            tui.clearHitboxes();
            const topLine = stripAnsi(tui.renderTopBar(cols));
            assert.equal(
              tui.stringWidth(topLine),
              cols,
              `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: Row 1 must have exact display width ${cols}`
            );

            const hits = tui.getHitboxes();
            const switchHit = hits.find((h) => h.action === "switch_subtab" && h.payload.id === activeTab.id);
            const closeHit = hits.find((h) => h.action === "close_subtab" && h.payload.id === activeTab.id);
            const menuHit = hits.find((h) => h.action === "toggle_sidebar");

            assert.ok(switchHit, `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: active switch_subtab hitbox must exist`);
            assert.ok(closeHit, `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: active close_subtab hitbox must exist`);
            assert.ok(menuHit, `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: toggle_sidebar hitbox must exist`);
            assert.equal(closeHit.startCol, switchHit.endCol + 1, "close_subtab must start immediately after switch_subtab");
            assert.ok(closeHit.endCol < menuHit.startCol, "sub-tab close hitbox must not overlap toggle_sidebar");

            // Verify rendered text includes ellipsis and close glyph
            assert.ok(topLine.includes("…"), `cols=${cols} tab=${activeSubTabIndex}: overflowing label must be truncated with …`);
            assert.ok(topLine.includes("× ]"), `cols=${cols} tab=${activeSubTabIndex}: closable pill must preserve × ] suffix`);

            // Verify exact display-column alignment for ASCII tabs
            if (activeSubTabIndex !== 3) {
              const closeText = topLine.slice(closeHit.startCol - 1, closeHit.endCol);
              assert.equal(closeText, "× ]", `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: close_subtab hitbox must align with '× ]'`);
              const expectedMenu = rightSidebarOpen ? "[ ☰·Open ]" : "[ ☰ ]";
              const menuText = topLine.slice(menuHit.startCol - 1, menuHit.endCol);
              assert.equal(menuText, expectedMenu, `cols=${cols} sidebar=${rightSidebarOpen} tab=${activeSubTabIndex}: toggle_sidebar hitbox must align with '${expectedMenu}'`);
            }
          }
        }
      }

      // Unread badge is dropped before truncating label when dropping the badge makes the full label fit
      tui.setState({
        activeNav: 1,
        selectedType: "peer",
        selectedAgent: "alpha-peer-1",
        rightSidebarOpen: false,
        subTabs: [
          { id: "home", kind: "home", label: "✦ Home", closable: false },
          { id: "peer:alpha-peer-1", kind: "peer", target: "alpha-peer-1", label: "@alpha-peer-1", closable: true }
        ],
        activeSubTabIndex: 1,
        agentMeta: { "alpha-peer-1": { total: 42, unread: 99 } }
      });
      tui.clearHitboxes();
      const dropBadgeLine = stripAnsi(tui.renderTopBar(36));
      assert.equal(tui.stringWidth(dropBadgeLine), 36);
      assert.ok(dropBadgeLine.includes("[ @alpha-peer-1 × ]"), "Unread badge should be dropped first so full label fits without ellipsis");
      assert.ok(!dropBadgeLine.includes("(99)"), "Dropped unread badge should not appear when space is tight");
    });
  });
});
