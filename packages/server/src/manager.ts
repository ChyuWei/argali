import { EventEmitter } from "node:events";
import type {
  ActionRequest,
  ActionResult,
  CapturedFixture,
  CliHint,
  ForegroundProcess,
  GitDiffSnapshot,
  OscStatusRecord,
  ScreenGrid,
  TerminalSnapshot,
  TranscriptSnapshot,
  TranscriptStepDetail,
} from "@argali/protocol";
import {
  HerdrClient,
  type AttachStreamHandle,
  type HerdrEventMessage,
  type HerdrTerminalRecord,
} from "./herdr/client.js";
import { HeadlessVtGrid } from "./vt/grid.js";
import { ScreenTracker } from "./vt/tracker.js";
import { FixtureStore } from "./fixtures/store.js";
import { readGitDiffSnapshot } from "./git/diff.js";
import { TranscriptReader } from "./transcript/reader.js";

interface ManagedTerminal {
  record: HerdrTerminalRecord;
  vt: HeadlessVtGrid;
  tracker: ScreenTracker;
  attach: AttachStreamHandle | null;
  writeChain: Promise<void>;
  /** Rolling recent VT bytes so late-joining UI clients immediately see the current screen */
  recentChunks: Buffer[];
  recentBytes: number;
}

const MAX_RECENT_VT_BYTES = 128 * 1024;

function transcriptFingerprint(snap: TranscriptSnapshot): string {
  if (snap.source !== "jsonl") return "none";
  const last = snap.entries[snap.entries.length - 1];
  const lastSig = last
    ? `${last.id}:${last.kind}:${last.text.length}:${
        last.kind === "assistant" ? last.tools.map((t) => `${t.id}=${t.status}`).join(",") : ""
      }`
    : "";
  return `jsonl|${snap.cli}|${snap.filePath ?? ""}|${snap.sessionId ?? ""}|${snap.updatedAtMs}|${snap.totalEntries}|${snap.activeAsk?.id ?? ""}|${lastSig}`;
}

export interface LensManagerOptions {
  socketPath: string;
  mode: "mock" | "herdr";
  fixedCols?: number;
  fixedRows?: number;
  fixtureDir: string;
  settleMs?: number;
  /** Whitelist of CLI types allowed for structured extraction (default: ["claude", "pi", "agy", "codex"]). */
  supportedClis?: CliHint[];
  /** Optional injected TranscriptReader (e.g. for isolated tests). */
  transcriptReader?: TranscriptReader;
  /** Transcript stat polling interval in milliseconds (default: 1500). */
  transcriptPollMs?: number;
}

/**
 * Orchestrates herdr-core connection, fixed-size headless VT emulation,
 * bottom-grid extraction, optimistic-locked key injection, and fixture capture.
 */
export class LensManager extends EventEmitter {
  readonly mode: "mock" | "herdr";
  readonly socketPath: string;
  readonly fixedSize: { cols: number; rows: number };
  readonly fixtures: FixtureStore;

  private client: HerdrClient;
  private terminals = new Map<string, ManagedTerminal>();
  private publishedTranscripts = new Map<string, string>();
  private unsubscribeEvents: (() => void) | null = null;
  private transcriptTimer: NodeJS.Timeout | null = null;
  private readonly transcriptReader: TranscriptReader;
  private readonly transcriptPollMs: number;
  private readonly settleMs: number;
  private readonly supportedClis: CliHint[];

  constructor(options: LensManagerOptions) {
    super();
    this.mode = options.mode;
    this.socketPath = options.socketPath;
    this.fixedSize = {
      cols: options.fixedCols ?? 200,
      rows: options.fixedRows ?? 120,
    };
    this.settleMs = options.settleMs ?? 550;
    this.supportedClis = options.supportedClis ?? ["claude", "pi", "agy", "codex"];
    this.transcriptReader = options.transcriptReader ?? new TranscriptReader();
    this.transcriptPollMs = options.transcriptPollMs ?? 1500;
    this.fixtures = new FixtureStore(options.fixtureDir);
    this.client = new HerdrClient(this.socketPath);
  }

  async start(): Promise<void> {
    await this.client.connect();

    const sub = await this.client.subscribeEvents(
      (ev) => this.handleHerdrEvent(ev),
      (terminals) => {
        for (const rec of terminals) {
          void this.ensureManaged(rec);
        }
      },
    );
    this.unsubscribeEvents = sub.unsubscribe;

    for (const rec of sub.terminals) {
      if (rec.state === "live") {
        await this.ensureManaged(rec);
      }
    }

    // Lightly poll JSONL file stats (no re-parse unless size/mtime changes).
    this.transcriptTimer = setInterval(() => {
      void this.pollTranscripts();
    }, this.transcriptPollMs);
    this.transcriptTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.transcriptTimer) {
      clearInterval(this.transcriptTimer);
      this.transcriptTimer = null;
    }
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    for (const managed of this.terminals.values()) {
      managed.attach?.detach();
      managed.tracker.dispose();
      managed.vt.dispose();
      this.transcriptReader.clear(managed.record.address);
    }
    this.terminals.clear();
    this.publishedTranscripts.clear();
    this.client.close();
  }

  listSnapshots(): TerminalSnapshot[] {
    return [...this.terminals.values()].map((m) => this.buildSnapshot(m));
  }

  getSnapshot(address: string): TerminalSnapshot | null {
    const managed = this.terminals.get(address);
    return managed ? this.buildSnapshot(managed) : null;
  }

  getGrid(address: string): ScreenGrid | null {
    const managed = this.terminals.get(address);
    return managed ? managed.vt.snapshot() : null;
  }

  getReplayBuffer(address: string): Buffer {
    const managed = this.terminals.get(address);
    if (!managed || managed.recentChunks.length === 0) return Buffer.alloc(0);
    return Buffer.concat(managed.recentChunks);
  }

  async spawnTerminal(params: {
    argv?: string[];
    line?: string;
    cwd?: string;
    name?: string;
  }): Promise<TerminalSnapshot> {
    const rec = await this.client.runTerminal({
      argv: params.argv,
      line: params.line,
      cwd: params.cwd ?? process.cwd(),
      name: params.name,
      size: this.fixedSize,
    });
    const managed = await this.ensureManaged(rec);
    return this.buildSnapshot(managed);
  }

  async killTerminal(address: string): Promise<void> {
    await this.client.killTerminal(address);
  }

  /**
   * Perform a structured GUI interaction with snapshotHash optimistic locking.
   */
  async performAction(address: string, action: ActionRequest): Promise<ActionResult> {
    const managed = this.terminals.get(address);
    if (!managed) {
      return { ok: false, error: `Unknown terminal ${address}`, code: "invalid_action" };
    }

    // Ensure pending VT writes are flushed before evaluating hash.
    await managed.writeChain;
    const grid = managed.vt.snapshot();
    const trackerSnap = managed.tracker.onGridFrame(grid);
    const currentHash = trackerSnap.interaction.snapshotHash;

    try {
      if (action.type === "interrupt") {
        await this.client.interrupt(address);
        return { ok: true, sentKeys: ["interrupt"] };
      }

      if (action.type === "keys") {
        if (action.keys.length === 0) {
          return { ok: false, error: "Empty key list", code: "invalid_action" };
        }
        await this.client.sendKeys(address, action.keys);
        return { ok: true, sentKeys: action.keys };
      }

      if (action.type === "send_text") {
        if (action.expectedHash && action.expectedHash !== currentHash) {
          return {
            ok: false,
            error: "Terminal screen changed before text was sent",
            code: "stale_snapshot",
            currentHash,
          };
        }
        // Guard from agentapi: bracketed paste starts with ESC (\x1b), which cancels
        // active choice menus (e.g. Claude Code permission prompts) instead of typing.
        if (trackerSnap.interaction.kind === "choice" && !action.force) {
          return {
            ok: false,
            error: "Refused to paste text while a choice menu is open (bracketed paste ESC would cancel it)",
            code: "invalid_action",
            currentHash,
          };
        }
        await this.client.sendText(address, action.text, { force: action.force ?? false });
        return { ok: true };
      }

      if (action.type === "confirm") {
        if (action.expectedHash !== currentHash) {
          return {
            ok: false,
            error: "Prompt changed before confirmation was sent",
            code: "stale_snapshot",
            currentHash,
          };
        }
        const interaction = trackerSnap.interaction;
        const key =
          interaction.kind === "confirm"
            ? action.accepted
              ? interaction.yesKey
              : interaction.noKey
            : action.accepted
              ? "y"
              : "n";
        const keys = key === "enter" || key === "esc" ? [key] : [key, "enter"];
        await this.client.sendKeys(address, keys);
        return { ok: true, sentKeys: keys };
      }

      if (action.type === "select_option") {
        if (action.expectedHash !== currentHash) {
          return {
            ok: false,
            error: "Menu changed before selection was applied; refreshed card",
            code: "stale_snapshot",
            currentHash,
          };
        }
        const interaction = trackerSnap.interaction;
        if (interaction.kind !== "choice") {
          return {
            ok: false,
            error: `Terminal is no longer showing a choice menu (current: ${interaction.kind})`,
            code: "stale_snapshot",
            currentHash,
          };
        }
        const option = interaction.options[action.optionIndex];
        if (!option) {
          return {
            ok: false,
            error: `Option index ${action.optionIndex} out of bounds`,
            code: "invalid_action",
          };
        }

        const preferShortcut = action.preferShortcut ?? interaction.directShortcut;
        let keys: string[];
        if (preferShortcut && option.shortcutKey) {
          keys = [option.shortcutKey];
        } else {
          const delta = option.index - interaction.activeIndex;
          keys = [];
          if (delta > 0) {
            for (let i = 0; i < delta; i++) keys.push("down");
          } else if (delta < 0) {
            for (let i = 0; i < -delta; i++) keys.push("up");
          }
          keys.push("enter");
        }

        await this.client.sendKeys(address, keys);
        return { ok: true, sentKeys: keys };
      }

      return { ok: false, error: "Unsupported action type", code: "invalid_action" };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: "herdr_error",
      };
    }
  }

  async captureFixture(address: string, label: string): Promise<CapturedFixture> {
    const managed = this.terminals.get(address);
    if (!managed) {
      throw new Error(`Unknown terminal ${address}`);
    }
    await managed.writeChain;
    const grid = managed.vt.snapshot();
    const snap = managed.tracker.onGridFrame(grid);
    return this.fixtures.save({
      label: label || `${snap.cliHint}-${snap.interaction.kind}`,
      cliHint: snap.cliHint,
      terminalAddress: address,
      oscStatus: snap.oscStatus,
      capturedAtMs: Date.now(),
      grid,
      extracted: snap.interaction,
    });
  }

  async getGitDiff(address: string): Promise<GitDiffSnapshot> {
    const managed = this.terminals.get(address);
    const cwd = managed?.record.cwd ?? process.cwd();
    return readGitDiffSnapshot(cwd);
  }

  private emitTranscriptIfChanged(managed: ManagedTerminal, snapshot: TranscriptSnapshot): void {
    const addr = managed.record.address;
    const prevFp = this.publishedTranscripts.get(addr) ?? "none";
    const nextFp = transcriptFingerprint(snapshot);
    if (nextFp === prevFp) return;
    this.publishedTranscripts.set(addr, nextFp);
    this.emit("transcript_update", addr, snapshot);
    this.emit("terminal_update", this.buildSnapshot(managed));
  }

  async getTranscript(address: string, limit = 120): Promise<TranscriptSnapshot | null> {
    const managed = this.terminals.get(address);
    if (!managed) return null;
    const trackerSnap =
      managed.tracker.getSnapshot() ?? managed.tracker.onGridFrame(managed.vt.snapshot());
    const { snapshot, stale } = await this.transcriptReader.read(
      {
        address: managed.record.address,
        cliHint: trackerSnap.cliHint,
        cwd: managed.record.cwd ?? process.cwd(),
        argv: managed.record.argv ?? [],
        pid: managed.record.pid,
        foreground: trackerSnap.foreground,
        mode: this.mode,
      },
      limit,
    );
    if (this.terminals.get(address) !== managed) return null;
    if (!stale) {
      this.emitTranscriptIfChanged(managed, snapshot);
    }
    return snapshot;
  }

  async getTranscriptStepDetail(
    address: string,
    stepId: string,
  ): Promise<TranscriptStepDetail | null> {
    const managed = this.terminals.get(address);
    if (!managed) return null;
    const trackerSnap =
      managed.tracker.getSnapshot() ?? managed.tracker.onGridFrame(managed.vt.snapshot());
    const { detail, snapshot, stale } = await this.transcriptReader.getStepDetailWithSnapshot(
      {
        address: managed.record.address,
        cliHint: trackerSnap.cliHint,
        cwd: managed.record.cwd ?? process.cwd(),
        argv: managed.record.argv ?? [],
        pid: managed.record.pid,
        foreground: trackerSnap.foreground,
        mode: this.mode,
      },
      stepId,
    );
    if (this.terminals.get(address) !== managed) return null;
    if (!stale) {
      this.emitTranscriptIfChanged(managed, snapshot);
    }
    return detail;
  }

  private async pollTranscripts(): Promise<void> {
    for (const managed of [...this.terminals.values()]) {
      const addr = managed.record.address;
      const trackerSnap = managed.tracker.getSnapshot();
      if (!trackerSnap) continue;
      if (
        trackerSnap.cliHint !== "claude" &&
        trackerSnap.cliHint !== "pi" &&
        trackerSnap.cliHint !== "agy" &&
        trackerSnap.cliHint !== "codex"
      ) {
        continue;
      }
      try {
        const { snapshot, stale } = await this.transcriptReader.read({
          address: addr,
          cliHint: trackerSnap.cliHint,
          cwd: managed.record.cwd ?? process.cwd(),
          argv: managed.record.argv ?? [],
          pid: managed.record.pid,
          foreground: trackerSnap.foreground,
          mode: this.mode,
        });
        if (!stale && this.terminals.get(addr) === managed) {
          this.emitTranscriptIfChanged(managed, snapshot);
        }
      } catch {
        // non-fatal; next tick will retry
      }
    }
  }

  private async ensureManaged(rec: HerdrTerminalRecord): Promise<ManagedTerminal> {
    const existing = this.terminals.get(rec.address);
    if (existing) {
      existing.record = rec;
      return existing;
    }

    const cols = rec.cols > 0 ? rec.cols : this.fixedSize.cols;
    const rows = rec.rows > 0 ? rec.rows : this.fixedSize.rows;
    const vt = new HeadlessVtGrid(cols, rows);
    const tracker = new ScreenTracker({
      argv: rec.argv ?? [],
      settleMs: this.settleMs,
      supportedClis: this.supportedClis,
      onUpdate: () => {
        const m = this.terminals.get(rec.address);
        if (m) {
          this.emit("terminal_update", this.buildSnapshot(m));
        }
      },
    });
    if (rec.foreground) {
      tracker.setForeground(rec.foreground);
    }
    if (rec.status) {
      tracker.setOscStatus(rec.status);
    }

    const managed: ManagedTerminal = {
      record: rec,
      vt,
      tracker,
      attach: null,
      writeChain: Promise.resolve(),
      recentChunks: [],
      recentBytes: 0,
    };
    this.terminals.set(rec.address, managed);

    // Attach in observe=true mode to stream live VT bytes without stealing PTY size.
    const handle = await this.client.attachTerminal(
      rec.address,
      {
        cols,
        rows,
        observe: true,
        resizeNotifications: true,
        history: 200,
      },
      {
        onResize: ({ cols: nextCols, rows: nextRows }) => {
          managed.record.cols = nextCols;
          managed.record.rows = nextRows;
          managed.vt.resize(nextCols, nextRows);
          this.emit("terminal_update", this.buildSnapshot(managed));
        },
        onData: (chunk: Buffer) => {
          this.appendRecentChunk(managed, chunk);
          this.emit("vt_chunk", rec.address, chunk);
          managed.writeChain = managed.writeChain
            .then(() => managed.vt.write(chunk))
            .then(() => {
              const grid = managed.vt.snapshot();
              managed.tracker.onGridFrame(grid);
            })
            .catch(() => {
              // keep write chain alive
            });
        },
        onClose: () => {
          managed.attach = null;
        },
      },
    );
    managed.attach = handle;
    // Wait briefly for initial paint flush if queued immediately.
    await managed.writeChain;
    // Prime transcript cache asynchronously without blocking attach
    // (getTranscript itself publishes via emitTranscriptIfChanged if still live & current).
    void this.getTranscript(rec.address);
    this.emit("terminal_update", this.buildSnapshot(managed));
    return managed;
  }

  private appendRecentChunk(managed: ManagedTerminal, chunk: Buffer): void {
    managed.recentChunks.push(chunk);
    managed.recentBytes += chunk.byteLength;
    while (managed.recentBytes > MAX_RECENT_VT_BYTES && managed.recentChunks.length > 1) {
      const dropped = managed.recentChunks.shift()!;
      managed.recentBytes -= dropped.byteLength;
    }
  }

  private handleHerdrEvent(ev: HerdrEventMessage): void {
    const addr = ev.terminal;
    if (!addr) return;

    if (ev.type === "created" || ev.type === "restarted") {
      const rec = ev.data as unknown as HerdrTerminalRecord;
      if (rec && rec.address) {
        void this.ensureManaged(rec);
      }
      return;
    }

    if (ev.type === "removed" || ev.type === "finished") {
      const managed = this.terminals.get(addr);
      if (managed) {
        managed.attach?.detach();
        managed.tracker.dispose();
        managed.vt.dispose();
        this.transcriptReader.clear(addr);
        this.publishedTranscripts.delete(addr);
        this.terminals.delete(addr);
        this.emit("terminal_removed", addr);
      }
      return;
    }

    const managed = this.terminals.get(addr);
    if (!managed) return;

    if (ev.type === "status") {
      const status = (ev.data.status as OscStatusRecord | null) ?? null;
      const prevState = managed.record.status?.state?.toLowerCase();
      const nextState = status?.state?.toLowerCase();
      managed.record.status = status;
      managed.record.status_ms =
        typeof ev.data.status_ms === "number" ? ev.data.status_ms : Date.now();
      if (typeof ev.data.turn === "number") {
        managed.record.turn = ev.data.turn;
      } else if (prevState === "working" && nextState && nextState !== "working") {
        managed.record.turn = (managed.record.turn ?? 0) + 1;
      }
      managed.tracker.setOscStatus(status);
      this.emit("terminal_update", this.buildSnapshot(managed));
    } else if (ev.type === "foreground") {
      const fg =
        ev.data && typeof ev.data.pid === "number"
          ? (ev.data as unknown as ForegroundProcess)
          : null;
      managed.record.foreground = fg;
      managed.tracker.setForeground(fg);
      this.emit("terminal_update", this.buildSnapshot(managed));
    } else if (ev.type === "size") {
      const cols = Number(ev.data.cols);
      const rows = Number(ev.data.rows);
      if (cols > 0 && rows > 0) {
        managed.record.cols = cols;
        managed.record.rows = rows;
        managed.vt.resize(cols, rows);
        this.emit("terminal_update", this.buildSnapshot(managed));
      }
    }
  }

  private buildSnapshot(managed: ManagedTerminal): TerminalSnapshot {
    const trackerSnap =
      managed.tracker.getSnapshot() ?? managed.tracker.onGridFrame(managed.vt.snapshot());
    return {
      address: managed.record.address,
      name: managed.record.name ?? undefined,
      argv: managed.record.argv ?? [],
      cwd: managed.record.cwd ?? "",
      cols: managed.vt.cols,
      rows: managed.vt.rows,
      live: managed.record.state === "live",
      cliHint: trackerSnap.cliHint,
      supported: trackerSnap.supported,
      foreground: trackerSnap.foreground,
      state: trackerSnap.state,
      stateSource: trackerSnap.stateSource,
      oscStatus: trackerSnap.oscStatus,
      turn: Math.max(managed.record.turn ?? 0, trackerSnap.turn),
      statusChangedMs: managed.record.status_ms ?? trackerSnap.statusChangedMs,
      stable: trackerSnap.stable,
      lastActivityMs: trackerSnap.lastActivityMs,
      meta: trackerSnap.meta,
      interaction: trackerSnap.interaction,
      previewLines: trackerSnap.previewLines,
      readerLines: trackerSnap.readerLines,
      transcript: this.transcriptReader.getCachedMeta(managed.record.address),
    };
  }
}
