import { describe, expect, it, vi } from "vitest";
import { HeadlessVtGrid } from "../src/vt/grid.js";
import { ScreenTracker } from "../src/vt/tracker.js";
import {
  detectCliHint,
  extractInteraction,
  extractTerminalMeta,
} from "@argali/parsers";

async function gridFromVt(vt: string, cols = 120, rows = 40) {
  const engine = new HeadlessVtGrid(cols, rows);
  await engine.write(vt);
  const snap = engine.snapshot();
  engine.dispose();
  return snap;
}

describe("bottom-grid interaction extractor", () => {
  it("extracts Claude Code numbered permission prompt with active inverse row & context", async () => {
    const vt = [
      "\x1b[2J\x1b[H\x1b[?25l",
      "╭──────────────────────────────────────────────────────────────────╮",
      "│ Bash command                                                     │",
      "│   cargo test --workspace                                         │",
      "╰──────────────────────────────────────────────────────────────────╯",
      "Do you want to proceed?",
      "  1. Yes",
      "\x1b[1;36m❯ \x1b[7m2. Yes, and don't ask again for cargo test\x1b[0m",
      "  3. No, and tell Claude what to do differently (esc)",
      "",
      "\x1b[90mEsc to cancel · ↑/↓ to navigate · Enter to confirm\x1b[0m",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, { cliHint: "claude" });

    expect(extracted.kind).toBe("choice");
    if (extracted.kind !== "choice") return;
    expect(extracted.intent).toBe("permission");
    expect(extracted.activeIndex).toBe(1);
    expect(extracted.directShortcut).toBe(false);
    expect(extracted.options).toHaveLength(3);
    expect(extracted.options[0].shortcutKey).toBe("1");
    expect(extracted.options[1].selected).toBe(true);
    expect(extracted.contextLines.join("\n")).toContain("cargo test --workspace");
  });

  it("extracts Codex command approval prompt with highlighted background row", async () => {
    const vt = [
      "\x1b[2J\x1b[H\x1b[?25l",
      "┌──────────────────────────────────────────────────────────────────┐",
      "│ OpenAI Codex — Command Approval                                  │",
      "│   git status && pnpm test                                        │",
      "└──────────────────────────────────────────────────────────────────┘",
      "Allow Codex to run this shell command?",
      "\x1b[44;97m› 1. Yes, allow this command\x1b[0m",
      "  2. Yes, allow similar commands in this session",
      "  3. No, reject",
      "",
      "\x1b[90m↑/↓ to move · Enter to select · Esc to cancel\x1b[0m",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, { cliHint: "codex" });

    expect(extracted.kind).toBe("choice");
    if (extracted.kind !== "choice") return;
    expect(extracted.activeIndex).toBe(0);
    expect(extracted.directShortcut).toBe(false);
    expect(extracted.options.map((o) => o.label)).toEqual([
      "Yes, allow this command",
      "Yes, allow similar commands in this session",
      "No, reject",
    ]);
  });

  it("extracts classic [y/N] confirmation prompt", async () => {
    const vt = [
      "\x1b[2J\x1b[H\x1b[?25h",
      "Target: staging-ap-east-1",
      "Deploy release v0.2.4 now? [y/N] ",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, { cliHint: "generic" });

    expect(extracted.kind).toBe("confirm");
    if (extracted.kind !== "confirm") return;
    expect(extracted.question).toContain("Deploy release v0.2.4 now?");
    expect(extracted.defaultYes).toBe(false);
  });

  it("extracts idle framed prompt as text_input", async () => {
    const vt = [
      "\x1b[2J\x1b[H",
      "● Finished refactoring wire.ts.",
      "",
      "────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────",
      "  accept edits off (shift+tab to cycle)",
      "\x1b[?25h\x1b[4;3H",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, { cliHint: "claude" });

    expect(extracted.kind).toBe("text_input");
    if (extracted.kind !== "text_input") return;
    expect(extracted.isIdlePrompt).toBe(true);
  });

  it("falls back safely when no known bottom interaction is present", async () => {
    const vt = [
      "\x1b[2J\x1b[H",
      "Compiling herdr-core v0.1.24",
      "   Finished dev profile in 3.2s",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, { cliHint: "generic" });

    expect(extracted.kind).toBe("fallback");
  });

  it("returns terminal_only when foreground process is outside supported CLI allowlist", async () => {
    // Even if screen text looks like a numbered menu, an unsupported foreground (e.g. vim/zsh) must stay terminal_only.
    const vt = [
      "\x1b[2J\x1b[H",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
    ].join("\r\n");

    const grid = await gridFromVt(vt);
    const extracted = extractInteraction(grid, {
      foreground: { pid: 1234, name: "vim", argv: ["vim", "notes.md"], cwd: "/tmp" },
      supportedClis: ["claude"],
    });

    expect(extracted.kind).toBe("terminal_only");
    if (extracted.kind === "terminal_only") {
      expect(extracted.foreground?.name).toBe("vim");
    }
  });

  it("extracts multi-line boxed draft input and visible Claude status-bar metadata", async () => {
    const vt = [
      "\x1b[2J\x1b[H",
      " ▐▛███▛█   Claude Code v2.1.332",
      "▝▜██████▀  Sonnet 4.6 · API Usage Billing",
      "",
      "────────────────────────────────────────────────────────────────────",
      "❯ first line of draft",
      "  second line of draft",
      "────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\r\n");

    const grid = await gridFromVt(vt, 120, 12);
    const extracted = extractInteraction(grid, { cliHint: "claude" });
    expect(extracted.kind).toBe("text_input");

    const meta = extractTerminalMeta(grid, "claude");
    expect(meta?.permissionMode).toBe("manual");
    expect(meta?.model).toContain("Sonnet 4.6");
  });

  it("extracts Pi idle framed editor (without ❯) and status-bar model/thinking/context meta", async () => {
    const vt = [
      "\x1b[2J\x1b[H",
      " pi v0.74.2",
      " escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
      "",
      "────────────────────────────────────────────────────────────────────────────────────────────────",
      "",
      "────────────────────────────────────────────────────────────────────────────────────────────────",
      "/tmp/demo-repo",
      "0.0%/1.0M (auto)                                                       claude-opus-4-7 • medium",
    ].join("\r\n");

    const grid = await gridFromVt(vt, 120, 12);
    expect(detectCliHint(["pi"], grid)).toBe("pi");
    // Ensure unrelated binaries containing "pi" (e.g. pip/ping) are NOT misclassified as pi.
    expect(detectCliHint(["pip", "install", "flask"])).toBe("generic");

    const extracted = extractInteraction(grid, { cliHint: "pi", supportedClis: ["claude", "pi"] });
    expect(extracted.kind).toBe("text_input");
    if (extracted.kind === "text_input") {
      expect(extracted.ruleId).toBe("pi.framed_editor");
      expect(extracted.isIdlePrompt).toBe(true);
    }

    const meta = extractTerminalMeta(grid, "pi");
    expect(meta).toEqual({
      contextUsage: "0.0%/1.0M",
      model: "claude-opus-4-7",
      thinkingLevel: "medium",
    });

    // Non-reasoning custom model status bar: `(dummy) dummy-model` without thinking level.
    const noThinkGrid = await gridFromVt(
      [
        "\x1b[2J\x1b[H",
        "────────────────────────────────────────────────────────────────────────────────────────────────",
        "",
        "────────────────────────────────────────────────────────────────────────────────────────────────",
        "/tmp/demo-repo",
        "0.0%/128k (auto)                                                       (dummy) dummy-model",
      ].join("\r\n"),
      120,
      8,
    );
    expect(extractTerminalMeta(noThinkGrid, "pi")).toEqual({
      contextUsage: "0.0%/128k",
      model: "dummy-model",
    });
  });

  it("extracts Pi → arrow selector menus (/model, /settings)", async () => {
    const vt = [
      "\x1b[2J\x1b[H",
      "────────────────────────────────────────────────────────────────────────────────────────────────",
      ">",
      "",
      "→ Auto-compact            true",
      "  Show images             true",
      "  Image width             60",
      "  (1/23)",
      "",
      "  Automatically compact context when it gets too large",
      "  Type to search · Enter/Space to change · Esc to cancel",
      "────────────────────────────────────────────────────────────────────────────────────────────────",
      "/tmp/demo-repo",
      "0.0%/1.0M (auto)                                                       claude-opus-4-7 • medium",
    ].join("\r\n");

    const grid = await gridFromVt(vt, 120, 18);
    const extracted = extractInteraction(grid, { cliHint: "pi", supportedClis: ["claude", "pi"] });
    expect(extracted.kind).toBe("choice");
    if (extracted.kind !== "choice") return;
    expect(extracted.ruleId).toBe("pi.arrow_selector");
    expect(extracted.activeIndex).toBe(0);
    expect(extracted.options.map((o) => o.label)).toEqual([
      "Auto-compact            true",
      "Show images             true",
      "Image width             60",
    ]);
  });
});

describe("ScreenTracker prompt settling with blinking upper animations", () => {
  it("settles a Claude choice prompt even when an upper tool-call bullet blinks faster than settleMs", async () => {
    const renderFrame = async (bullet: string, activeIdx = 0) => {
      const vt = [
        "\x1b[2J\x1b[H",
        " ▐▛███▛█   Claude Code v2.1.332",
        "● Running requested verification shell command.",
        `${bullet} Creating CI marker file and printing confirmation`,
        "  ⎿  $ touch herdr-ci-bash.ok && echo HERDR_CI_BASH_OK",
        "",
        "────────────────────────────────────────────────────────────────────",
        " Bash command",
        " touch herdr-ci-bash.ok && echo HERDR_CI_BASH_OK",
        " Do you want to proceed?",
        activeIdx === 0 ? " ❯ 1. Yes" : "   1. Yes",
        activeIdx === 1 ? " ❯ 2. No" : "   2. No",
        " Esc to cancel · Tab to amend",
      ].join("\r\n");
      return gridFromVt(vt, 120, 20);
    };

    const frameDotOn = await renderFrame("●", 0);
    const frameDotOff = await renderFrame(" ", 0);
    const frameMoved = await renderFrame("●", 1);

    vi.useFakeTimers();
    const tracker = new ScreenTracker({ argv: ["claude"], settleMs: 600 });
    try {
      let snap = tracker.onGridFrame(frameDotOn);
      expect(snap.interaction.kind).toBe("choice");
      expect(snap.stable).toBe(false);

      // Blink every 250ms (< settleMs=600ms): must NOT starve settling.
      vi.advanceTimersByTime(250);
      snap = tracker.onGridFrame(frameDotOff);
      expect(snap.stable).toBe(false);

      vi.advanceTimersByTime(250);
      snap = tracker.onGridFrame(frameDotOn);
      expect(snap.stable).toBe(false);

      vi.advanceTimersByTime(150);
      expect(tracker.getSnapshot()?.stable).toBe(true);

      // Continued blinking once settled keeps stable=true.
      snap = tracker.onGridFrame(frameDotOff);
      expect(snap.stable).toBe(true);

      // Actually changing the active selection resets stability until settleMs elapses again.
      snap = tracker.onGridFrame(frameMoved);
      expect(snap.stable).toBe(false);
      vi.advanceTimersByTime(600);
      expect(tracker.getSnapshot()?.stable).toBe(true);
    } finally {
      tracker.dispose();
      vi.useRealTimers();
    }
  });

  it("still keeps non-prompt screens unstable while output is changing", async () => {
    const frameA = await gridFromVt("\x1b[2J\x1b[H⠋ Compiling module A", 120, 10);
    const frameB = await gridFromVt("\x1b[2J\x1b[H⠙ Compiling module A", 120, 10);

    vi.useFakeTimers();
    const tracker = new ScreenTracker({ argv: ["claude"], settleMs: 600 });
    try {
      expect(tracker.onGridFrame(frameA).stable).toBe(false);
      vi.advanceTimersByTime(300);
      expect(tracker.onGridFrame(frameB).stable).toBe(false);
      vi.advanceTimersByTime(300);
      expect(tracker.onGridFrame(frameA).stable).toBe(false);
      vi.advanceTimersByTime(600);
      expect(tracker.getSnapshot()?.stable).toBe(true);
    } finally {
      tracker.dispose();
      vi.useRealTimers();
    }
  });
});
