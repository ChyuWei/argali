import type {
  TranscriptAsk,
  TranscriptEntry,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import { buildToolStep, parseAskToolInput, truncate } from "./shared.js";
import type { ParsedTranscriptResult } from "./agy.js";

type Rec = Record<string, unknown>;

const MAX_DIFF_LINES = 80;

function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * Filters Codex's model-context envelopes (AGENTS.md instructions, environment_context,
 * permissions instructions, etc.) so they never pollute user chat bubbles.
 */
function isCodexContextOnly(text: string): boolean {
  const value = text.trim();
  if (!value) return true;
  if (
    /^# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>(?:\s*<environment_context>[\s\S]*<\/environment_context>)?$/.test(
      value,
    )
  ) {
    return true;
  }
  return /^<(environment_context|permissions instructions|turn_aborted|subagent_notification)>[\s\S]*<\/\1>$/.test(
    value,
  );
}

/**
 * Unwraps answers sent to Codex's `request_user_input_async` (`<send_user_message_question_reply>`).
 */
function unwrapQuestionReply(text: string): string | null {
  const m = text
    .trim()
    .match(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as unknown;
    if (!Array.isArray(parsed)) return null;
    const answers = parsed
      .map((item) => asStr(asRec(item).answer).trim())
      .filter(Boolean);
    return answers.length > 0 ? answers.join("\n") : null;
  } catch {
    return null;
  }
}

function extractCodexContentText(value: unknown, isUser = false): string {
  if (typeof value === "string") {
    return isUser && isCodexContextOnly(value) ? "" : value;
  }
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const block = asRec(value[i]);
    const bType = asStr(block.type);
    const text = asStr(block.text);
    if (!text) continue;
    if (isUser && bType === "input_text") {
      const prevType = asStr(asRec(value[i - 1]).type);
      const nextType = asStr(asRec(value[i + 1]).type);
      const isImageEnvelope =
        (/^<image name=\[Image #\d+\](?: path="[^"\r\n]+")?>$/.test(text) &&
          (nextType === "input_image" || nextType === "local_image")) ||
        (text === "</image>" && (prevType === "input_image" || prevType === "local_image"));
      if (isImageEnvelope) continue;
    }
    if (
      (bType === "input_text" ||
        bType === "output_text" ||
        bType === "text" ||
        bType === "Text" ||
        bType === "summary_text") &&
      !(isUser && isCodexContextOnly(text))
    ) {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

function formatShellCommand(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    const words = raw.filter((w): w is string => typeof w === "string");
    if (words.length === 3 && (words[1] === "-lc" || words[1] === "-c")) {
      return words[2]!.trim();
    }
    return words.join(" ").trim();
  }
  return "";
}

function parseCodexPatch(rawPatch: string): {
  files: string[];
  added: number;
  deleted: number;
  diffLines: string[];
} | null {
  if (!rawPatch.includes("*** Begin Patch") && !rawPatch.includes("*** Update File:") && !rawPatch.includes("*** Add File:")) {
    return null;
  }
  const files: string[] = [];
  const diffLines: string[] = [];
  let added = 0;
  let deleted = 0;

  for (const line of rawPatch.replace(/\r\n/g, "\n").split("\n")) {
    const fileMatch = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/);
    if (fileMatch) {
      files.push(fileMatch[1]!.trim());
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
      continue;
    }
    if (line.startsWith("*** ") || line.startsWith("@@")) {
      if (line.startsWith("@@") && diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added++;
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deleted++;
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
    } else if (line.startsWith(" ") && diffLines.length < MAX_DIFF_LINES) {
      diffLines.push(line);
    }
  }

  return { files, added, deleted, diffLines };
}

function parseUnifiedDiff(
  kind: string,
  unifiedDiff: string,
  content: string,
): { added: number; deleted: number; diffLines: string[] } {
  const diffLines: string[] = [];
  let added = 0;
  let deleted = 0;

  if (kind === "add" && content && !unifiedDiff) {
    const lines = content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    for (const l of lines) {
      added++;
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(`+${l}`);
    }
    return { added, deleted, diffLines };
  }

  for (const line of unifiedDiff.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      added++;
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
    } else if (line.startsWith("-")) {
      deleted++;
      if (diffLines.length < MAX_DIFF_LINES) diffLines.push(line);
    } else if ((line.startsWith(" ") || line.startsWith("@@")) && diffLines.length < MAX_DIFF_LINES) {
      diffLines.push(line);
    }
  }
  return { added, deleted, diffLines };
}

function looksLikeCodexCallFailure(output: string): boolean {
  if (!output) return false;
  const exitMatch = output.match(/(?:Process exited with code|Exit code:?)\s+(-?\d+)/i);
  if (exitMatch && Number(exitMatch[1]) !== 0) return true;
  if (/^\s*\{/.test(output)) {
    try {
      const obj = JSON.parse(output) as Rec;
      const meta = asRec(obj.metadata);
      if (typeof meta.exit_code === "number" && meta.exit_code !== 0) return true;
      if (typeof obj.exit_code === "number" && obj.exit_code !== 0) return true;
    } catch {
      // ignore non-JSON
    }
  }
  return false;
}

interface RecentMessage {
  role: "user" | "assistant";
  text: string;
  source: "event" | "response";
  tsMs: number;
  paired: boolean;
}

/**
 * Pure parser for OpenAI Codex CLI rollout `.jsonl` files (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * Combines the clean `event_msg` timeline (Herdr Anywhere style) with `response_item` tool/patch/ask
 * fidelity and noise filtering (Ovis style), deduplicating overlapping event/response records.
 */
export function parseCodexJsonl(raw: string): ParsedTranscriptResult {
  const entries: TranscriptEntry[] = [];
  const details: Record<string, TranscriptStepDetail> = {};
  const toolById = new Map<string, { item: TranscriptToolItem; detail: TranscriptStepDetail }>();
  const openAsks = new Map<string, TranscriptAsk>();
  const recentMessages: RecentMessage[] = [];
  let sessionId: string | undefined;
  let seq = 0;

  const ensureAssistant = (timestamp?: string): Extract<TranscriptEntry, { kind: "assistant" }> => {
    const last = entries.at(-1);
    if (last && last.kind === "assistant") {
      return last;
    }
    const created: Extract<TranscriptEntry, { kind: "assistant" }> = {
      id: `codex-a-${++seq}`,
      kind: "assistant",
      text: "",
      tools: [],
      timestamp,
    };
    entries.push(created);
    return created;
  };

  const isDuplicateMessage = (
    role: "user" | "assistant",
    text: string,
    source: "event" | "response",
    timestamp?: string,
  ): boolean => {
    const tsMs = timestamp ? Date.parse(timestamp) : Number.NaN;
    for (let i = recentMessages.length - 1; i >= 0; i--) {
      const prev = recentMessages[i]!;
      if (prev.paired || prev.role !== role || prev.source === source || prev.text !== text) {
        continue;
      }
      const closeInTime =
        Number.isNaN(tsMs) ||
        Number.isNaN(prev.tsMs) ||
        Math.abs(tsMs - prev.tsMs) <= 2000;
      if (closeInTime) {
        prev.paired = true;
        return true;
      }
    }
    return false;
  };

  const recordRecent = (
    role: "user" | "assistant",
    text: string,
    source: "event" | "response",
    timestamp?: string,
  ): void => {
    recentMessages.push({
      role,
      text,
      source,
      tsMs: timestamp ? Date.parse(timestamp) : Number.NaN,
      paired: false,
    });
    if (recentMessages.length > 10) recentMessages.shift();
  };

  const pushUserMessage = (
    rawText: string,
    source: "event" | "response",
    timestamp?: string,
  ): void => {
    const unwrapped = unwrapQuestionReply(rawText);
    const body = (unwrapped ?? rawText).trim();
    if (!body || (!unwrapped && isCodexContextOnly(body))) return;
    if (isDuplicateMessage("user", body, source, timestamp)) return;

    openAsks.clear();
    entries.push({
      id: `codex-u-${++seq}`,
      kind: "user",
      text: body,
      timestamp,
    });
    recordRecent("user", body, source, timestamp);
  };

  const pushAssistantText = (
    rawText: string,
    source: "event" | "response",
    timestamp?: string,
  ): void => {
    const body = rawText.trim();
    if (!body) return;
    if (isDuplicateMessage("assistant", body, source, timestamp)) return;

    const entry = ensureAssistant(timestamp);
    if (!entry.text) {
      entry.text = body;
    } else if (!entry.text.includes(body)) {
      entry.text = `${entry.text}\n\n${body}`;
    }
    recordRecent("assistant", body, source, timestamp);
  };

  const pushThinking = (rawText: string, timestamp?: string): void => {
    const body = rawText.trim();
    if (!body) return;
    const entry = ensureAssistant(timestamp);
    if (entry.thinking && entry.thinking.includes(body)) return;
    entry.thinking = entry.thinking
      ? truncate(`${entry.thinking}\n${body}`, 2000)
      : truncate(body, 2000);
  };

  const upsertTool = (
    id: string,
    item: TranscriptToolItem,
    detail: TranscriptStepDetail,
    timestamp?: string,
  ): void => {
    const existing = toolById.get(id);
    if (existing) {
      existing.item.status = item.status;
      existing.detail.status = detail.status;
      if (detail.output) {
        existing.detail.output = detail.output;
        existing.item.hasDetail = true;
      }
      if (detail.diffLines?.length) {
        existing.detail.diffLines = detail.diffLines;
        existing.item.added = item.added;
        existing.item.deleted = item.deleted;
        existing.detail.added = detail.added;
        existing.detail.deleted = detail.deleted;
        existing.item.hasDetail = true;
      }
      return;
    }
    const entry = ensureAssistant(timestamp);
    toolById.set(id, { item, detail });
    details[id] = detail;
    entry.tools.push(item);
  };

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    let obj: Rec;
    try {
      obj = JSON.parse(line) as Rec;
    } catch {
      continue;
    }

    const type = asStr(obj.type);
    const payload = asRec(obj.payload);
    const timestamp = asStr(obj.timestamp) || undefined;

    if (type === "session_meta") {
      const id = asStr(payload.id);
      if (id) sessionId = id;
      continue;
    }

    if (type === "event_msg") {
      const pType = asStr(payload.type);

      if (pType === "user_message") {
        const kind = asStr(payload.kind);
        if (!kind || kind === "plain") {
          pushUserMessage(extractCodexContentText(payload.message, true), "event", timestamp);
        }
        continue;
      }

      if (pType === "agent_message") {
        pushAssistantText(extractCodexContentText(payload.message, false), "event", timestamp);
        continue;
      }

      if (pType === "task_complete") {
        const errMsg = asStr(asRec(payload.error).message).trim();
        if (errMsg) {
          pushAssistantText(`Error: ${errMsg}`, "event", timestamp);
        }
        continue;
      }

      if (pType === "item_completed") {
        const item = asRec(payload.item);
        const itemType = asStr(item.type);
        const itemId = asStr(item.id) || `codex-item-${i}`;

        if (itemType === "UserMessage") {
          pushUserMessage(extractCodexContentText(item.content, true), "event", timestamp);
        } else if (itemType === "AgentMessage") {
          pushAssistantText(extractCodexContentText(item.content, false), "event", timestamp);
        } else if (itemType === "Reasoning") {
          const summaryArr = Array.isArray(item.summary_text)
            ? item.summary_text.filter((s): s is string => typeof s === "string")
            : [];
          const text = summaryArr.join("\n").trim() || extractCodexContentText(item.content, false);
          pushThinking(text, timestamp);
        } else if (itemType === "CommandExecution") {
          const cmd = formatShellCommand(item.command);
          const output = asStr(item.aggregated_output).trim();
          const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
          const failed =
            asStr(item.status).toLowerCase() === "failed" || (exitCode !== null && exitCode !== 0);
          const status = failed ? "error" : "done";
          const built = buildToolStep(itemId, "exec_command", { command: cmd || "command" });
          built.item.status = status;
          built.detail.status = status;
          if (output) {
            built.detail.output = truncate(output, 6000);
            built.item.hasDetail = true;
          }
          upsertTool(itemId, built.item, built.detail, timestamp);
        } else if (itemType === "FileChange") {
          const changes = asRec(item.changes);
          const files = Object.keys(changes).sort();
          let totalAdded = 0;
          let totalDeleted = 0;
          const allDiffLines: string[] = [];
          for (const file of files) {
            const ch = asRec(changes[file]);
            if (files.length > 1 && allDiffLines.length < MAX_DIFF_LINES) {
              allDiffLines.push(`*** ${asStr(ch.type) || "update"} ${file}`);
            }
            const parsed = parseUnifiedDiff(
              asStr(ch.type),
              asStr(ch.unified_diff),
              asStr(ch.content),
            );
            totalAdded += parsed.added;
            totalDeleted += parsed.deleted;
            for (const dl of parsed.diffLines) {
              if (allDiffLines.length < MAX_DIFF_LINES) allDiffLines.push(dl);
            }
          }
          const summary = files.length > 0 ? truncate(files.join(", "), 100) : "FileChange";
          const status = asStr(item.status).toLowerCase() === "failed" ? "error" : "done";
          const out = [asStr(item.stdout).trim(), asStr(item.stderr).trim()].filter(Boolean).join("\n");
          const detail: TranscriptStepDetail = {
            id: itemId,
            kind: "edit",
            name: "apply_patch",
            summary,
            status,
            filePath: files[0],
            added: totalAdded,
            deleted: totalDeleted,
            diffLines: allDiffLines.length > 0 ? allDiffLines : undefined,
            output: out ? truncate(out, 6000) : undefined,
          };
          const toolItem: TranscriptToolItem = {
            id: itemId,
            kind: "edit",
            name: "apply_patch",
            summary,
            status,
            added: totalAdded,
            deleted: totalDeleted,
            hasDetail: Boolean(allDiffLines.length || out),
          };
          upsertTool(itemId, toolItem, detail, timestamp);
        } else if (itemType === "McpToolCall") {
          const server = asStr(item.server);
          const tool = asStr(item.tool) || "mcp";
          const name = server ? `${server}.${tool}` : tool;
          const built = buildToolStep(itemId, name, item.arguments);
          const failed = asStr(item.status).toLowerCase() === "failed";
          built.item.status = failed ? "error" : "done";
          built.detail.status = built.item.status;
          if (item.result !== undefined) {
            const resText =
              typeof item.result === "string" ? item.result : JSON.stringify(item.result, null, 2);
            if (resText.trim()) {
              built.detail.output = truncate(resText.trim(), 6000);
              built.item.hasDetail = true;
            }
          }
          upsertTool(itemId, built.item, built.detail, timestamp);
        } else if (itemType === "WebSearch") {
          const query = asStr(item.query).trim();
          const built = buildToolStep(itemId, "web_search", { query: query || "web_search" });
          built.item.status = "done";
          built.detail.status = "done";
          upsertTool(itemId, built.item, built.detail, timestamp);
        } else if (itemType === "ImageView") {
          const imgPath = asStr(item.path).trim();
          const built = buildToolStep(itemId, "view_image", { path: imgPath || "image" });
          built.item.status = "done";
          built.detail.status = "done";
          upsertTool(itemId, built.item, built.detail, timestamp);
        }
      }
      continue;
    }

    if (type !== "response_item") continue;

    const pType = asStr(payload.type);

    if (pType === "message") {
      const role = asStr(payload.role);
      if (role === "user") {
        const text = extractCodexContentText(payload.content, true);
        pushUserMessage(text, "response", timestamp);
      } else if (role === "assistant") {
        const text = extractCodexContentText(payload.content, false);
        if (asStr(payload.channel) === "analysis") {
          pushThinking(text, timestamp);
        } else {
          const recipient = asStr(payload.recipient);
          if (!recipient || recipient === "all") {
            pushAssistantText(text, "response", timestamp);
          }
        }
      }
      continue;
    }

    if (pType === "reasoning") {
      const text = extractCodexContentText(payload.summary, false);
      pushThinking(text, timestamp);
      continue;
    }

    if (pType === "function_call" || pType === "custom_tool_call") {
      const name = asStr(payload.name) || "tool";
      const callId = asStr(payload.call_id) || `codex-call-${i}`;
      const rawInput = pType === "function_call" ? payload.arguments : payload.input;

      let parsedArgs: unknown = rawInput;
      if (typeof rawInput === "string") {
        try {
          parsedArgs = JSON.parse(rawInput);
        } catch {
          parsedArgs = rawInput;
        }
      }

      if (name === "request_user_input" || name === "request_user_input_async") {
        const ask = parseAskToolInput(callId, "codex", parsedArgs);
        if (ask) {
          openAsks.set(callId, ask);
          continue;
        }
      }

      const rawPatchStr =
        typeof rawInput === "string"
          ? rawInput
          : typeof asRec(parsedArgs).input === "string"
            ? asStr(asRec(parsedArgs).input)
            : typeof asRec(parsedArgs).patch === "string"
              ? asStr(asRec(parsedArgs).patch)
              : "";
      const patch = rawPatchStr ? parseCodexPatch(rawPatchStr) : null;

      if (patch && (name === "apply_patch" || patch.files.length > 0)) {
        const summary =
          patch.files.length > 0 ? truncate(patch.files.join(", "), 100) : name;
        const detail: TranscriptStepDetail = {
          id: callId,
          kind: "edit",
          name,
          summary,
          status: "running",
          filePath: patch.files[0],
          added: patch.added,
          deleted: patch.deleted,
          diffLines: patch.diffLines.length > 0 ? patch.diffLines : undefined,
        };
        const toolItem: TranscriptToolItem = {
          id: callId,
          kind: "edit",
          name,
          summary,
          status: "running",
          added: patch.added,
          deleted: patch.deleted,
          hasDetail: Boolean(patch.diffLines.length),
        };
        upsertTool(callId, toolItem, detail, timestamp);
        continue;
      }

      const argObj = asRec(parsedArgs);
      if (Array.isArray(argObj.command)) {
        argObj.command = formatShellCommand(argObj.command);
      }
      const built = buildToolStep(callId, name, Object.keys(argObj).length > 0 ? argObj : parsedArgs);
      upsertTool(callId, built.item, built.detail, timestamp);
      continue;
    }

    if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      const callId = asStr(payload.call_id);
      if (!callId) continue;
      openAsks.delete(callId);
      const target = toolById.get(callId);
      if (!target) continue;
      const out = extractCodexContentText(payload.output, false).trim();
      const status = looksLikeCodexCallFailure(out) ? "error" : "done";
      target.item.status = status;
      target.detail.status = status;
      if (out) {
        target.detail.output = truncate(out, 6000);
        target.item.hasDetail = true;
      }
    }
  }

  const cleaned = entries.filter(
    (e) =>
      e.kind !== "assistant" ||
      e.text.length > 0 ||
      Boolean(e.thinking) ||
      e.tools.length > 0,
  );

  const openAskList = [...openAsks.values()];
  const activeAsk = openAskList.length > 0 ? openAskList[openAskList.length - 1] : null;

  return { sessionId, entries: cleaned, details, activeAsk };
}
