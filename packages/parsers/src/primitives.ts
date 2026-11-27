import type {
  ChoiceInteraction,
  ChoiceOption,
  CliHint,
  ConfirmInteraction,
  GridRow,
  ReaderLine,
  ReaderLineKind,
  ScreenGrid,
  TextInputInteraction,
} from "@argali/protocol";

export const BOX_BORDER_RE = /^[\s╭╮╰╯┌┐└┘─━═╌╍┄┅┈┉│┃┼┬┴├┤]+$/;
export const SPINNER_CHARS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒✳✶✻✽✢·]/;
export const WORKING_HINT_RE =
  /(esc\s+to\s+interrupt|escape\s+to\s+interrupt|ctrl\+c\s+to\s+cancel|thinking\b|brewing|clauding|working\b|running\b|searching\b|reading\b)/i;

// Menu option shapes across modern TUIs:
//   ❯ 1. Yes                  (Claude Code)
//   › 1. Yes, allow           (Codex)
//   → Auto-compact    true    (Pi)
//   > Allow once              (Generic Inquirer/Ink)
export const CHOICE_ROW_RE =
  /^\s*(?:([❯›→>▸►●◉])\s*)?(?:(\d+)\.\s+|([a-zA-Z])\)\s+|\[\s*([xX ])\s*\]\s+)?(.+?)\s*$/;

export const FOOTER_HINT_RE =
  /(enter\s+to\s+(confirm|select)|enter\/space\s+to\s+change|esc\s+to\s+(cancel|go\s+back)|↑\/↓|use\s+arrow|tab\s+to\s+|ctrl\+[a-z]|shift\+tab|shortcuts|bypass\s+permissions|accept\s+edits|type\s+to\s+search|^\(\d+\/\d+\)$)/i;

const CONFIRM_RE =
  /(.+?)\s*(?:\[(y\/n|Y\/n|y\/N|yes\/no)\]|\((y\/n|Y\/n|y\/N|yes\/no)\))\s*:?\s*$/i;

const PRESS_ENTER_RE = /(press\s+enter\s+to\s+continue|hit\s+enter\s+to\s+continue)/i;

export interface ParsedOptionCandidate {
  row: GridRow;
  hasPointer: boolean;
  numberKey?: string;
  letterKey?: string;
  label: string;
  description?: string;
  visuallyHighlighted: boolean;
}

export function getActiveBottomWindow(
  grid: ScreenGrid,
  windowRows: number,
): { slice: GridRow[]; lastNonEmptyY: number } {
  let lastNonEmptyY = grid.lines.length - 1;
  while (lastNonEmptyY >= 0 && grid.lines[lastNonEmptyY].trimmed.length === 0) {
    lastNonEmptyY--;
  }
  if (lastNonEmptyY < 0) {
    return { slice: [], lastNonEmptyY: -1 };
  }
  const start = Math.max(0, lastNonEmptyY - windowRows + 1);
  return {
    slice: grid.lines.slice(start, lastNonEmptyY + 1),
    lastNonEmptyY,
  };
}

export function getNonEmptyBottomRows(grid: ScreenGrid, count: number): GridRow[] {
  const out: GridRow[] = [];
  for (let y = grid.lines.length - 1; y >= 0 && out.length < count; y--) {
    if (grid.lines[y].trimmed.length > 0) {
      out.push(grid.lines[y]);
    }
  }
  return out.reverse();
}

const READER_RULE_RE = /^[\s─━═╌╍┄┅]+$/;
const READER_USER_RE = /^\s*[❯›]\s+\S/;
const READER_TOOL_RE = /^\s*[●⏺⎿✓✔⚙]/;
const READER_META_RE =
  /^\s*(0\.\d+%|\d+\.\d+%|bypass\s+permissions|manual\s+mode|auto\s+mode|accept\s+edits|OpenAI Codex)/i;

/**
 * Classifies recent non-empty terminal rows into lightweight semantic lines
 * on the server/parser side so frontends (H5, native apps, etc.) only render.
 */
export function extractReaderLines(grid: ScreenGrid, maxLines = 45): ReaderLine[] {
  const rows = getNonEmptyBottomRows(grid, maxLines);
  return rows.map((row) => {
    const text = row.text;
    let kind: ReaderLineKind = "text";
    if (READER_RULE_RE.test(text)) {
      kind = "rule";
    } else if (READER_USER_RE.test(text)) {
      kind = "user";
    } else if (READER_TOOL_RE.test(text)) {
      kind = "tool";
    } else if (READER_META_RE.test(text) || FOOTER_HINT_RE.test(row.trimmed)) {
      kind = "meta";
    }
    return { kind, text: kind === "rule" ? "" : text };
  });
}

export function isBoxOrFooterLine(trimmed: string): boolean {
  return BOX_BORDER_RE.test(trimmed) || FOOTER_HINT_RE.test(trimmed);
}

export function stripBoxSides(text: string): string {
  return text.replace(/^\s*[│┃]\s?/, "").replace(/\s?[│┃]\s*$/, "");
}

export function cleanOptionLabel(raw: string): string {
  return raw.replace(/[│┃]\s*$/, "").trim();
}

export function extractContextAbove(grid: ScreenGrid, beforeRow: number, maxLines: number): string[] {
  const out: string[] = [];
  for (let y = beforeRow - 1; y >= 0 && out.length < maxLines; y--) {
    const raw = stripBoxSides(grid.lines[y].text).trim();
    if (!raw) {
      if (out.length > 0) break;
      continue;
    }
    if (BOX_BORDER_RE.test(raw)) {
      if (out.length >= 2) break;
      continue;
    }
    out.push(raw);
  }
  return out.reverse();
}

export function looksLikeWorkingGeneric(grid: ScreenGrid): boolean {
  const nonEmpty = getNonEmptyBottomRows(grid, 10);
  if (nonEmpty.length === 0) return false;
  const tailText = nonEmpty.map((r) => r.trimmed).join("\n");
  if (/esc\s+to\s+interrupt/i.test(tailText)) return true;
  const lastThree = nonEmpty.slice(-3);
  for (const row of lastThree) {
    if (SPINNER_CHARS_RE.test(row.trimmed) && WORKING_HINT_RE.test(row.trimmed)) {
      return true;
    }
  }
  return false;
}

export function tryExtractNumberedChoice(
  grid: ScreenGrid,
  cli: CliHint,
  windowRows: number,
  snapshotHash: string,
): ChoiceInteraction | null {
  const { slice } = getActiveBottomWindow(grid, windowRows);
  if (slice.length < 2) return null;

  let endIdx = slice.length - 1;
  while (endIdx >= 0 && (slice[endIdx].trimmed === "" || isBoxOrFooterLine(slice[endIdx].trimmed))) {
    endIdx--;
  }
  if (endIdx < 1) return null;

  const found: Array<{ idx: number; candidate: ParsedOptionCandidate }> = [];
  let pendingDescription: string | undefined;
  let gaps = 0;

  for (let i = endIdx; i >= 0; i--) {
    const row = slice[i];
    const trimmed = row.trimmed;

    if (trimmed === "" || BOX_BORDER_RE.test(trimmed)) {
      if (found.length > 0) {
        gaps++;
        if (gaps > 1) break;
      }
      pendingDescription = undefined;
      continue;
    }

    const parsed = parseNumberedOptionRow(row);
    if (parsed) {
      if (pendingDescription) {
        parsed.description = pendingDescription;
        pendingDescription = undefined;
      }
      found.push({ idx: i, candidate: parsed });
      gaps = 0;
    } else if (found.length > 0) {
      const leadingSpaces = row.text.length - row.text.trimStart().length;
      if (leadingSpaces >= 4 && trimmed.length <= 96 && gaps === 0) {
        pendingDescription = trimmed;
        gaps++;
        continue;
      }
      break;
    } else {
      if (endIdx - i >= 3) break;
    }
  }

  if (found.length < 2) return null;
  found.reverse();

  const nums = found.map((f) => Number(f.candidate.numberKey));
  const sequential = nums[0] === 1 && nums.every((n, idx) => n === idx + 1);
  if (!sequential) return null;

  const hasSelectionSignal = found.some(
    (f) => f.candidate.hasPointer || f.candidate.visuallyHighlighted,
  );
  if (!hasSelectionSignal) return null;

  return buildChoiceInteraction(
    grid,
    cli,
    snapshotHash,
    found.map((f) => f.candidate),
    "choice.numbered_menu",
    0.95,
  );
}

export function tryExtractHighlightedChoice(
  grid: ScreenGrid,
  cli: CliHint,
  windowRows: number,
  snapshotHash: string,
  opts: { maxItems?: number; allowSkipFooterLines?: number; ruleId?: string } = {},
): ChoiceInteraction | null {
  const { slice } = getActiveBottomWindow(grid, windowRows);
  if (slice.length < 2) return null;

  let endIdx = slice.length - 1;
  while (endIdx >= 0 && (slice[endIdx].trimmed === "" || isBoxOrFooterLine(slice[endIdx].trimmed))) {
    endIdx--;
  }
  if (endIdx < 1) return null;

  const maxItems = opts.maxItems ?? 12;
  const maxFooterSkip = opts.allowSkipFooterLines ?? 3;
  const found: Array<{ idx: number; candidate: ParsedOptionCandidate }> = [];

  for (let i = endIdx; i >= 0; i--) {
    const row = slice[i];
    const trimmed = row.trimmed;

    if (trimmed === "" || BOX_BORDER_RE.test(trimmed)) {
      if (found.length > 0) break;
      continue;
    }
    if (FOOTER_HINT_RE.test(trimmed) && found.length === 0) {
      continue;
    }

    const stripped = stripBoxSides(row.text);
    const m = stripped.match(CHOICE_ROW_RE);
    if (!m) {
      if (found.length > 0) break;
      if (endIdx - i >= maxFooterSkip) break;
      continue;
    }

    const pointer = m[1];
    const label = cleanOptionLabel(m[5]);
    const visuallyHighlighted = row.hasInverse || row.hasHighlightBg;

    if (label.length === 0 || label.length > 100) {
      if (found.length > 0) break;
      continue;
    }

    found.push({
      idx: i,
      candidate: {
        row,
        hasPointer: Boolean(pointer),
        numberKey: m[2],
        letterKey: m[3],
        label,
        visuallyHighlighted,
      },
    });
    if (found.length >= maxItems) break;
  }

  if (found.length < 2) return null;
  found.reverse();

  // Guard against misclassifying a multi-line boxed text input draft (───\n❯ line1\n  line2\n───).
  const firstY = found[0].candidate.row.y;
  const lastY = found[found.length - 1].candidate.row.y;
  const boxedTop = firstY > 0 && BOX_BORDER_RE.test(grid.lines[firstY - 1]?.trimmed ?? "");
  const boxedBottom = lastY + 1 < grid.rows && BOX_BORDER_RE.test(grid.lines[lastY + 1]?.trimmed ?? "");
  if (boxedTop && boxedBottom) {
    return null;
  }

  const activeCount = found.filter(
    (f) => f.candidate.hasPointer || f.candidate.visuallyHighlighted,
  ).length;
  if (activeCount !== 1) return null;

  return buildChoiceInteraction(
    grid,
    cli,
    snapshotHash,
    found.map((f) => f.candidate),
    opts.ruleId ?? "choice.highlighted_list",
    0.86,
  );
}

export function buildChoiceInteraction(
  grid: ScreenGrid,
  cli: CliHint,
  snapshotHash: string,
  candidates: ParsedOptionCandidate[],
  ruleId: string,
  confidence: number,
): ChoiceInteraction {
  const absoluteStart = candidates[0].row.y;

  let activeIndex = candidates.findIndex((c) => c.hasPointer);
  if (activeIndex === -1) {
    activeIndex = candidates.findIndex((c) => c.visuallyHighlighted);
  }
  if (activeIndex === -1) activeIndex = 0;

  const options: ChoiceOption[] = candidates.map((c, idx) => ({
    index: idx,
    label: c.label,
    description: c.description,
    shortcutKey: c.numberKey ?? c.letterKey,
    selected: idx === activeIndex,
    rowIndex: c.row.y,
  }));

  const contextLines = extractContextAbove(grid, absoluteStart, 10);
  const title = contextLines.length > 0 ? contextLines[contextLines.length - 1] : undefined;
  const intent = classifyChoiceIntent(contextLines, options);

  return {
    kind: "choice",
    cli,
    ruleId,
    confidence,
    snapshotHash,
    intent,
    title,
    contextLines,
    options,
    activeIndex,
    directShortcut: false,
  };
}

export function classifyChoiceIntent(
  contextLines: string[],
  options: ChoiceOption[],
): ChoiceInteraction["intent"] {
  const joined = `${contextLines.join("\n")}\n${options.map((o) => o.label).join("\n")}`.toLowerCase();
  if (/trust\s+this\s+folder|quick\s+safety\s+check/.test(joined)) {
    return "trust";
  }
  if (
    /do\s+you\s+want\s+to\s+(proceed|make\s+this\s+edit|create|run|delete)|do\s+you\s+want\s+claude|allow\s+codex|command\s+approval|bash\s+command/.test(
      joined,
    )
  ) {
    return "permission";
  }
  if (contextLines.some((l) => /\?\s*$/.test(l))) {
    return "question";
  }
  return "general";
}

export function tryExtractConfirm(
  grid: ScreenGrid,
  cli: CliHint,
  windowRows: number,
  snapshotHash: string,
): ConfirmInteraction | null {
  const rows = getNonEmptyBottomRows(grid, Math.min(windowRows, 10));
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 4); i--) {
    const row = rows[i];
    const m = row.trimmed.match(CONFIRM_RE);
    if (m) {
      const token = (m[2] ?? m[3] ?? "y/n").trim();
      const defaultYes = token === "Y/n" ? true : token === "y/N" ? false : undefined;
      return {
        kind: "confirm",
        cli,
        ruleId: "confirm.yn_prompt",
        confidence: 0.92,
        snapshotHash,
        question: m[1].trim(),
        contextLines: extractContextAbove(grid, row.y, 6),
        yesKey: "y",
        noKey: "n",
        defaultYes,
      };
    }
    if (PRESS_ENTER_RE.test(row.trimmed)) {
      return {
        kind: "confirm",
        cli,
        ruleId: "confirm.press_enter",
        confidence: 0.85,
        snapshotHash,
        question: row.trimmed,
        contextLines: extractContextAbove(grid, row.y, 6),
        yesKey: "enter",
        noKey: "esc",
        defaultYes: true,
      };
    }
  }
  return null;
}

export function tryExtractPromptTextInput(
  grid: ScreenGrid,
  cli: CliHint,
  windowRows: number,
  snapshotHash: string,
): TextInputInteraction | null {
  const { slice, lastNonEmptyY } = getActiveBottomWindow(grid, Math.min(windowRows, 14));
  if (slice.length === 0) return null;

  for (let i = slice.length - 1; i >= 0; i--) {
    const row = slice[i];
    const stripped = stripBoxSides(row.text).trimEnd();
    if (!stripped.trim() || BOX_BORDER_RE.test(stripped) || FOOTER_HINT_RE.test(stripped)) {
      continue;
    }

    const promptMatch = stripped.match(/^\s*([❯›>])\s*(.*)$/);
    if (!promptMatch) continue;

    const nearBottom = row.y >= lastNonEmptyY - 6;
    const cursorOnRow = grid.cursor.visible && grid.cursor.y === row.y;
    const hasTopRule = row.y > 0 && BOX_BORDER_RE.test(grid.lines[row.y - 1]?.trimmed ?? "");
    const hasBottomRule = [1, 2, 3, 4].some(
      (offset) =>
        row.y + offset < grid.rows &&
        BOX_BORDER_RE.test(grid.lines[row.y + offset]?.trimmed ?? ""),
    );
    const framedBox = hasTopRule || hasBottomRule;

    if (!cursorOnRow && !framedBox && !nearBottom) {
      continue;
    }

    const placeholder = promptMatch[2]?.trim() || undefined;
    const contextLines = extractContextAbove(grid, hasTopRule ? row.y - 1 : row.y, 6);
    const looksLikeQuestion =
      contextLines.length > 0 && /\?\s*$/.test(contextLines[contextLines.length - 1]);

    return {
      kind: "text_input",
      cli,
      ruleId: framedBox ? "input.framed_prompt" : "input.cursor_prompt",
      confidence: cursorOnRow || framedBox ? 0.9 : 0.72,
      snapshotHash,
      prompt: looksLikeQuestion ? contextLines[contextLines.length - 1] : undefined,
      placeholder,
      contextLines,
      inputRowIndex: row.y,
      isIdlePrompt: !looksLikeQuestion,
    };
  }

  return null;
}

function parseNumberedOptionRow(row: GridRow): ParsedOptionCandidate | null {
  const m = row.text.match(/^\s*(?:([❯›→>▸►●◉])\s*)?(\d+)\.\s+(.+?)\s*$/);
  if (!m) return null;
  const pointer = m[1];
  const numberKey = m[2];
  const label = cleanOptionLabel(m[3]);
  if (!label) return null;
  return {
    row,
    hasPointer: Boolean(pointer),
    numberKey,
    label,
    visuallyHighlighted: row.hasInverse || row.hasHighlightBg,
  };
}
