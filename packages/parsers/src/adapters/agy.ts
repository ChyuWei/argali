import type { ExtractedInteraction, ScreenGrid } from "@argali/protocol";
import {
  getNonEmptyBottomRows,
  looksLikeWorkingGeneric,
  tryExtractConfirm,
  tryExtractHighlightedChoice,
  tryExtractNumberedChoice,
  tryExtractPromptTextInput,
} from "../primitives.js";
import type { AdapterDetectContext, AdapterExtractContext, CliParserAdapter } from "./types.js";

function binaryName(raw: string | undefined): string {
  if (!raw) return "";
  return raw.split("/").pop()?.toLowerCase() ?? "";
}

function isAgyBinary(bin: string): boolean {
  return bin === "agy" || bin === "agy.exe" || bin === "antigravity";
}

/**
 * Parser adapter for Antigravity CLI (`agy`).
 */
export const agyAdapter: CliParserAdapter = {
  id: "agy",

  matchScore(ctx: AdapterDetectContext): number {
    if (ctx.foreground) {
      const fgBin = binaryName(ctx.foreground.name || ctx.foreground.argv[0]);
      if (isAgyBinary(fgBin)) return 100;
    }

    if (ctx.oscApp && /agy|antigravity/i.test(ctx.oscApp)) {
      return 95;
    }

    const argv0 = binaryName(ctx.argv[0]);
    if (isAgyBinary(argv0)) return 90;
    if (ctx.argv.some((a) => /(?:^|\/)agy$/i.test(a))) return 80;

    if (ctx.grid) {
      const text = getNonEmptyBottomRows(ctx.grid, 10)
        .map((r) => r.trimmed)
        .join("\n");
      if (/antigravity/i.test(text)) return 65;
    }

    return 0;
  },

  extract(ctx: AdapterExtractContext): ExtractedInteraction | null {
    const { grid, windowRows, snapshotHash } = ctx;
    const numbered = tryExtractNumberedChoice(grid, "agy", windowRows, snapshotHash);
    if (numbered) return numbered;

    const highlighted = tryExtractHighlightedChoice(grid, "agy", windowRows, snapshotHash);
    if (highlighted) return highlighted;

    const confirm = tryExtractConfirm(grid, "agy", windowRows, snapshotHash);
    if (confirm) return confirm;

    const input = tryExtractPromptTextInput(grid, "agy", windowRows, snapshotHash);
    if (input) return input;

    return null;
  },

  looksLikeWorking(grid: ScreenGrid): boolean {
    return looksLikeWorkingGeneric(grid);
  },
};
