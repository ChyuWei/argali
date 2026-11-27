import type {
  TranscriptAsk,
  TranscriptEntry,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import { buildToolStep, parseAskToolInput, truncate } from "./shared.js";
import type { ParsedTranscriptResult } from "./agy.js";

function extractTextFromContent(content: unknown): string {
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

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Encodes a working directory path to match Claude Code's ~/.claude/projects/<dir> naming.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * Pure parser for Claude Code session `.jsonl` files.
 * - Produces lightweight normalized tool steps + separate on-demand detail map.
 * - Extracts unresolved `AskUserQuestion` calls into `activeAsk`.
 */
export function parseClaudeJsonl(raw: string): ParsedTranscriptResult {
  const entries: TranscriptEntry[] = [];
  const details: Record<string, TranscriptStepDetail> = {};
  const assistantByMsgId = new Map<string, Extract<TranscriptEntry, { kind: "assistant" }>>();
  const toolById = new Map<string, { item: TranscriptToolItem; detail: TranscriptStepDetail }>();
  const openAsks = new Map<string, TranscriptAsk>();
  let sessionId: string | undefined;

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!sessionId && typeof obj.sessionId === "string" && obj.sessionId) {
      sessionId = obj.sessionId;
    }

    if (obj.isSidechain === true || obj.isMeta === true) {
      continue;
    }

    const type = obj.type;
    const uuid = typeof obj.uuid === "string" ? obj.uuid : `claude-${i}`;
    const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;

    if (type === "user") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (!msg) continue;
      const content = msg.content;

      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            openAsks.delete(b.tool_use_id);
            const target = toolById.get(b.tool_use_id);
            if (target) {
              const out = extractToolResultText(b.content).trim();
              const status = b.is_error === true ? "error" : "done";
              target.item.status = status;
              target.detail.status = status;
              if (out) {
                target.detail.output = truncate(out, 6000);
                target.item.hasDetail = true;
              }
            }
          }
        }
      }

      const text = extractTextFromContent(content).trim();
      if (!text || /^<(local-command-caveat|system-reminder|command-name)>/i.test(text)) {
        continue;
      }

      // A new explicit user prompt supersedes older unanswered asks.
      openAsks.clear();
      entries.push({
        id: uuid,
        kind: "user",
        text,
        timestamp,
      });
      continue;
    }

    if (type === "assistant") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (!msg) continue;
      const msgId = typeof msg.id === "string" && msg.id ? msg.id : uuid;
      const model = typeof msg.model === "string" ? msg.model : undefined;
      const content = Array.isArray(msg.content) ? msg.content : [];

      let entry = assistantByMsgId.get(msgId);
      if (!entry) {
        entry = {
          id: msgId,
          kind: "assistant",
          text: "",
          tools: [],
          model,
          timestamp,
        };
        assistantByMsgId.set(msgId, entry);
        entries.push(entry);
      } else if (model && !entry.model) {
        entry.model = model;
      }

      const textParts: string[] = [];
      const thinkingParts: string[] = [];

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          textParts.push(b.text);
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          thinkingParts.push(b.thinking);
        } else if (b.type === "tool_use") {
          const toolId = typeof b.id === "string" ? b.id : `${msgId}-tool-${entry.tools.length}`;
          const name = typeof b.name === "string" ? b.name : "Tool";

          if (name === "AskUserQuestion") {
            const ask = parseAskToolInput(toolId, "claude", b.input);
            if (ask) {
              openAsks.set(toolId, ask);
              continue;
            }
          }

          if (!toolById.has(toolId)) {
            const built = buildToolStep(toolId, name, b.input);
            toolById.set(toolId, built);
            details[toolId] = built.detail;
            entry.tools.push(built.item);
          }
        }
      }

      if (textParts.length > 0) {
        const joined = textParts.join("\n").trim();
        if (!entry.text) {
          entry.text = joined;
        } else if (!entry.text.includes(joined)) {
          entry.text = `${entry.text}\n\n${joined}`;
        }
      }

      if (thinkingParts.length > 0) {
        const joined = truncate(thinkingParts.join("\n").trim(), 2000);
        entry.thinking = entry.thinking ? truncate(`${entry.thinking}\n${joined}`, 2000) : joined;
      }
      continue;
    }

    if (type === "system" && obj.subtype === "compact_boundary") {
      entries.push({
        id: uuid,
        kind: "system",
        text: "上下文已压缩",
        timestamp,
      });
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
