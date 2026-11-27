import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DummyLlmServer } from "./helpers/dummyLlm.js";

describe("DummyLlmServer unified multi-protocol provider (Claude / Pi / Codex / agy)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createServer() {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "argali-dummy-llm-"));
    const server = new DummyLlmServer({ workDir });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      await fs.rm(workDir, { recursive: true, force: true });
    });
    return { server, workDir };
  }

  it("serves Anthropic Messages API (Claude Code & Pi) in JSON and SSE modes", async () => {
    const { server } = await createServer();

    const countRes = await fetch(`${server.baseUrl}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    });
    expect(countRes.status).toBe(200);
    expect(await countRes.json()).toEqual({ input_tokens: 128 });

    const sseRes = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        tools: [{ name: "Bash" }, { name: "Write" }, { name: "AskUserQuestion" }],
        messages: [{ role: "user", content: "TRIGGER_BASH" }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: message_start");
    expect(sseText).toContain('"name":"Bash"');
    expect(sseText).toContain("HERDR_CI_BASH_OK");
    expect(sseText).toContain("event: message_stop");

    const doneRes = await fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: false,
        tools: [{ name: "Bash" }],
        messages: [
          { role: "user", content: "TRIGGER_BASH" },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        ],
      }),
    });
    const doneJson = (await doneRes.json()) as { content: Array<{ text?: string }> };
    expect(doneJson.content[0]?.text).toBe("DUMMY_TOOL_COMPLETED");
  });

  it("serves OpenAI Responses API (Codex CLI & Pi) with multi-turn tool outputs", async () => {
    const { server } = await createServer();

    // Turn 1: TRIGGER_BASH -> exec_command (SSE)
    const turn1 = await fetch(`${server.openAiBaseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4",
        stream: true,
        tools: [
          { type: "function", name: "exec_command" },
          { type: "function", name: "request_user_input" },
        ],
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "TRIGGER_BASH" }] }],
      }),
    });
    expect(turn1.status).toBe(200);
    const turn1Sse = await turn1.text();
    expect(turn1Sse).toContain("event: response.created");
    expect(turn1Sse).toContain('"name":"exec_command"');
    expect(turn1Sse).toContain("require_escalated");
    expect(turn1Sse).toContain("event: response.completed");

    // Turn 1b: after function_call_output -> DUMMY_TOOL_COMPLETED
    const turn1Done = await fetch(`${server.openAiBaseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4",
        stream: false,
        tools: [{ type: "function", name: "exec_command" }],
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "TRIGGER_BASH" }] },
          { type: "function_call_output", call_id: "call_1", output: "HERDR_CI_BASH_OK" },
        ],
      }),
    });
    const turn1DoneJson = (await turn1Done.json()) as {
      output: Array<{ content?: Array<{ text?: string }> }>;
    };
    expect(turn1DoneJson.output[0]?.content?.[0]?.text).toBe("DUMMY_TOOL_COMPLETED");

    // Turn 2: new user message AFTER previous tool output triggers request_user_input
    const turn2 = await fetch(`${server.openAiBaseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4",
        stream: false,
        tools: [{ type: "function", name: "request_user_input" }],
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "TRIGGER_BASH" }] },
          { type: "function_call_output", call_id: "call_1", output: "HERDR_CI_BASH_OK" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "DUMMY_TOOL_COMPLETED" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "TRIGGER_ASK" }] },
        ],
      }),
    });
    const turn2Json = (await turn2.json()) as {
      output: Array<{ type: string; name?: string; arguments?: string }>;
    };
    const fc = turn2Json.output.find((o) => o.type === "function_call");
    expect(fc?.name).toBe("request_user_input");
    expect(fc?.arguments).toContain("Tailscale WS");
  });

  it("serves OpenAI Chat Completions API (Pi openai-completions & generic clients)", async () => {
    const { server } = await createServer();

    const modelsRes = await fetch(`${server.openAiBaseUrl}/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.some((m) => m.id === "dummy-model")).toBe(true);

    const sseRes = await fetch(`${server.openAiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "dummy-model",
        stream: true,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "TRIGGER_BASH" }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('"name":"bash"');
    expect(sseText).toContain("HERDR_CI_BASH_OK");
    expect(sseText).toContain("data: [DONE]");

    const doneRes = await fetch(`${server.openAiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "dummy-model",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [
          { role: "user", content: "TRIGGER_BASH" },
          { role: "tool", tool_call_id: "call_1", content: "HERDR_CI_BASH_OK" },
        ],
      }),
    });
    const doneJson = (await doneRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(doneJson.choices[0]?.message.content).toBe("DUMMY_TOOL_COMPLETED");
  });

  it("serves Google Gemini generateContent & streamGenerateContent APIs (agy / Gemini)", async () => {
    const { server } = await createServer();

    const genRes = await fetch(
      `${server.baseUrl}/v1beta/models/gemini-2.5-pro:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tools: [
            {
              functionDeclarations: [
                { name: "run_command" },
                { name: "write_file" },
                { name: "ask_question" },
              ],
            },
          ],
          contents: [{ role: "user", parts: [{ text: "TRIGGER_ASK" }] }],
        }),
      },
    );
    expect(genRes.status).toBe(200);
    const genJson = (await genRes.json()) as {
      candidates: Array<{ content: { parts: Array<{ functionCall?: { name: string; args: unknown } }> } }>;
    };
    const fnCall = genJson.candidates[0]?.content.parts.find((p) => p.functionCall)?.functionCall;
    expect(fnCall?.name).toBe("ask_question");

    const sseRes = await fetch(
      `${server.baseUrl}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tools: [{ functionDeclarations: [{ name: "run_command" }] }],
          contents: [
            { role: "user", parts: [{ text: "TRIGGER_BASH" }] },
            { role: "user", parts: [{ functionResponse: { name: "run_command", response: { ok: true } } }] },
          ],
        }),
      },
    );
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain("data: ");
    expect(sseText).toContain("DUMMY_TOOL_COMPLETED");

    expect(server.requests.map((r) => r.protocol)).toEqual(["google-gemini", "google-gemini"]);
  });
});
