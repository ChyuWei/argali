import type {
  ChoiceInteraction,
  ExtractedInteraction,
  GridRow,
  ScreenGrid,
  TerminalMeta,
  TextInputInteraction,
} from "@argali/protocol";
import {
  BOX_BORDER_RE,
  buildChoiceInteraction,
  cleanOptionLabel,
  extractContextAbove,
  getActiveBottomWindow,
  looksLikeWorkingGeneric,
  tryExtractConfirm,
  tryExtractNumberedChoice,
  type ParsedOptionCandidate,
} from "../primitives.js";
import type { AdapterDetectContext, AdapterExtractContext, CliParserAdapter } from "./types.js";

const PI_STATUS_LINE_RE =
  /(\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[KMG]?)\b.*?(?:\([a-zA-Z0-9._-]+\)\s+)?([a-zA-Z0-9._-]+)(?:\s*[•·]\s*(off|minimal|low|medium|high|xhigh))?\s*$/i;
const PI_BINARY_RE = /(?:^|\/)(?:pi|pi-coding-agent)(?:\.m?js)?$/;

/**
 * Adapter for Pi coding agent (@earendil-works/pi-coding-agent).
 *
 * Verified against real `pi v0.74.2`:
 *  - Idle editor sits between two full-width horizontal rules (`───`) with NO `❯` prompt glyph,
 *    followed by a cwd line and status bar (`0.0%/1.0M (auto)   claude-opus-4-7 • medium`).
 *  - Interactive menus (`/model`, `/settings`, `/resume`, extensions) use `→` as the active arrow,
 *    often with a search input (`>`) above and pagination `(1/23)` + description below.
 */
export const piAdapter: CliParserAdapter = {
  id: "pi",

  matchScore(ctx: AdapterDetectContext): number {
    if (ctx.foreground) {
      const fgBin = (ctx.foreground.name || "").toLowerCase();
      if (fgBin === "pi" || ctx.foreground.argv.some((a) => PI_BINARY_RE.test(a.toLowerCase()))) {
        return 100;
      }
    }

    if ((ctx.oscApp ?? "").toLowerCase() === "pi" || (ctx.oscApp ?? "").toLowerCase().includes("pi-coding-agent")) {
      return 90;
    }

    if (ctx.argv.some((a) => PI_BINARY_RE.test(a.toLowerCase()))) {
      return 80;
    }

    if (ctx.grid) {
      const top = ctx.grid.lines
        .slice(0, 5)
        .map((l) => l.trimmed)
        .join("\n");
      const { slice } = getActiveBottomWindow(ctx.grid, 8);
      const bottom = slice.map((l) => l.trimmed).join("\n");
      if (/\bpi\s+v\d+\.\d+/i.test(top) || /escape\s+interrupt\s*·\s*ctrl\+c\/ctrl\+d/i.test(top)) {
        return 75;
      }
      if (PI_STATUS_LINE_RE.test(bottom)) {
        return 70;
      }
    }

    return 0;
  },

  extract(ctx: AdapterExtractContext): ExtractedInteraction | null {
    const { grid, windowRows, snapshotHash } = ctx;

    // 1. Numbered menu (e.g. custom extensions or standard numbered prompts)
    const numbered = tryExtractNumberedChoice(grid, "pi", windowRows, snapshotHash);
    if (numbered) return numbered;

    // 2. Pi's signature `→` arrow selector (/settings, /model, /resume, extension pickers)
    const arrowMenu = tryExtractPiArrowMenu(grid, windowRows, snapshotHash);
    if (arrowMenu) return arrowMenu;

    // 3. Classic [y/N] confirmation
    const confirm = tryExtractConfirm(grid, "pi", windowRows, snapshotHash);
    if (confirm) return confirm;

    // 4. Pi's border-framed idle editor (two `───` lines above cwd + status bar, no `❯` prefix)
    const editor = tryExtractPiFramedEditor(grid, windowRows, snapshotHash);
    if (editor) return editor;

    return null;
  },

  extractMeta(grid: ScreenGrid): TerminalMeta | undefined {
    const { slice } = getActiveBottomWindow(grid, 6);
    for (let i = slice.length - 1; i >= 0; i--) {
      const m = slice[i].trimmed.match(PI_STATUS_LINE_RE);
      if (m) {
        return {
          contextUsage: m[1],
          model: m[2],
          ...(m[3] ? { thinkingLevel: m[3].toLowerCase() } : {}),
        };
      }
    }
    return undefined;
  },

  looksLikeWorking(grid: ScreenGrid): boolean {
    return looksLikeWorkingGeneric(grid);
  },
};

function tryExtractPiArrowMenu(
  grid: ScreenGrid,
  windowRows: number,
  snapshotHash: string,
): ChoiceInteraction | null {
  const { slice } = getActiveBottomWindow(grid, Math.max(windowRows, 30));
  if (slice.length < 4) return null;

  // Locate the bottom-most row marked with Pi's active arrow `→`.
  let activeSliceIdx = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/^\s*→\s+\S/.test(slice[i].text)) {
      activeSliceIdx = i;
      break;
    }
  }
  if (activeSliceIdx === -1) return null;

  const isMenuItemRow = (row: GridRow): boolean => {
    const t = row.trimmed;
    if (!t) return false;
    if (BOX_BORDER_RE.test(t)) return false;
    if (/^\(\d+\/\d+\)$/.test(t)) return false;
    if (/^>\s*$/.test(t)) return false;
    if (/^(type\s+to\s+search|model\s+name:|enter\/space)/i.test(t)) return false;
    // Pi items either start with `→ ` or are indented by >= 2 spaces to align with `→ `.
    return /^\s*→\s+\S/.test(row.text) || /^\s{2,}\S/.test(row.text);
  };

  // Expand upward and downward contiguously from the active `→` row.
  let top = activeSliceIdx;
  while (top > 0 && isMenuItemRow(slice[top - 1])) {
    top--;
  }
  let bottom = activeSliceIdx;
  while (bottom + 1 < slice.length && isMenuItemRow(slice[bottom + 1])) {
    bottom++;
  }

  const rows = slice.slice(top, bottom + 1);
  if (rows.length < 2) return null;

  const candidates: ParsedOptionCandidate[] = rows.map((row) => {
    const hasPointer = /^\s*→\s+/.test(row.text);
    const label = cleanOptionLabel(row.text.replace(/^\s*→\s+/, ""));
    return {
      row,
      hasPointer,
      label,
      visuallyHighlighted: row.hasInverse || row.hasHighlightBg,
    };
  });

  // Also grab any description line right under `(1/23)` pagination so UI can surface it as context.
  const choice = buildChoiceInteraction(
    grid,
    "pi",
    snapshotHash,
    candidates,
    "pi.arrow_selector",
    0.94,
  );
  const afterY = rows[rows.length - 1].y;
  for (let y = afterY + 1; y < Math.min(grid.rows, afterY + 6); y++) {
    const t = grid.lines[y].trimmed;
    if (!t || /^\(\d+\/\d+\)$/.test(t)) continue;
    if (BOX_BORDER_RE.test(t)) break;
    if (!/type\s+to\s+search/i.test(t)) {
      choice.contextLines.push(t);
      if (!choice.title) choice.title = t;
      break;
    }
  }
  return choice;
}

function tryExtractPiFramedEditor(
  grid: ScreenGrid,
  windowRows: number,
  snapshotHash: string,
): TextInputInteraction | null {
  const { slice } = getActiveBottomWindow(grid, Math.min(windowRows, 16));
  if (slice.length < 3) return null;

  // Find the bottom two horizontal rules bounding Pi's editor area.
  const ruleIndices: number[] = [];
  for (let i = slice.length - 1; i >= 0; i--) {
    if (BOX_BORDER_RE.test(slice[i].trimmed) && slice[i].trimmed.length >= 20) {
      ruleIndices.push(i);
      if (ruleIndices.length === 2) break;
    }
  }
  if (ruleIndices.length < 2) return null;

  const bottomRuleIdx = ruleIndices[0];
  const topRuleIdx = ruleIndices[1];
  const span = bottomRuleIdx - topRuleIdx;
  // Idle editor normally spans 2..8 rows between the two rules (not a huge modal selector).
  if (span < 2 || span > 10) return null;

  // Verify Pi's footer sits below the bottom rule (cwd + status bar).
  const footerRows = slice.slice(bottomRuleIdx + 1).filter((r) => r.trimmed.length > 0);
  const footerText = footerRows.map((r) => r.trimmed).join("\n");
  if (!PI_STATUS_LINE_RE.test(footerText) && footerRows.length === 0) {
    return null;
  }

  const editorRows = slice.slice(topRuleIdx + 1, bottomRuleIdx);
  const draftText = editorRows
    .map((r) => r.text.trimEnd())
    .join("\n")
    .trim();
  const topRuleY = slice[topRuleIdx].y;

  return {
    kind: "text_input",
    cli: "pi",
    ruleId: "pi.framed_editor",
    confidence: 0.93,
    snapshotHash,
    placeholder: draftText || undefined,
    contextLines: extractContextAbove(grid, topRuleY, 6),
    inputRowIndex: topRuleY + 1,
    isIdlePrompt: true,
  };
}
