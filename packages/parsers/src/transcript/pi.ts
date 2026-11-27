import type {
  TranscriptAsk,
  TranscriptEntry,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import { buildToolStep, parseAskToolInput, truncate } from "./shared.js";
import type { ParsedTranscriptResult } from "./agy.js";

/**
 * Encodes a working directory path using Pi's exact getDefaultSessionDir formula:
 *   `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
 */
export function encodePiSessionDir(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n");
}

interface RawPiEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  [key: string]: unknown;
}

/**
 * Walks Pi's tree-structured session entries from the active leaf back to root,
 * so `/tree` branches only surface the active conversation path.
 */
function resolveActiveBranch(rawEntries: RawPiEntry[]): RawPiEntry[] {
  const byId = new Map<string, RawPiEntry>();
  let leaf: RawPiEntry | null = null;
  let hasTreeIds = false;

  for (const entry of rawEntries) {
    if (entry.type === "session") continue;
    if (typeof entry.id === "string" && entry.id) {
      hasTreeIds = true;
      byId.set(entry.id, entry);
      leaf = entry;
    }
  }

  if (!hasTreeIds || !leaf) {
    return rawEntries.filter((e) => e.type !== "session");
  }

  const branch: RawPiEntry[] = [];
  const visited = new Set<string>();
  let cursor: RawPiEntry | undefined = leaf;
  while (cursor) {
    if (cursor.id && visited.has(cursor.id)) break;
    if (cursor.id) visited.add(cursor.id);
    branch.push(cursor);
    if (typeof cursor.parentId === "string" && cursor.parentId) {
      cursor = byId.get(cursor.parentId);
    } else {
      break;
    }
  }
  return branch.reverse();
}

/**
 * Pure parser for Pi (`@earendil-works/pi-coding-agent`) session `.jsonl` files.
 */
export function parsePiJsonl(raw: string): ParsedTranscriptResult {
  const rawEntries: RawPiEntry[] = [];
  let sessionId: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as RawPiEntry;
      if (obj.type === "session" && typeof obj.id === "string") {
        sessionId = obj.id;
      }
      rawEntries.push(obj);
    } catch {
      continue;
    }
  }

  const branch = resolveActiveBranch(rawEntries);
  const entries: TranscriptEntry[] = [];
  const details: Record<string, TranscriptStepDetail> = {};
  const toolById = new Map<string, { item: TranscriptToolItem; detail: TranscriptStepDetail }>();
  const openAsks = new Map<string, TranscriptAsk>();
  let currentModel: string | undefined;

  for (let i = 0; i < branch.length; i++) {
    const item = branch[i];
    const entryId = typeof item.id === "string" ? item.id : `pi-${i}`;
    const timestamp = typeof item.timestamp === "string" ? item.timestamp : undefined;

    if (item.type === "model_change" && typeof item.modelId === "string") {
      currentModel = item.modelId;
      continue;
    }

    if (item.type === "compaction") {
      entries.push({
        id: entryId,
        kind: "system",
        text: "上下文已压缩",
        timestamp,
      });
      continue;
    }

    if (item.type === "branch_summary" && typeof item.summary === "string") {
      entries.push({
        id: entryId,
        kind: "system",
        text: `分支摘要：${truncate(item.summary.trim(), 240)}`,
        timestamp,
      });
      continue;
    }

    if (item.type === "custom_message" && item.display === true) {
      const text = extractText(item.content).trim();
      if (text) {
        entries.push({ id: entryId, kind: "system", text, timestamp });
      }
      continue;
    }

    if (item.type !== "message") continue;
    const msg = item.message as Record<string, unknown> | undefined;
    if (!msg) continue;
    const role = msg.role;

    if (role === "user") {
      const text = extractText(msg.content).trim();
      if (text) {
        openAsks.clear();
        entries.push({
          id: entryId,
          kind: "user",
          text,
          timestamp,
        });
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      if (toolCallId) openAsks.delete(toolCallId);
      const target = toolCallId ? toolById.get(toolCallId) : undefined;
      if (target) {
        const status = msg.isError === true ? "error" : "done";
        target.item.status = status;
        target.detail.status = status;
        const out = extractText(msg.content).trim();
        if (out) {
          target.detail.output = truncate(out, 6000);
          target.item.hasDetail = true;
        }
      }
      continue;
    }

    if (role === "bashExecution") {
      const cmd = typeof msg.command === "string" ? msg.command : "bash";
      const out = typeof msg.output === "string" ? msg.output.trim() : "";
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : 0;
      const stepId = `${entryId}-bash`;
      const built = buildToolStep(stepId, "bash", { command: cmd });
      built.item.status = exitCode === 0 ? "done" : "error";
      built.detail.status = built.item.status;
      if (out) {
        built.detail.output = truncate(out, 6000);
        built.item.hasDetail = true;
      }
      details[stepId] = built.detail;
      entries.push({
        id: entryId,
        kind: "assistant",
        text: "",
        tools: [built.item],
        model: currentModel,
        timestamp,
      });
      continue;
    }

    if (role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const tools: TranscriptToolItem[] = [];
      const model = typeof msg.model === "string" ? msg.model : currentModel;

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          textParts.push(b.text);
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          thinkingParts.push(b.thinking);
        } else if (b.type === "toolCall" || b.type === "tool_use") {
          const toolId =
            typeof b.id === "string" ? b.id : `${entryId}-tool-${tools.length}`;
          const name = typeof b.name === "string" ? b.name : "Tool";
          const rawArgs = b.arguments ?? b.input;

          if (name === "ask_user" || name === "ask_question" || name === "AskUserQuestion") {
            const ask = parseAskToolInput(toolId, "pi", rawArgs);
            if (ask) {
              openAsks.set(toolId, ask);
              continue;
            }
          }

          const built = buildToolStep(toolId, name, rawArgs);
          toolById.set(toolId, built);
          details[toolId] = built.detail;
          tools.push(built.item);
        }
      }

      const text = textParts.join("\n").trim();
      const thinking =
        thinkingParts.length > 0 ? truncate(thinkingParts.join("\n").trim(), 2000) : undefined;
      if (text || thinking || tools.length > 0) {
        entries.push({
          id: entryId,
          kind: "assistant",
          text,
          thinking,
          tools,
          model,
          timestamp,
        });
      }
    }
  }

  const openAskList = [...openAsks.values()];
  const activeAsk = openAskList.length > 0 ? openAskList[openAskList.length - 1] : null;

  return { sessionId, entries, details, activeAsk };
}
