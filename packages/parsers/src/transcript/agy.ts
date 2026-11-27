import type {
  TranscriptAsk,
  TranscriptEntry,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import { buildToolStep, parseAskToolInput, truncate } from "./shared.js";

const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const WRAPPER_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/g;
const SYSTEM_NOTE_RE = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/;
const TIME_LINE_RE = /^(?:Created|Completed) At: [^\n]*\n?/gm;
const EXIT_CODE_RE = /Command exited with code (\d+)/;
const EDIT_LINE_RE = /starting at line \d+ \(\+(\d+)\/-(\d+) lines\)/;

interface AgyRawCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface AgyRawStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: AgyRawCall[];
  error?: string;
}

/**
 * Antigravity's short transcript.jsonl often encodes each argument value as a JSON string
 * inside `args`; decode JSON strings cleanly into native values.
 */
function decodeAgyArgs(rawArgs: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        trimmed === "true" ||
        trimmed === "false" ||
        /^-?\d+(?:\.\d+)?$/.test(trimmed)
      ) {
        try {
          out[k] = JSON.parse(trimmed);
          continue;
        } catch {
          // keep literal string
        }
      }
    }
    out[k] = v;
  }
  return out;
}

function extractAgyUserText(content: string): string {
  const m = content.match(USER_REQUEST_RE);
  if (m) return m[1].trim();
  return content.replace(SYSTEM_NOTE_RE, "").replace(WRAPPER_RE, "").trim();
}

function cleanAgyResult(content: string): string {
  return content.replace(TIME_LINE_RE, "").trim();
}

export interface ParsedTranscriptResult {
  sessionId?: string;
  entries: TranscriptEntry[];
  details: Record<string, TranscriptStepDetail>;
  activeAsk: TranscriptAsk | null;
}

/**
 * Pure parser for Antigravity CLI (`agy`) `.system_generated/logs/transcript.jsonl` files.
 * Follows agy's step model:
 *  - `USER_INPUT`: user prompt wrapped in `<USER_REQUEST>`
 *  - `PLANNER_RESPONSE`: assistant thinking, reply text, and ordered `tool_calls`
 *  - Subsequent `source === "MODEL"` steps: FIFO results matching pending tool calls
 *  - Unresolved `ask_question` calls surface as `activeAsk`
 */
export function parseAgyJsonl(raw: string, sessionId?: string): ParsedTranscriptResult {
  const entries: TranscriptEntry[] = [];
  const details: Record<string, TranscriptStepDetail> = {};

  interface PendingCall {
    id: string;
    name: string;
    item?: TranscriptToolItem;
    detail?: TranscriptStepDetail;
    ask?: TranscriptAsk;
  }

  let currentAssistant: Extract<TranscriptEntry, { kind: "assistant" }> | null = null;
  let pendingCalls: PendingCall[] = [];
  let activeAsk: TranscriptAsk | null = null;

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    let step: AgyRawStep;
    try {
      step = JSON.parse(line) as AgyRawStep;
    } catch {
      continue;
    }

    const stepId = typeof step.step_index === "number" ? String(step.step_index) : `agy-${i}`;
    const timestamp = typeof step.created_at === "string" ? step.created_at : undefined;

    if (step.type === "USER_INPUT") {
      const text = extractAgyUserText(step.content ?? "");
      if (!text || /^\[plan review\]/i.test(text)) continue;

      // New user prompt closes any previous unresolved ask/pending calls.
      pendingCalls = [];
      activeAsk = null;
      currentAssistant = null;

      entries.push({
        id: stepId,
        kind: "user",
        text,
        timestamp,
      });
      continue;
    }

    if (step.type === "SYSTEM_MESSAGE") {
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      const content = (step.content ?? "").trim();
      const thinking = (step.thinking ?? "").trim();
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];

      if (!content && !thinking && calls.length === 0) continue;

      if (!currentAssistant) {
        currentAssistant = {
          id: `agy-a-${stepId}`,
          kind: "assistant",
          text: "",
          tools: [],
          timestamp,
        };
        entries.push(currentAssistant);
      }

      if (thinking) {
        currentAssistant.thinking = currentAssistant.thinking
          ? truncate(`${currentAssistant.thinking}\n\n${thinking}`, 2400)
          : truncate(thinking, 2400);
      }

      if (content) {
        currentAssistant.text = currentAssistant.text
          ? `${currentAssistant.text}\n\n${content}`
          : content;
      }

      for (let ci = 0; ci < calls.length; ci++) {
        const c = calls[ci];
        const callId = `${stepId}.${ci}`;
        const name = typeof c.name === "string" ? c.name : "tool";
        const decodedArgs = decodeAgyArgs(c.args);

        if (name === "ask_question") {
          const ask = parseAskToolInput(callId, "agy", decodedArgs);
          if (ask) {
            pendingCalls.push({ id: callId, name, ask });
            activeAsk = ask;
            continue;
          }
        }

        const { item, detail } = buildToolStep(callId, name, decodedArgs);
        currentAssistant.tools.push(item);
        details[callId] = detail;
        pendingCalls.push({ id: callId, name, item, detail });
      }
      continue;
    }

    // Tool result step: matches the earliest pending call in FIFO order.
    if (step.source === "MODEL" && pendingCalls.length > 0) {
      const pending = pendingCalls.shift()!;
      const cleanedOut = cleanAgyResult(step.content ?? "");
      let failed =
        step.status === "ERROR" ||
        step.status === "INVALID" ||
        step.status === "CANCELED" ||
        step.status === "CANCELLED";

      if (pending.name === "run_command") {
        const exitMatch = cleanedOut.match(EXIT_CODE_RE);
        if (exitMatch && exitMatch[1] !== "0") {
          failed = true;
        }
      }

      if (pending.ask) {
        if (activeAsk?.id === pending.id) {
          activeAsk = null;
        }
        continue;
      }

      if (pending.item && pending.detail) {
        pending.item.status = failed ? "error" : "done";
        pending.detail.status = pending.item.status;

        if (cleanedOut) {
          pending.detail.output = truncate(cleanedOut, 6000);
          pending.item.hasDetail = true;
        }

        if (pending.item.kind === "edit" && !failed) {
          const editMatch = cleanedOut.match(EDIT_LINE_RE);
          if (editMatch) {
            pending.item.added = Number(editMatch[1]);
            pending.item.deleted = Number(editMatch[2]);
            pending.detail.added = pending.item.added;
            pending.detail.deleted = pending.item.deleted;
          }
        }
      }
    }
  }

  return {
    sessionId,
    entries,
    details,
    activeAsk,
  };
}
