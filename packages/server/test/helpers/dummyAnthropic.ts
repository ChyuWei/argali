import http from "node:http";
import path from "node:path";

export interface DummyRequestLog {
  path: string;
  model?: string;
  stream?: boolean;
  toolNames: string[];
  lastUserText: string;
  hasToolResult: boolean;
  action: string;
}

export interface DummyAnthropicOptions {
  workDir: string;
}

/**
 * Deterministic local Anthropic Messages API server for CI & parser testing.
 * Zero external network calls, zero API cost; deterministically emits tool_use SSE
 * streams to trigger real Claude Code approval/question/plan prompts.
 */
export class DummyAnthropicServer {
  readonly workDir: string;
  readonly requests: DummyRequestLog[] = [];
  private server: http.Server | null = null;
  private _port = 0;
  private msgSeq = 1;

  constructor(options: DummyAnthropicOptions) {
    this.workDir = options.workDir;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this._port = addr.port;
        }
        resolve();
      });
    });
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (url.pathname.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 128 }));
      return;
    }

    if (req.method !== "POST" || !url.pathname.endsWith("/messages")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let body: {
      model?: string;
      stream?: boolean;
      tools?: Array<{ name?: string }>;
      messages?: Array<{ role?: string; content?: unknown }>;
    } = {};
    try {
      body = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "Bad JSON" } }));
      return;
    }

    const model = body.model ?? "claude-sonnet-4-20250514";
    const stream = Boolean(body.stream);
    const toolNames = (body.tools ?? [])
      .map((t) => t?.name)
      .filter((n): n is string => typeof n === "string");

    const messages = body.messages ?? [];
    const lastMsg = messages[messages.length - 1];
    const hasToolResult = containsToolResult(lastMsg?.content);
    const lastUserText = extractLastUserText(messages);

    const decision = this.decideResponse({
      toolNames,
      lastUserText,
      hasToolResult,
    });

    this.requests.push({
      path: url.pathname,
      model,
      stream,
      toolNames,
      lastUserText: lastUserText.slice(0, 120),
      hasToolResult,
      action: decision.kind === "tool_use" ? `tool_use:${decision.name}` : "text",
    });

    const msgId = `msg_dummy_${this.msgSeq++}`;

    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" });
      if (decision.kind === "tool_use") {
        res.end(
          JSON.stringify({
            id: msgId,
            type: "message",
            role: "assistant",
            model,
            content: [
              { type: "text", text: decision.preface },
              { type: "tool_use", id: `toolu_${this.msgSeq}`, name: decision.name, input: decision.input },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: { input_tokens: 64, output_tokens: 32 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id: msgId,
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text: decision.text }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 64, output_tokens: 16 },
          }),
        );
      }
      return;
    }

    // Anthropic SSE streaming response
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent("message_start", {
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 64, output_tokens: 1 },
      },
    });

    if (decision.kind === "tool_use") {
      // Block 0: short explanation text
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      sendEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: decision.preface },
      });
      sendEvent("content_block_stop", { type: "content_block_stop", index: 0 });

      // Block 1: tool_use call
      const toolId = `toolu_dummy_${this.msgSeq}`;
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: toolId, name: decision.name, input: {} },
      });
      sendEvent("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(decision.input) },
      });
      sendEvent("content_block_stop", { type: "content_block_stop", index: 1 });

      sendEvent("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 42 },
      });
    } else {
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      sendEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: decision.text },
      });
      sendEvent("content_block_stop", { type: "content_block_stop", index: 0 });

      sendEvent("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 18 },
      });
    }

    sendEvent("message_stop", { type: "message_stop" });
    res.end();
  }

  private decideResponse(ctx: {
    toolNames: string[];
    lastUserText: string;
    hasToolResult: boolean;
  }):
    | { kind: "text"; text: string }
    | { kind: "tool_use"; preface: string; name: string; input: Record<string, unknown> } {
    if (ctx.hasToolResult) {
      return { kind: "text", text: "DUMMY_TOOL_COMPLETED" };
    }

    const text = ctx.lastUserText;
    const hasTool = (name: string) => ctx.toolNames.includes(name);

    if (text.includes("TRIGGER_BASH") && hasTool("Bash")) {
      return {
        kind: "tool_use",
        preface: "Running requested verification shell command.",
        name: "Bash",
        input: {
          command: "touch herdr-ci-bash.ok && echo HERDR_CI_BASH_OK",
          description: "Create CI marker file and print confirmation",
        },
      };
    }

    if (text.includes("TRIGGER_WRITE") && hasTool("Write")) {
      return {
        kind: "tool_use",
        preface: "Creating the requested verification file.",
        name: "Write",
        input: {
          file_path: path.join(this.workDir, "ci-write-test.txt"),
          content: "written-by-real-claude-ci\n",
        },
      };
    }

    if (text.includes("TRIGGER_ASK") && hasTool("AskUserQuestion")) {
      return {
        kind: "tool_use",
        preface: "Let me ask for your preference.",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which transport should Herdr Mobile prioritize first?",
              header: "Transport",
              multiSelect: false,
              options: [
                {
                  label: "Tailscale WS",
                  description: "Direct end-to-end encrypted WebSocket over Tailscale",
                },
                {
                  label: "LAN mDNS",
                  description: "Local Wi-Fi discovery with QR pairing token",
                },
              ],
            },
          ],
        },
      };
    }

    return { kind: "text", text: "DUMMY_READY_OK" };
  }
}

function containsToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block &&
      typeof block === "object" &&
      (block as { type?: string }).type === "tool_result",
  );
}

function extractLastUserText(
  messages: Array<{ role?: string; content?: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const texts: string[] = [];
      for (const block of m.content) {
        if (
          block &&
          typeof block === "object" &&
          (block as { type?: string }).type === "text" &&
          typeof (block as { text?: string }).text === "string"
        ) {
          texts.push((block as { text: string }).text);
        }
      }
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return "";
}
