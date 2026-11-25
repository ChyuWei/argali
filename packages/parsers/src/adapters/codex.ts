import type { ExtractedInteraction, ScreenGrid, TerminalMeta } from "@herdr-lens/protocol";
import {
  looksLikeWorkingGeneric,
  tryExtractConfirm,
  tryExtractHighlightedChoice,
  tryExtractNumberedChoice,
  tryExtractPromptTextInput,
} from "../primitives.js";
import type { AdapterDetectContext, AdapterExtractContext, CliParserAdapter } from "./types.js";

export const codexAdapter: CliParserAdapter = {
  id: "codex",

  matchScore(ctx: AdapterDetectContext): number {
    const fgText = ctx.foreground
      ? `${ctx.foreground.name} ${ctx.foreground.argv.join(" ")}`.toLowerCase()
      : "";
    if (fgText.includes("codex")) return 100;

    if ((ctx.oscApp ?? "").toLowerCase().includes("codex")) return 90;

    if (ctx.argv.join(" ").toLowerCase().includes("codex")) return 80;

    if (ctx.grid) {
      const tail = ctx.grid.lines
        .slice(-12)
        .map((l) => l.trimmed)
        .join("\n");
      if (/openai\s+codex|codex\b|apply_patch|approval\s+mode/i.test(tail)) {
        return 60;
      }
    }
    return 0;
  },

  extract(ctx: AdapterExtractContext): ExtractedInteraction | null {
    const { grid, windowRows, snapshotHash } = ctx;

    const numbered = tryExtractNumberedChoice(grid, "codex", windowRows, snapshotHash);
    if (numbered) return numbered;

    const highlighted = tryExtractHighlightedChoice(grid, "codex", windowRows, snapshotHash);
    if (highlighted) return highlighted;

    const confirm = tryExtractConfirm(grid, "codex", windowRows, snapshotHash);
    if (confirm) return confirm;

    const input = tryExtractPromptTextInput(grid, "codex", windowRows, snapshotHash);
    if (input) return input;

    return null;
  },

  extractMeta(grid: ScreenGrid): TerminalMeta | undefined {
    const bottom = grid.lines
      .slice(-6)
      .map((l) => l.trimmed)
      .join("\n");
    const modeMatch = bottom.match(/approval\s+mode:\s*(suggest|auto-edit|full-auto)/i);
    if (modeMatch) {
      const raw = modeMatch[1].toLowerCase();
      return {
        permissionMode: raw === "full-auto" ? "auto" : raw === "auto-edit" ? "accept_edits" : "manual",
      };
    }
    return undefined;
  },

  looksLikeWorking(grid: ScreenGrid): boolean {
    return looksLikeWorkingGeneric(grid);
  },
};
