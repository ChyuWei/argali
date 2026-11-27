import type {
  CliHint,
  ToolStepKind,
  TranscriptAsk,
  TranscriptAskChoice,
  TranscriptAskQuestion,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function buildEditDiff(
  oldText: string,
  newText: string,
  isFullWrite: boolean,
): { added: number; deleted: number; diffLines: string[] } {
  const MAX_DIFF_LINES = 80;
  if (isFullWrite) {
    const nw = splitLines(newText);
    const diffLines = nw.slice(0, MAX_DIFF_LINES).map((l) => `+${l}`);
    return { added: nw.length, deleted: 0, diffLines };
  }

  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  let pre = 0;
  while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) {
    pre++;
  }
  let suf = 0;
  while (
    suf < oldLines.length - pre &&
    suf < newLines.length - pre &&
    oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]
  ) {
    suf++;
  }

  const removed = oldLines.slice(pre, oldLines.length - suf);
  const added = newLines.slice(pre, newLines.length - suf);
  const diffLines: string[] = [];
  for (const l of oldLines.slice(Math.max(0, pre - 2), pre)) diffLines.push(` ${l}`);
  for (const l of removed) diffLines.push(`-${l}`);
  for (const l of added) diffLines.push(`+${l}`);
  for (const l of oldLines.slice(oldLines.length - suf, oldLines.length - suf + 2)) {
    diffLines.push(` ${l}`);
  }

  return {
    added: added.length,
    deleted: removed.length,
    diffLines: diffLines.slice(0, MAX_DIFF_LINES),
  };
}

/**
 * Classifies a tool call from Claude Code, Pi, or Antigravity (agy) into a normalized
 * lightweight step + full on-demand detail payload.
 */
export function buildToolStep(
  id: string,
  name: string,
  input: unknown,
): { item: TranscriptToolItem; detail: TranscriptStepDetail } {
  const lower = name.toLowerCase();
  const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : {};

  let kind: ToolStepKind = "other";
  if (["read", "read_file", "view_file", "view_image", "list_dir", "ls"].includes(lower)) {
    kind = "read";
  } else if (
    [
      "edit",
      "write",
      "multiedit",
      "notebookedit",
      "edit_file",
      "write_file",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
      "apply_patch",
      "file_change",
    ].includes(lower)
  ) {
    kind = "edit";
  } else if (
    [
      "bash",
      "run_command",
      "shell",
      "shell_command",
      "exec",
      "exec_command",
      "command_execution",
      "write_stdin",
    ].includes(lower)
  ) {
    kind = "run";
  } else if (
    ["grep", "glob", "find", "grep_search", "find_by_name", "codebase_search"].includes(lower)
  ) {
    kind = "search";
  } else if (["webfetch", "websearch", "web_search", "search_web", "read_url_content"].includes(lower)) {
    kind = "web";
  } else if (["task", "agent", "invoke_subagent", "subagent"].includes(lower)) {
    kind = "agent";
  }

  const command = pickStr(obj, ["command", "CommandLine", "cmd"]);
  const filePath = pickStr(obj, [
    "file_path",
    "path",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "notebook_path",
  ]);
  const primary =
    command ??
    filePath ??
    pickStr(obj, ["pattern", "Pattern", "query", "Query", "url", "toolSummary", "description", "prompt"]);

  const summary = primary ? truncate(primary.replace(/\s+/g, " "), 100) : name;

  let added: number | undefined;
  let deleted: number | undefined;
  let diffLines: string[] | undefined;

  if (kind === "edit") {
    const fullContent = pickStr(obj, ["content", "Content", "CodeContent"]);
    const oldStr =
      typeof obj.old_string === "string"
        ? obj.old_string
        : typeof obj.Target === "string"
          ? obj.Target
          : typeof obj.TargetContent === "string"
            ? obj.TargetContent
            : undefined;
    const newStr =
      typeof obj.new_string === "string"
        ? obj.new_string
        : typeof obj.Replacement === "string"
          ? obj.Replacement
          : typeof obj.ReplacementContent === "string"
            ? obj.ReplacementContent
            : undefined;

    if (oldStr !== undefined && newStr !== undefined) {
      const diff = buildEditDiff(oldStr, newStr, false);
      added = diff.added;
      deleted = diff.deleted;
      diffLines = diff.diffLines;
    } else if (fullContent !== undefined) {
      const diff = buildEditDiff("", fullContent, true);
      added = diff.added;
      deleted = diff.deleted;
      diffLines = diff.diffLines;
    }
  }

  let inputStr: string | undefined;
  if (Object.keys(obj).length > 0) {
    try {
      inputStr = truncate(JSON.stringify(obj, null, 2), 4000);
    } catch {
      inputStr = undefined;
    }
  }

  const detail: TranscriptStepDetail = {
    id,
    kind,
    name,
    summary,
    status: "running",
    input: inputStr,
    command: command ? truncate(command, 2000) : undefined,
    filePath,
    added,
    deleted,
    diffLines,
  };

  const item: TranscriptToolItem = {
    id,
    kind,
    name,
    summary,
    status: "running",
    added,
    deleted,
    hasDetail: Boolean(inputStr || diffLines?.length || command),
  };

  return { item, detail };
}

function parseOptionItem(raw: unknown): TranscriptAskChoice | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const rec = /^\(Recommended\)\s*/i.test(trimmed);
    return {
      label: trimmed.replace(/^\(Recommended\)\s*/i, "").trim(),
      recommended: rec || undefined,
    };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const rawLabel = typeof obj.label === "string" ? obj.label.trim() : "";
    if (!rawLabel) return null;
    const rec = obj.recommended === true || /^\(Recommended\)\s*/i.test(rawLabel);
    return {
      label: rawLabel.replace(/^\(Recommended\)\s*/i, "").trim(),
      description:
        typeof obj.description === "string" && obj.description.trim()
          ? obj.description.trim()
          : undefined,
      recommended: rec || undefined,
    };
  }
  return null;
}

/**
 * Normalizes Claude's `AskUserQuestion` and Antigravity's `ask_question` payloads
 * into a single CLI-agnostic `TranscriptAsk` structure.
 */
export function parseAskToolInput(
  id: string,
  sourceCli: CliHint,
  input: unknown,
): TranscriptAsk | null {
  let rawQuestions: unknown[] | null = null;
  if (Array.isArray(input)) {
    rawQuestions = input;
  } else if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj.questions)) {
      rawQuestions = obj.questions;
    } else if (typeof obj.question === "string") {
      rawQuestions = [obj];
    }
  }
  if (!rawQuestions || rawQuestions.length === 0) return null;

  const questions: TranscriptAskQuestion[] = [];
  for (const item of rawQuestions) {
    if (!item || typeof item !== "object") continue;
    const q = item as Record<string, unknown>;
    const text =
      typeof q.question === "string"
        ? q.question.trim()
        : typeof q.prompt === "string"
          ? q.prompt.trim()
          : typeof q.title === "string"
            ? q.title.trim()
            : "";
    if (!text) continue;
    const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : undefined;
    const multi = q.multiSelect === true || q.is_multi_select === true || q.multi === true;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map(parseOptionItem)
      .filter((o): o is TranscriptAskChoice => o !== null);

    questions.push({
      header,
      text,
      multi: multi || undefined,
      options,
    });
  }

  if (questions.length === 0) return null;
  return { id, sourceCli, questions };
}
