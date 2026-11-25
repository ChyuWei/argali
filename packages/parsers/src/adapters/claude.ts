import type { ExtractedInteraction, ScreenGrid, TerminalMeta } from "@herdr-lens/protocol";
import {
  looksLikeWorkingGeneric,
  tryExtractConfirm,
  tryExtractHighlightedChoice,
  tryExtractNumberedChoice,
  tryExtractPromptTextInput,
} from "../primitives.js";
import type { AdapterDetectContext, AdapterExtractContext, CliParserAdapter } from "./types.js";

export const claudeAdapter: CliParserAdapter = {
  id: "claude",

  matchScore(ctx: AdapterDetectContext): number {
    const fgText = ctx.foreground
      ? `${ctx.foreground.name} ${ctx.foreground.argv.join(" ")}`.toLowerCase()
      : "";
    if (fgText.includes("claude")) return 100;

    if ((ctx.oscApp ?? "").toLowerCase().includes("claude")) return 90;

    if (ctx.argv.join(" ").toLowerCase().includes("claude")) return 80;

    if (ctx.grid) {
      const sample = [
        ...ctx.grid.lines.slice(0, 4),
        ...ctx.grid.lines.slice(-12),
      ]
        .map((l) => l.trimmed)
        .join("\n");
      if (
        /claude\s+code|shift\+tab\s+to\s+cycle|accept\s+edits|don't\s+ask\s+again|manual\s+mode\s+on|auto\s+mode\s+on/i.test(
          sample,
        )
      ) {
        return 60;
      }
    }
    return 0;
  },

  extract(ctx: AdapterExtractContext): ExtractedInteraction | null {
    const { grid, windowRows, snapshotHash } = ctx;

    const numbered = tryExtractNumberedChoice(grid, "claude", windowRows, snapshotHash);
    if (numbered) return numbered;

    const highlighted = tryExtractHighlightedChoice(grid, "claude", windowRows, snapshotHash);
    if (highlighted) return highlighted;

    const confirm = tryExtractConfirm(grid, "claude", windowRows, snapshotHash);
    if (confirm) return confirm;

    const input = tryExtractPromptTextInput(grid, "claude", windowRows, snapshotHash);
    if (input) return input;

    return null;
  },

  extractMeta(grid: ScreenGrid): TerminalMeta | undefined {
    const meta: TerminalMeta = {};
    const bottom = grid.lines
      .slice(-6)
      .map((l) => l.trimmed)
      .join("\n")
      .toLowerCase();

    if (bottom.includes("manual mode on")) {
      meta.permissionMode = "manual";
    } else if (bottom.includes("auto mode on")) {
      meta.permissionMode = "auto";
    } else if (bottom.includes("accept edits on")) {
      meta.permissionMode = "accept_edits";
    } else if (bottom.includes("plan mode on")) {
      meta.permissionMode = "plan";
    }

    const effortMatch = bottom.match(/●\s*(low|medium|high|max)\s*·\s*\/effort/i);
    if (effortMatch) {
      meta.thinkingLevel = effortMatch[1].toLowerCase();
    }

    const top = grid.lines
      .slice(0, 5)
      .map((l) => l.trimmed)
      .join("\n");
    const modelMatch = top.match(/\b((?:Sonnet|Opus|Haiku)[\w .-]{0,18}?)(?:\s*·|\s*$)/i);
    if (modelMatch) {
      meta.model = modelMatch[1].trim();
    }

    return meta.permissionMode || meta.model || meta.thinkingLevel ? meta : undefined;
  },

  looksLikeWorking(grid: ScreenGrid): boolean {
    return looksLikeWorkingGeneric(grid);
  },
};
