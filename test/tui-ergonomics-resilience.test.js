/**
 * test/tui-ergonomics-resilience.test.js
 *
 * Regression tests for TUI signal teardown (SIGINT/SIGTERM/SIGHUP, idempotent safeTeardown)
 * and centralized focus-state gating (isTextOrComposerActive, composerFocusZone, peerFilterActive).
 */

const { describe, it, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const tui = require("../bin/intercom-tui.js");
const { withIsolatedMeshEnv } = require("./helpers/isolated-env");

const TUI_BIN = path.resolve(__dirname, "..", "bin", "intercom-tui.js");

function spawnTuiAndSendSignal(signal, meshDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, INTERCOM_MESH_DIR: meshDir, INTERCOM_TUI_ALLOW_NON_TTY: "1" };
    delete env.NODE_TEST_CONTEXT;

    const child = spawn(process.execPath, [TUI_BIN], {
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let signalSent = false;

    const sendSig = () => {
      if (signalSent) return;
      signalSent = true;
      try {
        child.kill(signal);
      } catch (err) {
        reject(err);
      }
    };

    const startupFallback = setTimeout(sendSig, 400);
    const hardTimeout = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`Timed out waiting for child process to exit after ${signal}. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    }, 8000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      // Once mouse tracking enable sequence is written, signal handlers are registered
      if (!signalSent && stdout.includes("\x1b[?1006h")) {
        clearTimeout(startupFallback);
        setTimeout(sendSig, 30);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(startupFallback);
      clearTimeout(hardTimeout);
      reject(err);
    });

    child.on("exit", (code, exitSignal) => {
      clearTimeout(startupFallback);
      clearTimeout(hardTimeout);
      resolve({ code, exitSignal, stdout, stderr });
    });
  });
}

function spawnTuiAndTrigger(triggerFn, meshDir, label) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, INTERCOM_MESH_DIR: meshDir, INTERCOM_TUI_ALLOW_NON_TTY: "1" };
    delete env.NODE_TEST_CONTEXT;

    const child = spawn(process.execPath, [TUI_BIN], {
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let triggered = false;
    let cleanupFn = null;

    child.stdin.on("error", () => {});

    const runTrigger = () => {
      if (triggered) return;
      triggered = true;
      try {
        const res = triggerFn(child);
        if (typeof res === "function") cleanupFn = res;
      } catch (err) {
        reject(err);
      }
    };

    const startupFallback = setTimeout(runTrigger, 400);
    const hardTimeout = setTimeout(() => {
      if (cleanupFn) {
        try { cleanupFn(); } catch {}
      }
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`Timed out waiting for child process to exit after ${label}. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    }, 8000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (!triggered && stdout.includes("\x1b[?1006h")) {
        clearTimeout(startupFallback);
        setTimeout(runTrigger, 30);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(startupFallback);
      clearTimeout(hardTimeout);
      if (cleanupFn) {
        try { cleanupFn(); } catch {}
      }
      reject(err);
    });

    child.on("exit", (code, exitSignal) => {
      clearTimeout(startupFallback);
      clearTimeout(hardTimeout);
      if (cleanupFn) {
        try { cleanupFn(); } catch {}
      }
      resolve({ code, exitSignal, stdout, stderr });
    });
  });
}

describe("Intercom TUI Signal Teardown & Focus-State Gating", () => {
  after(() => {
    tui.destroyScreen();
  });

  beforeEach(() => {
    tui.resetTeardownState();
    tui.clearHitboxes();
    tui.setState({
      activeNav: 0,
      rightSidebarOpen: false,
      zenMode: false,
      selectedType: "peer",
      selectedAgent: "jules",
      selectedChannel: "general",
      agentList: ["antigravity", "opencode", "jules", "sentinel"],
      channelList: ["general", "alerts", "handoffs"],
      agentIdx: 2,
      channelIdx: 0,
      subTabs: [
        { id: "home", kind: "home", target: null, label: "✦ Home", closable: false },
        { id: "peer:jules", kind: "peer", target: "jules", label: "@jules", closable: true }
      ],
      activeSubTabIndex: 0,
      composerBuffer: "",
      composerCursor: 0,
      composerFocused: true,
      composerFocusZone: "input",
      targetDropdownOpen: false,
      targetDropdownIndex: 0,
      slashMenuDismissed: false,
      slashSelectedIndex: 0,
      peerFilterActive: false,
      peerFilterQuery: "",
      selectedMessageIndex: -1,
      scrollOffset: 0
    });
  });

  describe("1. Process Signal Teardown (Child Process)", () => {
    it("writes SGR mouse-disable and cursor-restore sequences and exits cleanly on SIGINT", async (t) => {
      const { meshDir } = withIsolatedMeshEnv(t, "intercom-tui-sigint-");
      const res = await spawnTuiAndSendSignal("SIGINT", meshDir);

      assert.equal(res.code, 0, `Expected clean exit code 0 on SIGINT, got code=${res.code}, signal=${res.exitSignal}, stderr=${res.stderr}`);
      assert.equal(res.exitSignal, null);
      assert.ok(res.stdout.includes("\x1b[?1000l"), "Must disable X10 mouse tracking (\\x1b[?1000l)");
      assert.ok(res.stdout.includes("\x1b[?1006l"), "Must disable SGR 1006 mouse tracking (\\x1b[?1006l)");
      assert.ok(res.stdout.includes("\x1b[?25h"), "Must restore terminal cursor visibility (\\x1b[?25h)");
    });

    it("writes SGR mouse-disable and cursor-restore sequences and exits cleanly on SIGTERM", async (t) => {
      const { meshDir } = withIsolatedMeshEnv(t, "intercom-tui-sigterm-");
      const res = await spawnTuiAndSendSignal("SIGTERM", meshDir);

      assert.equal(res.code, 0, `Expected clean exit code 0 on SIGTERM, got code=${res.code}, signal=${res.exitSignal}, stderr=${res.stderr}`);
      assert.equal(res.exitSignal, null);
      assert.ok(res.stdout.includes("\x1b[?1000l"), "Must disable X10 mouse tracking (\\x1b[?1000l)");
      assert.ok(res.stdout.includes("\x1b[?1006l"), "Must disable SGR 1006 mouse tracking (\\x1b[?1006l)");
      assert.ok(res.stdout.includes("\x1b[?25h"), "Must restore terminal cursor visibility (\\x1b[?25h)");
    });

    it("writes SGR mouse-disable and cursor-restore sequences and exits cleanly on SIGHUP", async (t) => {
      const { meshDir } = withIsolatedMeshEnv(t, "intercom-tui-sighup-");
      const res = await spawnTuiAndSendSignal("SIGHUP", meshDir);

      assert.equal(res.code, 0, `Expected clean exit code 0 on SIGHUP, got code=${res.code}, signal=${res.exitSignal}, stderr=${res.stderr}`);
      assert.equal(res.exitSignal, null);
      assert.ok(res.stdout.includes("\x1b[?1000l"), "Must disable X10 mouse tracking (\\x1b[?1000l)");
      assert.ok(res.stdout.includes("\x1b[?1006l"), "Must disable SGR 1006 mouse tracking (\\x1b[?1006l)");
      assert.ok(res.stdout.includes("\x1b[?25h"), "Must restore terminal cursor visibility (\\x1b[?25h)");
    });

    it("writes ANSI reset sequences and exits cleanly with code 0 on stdin EOF", async (t) => {
      const { meshDir } = withIsolatedMeshEnv(t, "intercom-tui-stdin-eof-");
      const res = await spawnTuiAndTrigger((child) => {
        child.stdin.end();
      }, meshDir, "stdin EOF");

      assert.equal(res.code, 0, `Expected clean exit code 0 on stdin EOF, got code=${res.code}, signal=${res.exitSignal}, stderr=${res.stderr}`);
      assert.equal(res.exitSignal, null);
      assert.ok(res.stdout.includes("\x1b[?1000l"), "Must disable X10 mouse tracking (\\x1b[?1000l)");
      assert.ok(res.stdout.includes("\x1b[?1006l"), "Must disable SGR 1006 mouse tracking (\\x1b[?1006l)");
      assert.ok(res.stdout.includes("\x1b[?25h"), "Must restore terminal cursor visibility (\\x1b[?25h)");
      assert.ok(!res.stderr.includes("uncaughtException"), `Unexpected uncaughtException on stderr: ${res.stderr}`);
    });

    it("exits cleanly with code 0 and no uncaughtException when stdout is destroyed before redraws", async (t) => {
      const { meshDir } = withIsolatedMeshEnv(t, "intercom-tui-stdout-epipe-");
      const res = await spawnTuiAndTrigger((child) => {
        child.stdout.destroy();
        const poke = () => {
          try {
            if (!child.stdin.destroyed && child.stdin.writable) {
              child.stdin.write("\x0c");
            }
          } catch {}
          try { child.kill("SIGWINCH"); } catch {}
        };
        poke();
        const timer = setInterval(poke, 50);
        return () => clearInterval(timer);
      }, meshDir, "stdout EPIPE");

      assert.equal(res.code, 0, `Expected clean exit code 0 on stdout EPIPE, got code=${res.code}, signal=${res.exitSignal}, stderr=${res.stderr}`);
      assert.equal(res.exitSignal, null);
      assert.ok(!res.stderr.includes("uncaughtException"), `Unexpected uncaughtException on stderr: ${res.stderr}`);
      assert.equal(res.stderr.trim(), "", `Expected empty stderr on stdout EPIPE, got: ${res.stderr}`);
    });
  });

  describe("2. Idempotent safeTeardown & Error Safety", () => {
    it("is idempotent and writes ANSI reset sequence only once across repeated calls", () => {
      const chunks = [];
      const mockOut = new PassThrough();
      mockOut.on("data", (d) => chunks.push(d.toString("utf8")));

      const first = tui.safeTeardown("SIGINT", 0, { output: mockOut, skipExit: true });
      const second = tui.safeTeardown("SIGTERM", 0, { output: mockOut, skipExit: true });

      assert.equal(first.skipped, false);
      assert.equal(second.skipped, true);
      assert.equal(chunks.join(""), "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h");
    });

    it("restores stdin raw mode and does not throw when screen.destroy or setRawMode throws", () => {
      const origDestroy = tui.screen.destroy;
      const origSetRawMode = process.stdin.setRawMode;
      let rawModeArg = "unset";

      tui.screen.destroy = () => {
        throw new Error("simulated partially destroyed screen");
      };
      process.stdin.setRawMode = (mode) => {
        rawModeArg = mode;
        throw new Error("simulated setRawMode failure");
      };

      const chunks = [];
      const mockOut = new PassThrough();
      mockOut.on("data", (d) => chunks.push(d.toString("utf8")));

      try {
        assert.doesNotThrow(() => {
          tui.safeTeardown("uncaughtException", 1, { output: mockOut, skipExit: true });
        });
        assert.equal(rawModeArg, false, "Must attempt to disable stdin raw mode");
        assert.equal(chunks.join(""), "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?25h");
      } finally {
        tui.screen.destroy = origDestroy;
        process.stdin.setRawMode = origSetRawMode;
      }
    });

    it("skips ANSI reset writes and completes cleanly when output stream is destroyed or unwritable", () => {
      // 1. Destroyed PassThrough stream
      const destroyedOut = new PassThrough();
      let destroyedWriteCalls = 0;
      const origWrite = destroyedOut.write.bind(destroyedOut);
      destroyedOut.write = (...args) => {
        destroyedWriteCalls += 1;
        return origWrite(...args);
      };
      destroyedOut.destroy();

      let destroyedRes;
      assert.doesNotThrow(() => {
        destroyedRes = tui.safeTeardown("stdout_epipe", 0, { output: destroyedOut, skipExit: true });
      });
      assert.deepEqual(destroyedRes, { skipped: false, reason: "stdout_epipe", exitCode: 0 });
      assert.equal(destroyedWriteCalls, 0, "Must not write ANSI reset to a destroyed output stream");

      // 2. Unwritable stream (writable: false)
      tui.resetTeardownState();
      let unwritableWriteCalls = 0;
      const unwritableOut = {
        writable: false,
        write() {
          unwritableWriteCalls += 1;
          throw new Error("write EPIPE");
        }
      };

      let unwritableRes;
      assert.doesNotThrow(() => {
        unwritableRes = tui.safeTeardown("stdout_epipe", 0, { output: unwritableOut, skipExit: true });
      });
      assert.deepEqual(unwritableRes, { skipped: false, reason: "stdout_epipe", exitCode: 0 });
      assert.equal(unwritableWriteCalls, 0, "Must not write ANSI reset to an unwritable output stream");
    });
  });

  describe("3. Centralized isTextOrComposerActive() Focus-State Gating", () => {
    it("returns true for composerFocused, non-none composerFocusZone, peerFilterActive, dropdowns, and non-empty buffer", () => {
      // Blurred baseline
      tui.setState({
        activeNav: 0,
        composerFocused: false,
        composerFocusZone: "none",
        peerFilterActive: false,
        targetDropdownOpen: false,
        composerBuffer: ""
      });
      assert.equal(tui.isTextOrComposerActive(), false);

      // Composer focused
      tui.setState({ composerFocused: true, composerFocusZone: "input" });
      assert.equal(tui.isTextOrComposerActive(), true);

      // Action-row composer focus zones (composerFocused is false, composerFocusZone !== "none")
      for (const zone of ["target", "send", "clear"]) {
        tui.setState({ composerFocused: false, composerFocusZone: zone });
        assert.equal(tui.isTextOrComposerActive(), true, `Must be active when composerFocusZone="${zone}"`);
      }

      // Peer filter active
      tui.setState({ activeNav: 3, composerFocused: false, composerFocusZone: "none", peerFilterActive: true });
      assert.equal(tui.isTextOrComposerActive(), true);

      // Target dropdown modal overlay open
      tui.setState({ activeNav: 0, composerFocused: false, composerFocusZone: "none", peerFilterActive: false, targetDropdownOpen: true });
      assert.equal(tui.isTextOrComposerActive(), true);

      // Slash command overlay visible
      tui.setState({ activeNav: 0, composerFocused: false, composerFocusZone: "none", targetDropdownOpen: false, composerBuffer: "/" });
      assert.equal(tui.isTextOrComposerActive(), true);
    });

    it("blocks global hotkeys q, z, and a while navigating composerFocusZone (target/send/clear)", async () => {
      for (const zone of ["target", "send", "clear"]) {
        tui.setState({
          activeNav: 0,
          composerFocused: false,
          composerFocusZone: zone,
          composerBuffer: "",
          zenMode: false
        });

        const qRes = await tui.handleKey("q", { name: "q" });
        assert.notEqual(qRes.action, "quit", `q must not quit when composerFocusZone="${zone}"`);

        const zRes = await tui.handleKey("z", { name: "z" });
        assert.notEqual(zRes.action, "toggle_zen", `z must not toggle zen when composerFocusZone="${zone}"`);
        assert.equal(tui.getState().zenMode, false);

        const aRes = await tui.handleKey("a", { name: "a" });
        assert.notEqual(aRes.action, "toggle_activity", `a must not open activity when composerFocusZone="${zone}"`);
        assert.equal(tui.getState().activeNav, 0);
      }
    });

    it("blocks global hotkeys q, z, and a while targetDropdownOpen is true", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: false,
        composerFocusZone: "none",
        targetDropdownOpen: true,
        composerBuffer: "",
        zenMode: false
      });

      const qRes = await tui.handleKey("q", { name: "q" });
      assert.notEqual(qRes.action, "quit");

      const zRes = await tui.handleKey("z", { name: "z" });
      assert.notEqual(zRes.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, false);

      const aRes = await tui.handleKey("a", { name: "a" });
      assert.notEqual(aRes.action, "toggle_activity");
      assert.equal(tui.getState().activeNav, 0);
    });

    it("allows global hotkeys z, a, and q once composer is blurred via Escape", async () => {
      tui.setState({ activeNav: 0, composerFocused: true, composerFocusZone: "input", composerBuffer: "" });

      const escRes = await tui.handleKey("", { name: "escape" });
      assert.equal(escRes.action, "blur_compose");
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "none");
      assert.equal(tui.isTextOrComposerActive(), false);

      const zRes = await tui.handleKey("z", { name: "z" });
      assert.equal(zRes.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, true);

      const aRes = await tui.handleKey("a", { name: "a" });
      assert.equal(aRes.action, "toggle_activity");
      assert.equal(tui.getState().activeNav, 7);

      const qRes = await tui.handleKey("q", { name: "q" });
      assert.equal(qRes.action, "quit");
    });
  });

  describe("4. peerFilterActive Reset on Escape & Panel Switch", () => {
    it("types q/z/a into peer filter without firing hotkeys, and resets peerFilterActive + query on Escape", async () => {
      tui.setState({ activeNav: 3 });
      assert.equal(tui.getState().composerFocusZone, "none");

      await tui.handleKey("/", { name: "/" });
      assert.equal(tui.getState().peerFilterActive, true);
      assert.equal(tui.isTextOrComposerActive(), true);

      // Typing q, z, a must go into filter query instead of triggering global hotkeys
      await tui.handleKey("q", { name: "q" });
      await tui.handleKey("z", { name: "z" });
      await tui.handleKey("a", { name: "a" });
      assert.equal(tui.getState().peerFilterQuery, "qza");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().activeNav, 3);

      // Single Escape resets both peerFilterActive and peerFilterQuery
      const escRes = await tui.handleKey("", { name: "escape" });
      assert.equal(escRes.action, "peer_filter_escape");
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().peerFilterQuery, "");
      assert.equal(tui.isTextOrComposerActive(), false);
    });

    it("resets peerFilterActive and clears peerFilterQuery when switching panels", async () => {
      // Case A: Switching via nav hitbox (Peers -> Info)
      tui.setState({ activeNav: 3, peerFilterActive: true, peerFilterQuery: "jules" });
      await tui.executeHitAction({ action: "nav", payload: { index: 4 } });
      assert.equal(tui.getState().activeNav, 4);
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().peerFilterQuery, "");

      // Case B: Switching via switchSubTab (Peers -> Home)
      tui.setState({ activeNav: 3, peerFilterActive: true, peerFilterQuery: "open" });
      tui.switchSubTab(0);
      assert.equal(tui.getState().activeNav, 0);
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().peerFilterQuery, "");

      // Case C: Switching via open_activity hitbox (Peers -> Activity)
      tui.setState({ activeNav: 3, peerFilterActive: true, peerFilterQuery: "sen" });
      await tui.executeHitAction({ action: "open_activity", payload: {} });
      assert.equal(tui.getState().activeNav, 7);
      assert.equal(tui.getState().peerFilterActive, false);
      assert.equal(tui.getState().peerFilterQuery, "");
    });
  });

  describe("5. Target Dropdown Modal Key Trap & Overlay Precedence", () => {
    it("blurs composer on open, traps printable/backspace/slash keys, keeps target dropdown visible, and restores focus on Escape", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: true,
        composerFocusZone: "input",
        composerBuffer: "draft",
        slashMenuDismissed: false,
        targetDropdownOpen: false
      });

      // Open target dropdown from a focused composer
      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      const opened = tui.getState();
      assert.equal(opened.targetDropdownOpen, true);
      assert.equal(opened.composerFocused, false);
      assert.equal(opened.composerFocusZone, "target");
      assert.equal(opened.slashMenuOpen, false);

      // Printable keys, Backspace, and "/" must be trapped without mutating composerBuffer
      for (const [str, key] of [
        ["h", { name: "h" }],
        ["i", { name: "i" }],
        ["!", { name: "!" }],
        ["", { name: "backspace" }],
        ["/", { name: "/" }]
      ]) {
        const res = await tui.handleKey(str, key);
        assert.equal(res.handled, true);
        assert.equal(res.action, "target_dropdown_noop");
      }

      const afterKeys = tui.getState();
      assert.equal(afterKeys.composerBuffer, "draft");
      assert.equal(afterKeys.targetDropdownOpen, true);
      assert.equal(afterKeys.slashMenuOpen, false);

      // Rendered frame must show the target dropdown and not the slash command menu
      const frame = tui.stripAnsi(tui.renderFrame(100, 30));
      assert.ok(frame.includes("Select Target"), "Target dropdown must remain visible");
      assert.ok(!frame.includes("/msg"), "Slash menu must not override open target dropdown");

      // Pressing Escape closes dropdown and restores composer focus for composer views
      const escRes = await tui.handleKey("", { name: "escape" });
      assert.equal(escRes.handled, true);
      assert.equal(escRes.action, "close_target_dropdown");
      const closed = tui.getState();
      assert.equal(closed.targetDropdownOpen, false);
      assert.equal(closed.composerFocused, true);
      assert.equal(closed.composerFocusZone, "input");
    });

    it("keeps target dropdown visible when opened over a leading-slash draft and restores focus on toggle close", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: true,
        composerFocusZone: "input",
        composerBuffer: "/m",
        slashMenuDismissed: false,
        targetDropdownOpen: false
      });

      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, true);
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "target");

      // Even if slashMenuDismissed is reset externally while dropdown is open, target dropdown wins precedence
      tui.setState({ slashMenuDismissed: false });
      const frame = tui.stripAnsi(tui.renderFrame(100, 30));
      assert.ok(frame.includes("Select Target"), "Target dropdown must take visual precedence over slash menu");
      assert.ok(!frame.includes("/msg"), "Slash menu must stay hidden while targetDropdownOpen is true");

      // Closing via toggle_target_dropdown restores composer focus on composer views
      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      const closed = tui.getState();
      assert.equal(closed.targetDropdownOpen, false);
      assert.equal(closed.composerFocused, true);
      assert.equal(closed.composerFocusZone, "input");
    });

    it("blocks background draft edits even when setState sets both targetDropdownOpen and composerFocused true", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: true,
        composerFocusZone: "input",
        targetDropdownOpen: true,
        composerBuffer: "keep",
        slashMenuDismissed: false
      });

      const slashRes = await tui.handleKey("/", { name: "/" });
      assert.equal(slashRes.handled, true);
      assert.equal(slashRes.action, "target_dropdown_noop");

      const bsRes = await tui.handleKey("", { name: "backspace" });
      assert.equal(bsRes.handled, true);
      assert.equal(bsRes.action, "target_dropdown_noop");

      assert.equal(tui.getState().composerBuffer, "keep");
      assert.equal(tui.getState().targetDropdownOpen, true);
    });

    it("preserves global Ctrl+B sidebar shortcut while targetDropdownOpen is true", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: false,
        composerFocusZone: "target",
        targetDropdownOpen: true,
        rightSidebarOpen: false
      });

      const res = await tui.handleKey("\x02", { name: "b", ctrl: true });
      assert.equal(res.handled, true);
      assert.equal(res.action, "toggle_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, true);
      assert.equal(tui.getState().targetDropdownOpen, true);
    });

    it("restores composer focus on outside-click dismissal of target dropdown in composer views (activeNav <= 2)", async () => {
      tui.setState({
        activeNav: 0,
        composerFocused: true,
        composerFocusZone: "input",
        composerBuffer: "draft",
        rightSidebarOpen: false,
        targetDropdownOpen: false
      });

      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, true);
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "target");

      tui.renderFrame(100, 30);
      const menuHit = tui.getHitboxes().find((h) => h.action === "toggle_sidebar");
      assert.ok(menuHit, "Menu hitbox must be present for outside click");

      // Dismiss dropdown via outside click
      tui.handleHit(menuHit.row, menuHit.startCol + 1);
      const dismissed = tui.getState();
      assert.equal(dismissed.targetDropdownOpen, false, "Outside click must close target dropdown");
      assert.equal(dismissed.composerFocused, true, "Outside click on composer view must restore composerFocused");
      assert.equal(dismissed.composerFocusZone, "input", "Outside click on composer view must restore composerFocusZone to input");
      assert.equal(dismissed.rightSidebarOpen, false, "Outside click must not leak to toggle_sidebar");

      // Typing printable characters must append to composerBuffer again
      const keyRes = await tui.handleKey("!", { name: "!" });
      assert.equal(keyRes.handled, true);
      assert.equal(tui.getState().composerBuffer, "draft!");

      // Pressing Enter must NOT re-open the target dropdown
      await tui.handleKey("\r", { name: "return" });
      assert.equal(tui.getState().targetDropdownOpen, false, "Enter must not re-open target dropdown after outside-click dismissal");
    });

    it("resets focus to none on outside-click dismissal in non-composer views (activeNav > 2) and restores global hotkeys", async () => {
      tui.setState({
        activeNav: 4, // Info view (non-composer)
        composerFocused: false,
        composerFocusZone: "none",
        composerBuffer: "",
        zenMode: false,
        rightSidebarOpen: false,
        targetDropdownOpen: false
      });

      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, true);
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "target");

      tui.renderFrame(100, 30);
      // Click outside any overlay hitbox (row 1, col 2 is outside target dropdown)
      tui.handleHit(1, 2);
      const dismissed = tui.getState();
      assert.equal(dismissed.targetDropdownOpen, false, "Outside click must close target dropdown on non-composer view");
      assert.equal(dismissed.composerFocused, false, "Non-composer view must keep composerFocused false");
      assert.equal(dismissed.composerFocusZone, "none", "Non-composer view must reset composerFocusZone to none");

      // Global hotkey 'z' must work immediately after dismissal
      const zenRes = await tui.handleKey("z", { name: "z" });
      assert.equal(zenRes.handled, true);
      assert.equal(zenRes.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, true);
    });

    it("restores focus when btn_refresh closes an open target dropdown without altering focus when already closed", async () => {
      // 1. Triggering btn_refresh while targetDropdownOpen is true restores composer focus
      tui.setState({
        activeNav: 0,
        composerFocused: true,
        composerFocusZone: "input",
        targetDropdownOpen: false
      });
      await tui.executeHitAction({ action: "toggle_target_dropdown", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, true);
      assert.equal(tui.getState().composerFocusZone, "target");

      await tui.executeHitAction({ action: "btn_refresh", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, false);
      assert.equal(tui.getState().composerFocused, true);
      assert.equal(tui.getState().composerFocusZone, "input");

      // 2. Triggering btn_refresh from Info view when targetDropdownOpen is already false leaves focus unchanged
      tui.setState({
        activeNav: 4,
        composerFocused: false,
        composerFocusZone: "none",
        targetDropdownOpen: false
      });
      await tui.executeHitAction({ action: "btn_refresh", payload: {} });
      assert.equal(tui.getState().targetDropdownOpen, false);
      assert.equal(tui.getState().composerFocused, false);
      assert.equal(tui.getState().composerFocusZone, "none");
    });
  });

  describe("6. Non-Composer View Draft Isolation (Settings, Peers, Activity)", () => {
    it("ignores hidden plain and slash drafts in isTextOrComposerActive and slashMenuOpen on non-composer views", () => {
      for (const nav of [3, 4, 5, 6, 7]) {
        for (const draft of ["unsent draft", "/help", "/m"]) {
          tui.setState({
            activeNav: nav,
            composerBuffer: draft,
            slashMenuDismissed: false,
            peerFilterActive: false
          });
          assert.equal(tui.isTextOrComposerActive(), false, `isTextOrComposerActive must be false on nav=${nav} with draft="${draft}"`);
          assert.equal(tui.getState().slashMenuOpen, false, `slashMenuOpen must be false on nav=${nav} with draft="${draft}"`);
        }
      }

      // Peers filter remains active on Peers view
      tui.setState({
        activeNav: 3,
        composerBuffer: "/help",
        peerFilterActive: true
      });
      assert.equal(tui.isTextOrComposerActive(), true);
      assert.equal(tui.getState().slashMenuOpen, false);
    });

    it("allows global hotkeys (z, a, q) on Settings, Peers, and Activity with hidden plain or slash drafts", async () => {
      for (const nav of [3, 5, 7]) {
        for (const draft of ["hidden draft", "/help"]) {
          tui.setState({
            activeNav: nav,
            composerBuffer: draft,
            zenMode: false,
            peerFilterActive: false
          });

          const zRes = await tui.handleKey("z", { name: "z" });
          assert.equal(zRes.action, "toggle_zen", `z must toggle zen on nav=${nav} with draft="${draft}"`);
          assert.equal(tui.getState().zenMode, true);

          const aRes = await tui.handleKey("a", { name: "a" });
          assert.equal(aRes.action, "toggle_activity", `a must toggle activity on nav=${nav} with draft="${draft}"`);

          // Restore non-composer nav and check q
          tui.setState({ activeNav: nav, composerBuffer: draft, peerFilterActive: false });
          const qRes = await tui.handleKey("q", { name: "q" });
          assert.equal(qRes.action, "quit", `q must quit on nav=${nav} with draft="${draft}"`);
          assert.equal(tui.getState().composerBuffer, draft, "draft must remain preserved");
        }
      }
    });

    it("allows Settings navigation, Enter/Space toggle, and toggle_setting click with hidden plain and slash drafts", async () => {
      for (const draft of ["unsent draft", "/help"]) {
        tui.setState({
          activeNav: 5,
          composerBuffer: draft,
          selectedSettingIndex: 0,
          settings: { showCornerStats: true }
        });

        const downRes = await tui.handleKey("", { name: "down" });
        assert.equal(downRes.action, "setting_move");
        assert.equal(tui.getState().selectedSettingIndex, 1);

        const upRes = await tui.handleKey("", { name: "up" });
        assert.equal(upRes.action, "setting_move");
        assert.equal(tui.getState().selectedSettingIndex, 0);

        const beforeToggle = tui.getState().settings.showCornerStats;
        const enterRes = await tui.handleKey("", { name: "return" });
        assert.equal(enterRes.action, "setting_toggled", `Enter must toggle setting, not run slash command for draft="${draft}"`);
        assert.equal(tui.getState().activeNav, 5);
        assert.equal(tui.getState().composerBuffer, draft, "hidden draft must not be consumed on Settings Enter");

        // Render Settings and click a toggle_setting hitbox via handleHit
        tui.renderFrame(100, 30);
        const settingHit = tui.getHitboxes().find((h) => h.action === "toggle_setting");
        assert.ok(settingHit, "Settings view should register a toggle_setting hitbox");
        const beforeClick = { ...tui.getState().settings };
        const clickCol = settingHit.startCol + (draft === "/help" ? 1 : 0);
        tui.handleHit(settingHit.row, clickCol);
        // Allow async executeHitAction microtask to settle
        await new Promise((r) => setTimeout(r, 10));
        const afterClick = tui.getState().settings;
        const key = settingHit.payload.key;
        assert.notEqual(afterClick[key], beforeClick[key], `Clicking toggle_setting must not be swallowed for draft="${draft}"`);
        assert.equal(tui.getState().composerBuffer, draft, "hidden draft must stay intact after Settings click");
      }
    });

    it("exits zenMode before closing rightSidebarOpen on Escape without clearing hidden draft on non-composer views", async () => {
      tui.setState({
        activeNav: 5,
        composerBuffer: "/help",
        rightSidebarOpen: true,
        zenMode: true,
        peerFilterActive: false
      });

      const esc1 = await tui.handleKey("", { name: "escape" });
      assert.equal(esc1.action, "exit_zen");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().rightSidebarOpen, true);
      assert.equal(tui.getState().composerBuffer, "/help");

      const esc2 = await tui.handleKey("", { name: "escape" });
      assert.equal(esc2.action, "close_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, false);
      assert.equal(tui.getState().composerBuffer, "/help");

      // Further Escape does not wipe hidden draft
      const esc3 = await tui.handleKey("", { name: "escape" });
      assert.notEqual(esc3.action, "clear_prompt");
      assert.equal(tui.getState().composerBuffer, "/help");
    });

    it("scrolls Peers and Activity via Up/Down and mouse wheel without slash-menu hijacking", async () => {
      // Peers Up/Down + wheel with slash draft (enough peers to exceed viewport height)
      const manyPeers = Array.from({ length: 30 }, (_, i) => `peer-${String(i).padStart(2, "0")}`);
      tui.setState({
        activeNav: 3,
        agentList: manyPeers,
        agentIdx: 0,
        selectedAgent: manyPeers[0],
        scrollOffset: 0,
        composerBuffer: "/help",
        slashSelectedIndex: 0,
        peerFilterActive: false
      });

      const peerDown = await tui.handleKey("", { name: "down" });
      assert.equal(peerDown.action, "peer_move");
      assert.equal(tui.getState().selectedAgent, manyPeers[1]);

      await tui.handleMouseWheel(65); // Wheel down on list view increases scrollOffset
      assert.equal(tui.getState().scrollOffset, 3);
      assert.equal(tui.getState().slashSelectedIndex, 0, "Wheel must not hijack slashSelectedIndex on Peers");

      // Activity Up/Down + wheel with slash draft (enough entries to scroll)
      const manyLogs = Array.from({ length: 40 }, (_, i) => `Event ${i + 1}`);
      tui.setState({
        activeNav: 7,
        activityLog: manyLogs,
        scrollOffset: 0,
        composerBuffer: "/help",
        slashSelectedIndex: 0
      });

      const actDown = await tui.handleKey("", { name: "down" });
      assert.equal(actDown.action, "scroll");
      assert.equal(tui.getState().scrollOffset, 1);

      await tui.handleMouseWheel(65); // Wheel down
      assert.equal(tui.getState().scrollOffset, 4);
      assert.equal(tui.getState().slashSelectedIndex, 0, "Wheel must not hijack slashSelectedIndex on Activity");
      assert.equal(tui.getState().composerBuffer, "/help");
    });

    it("guards @/# Tab autocomplete on non-composer views and restores slash menu upon returning to Home", async () => {
      tui.setState({
        activeNav: 5,
        composerFocused: true, // simulate stale focus state
        composerBuffer: "@alpha",
        agentList: ["alpha", "beta"]
      });

      const tabRes = await tui.handleKey("\t", { name: "tab" });
      assert.notEqual(tabRes.action, "autocomplete_peer", "Tab must not mutate hidden @ draft on non-composer view");
      assert.equal(tui.getState().composerBuffer, "@alpha");

      // Return to Home with a slash draft -> preserved and slash menu automatically reopens
      tui.setState({ activeNav: 5, composerBuffer: "/he" });
      assert.equal(tui.getState().slashMenuOpen, false);

      tui.switchSubTab(0); // Back to Home (activeNav = 0)
      assert.equal(tui.getState().activeNav, 0);
      assert.equal(tui.getState().composerBuffer, "/he");
      assert.equal(tui.getState().slashMenuOpen, true, "Slash menu should reopen automatically on return to composer view");
      assert.equal(tui.isTextOrComposerActive(), true);
    });
  });

  describe("7. Zen Mode Escape Precedence over Hidden Sidebar", () => {
    it("exits Zen mode on first Escape and reveals preserved sidebar when sidebar was opened before Ctrl+Z", async () => {
      tui.setState({
        activeNav: 0,
        composerBuffer: "",
        rightSidebarOpen: false,
        zenMode: false
      });

      // Open sidebar, then enter Zen mode via Ctrl+Z
      const sbRes = await tui.handleKey("", { name: "b", ctrl: true });
      assert.equal(sbRes.action, "toggle_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, true);

      const zenRes = await tui.handleKey("", { name: "z", ctrl: true });
      assert.equal(zenRes.action, "toggle_zen");
      assert.equal(tui.getState().zenMode, true);
      assert.equal(tui.getState().rightSidebarOpen, true);

      const frameInZen = tui.renderFrame(80, 24).join("\n");
      const esc1 = await tui.handleKey("", { name: "escape" });
      assert.equal(esc1.action, "exit_zen");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().rightSidebarOpen, true);

      const frameAfterEsc1 = tui.renderFrame(80, 24).join("\n");
      assert.notEqual(frameAfterEsc1, frameInZen, "First Escape in Zen mode must visibly exit Zen mode");
      assert.ok(tui.getHitboxes().some((h) => h.action === "nav"), "Sidebar nav hitboxes should reappear after exiting Zen");

      const esc2 = await tui.handleKey("", { name: "escape" });
      assert.equal(esc2.action, "close_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, false);
    });

    it("exits Zen mode on first Escape after toggling Ctrl+B inside Zen mode and on narrow viewports", async () => {
      tui.setState({
        activeNav: 0,
        composerBuffer: "",
        rightSidebarOpen: false,
        zenMode: true
      });

      const sbRes = await tui.handleKey("", { name: "b", ctrl: true });
      assert.equal(sbRes.action, "toggle_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, true);
      assert.equal(tui.getState().zenMode, true);

      const frameInZen = tui.renderFrame(80, 24).join("\n");
      const esc1 = await tui.handleKey("", { name: "escape" });
      assert.equal(esc1.action, "exit_zen");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().rightSidebarOpen, true);

      const frameAfterEsc1 = tui.renderFrame(80, 24).join("\n");
      assert.notEqual(frameAfterEsc1, frameInZen, "First Escape must exit Zen mode even after Ctrl+B inside Zen");

      // Narrow viewport (< 44 cols) where sidebar is hidden by width still exits Zen on first Escape
      tui.setState({ zenMode: true, rightSidebarOpen: true, composerBuffer: "" });
      const narrowZen = tui.renderFrame(40, 20).join("\n");
      const narrowEsc = await tui.handleKey("", { name: "escape" });
      assert.equal(narrowEsc.action, "exit_zen");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().rightSidebarOpen, true);
      assert.notEqual(tui.renderFrame(40, 20).join("\n"), narrowZen);
    });
  });

  describe("8. Thread Message Selection Auto-Scroll & Escape Focus Order", () => {
    const buildThread = (count, prefix) =>
      Array.from({ length: count }, (_, i) => ({
        id: `${prefix}-msg-${i}`,
        from: i % 2 === 0 ? "peer-alpha" : "claude",
        timestamp: `2026-12-27T10:00:${String(i).padStart(2, "0")}Z`,
        message: `${prefix}-BODY-${String(i).padStart(2, "0")}`
      }));

    it("auto-scrolls selected messages into view, preserves selection on Escape blur, and enables r/f quick actions in Peer Inbox and Channels at 80x20", async () => {
      const origCols = tui.screen.program.cols;
      const origRows = tui.screen.program.rows;
      tui.screen.program.cols = 80;
      tui.screen.program.rows = 20;

      try {
        const scenarios = [
          {
            label: "Peer Inbox",
            activeNav: 1,
            selectedType: "peer",
            selectedAgent: "peer-alpha",
            cacheKey: "peer:peer-alpha",
            prefix: "PEER"
          },
          {
            label: "Channels",
            activeNav: 2,
            selectedType: "channel",
            selectedChannel: "general",
            cacheKey: "channel:general",
            prefix: "CHAN"
          }
        ];

        for (const sc of scenarios) {
          const msgs = buildThread(20, sc.prefix);
          tui.setState({
            activeNav: sc.activeNav,
            selectedType: sc.selectedType,
            selectedAgent: sc.selectedAgent || "peer-alpha",
            selectedChannel: sc.selectedChannel || "general",
            composerFocused: true,
            composerFocusZone: "input",
            composerBuffer: "",
            rightSidebarOpen: false,
            zenMode: false,
            scrollOffset: 0,
            selectedMessageIndex: -1,
            threadMessages: { [sc.cacheKey]: msgs }
          });

          // Initial render at bottom should not show older message 8
          const initialPlain = tui.stripAnsi(tui.renderFrame(80, 20).join("\n"));
          assert.ok(!initialPlain.includes(`${sc.prefix}-BODY-08`), `${sc.label}: msg 08 should start off-screen`);

          // Press Shift+Up 12 times: selects index 19 -> 18 -> ... -> 8
          for (let i = 0; i < 12; i++) {
            const res = await tui.handleKey("", { name: "up", shift: true });
            assert.equal(res.action, "select_message");
          }
          assert.equal(tui.getState().selectedMessageIndex, 8, `${sc.label}: selectedMessageIndex should reach 8`);
          assert.ok(tui.getState().scrollOffset > 0, `${sc.label}: scrollOffset must increase to reveal older selection`);

          const scrolledPlain = tui.stripAnsi(tui.renderFrame(80, 20).join("\n"));
          assert.ok(scrolledPlain.includes(`${sc.prefix}-BODY-08`), `${sc.label}: selected msg 08 must be scrolled into frame`);
          assert.ok(scrolledPlain.includes("Reply") && scrolledPlain.includes("Forward"), `${sc.label}: selected msg action row should be visible`);

          // Alt+Down moves selection forward and keeps it visible
          const downRes = await tui.handleKey("", { name: "down", meta: true });
          assert.equal(downRes.action, "select_message");
          assert.equal(tui.getState().selectedMessageIndex, 9);
          const afterDownPlain = tui.stripAnsi(tui.renderFrame(80, 20).join("\n"));
          assert.ok(afterDownPlain.includes(`${sc.prefix}-BODY-09`), `${sc.label}: selected msg 09 must remain visible`);

          // First Escape blurs composer WITHOUT clearing selectedMessageIndex
          const esc1 = await tui.handleKey("", { name: "escape" });
          assert.equal(esc1.action, "blur_compose", `${sc.label}: first Escape must blur composer`);
          assert.equal(tui.getState().composerFocused, false);
          assert.equal(tui.getState().selectedMessageIndex, 9, `${sc.label}: selection must survive composer blur`);

          // Quick action 'r' triggers reply_message
          const rRes = await tui.handleKey("r", { name: "r" });
          assert.equal(rRes.action, "reply_message", `${sc.label}: 'r' must trigger reply_message when composer unfocused`);
          assert.ok(tui.getState().composerBuffer.startsWith("@"), `${sc.label}: reply must populate @mention in composer`);

          // Clear reply draft -> blur composer -> trigger 'f' forward_message
          assert.equal((await tui.handleKey("", { name: "escape" })).action, "clear_prompt");
          assert.equal((await tui.handleKey("", { name: "escape" })).action, "blur_compose");
          assert.equal(tui.getState().selectedMessageIndex, 9);

          const fRes = await tui.handleKey("f", { name: "f" });
          assert.equal(fRes.action, "forward_message", `${sc.label}: 'f' must trigger forward_message when composer unfocused`);
          assert.ok(tui.getState().composerBuffer.includes(`${sc.prefix}-BODY-09`), `${sc.label}: forward must include selected message body`);

          // Clear forward draft -> blur composer -> next Escape clears selectedMessageIndex
          assert.equal((await tui.handleKey("", { name: "escape" })).action, "clear_prompt");
          assert.equal((await tui.handleKey("", { name: "escape" })).action, "blur_compose");
          const clearSelEsc = await tui.handleKey("", { name: "escape" });
          assert.equal(clearSelEsc.action, "clear_message_selection", `${sc.label}: subsequent Escape must clear message selection`);
          assert.equal(tui.getState().selectedMessageIndex, -1);
        }
      } finally {
        tui.screen.program.cols = origCols;
        tui.screen.program.rows = origRows;
      }
    });

    it("keeps bottom action row visible for tall selected bubbles and allows free manual scrolling afterward", async () => {
      const origCols = tui.screen.program.cols;
      const origRows = tui.screen.program.rows;
      tui.screen.program.cols = 80;
      tui.screen.program.rows = 20;

      try {
        const tallBody = Array.from({ length: 18 }, (_, i) => `TALL-LINE-${String(i).padStart(2, "0")}`).join("\n");
        const msgs = [
          { id: "m0", from: "peer-alpha", timestamp: "2026-12-27T10:00:00Z", message: tallBody },
          ...buildThread(10, "TAIL")
        ];

        tui.setState({
          activeNav: 1,
          selectedType: "peer",
          selectedAgent: "peer-alpha",
          composerFocused: true,
          composerFocusZone: "input",
          composerBuffer: "",
          rightSidebarOpen: false,
          zenMode: false,
          scrollOffset: 0,
          selectedMessageIndex: -1,
          threadMessages: { "peer:peer-alpha": msgs }
        });

        // Navigate all the way up to index 0 (the tall message)
        for (let i = 0; i < msgs.length; i++) {
          await tui.handleKey("", { name: "up", shift: true });
        }
        assert.equal(tui.getState().selectedMessageIndex, 0);

        const tallPlain = tui.stripAnsi(tui.renderFrame(80, 20).join("\n"));
        assert.ok(tallPlain.includes("Reply") && tallPlain.includes("Forward"), "Tall selected bubble must keep bottom Reply/Forward action row visible");

        // Manual scrolling (Down, Up, mouse wheel) must move viewport freely without snapping back
        const offsetAfterSelect = tui.getState().scrollOffset;
        assert.ok(offsetAfterSelect > 0);

        const downScroll = await tui.handleKey("", { name: "down" });
        assert.equal(downScroll.action, "scroll");
        const offsetAfterDown = tui.getState().scrollOffset;
        assert.equal(offsetAfterDown, Math.max(0, offsetAfterSelect - 2));

        // Re-render must not snap scrollOffset back to offsetAfterSelect
        tui.renderFrame(80, 20);
        assert.equal(tui.getState().scrollOffset, offsetAfterDown, "Render after manual Down scroll must not snap back to selected message");

        // Mouse wheel down (65) decreases thread scrollOffset freely
        await tui.handleMouseWheel(65);
        const offsetAfterWheel = tui.getState().scrollOffset;
        assert.equal(offsetAfterWheel, Math.max(0, offsetAfterDown - 3));
        tui.renderFrame(80, 20);
        assert.equal(tui.getState().scrollOffset, offsetAfterWheel, "Render after manual mouse wheel must not snap back");

        // Manual Up increases scrollOffset freely
        const upScroll = await tui.handleKey("", { name: "up" });
        assert.equal(upScroll.action, "scroll");
        assert.equal(tui.getState().scrollOffset, offsetAfterWheel + 2);
      } finally {
        tui.screen.program.cols = origCols;
        tui.screen.program.rows = origRows;
      }
    });
  });

  describe("11. Dynamic Peers Scroll Clamping on Short Terminals", () => {
    const buildPeers = (count = 15) => Array.from({ length: count }, (_, i) => `peer-worker-${String(i).padStart(2, "0")}`);

    it("keeps selected peer visible on every Down and Up step across 12-17 row terminals in unfiltered, active-filter, and non-active-filter modes", async () => {
      const origCols = tui.screen.program.cols;
      const origRows = tui.screen.program.rows;
      const peers = buildPeers(15);

      try {
        const modes = [
          { name: "unfiltered", peerFilterActive: false, peerFilterQuery: "" },
          { name: "active-filter", peerFilterActive: true, peerFilterQuery: "peer-worker-" },
          { name: "non-active-filter", peerFilterActive: false, peerFilterQuery: "peer-worker-" }
        ];

        for (const rows of [12, 13, 14, 15, 16, 17]) {
          tui.screen.program.cols = 80;
          tui.screen.program.rows = rows;

          for (const mode of modes) {
            tui.setState({
              activeNav: 3,
              zenMode: false,
              rightSidebarOpen: false,
              agentList: peers,
              agentIdx: 0,
              selectedAgent: peers[0],
              scrollOffset: 0,
              peerFilterActive: mode.peerFilterActive,
              peerFilterQuery: mode.peerFilterQuery
            });

            // Step down through all 15 peers
            for (let step = 0; step < peers.length - 1; step++) {
              const res = await tui.handleKey("", { name: "down" });
              assert.equal(res.action, "peer_move");
              const st = tui.getState();
              assert.equal(st.selectedAgent, peers[step + 1], `rows=${rows} mode=${mode.name} down step=${step}`);
              const framePlain = tui.stripAnsi(tui.renderFrame(80, rows).join("\n"));
              assert.ok(
                framePlain.includes(`@${st.selectedAgent}`),
                `rows=${rows} mode=${mode.name} down step=${step}: selected @${st.selectedAgent} must be visible (scrollOffset=${st.scrollOffset})`
              );
            }

            // Step back up to index 0
            for (let step = peers.length - 1; step > 0; step--) {
              const res = await tui.handleKey("", { name: "up" });
              assert.equal(res.action, "peer_move");
              const st = tui.getState();
              assert.equal(st.selectedAgent, peers[step - 1], `rows=${rows} mode=${mode.name} up step=${step}`);
              const framePlain = tui.stripAnsi(tui.renderFrame(80, rows).join("\n"));
              assert.ok(
                framePlain.includes(`@${st.selectedAgent}`),
                `rows=${rows} mode=${mode.name} up step=${step}: selected @${st.selectedAgent} must be visible (scrollOffset=${st.scrollOffset})`
              );
            }
          }
        }
      } finally {
        tui.screen.program.cols = origCols;
        tui.screen.program.rows = origRows;
      }
    });

    it("clamps selected peer into view on terminal shrink, Zen mode, and filter edits, while keeping manual mouse wheel and scroll_list free", async () => {
      const origCols = tui.screen.program.cols;
      const origRows = tui.screen.program.rows;
      const peers = buildPeers(15);

      try {
        // Start on a 24-row terminal with peer 6 selected at scrollOffset 0
        tui.screen.program.cols = 80;
        tui.screen.program.rows = 24;
        tui.setState({
          activeNav: 3,
          zenMode: false,
          rightSidebarOpen: false,
          agentList: peers,
          agentIdx: 6,
          selectedAgent: peers[6],
          scrollOffset: 0,
          peerFilterActive: false,
          peerFilterQuery: ""
        });
        assert.ok(tui.stripAnsi(tui.renderFrame(80, 24).join("\n")).includes(`@${peers[6]}`));

        // Shrink terminal to 12 rows and trigger resize refresh -> peer 6 must clamp into view
        tui.screen.program.rows = 12;
        tui.scheduleResizeRefresh(5);
        await new Promise((resolve) => setTimeout(resolve, 35));
        const shrunkPlain = tui.stripAnsi(tui.renderFrame(80, 12).join("\n"));
        assert.ok(shrunkPlain.includes(`@${peers[6]}`), "Terminal shrink from 24 to 12 rows must keep selected peer visible");
        assert.ok(tui.getState().scrollOffset > 0, "scrollOffset must advance after shrinking from 24 to 12 rows");

        // Manual mouse wheel scroll up must move freely without snapping back to peer 6
        await tui.handleMouseWheel(64);
        const afterWheelUp = tui.getState().scrollOffset;
        tui.renderFrame(80, 12);
        assert.equal(tui.getState().scrollOffset, afterWheelUp, "Mouse wheel scroll must not snap back on re-render");

        // scroll_list hitbox action must also move freely without snapping back
        await tui.executeHitAction({ action: "scroll_list", payload: { delta: 3 } });
        const afterScrollClick = tui.getState().scrollOffset;
        tui.renderFrame(80, 12);
        assert.equal(tui.getState().scrollOffset, afterScrollClick, "scroll_list click must not snap back on re-render");

        // Zen mode at 12 rows uses bodyHeight = rows (12) and keeps selected peer visible on Down steps
        tui.setState({
          activeNav: 3,
          zenMode: true,
          agentList: peers,
          agentIdx: 0,
          selectedAgent: peers[0],
          scrollOffset: 0,
          peerFilterActive: false,
          peerFilterQuery: ""
        });
        for (let i = 0; i < 10; i++) {
          await tui.handleKey("", { name: "down" });
          const st = tui.getState();
          const zenPlain = tui.stripAnsi(tui.renderFrame(80, 12).join("\n"));
          assert.ok(zenPlain.includes(`@${st.selectedAgent}`), `Zen 12-row step ${i} must keep @${st.selectedAgent} visible`);
        }

        // Active filter edit sets ensureSelectedPeerVisible so retained selection stays visible
        tui.setState({
          activeNav: 3,
          zenMode: false,
          agentList: peers,
          agentIdx: 12,
          selectedAgent: peers[12],
          scrollOffset: 0,
          peerFilterActive: true,
          peerFilterQuery: "peer-worker"
        });
        const editRes = await tui.handleKey("-", { name: "-" });
        assert.equal(editRes.action, "peer_filter_edit");
        const afterEditPlain = tui.stripAnsi(tui.renderFrame(80, 12).join("\n"));
        assert.ok(afterEditPlain.includes(`@${peers[12]}`), "Filter edit must keep matching selected peer visible");
      } finally {
        tui.screen.program.cols = origCols;
        tui.screen.program.rows = origRows;
      }
    });
  });

  describe("12. Help Escape Dismissal & Stale Message Selection Reset", () => {
    it("closes Help on Escape back to lastNonHelpNav with synced composer focus and respects Zen/sidebar precedence", async () => {
      // Open Help from Inbox (activeNav = 1) with a selected message
      tui.setState({
        activeNav: 1,
        selectedType: "peer",
        selectedAgent: "antigravity",
        composerFocused: true,
        composerFocusZone: "input",
        composerBuffer: "",
        rightSidebarOpen: false,
        zenMode: false,
        selectedMessageIndex: 2
      });

      const helpCmd = await tui.executeSlashCommand("/help");
      assert.equal(helpCmd.handled, true);
      assert.equal(tui.getState().activeNav, 6);
      assert.equal(tui.getState().selectedMessageIndex, -1, "/help must clear stale selectedMessageIndex");
      assert.equal(tui.getState().composerFocused, false);

      // Enable both Zen mode and Right Sidebar while in Help -> Escape must unwind Zen, then Sidebar, then Help
      tui.setState({ zenMode: true, rightSidebarOpen: true });

      const escZen = await tui.handleKey("", { name: "escape" });
      assert.equal(escZen.action, "exit_zen");
      assert.equal(tui.getState().zenMode, false);
      assert.equal(tui.getState().activeNav, 6, "Exiting Zen must stay in Help");

      const escSidebar = await tui.handleKey("", { name: "escape" });
      assert.equal(escSidebar.action, "close_sidebar");
      assert.equal(tui.getState().rightSidebarOpen, false);
      assert.equal(tui.getState().activeNav, 6, "Closing sidebar must stay in Help");

      const escHelp = await tui.handleKey("", { name: "escape" });
      assert.equal(escHelp.action, "close_help");
      assert.equal(tui.getState().activeNav, 1, "Escape in Help must restore lastNonHelpNav (Inbox)");
      assert.equal(tui.getState().composerFocused, true, "Closing Help to Inbox must sync composerFocused=true");

      // Open Help from Peers (non-composer view, activeNav = 3) -> Escape restores Peers with composerFocused=false
      tui.setState({ activeNav: 3, rightSidebarOpen: false, zenMode: false });
      await tui.executeSlashCommand("/help");
      assert.equal(tui.getState().activeNav, 6);
      const escToPeers = await tui.handleKey("", { name: "escape" });
      assert.equal(escToPeers.action, "close_help");
      assert.equal(tui.getState().activeNav, 3);
      assert.equal(tui.getState().composerFocused, false, "Closing Help to Peers must sync composerFocused=false");
    });

    it("resets selectedMessageIndex on non-thread slash commands and Activity transitions, and gates Escape deselection to thread views", async () => {
      const nonThreadSlashCommands = [
        { cmd: "/peers", expectedNav: 3 },
        { cmd: "/info", expectedNav: 4 },
        { cmd: "/health", expectedNav: 4 },
        { cmd: "/settings", expectedNav: 5 },
        { cmd: "/activity", expectedNav: 7 },
        { cmd: "/help", expectedNav: 6 }
      ];

      for (const item of nonThreadSlashCommands) {
        tui.setState({
          activeNav: 1,
          selectedType: "peer",
          selectedAgent: "antigravity",
          composerFocused: true,
          composerBuffer: "",
          rightSidebarOpen: false,
          zenMode: false,
          selectedMessageIndex: 3
        });
        await tui.executeSlashCommand(item.cmd);
        assert.equal(tui.getState().activeNav, item.expectedNav, `${item.cmd} must navigate to nav ${item.expectedNav}`);
        assert.equal(tui.getState().selectedMessageIndex, -1, `${item.cmd} must reset selectedMessageIndex to -1`);
      }

      // open_activity hitbox action resets selectedMessageIndex
      tui.setState({ activeNav: 1, selectedMessageIndex: 2, composerFocused: false, composerFocusZone: "none" });
      await tui.executeHitAction({ action: "open_activity", payload: {} });
      assert.equal(tui.getState().activeNav, 7);
      assert.equal(tui.getState().selectedMessageIndex, -1, "open_activity must reset selectedMessageIndex");

      // 'a' hotkey Activity toggle resets selectedMessageIndex
      tui.setState({ activeNav: 1, selectedMessageIndex: 2, composerFocused: false, composerFocusZone: "none", rightSidebarOpen: false, zenMode: false });
      const aRes = await tui.handleKey("a", { name: "a" });
      assert.equal(aRes.action, "toggle_activity");
      assert.equal(tui.getState().activeNav, 7);
      assert.equal(tui.getState().selectedMessageIndex, -1, "'a' Activity toggle must reset selectedMessageIndex");

      // Non-thread views must NOT consume Escape for stale selectedMessageIndex
      for (const nav of [0, 3, 4, 5, 7]) {
        tui.setState({
          activeNav: nav,
          composerFocused: false,
          composerFocusZone: "none",
          composerBuffer: "",
          rightSidebarOpen: false,
          zenMode: false,
          peerFilterActive: false,
          peerFilterQuery: "",
          selectedMessageIndex: 1
        });
        const esc = await tui.handleKey("", { name: "escape" });
        assert.equal(esc.handled, false, `Escape on non-thread nav=${nav} must return handled:false even with selectedMessageIndex >= 0`);
        assert.equal(tui.getState().selectedMessageIndex, 1, `Escape on non-thread nav=${nav} must not mutate stale selectedMessageIndex`);
      }

      // Thread views (1 and 2) still clear selectedMessageIndex on Escape
      for (const nav of [1, 2]) {
        tui.setState({
          activeNav: nav,
          composerFocused: false,
          composerFocusZone: "none",
          composerBuffer: "",
          rightSidebarOpen: false,
          zenMode: false,
          selectedMessageIndex: 1
        });
        const esc = await tui.handleKey("", { name: "escape" });
        assert.equal(esc.handled, true);
        assert.equal(esc.action, "clear_message_selection", `Escape on thread nav=${nav} must clear message selection`);
        assert.equal(tui.getState().selectedMessageIndex, -1);
      }
    });
  });
});
