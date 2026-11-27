import type {
  AgentState,
  CliHint,
  ExtractedInteraction,
  ForegroundProcess,
  OscStatusRecord,
  ReaderLine,
  ScreenGrid,
  StateSource,
  TerminalMeta,
} from "@argali/protocol";
import {
  computeVisibleScreenHash,
  detectCliHint,
  extractInteraction,
  extractReaderLines,
  extractTerminalMeta,
  looksLikeWorking,
} from "@argali/parsers";

export interface TrackerStateSnapshot {
  cliHint: CliHint;
  supported: boolean;
  foreground: ForegroundProcess | null;
  state: AgentState;
  stateSource: StateSource;
  oscStatus: OscStatusRecord | null;
  turn: number;
  statusChangedMs: number;
  stable: boolean;
  lastActivityMs: number;
  meta?: TerminalMeta;
  interaction: ExtractedInteraction;
  previewLines: string[];
  readerLines: ReaderLine[];
}

export interface ScreenTrackerOptions {
  argv: string[];
  /** Milliseconds without visual screen change before considering the screen settled. */
  settleMs?: number;
  /** Whitelist of CLI types allowed for interaction parsing. Others render terminal_only. */
  supportedClis?: CliHint[];
  onUpdate?: (snapshot: TrackerStateSnapshot) => void;
}

/**
 * Dual-track state tracker inspired by coder/agentapi's ScreenStabilizer + herdr-core OSC 7501:
 *  - Track 1 (authoritative): OSC 7501 status when reported by the program.
 *  - Track 2 (fallback): Visual screen stabilization + bottom-grid interaction extraction.
 */
export class ScreenTracker {
  private readonly argv: string[];
  private readonly settleMs: number;
  private readonly supportedClis: CliHint[];
  private readonly onUpdate?: (snapshot: TrackerStateSnapshot) => void;

  private oscStatus: OscStatusRecord | null = null;
  private foreground: ForegroundProcess | null = null;
  private lastScreenHash = "";
  private lastStabilityKey = "";
  private lastActivityMs = Date.now();
  private statusChangedMs = Date.now();
  private localTurn = 0;
  private lastDerivedState: AgentState = "unknown";
  private stable = false;
  private settleTimer: NodeJS.Timeout | null = null;
  private lastGrid: ScreenGrid | null = null;
  private current: TrackerStateSnapshot | null = null;

  constructor(options: ScreenTrackerOptions) {
    this.argv = options.argv;
    this.settleMs = options.settleMs ?? 550;
    this.supportedClis = options.supportedClis ?? ["claude", "pi", "agy", "codex"];
    this.onUpdate = options.onUpdate;
  }

  setOscStatus(status: OscStatusRecord | null): void {
    this.oscStatus = status;
    if (this.lastGrid) {
      this.evaluate(this.lastGrid, true);
    }
  }

  setForeground(foreground: ForegroundProcess | null): void {
    this.foreground = foreground;
    if (this.lastGrid) {
      this.evaluate(this.lastGrid, true);
    }
  }

  onGridFrame(grid: ScreenGrid): TrackerStateSnapshot {
    this.lastGrid = grid;
    const extracted = this.extractCurrent(grid);
    const screenHash = computeVisibleScreenHash(grid);
    const stabilityKey = computeStabilityKey(grid, extracted.interaction);
    const screenChanged = screenHash !== this.lastScreenHash;
    const stabilityChanged = stabilityKey !== this.lastStabilityKey;

    if (screenChanged) {
      this.lastScreenHash = screenHash;
    }

    if (stabilityChanged) {
      this.lastStabilityKey = stabilityKey;
      this.lastActivityMs = Date.now();
      this.stable = false;
      this.scheduleSettle();
    }

    return this.evaluate(grid, screenChanged || stabilityChanged, extracted);
  }

  /** Force an immediate settled evaluation (useful in tests and manual refresh). */
  forceSettle(grid: ScreenGrid): TrackerStateSnapshot {
    this.lastGrid = grid;
    this.clearSettleTimer();
    this.stable = true;
    const extracted = this.extractCurrent(grid);
    this.lastScreenHash = computeVisibleScreenHash(grid);
    this.lastStabilityKey = computeStabilityKey(grid, extracted.interaction);
    return this.evaluate(grid, true, extracted);
  }

  getSnapshot(): TrackerStateSnapshot | null {
    return this.current;
  }

  dispose(): void {
    this.clearSettleTimer();
  }

  private scheduleSettle(): void {
    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.stable = true;
      if (this.lastGrid) {
        this.evaluate(this.lastGrid, true);
      }
    }, this.settleMs);
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private extractCurrent(grid: ScreenGrid): {
    cliHint: CliHint;
    supported: boolean;
    interaction: ExtractedInteraction;
  } {
    const cliHint = detectCliHint(this.argv, grid, this.foreground, this.oscStatus?.app);
    const supported = this.supportedClis.includes(cliHint);
    const interaction = extractInteraction(grid, {
      cliHint,
      foreground: this.foreground,
      supportedClis: this.supportedClis,
    });
    return { cliHint, supported, interaction };
  }

  private evaluate(
    grid: ScreenGrid,
    emit: boolean,
    extracted = this.extractCurrent(grid),
  ): TrackerStateSnapshot {
    const { cliHint, supported, interaction } = extracted;
    const { state, source } = this.deriveState(grid, interaction);
    if (state !== this.lastDerivedState) {
      if (this.lastDerivedState === "working" && (state === "done" || state === "idle")) {
        this.localTurn += 1;
      }
      this.lastDerivedState = state;
      this.statusChangedMs = Date.now();
    }

    const previewLines = grid.lines
      .filter((l) => l.trimmed.length > 0)
      .slice(-4)
      .map((l) => l.trimmed);
    const readerLines = extractReaderLines(grid, 45);

    const next: TrackerStateSnapshot = {
      cliHint,
      supported,
      foreground: this.foreground,
      state,
      stateSource: source,
      oscStatus: this.oscStatus,
      turn: this.localTurn,
      statusChangedMs: this.statusChangedMs,
      stable: this.stable,
      lastActivityMs: this.lastActivityMs,
      meta: supported ? extractTerminalMeta(grid, cliHint) : undefined,
      interaction,
      previewLines,
      readerLines,
    };

    const meaningfulDiff =
      !this.current ||
      this.current.state !== next.state ||
      this.current.stable !== next.stable ||
      this.current.supported !== next.supported ||
      this.current.foreground?.pid !== next.foreground?.pid ||
      this.current.interaction.snapshotHash !== next.interaction.snapshotHash ||
      this.current.interaction.kind !== next.interaction.kind ||
      this.current.readerLines.length !== next.readerLines.length ||
      this.current.readerLines[this.current.readerLines.length - 1] !==
        next.readerLines[next.readerLines.length - 1];

    this.current = next;
    if (emit && meaningfulDiff) {
      this.onUpdate?.(next);
    }
    return next;
  }

  private deriveState(
    grid: ScreenGrid,
    interaction: ExtractedInteraction,
  ): { state: AgentState; source: StateSource } {
    if (interaction.kind === "terminal_only") {
      return { state: "unknown", source: "heuristic" };
    }

    if (this.oscStatus?.state) {
      const normalized = normalizeOscState(this.oscStatus.state);
      if (normalized !== "unknown") {
        return { state: normalized, source: "osc7501" };
      }
    }

    // Heuristic track when the program does not speak OSC 7501:
    if (interaction.kind === "choice" || interaction.kind === "confirm") {
      return { state: "blocked", source: "heuristic" };
    }

    if (looksLikeWorking(grid, interaction.cli) || !this.stable) {
      return { state: "working", source: "heuristic" };
    }

    if (interaction.kind === "text_input") {
      return {
        state: interaction.isIdlePrompt ? "idle" : "blocked",
        source: "heuristic",
      };
    }

    return { state: "idle", source: "heuristic" };
  }
}

function computeStabilityKey(grid: ScreenGrid, interaction: ExtractedInteraction): string {
  // While blocked on a structured choice or confirm prompt, upper-screen animations
  // (e.g. Claude Code's blinking tool-call bullet `●` / ` `) must not starve settling.
  if (interaction.kind === "choice") {
    return JSON.stringify([
      "choice",
      interaction.cli,
      interaction.ruleId,
      interaction.intent ?? "",
      interaction.title ?? "",
      interaction.contextLines,
      interaction.activeIndex,
      interaction.directShortcut,
      interaction.options.map((o) => [
        o.index,
        o.rowIndex,
        o.shortcutKey ?? "",
        o.selected,
        o.label,
        o.description ?? "",
      ]),
    ]);
  }
  if (interaction.kind === "confirm") {
    return JSON.stringify([
      "confirm",
      interaction.cli,
      interaction.ruleId,
      interaction.question,
      interaction.contextLines,
      interaction.yesKey,
      interaction.noKey,
      interaction.defaultYes,
    ]);
  }
  return `screen:${computeVisibleScreenHash(grid)}`;
}

function normalizeOscState(raw: string): AgentState {
  switch (raw.toLowerCase()) {
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "idle":
      return "idle";
    case "done":
      return "done";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}
