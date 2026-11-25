export type AgentState =
  | "working"
  | "blocked"
  | "idle"
  | "done"
  | "error"
  | "unknown";

export type StateSource = "osc7501" | "heuristic";

export type CliHint = "claude" | "pi" | "codex" | "generic";

export interface ForegroundProcess {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export interface CellStyle {
  fgMode: "default" | "palette" | "rgb";
  fg: number;
  bgMode: "default" | "palette" | "rgb";
  bg: number;
  inverse: boolean;
  bold: boolean;
  dim: boolean;
  underline: boolean;
}

export interface GridCell {
  ch: string;
  width: number;
  style: CellStyle;
}

export interface GridRow {
  y: number;
  text: string;
  trimmed: string;
  hasInverse: boolean;
  hasHighlightBg: boolean;
  hasBold: boolean;
  cells: GridCell[];
}

export interface CursorState {
  x: number;
  y: number;
  visible: boolean;
}

export interface ScreenGrid {
  cols: number;
  rows: number;
  cursor: CursorState;
  altScreen: boolean;
  lines: GridRow[];
  capturedAtMs: number;
}

export interface ChoiceOption {
  index: number;
  label: string;
  description?: string;
  shortcutKey?: string;
  selected: boolean;
  rowIndex: number;
}

export interface ChoiceInteraction {
  kind: "choice";
  cli: CliHint;
  ruleId: string;
  confidence: number;
  snapshotHash: string;
  /** Lightweight hint for UI styling (e.g. amber for permission vs blue for question). */
  intent?: "permission" | "question" | "trust" | "general";
  title?: string;
  contextLines: string[];
  options: ChoiceOption[];
  activeIndex: number;
  /** Whether pressing shortcutKey submits directly without Enter (e.g. Claude Code numbered menus). */
  directShortcut: boolean;
}

export interface TextInputInteraction {
  kind: "text_input";
  cli: CliHint;
  ruleId: string;
  confidence: number;
  snapshotHash: string;
  prompt?: string;
  placeholder?: string;
  contextLines: string[];
  inputRowIndex: number;
  isIdlePrompt: boolean;
}

export interface ConfirmInteraction {
  kind: "confirm";
  cli: CliHint;
  ruleId: string;
  confidence: number;
  snapshotHash: string;
  question: string;
  contextLines: string[];
  yesKey: string;
  noKey: string;
  defaultYes?: boolean;
}

export interface FallbackInteraction {
  kind: "fallback";
  cli: CliHint;
  ruleId: string;
  confidence: number;
  snapshotHash: string;
  reason: string;
  bottomLines: string[];
}

export interface TerminalOnlyInteraction {
  kind: "terminal_only";
  cli: CliHint;
  ruleId: "gate.unsupported_foreground";
  confidence: number;
  snapshotHash: string;
  reason: string;
  foreground: ForegroundProcess | null;
}

export type ExtractedInteraction =
  | ChoiceInteraction
  | TextInputInteraction
  | ConfirmInteraction
  | FallbackInteraction
  | TerminalOnlyInteraction;

export interface OscStatusRecord {
  state: string;
  kind?: string;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}

export interface TerminalMeta {
  /** Parsed permission/execution mode badge when visible (e.g. manual, auto, accept_edits, plan). */
  permissionMode?: "manual" | "auto" | "accept_edits" | "plan";
  /** Parsed model display string when visible (e.g. "Sonnet 4.6" or "claude-opus-4-7"). */
  model?: string;
  /** Parsed thinking/effort level when visible (e.g. "medium", "high"). */
  thinkingLevel?: string;
  /** Parsed context window usage when visible (e.g. "0.0%/1.0M"). */
  contextUsage?: string;
}

export interface TerminalSnapshot {
  address: string;
  name?: string;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  live: boolean;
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

export interface GitFileStat {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface GitDiffSnapshot {
  isGitRepo: boolean;
  branch?: string;
  files: GitFileStat[];
  diff: string;
  capturedAtMs: number;
}

export interface CapturedFixture {
  id: string;
  label: string;
  cliHint: CliHint;
  terminalAddress: string;
  oscStatus: OscStatusRecord | null;
  capturedAtMs: number;
  grid: ScreenGrid;
  extracted: ExtractedInteraction;
}

export type ActionRequest =
  | {
      type: "select_option";
      optionIndex: number;
      expectedHash: string;
      preferShortcut?: boolean;
    }
  | {
      type: "send_text";
      text: string;
      expectedHash?: string;
      force?: boolean;
    }
  | {
      type: "confirm";
      accepted: boolean;
      expectedHash: string;
    }
  | {
      type: "keys";
      keys: string[];
    }
  | {
      type: "interrupt";
    };

export interface ActionResult {
  ok: boolean;
  sentKeys?: string[];
  error?: string;
  code?: "stale_snapshot" | "invalid_action" | "herdr_error";
  currentHash?: string;
}

export type ServerWsMessage =
  | {
      type: "hello";
      mode: "mock" | "herdr";
      socketPath: string;
      fixedSize: { cols: number; rows: number };
      terminals: TerminalSnapshot[];
    }
  | {
      type: "terminal_update";
      terminal: TerminalSnapshot;
    }
  | {
      type: "terminal_removed";
      address: string;
    }
  | {
      type: "vt_chunk";
      address: string;
      /** Base64-encoded raw VT stream bytes for live terminal rendering */
      dataBase64: string;
      /** True when this chunk is a full repaint/reset */
      reset?: boolean;
    };
