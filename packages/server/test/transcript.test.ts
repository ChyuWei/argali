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
  parseCodexJsonl,
  parsePiJsonl,
} from "@argali/parsers";
import { TranscriptReader } from "../src/transcript/reader.js";
import { MockHerdrCore } from "../src/mock/mockCore.js";
import { LensManager } from "../src/manager.js";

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

  it("parses Codex rollout JSONL with deduping, context filtering, apply_patch diff, item_completed, and request_user_input", () => {
    const raw = [
      JSON.stringify({
        timestamp: "2026-11-27T07:00:00Z",
        type: "session_meta",
        payload: { id: "11111111-2222-3333-4444-555555555555", cwd: "/repo/demo", cli_version: "0.167.1" },
      }),
      // Context-only envelopes should be filtered out
      JSON.stringify({
        timestamp: "2026-11-27T07:00:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "<environment_context><cwd>/repo/demo</cwd></environment_context>" },
          ],
        },
      }),
      // Same user prompt emitted in both event_msg and response_item -> deduplicated to 1 user bubble
      JSON.stringify({
        timestamp: "2026-11-27T07:00:02Z",
        type: "event_msg",
        payload: { type: "user_message", kind: "plain", message: "Patch router.ts and run tests" },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:02.200Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Patch router.ts and run tests" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:03Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "Reasoning",
            id: "r-1",
            summary_text: ["Inspecting router.ts retry backoff"],
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:04Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call_patch_1",
          name: "apply_patch",
          input: [
            "*** Begin Patch",
            "*** Update File: src/router.ts",
            "@@",
            "-const retry = 1000;",
            "+const retry = 800;",
            "+const maxRetry = 8000;",
            "*** End Patch",
          ].join("\n"),
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:05Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call_patch_1",
          output: "Success. Updated src/router.ts",
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:06Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "CommandExecution",
            id: "cmd_1",
            command: ["/bin/zsh", "-lc", "npm test"],
            status: "completed",
            exit_code: 0,
            aggregated_output: "16 passed",
          },
        },
      }),
      // Same assistant text in event_msg and response_item -> deduplicated
      JSON.stringify({
        timestamp: "2026-11-27T07:00:07Z",
        type: "event_msg",
        payload: { type: "agent_message", phase: "final_answer", message: "Updated router.ts and verified tests." },
      }),
      JSON.stringify({
        timestamp: "2026-11-27T07:00:07.100Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Updated router.ts and verified tests." }],
        },
      }),
      // Unresolved Plan-mode request_user_input -> activeAsk
      JSON.stringify({
        timestamp: "2026-11-27T07:00:08Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "ask_codex_1",
          name: "request_user_input_async",
          arguments: JSON.stringify({
            questions: [
              {
                title: "Push branch after verification?",
                options: [
                  { label: "(Recommended) Keep local", description: "Wait for review" },
                  { label: "Push now", description: "Push to origin/main" },
                ],
              },
            ],
          }),
        },
      }),
    ].join("\n");

    const parsed = parseCodexJsonl(raw);
    expect(parsed.sessionId).toBe("11111111-2222-3333-4444-555555555555");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({ kind: "user", text: "Patch router.ts and run tests" });

    const reply = parsed.entries[1];
    expect(reply.kind).toBe("assistant");
    if (reply.kind === "assistant") {
      expect(reply.thinking).toContain("Inspecting router.ts");
      expect(reply.text).toBe("Updated router.ts and verified tests.");
      expect(reply.tools).toHaveLength(2);
      expect(reply.tools[0]).toMatchObject({
        id: "call_patch_1",
        kind: "edit",
        summary: "src/router.ts",
        added: 2,
        deleted: 1,
        status: "done",
      });
      expect(reply.tools[1]).toMatchObject({
        id: "cmd_1",
        kind: "run",
        summary: "npm test",
        status: "done",
      });
    }

    expect(parsed.details["call_patch_1"]?.diffLines).toContain("+const maxRetry = 8000;");
    expect(parsed.details["cmd_1"]?.output).toBe("16 passed");
    expect(parsed.activeAsk).toMatchObject({
      id: "ask_codex_1",
      sourceCli: "codex",
      questions: [
        {
          text: "Push branch after verification?",
          options: [
            { label: "Keep local", description: "Wait for review", recommended: true },
            { label: "Push now", description: "Push to origin/main" },
          ],
        },
      ],
    });
  });

  it("enforces strict Codex identity: prevents same-cwd cross-wiring, rejects fd/resume conflicts, and allows exact matches", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "argali-codex-locate-"));
    try {
      const codexHome = path.join(tmpRoot, ".codex");
      const dayDir = path.join(codexHome, "sessions", "2026", "11", "27");
      await fs.mkdir(dayDir, { recursive: true });

      const projectCwd = path.join(tmpRoot, "my-repo");
      await fs.mkdir(projectCwd, { recursive: true });

      const oldId = "aaaaaaaa-1111-2222-3333-444444444444";
      const newId = "dddddddd-1111-2222-3333-444444444444";
      const subId = "bbbbbbbb-1111-2222-3333-444444444444";

      const oldFile = path.join(dayDir, `rollout-2026-11-27T10-00-00-${oldId}.jsonl`);
      const newFile = path.join(dayDir, `rollout-2026-11-27T10-05-00-${newId}.jsonl`);
      const subFile = path.join(dayDir, `rollout-2026-11-27T10-06-00-${subId}.jsonl`);

      await fs.writeFile(
        oldFile,
        [
          JSON.stringify({ type: "session_meta", payload: { id: oldId, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Old thread msg" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Old reply" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      await new Promise((r) => setTimeout(r, 20));
      await fs.writeFile(
        newFile,
        [
          JSON.stringify({ type: "session_meta", payload: { id: newId, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "New thread msg" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.writeFile(
        subFile,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id: subId, cwd: projectCwd, source: { subagent: { parent: oldId } } },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Subagent task" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      // 1. Same-cwd parallel terminals with no held fd and no explicit resumeId -> MUST NOT guess/cross-wire
      const readerNoFd = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => [],
      });
      const parallelA = await readerNoFd.read({
        address: "t-codex-a",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex"],
        pid: 4201,
        mode: "herdr",
      });
      const parallelB = await readerNoFd.read({
        address: "t-codex-b",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex"],
        pid: 4202,
        mode: "herdr",
      });
      expect(parallelA.snapshot.source).toBe("none");
      expect(parallelB.snapshot.source).toBe("none");

      // 2. Single held fd conflicts with explicit argv resume ID -> MUST reject (keep VT)
      const readerConflictSingle = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => [newFile],
      });
      const conflictSingle = await readerConflictSingle.read({
        address: "t-codex-conflict-1",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex", "resume", oldId],
        pid: 4203,
        mode: "herdr",
      });
      expect(conflictSingle.snapshot.source).toBe("none");

      // 3. Multiple root fds without matching explicit ID -> MUST reject (never fall back to mtime)
      const readerMultiFd = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => [oldFile, newFile],
      });
      const multiNoId = await readerMultiFd.read({
        address: "t-codex-multi-noid",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex"],
        pid: 4204,
        mode: "herdr",
      });
      expect(multiNoId.snapshot.source).toBe("none");

      const multiMismatchId = await readerMultiFd.read({
        address: "t-codex-multi-mismatch",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex", "resume", "99999999-1111-2222-3333-444444444444"],
        pid: 4205,
        mode: "herdr",
      });
      expect(multiMismatchId.snapshot.source).toBe("none");

      // 4. Positive exact match: process holds 1 root rollout + 1 subagent rollout -> picks root
      const readerExactFd = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => [subFile, oldFile],
      });
      const fdExact = await readerExactFd.read({
        address: "t-codex-exact-fd",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex"],
        pid: 4206,
        mode: "herdr",
      });
      expect(fdExact.snapshot.source).toBe("jsonl");
      expect(fdExact.snapshot.sessionId).toBe(oldId);
      expect(fdExact.snapshot.entries[0]).toMatchObject({ kind: "user", text: "Old thread msg" });

      // 5. Positive exact match: explicit resume ID agrees with held fd
      const fdResumeExact = await readerExactFd.read({
        address: "t-codex-exact-fd-resume",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex", "resume", oldId],
        pid: 4207,
        mode: "herdr",
      });
      expect(fdResumeExact.snapshot.source).toBe("jsonl");
      expect(fdResumeExact.snapshot.sessionId).toBe(oldId);

      // 6. Positive exact match: daemon mode (no held fd) with explicit resume ID matching unique file on disk
      const diskResumeExact = await readerNoFd.read({
        address: "t-codex-exact-disk-resume",
        cliHint: "codex",
        cwd: projectCwd,
        argv: ["codex", "resume", oldId],
        pid: 4208,
        mode: "herdr",
      });
      expect(diskResumeExact.snapshot.source).toBe("jsonl");
      expect(diskResumeExact.snapshot.sessionId).toBe(oldId);
      expect(diskResumeExact.snapshot.entries[0]).toMatchObject({ kind: "user", text: "Old thread msg" });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("pushes live Codex transcript_update over a continuous LensManager connection when JSONL grows", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "argali-codex-live-"));
    const mockCore = new MockHerdrCore(path.join(tmpRoot, "mock.sock"));
    let manager: LensManager | null = null;
    try {
      const codexHome = path.join(tmpRoot, ".codex");
      const dayDir = path.join(codexHome, "sessions", "2026", "11", "27");
      const projectCwd = path.join(tmpRoot, "live-repo");
      await fs.mkdir(dayDir, { recursive: true });
      await fs.mkdir(projectCwd, { recursive: true });

      const sessionId = "eeeeeeee-1111-2222-3333-444444444444";
      const rolloutFile = path.join(dayDir, `rollout-2026-11-27T11-00-00-${sessionId}.jsonl`);
      await fs.writeFile(
        rolloutFile,
        [
          JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Initial Codex prompt" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      await mockCore.start(false);
      mockCore.createMockTerminal({
        name: "codex-live",
        argv: ["codex", "resume", sessionId],
        cwd: projectCwd,
        cols: 200,
        rows: 120,
        scene: "codex_idle",
      });

      const reader = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => [],
      });
      manager = new LensManager({
        socketPath: mockCore.socketPath,
        mode: "herdr",
        fixtureDir: path.join(tmpRoot, "fixtures"),
        settleMs: 50,
        transcriptReader: reader,
        transcriptPollMs: 60,
      });

      const updates: Array<{ address: string; texts: string[] }> = [];
      const waitForEntry = (needle: string, timeoutMs = 4000) =>
        new Promise<void>((resolve, reject) => {
          const check = () => {
            if (updates.some((u) => u.texts.some((t) => t.includes(needle)))) {
              clearTimeout(timer);
              manager!.off("transcript_update", onUpdate);
              resolve();
            }
          };
          const onUpdate = () => check();
          const timer = setTimeout(() => {
            manager!.off("transcript_update", onUpdate);
            reject(new Error(`Timed out waiting for transcript_update containing "${needle}"`));
          }, timeoutMs);
          manager!.on("transcript_update", onUpdate);
          check();
        });

      manager.on("transcript_update", (address: string, snap: { entries: Array<{ text: string }> }) => {
        updates.push({ address, texts: snap.entries.map((e) => e.text) });
      });

      await manager.start();
      await waitForEntry("Initial Codex prompt");

      // Append a brand-new turn to the same Codex JSONL file WITHOUT reconnecting or calling getTranscript()
      await fs.appendFile(
        rolloutFile,
        [
          JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Appended live Codex answer" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      await waitForEntry("Appended live Codex answer");
      expect(updates.length).toBeGreaterThanOrEqual(2);
      expect(updates.at(-1)?.texts).toContain("Appended live Codex answer");
    } finally {
      await manager?.stop();
      await mockCore.stop();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("completes full Codex binding lifecycle (bound A -> ambiguous none -> re-bound B) without stale details or duplicate none spam", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "argali-codex-lifecycle-"));
    const mockCore = new MockHerdrCore(path.join(tmpRoot, "mock.sock"));
    let manager: LensManager | null = null;
    try {
      const codexHome = path.join(tmpRoot, ".codex");
      const dayDir = path.join(codexHome, "sessions", "2026", "11", "27");
      const projectCwd = path.join(tmpRoot, "lifecycle-repo");
      await fs.mkdir(dayDir, { recursive: true });
      await fs.mkdir(projectCwd, { recursive: true });

      const idA = "11111111-aaaa-bbbb-cccc-000000000001";
      const idB = "22222222-aaaa-bbbb-cccc-000000000002";
      const fileA = path.join(dayDir, `rollout-2026-11-27T12-00-00-${idA}.jsonl`);
      const fileB = path.join(dayDir, `rollout-2026-11-27T12-05-00-${idB}.jsonl`);

      await fs.writeFile(
        fileA,
        [
          JSON.stringify({ type: "session_meta", payload: { id: idA, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "A initial" } }),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "CommandExecution",
                id: "step-shared",
                command: "echo A",
                status: "completed",
                exit_code: 0,
                aggregated_output: "OUTPUT_FROM_A",
              },
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "function_call",
              call_id: "ask-A",
              name: "request_user_input_async",
              arguments: JSON.stringify({
                questions: [{ title: "Question from A?", options: [{ label: "Yes A" }, { label: "No A" }] }],
              }),
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.writeFile(
        fileB,
        [
          JSON.stringify({ type: "session_meta", payload: { id: idB, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "B initial" } }),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "CommandExecution",
                id: "step-shared",
                command: "echo B",
                status: "completed",
                exit_code: 0,
                aggregated_output: "OUTPUT_FROM_B",
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      let openFiles: string[] = [fileA];
      await mockCore.start(false);
      const created = mockCore.createMockTerminal({
        name: "t-review",
        argv: ["codex"],
        cwd: projectCwd,
        cols: 200,
        rows: 120,
        scene: "codex_idle",
      });
      // Simulate real herdr-core providing a live PID for the Codex process
      created.record.pid = 7777;
      const addr = created.record.address;

      const reader = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => openFiles,
      });
      manager = new LensManager({
        socketPath: mockCore.socketPath,
        mode: "herdr",
        fixtureDir: path.join(tmpRoot, "fixtures"),
        settleMs: 50,
        transcriptReader: reader,
        transcriptPollMs: 60,
      });

      const events: Array<{
        source: string;
        sessionId?: string;
        texts: string[];
        askId: string | null;
      }> = [];

      const waitForEvent = (
        pred: (ev: (typeof events)[number], index: number) => boolean,
        timeoutMs = 4000,
      ) =>
        new Promise<void>((resolve, reject) => {
          const check = () => {
            if (events.some(pred)) {
              clearTimeout(timer);
              manager!.off("transcript_update", onUpd);
              resolve();
            }
          };
          const onUpd = () => check();
          const timer = setTimeout(() => {
            manager!.off("transcript_update", onUpd);
            reject(new Error(`Timed out waiting for transcript event; seen=${JSON.stringify(events)}`));
          }, timeoutMs);
          manager!.on("transcript_update", onUpd);
          check();
        });

      manager.on(
        "transcript_update",
        (
          _address: string,
          snap: {
            source: string;
            sessionId?: string;
            entries: Array<{ text: string }>;
            activeAsk?: { id: string } | null;
          },
        ) => {
          events.push({
            source: snap.source,
            sessionId: snap.sessionId,
            texts: snap.entries.map((e) => e.text),
            askId: snap.activeAsk?.id ?? null,
          });
        },
      );

      await manager.start();

      // 1. Bound uniquely to A
      await waitForEvent((e) => e.source === "jsonl" && e.sessionId === idA);
      expect(events.at(-1)?.askId).toBe("ask-A");
      const detailA = await manager.getTranscriptStepDetail(addr, "step-shared");
      expect(detailA?.output).toBe("OUTPUT_FROM_A");

      // 2. Append to A -> receives 2nd jsonl update on same continuous connection
      await fs.appendFile(
        fileA,
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "A appended" } }) + "\n",
        "utf8",
      );
      await waitForEvent((e) => e.source === "jsonl" && e.texts.includes("A appended"));

      // 3. Become ambiguous ([A, B]) and discover FIRST via getTranscriptStepDetail before next poll:
      // must return null (no stale A output) AND emit exactly one source=none update clearing activeAsk.
      const countBeforeAmbig = events.length;
      openFiles = [fileA, fileB];
      const detailWhileAmbig = await manager.getTranscriptStepDetail(addr, "step-shared");
      expect(detailWhileAmbig).toBeNull();

      await waitForEvent((e, idx) => idx >= countBeforeAmbig && e.source === "none");
      const noneEv = events[events.length - 1]!;
      expect(noneEv).toMatchObject({ source: "none", texts: [], askId: null });

      // Wait multiple poll intervals while still ambiguous -> must NOT spam repeated source=none
      const countAfterFirstNone = events.length;
      await new Promise((r) => setTimeout(r, 220));
      expect(events.length).toBe(countAfterFirstNone);

      // 4. Re-bind uniquely to B -> pushes B jsonl and serves B's step detail for same step id
      openFiles = [fileB];
      await waitForEvent((e) => e.source === "jsonl" && e.sessionId === idB);
      expect(events.at(-1)?.texts).toContain("B initial");
      const detailB = await manager.getTranscriptStepDetail(addr, "step-shared");
      expect(detailB?.output).toBe("OUTPUT_FROM_B");

      // 5. Discover invalidation FIRST via GET /transcript (getTranscript) -> also emits source=none once
      const countBeforeSecondAmbig = events.length;
      openFiles = [fileA, fileB];
      const getRes = await manager.getTranscript(addr);
      expect(getRes?.source).toBe("none");
      expect(getRes?.activeAsk).toBeNull();
      await waitForEvent((e, idx) => idx >= countBeforeSecondAmbig && e.source === "none");
      const countAfterSecondNone = events.length;
      await new Promise((r) => setTimeout(r, 220));
      expect(events.length).toBe(countAfterSecondNone);
    } finally {
      await manager?.stop();
      await mockCore.stop();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("drops stale out-of-order server reads after invalidation and prevents removed-terminal resurrection", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "argali-codex-ooo-"));
    const mockCore = new MockHerdrCore(path.join(tmpRoot, "mock.sock"));
    let manager: LensManager | null = null;
    try {
      const codexHome = path.join(tmpRoot, ".codex");
      const dayDir = path.join(codexHome, "sessions", "2026", "11", "27");
      const projectCwd = path.join(tmpRoot, "ooo-repo");
      await fs.mkdir(dayDir, { recursive: true });
      await fs.mkdir(projectCwd, { recursive: true });

      const idA = "aaaaaaaa-0000-0000-0000-000000000001";
      const idB = "bbbbbbbb-0000-0000-0000-000000000002";
      const fileA = path.join(dayDir, `rollout-2026-11-27T13-00-00-${idA}.jsonl`);
      const fileB = path.join(dayDir, `rollout-2026-11-27T13-01-00-${idB}.jsonl`);

      await fs.writeFile(
        fileA,
        [
          JSON.stringify({ type: "session_meta", payload: { id: idA, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "A msg" } }),
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        fileB,
        [
          JSON.stringify({ type: "session_meta", payload: { id: idB, cwd: projectCwd, source: "cli" } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "B msg" } }),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "CommandExecution",
                id: "step-B",
                command: "echo B",
                status: "completed",
                exit_code: 0,
                aggregated_output: "OUT_B",
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      let mode: "B" | "pauseB" | "AB" | "pauseBeforeKill" = "B";
      let releasePaused: (() => void) | null = null;
      let onPausedEntered: (() => void) | null = null;

      const reader = new TranscriptReader({
        codexHome,
        openFilesProvider: async () => {
          if (mode === "pauseB") {
            mode = "AB";
            return await new Promise<string[]>((resolve) => {
              releasePaused = () => resolve([fileB]);
              onPausedEntered?.();
            });
          }
          if (mode === "pauseBeforeKill") {
            mode = "B";
            return await new Promise<string[]>((resolve) => {
              releasePaused = () => resolve([fileB]);
              onPausedEntered?.();
            });
          }
          if (mode === "AB") return [fileA, fileB];
          return [fileB];
        },
      });

      await mockCore.start(false);
      const created = mockCore.createMockTerminal({
        name: "t-ooo",
        argv: ["codex"],
        cwd: projectCwd,
        cols: 200,
        rows: 120,
        scene: "codex_idle",
      });
      created.record.pid = 9191;
      const addr = created.record.address;

      manager = new LensManager({
        socketPath: mockCore.socketPath,
        mode: "herdr",
        fixtureDir: path.join(tmpRoot, "fixtures"),
        settleMs: 40,
        transcriptReader: reader,
        transcriptPollMs: 60_000,
      });

      const published: string[] = [];
      manager.on("transcript_update", (_addr: string, snap: { source: string; sessionId?: string }) => {
        published.push(`${snap.source}:${snap.sessionId ?? "none"}`);
      });

      await manager.start();
      // Wait for initial bind to B
      await manager.getTranscript(addr);
      expect(published).toEqual([`jsonl:${idB}`]);

      // 1. Start call #1 (captures [B] and pauses inside openFilesProvider)
      mode = "pauseB";
      const entered1 = new Promise<void>((r) => {
        onPausedEntered = r;
      });
      const p1 = manager.getTranscript(addr);
      await entered1;

      // 2. Call #2 runs while call #1 is paused -> sees [A, B], publishes source=none
      const r2 = await manager.getTranscript(addr);
      expect(r2?.source).toBe("none");
      expect(published).toEqual([`jsonl:${idB}`, "none:none"]);

      // 3. Release stale call #1 -> MUST NOT re-publish B or resurrect cache
      releasePaused!();
      const r1 = await p1;
      expect(r1?.source).toBe("none");
      expect(published).toEqual([`jsonl:${idB}`, "none:none"]);
      expect(reader.getCachedMeta(addr)).toBeUndefined();

      // 4. Re-bind uniquely to B, then start an in-flight read and kill the terminal mid-flight
      mode = "B";
      const rRebound = await manager.getTranscript(addr);
      expect(rRebound?.source).toBe("jsonl");
      expect(published).toEqual([`jsonl:${idB}`, "none:none", `jsonl:${idB}`]);

      mode = "pauseBeforeKill";
      const enteredKill = new Promise<void>((r) => {
        onPausedEntered = r;
      });
      const pKillRace = manager.getTranscript(addr);
      await enteredKill;

      const publishedCountBeforeKill = published.length;
      const removedPromise = new Promise<void>((resolve) => {
        manager!.once("terminal_removed", () => resolve());
      });
      await manager.killTerminal(addr);
      await removedPromise;

      // Release in-flight read for dead terminal -> MUST return null, emit nothing, and leave cache empty
      releasePaused!();
      const deadResult = await pKillRace;
      expect(deadResult).toBeNull();
      expect(published.length).toBe(publishedCountBeforeKill);
      expect(reader.getCachedMeta(addr)).toBeUndefined();
    } finally {
      await manager?.stop();
      await mockCore.stop();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
