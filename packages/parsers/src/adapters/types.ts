import type {
  CliHint,
  ExtractedInteraction,
  ForegroundProcess,
  ScreenGrid,
  TerminalMeta,
} from "@herdr-lens/protocol";

export interface AdapterDetectContext {
  argv: string[];
  foreground?: ForegroundProcess | null;
  oscApp?: string;
  grid?: ScreenGrid;
}

export interface AdapterExtractContext {
  grid: ScreenGrid;
  windowRows: number;
  snapshotHash: string;
}

/**
 * Pluggable CLI parser adapter contract.
 * Each supported CLI (Claude Code, Pi, Codex, ...) lives in its own isolated module.
 */
export interface CliParserAdapter {
  readonly id: Exclude<CliHint, "generic">;

  /**
   * Returns a match score (>0 when matched; higher wins).
   * Foreground process signals should outrank argv and screen heuristics.
   */
  matchScore(ctx: AdapterDetectContext): number;

  /** Extract a structured bottom-grid interaction, or null to fall through to shared/fallback rules. */
  extract(ctx: AdapterExtractContext): ExtractedInteraction | null;

  /** Extract optional visible metadata (model, mode, thinking, context usage) from the grid. */
  extractMeta?(grid: ScreenGrid): TerminalMeta | undefined;

  /** Optional CLI-specific check for whether the program is still actively working. */
  looksLikeWorking?(grid: ScreenGrid): boolean;
}
