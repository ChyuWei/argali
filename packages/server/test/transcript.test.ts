import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectCliHint,
  encodeClaudeProjectDir,
  encodePiSessionDir,
  parseAgyJsonl,
  parseClaudeJsonl,
  parsePiJsonl,
} from "@argali/parsers";
import { TranscriptReader } from "../src/transcript/reader.js";

describe("JSONL transcript parsers, on-demand details, Ask extraction, and agy support", () => {
  it("parses Claude Code JSONL with lightweight steps, lazy details, diff stats, and AskUserQuestion", () => {
    expect(encodeClaudeProjectDir("/Users/dev/my.app")).toBe("-Users-dev-my-app");

    const raw = [
      JSON.stringify({
        type: "user",
        uuid: "u-meta",
        isMeta: true,
        message: { role: "user", content: "ignored meta" },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        sessionId: "sess-claude-1",
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: "Run tests and fix failures" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1a",
        sessionId: "sess-claude-1",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "thinking", thinking: "Let me edit and run vitest." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1b",
        sessionId: "sess-claude-1",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "tool_use",
              id: "tool_edit",
              name: "Edit",
              input: {
                file_path: "src/app.ts",
                old_string: "const a = 1;",
                new_string: "const a = 2;\nconst b = 3;",
              },
            },
            { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "npm test" } },
            { type: "text", text: "Running the test suite now." },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-2",
        sessionId: "sess-claude-1",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool_edit", content: "OK" },
            { type: "tool_result", tool_use_id: "tool_1", content: "11 passed", is_error: false },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-ask",
        sessionId: "sess-claude-1",
        message: {
          id: "msg_02",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "ask_1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    header: "Transport",
                    question: "Which transport should we use?",
                    multiSelect: false,
                    options: [
                      { label: "(Recommended) Tailscale", description: "Direct encrypted mesh" },
                      { label: "LAN only", description: "Local Wi-Fi" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "system",
        uuid: "s-1",
        subtype: "compact_boundary",
      }),
    ].join("\n");

    const parsed = parseClaudeJsonl(raw);
    expect(parsed.sessionId).toBe("sess-claude-1");
    expect(parsed.entries.length).toBe(3);
    expect(parsed.entries[0]).toMatchObject({ kind: "user", text: "Run tests and fix failures" });

    const assistant = parsed.entries[1];
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.thinking).toContain("vitest");
      expect(assistant.text).toBe("Running the test suite now.");
      expect(assistant.tools).toHaveLength(2);
      expect(assistant.tools[0]).toMatchObject({
        id: "tool_edit",
        kind: "edit",
        summary: "src/app.ts",
        added: 2,
        deleted: 1,
        status: "done",
      });
      expect(assistant.tools[1]).toMatchObject({
        id: "tool_1",
        kind: "run",
        summary: "npm test",
        status: "done",
      });
    }

    // Detail map holds full output & diff lines on demand
    expect(parsed.details["tool_1"]?.output).toBe("11 passed");
    expect(parsed.details["tool_edit"]?.diffLines).toEqual([
      "-const a = 1;",
      "+const a = 2;",
      "+const b = 3;",
    ]);

    // Unresolved AskUserQuestion surfaces cleanly as activeAsk
    expect(parsed.activeAsk).toMatchObject({
      id: "ask_1",
      sourceCli: "claude",
      questions: [
        {
          header: "Transport",
          text: "Which transport should we use?",
          options: [
            { label: "Tailscale", description: "Direct encrypted mesh", recommended: true },
            { label: "LAN only", description: "Local Wi-Fi" },
          ],
        },
      ],
    });

    expect(parsed.entries[2]).toMatchObject({ kind: "system", text: "上下文已压缩" });
  });

  it("parses Pi tree-structured JSONL following only the active branch", () => {
    expect(encodePiSessionDir("/Users/dev/herdr")).toBe("--Users-dev-herdr--");

    const raw = [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-9", cwd: "/Users/dev/herdr" }),
      JSON.stringify({
        type: "model_change",
        id: "e1",
        parentId: null,
        provider: "anthropic",
        modelId: "claude-opus-4-7",
      }),
      JSON.stringify({
        type: "message",
        id: "e2",
        parentId: "e1",
        message: { role: "user", content: "Hello Pi" },
      }),
      // Abandoned branch off e2
      JSON.stringify({
        type: "message",
        id: "e-old",
        parentId: "e2",
        message: { role: "assistant", content: [{ type: "text", text: "ABANDONED" }] },
      }),
      // Active branch off e2
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "README.md" } }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e4",
        parentId: "e3",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "# Argali" }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "e5",
        parentId: "e4",
        message: { role: "assistant", content: [{ type: "text", text: "Read complete." }] },
      }),
    ].join("\n");

    const parsed = parsePiJsonl(raw);
    expect(parsed.sessionId).toBe("pi-sess-9");
    expect(parsed.entries.some((e) => e.kind === "assistant" && e.text.includes("ABANDONED"))).toBe(
      false,
    );
    expect(parsed.entries).toHaveLength(3);
    expect(parsed.entries[0]).toMatchObject({ kind: "user", text: "Hello Pi" });
    expect(parsed.entries[1]).toMatchObject({
      kind: "assistant",
      model: "claude-opus-4-7",
      tools: [
        {
          id: "tc1",
          kind: "read",
          name: "read",
          summary: "README.md",
          status: "done",
        },
      ],
    });
    expect(parsed.details["tc1"]?.output).toBe("# Argali");
    expect(parsed.entries[2]).toMatchObject({ kind: "assistant", text: "Read complete." });
  });

  it("parses Antigravity (agy) transcript.jsonl including stringified args, FIFO tool results, and ask_question", () => {
    expect(detectCliHint(["zsh"], undefined, { pid: 99, name: "agy", argv: ["agy"] })).toBe("agy");

    const raw = [
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-27T06:00:00Z",
        content: "<USER_REQUEST>\nFix login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Checking login.ts first",
        content: "Looking at login.ts.",
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify("/repo/src/login.ts"),
              Target: JSON.stringify("return false;"),
              Replacement: JSON.stringify("return true;\n// ok"),
            },
          },
          {
            name: "run_command",
            args: { CommandLine: JSON.stringify("npm test") },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-11-27\nCompleted At: 2026-11-27\nMade 1 replacement in /repo/src/login.ts starting at line 10 (+2/-1 lines).",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-11-27\nCommand exited with code 0.\n\nAll tests passed.",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                {
                  question: "Deploy to staging now?",
                  is_multi_select: false,
                  options: ["(Recommended) Yes, deploy", "Wait"],
                },
              ]),
            },
          },
        ],
      }),
    ].join("\n");

    const parsed = parseAgyJsonl(raw, "11111111-2222-3333-4444-555555555555");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({ kind: "user", text: "Fix login bug" });
    const reply = parsed.entries[1];
    expect(reply.kind).toBe("assistant");
    if (reply.kind === "assistant") {
      expect(reply.thinking).toContain("login.ts");
      expect(reply.tools).toHaveLength(2);
      expect(reply.tools[0]).toMatchObject({
        id: "2.0",
        kind: "edit",
        summary: "/repo/src/login.ts",
        added: 2,
        deleted: 1,
        status: "done",
      });
      expect(reply.tools[1]).toMatchObject({
        id: "2.1",
        kind: "run",
        summary: "npm test",
        status: "done",
      });
    }
    expect(parsed.details["2.1"]?.output).toContain("All tests passed.");
    expect(parsed.activeAsk).toMatchObject({
      sourceCli: "agy",
      questions: [
        {
          text: "Deploy to staging now?",
          options: [
            { label: "Yes, deploy", recommended: true },
            { label: "Wait" },
          ],
        },
      ],
    });
  });

  it("locates Claude and agy (via presence lock) JSONL files and serves on-demand step details", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-transcript-test-"));
    try {
      // 1. Claude disk location & cache
      const cwd = "/tmp/demo-project";
      const claudeDir = path.join(tmpRoot, "claude");
      const projDir = path.join(claudeDir, "projects", encodeClaudeProjectDir(cwd));
      await fs.mkdir(projDir, { recursive: true });
      const file = path.join(projDir, "abc-123.jsonl");
      await fs.writeFile(
        file,
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "abc-123",
          message: { role: "user", content: "First message" },
        }) + "\n",
        "utf8",
      );

      // 2. agy presence lock -> brain/<uuid>/.system_generated/logs/transcript.jsonl
      const agyDir = path.join(tmpRoot, "agy");
      const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const lockFile = path.join(agyDir, "presence", `${convId}.lock`);
      const agyTranscript = path.join(
        agyDir,
        "brain",
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      await fs.mkdir(path.dirname(lockFile), { recursive: true });
      await fs.mkdir(path.dirname(agyTranscript), { recursive: true });
      await fs.writeFile(lockFile, "", "utf8");
      await fs.writeFile(
        agyTranscript,
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            content: "<USER_REQUEST>Check status</USER_REQUEST>",
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            content: "Checking now.",
            tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git status") } }],
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: "nothing to commit",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const reader = new TranscriptReader({
        claudeConfigDir: claudeDir,
        agyDir,
        openFilesProvider: async () => [lockFile],
      });

      const first = await reader.read({
        address: "t1",
        cliHint: "claude",
        cwd,
        argv: ["claude"],
        mode: "herdr",
      });
      expect(first.changed).toBe(true);
      expect(first.snapshot.entries).toHaveLength(1);

      const second = await reader.read({
        address: "t1",
        cliHint: "claude",
        cwd,
        argv: ["claude"],
        mode: "herdr",
      });
      expect(second.changed).toBe(false);

      const agyRead = await reader.read({
        address: "t15",
        cliHint: "agy",
        cwd,
        argv: ["agy"],
        pid: 12345,
        mode: "herdr",
      });
      expect(agyRead.snapshot.source).toBe("jsonl");
      expect(agyRead.snapshot.sessionId).toBe(convId);
      expect(agyRead.snapshot.entries).toHaveLength(2);

      const detail = await reader.getStepDetail(
        {
          address: "t15",
          cliHint: "agy",
          cwd,
          argv: ["agy"],
          pid: 12345,
          mode: "herdr",
        },
        "1.0",
      );
      expect(detail).toMatchObject({
        id: "1.0",
        kind: "run",
        command: "git status",
        output: "nothing to commit",
        status: "done",
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
