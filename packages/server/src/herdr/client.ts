import net from "node:net";
import { EventEmitter } from "node:events";
import type { ForegroundProcess, OscStatusRecord } from "@argali/protocol";
import {
  FrameDecoder,
  FrameKind,
  decodeResizePayload,
  encodeCreditFrame,
  encodeFrame,
  type WireFrame,
} from "./wire.js";

export interface HerdrTerminalRecord {
  address: string;
  name?: string | null;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  state: string; // "live" | "finished"
  pid?: number | null;
  status?: OscStatusRecord | null;
  status_ms?: number | null;
  foreground?: ForegroundProcess | null;
  reported?: boolean;
  turn?: number;
  title?: string;
  labels?: Record<string, string>;
  created_ms?: number;
}

export interface HerdrHelloResult {
  generation: number;
  version: string;
  core: { id: string; name: string };
  framed: boolean;
  methods: string[];
  features: string[];
}

export interface HerdrEventMessage {
  seq: number;
  type: string;
  terminal?: string;
  machine?: string;
  data: Record<string, unknown>;
}

export interface AttachStreamHandlers {
  onData: (chunk: Buffer) => void;
  onResize?: (size: { cols: number; rows: number }) => void;
  onClose?: (reason: unknown) => void;
}

export interface AttachStreamHandle {
  channel: number;
  terminal: HerdrTerminalRecord;
  resizeNotifications: boolean;
  detach: () => void;
  writeInput: (bytes: Buffer | string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
}

interface ChannelHandler {
  onData: (payload: Buffer) => void;
  onResize?: (size: { cols: number; rows: number }) => void;
  onClose?: (payload: Buffer) => void;
}

export class HerdrRpcError extends Error {
  readonly code: number;
  readonly kind?: string;
  readonly hint?: string;

  constructor(code: number, message: string, data?: { kind?: string; hint?: string }) {
    super(message);
    this.name = "HerdrRpcError";
    this.code = code;
    this.kind = data?.kind;
    this.hint = data?.hint;
  }
}

/**
 * Framed-mode JSON-RPC 2.0 + multiplexed stream client for herdr-core.
 * Never spawns or mutates any system herdr-core; connects strictly to the given socketPath.
 */
export class HerdrClient extends EventEmitter {
  readonly socketPath: string;
  private socket: net.Socket | null = null;
  private framed = false;
  private plainBuf = Buffer.alloc(0);
  private decoder = new FrameDecoder();
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private channels = new Map<number, ChannelHandler>();
  /** Buffers frames that arrive in the same socket chunk as the RPC reply opening their channel. */
  private earlyFrames = new Map<number, WireFrame[]>();
  private helloResult: HerdrHelloResult | null = null;
  private closed = false;

  constructor(socketPath: string) {
    super();
    this.socketPath = socketPath;
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && !this.closed;
  }

  get info(): HerdrHelloResult | null {
    return this.helloResult;
  }

  async connect(): Promise<HerdrHelloResult> {
    if (this.socket) {
      throw new Error("HerdrClient is already connected");
    }

    const socket = net.createConnection(this.socketPath);
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        socket.removeListener("connect", onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.removeListener("error", onError);
        resolve();
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });

    socket.on("data", (chunk: Buffer) => this.handleRawChunk(chunk));
    socket.on("error", (err) => {
      this.emit("error", err);
    });
    socket.on("close", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(new Error(`Socket closed while waiting for ${p.method}`));
      }
      this.pending.clear();
      for (const [, ch] of this.channels) {
        ch.onClose?.(Buffer.alloc(0));
      }
      this.channels.clear();
      this.earlyFrames.clear();
      this.emit("close");
    });

    // Step 1: Plain-mode handshake requesting framed mode upgrade.
    const hello = (await this.callPlain("hello", {
      generation: 1,
      framed: true,
      features: ["resize_notifications", "automatic_input"],
    })) as HerdrHelloResult;

    if (!hello.framed) {
      throw new Error("herdr-core refused framed mode upgrade");
    }
    this.helloResult = hello;
    this.framed = true;

    // Drain any bytes that arrived right after the plain-mode hello newline.
    if (this.plainBuf.byteLength > 0) {
      const rest = this.plainBuf;
      this.plainBuf = Buffer.alloc(0);
      this.processFrames(this.decoder.push(rest));
    }

    return hello;
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("Not connected to herdr-core");
    }
    if (!this.framed) {
      return (await this.callPlain(method, params)) as T;
    }
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        method,
      });
      this.socket!.write(encodeFrame(0, FrameKind.DATA, payload));
    });
  }

  private async callPlain(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket!.write(line, "utf8");
    });
  }

  async listTerminals(all = false): Promise<{ terminals: HerdrTerminalRecord[] }> {
    return this.call("terminal.list", { all });
  }

  async runTerminal(params: {
    argv?: string[];
    line?: string;
    cwd?: string;
    name?: string;
    size: { cols: number; rows: number };
    labels?: Record<string, string>;
    env?: Record<string, string>;
  }): Promise<HerdrTerminalRecord> {
    const res = await this.call<HerdrTerminalRecord>("terminal.run", params);
    return res;
  }

  async killTerminal(terminal: string): Promise<HerdrTerminalRecord> {
    return this.call("terminal.kill", { terminal });
  }

  async sendKeys(terminal: string, keys: string[]): Promise<{ status: string | null; turn: number }> {
    return this.call("terminal.keys", { terminal, keys });
  }

  async sendText(
    terminal: string,
    text: string,
    options: { force?: boolean } = {},
  ): Promise<{ status: string | null; turn: number; started: boolean | null }> {
    return this.call("terminal.send", {
      terminal,
      text,
      force: options.force ?? false,
    });
  }

  async interrupt(terminal: string, timeout = 3): Promise<{ outcome: string; key: string }> {
    return this.call("terminal.interrupt", { terminal, timeout });
  }

  async exec(params: {
    argv: string[];
    cwd?: string;
    timeout?: number;
  }): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
    return this.call("machine.exec", params);
  }

  /**
   * Subscribe to herdr-core terminal lifecycle & OSC 7501 status events on a dedicated framed channel.
   */
  async subscribeEvents(
    onEvent: (ev: HerdrEventMessage) => void,
    onMissed?: (terminals: HerdrTerminalRecord[], seq: number) => void,
  ): Promise<{ seq: number; terminals: HerdrTerminalRecord[]; unsubscribe: () => void }> {
    const res = await this.call<{
      seq: number;
      terminals: HerdrTerminalRecord[];
      channel?: number;
    }>("events.subscribe", {});

    const channel = res.channel;
    if (channel === undefined) {
      throw new Error("Expected framed channel from events.subscribe");
    }

    let lineBuf = "";
    this.registerChannel(channel, {
      onData: (payload: Buffer) => {
        this.sendCredit(channel, payload.byteLength);
        lineBuf += payload.toString("utf8");
        let idx = lineBuf.indexOf("\n");
        while (idx !== -1) {
          const line = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (line.length > 0) {
            try {
              const msg = JSON.parse(line) as { method?: string; params?: Record<string, unknown> };
              if (msg.method === "event" && msg.params) {
                onEvent(msg.params as unknown as HerdrEventMessage);
              } else if (msg.method === "missed" && msg.params) {
                onMissed?.(
                  (msg.params.terminals as HerdrTerminalRecord[]) ?? [],
                  (msg.params.seq as number) ?? 0,
                );
              }
            } catch {
              // ignore malformed event line
            }
          }
          idx = lineBuf.indexOf("\n");
        }
      },
      onClose: () => {
        this.channels.delete(channel);
      },
    });

    return {
      seq: res.seq,
      terminals: res.terminals,
      unsubscribe: () => {
        if (this.socket && !this.socket.destroyed) {
          this.socket.write(encodeFrame(channel, FrameKind.CLOSE));
        }
        this.channels.delete(channel);
      },
    };
  }

  /**
   * Attach to a live terminal stream. Defaults to observe=true so we never steal PTY size ownership.
   */
  async attachTerminal(
    terminal: string,
    opts: {
      cols: number;
      rows: number;
      observe?: boolean;
      history?: number;
      resizeNotifications?: boolean;
    },
    handlers: AttachStreamHandlers,
  ): Promise<AttachStreamHandle> {
    const res = await this.call<{
      channel: number;
      terminal: HerdrTerminalRecord;
      resize_notifications?: boolean;
    }>("terminal.attach", {
      terminal,
      observe: opts.observe ?? true,
      resize_notifications: opts.resizeNotifications ?? true,
      history: opts.history ?? 200,
      cols: opts.cols,
      rows: opts.rows,
    });

    const channel = res.channel;
    this.registerChannel(channel, {
      onData: (payload: Buffer) => {
        handlers.onData(payload);
        this.sendCredit(channel, payload.byteLength);
      },
      onResize: (size) => {
        handlers.onResize?.(size);
      },
      onClose: (payload) => {
        this.channels.delete(channel);
        let reason: unknown = null;
        if (payload.byteLength > 0) {
          try {
            reason = JSON.parse(payload.toString("utf8"));
          } catch {
            reason = payload.toString("utf8");
          }
        }
        handlers.onClose?.(reason);
      },
    });

    return {
      channel,
      terminal: res.terminal,
      resizeNotifications: Boolean(res.resize_notifications),
      detach: () => {
        if (this.socket && !this.socket.destroyed) {
          this.socket.write(encodeFrame(channel, FrameKind.CLOSE));
        }
        this.channels.delete(channel);
      },
      writeInput: (bytes: Buffer | string) => {
        if (!this.socket || this.socket.destroyed) return;
        const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
        this.socket.write(encodeFrame(channel, FrameKind.DATA, buf));
      },
    };
  }

  private sendCredit(channel: number, bytes: number): void {
    if (bytes <= 0 || !this.socket || this.socket.destroyed) return;
    this.socket.write(encodeCreditFrame(channel, bytes));
  }

  private handleRawChunk(chunk: Buffer): void {
    if (!this.framed) {
      this.plainBuf = Buffer.concat([this.plainBuf, chunk]);
      const nl = this.plainBuf.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.plainBuf.subarray(0, nl).toString("utf8").trim();
      this.plainBuf = this.plainBuf.subarray(nl + 1);
      if (line.length > 0) {
        this.handleRpcMessage(line);
      }
      return;
    }

    const frames = this.decoder.push(chunk);
    this.processFrames(frames);
  }

  private registerChannel(channel: number, handler: ChannelHandler): void {
    this.channels.set(channel, handler);
    const queued = this.earlyFrames.get(channel);
    if (queued) {
      this.earlyFrames.delete(channel);
      for (const frame of queued) {
        this.dispatchChannelFrame(handler, frame);
      }
    }
  }

  private dispatchChannelFrame(handler: ChannelHandler, frame: WireFrame): void {
    if (frame.kind === FrameKind.DATA) {
      handler.onData(frame.payload);
    } else if (frame.kind === FrameKind.RESIZE) {
      handler.onResize?.(decodeResizePayload(frame.payload));
    } else if (frame.kind === FrameKind.CLOSE) {
      handler.onClose?.(frame.payload);
    }
  }

  private processFrames(frames: WireFrame[]): void {
    for (const frame of frames) {
      if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
        this.handleRpcMessage(frame.payload.toString("utf8"));
        continue;
      }

      const handler = this.channels.get(frame.channel);
      if (!handler) {
        const list = this.earlyFrames.get(frame.channel) ?? [];
        if (list.length < 128) {
          list.push(frame);
          this.earlyFrames.set(frame.channel, list);
        }
        continue;
      }

      this.dispatchChannelFrame(handler, frame);
    }
  }

  private handleRpcMessage(raw: string): void {
    let msg: {
      id?: number;
      result?: unknown;
      error?: { code: number; message: string; data?: { kind?: string; hint?: string } };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      pending.reject(new HerdrRpcError(msg.error.code, msg.error.message, msg.error.data));
    } else {
      pending.resolve(msg.result);
    }
  }
}
