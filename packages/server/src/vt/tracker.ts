import type {
  AgentState,
  CliHint,
  ExtractedInteraction,
  ForegroundProcess,
  OscStatusRecord,
  ScreenGrid,
  StateSource,
  TerminalMeta,
} from "@herdr-lens/protocol";
import {
  computeVisibleScreenHash,
  detectCliHint,
  extractInteraction,
  extractTerminalMeta,
  looksLikeWorking,
} from "@herdr-lens/parsers";

export interface TrackerStateSnapshot {
  cliHint: CliHint;
  supported: boolean;
  foreground: ForegroundProcess | null;
  state: AgentState;
  stateSource: StateSource;
  oscStatus: OscStatusRecord | null;
  stable: boolean;
  lastActivityMs: number;
  meta?: TerminalMeta;
  interaction: ExtractedInteraction;
  previewLines: string[];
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
  private lastActivityMs = Date.now();
  private stable = false;
  private settleTimer: NodeJS.Timeout | null = null;
  private lastGrid: ScreenGrid | null = null;
  private current: TrackerStateSnapshot | null = null;

  constructor(options: ScreenTrackerOptions) {
    this.argv = options.argv;
    this.settleMs = options.settleMs ?? 550;
    this.supportedClis = options.supportedClis ?? ["claude", "pi", "codex"];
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
    const hash = computeVisibleScreenHash(grid);
    const changed = hash !== this.lastScreenHash;

    if (changed) {
      this.lastScreenHash = hash;
      this.lastActivityMs = Date.now();
      this.stable = false;
      this.scheduleSettle();
    }

    return this.evaluate(grid, changed);
  }

  /** Force an immediate settled evaluation (useful in tests and manual refresh). */
  forceSettle(grid: ScreenGrid): TrackerStateSnapshot {
    this.lastGrid = grid;
    this.clearSettleTimer();
    this.stable = true;
    this.lastScreenHash = computeVisibleScreenHash(grid);
    return this.evaluate(grid, true);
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

  private evaluate(grid: ScreenGrid, emit: boolean): TrackerStateSnapshot {
    const cliHint = detectCliHint(this.argv, grid, this.foreground, this.oscStatus?.app);
    const supported = this.supportedClis.includes(cliHint);
    const interaction = extractInteraction(grid, {
      cliHint,
      foreground: this.foreground,
      supportedClis: this.supportedClis,
    });
    const { state, source } = this.deriveState(grid, interaction);

    const previewLines = grid.lines
      .filter((l) => l.trimmed.length > 0)
      .slice(-4)
      .map((l) => l.trimmed);

    const next: TrackerStateSnapshot = {
      cliHint,
      supported,
      foreground: this.foreground,
      state,
      stateSource: source,
      oscStatus: this.oscStatus,
      stable: this.stable,
      lastActivityMs: this.lastActivityMs,
      meta: supported ? extractTerminalMeta(grid, cliHint) : undefined,
      interaction,
      previewLines,
    };

    const meaningfulDiff =
      !this.current ||
      this.current.state !== next.state ||
      this.current.stable !== next.stable ||
      this.current.supported !== next.supported ||
      this.current.foreground?.pid !== next.foreground?.pid ||
      this.current.interaction.snapshotHash !== next.interaction.snapshotHash ||
      this.current.interaction.kind !== next.interaction.kind;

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
