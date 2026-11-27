export type AgentState =
  | "working"
  | "blocked"
  | "idle"
  | "done"
  | "error"
  | "unknown";

export type StateSource = "osc7501" | "heuristic";

export type CliHint = "claude" | "pi" | "codex" | "agy" | "generic";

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

export type ReaderLineKind = "text" | "user" | "tool" | "meta" | "rule";

export interface ReaderLine {
  kind: ReaderLineKind;
  text: string;
}

export type ToolStepKind = "read" | "edit" | "run" | "search" | "web" | "agent" | "other";

export interface TranscriptToolItem {
  id: string;
  kind: ToolStepKind;
  name: string;
  /** Compact one-line summary of arguments (e.g. command or file path). */
  summary: string;
  status: "running" | "done" | "error";
  /** Line diff counts for edit steps, when available. */
  added?: number;
  deleted?: number;
  /** Whether full input/output detail is available via the on-demand Detail endpoint. */
  hasDetail?: boolean;
}

export interface TranscriptStepDetail {
  id: string;
  kind: ToolStepKind;
  name: string;
  summary: string;
  status: "running" | "done" | "error";
  input?: string;
  output?: string;
  command?: string;
  filePath?: string;
  added?: number;
  deleted?: number;
  /** Unified diff lines prefixed with "+", "-", or " " for edit steps. */
  diffLines?: string[];
}

export interface TranscriptAskChoice {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface TranscriptAskQuestion {
  header?: string;
  text: string;
  multi?: boolean;
  options: TranscriptAskChoice[];
}

export interface TranscriptAsk {
  id: string;
  sourceCli: CliHint;
  questions: TranscriptAskQuestion[];
}

export type TranscriptEntry =
  | {
      id: string;
      kind: "user";
      text: string;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "assistant";
      text: string;
      thinking?: string;
      tools: TranscriptToolItem[];
      model?: string;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "system";
      text: string;
      timestamp?: string;
    };

export interface TranscriptSnapshot {
  source: "jsonl" | "none";
  cli: CliHint;
  sessionId?: string;
  filePath?: string;
  updatedAtMs: number;
  totalEntries: number;
  hasMore: boolean;
  entries: TranscriptEntry[];
  /** Unresolved structured AskUserQuestion / ask_question from the session log, if any. */
  activeAsk?: TranscriptAsk | null;
}

export interface TerminalTranscriptMeta {
  available: boolean;
  entryCount: number;
  updatedAtMs: number;
  sessionId?: string;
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
  /** Completed turn counter (from herdr-core or heuristic transitions). */
  turn: number;
  /** Epoch ms when the terminal's state last changed (used for unread tracking). */
  statusChangedMs: number;
  stable: boolean;
  lastActivityMs: number;
  meta?: TerminalMeta;
  interaction: ExtractedInteraction;
  previewLines: string[];
  /** Server-parsed semantic terminal lines for fallback reader rendering. */
  readerLines: ReaderLine[];
  /** Lightweight metadata indicating whether a structured JSONL transcript is available. */
  transcript?: TerminalTranscriptMeta;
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

export interface FolderEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  hidden: boolean;
}

export interface FolderBrowseResult {
  path: string;
  home: string;
  parent: string | null;
  isGitRepo: boolean;
  folders: FolderEntry[];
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
    }
  | {
      type: "transcript_update";
      address: string;
      transcript: TranscriptSnapshot;
    };
