import type {
  CliHint,
  ExtractedInteraction,
  FallbackInteraction,
  ForegroundProcess,
  ScreenGrid,
  TerminalMeta,
  TerminalOnlyInteraction,
} from "@argali/protocol";
import { computeBottomSnapshotHash, computeVisibleScreenHash } from "./hash.js";
import {
  extractReaderLines,
  getNonEmptyBottomRows,
  looksLikeWorkingGeneric,
  tryExtractConfirm,
  tryExtractHighlightedChoice,
  tryExtractNumberedChoice,
  tryExtractPromptTextInput,
} from "./primitives.js";
import { claudeAdapter } from "./adapters/claude.js";
import { piAdapter } from "./adapters/pi.js";
import { codexAdapter } from "./adapters/codex.js";
import { agyAdapter } from "./adapters/agy.js";
import type { AdapterDetectContext, CliParserAdapter } from "./adapters/types.js";

export { computeBottomSnapshotHash, computeVisibleScreenHash, extractReaderLines };
export {
  encodeClaudeProjectDir,
  encodePiSessionDir,
  parseAgyJsonl,
  parseClaudeJsonl,
  parseCodexJsonl,
  parsePiJsonl,
  parseTranscriptJsonl,
  parseTranscriptWithDetails,
  type ParseTranscriptOptions,
  type ParsedTranscriptResult,
} from "./transcript/index.js";
export { claudeAdapter, piAdapter, codexAdapter, agyAdapter };
export type { AdapterDetectContext, AdapterExtractContext, CliParserAdapter } from "./adapters/types.js";

const NON_AGENT_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "nu",
  "dash",
  "vim",
  "nvim",
  "vi",
  "nano",
  "less",
  "more",
  "man",
  "htop",
  "top",
  "ssh",
]);

export interface ExtractOptions {
  cliHint?: CliHint;
  bottomWindowRows?: number;
  foreground?: ForegroundProcess | null;
  oscApp?: string;
  /** Whitelist of CLI types allowed for structured parsing; anything outside returns terminal_only. */
  supportedClis?: CliHint[];
}

/**
 * Pluggable registry of per-CLI parser adapters (Claude Code, Pi, Codex, ...).
 */
export class ParserRegistry {
  private adapters = new Map<Exclude<CliHint, "generic">, CliParserAdapter>();

  constructor(initial: CliParserAdapter[] = []) {
    for (const adapter of initial) {
      this.register(adapter);
    }
  }

  register(adapter: CliParserAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: CliHint): CliParserAdapter | undefined {
    if (id === "generic") return undefined;
    return this.adapters.get(id);
  }

  list(): CliParserAdapter[] {
    return [...this.adapters.values()];
  }

  detectCli(ctx: AdapterDetectContext): CliHint {
    // Explicit non-agent foreground processes (shell, editor, pager, etc.) always resolve to generic
    // so the allowlist gate safely puts them in terminal_only mode.
    if (ctx.foreground) {
      const fgBin = (ctx.foreground.name || ctx.foreground.argv[0] || "")
        .split("/")
        .pop()
        ?.toLowerCase();
      if (fgBin && NON_AGENT_BINARIES.has(fgBin)) {
        return "generic";
      }
    }

    let bestId: CliHint = "generic";
    let bestScore = 0;
    for (const adapter of this.adapters.values()) {
      const score = adapter.matchScore(ctx);
      if (score > bestScore) {
        bestScore = score;
        bestId = adapter.id;
      }
    }
    return bestId;
  }

  extract(grid: ScreenGrid, options: ExtractOptions = {}): ExtractedInteraction {
    const cli =
      options.cliHint ??
      this.detectCli({
        argv: [],
        foreground: options.foreground,
        oscApp: options.oscApp,
        grid,
      });
    const windowRows = options.bottomWindowRows ?? 25;
    const snapshotHash = computeBottomSnapshotHash(grid, windowRows);

    if (options.supportedClis && !options.supportedClis.includes(cli)) {
      const fgName = options.foreground?.name || options.foreground?.argv[0] || cli;
      const termOnly: TerminalOnlyInteraction = {
        kind: "terminal_only",
        cli,
        ruleId: "gate.unsupported_foreground",
        confidence: 1,
        snapshotHash,
        reason: `Foreground program "${fgName}" is outside supported parsers (${options.supportedClis.join(", ")}); terminal-only mode active.`,
        foreground: options.foreground ?? null,
      };
      return termOnly;
    }

    const adapter = this.get(cli);
    if (adapter) {
      const hit = adapter.extract({ grid, windowRows, snapshotHash });
      if (hit) return hit;
    } else {
      // Generic fallback extraction when supportedClis does not block generic.
      const numbered = tryExtractNumberedChoice(grid, cli, windowRows, snapshotHash);
      if (numbered) return numbered;
      const highlighted = tryExtractHighlightedChoice(grid, cli, windowRows, snapshotHash);
      if (highlighted) return highlighted;
      const confirm = tryExtractConfirm(grid, cli, windowRows, snapshotHash);
      if (confirm) return confirm;
      const input = tryExtractPromptTextInput(grid, cli, windowRows, snapshotHash);
      if (input) return input;
    }

    const bottomLines = getNonEmptyBottomRows(grid, 16).map((r) => r.text);
    const fallback: FallbackInteraction = {
      kind: "fallback",
      cli,
      ruleId: "fallback.unmatched",
      confidence: 0,
      snapshotHash,
      reason: "No structured bottom interaction detected",
      bottomLines,
    };
    return fallback;
  }

  extractMeta(grid: ScreenGrid, cli: CliHint): TerminalMeta | undefined {
    return this.get(cli)?.extractMeta?.(grid);
  }

  looksLikeWorking(grid: ScreenGrid, cli: CliHint): boolean {
    const adapter = this.get(cli);
    if (adapter?.looksLikeWorking) {
      return adapter.looksLikeWorking(grid);
    }
    return looksLikeWorkingGeneric(grid);
  }
}

export const defaultParserRegistry = new ParserRegistry([
  claudeAdapter,
  piAdapter,
  codexAdapter,
  agyAdapter,
]);

export function detectCliHint(
  argv: string[],
  grid?: ScreenGrid,
  foreground?: ForegroundProcess | null,
  oscApp?: string,
): CliHint {
  return defaultParserRegistry.detectCli({ argv, grid, foreground, oscApp });
}

export function extractInteraction(
  grid: ScreenGrid,
  options: ExtractOptions = {},
): ExtractedInteraction {
  return defaultParserRegistry.extract(grid, options);
}

export function extractTerminalMeta(grid: ScreenGrid, cli: CliHint = "claude"): TerminalMeta | undefined {
  return defaultParserRegistry.extractMeta(grid, cli);
}

export function looksLikeWorking(grid: ScreenGrid, cli: CliHint = "generic"): boolean {
  return defaultParserRegistry.looksLikeWorking(grid, cli);
}
