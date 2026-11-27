import type {
  CliHint,
  TranscriptSnapshot,
  TranscriptStepDetail,
} from "@argali/protocol";
import { encodeClaudeProjectDir, parseClaudeJsonl } from "./claude.js";
import { encodePiSessionDir, parsePiJsonl } from "./pi.js";
import { parseAgyJsonl, type ParsedTranscriptResult } from "./agy.js";
import { parseCodexJsonl } from "./codex.js";

export {
  encodeClaudeProjectDir,
  parseClaudeJsonl,
  encodePiSessionDir,
  parsePiJsonl,
  parseAgyJsonl,
  parseCodexJsonl,
  type ParsedTranscriptResult,
};

export interface ParseTranscriptOptions {
  limit?: number;
  filePath?: string;
  sessionId?: string;
  updatedAtMs?: number;
}

export function parseTranscriptWithDetails(
  cli: CliHint,
  raw: string,
  options: ParseTranscriptOptions = {},
): {
  snapshot: TranscriptSnapshot;
  details: Record<string, TranscriptStepDetail>;
} {
  let parsed: ParsedTranscriptResult;
  if (cli === "claude") {
    parsed = parseClaudeJsonl(raw);
  } else if (cli === "pi") {
    parsed = parsePiJsonl(raw);
  } else if (cli === "agy") {
    parsed = parseAgyJsonl(raw, options.sessionId);
  } else if (cli === "codex") {
    parsed = parseCodexJsonl(raw);
  } else {
    parsed = { entries: [], details: {}, activeAsk: null };
  }

  const total = parsed.entries.length;
  const limit = options.limit && options.limit > 0 ? options.limit : 120;
  const sliced = total > limit ? parsed.entries.slice(-limit) : parsed.entries;

  return {
    snapshot: {
      source: "jsonl",
      cli,
      sessionId: parsed.sessionId ?? options.sessionId,
      filePath: options.filePath,
      updatedAtMs: options.updatedAtMs ?? Date.now(),
      totalEntries: total,
      hasMore: total > sliced.length,
      entries: sliced,
      activeAsk: parsed.activeAsk,
    },
    details: parsed.details,
  };
}

/**
 * Convenience wrapper returning only the normalized TranscriptSnapshot.
 */
export function parseTranscriptJsonl(
  cli: CliHint,
  raw: string,
  options: ParseTranscriptOptions = {},
): TranscriptSnapshot {
  return parseTranscriptWithDetails(cli, raw, options).snapshot;
}
