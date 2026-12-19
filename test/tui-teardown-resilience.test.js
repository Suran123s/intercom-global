/**
 * test/tui-teardown-resilience.test.js
 *
 * Regression tests for:
 * 1. Idempotent teardown, balanced mouse teardown (?1003l, no allMotion), signal/crash handlers,
 *    watcher error listener, resize listener, async error guards, draft preservation on send failure,
 *    and non-TTY launch checks.
 * 2. Unified focus state machine (focusMode) and centralized view transitions (navigateToView).
 */

const { describe, it, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { withIsolatedMeshEnv } = require("./helpers/isolated-env");

const ROOT_DIR = path.join(__dirname, "..");
const TUI_PATH = path.join(ROOT_DIR, "bin", "intercom-tui.js");
const CLI_BIN_PATH = path.join(ROOT_DIR, "bin", "intercom.js");
const tui = require("../bin/intercom-tui.js");

describe("Intercom TUI — Teardown Resilience, Error Guards, TTY Checks & Focus State Machine", () => {
  beforeEach(() => {
    tui.clearHitboxes();
    tui.setState({
      activeNav: 0,
      rightSidebarOpen: false,
      zenMode: false,
      selectedType: "peer",
      selectedAgent: "antigravity",
      selectedChannel: "general",
      agentList: ["antigravity", "opencode", "jules"],
      channelList: ["general", "alerts", "handoffs"],
      agentIdx: 0,
      channelIdx: 0,
      subTabs: [
        { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
        { id: "peer:antigravity", kind: "peer", target: "antigravity", label: "@antigravity", closable: true },
        { id: "channel:general", kind: "channel", target: "general", label: "#general", closable: true }
      ],
      activeSubTabIndex: 0,
      subTabScrollOffset: 0,
      composerBuffer: "",
      composerCursor: 0,
      focusMode: "composer_input",
      targetDropdownOpen: false,
      targetDropdownIndex: 0,
      slashMenuDismissed: false,
      slashSelectedIndex: 0,
      scrollOffset: 0,
      selectedMessageIndex: -1,
      peerFilterQuery: "",
      lastStatusNotice: ""
    });
  });

  after(() => {
    tui.destroyScreen();
  });

  describe("1. Balanced Mouse Teardown, Signal Handlers, Resize & Non-TTY Guards", () => {
    it("Writes \\x1b[?1003l in disableMouseTracking and omits allMotion: true in enableMouseTracking", () => {
      const chunks = [];
      const mockOut = { write: (chunk) => chunks.push(String(chunk)) };
      tui.disableMouseTracking(mockOut, { force: true });
      const written = chunks.join("");

      assert.ok(written.includes("\x1b[?1000l"), "Must disable basic mouse tracking");
      assert.ok(written.includes("\x1b[?1002l"), "Must disable cell motion tracking");
      assert.ok(written.includes("\x1b[?1003l"), "Must disable any-event (?1003l) mouse tracking");
      assert.ok(written.includes("\x1b[?1006l"), "Must disable SGR extended mouse mode");

      const src = fs.readFileSync(TUI_PATH, "utf8");
      assert.ok(!src.includes("allMotion: true"), "enableMouseTracking must not enable unused allMotion: true");
      assert.ok(src.includes('watcher.on("error"'), "Must attach watcher.on('error') listener");
      assert.ok(src.includes('screen.on("resize"'), "Must attach screen.on('resize') listener");
    });

    it("Registers SIGINT, SIGTERM, SIGHUP, uncaughtException, and unhandledRejection handlers", () => {
      const fakeProc = new EventEmitter();
      const registered = tui.registerProcessHandlers(fakeProc);
      assert.equal(registered, true);
      assert.equal(fakeProc.listenerCount("SIGINT"), 1);
      assert.equal(fakeProc.listenerCount("SIGTERM"), 1);
      assert.equal(fakeProc.listenerCount("SIGHUP"), 1);
      assert.equal(fakeProc.listenerCount("uncaughtException"), 1);
      assert.equal(fakeProc.listenerCount("unhandledRejection"), 1);
    });

    it("Handles screen resize events cleanly without throwing", async () => {
      assert.doesNotThrow(() => {
        tui.screen.emit("resize");
      });
      await tui.handleScreenResize();
    });

    it("Blocks non-TTY launches for both `intercom tui` and direct `bin/intercom-tui.js` with exit code 1 and zero raw ANSI", () => {
      const cleanEnv = { ...process.env };
      delete cleanEnv.NODE_TEST_CONTEXT;

      const cliRun = spawnSync(process.execPath, [CLI_BIN_PATH, "tui"], {
        cwd: ROOT_DIR,
        env: cleanEnv,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"]
      });
      assert.equal(cliRun.status, 1, "intercom tui must exit 1 on non-TTY");
      assert.match(cliRun.stderr, /TTY/i, "intercom tui must print a TTY error to stderr");
      assert.ok(!cliRun.stdout.includes("\x1b["), "intercom tui must not emit raw ANSI escapes on non-TTY stdout");

      const directRun = spawnSync(process.execPath, [TUI_PATH], {
        cwd: ROOT_DIR,
        env: cleanEnv,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"]
      });
      assert.equal(directRun.status, 1, "Direct bin/intercom-tui.js must exit 1 on non-TTY");
      assert.match(directRun.stderr, /TTY/i, "Direct bin/intercom-tui.js must print a TTY error to stderr");
      assert.ok(!directRun.stdout.includes("\x1b["), "Direct bin/intercom-tui.js must not emit raw ANSI escapes on non-TTY stdout");
    });
  });

  describe("2. Async Error Guards & Draft Preservation on Send Failure", () => {
    it("Catches channel dispatch errors and returns { ok: false, error } with status notice", async (t) => {
      withIsolatedMeshEnv(t, "intercom-tui-ch-err-");
      const channelsPath = path.join(process.env.INTERCOM_MESH_DIR, "channels");
      fs.rmSync(channelsPath, { recursive: true, force: true });
      fs.writeFileSync(channelsPath, "not-a-directory");
      const res = await tui.dispatchMessage(true, "alerts", "hello channel");
      assert.equal(res.ok, false);
      assert.ok(res.error, "Must return error message");
      assert.match(tui.getState().lastStatusNotice, /Send error:/);
    });

    it("Preserves composerBuffer and composerCursor when doSend fails (peer and channel)", async (t) => {
      withIsolatedMeshEnv(t, "intercom-tui-draft-");
      const peerDraft = "@../bad_peer important unsent peer draft";
      tui.setState({ composerBuffer: peerDraft, composerCursor: 15 });
      const peerRes = await tui.doSend();
      assert.equal(peerRes.ok, false);
      assert.equal(tui.getState().composerBuffer, peerDraft, "Peer send failure must preserve composerBuffer");
      assert.equal(tui.getState().composerCursor, 15, "Peer send failure must preserve composerCursor");

      const channelsPath = path.join(process.env.INTERCOM_MESH_DIR, "channels");
      fs.rmSync(channelsPath, { recursive: true, force: true });
      fs.writeFileSync(channelsPath, "not-a-directory");
      const chDraft = "#alerts important unsent channel draft";
      tui.setState({ composerBuffer: chDraft, composerCursor: 18 });
      const chRes = await tui.doSend();
      assert.equal(chRes.ok, false);
      assert.equal(tui.getState().composerBuffer, chDraft, "Channel send failure must preserve composerBuffer");
      assert.equal(tui.getState().composerCursor, 18, "Channel send failure must preserve composerCursor");
    });

    it("Preserves composerBuffer and composerCursor when /msg or /channel slash send fails", async (t) => {
      withIsolatedMeshEnv(t, "intercom-tui-slash-draft-");
      const msgDraft = "/msg ../bad_peer keep this draft";
      tui.setState({ composerBuffer: msgDraft, composerCursor: 10 });
      const msgRes = await tui.executeSlashCommand(msgDraft);
      assert.equal(msgRes.ok, false);
      assert.equal(tui.getState().composerBuffer, msgDraft);
      assert.equal(tui.getState().composerCursor, 10);

      const channelsPath = path.join(process.env.INTERCOM_MESH_DIR, "channels");
      fs.rmSync(channelsPath, { recursive: true, force: true });
      fs.writeFileSync(channelsPath, "not-a-directory");
      const chDraft = "/channel alerts keep this channel draft";
      tui.setState({ composerBuffer: chDraft, composerCursor: 12 });
      const chRes = await tui.executeSlashCommand(chDraft);
      assert.equal(chRes.ok, false);
      assert.equal(tui.getState().composerBuffer, chDraft);
      assert.equal(tui.getState().composerCursor, 12);
    });

    it("Guards clearInbox failures in /clear and btn_clear without throwing", async (t) => {
      withIsolatedMeshEnv(t, "intercom-tui-clear-err-");
      tui.setState({ activeNav: 1, selectedAgent: "../invalid_agent", composerBuffer: "" });
      await tui.executeSlashCommand("/clear");
      assert.match(tui.getState().lastStatusNotice, /Clear error:/);

      tui.setState({ activeNav: 1, selectedAgent: "../invalid_agent", composerBuffer: "", lastStatusNotice: "" });
      await tui.executeHitAction({ action: "btn_clear", payload: {} });
      assert.match(tui.getState().lastStatusNotice, /Clear error:/);
    });

    it("Guards handleHit and handleMouseWheel against unhandled promise rejections", async () => {
      const hitPromise = tui.handleHit(999, 999);
      assert.ok(hitPromise && typeof hitPromise.then === "function");
      await assert.doesNotReject(hitPromise);

      const wheelPromise = tui.handleMouseWheel(64);
      assert.ok(wheelPromise && typeof wheelPromise.then === "function");
      await assert.doesNotReject(wheelPromise);
    });
  });

  describe("3. Unified Focus State Machine & Centralized View Transitions", () => {
    it("Resets peerFilterActive when leaving Peers view via Enter, Tab, nav click, or select_agent and restores q/z/a", async () => {
      // Enter peer filter on Peers view
      tui.setState({ activeNav: 3 });
      await tui.handleKey("/", { name: "/" });
      assert.equal(tui.getState().focusMode, "peer_filter");
      assert.equal(tui.getState().peerFilterActive, true);

      // Leave via Enter (opens peer thread)
      await tui.handleKey("", { name: "return" });
      assert.equal(tui.getState().activeNav, 1);
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().focusMode, "composer_input");

      // Re-enter peer filter and leave via nav click to Info (4)
      tui.setState({ activeNav: 3 });
      await tui.handleKey("/", { name: "/" });
      assert.equal(tui.getState().peerFilterActive, true);
      await tui.executeHitAction({ action: "nav", payload: { index: 4 } });
      assert.equal(tui.getState().activeNav, 4);
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().focusMode, "unfocused");

      // Global z and a shortcuts work again on unfocused non-composer view
      const zRes = await tui.handleKey("z", { name: "z" });
      assert.equal(zRes.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, true);
      await tui.handleKey("z", { name: "z" });
      assert.equal(tui.getState().zenMode, false);

      const aRes = await tui.handleKey("a", { name: "a" });
      assert.equal(aRes.action, "toggle_activity");
      assert.equal(tui.getState().activeNav, 7);

      // Re-enter peer filter and leave via Tab (sub-tab switch)
      tui.setState({ activeNav: 3 });
      await tui.handleKey("/", { name: "/" });
      assert.equal(tui.getState().peerFilterActive, true);
      await tui.handleKey("", { name: "tab" });
      assert.notEqual(tui.getState().activeNav, 3);
      assert.equal(tui.getState().peerFilterActive, false);
    });

    it("Blocks global q, z, and a shortcuts while focusMode is composer_controls", async () => {
      tui.setState({ activeNav: 1, composerBuffer: "", focusMode: "composer_controls", composerControlZone: "send" });
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "send");

      const qRes = await tui.handleKey("q", { name: "q" });
      assert.notEqual(qRes.action, "quit", "q must not quit when focused on composer button");

      const zRes = await tui.handleKey("z", { name: "z" });
      assert.notEqual(zRes.action, "toggle_zen", "z must not toggle Zen when focused on composer button");
      assert.equal(tui.getState().zenMode, false);

      const aRes = await tui.handleKey("a", { name: "a" });
      assert.notEqual(aRes.action, "toggle_activity", "a must not jump to Activity when focused on composer button");
      assert.equal(tui.getState().activeNav, 1);

      // Global Ctrl+Z override still works in composer_controls
      const ctrlZ = await tui.handleKey("\x1a", { name: "z", ctrl: true });
      assert.equal(ctrlZ.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, true);
    });

    it("Returns focus cleanly to composer_input when activating Send on empty buffer or calling composeInput.focus()", async () => {
      tui.setState({ activeNav: 1, composerBuffer: "", focusMode: "composer_controls", composerControlZone: "send" });
      await tui.handleKey("", { name: "return" });
      const st = tui.getState();
      assert.equal(st.focusMode, "composer_input");
      assert.equal(st.composerFocused, true);
      assert.equal(st.composerFocusZone, "input");
      assert.equal(st.composerControlZone, null);

      tui.setState({ focusMode: "composer_controls", composerControlZone: "target" });
      tui.composeInput.focus();
      assert.equal(tui.getState().focusMode, "composer_input");
      assert.equal(tui.getState().composerFocused, true);
      assert.equal(tui.getState().composerFocusZone, "input");
    });

    it("Cycles sub-tabs backward on Shift+Tab when composerBuffer is empty and multiple sub-tabs exist, and enters clear zone when non-empty", async () => {
      tui.setState({ activeNav: 0, activeSubTabIndex: 0, composerBuffer: "", focusMode: "composer_input" });
      const resEmpty = await tui.handleKey("", { name: "tab", shift: true });
      assert.equal(resEmpty.action, "switch_subtab");
      assert.equal(tui.getState().activeSubTabIndex, 2, "Shift+Tab on empty multi-tab view must call prevSubTab()");

      tui.setState({ activeNav: 1, activeSubTabIndex: 1, composerBuffer: "draft text", focusMode: "composer_input" });
      const resNonEmpty = await tui.handleKey("", { name: "tab", shift: true });
      assert.equal(resNonEmpty.action, "focus_ring_move");
      assert.equal(tui.getState().focusMode, "composer_controls");
      assert.equal(tui.getState().composerFocusZone, "clear");
    });

    it("Transitions to message_selection on Shift+Up so r and f trigger Reply and Forward without typing into composerBuffer", async () => {
      tui.setState({
        activeNav: 1,
        selectedAgent: "jules",
        composerBuffer: "",
        focusMode: "composer_input",
        threadMessages: {
          "peer:jules": [
            { from: "jules", message: "First msg", timestamp: "2026-11-25T10:00:00Z" },
            { from: "jules", message: "Latest msg", timestamp: "2026-11-25T10:01:00Z" }
          ]
        }
      });

      const selRes = await tui.handleKey("", { name: "up", shift: true });
      assert.equal(selRes.action, "select_message");
      assert.equal(tui.getState().selectedMessageIndex, 1);
      assert.equal(tui.getState().focusMode, "message_selection");
      assert.equal(tui.getState().composerFocused, false);

      const replyRes = await tui.handleKey("r", { name: "r" });
      assert.equal(replyRes.action, "reply_message");
      assert.equal(tui.getState().composerBuffer, "@jules ");
      assert.equal(tui.getState().focusMode, "composer_input");

      // Select again and test Forward (f)
      tui.setState({ composerBuffer: "", focusMode: "composer_input", selectedMessageIndex: -1 });
      await tui.handleKey("", { name: "up", shift: true });
      const fwdRes = await tui.handleKey("f", { name: "f" });
      assert.equal(fwdRes.action, "forward_message");
      assert.equal(tui.getState().composerBuffer, "/msg  [Fwd from @jules]: Latest msg");
      assert.equal(tui.getState().focusMode, "composer_input");
    });

    it("Resolves Escape in deterministic order: overlays -> composerBuffer -> composer_controls -> peer_filter -> message_selection -> composer_input -> unfocused", async () => {
      // Overlays: targetDropdown -> sidebar -> zen -> composerBuffer -> composer_input -> unfocused
      tui.setState({
        activeNav: 1,
        targetDropdownOpen: true,
        rightSidebarOpen: true,
        zenMode: true,
        composerBuffer: "hello",
        focusMode: "composer_input"
      });

      assert.equal((await tui.handleKey("", { name: "escape" })).action, "close_target_dropdown");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "close_sidebar");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "exit_zen");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "clear_prompt");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "blur_compose");
      assert.equal(tui.getState().focusMode, "unfocused");

      // composer_controls -> composer_input -> unfocused
      tui.setState({ activeNav: 1, composerBuffer: "", focusMode: "composer_controls", composerControlZone: "send" });
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "focus_ring_exit");
      assert.equal(tui.getState().focusMode, "composer_input");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "blur_compose");
      assert.equal(tui.getState().focusMode, "unfocused");

      // peer_filter -> clears query first, then exits to unfocused
      tui.setState({ activeNav: 3, focusMode: "peer_filter", peerFilterQuery: "open" });
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "peer_filter_escape");
      assert.equal(tui.getState().peerFilterQuery, "");
      assert.equal(tui.getState().focusMode, "peer_filter");
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "peer_filter_escape");
      assert.equal(tui.getState().focusMode, "unfocused");

      // message_selection -> clears selection and transitions to unfocused
      tui.setState({ activeNav: 1, selectedMessageIndex: 0, focusMode: "message_selection" });
      assert.equal((await tui.handleKey("", { name: "escape" })).action, "clear_message_selection");
      assert.equal(tui.getState().selectedMessageIndex, -1);
      assert.equal(tui.getState().focusMode, "unfocused");
    });

    it("Maps legacy setState focus patches into unified focusMode", () => {
      tui.setState({ activeNav: 1, composerFocused: false, composerFocusZone: "clear" });
      assert.equal(tui.getState().focusMode, "composer_controls");
      assert.equal(tui.getState().composerControlZone, "clear");
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "clear");

      tui.setState({ activeNav: 3, peerFilterActive: true });
      assert.equal(tui.getState().focusMode, "peer_filter");
      assert.equal(tui.getState().peerFilterActive, true);
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "input");
    });
  });

  describe("4. Idempotent destroyScreen", () => {
    it("Only runs teardown once when destroyScreen() is called repeatedly", () => {
      let destroyCalls = 0;
      const origDestroy = tui.screen.destroy;
      tui.screen.destroy = () => {
        destroyCalls++;
      };
      try {
        const first = tui.destroyScreen();
        const second = tui.destroyScreen();
        assert.equal(first, true, "First destroyScreen call should execute teardown");
        assert.equal(second, false, "Second destroyScreen call should be a no-op");
        assert.equal(destroyCalls, 1, "screen.destroy must only be called once");
      } finally {
        tui.screen.destroy = origDestroy;
      }
    });
  });
});
