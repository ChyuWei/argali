import http from "node:http";
import path from "node:path";

export type DummyLlmProtocol =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-chat"
  | "google-gemini"
  | "other";

export interface DummyRequestLog {
  protocol: DummyLlmProtocol;
  method: string;
  path: string;
  model?: string;
  stream?: boolean;
  toolNames: string[];
  lastUserText: string;
  hasToolResult: boolean;
  action: string;
}

export type DummyDecision =
  | { kind: "text"; text: string }
  | { kind: "tool_use"; preface: string; name: string; input: Record<string, unknown> };

export interface DummyDecisionContext {
  protocol: DummyLlmProtocol;
  toolNames: string[];
  lastUserText: string;
  hasToolResult: boolean;
  workDir: string;
}

export interface DummyLlmOptions {
  workDir: string;
  /** Optional custom turn decider; return null/undefined to fall back to built-in triggers. */
  decide?: (ctx: DummyDecisionContext) => DummyDecision | null | undefined;
}

/**
 * Unified local deterministic LLM provider for CI & parser testing across multiple CLIs.
 *
 * Speaks four wire protocols on a single localhost HTTP server:
 *  - Anthropic Messages API:    POST /v1/messages, POST /v1/messages/count_tokens  (Claude Code, Pi)
 *  - OpenAI Responses API:      POST /v1/responses                                (Codex CLI, Pi)
 *  - OpenAI Chat Completions:   POST /v1/chat/completions, GET /v1/models         (Pi, OpenAI-compatible CLIs)
 *  - Google Gemini API:         POST /v1beta/models/:m:generateContent / :streamGenerateContent (Gemini / agy / Pi)
 *
 * Zero external network calls, zero API cost, 100% deterministic tool calls & approval prompts.
 */
export class DummyLlmServer {
  readonly workDir: string;
  readonly requests: DummyRequestLog[] = [];
  private readonly customDecide?: DummyLlmOptions["decide"];
  private server: http.Server | null = null;
  private _port = 0;
  private seq = 1;

  constructor(options: DummyLlmOptions) {
    this.workDir = options.workDir;
    this.customDecide = options.decide;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get openAiBaseUrl(): string {
    return `${this.baseUrl}/v1`;
  }

  /** Build isolated Pi models.json pointing at this local DummyLlmServer. */
  piModelsConfig(api: "anthropic-messages" | "openai-responses" | "openai-completions" = "anthropic-messages") {
    const baseUrl = api === "anthropic-messages" ? this.baseUrl : this.openAiBaseUrl;
    return {
      providers: {
        dummy: {
          baseUrl,
          apiKey: "dummy-pi-key",
          api,
          models: [
            {
              id: "dummy-model",
              name: "Dummy Model",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4_096,
            },
          ],
        },
      },
    };
  }

  /** Build isolated Codex config.toml pointing at this local DummyLlmServer via Responses API. */
  codexConfigToml(options: { model?: string; approvalPolicy?: string; sandboxMode?: string } = {}): string {
    const model = options.model ?? "gpt-5.4";
    const approvalPolicy = options.approvalPolicy ?? "on-request";
    const sandboxMode = options.sandboxMode ?? "workspace-write";
    return [
      `model = "${model}"`,
      `model_provider = "dummy"`,
      `approval_policy = "${approvalPolicy}"`,
      `sandbox_mode = "${sandboxMode}"`,
      `check_for_update_on_startup = false`,
      ``,
      `[model_providers.dummy]`,
      `name = "Dummy"`,
      `base_url = "${this.openAiBaseUrl}"`,
      `wire_api = "responses"`,
      `env_key = "OPENAI_API_KEY"`,
      ``,
      `[projects."${this.workDir}"]`,
      `trust_level = "trusted"`,
      ``,
    ].join("\n");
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
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "dummy-model", object: "model", owned_by: "dummy" },
            { id: "gpt-5.4", object: "model", owned_by: "dummy" },
            { id: "claude-sonnet-4-6", object: "model", owned_by: "dummy" },
            { id: "gemini-2.5-pro", object: "model", owned_by: "dummy" },
          ],
        }),
      );
      return;
    }

    if (url.pathname.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 128 }));
      return;
    }

    if (method !== "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let body: Record<string, unknown> = {};
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "Bad JSON" } }));
        return;
      }
    }

    if (url.pathname.endsWith("/messages")) {
      this.handleAnthropicMessages(url, body, res);
      return;
    }

    if (url.pathname.endsWith("/responses")) {
      this.handleOpenAiResponses(url, body, res);
      return;
    }

    if (url.pathname.endsWith("/chat/completions")) {
      this.handleOpenAiChatCompletions(url, body, res);
      return;
    }

    const geminiMatch = url.pathname.match(/\/v1(?:beta)?\/models\/([^/:]+):(streamGenerateContent|generateContent)$/);
    if (geminiMatch) {
      this.handleGoogleGemini(url, geminiMatch[1], geminiMatch[2] === "streamGenerateContent", body, res);
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }

  // ---------------------------------------------------------------------------
  // Protocol 1: Anthropic Messages API (Claude Code, Pi)
  // ---------------------------------------------------------------------------

  private handleAnthropicMessages(
    url: URL,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): void {
    const model = typeof body.model === "string" ? body.model : "claude-sonnet-4-6";
    const stream = Boolean(body.stream);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools
      .map((t) => (t && typeof t === "object" ? (t as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === "string");

    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<{ role?: string; content?: unknown }>)
      : [];
    const lastMsg = messages[messages.length - 1];
    const hasToolResult = anthropicContainsToolResult(lastMsg?.content);
    const lastUserText = extractAnthropicLastUserText(messages);

    const decision = this.resolveDecision("anthropic-messages", url.pathname, model, stream, {
      toolNames,
      lastUserText,
      hasToolResult,
    });

    const id = this.seq++;
    const msgId = `msg_dummy_${id}`;
    const toolId = `toolu_dummy_${id}`;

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
              { type: "tool_use", id: toolId, name: decision.name, input: decision.input },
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

  // ---------------------------------------------------------------------------
  // Protocol 2: OpenAI Responses API (Codex CLI, Pi openai-responses)
  // ---------------------------------------------------------------------------

  private handleOpenAiResponses(
    url: URL,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): void {
    const model = typeof body.model === "string" ? body.model : "gpt-5.4";
    const stream = body.stream !== false;
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools
      .map((t) => (t && typeof t === "object" ? (t as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === "string");

    const inputItems = Array.isArray(body.input) ? body.input : [];
    const { lastUserText, hasToolResult } = inspectResponsesInput(inputItems);

    const decision = this.resolveDecision("openai-responses", url.pathname, model, stream, {
      toolNames,
      lastUserText,
      hasToolResult,
    });

    const id = this.seq++;
    const responseId = `resp_dummy_${id}`;
    const msgItemId = `msg_dummy_${id}`;
    const fcItemId = `fc_dummy_${id}`;
    const callId = `call_dummy_${id}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const usage = {
      input_tokens: 64,
      output_tokens: decision.kind === "tool_use" ? 42 : 18,
      total_tokens: decision.kind === "tool_use" ? 106 : 82,
    };

    const outputItems: unknown[] = [];
    if (decision.kind === "tool_use") {
      if (decision.preface) {
        outputItems.push({
          id: msgItemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: decision.preface, annotations: [] }],
        });
      }
      outputItems.push({
        id: fcItemId,
        type: "function_call",
        status: "completed",
        call_id: callId,
        name: decision.name,
        arguments: JSON.stringify(decision.input),
      });
    } else {
      outputItems.push({
        id: msgItemId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: decision.text, annotations: [] }],
      });
    }

    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: responseId,
          object: "response",
          created_at: createdAt,
          status: "completed",
          model,
          output: outputItems,
          usage,
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    let seqNum = 0;
    const sendEvent = (type: string, payload: Record<string, unknown>) => {
      const data = { type, sequence_number: seqNum++, ...payload };
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const baseResponse = {
      id: responseId,
      object: "response",
      created_at: createdAt,
      model,
      output: [],
    };

    sendEvent("response.created", { response: { ...baseResponse, status: "in_progress" } });
    sendEvent("response.in_progress", { response: { ...baseResponse, status: "in_progress" } });

    let outputIndex = 0;

    if (decision.kind === "tool_use") {
      if (decision.preface) {
        const msgInProgress = {
          id: msgItemId,
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        };
        sendEvent("response.output_item.added", { output_index: outputIndex, item: msgInProgress });
        sendEvent("response.content_part.added", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        sendEvent("response.output_text.delta", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          delta: decision.preface,
        });
        sendEvent("response.output_text.done", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          text: decision.preface,
        });
        sendEvent("response.content_part.done", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: "output_text", text: decision.preface, annotations: [] },
        });
        sendEvent("response.output_item.done", {
          output_index: outputIndex,
          item: outputItems[0],
        });
        outputIndex++;
      }

      const argsJson = JSON.stringify(decision.input);
      sendEvent("response.output_item.added", {
        output_index: outputIndex,
        item: {
          id: fcItemId,
          type: "function_call",
          status: "in_progress",
          call_id: callId,
          name: decision.name,
          arguments: "",
        },
      });
      sendEvent("response.function_call_arguments.delta", {
        item_id: fcItemId,
        output_index: outputIndex,
        delta: argsJson,
      });
      sendEvent("response.function_call_arguments.done", {
        item_id: fcItemId,
        output_index: outputIndex,
        name: decision.name,
        arguments: argsJson,
      });
      sendEvent("response.output_item.done", {
        output_index: outputIndex,
        item: outputItems[outputIndex],
      });
    } else {
      sendEvent("response.output_item.added", {
        output_index: 0,
        item: {
          id: msgItemId,
          type: "message",
          status: "in_progress",
          role: "assistant",
          content: [],
        },
      });
      sendEvent("response.content_part.added", {
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      sendEvent("response.output_text.delta", {
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        delta: decision.text,
      });
      sendEvent("response.output_text.done", {
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        text: decision.text,
      });
      sendEvent("response.content_part.done", {
        item_id: msgItemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: decision.text, annotations: [] },
      });
      sendEvent("response.output_item.done", {
        output_index: 0,
        item: outputItems[0],
      });
    }

    sendEvent("response.completed", {
      response: {
        ...baseResponse,
        status: "completed",
        output: outputItems,
        usage,
      },
    });
    res.end();
  }

  // ---------------------------------------------------------------------------
  // Protocol 3: OpenAI Chat Completions API (Pi openai-completions, generic)
  // ---------------------------------------------------------------------------

  private handleOpenAiChatCompletions(
    url: URL,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): void {
    const model = typeof body.model === "string" ? body.model : "dummy-model";
    const stream = Boolean(body.stream);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools
      .map((t) => {
        if (!t || typeof t !== "object") return undefined;
        const obj = t as { name?: unknown; function?: { name?: unknown } };
        return typeof obj.function?.name === "string"
          ? obj.function.name
          : typeof obj.name === "string"
            ? obj.name
            : undefined;
      })
      .filter((n): n is string => typeof n === "string");

    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<{ role?: string; content?: unknown }>)
      : [];
    const { lastUserText, hasToolResult } = inspectOpenAiChatMessages(messages);

    const decision = this.resolveDecision("openai-chat", url.pathname, model, stream, {
      toolNames,
      lastUserText,
      hasToolResult,
    });

    const id = this.seq++;
    const chatId = `chatcmpl_dummy_${id}`;
    const callId = `call_dummy_${id}`;
    const created = Math.floor(Date.now() / 1000);
    const usage = { prompt_tokens: 64, completion_tokens: 24, total_tokens: 88 };

    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" });
      if (decision.kind === "tool_use") {
        res.end(
          JSON.stringify({
            id: chatId,
            object: "chat.completion",
            created,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: decision.preface || null,
                  tool_calls: [
                    {
                      id: callId,
                      type: "function",
                      function: {
                        name: decision.name,
                        arguments: JSON.stringify(decision.input),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage,
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id: chatId,
            object: "chat.completion",
            created,
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: decision.text },
                finish_reason: "stop",
              },
            ],
            usage,
          }),
        );
      }
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null, withUsage = false) => {
      res.write(
        `data: ${JSON.stringify({
          id: chatId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(withUsage ? { usage } : {}),
        })}\n\n`,
      );
    };

    if (decision.kind === "tool_use") {
      if (decision.preface) {
        sendChunk({ role: "assistant", content: decision.preface });
      } else {
        sendChunk({ role: "assistant", content: null });
      }
      sendChunk({
        tool_calls: [
          {
            index: 0,
            id: callId,
            type: "function",
            function: {
              name: decision.name,
              arguments: JSON.stringify(decision.input),
            },
          },
        ],
      });
      sendChunk({}, "tool_calls", true);
    } else {
      sendChunk({ role: "assistant", content: decision.text });
      sendChunk({}, "stop", true);
    }

    res.write("data: [DONE]\n\n");
    res.end();
  }

  // ---------------------------------------------------------------------------
  // Protocol 4: Google Gemini API (generateContent / streamGenerateContent)
  // ---------------------------------------------------------------------------

  private handleGoogleGemini(
    url: URL,
    model: string,
    isStreamEndpoint: boolean,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): void {
    const stream = isStreamEndpoint || url.searchParams.get("alt") === "sse";
    const toolNames: string[] = [];
    if (Array.isArray(body.tools)) {
      for (const toolEntry of body.tools) {
        if (!toolEntry || typeof toolEntry !== "object") continue;
        const decls = (toolEntry as { functionDeclarations?: unknown; function_declarations?: unknown })
          .functionDeclarations ??
          (toolEntry as { function_declarations?: unknown }).function_declarations;
        if (Array.isArray(decls)) {
          for (const d of decls) {
            if (d && typeof d === "object" && typeof (d as { name?: unknown }).name === "string") {
              toolNames.push((d as { name: string }).name);
            }
          }
        }
      }
    }

    const contents = Array.isArray(body.contents)
      ? (body.contents as Array<{ role?: string; parts?: unknown[] }>)
      : [];
    const { lastUserText, hasToolResult } = inspectGeminiContents(contents);

    const decision = this.resolveDecision("google-gemini", url.pathname, model, stream, {
      toolNames,
      lastUserText,
      hasToolResult,
    });

    const parts: unknown[] =
      decision.kind === "tool_use"
        ? [
            ...(decision.preface ? [{ text: decision.preface }] : []),
            { functionCall: { name: decision.name, args: decision.input } },
          ]
        : [{ text: decision.text }];

    const payload = {
      candidates: [
        {
          content: { role: "model", parts },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 64,
        candidatesTokenCount: decision.kind === "tool_use" ? 32 : 16,
        totalTokenCount: decision.kind === "tool_use" ? 96 : 80,
      },
      modelVersion: model,
    };

    if (isStreamEndpoint && url.searchParams.get("alt") === "sse") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(isStreamEndpoint ? [payload] : payload));
  }

  // ---------------------------------------------------------------------------
  // Shared deterministic trigger engine across Claude / Pi / Codex / agy
  // ---------------------------------------------------------------------------

  private resolveDecision(
    protocol: DummyLlmProtocol,
    reqPath: string,
    model: string,
    stream: boolean,
    ctx: { toolNames: string[]; lastUserText: string; hasToolResult: boolean },
  ): DummyDecision {
    const decision =
      this.customDecide?.({ ...ctx, protocol, workDir: this.workDir }) ??
      this.defaultDecide(ctx);

    this.requests.push({
      protocol,
      method: "POST",
      path: reqPath,
      model,
      stream,
      toolNames: ctx.toolNames,
      lastUserText: ctx.lastUserText.slice(0, 120),
      hasToolResult: ctx.hasToolResult,
      action: decision.kind === "tool_use" ? `tool_use:${decision.name}` : "text",
    });

    return decision;
  }

  private defaultDecide(ctx: {
    toolNames: string[];
    lastUserText: string;
    hasToolResult: boolean;
  }): DummyDecision {
    if (ctx.hasToolResult) {
      return { kind: "text", text: "DUMMY_TOOL_COMPLETED" };
    }

    const text = ctx.lastUserText;
    const hasTool = (name: string) => ctx.toolNames.includes(name);

    if (text.includes("TRIGGER_BASH")) {
      const cmd = "touch herdr-ci-bash.ok && echo HERDR_CI_BASH_OK";
      if (hasTool("Bash")) {
        return {
          kind: "tool_use",
          preface: "Running requested verification shell command.",
          name: "Bash",
          input: {
            command: cmd,
            description: "Create CI marker file and print confirmation",
          },
        };
      }
      if (hasTool("exec_command")) {
        return {
          kind: "tool_use",
          preface: "Running requested verification shell command.",
          name: "exec_command",
          input: {
            cmd,
            workdir: this.workDir,
            sandbox_permissions: "require_escalated",
            justification: "Create CI marker file and print confirmation",
          },
        };
      }
      if (hasTool("bash")) {
        return {
          kind: "tool_use",
          preface: "Running requested verification shell command.",
          name: "bash",
          input: { command: cmd },
        };
      }
      if (hasTool("run_command")) {
        return {
          kind: "tool_use",
          preface: "Running requested verification shell command.",
          name: "run_command",
          input: {
            CommandLine: cmd,
            WaitMsBeforeAsync: 5000,
            toolSummary: "Create CI marker file",
          },
        };
      }
    }

    if (text.includes("TRIGGER_WRITE")) {
      const filePath = path.join(this.workDir, "ci-write-test.txt");
      if (hasTool("Write")) {
        return {
          kind: "tool_use",
          preface: "Creating the requested verification file.",
          name: "Write",
          input: {
            file_path: filePath,
            content: "written-by-real-claude-ci\n",
          },
        };
      }
      if (hasTool("write")) {
        return {
          kind: "tool_use",
          preface: "Creating the requested verification file.",
          name: "write",
          input: {
            path: filePath,
            content: "written-by-real-pi-ci\n",
          },
        };
      }
      if (hasTool("write_file")) {
        return {
          kind: "tool_use",
          preface: "Creating the requested verification file.",
          name: "write_file",
          input: {
            Path: filePath,
            Content: "written-by-real-agy-ci\n",
            Overwrite: true,
          },
        };
      }
    }

    if (text.includes("TRIGGER_ASK")) {
      if (hasTool("AskUserQuestion")) {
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
      if (hasTool("request_user_input")) {
        return {
          kind: "tool_use",
          preface: "Let me ask for your preference.",
          name: "request_user_input",
          input: {
            questions: [
              {
                id: "transport",
                header: "Transport",
                question: "Which transport should Herdr Mobile prioritize first?",
                options: [
                  {
                    label: "Tailscale WS (Recommended)",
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
      if (hasTool("ask_question")) {
        return {
          kind: "tool_use",
          preface: "Let me ask for your preference.",
          name: "ask_question",
          input: {
            questions: [
              {
                question: "Which transport should Herdr Mobile prioritize first?",
                options: [
                  "(Recommended) Tailscale WS",
                  "LAN mDNS",
                ],
              },
            ],
          },
        };
      }
    }

    return { kind: "text", text: "DUMMY_READY_OK" };
  }
}

function anthropicContainsToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block &&
      typeof block === "object" &&
      (block as { type?: string }).type === "tool_result",
  );
}

function extractAnthropicLastUserText(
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

function inspectResponsesInput(items: unknown[]): { lastUserText: string; hasToolResult: boolean } {
  let lastUserIdx = -1;
  let lastUserText = "";
  let lastToolOutputIdx = -1;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as { type?: string; role?: string; content?: unknown };
    if (obj.type === "function_call_output" || obj.type === "custom_tool_call_output") {
      lastToolOutputIdx = i;
      continue;
    }
    if (obj.role === "user") {
      const text = extractTextFromContent(obj.content);
      if (text) {
        lastUserIdx = i;
        lastUserText = text;
      }
    }
  }

  return {
    lastUserText,
    hasToolResult: lastToolOutputIdx > lastUserIdx,
  };
}

function inspectOpenAiChatMessages(
  messages: Array<{ role?: string; content?: unknown }>,
): { lastUserText: string; hasToolResult: boolean } {
  let lastUserIdx = -1;
  let lastUserText = "";
  let lastToolIdx = -1;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "tool") {
      lastToolIdx = i;
    } else if (m?.role === "user") {
      const text = extractTextFromContent(m.content);
      if (text) {
        lastUserIdx = i;
        lastUserText = text;
      }
    }
  }

  return {
    lastUserText,
    hasToolResult: lastToolIdx > lastUserIdx,
  };
}

function inspectGeminiContents(
  contents: Array<{ role?: string; parts?: unknown[] }>,
): { lastUserText: string; hasToolResult: boolean } {
  let lastUserIdx = -1;
  let lastUserText = "";
  let lastFuncRespIdx = -1;

  for (let i = 0; i < contents.length; i++) {
    const entry = contents[i];
    const parts = Array.isArray(entry?.parts) ? entry.parts : [];
    let hasFuncResp = false;
    const texts: string[] = [];
    for (const p of parts) {
      if (!p || typeof p !== "object") continue;
      const obj = p as { text?: unknown; functionResponse?: unknown };
      if (obj.functionResponse) hasFuncResp = true;
      if (typeof obj.text === "string" && obj.text.trim()) texts.push(obj.text);
    }
    if (hasFuncResp) {
      lastFuncRespIdx = i;
    } else if (entry?.role !== "model" && texts.length > 0) {
      lastUserIdx = i;
      lastUserText = texts.join("\n");
    }
  }

  return {
    lastUserText,
    hasToolResult: lastFuncRespIdx > lastUserIdx,
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const obj = part as { type?: string; text?: unknown };
    if (
      (obj.type === "text" || obj.type === "input_text" || obj.type === "output_text" || !obj.type) &&
      typeof obj.text === "string"
    ) {
      texts.push(obj.text);
    }
  }
  return texts.join("\n");
}
