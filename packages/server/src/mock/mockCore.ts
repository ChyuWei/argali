import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { OscStatusRecord } from "@argali/protocol";
import {
  FrameDecoder,
  FrameKind,
  encodeFrame,
  encodeResizeFrame,
} from "../herdr/wire.js";
import type { HerdrTerminalRecord } from "../herdr/client.js";

type DemoScene =
  | "claude_permission"
  | "claude_question"
  | "claude_idle"
  | "claude_working"
  | "pi_idle"
  | "pi_settings"
  | "codex_approval"
  | "codex_idle"
  | "generic_confirm"
  | "shell_vim"
  | "generic_fallback";

interface MockTerminal {
  record: HerdrTerminalRecord;
  scene: DemoScene;
  selectedIndex: number;
  logLines: string[];
  /** Clients currently attached to this terminal */
  attachments: Set<{ socket: net.Socket; channel: number }>;
}

/**
 * Protocol-accurate mock herdr-core Unix socket server (plain -> framed upgrade,
 * JSON-RPC on channel 0, events.subscribe channel, terminal.attach streams with RESIZE + DATA).
 * Used for offline E2E tests and interactive demo without touching the host's real herdr-core.
 */
export class MockHerdrCore {
  readonly socketPath: string;
  private server: net.Server | null = null;
  private terminals = new Map<string, MockTerminal>();
  private nextTermId = 1;
  private nextEventSeq = 1;
  private eventSubscribers = new Set<{ socket: net.Socket; channel: number }>();

  constructor(socketPath?: string) {
    this.socketPath =
      socketPath ??
      path.join("/tmp", `argali-mock-${process.pid}-${Date.now()}.sock`);
  }

  async start(seedDemos = true): Promise<string> {
    await fs.rm(this.socketPath, { force: true });

    if (seedDemos) {
      this.seedDemoTerminals();
    }

    this.server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
    return this.socketPath;
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    await fs.rm(this.socketPath, { force: true });
  }

  private seedDemoTerminals(): void {
    const cwd = process.cwd();
    this.createMockTerminal({
      name: "claude-auth",
      argv: ["claude", "--model", "opus"],
      cwd,
      cols: 200,
      rows: 120,
      scene: "claude_permission",
      logLines: [
        "● Read(packages/server/src/herdr/client.ts)",
        "  ⎿  Read 214 lines",
        "● Update(packages/server/src/parser/rules.ts)",
        "  ⎿  Added snapshot hash optimistic lock check",
      ],
    });

    this.createMockTerminal({
      name: "pi-review",
      argv: ["pi", "--model", "claude-opus-4-7"],
      cwd,
      cols: 200,
      rows: 120,
      scene: "pi_settings",
      logLines: [
        " pi v0.74.2",
        " escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
      ],
    });

    this.createMockTerminal({
      name: "codex-api",
      argv: ["codex", "--approval-mode", "suggest"],
      cwd,
      cols: 200,
      rows: 120,
      scene: "codex_approval",
      logLines: [
        "codex> Reviewing worktree changes for mobile bridge websocket...",
        "Applying patch to src/ws/router.ts (+48 -12)",
      ],
    });

    this.createMockTerminal({
      name: "vim-notes",
      argv: ["vim", "README.md"],
      cwd,
      cols: 200,
      rows: 120,
      scene: "shell_vim",
      logLines: [
        "# Argali",
        "~",
        "~  -- NORMAL --  README.md [1,1]",
      ],
    });
  }

  createMockTerminal(opts: {
    name?: string;
    argv: string[];
    cwd: string;
    cols: number;
    rows: number;
    scene?: DemoScene;
    logLines?: string[];
  }): MockTerminal {
    const address = `t${this.nextTermId++}`;
    const scene = opts.scene ?? inferSceneFromArgv(opts.argv);
    const record: HerdrTerminalRecord = {
      address,
      name: opts.name ?? null,
      argv: opts.argv,
      cwd: opts.cwd,
      cols: opts.cols,
      rows: opts.rows,
      state: "live",
      status: sceneToOscStatus(scene),
      foreground: scene === "shell_vim"
        ? { pid: 4242, name: "vim", argv: ["vim", "README.md"], cwd: opts.cwd }
        : scene.startsWith("pi_")
          ? { pid: 4243, name: "pi", argv: opts.argv, cwd: opts.cwd }
          : undefined,
      reported: scene.startsWith("claude_"),
      turn: 1,
      title: opts.name ?? address,
      labels: { demo: "true" },
      created_ms: Date.now(),
    };
    const term: MockTerminal = {
      record,
      scene,
      selectedIndex: 0,
      logLines: opts.logLines ?? [`Started ${opts.argv.join(" ") || "shell"} in ${opts.cwd}`],
      attachments: new Set(),
    };
    this.terminals.set(address, term);
    this.broadcastEvent("created", address, record as unknown as Record<string, unknown>);
    return term;
  }

  private handleConnection(socket: net.Socket): void {
    let framed = false;
    let plainBuf = Buffer.alloc(0);
    const decoder = new FrameDecoder();
    let nextChannel = 1;

    const cleanup = () => {
      for (const sub of [...this.eventSubscribers]) {
        if (sub.socket === socket) this.eventSubscribers.delete(sub);
      }
      for (const term of this.terminals.values()) {
        for (const att of [...term.attachments]) {
          if (att.socket === socket) term.attachments.delete(att);
        }
      }
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);

    const sendRpcReply = (id: number, result?: unknown, error?: unknown) => {
      const msg = error
        ? { jsonrpc: "2.0", id, error }
        : { jsonrpc: "2.0", id, result };
      const json = JSON.stringify(msg);
      if (!framed) {
        socket.write(`${json}\n`);
      } else {
        socket.write(encodeFrame(0, FrameKind.DATA, Buffer.from(json, "utf8")));
      }
    };

    const handleRpc = (raw: string) => {
      let req: { id: number; method: string; params?: Record<string, unknown> };
      try {
        req = JSON.parse(raw);
      } catch {
        return;
      }
      const params = req.params ?? {};

      switch (req.method) {
        case "hello": {
          const wantFramed = Boolean(params.framed);
          sendRpcReply(req.id, {
            generation: 1,
            version: "0.1.0-mock",
            core: { id: "mock-core-local", name: "mock-herdr-core" },
            framed: wantFramed,
            methods: [
              "hello",
              "terminal.list",
              "terminal.run",
              "terminal.attach",
              "terminal.keys",
              "terminal.send",
              "terminal.interrupt",
              "terminal.kill",
              "events.subscribe",
            ],
            features: ["framed", "attach", "events", "status", "resize_notifications", "automatic_input"],
          });
          if (wantFramed) {
            framed = true;
          }
          break;
        }
        case "terminal.list": {
          const terminals = [...this.terminals.values()].map((t) => t.record);
          sendRpcReply(req.id, { terminals, hidden_finished: 0, machines: [] });
          break;
        }
        case "terminal.run": {
          const size = (params.size as { cols?: number; rows?: number } | undefined) ?? {};
          const created = this.createMockTerminal({
            name: typeof params.name === "string" ? params.name : undefined,
            argv: Array.isArray(params.argv) ? (params.argv as string[]) : ["claude"],
            cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
            cols: size.cols ?? 200,
            rows: size.rows ?? 120,
          });
          sendRpcReply(req.id, created.record);
          break;
        }
        case "terminal.kill": {
          const term = this.findTerminal(String(params.terminal ?? ""));
          if (!term) {
            sendRpcReply(req.id, undefined, {
              code: -32000,
              message: "terminal not found",
              data: { kind: "not_found" },
            });
            return;
          }
          term.record.state = "finished";
          for (const att of term.attachments) {
            att.socket.write(
              encodeFrame(att.channel, FrameKind.CLOSE, Buffer.from(JSON.stringify({ reason: "killed" }))),
            );
          }
          term.attachments.clear();
          this.terminals.delete(term.record.address);
          this.broadcastEvent("removed", term.record.address, {});
          sendRpcReply(req.id, term.record);
          break;
        }
        case "events.subscribe": {
          const channel = nextChannel++;
          const terminals = [...this.terminals.values()].map((t) => t.record);
          sendRpcReply(req.id, {
            seq: this.nextEventSeq,
            terminals,
            channel,
          });
          this.eventSubscribers.add({ socket, channel });
          break;
        }
        case "terminal.attach": {
          const term = this.findTerminal(String(params.terminal ?? ""));
          if (!term) {
            sendRpcReply(req.id, undefined, {
              code: -32000,
              message: "terminal not found",
              data: { kind: "not_found" },
            });
            return;
          }
          const channel = nextChannel++;
          const sub = { socket, channel };
          term.attachments.add(sub);
          sendRpcReply(req.id, {
            channel,
            terminal: term.record,
            resize_notifications: Boolean(params.observe && params.resize_notifications),
            automatic_input: true,
          });
          // Send initial RESIZE + authoritative first paint, mirroring real herdr-core.
          socket.write(encodeResizeFrame(channel, term.record.cols, term.record.rows));
          socket.write(encodeFrame(channel, FrameKind.DATA, Buffer.from(renderScene(term), "utf8")));
          break;
        }
        case "terminal.keys": {
          const term = this.findTerminal(String(params.terminal ?? ""));
          if (!term) {
            sendRpcReply(req.id, undefined, { code: -32000, message: "not found" });
            return;
          }
          const keys = Array.isArray(params.keys) ? (params.keys as string[]) : [];
          this.applyKeys(term, keys);
          sendRpcReply(req.id, {
            status: term.record.status?.state ?? null,
            turn: term.record.turn ?? 1,
          });
          break;
        }
        case "terminal.send": {
          const term = this.findTerminal(String(params.terminal ?? ""));
          if (!term) {
            sendRpcReply(req.id, undefined, { code: -32000, message: "not found" });
            return;
          }
          const text = String(params.text ?? "");
          this.applySendText(term, text);
          sendRpcReply(req.id, {
            status: term.record.status?.state ?? null,
            turn: term.record.turn ?? 1,
            started: true,
          });
          break;
        }
        case "terminal.interrupt": {
          const term = this.findTerminal(String(params.terminal ?? ""));
          if (!term) {
            sendRpcReply(req.id, undefined, { code: -32000, message: "not found" });
            return;
          }
          term.logLines.push("^C Interrupted by user");
          term.scene = term.scene.startsWith("codex") ? "codex_idle" : "claude_idle";
          term.selectedIndex = 0;
          this.syncStatusAndRepaint(term);
          sendRpcReply(req.id, { outcome: "stopped", key: "esc" });
          break;
        }
        default: {
          sendRpcReply(req.id, undefined, {
            code: -32601,
            message: `Method ${req.method} not implemented in mock core`,
          });
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (!framed) {
        plainBuf = Buffer.concat([plainBuf, chunk]);
        const nl = plainBuf.indexOf(0x0a);
        if (nl === -1) return;
        const line = plainBuf.subarray(0, nl).toString("utf8").trim();
        const rest = plainBuf.subarray(nl + 1);
        plainBuf = Buffer.alloc(0);
        handleRpc(line);
        if (framed && rest.byteLength > 0) {
          for (const frame of decoder.push(rest)) {
            if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
              handleRpc(frame.payload.toString("utf8"));
            }
          }
        }
        return;
      }

      for (const frame of decoder.push(chunk)) {
        if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
          handleRpc(frame.payload.toString("utf8"));
        } else if (frame.kind === FrameKind.CLOSE) {
          for (const term of this.terminals.values()) {
            for (const att of [...term.attachments]) {
              if (att.socket === socket && att.channel === frame.channel) {
                term.attachments.delete(att);
              }
            }
          }
        }
      }
    });
  }

  private findTerminal(ref: string): MockTerminal | undefined {
    const byAddr = this.terminals.get(ref);
    if (byAddr) return byAddr;
    for (const term of this.terminals.values()) {
      if (term.record.name === ref) return term;
    }
    return undefined;
  }

  private applyKeys(term: MockTerminal, keys: string[]): void {
    const optionCount = getOptionCount(term.scene);

    for (const rawKey of keys) {
      const k = rawKey.toLowerCase();
      if (k === "down") {
        if (optionCount > 0) {
          term.selectedIndex = (term.selectedIndex + 1) % optionCount;
        }
      } else if (k === "up") {
        if (optionCount > 0) {
          term.selectedIndex = (term.selectedIndex - 1 + optionCount) % optionCount;
        }
      } else if (/^[1-9]$/.test(k) && optionCount > 0) {
        const idx = Number(k) - 1;
        if (idx < optionCount) {
          term.selectedIndex = idx;
          this.commitChoice(term, idx);
          return;
        }
      } else if (k === "enter" || k === "return") {
        if (optionCount > 0) {
          this.commitChoice(term, term.selectedIndex);
          return;
        }
      } else if (k === "y" && term.scene === "generic_confirm") {
        term.logLines.push("→ Approved deployment to staging-ap-east-1. Rolling out...");
        term.scene = "generic_fallback";
        this.syncStatusAndRepaint(term);
        return;
      } else if (k === "n" && term.scene === "generic_confirm") {
        term.logLines.push("→ Deployment aborted by operator.");
        term.scene = "generic_fallback";
        this.syncStatusAndRepaint(term);
        return;
      } else if (k === "esc" || k === "escape") {
        term.logLines.push("→ Cancelled prompt (Esc)");
        term.scene = term.scene.startsWith("codex")
          ? "codex_idle"
          : term.scene.startsWith("pi_")
            ? "pi_idle"
            : "claude_idle";
        term.selectedIndex = 0;
        this.syncStatusAndRepaint(term);
        return;
      }
    }

    this.syncStatusAndRepaint(term);
  }

  private commitChoice(term: MockTerminal, chosenIdx: number): void {
    if (term.scene === "claude_permission") {
      const labels = ["Yes", "Yes, don't ask again for npm test", "No, tell Claude what to do"];
      term.logLines.push(`✔ Permission choice: [${chosenIdx + 1}] ${labels[chosenIdx] ?? "Selected"}`);
      if (chosenIdx === 2) {
        term.scene = "claude_idle";
      } else {
        term.logLines.push("● Bash(npm test -- --run)");
        term.logLines.push("  ⎿  14 passed (14) in 420ms");
        term.scene = "claude_question";
      }
      term.selectedIndex = 0;
      this.syncStatusAndRepaint(term);
      return;
    }

    if (term.scene === "claude_question") {
      const labels = ["Use Tailscale direct WS", "Use LAN mDNS + QR token", "Keep localhost only"];
      term.logLines.push(`✔ Answered question: [${chosenIdx + 1}] ${labels[chosenIdx] ?? "Selected"}`);
      term.logLines.push("● Updated mobile transport design. Ready for your next instruction.");
      term.scene = "claude_idle";
      term.selectedIndex = 0;
      this.syncStatusAndRepaint(term);
      return;
    }

    if (term.scene === "pi_settings") {
      const labels = [
        "Auto-compact            true",
        "Show images             true",
        "Editor padding          0",
        "Clear on shrink         false",
      ];
      term.logLines.push(`✔ Pi toggled: ${labels[chosenIdx] ?? "Option"}`);
      term.scene = "pi_idle";
      term.selectedIndex = 0;
      this.syncStatusAndRepaint(term);
      return;
    }

    if (term.scene === "codex_approval") {
      const labels = ["Approve and run", "Approve for this session", "Reject"];
      term.logLines.push(`codex> Choice: ${labels[chosenIdx] ?? "Selected"}`);
      if (chosenIdx < 2) {
        term.logLines.push("✓ Command exited with code 0");
      } else {
        term.logLines.push("✗ Command rejected by user");
      }
      term.scene = "codex_idle";
      term.selectedIndex = 0;
      this.syncStatusAndRepaint(term);
    }
  }

  private applySendText(term: MockTerminal, text: string): void {
    term.logLines.push(`❯ ${text}`);
    term.record.turn = (term.record.turn ?? 1) + 1;

    if (term.scene.startsWith("pi_")) {
      if (text.trim() === "/settings") {
        term.scene = "pi_settings";
      } else {
        term.logLines.push(`pi> Completed: ${text}`);
        term.scene = "pi_idle";
      }
      term.selectedIndex = 0;
    } else if (term.scene.startsWith("codex")) {
      term.logLines.push("codex> Planning edits based on your instruction...");
      term.scene = "codex_approval";
      term.selectedIndex = 0;
    } else {
      term.logLines.push("● Thinking through changes and preparing command...");
      term.scene = "claude_permission";
      term.selectedIndex = 0;
    }
    this.syncStatusAndRepaint(term);
  }

  private syncStatusAndRepaint(term: MockTerminal): void {
    const status = sceneToOscStatus(term.scene);
    term.record.status = status;
    this.broadcastEvent("status", term.record.address, {
      status,
      records: {},
      reported: Boolean(status),
    });
    const vt = Buffer.from(renderScene(term), "utf8");
    for (const att of term.attachments) {
      att.socket.write(encodeFrame(att.channel, FrameKind.DATA, vt));
    }
  }

  private broadcastEvent(type: string, terminal: string, data: Record<string, unknown>): void {
    const seq = this.nextEventSeq++;
    const line = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq, type, terminal, data },
    })}\n`;
    const payload = Buffer.from(line, "utf8");
    for (const sub of this.eventSubscribers) {
      sub.socket.write(encodeFrame(sub.channel, FrameKind.DATA, payload));
    }
  }
}

function inferSceneFromArgv(argv: string[]): DemoScene {
  const joined = argv.join(" ").toLowerCase();
  if (joined.includes("codex")) return "codex_approval";
  if (/(?:^|\s|\/)pi(?:\s|$)/.test(joined)) return "pi_idle";
  if (joined.includes("claude")) return "claude_permission";
  if (joined.includes("vim") || joined.includes("sh")) return "shell_vim";
  return "generic_confirm";
}

function getOptionCount(scene: DemoScene): number {
  if (scene === "claude_permission") return 3;
  if (scene === "claude_question") return 3;
  if (scene === "pi_settings") return 4;
  if (scene === "codex_approval") return 3;
  return 0;
}

function sceneToOscStatus(scene: DemoScene): OscStatusRecord | null {
  switch (scene) {
    case "claude_permission":
      return { state: "blocked", kind: "permission", app: "claude-code", title: "Bash permission" };
    case "claude_question":
      return { state: "blocked", kind: "question", app: "claude-code", title: "Choose transport" };
    case "claude_idle":
      return { state: "idle", app: "claude-code" };
    case "claude_working":
      return { state: "working", app: "claude-code" };
    // Intentionally return null for Codex & Generic to exercise heuristic screen-tracker path!
    default:
      return null;
  }
}

function renderScene(term: MockTerminal): string {
  const clear = "\x1b[2J\x1b[H\x1b[0m";
  const logs = term.logLines.slice(-14).join("\r\n");
  const idx = term.selectedIndex;

  if (term.scene === "claude_permission") {
    const opts = [
      "1. Yes",
      "2. Yes, and don't ask again for npm test commands in this repo",
      "3. No, and tell Claude what to do differently (esc)",
    ];
    const renderedOpts = opts
      .map((label, i) =>
        i === idx
          ? `\x1b[1;36m❯ \x1b[7m${label}\x1b[0m`
          : `  ${label}`,
      )
      .join("\r\n");

    return [
      clear,
      "\x1b[?25l",
      logs,
      "",
      "\x1b[90m╭──────────────────────────────────────────────────────────────────────────────────────╮\x1b[0m",
      "\x1b[1m│ Bash command                                                                         │\x1b[0m",
      "│                                                                                      │",
      "│   \x1b[33mnpm test -- --run\x1b[0m                                                                  │",
      "│   Run parser and framed wire unit tests in packages/server                           │",
      "\x1b[90m╰──────────────────────────────────────────────────────────────────────────────────────╯\x1b[0m",
      "Do you want to proceed?",
      renderedOpts,
      "",
      "\x1b[90mEsc to cancel · ↑/↓ to navigate · Enter to confirm\x1b[0m",
    ].join("\r\n");
  }

  if (term.scene === "claude_question") {
    const opts = [
      "1. Tailscale direct WebSocket (zero relay, E2E encrypted)",
      "2. LAN mDNS + QR pairing token",
      "3. Localhost debug server only for MVP",
    ];
    const renderedOpts = opts
      .map((label, i) =>
        i === idx
          ? `\x1b[1;36m❯ \x1b[7m${label}\x1b[0m`
          : `  ${label}`,
      )
      .join("\r\n");

    return [
      clear,
      "\x1b[?25l",
      logs,
      "",
      "\x1b[1mWhich remote connection strategy should the mobile bridge prioritize first?\x1b[0m",
      renderedOpts,
      "",
      "\x1b[90mUse ↑/↓ or 1-3 · Enter to confirm · Esc to cancel\x1b[0m",
    ].join("\r\n");
  }

  if (term.scene === "claude_idle") {
    return [
      clear,
      logs,
      "",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      "❯ ",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      "\x1b[90m  accept edits off (shift+tab to cycle) · ? for shortcuts\x1b[0m",
      "\x1b[?25h\x1b[5;3H",
    ].join("\r\n");
  }

  if (term.scene === "pi_settings") {
    const opts = [
      "Auto-compact            true",
      "Show images             true",
      "Editor padding          0",
      "Clear on shrink         false",
    ];
    const renderedOpts = opts
      .map((label, i) => (i === idx ? `\x1b[36m→ ${label}\x1b[0m` : `  ${label}`))
      .join("\r\n");

    return [
      clear,
      "\x1b[?25l",
      logs,
      "",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      ">",
      "",
      renderedOpts,
      "  (1/4)",
      "",
      "  Type to search · Enter/Space to change · Esc to cancel",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      term.record.cwd,
      "0.0%/1.0M (auto)                                                       claude-opus-4-7 • medium",
    ].join("\r\n");
  }

  if (term.scene === "pi_idle") {
    return [
      clear,
      "\x1b[?25l",
      logs,
      "",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      "",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      term.record.cwd,
      "0.0%/1.0M (auto)                                                       claude-opus-4-7 • medium",
    ].join("\r\n");
  }

  if (term.scene === "shell_vim") {
    return [clear, "\x1b[?25h", logs].join("\r\n");
  }

  if (term.scene === "codex_approval") {
    const opts = [
      "1. Yes, allow this command",
      "2. Yes, allow similar commands in this session",
      "3. No, reject and provide feedback",
    ];
    const renderedOpts = opts
      .map((label, i) =>
        i === idx
          ? `\x1b[44;97m› ${label}\x1b[0m`
          : `  ${label}`,
      )
      .join("\r\n");

    return [
      clear,
      "\x1b[?25l",
      logs,
      "",
      "\x1b[90m┌──────────────────────────────────────────────────────────────────────────────────────┐\x1b[0m",
      "│ \x1b[1mOpenAI Codex — Command Approval\x1b[0m                                                     │",
      "│   git diff --stat && pnpm -w test                                                   │",
      "\x1b[90m└──────────────────────────────────────────────────────────────────────────────────────┘\x1b[0m",
      "Allow Codex to run this shell command?",
      renderedOpts,
      "",
      "\x1b[90m↑/↓ to move · Enter to select · Esc to cancel\x1b[0m",
    ].join("\r\n");
  }

  if (term.scene === "codex_idle") {
    return [
      clear,
      logs,
      "",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      "› ",
      "\x1b[90m────────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
      "\x1b[90m  OpenAI Codex · approval mode: suggest\x1b[0m",
      "\x1b[?25h",
    ].join("\r\n");
  }

  if (term.scene === "generic_confirm") {
    return [
      clear,
      "\x1b[?25h",
      logs,
      "",
      "Deploy release v0.2.4 to staging-ap-east-1? [y/N] ",
    ].join("\r\n");
  }

  return [
    clear,
    "\x1b[?25h",
    logs,
    "",
    "Done. Use the live terminal escape hatch for raw shell control.",
  ].join("\r\n");
}
