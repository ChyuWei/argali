import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExtractedInteraction, ScreenGrid } from "@herdr-lens/protocol";
import { HeadlessVtGrid } from "../../src/vt/grid.js";
import { ScreenTracker, type TrackerStateSnapshot } from "../../src/vt/tracker.js";

const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, sys, termios

cols = int(sys.argv[1])
rows = int(sys.argv[2])
cmd = sys.argv[3:]

pid, fd = pty.fork()
if pid == 0:
    os.execvpe(cmd[0], cmd, os.environ)

winsize = struct.pack("HHHH", rows, cols, 0, 0)
fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()

try:
    while True:
        rlist, _, _ = select.select([fd, stdin_fd], [], [], 0.2)
        if fd in rlist:
            try:
                data = os.read(fd, 16384)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_fd in rlist:
            data = os.read(stdin_fd, 4096)
            if not data:
                break
            os.write(fd, data)
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
`;

export interface PtyDriverOptions {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
  settleMs?: number;
}

/**
 * Isolated fixed-size PTY runner (zero native addon compilation; uses stdlib python3 pty)
 * wired directly into our HeadlessVtGrid + ScreenTracker for CI testing real CLI binaries.
 */
export class IsolatedPtyDriver {
  readonly cols: number;
  readonly rows: number;
  readonly vt: HeadlessVtGrid;
  readonly tracker: ScreenTracker;

  private proc: ChildProcess | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private exited = false;
  private appCursorKeys = false;
  private kittyFlags = 0;

  constructor(private readonly options: PtyDriverOptions) {
    this.cols = options.cols ?? 120;
    this.rows = options.rows ?? 40;
    this.vt = new HeadlessVtGrid(this.cols, this.rows);
    this.tracker = new ScreenTracker({
      argv: options.argv,
      settleMs: options.settleMs ?? 500,
      supportedClis: ["claude", "pi", "codex"],
    });
  }

  start(): void {
    const proc = spawn(
      "python3",
      ["-u", "-c", PYTHON_PTY_BRIDGE, String(this.cols), String(this.rows), ...this.options.argv],
      {
        cwd: this.options.cwd,
        env: {
          ...process.env,
          ...this.options.env,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.proc = proc;

    proc.stdout?.on("data", (chunk: Buffer) => {
      const s = chunk.toString("latin1");
      if (s.includes("\x1b[?1h")) this.appCursorKeys = true;
      if (s.includes("\x1b[?1l")) this.appCursorKeys = false;
      const kittyPush = s.match(/\x1b\[>(\d*)u/);
      if (kittyPush) {
        this.kittyFlags = kittyPush[1] ? Number(kittyPush[1]) : 1;
      }
      if (s.includes("\x1b[<u") || s.includes("\x1b[=0;1u")) {
        this.kittyFlags = 0;
      }

      this.writeChain = this.writeChain
        .then(() => this.vt.write(chunk))
        .then(() => {
          this.tracker.onGridFrame(this.vt.snapshot());
        })
        .catch(() => {});
    });

    proc.on("exit", () => {
      this.exited = true;
    });
  }

  writeRaw(bytes: string | Buffer): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(bytes);
  }

  async sendText(text: string): Promise<void> {
    // Use bracketed paste + short gap + CR, matching herdr-core's terminal.send behavior.
    this.writeRaw(`\x1b[200~${text}\x1b[201~`);
    await sleep(180);
    this.writeRaw("\r");
  }

  async sendKeys(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.writeRaw(encodeKeyForModes(key, this.appCursorKeys, this.kittyFlags));
      await sleep(140);
    }
  }

  getModes(): { appCursorKeys: boolean; kittyFlags: number } {
    return { appCursorKeys: this.appCursorKeys, kittyFlags: this.kittyFlags };
  }

  async snapshot(): Promise<{ grid: ScreenGrid; state: TrackerStateSnapshot }> {
    await this.writeChain;
    const grid = this.vt.snapshot();
    const state = this.tracker.onGridFrame(grid);
    return { grid, state };
  }

  async waitFor(
    predicate: (ctx: { grid: ScreenGrid; state: TrackerStateSnapshot; text: string }) => boolean,
    timeoutMs = 20_000,
    label = "condition",
  ): Promise<{ grid: ScreenGrid; state: TrackerStateSnapshot; text: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { grid, state } = await this.snapshot();
      const text = grid.lines.map((l) => l.text).join("\n");
      if (predicate({ grid, state, text })) {
        return { grid, state, text };
      }
      if (this.exited) {
        throw new Error(`PTY process exited before "${label}". Last screen:\n${dumpNonEmpty(grid)}`);
      }
      await sleep(120);
    }
    const { grid, state } = await this.snapshot();
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for "${label}".\n` +
        `Extracted: ${JSON.stringify(state.interaction, null, 2)}\n` +
        `Screen:\n${dumpNonEmpty(grid)}`,
    );
  }

  async saveCapture(filePath: string, label: string, grid: ScreenGrid, extracted: ExtractedInteraction): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(
        {
          label,
          capturedAtMs: Date.now(),
          grid,
          extracted,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  async stop(): Promise<void> {
    this.tracker.dispose();
    if (this.proc && !this.exited) {
      this.proc.kill("SIGTERM");
      await sleep(200);
      if (!this.exited) {
        this.proc.kill("SIGKILL");
      }
    }
    this.vt.dispose();
  }
}

export function dumpNonEmpty(grid: ScreenGrid): string {
  return grid.lines
    .filter((l) => l.trimmed.length > 0)
    .map((l) => `${String(l.y).padStart(2, "0")}${l.hasInverse ? "I" : l.hasHighlightBg ? "B" : " "} | ${l.text}`)
    .join("\n");
}

function encodeKeyForModes(key: string, appCursorKeys: boolean, kittyFlags: number): string {
  const lower = key.toLowerCase();
  if (kittyFlags > 0) {
    switch (lower) {
      case "enter":
      case "return":
        return "\r";
      case "esc":
      case "escape":
        return "\x1b[27u";
      case "up":
        return "\x1b[A";
      case "down":
        return "\x1b[B";
      case "right":
        return "\x1b[C";
      case "left":
        return "\x1b[D";
      case "tab":
        return "\x1b[9u";
      case "shift+tab":
        return "\x1b[9;2u";
      case "ctrl+c":
        return "\x1b[99;5u";
      default:
        return key;
    }
  }
  switch (lower) {
    case "enter":
    case "return":
      return "\r";
    case "esc":
    case "escape":
      return "\x1b";
    case "up":
      return appCursorKeys ? "\x1bOA" : "\x1b[A";
    case "down":
      return appCursorKeys ? "\x1bOB" : "\x1b[B";
    case "right":
      return appCursorKeys ? "\x1bOC" : "\x1b[C";
    case "left":
      return appCursorKeys ? "\x1bOD" : "\x1b[D";
    case "tab":
      return "\t";
    case "shift+tab":
      return "\x1b[Z";
    case "ctrl+c":
      return "\x03";
    default:
      return key;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
