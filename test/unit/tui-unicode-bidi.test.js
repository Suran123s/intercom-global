/**
 * test/unit/tui-unicode-bidi.test.js
 *
 * Unit tests for BiDi control stripping, Unicode display-width measurement
 * (BMP Emoji_Presentation, keycaps, ZWJ, combining marks, Hangul Jamo, CJK),
 * and renderCursorText sanitized offset mapping & wide-glyph bounds.
 */

const { describe, test, after } = require("node:test");
const assert = require("node:assert/strict");

const tui = require("../../bin/intercom-tui.js");

const stripAnsi = (str) => tui.stripAnsi(str);

describe("Intercom TUI — BiDi Control Stripping & Unicode Display-Width Suite", () => {
  after(() => {
    tui.destroyScreen();
  });

  describe("1. BiDi Control Stripping (Trojan Source & Border Protection)", () => {
    test("sanitizeTerminalText strips all explicit BiDi override, isolate, and mark controls", () => {
      const dangerous = [
        "\u061c", // Arabic Letter Mark
        "\u200e", // LRM
        "\u200f", // RLM
        "\u202a", // LRE
        "\u202b", // RLE
        "\u202c", // PDF
        "\u202d", // LRO
        "\u202e", // RLO
        "\u2066", // LRI
        "\u2067", // RLI
        "\u2068", // FSI
        "\u2069"  // PDI
      ];
      const input = `safe${dangerous.join("")}text`;
      const cleaned = tui.sanitizeTerminalText(input);
      assert.equal(cleaned, "safetext");
      assert.equal(tui.sanitizeTerminalText(input, { allowNewlines: true }), "safetext");
    });

    test("sanitizeTerminalText preserves natural Arabic and Hebrew RTL text", () => {
      const arabic = "مرحبا بالعالم";
      const hebrew = "שלום עולם";
      assert.equal(tui.sanitizeTerminalText(`\u202e${arabic}\u2067`), arabic);
      assert.equal(tui.sanitizeTerminalText(`\u2066${hebrew}\u2069`), hebrew);
    });

    test("renderFrame strips BiDi overrides from peer names, channel names, and message bodies", () => {
      tui.setState({
        activeNav: 1,
        rightSidebarOpen: true,
        selectedAgent: "spoof\u202ename",
        agentList: ["spoof\u202ename"],
        channelList: ["chan\u2067nel"],
        threadMessages: {
          "peer:spoof\u202ename": [
            {
              from: "spoof\u202ename",
              message: "Hello \u202ereversed\u2067 world",
              timestamp: "2026-11-25T10:00:00Z",
              read: false
            }
          ]
        }
      });

      const frame = tui.renderFrame(80, 24);
      assert.equal(frame.length, 24);
      const bidiRe = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
      for (const line of frame) {
        assert.equal(bidiRe.test(line), false, "Rendered frame must never contain raw BiDi control characters");
        assert.equal(tui.stringWidth(line), 80, "Frame row width must stay exact 80 cols");
      }
      const plain = frame.map(stripAnsi).join("\n");
      assert.ok(plain.includes("spoofname"), "Sanitized peer name must still render");
      assert.ok(plain.includes("Hello reversed world"), "Sanitized message text must still render");
    });
  });

  describe("2. Unicode Display-Width Accuracy (stringWidth)", () => {
    const widthCases = [
      // BMP Emoji_Presentation symbols (width 2 each)
      ["✅", 2, "BMP check mark emoji"],
      ["❌", 2, "BMP cross mark emoji"],
      ["⚡", 2, "BMP high voltage emoji"],
      ["✨", 2, "BMP sparkles emoji"],
      ["⭐", 2, "BMP star emoji"],
      ["⏳", 2, "BMP hourglass emoji"],
      ["✅❌⚡✨⭐⏳⌚⌛", 16, "8 BMP Emoji_Presentation characters"],
      // Keycap sequences (width 2 each)
      ["1️⃣", 2, "ASCII digit keycap with VS16"],
      ["#️⃣", 2, "Hash keycap with VS16"],
      ["*️⃣", 2, "Asterisk keycap with VS16"],
      ["0\u20e3", 2, "Digit keycap without VS16"],
      // ZWJ handling: emoji ZWJ = 2, lone ZWJ = 0, non-emoji ZWJ = base glyph width
      ["👨‍👩‍👧‍👦", 2, "Family ZWJ emoji"],
      ["👩‍💻", 2, "Technologist ZWJ emoji"],
      ["\u200d", 0, "Lone U+200D ZWJ"],
      ["a\u200db", 2, "Non-emoji ASCII around ZWJ"],
      // Combining marks across scripts (width 0 for marks)
      ["e\u0301", 1, "Latin e + combining acute"],
      ["ب\u064e", 1, "Arabic ba + fatha combining mark"],
      ["क\u094d", 1, "Devanagari ka + virama combining mark"],
      ["ก\u0e34", 1, "Thai ko kai + sara i combining mark"],
      ["א\u05b8", 1, "Hebrew alef + qamats combining mark"],
      // Hangul Jamo (leading width 2 + medial/trailing width 0)
      ["\u1100\u1161\u11a8", 2, "Decomposed Hangul Jamo syllable"],
      // Skin-tone modifier
      ["👍🏽", 2, "Thumbs up with medium skin tone"],
      // CJK wide characters
      ["中文", 4, "Two CJK ideographs"],
      ["한글", 4, "Two Hangul syllables"]
    ];

    for (const [sample, expected, label] of widthCases) {
      test(`measures ${label} as width ${expected}`, () => {
        assert.equal(tui.stringWidth(sample), expected);
      });
    }

    test("keeps 80x24 bubble border alignment exact with BMP emojis and CJK text", () => {
      tui.setState({
        activeNav: 1,
        rightSidebarOpen: false,
        selectedAgent: "jules",
        threadMessages: {
          "peer:jules": [
            {
              from: "jules",
              message: "Status ✅❌⚡✨⭐⏳ 1️⃣ 中文",
              timestamp: "2026-11-25T10:00:00Z",
              read: false
            }
          ]
        }
      });

      const frame = tui.renderFrame(80, 24);
      for (const line of frame) {
        assert.equal(tui.stringWidth(line), 80, "Every row with BMP emojis and CJK must align to 80 cols");
      }
    });
  });

  describe("3. renderCursorText Sanitized Cursor Mapping & Wide-Glyph Bounds", () => {
    test("maps cursorPos accurately after tabs and stripped BiDi/ANSI sequences", () => {
      // Raw "\tabc" sanitizes to " abc" (tab -> space when allowNewlines=false)
      // Cursor at raw index 2 ('b') must highlight 'b', not 'c'
      const outTab = tui.renderCursorText("\tabc", 2, 20, true);
      const theme = tui.getTheme();
      const cursorMarker = `${theme.bgCursor}${theme.fgCursor}`;
      assert.ok(outTab.includes(`${cursorMarker}b`), `Expected cursor on 'b', got: ${JSON.stringify(outTab)}`);

      // Raw "\u202eab" sanitizes to "ab"; cursor at raw index 2 ('b') must highlight 'b'
      const outBidi = tui.renderCursorText("\u202eab", 2, 20, true);
      assert.ok(outBidi.includes(`${cursorMarker}b`), `Expected cursor on 'b' after stripped BiDi, got: ${JSON.stringify(outBidi)}`);

      // Cursor beyond end of input renders trailing space cursor cell cleanly
      const outPastEnd = tui.renderCursorText("hi", 99, 10, true);
      assert.ok(outPastEnd.includes(`${cursorMarker} `), "Cursor past end must render space cursor cell");
      assert.ok(tui.stringWidth(outPastEnd) <= 10);
    });

    test("never overflows safeMax === 1 when cursor rests on a width-2 CJK or emoji glyph", () => {
      const cjkOut = tui.renderCursorText("中文", 0, 1, true);
      assert.ok(tui.stringWidth(cjkOut) <= 1, `Expected width <= 1 for CJK in 1-col slot, got ${tui.stringWidth(cjkOut)}`);

      const emojiOut = tui.renderCursorText("✅ok", 0, 1, true);
      assert.ok(tui.stringWidth(emojiOut) <= 1, `Expected width <= 1 for BMP emoji in 1-col slot, got ${tui.stringWidth(emojiOut)}`);
    });
  });
});
