import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  CliHint,
  ForegroundProcess,
  TerminalTranscriptMeta,
  TranscriptSnapshot,
  TranscriptStepDetail,
} from "@argali/protocol";
import {
  encodeClaudeProjectDir,
  encodePiSessionDir,
  parseTranscriptWithDetails,
} from "@argali/parsers";

const execFileAsync = promisify(execFile);
const MAX_READ_BYTES = 16 * 1024 * 1024; // 16 MiB tail cap for marathon sessions
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_ROLLOUT_RE = /\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/;

interface CodexSessionMeta {
  id?: string;
  cwd?: string;
  isSubagent: boolean;
}

function normalizePathKey(p: string): string {
  return p.replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "");
}

async function resolveNormalizedPath(p: string): Promise<string> {
  try {
    return normalizePathKey(await fs.realpath(p));
  } catch {
    return normalizePathKey(path.resolve(p));
  }
}

async function readCodexSessionMeta(filePath: string): Promise<CodexSessionMeta | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const buf = Buffer.alloc(32 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const nl = chunk.indexOf("\n");
    const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
    if (!firstLine) return null;
    const obj = JSON.parse(firstLine) as Record<string, unknown>;
    if (obj.type !== "session_meta" || !obj.payload || typeof obj.payload !== "object") {
      return null;
    }
    const payload = obj.payload as Record<string, unknown>;
    const source = payload.source;
    const isSubagent =
      Boolean(
        source && typeof source === "object" && (source as Record<string, unknown>).subagent != null,
      ) || (typeof source === "string" && source.toLowerCase().includes("subagent"));
    return {
      id: typeof payload.id === "string" && payload.id ? payload.id : undefined,
      cwd: typeof payload.cwd === "string" && payload.cwd ? payload.cwd : undefined,
      isSubagent,
    };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
}

function findCodexResumeId(argv: string[]): string | undefined {
  const fromFlag = findArgValue(argv, ["--resume", "-r"]);
  if (fromFlag && UUID_RE.test(fromFlag)) return fromFlag.toLowerCase();
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === "resume" && UUID_RE.test(argv[i + 1]!)) {
      return argv[i + 1]!.toLowerCase();
    }
  }
  return undefined;
}

async function listRecentCodexRollouts(
  sessionsRoot: string,
  maxDays = 14,
  maxFiles = 60,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  let years: string[];
  try {
    years = (await fs.readdir(sessionsRoot)).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
  } catch {
    return results;
  }

  let dayDirsVisited = 0;
  for (const year of years) {
    if (dayDirsVisited >= maxDays || results.length >= maxFiles) break;
    const yearDir = path.join(sessionsRoot, year);
    let months: string[];
    try {
      months = (await fs.readdir(yearDir)).filter((m) => /^\d{2}$/.test(m)).sort().reverse();
    } catch {
      continue;
    }
    for (const month of months) {
      if (dayDirsVisited >= maxDays || results.length >= maxFiles) break;
      const monthDir = path.join(yearDir, month);
      let days: string[];
      try {
        days = (await fs.readdir(monthDir)).filter((d) => /^\d{2}$/.test(d)).sort().reverse();
      } catch {
        continue;
      }
      for (const day of days) {
        if (dayDirsVisited >= maxDays || results.length >= maxFiles) break;
        dayDirsVisited++;
        const dayDir = path.join(monthDir, day);
        let names: string[];
        try {
          names = await fs.readdir(dayDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
          const full = path.join(dayDir, name);
          try {
            const st = await fs.stat(full);
            if (!st.isFile() || st.size === 0) continue;
            results.push({ filePath: full, mtimeMs: st.mtimeMs });
          } catch {
            // ignore disappearing files
          }
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

export interface TranscriptLocateContext {
  address: string;
  cliHint: CliHint;
  cwd: string;
  argv: string[];
  pid?: number | null;
  foreground?: ForegroundProcess | null;
  mode: "mock" | "herdr";
}

interface CachedTranscript {
  filePath: string;
  size: number;
  mtimeMs: number;
  snapshot: TranscriptSnapshot;
  details: Record<string, TranscriptStepDetail>;
}

function findArgValue(argv: string[], flags: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    for (const flag of flags) {
      if (token === flag && i + 1 < argv.length) {
        return argv[i + 1];
      }
      if (token.startsWith(`${flag}=`)) {
        return token.slice(flag.length + 1);
      }
    }
  }
  return undefined;
}

async function readTailUtf8(filePath: string, size: number): Promise<string> {
  if (size <= MAX_READ_BYTES) {
    return fs.readFile(filePath, "utf8");
  }
  const fh = await fs.open(filePath, "r");
  try {
    const start = Math.max(0, size - MAX_READ_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const raw = buf.toString("utf8");
    const firstNl = raw.indexOf("\n");
    return firstNl >= 0 ? raw.slice(firstNl + 1) : raw;
  } finally {
    await fh.close();
  }
}

async function listDescendantPids(rootPid: number): Promise<number[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || process.platform === "win32") {
    return [];
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid="], {
      timeout: 800,
      maxBuffer: 1024 * 1024,
    });
    const children = new Map<number, number[]>();
    for (const line of stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    }
    const result: number[] = [rootPid];
    const queue: number[] = [rootPid];
    while (queue.length > 0 && result.length < 32) {
      const p = queue.shift()!;
      for (const child of children.get(p) ?? []) {
        result.push(child);
        queue.push(child);
      }
    }
    return result;
  } catch {
    return [rootPid];
  }
}

async function listOpenFilesForPids(pids: number[]): Promise<string[]> {
  const valid = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (valid.length === 0) return [];

  if (process.platform === "linux") {
    const out: string[] = [];
    for (const pid of valid) {
      try {
        const fdDir = `/proc/${pid}/fd`;
        const entries = await fs.readdir(fdDir);
        for (const fd of entries) {
          try {
            out.push(await fs.readlink(path.join(fdDir, fd)));
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
    return out;
  }

  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "lsof",
        ["-nP", "-Fn", "-p", valid.join(",")],
        { timeout: 900, maxBuffer: 2 * 1024 * 1024 },
      );
      const out: string[] = [];
      for (const line of stdout.split("\n")) {
        if (line.startsWith("n/")) out.push(line.slice(1).trim());
      }
      return out;
    } catch (err) {
      // lsof exits 1 if one pid exited while printing the rest; salvage stdout when present.
      const maybeStdout = (err as { stdout?: string } | null)?.stdout;
      if (typeof maybeStdout === "string" && maybeStdout.length > 0) {
        const out: string[] = [];
        for (const line of maybeStdout.split("\n")) {
          if (line.startsWith("n/")) out.push(line.slice(1).trim());
        }
        return out;
      }
      return [];
    }
  }

  return [];
}

async function findHeldJsonlByPid(
  pid: number,
  filter: (filePath: string) => boolean,
): Promise<string | null> {
  const open = await listOpenFilesForPids([pid]);
  const matches: Array<{ p: string; mtimeMs: number }> = [];
  for (const p of open) {
    if (!p.endsWith(".jsonl") || !filter(p)) continue;
    try {
      const st = await fs.stat(p);
      matches.push({ p, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0]?.p ?? null;
}

async function findNewestJsonlInDir(
  dir: string,
  ignoreSubagents: boolean,
): Promise<string | null> {
  try {
    const names = await fs.readdir(dir);
    let newestPrimary: { p: string; mtimeMs: number } | null = null;
    let newestAny: { p: string; mtimeMs: number } | null = null;

    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const full = path.join(dir, name);
      try {
        const st = await fs.stat(full);
        if (!st.isFile() || st.size === 0) continue;
        const entry = { p: full, mtimeMs: st.mtimeMs };
        if (!newestAny || entry.mtimeMs > newestAny.mtimeMs) {
          newestAny = entry;
        }
        const isSubagent = ignoreSubagents && name.startsWith("agent-");
        if (!isSubagent && (!newestPrimary || entry.mtimeMs > newestPrimary.mtimeMs)) {
          newestPrimary = entry;
        }
      } catch {
        // ignore disappearing files
      }
    }

    return newestPrimary?.p ?? newestAny?.p ?? null;
  } catch {
    return null;
  }
}

function buildMockJsonl(cli: CliHint, cwd: string): string | null {
  if (cli === "claude") {
    return [
      JSON.stringify({
        type: "user",
        uuid: "mock-u1",
        sessionId: "mock-claude-session",
        cwd,
        timestamp: new Date(Date.now() - 180_000).toISOString(),
        message: { role: "user", content: "先检查一下鉴权模块最近的回归测试，然后跑一下 npm test" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "mock-a1",
        sessionId: "mock-claude-session",
        timestamp: new Date(Date.now() - 150_000).toISOString(),
        message: {
          id: "msg_mock_1",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "先查看 auth.test.ts 并检查测试脚本配置。" },
            {
              type: "tool_use",
              id: "toolu_mock_read",
              name: "Read",
              input: { file_path: "src/auth/token.ts" },
            },
            {
              type: "tool_use",
              id: "toolu_mock_edit",
              name: "Edit",
              input: {
                file_path: "src/auth/token.ts",
                old_string: "const TTL_MS = 3600_000;",
                new_string: "const TTL_MS = 7200_000;\nconst MAX_RETRIES = 5;",
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "mock-u2",
        sessionId: "mock-claude-session",
        timestamp: new Date(Date.now() - 140_000).toISOString(),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_mock_read",
              content: "export function verifySessionCookie(raw: string): boolean { ... }",
            },
            {
              type: "tool_result",
              tool_use_id: "toolu_mock_edit",
              content: "Updated src/auth/token.ts",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "mock-a2",
        sessionId: "mock-claude-session",
        timestamp: new Date(Date.now() - 120_000).toISOString(),
        message: {
          id: "msg_mock_2",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            {
              type: "text",
              text: "已检查并微调 `src/auth/token.ts`。接下来准备执行 `npm test -- --run` 验证所有单测，需要你确认命令执行权限。",
            },
            {
              type: "tool_use",
              id: "toolu_mock_bash",
              name: "Bash",
              input: { command: "npm test -- --run" },
            },
          ],
        },
      }),
    ].join("\n");
  }

  if (cli === "pi") {
    return [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "mock-pi-session",
        timestamp: new Date(Date.now() - 240_000).toISOString(),
        cwd,
      }),
      JSON.stringify({
        type: "model_change",
        id: "p1",
        parentId: null,
        provider: "anthropic",
        modelId: "claude-opus-4-7",
        timestamp: new Date(Date.now() - 230_000).toISOString(),
      }),
      JSON.stringify({
        type: "message",
        id: "p2",
        parentId: "p1",
        timestamp: new Date(Date.now() - 200_000).toISOString(),
        message: {
          role: "user",
          content: "帮我检查一下 packages/parsers 的模块边界，确认没有引入 IO 依赖。",
        },
      }),
      JSON.stringify({
        type: "message",
        id: "p3",
        parentId: "p2",
        timestamp: new Date(Date.now() - 180_000).toISOString(),
        message: {
          role: "assistant",
          model: "claude-opus-4-7",
          content: [
            {
              type: "toolCall",
              id: "pi_tc_1",
              name: "read",
              arguments: { path: "packages/parsers/src/index.ts" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "p4",
        parentId: "p3",
        timestamp: new Date(Date.now() - 170_000).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "pi_tc_1",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "Pure parser exports verified (0 node:fs imports)." }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "p5",
        parentId: "p4",
        timestamp: new Date(Date.now() - 160_000).toISOString(),
        message: {
          role: "assistant",
          model: "claude-opus-4-7",
          content: [
            {
              type: "text",
              text: "检查完毕：`@argali/parsers` 完全是纯函数包，零文件系统/网络依赖，Claude 与 Pi 适配器均已模块化隔离。",
            },
          ],
        },
      }),
    ].join("\n");
  }

  if (cli === "codex") {
    return [
      JSON.stringify({
        timestamp: new Date(Date.now() - 210_000).toISOString(),
        type: "session_meta",
        payload: { id: "mock-codex-session", cwd, cli_version: "0.167.1" },
      }),
      JSON.stringify({
        timestamp: new Date(Date.now() - 200_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "user_message",
          kind: "plain",
          message: "检查 mobile bridge websocket 的重连路由改动，并跑一下单测。",
        },
      }),
      JSON.stringify({
        timestamp: new Date(Date.now() - 180_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "Reasoning",
            id: "codex-r1",
            summary_text: ["先应用 ws router 补丁，再执行 git diff --stat 与测试验证。"],
          },
        },
      }),
      JSON.stringify({
        timestamp: new Date(Date.now() - 170_000).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "codex_patch_1",
          name: "apply_patch",
          input: [
            "*** Begin Patch",
            "*** Update File: src/ws/router.ts",
            "@@",
            "-const RETRY_MS = 1000;",
            "+const RETRY_MS = 800;",
            "+const MAX_RETRY_MS = 8000;",
            "*** End Patch",
          ].join("\n"),
        },
      }),
      JSON.stringify({
        timestamp: new Date(Date.now() - 165_000).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "codex_patch_1",
          output: "Success. Updated the following files:\nM src/ws/router.ts",
        },
      }),
      JSON.stringify({
        timestamp: new Date(Date.now() - 150_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "agent_message",
          phase: "final_answer",
          message: "已完成 `src/ws/router.ts` 补丁，正准备执行 `git diff --stat && pnpm -w test`，需要你确认执行权限。",
        },
      }),
    ].join("\n");
  }

  return null;
}

/**
 * Strictly read-only JSONL transcript locator & cached incremental reader.
 * Supports Claude Code (~/.claude/projects), Pi (~/.pi/agent/sessions),
 * Antigravity CLI (~/.gemini/antigravity-cli/presence + brain),
 * and Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl).
 * Never creates or modifies any agent config or session file.
 */
export class TranscriptReader {
  private cache = new Map<string, CachedTranscript>();
  private nextGen = new Map<string, number>();
  private committedGen = new Map<string, number>();
  private claudeConfigDir: string;
  private piAgentDir: string;
  private agyDir: string;
  private codexHome: string;
  private openFilesProvider?: (pids: number[]) => Promise<string[]>;

  constructor(
    options: {
      claudeConfigDir?: string;
      piAgentDir?: string;
      agyDir?: string;
      codexHome?: string;
      openFilesProvider?: (pids: number[]) => Promise<string[]>;
    } = {},
  ) {
    const home = os.homedir();
    this.claudeConfigDir =
      options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
    this.piAgentDir =
      options.piAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
    this.agyDir = options.agyDir ?? path.join(home, ".gemini", "antigravity-cli");
    this.codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(home, ".codex");
    this.openFilesProvider = options.openFilesProvider;
  }

  clear(address: string): void {
    const gen = (this.nextGen.get(address) ?? 0) + 1;
    this.nextGen.set(address, gen);
    this.committedGen.set(address, gen);
    this.cache.delete(address);
  }

  getCachedMeta(address: string): TerminalTranscriptMeta | undefined {
    const cached = this.cache.get(address);
    if (!cached) return undefined;
    return {
      available: cached.snapshot.source === "jsonl" && cached.snapshot.totalEntries > 0,
      entryCount: cached.snapshot.totalEntries,
      updatedAtMs: cached.snapshot.updatedAtMs,
      sessionId: cached.snapshot.sessionId,
    };
  }

  private emptySnapshot(cli: CliHint): TranscriptSnapshot {
    return {
      source: "none",
      cli,
      updatedAtMs: Date.now(),
      totalEntries: 0,
      hasMore: false,
      entries: [],
      activeAsk: null,
    };
  }

  private invalidateCache(
    address: string,
    cli: CliHint,
  ): { snapshot: TranscriptSnapshot; changed: boolean } {
    const hadJsonl = this.cache.get(address)?.snapshot.source === "jsonl";
    this.cache.delete(address);
    return {
      changed: hadJsonl,
      snapshot: this.emptySnapshot(cli),
    };
  }

  async getStepDetailWithSnapshot(
    ctx: TranscriptLocateContext,
    stepId: string,
  ): Promise<{
    detail: TranscriptStepDetail | null;
    snapshot: TranscriptSnapshot;
    changed: boolean;
    stale: boolean;
  }> {
    // Always re-verify the current transcript binding before returning any cached step detail
    // so an ambiguous, invalidated, or superseded session never leaks stale tool output.
    const { snapshot, changed, stale } = await this.read(ctx);
    if (snapshot.source !== "jsonl") {
      return { detail: null, snapshot, changed, stale };
    }
    const cached = this.cache.get(ctx.address);
    if (!cached || cached.snapshot.source !== "jsonl") {
      return { detail: null, snapshot: this.emptySnapshot(ctx.cliHint), changed: false, stale: true };
    }
    const detail = cached.details[stepId] ?? null;
    return { detail, snapshot, changed, stale };
  }

  async getStepDetail(
    ctx: TranscriptLocateContext,
    stepId: string,
  ): Promise<TranscriptStepDetail | null> {
    const { detail } = await this.getStepDetailWithSnapshot(ctx, stepId);
    return detail;
  }

  async read(
    ctx: TranscriptLocateContext,
    limit = 120,
  ): Promise<{ snapshot: TranscriptSnapshot; changed: boolean; stale: boolean }> {
    const myGen = (this.nextGen.get(ctx.address) ?? 0) + 1;
    this.nextGen.set(ctx.address, myGen);
    // A read is stale only if a strictly newer read (or clear()) has already committed.
    const isStale = () => (this.committedGen.get(ctx.address) ?? 0) >= myGen;
    const markCommitted = () => {
      this.committedGen.set(ctx.address, myGen);
    };
    const staleResult = (): { snapshot: TranscriptSnapshot; changed: boolean; stale: boolean } => {
      const cur = this.cache.get(ctx.address);
      if (cur && cur.snapshot.source === "jsonl") {
        const sliced =
          cur.snapshot.entries.length > limit
            ? {
                ...cur.snapshot,
                hasMore: true,
                entries: cur.snapshot.entries.slice(-limit),
              }
            : cur.snapshot;
        return { snapshot: sliced, changed: false, stale: true };
      }
      return { snapshot: this.emptySnapshot(ctx.cliHint), changed: false, stale: true };
    };

    // In isolated Mock mode, parse synthetic Claude/Pi/Codex JSONL through the REAL parsers
    // without ever reading the host user's ~/.claude, ~/.pi, ~/.codex, or ~/.gemini session files.
    if (ctx.mode === "mock") {
      const mockRaw = buildMockJsonl(ctx.cliHint, ctx.cwd);
      if (!mockRaw) {
        markCommitted();
        return { ...this.invalidateCache(ctx.address, ctx.cliHint), stale: false };
      }
      const prev = this.cache.get(ctx.address);
      const { snapshot, details } = parseTranscriptWithDetails(ctx.cliHint, mockRaw, {
        limit,
        filePath: `mock://${ctx.cliHint}/${ctx.address}.jsonl`,
        updatedAtMs: prev?.mtimeMs ?? Date.now(),
      });
      const changed = !prev || prev.snapshot.totalEntries !== snapshot.totalEntries;
      markCommitted();
      this.cache.set(ctx.address, {
        filePath: snapshot.filePath!,
        size: mockRaw.length,
        mtimeMs: snapshot.updatedAtMs,
        snapshot,
        details,
      });
      return { snapshot, changed, stale: false };
    }

    if (
      ctx.cliHint !== "claude" &&
      ctx.cliHint !== "pi" &&
      ctx.cliHint !== "agy" &&
      ctx.cliHint !== "codex"
    ) {
      markCommitted();
      return { ...this.invalidateCache(ctx.address, ctx.cliHint), stale: false };
    }

    const located = await this.locateFile(ctx);
    if (isStale()) return staleResult();
    if (!located) {
      markCommitted();
      return { ...this.invalidateCache(ctx.address, ctx.cliHint), stale: false };
    }

    let st;
    try {
      st = await fs.stat(located.filePath);
      if (!st.isFile()) throw new Error("Not a regular file");
    } catch {
      if (isStale()) return staleResult();
      markCommitted();
      return { ...this.invalidateCache(ctx.address, ctx.cliHint), stale: false };
    }
    if (isStale()) return staleResult();

    const prev = this.cache.get(ctx.address);
    if (
      prev &&
      prev.filePath === located.filePath &&
      prev.size === st.size &&
      prev.mtimeMs === st.mtimeMs &&
      prev.snapshot.entries.length >= Math.min(limit, prev.snapshot.totalEntries)
    ) {
      markCommitted();
      const sliced =
        prev.snapshot.entries.length > limit
          ? {
              ...prev.snapshot,
              hasMore: true,
              entries: prev.snapshot.entries.slice(-limit),
            }
          : prev.snapshot;
      return { snapshot: sliced, changed: false, stale: false };
    }

    const raw = await readTailUtf8(located.filePath, st.size);
    if (isStale()) return staleResult();

    const { snapshot, details } = parseTranscriptWithDetails(ctx.cliHint, raw, {
      limit,
      filePath: located.filePath,
      sessionId: located.sessionId,
      updatedAtMs: Math.round(st.mtimeMs),
    });
    if (isStale()) return staleResult();

    markCommitted();
    this.cache.set(ctx.address, {
      filePath: located.filePath,
      size: st.size,
      mtimeMs: st.mtimeMs,
      snapshot,
      details,
    });
    return { snapshot, changed: true, stale: false };
  }

  private async locateFile(
    ctx: TranscriptLocateContext,
  ): Promise<{ filePath: string; sessionId?: string } | null> {
    const combinedArgv = [...(ctx.foreground?.argv ?? []), ...ctx.argv];
    const effectiveCwd = ctx.foreground?.cwd || ctx.cwd;
    const candidatePid = ctx.foreground?.pid ?? ctx.pid ?? null;

    if (ctx.cliHint === "claude") {
      const projectDir = path.join(
        this.claudeConfigDir,
        "projects",
        encodeClaudeProjectDir(effectiveCwd),
      );

      const explicitId = findArgValue(combinedArgv, ["--resume", "-r", "--session-id"]);
      if (explicitId && /^[a-zA-Z0-9._-]+$/.test(explicitId)) {
        const direct = path.join(
          projectDir,
          explicitId.endsWith(".jsonl") ? explicitId : `${explicitId}.jsonl`,
        );
        try {
          const st = await fs.stat(direct);
          if (st.isFile()) return { filePath: direct, sessionId: explicitId.replace(/\.jsonl$/, "") };
        } catch {
          // continue
        }
      }

      if (candidatePid) {
        const held = await findHeldJsonlByPid(
          candidatePid,
          (p) => p.includes(`${path.sep}projects${path.sep}`) && !path.basename(p).startsWith("agent-"),
        );
        if (held) return { filePath: held };
      }

      const newest = await findNewestJsonlInDir(projectDir, true);
      return newest ? { filePath: newest } : null;
    }

    if (ctx.cliHint === "pi") {
      const explicitSession = findArgValue(combinedArgv, ["--session"]);
      if (explicitSession) {
        const resolved = path.isAbsolute(explicitSession)
          ? explicitSession
          : path.resolve(effectiveCwd, explicitSession);
        try {
          const st = await fs.stat(resolved);
          if (st.isFile()) return { filePath: resolved };
        } catch {
          // continue
        }
      }

      if (candidatePid) {
        const held = await findHeldJsonlByPid(candidatePid, (p) =>
          p.includes(`${path.sep}sessions${path.sep}`),
        );
        if (held) return { filePath: held };
      }

      const sessionDir = path.join(
        this.piAgentDir,
        "sessions",
        encodePiSessionDir(effectiveCwd),
      );
      const newest = await findNewestJsonlInDir(sessionDir, false);
      return newest ? { filePath: newest } : null;
    }

    if (ctx.cliHint === "agy") {
      // agy holds ~/.gemini/antigravity-cli/presence/<uuid>.lock open for its active conversation.
      const pids = new Set<number>();
      if (candidatePid) {
        for (const p of await listDescendantPids(candidatePid)) pids.add(p);
      }
      if (ctx.pid && ctx.pid !== candidatePid) {
        for (const p of await listDescendantPids(ctx.pid)) pids.add(p);
      }
      if (pids.size === 0) return null;

      const openFiles = this.openFilesProvider
        ? await this.openFilesProvider([...pids])
        : await listOpenFilesForPids([...pids]);

      const presenceDir = path.join(this.agyDir, "presence");
      let realPresence = presenceDir;
      try {
        realPresence = await fs.realpath(presenceDir);
      } catch {
        // presence dir may not exist yet
      }

      const matchedIds = new Set<string>();
      for (const rawFile of openFiles) {
        const cleaned = path.resolve(rawFile);
        const dir = path.dirname(cleaned);
        const base = path.basename(cleaned);
        if (!base.endsWith(".lock")) continue;
        const id = base.slice(0, -".lock".length);
        if (!UUID_RE.test(id)) continue;
        const dirMatches =
          dir === presenceDir ||
          dir === realPresence ||
          dir.toLowerCase() === presenceDir.toLowerCase() ||
          dir.toLowerCase() === realPresence.toLowerCase();
        if (dirMatches) {
          matchedIds.add(id.toLowerCase());
        }
      }

      if (matchedIds.size === 1) {
        const [convId] = [...matchedIds];
        const transcriptPath = path.join(
          this.agyDir,
          "brain",
          convId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        try {
          const st = await fs.stat(transcriptPath);
          if (st.isFile()) return { filePath: transcriptPath, sessionId: convId };
        } catch {
          return null;
        }
      }
    }

    if (ctx.cliHint === "codex") {
      const sessionsRoot = path.join(this.codexHome, "sessions");
      const normalizedRoot = normalizePathKey(sessionsRoot);
      const realRoot = await resolveNormalizedPath(sessionsRoot);
      const resumeId = findCodexResumeId(combinedArgv);
      const matchesExplicitId = (filePath: string, metaId?: string): boolean => {
        if (!resumeId) return true;
        return (
          metaId?.toLowerCase() === resumeId ||
          path.basename(filePath).toLowerCase().includes(resumeId)
        );
      };

      // 1. Inspect files held open by Codex or its descendant processes,
      // excluding subagent rollouts via first-line session_meta.source.
      const pids = new Set<number>();
      if (candidatePid) {
        for (const p of await listDescendantPids(candidatePid)) pids.add(p);
      }
      if (ctx.pid && ctx.pid !== candidatePid) {
        for (const p of await listDescendantPids(ctx.pid)) pids.add(p);
      }

      if (pids.size > 0) {
        const openFiles = this.openFilesProvider
          ? await this.openFilesProvider([...pids])
          : await listOpenFilesForPids([...pids]);
        const seen = new Set<string>();
        const rootCandidates: Array<{ filePath: string; sessionId?: string }> = [];

        for (const rawFile of openFiles) {
          const norm = normalizePathKey(rawFile);
          if (!CODEX_ROLLOUT_RE.test(norm)) continue;
          const underRoot =
            norm.startsWith(`${normalizedRoot}/`) ||
            norm.startsWith(`${realRoot}/`) ||
            norm.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`) ||
            norm.toLowerCase().startsWith(`${realRoot.toLowerCase()}/`);
          if (!underRoot || seen.has(norm)) continue;
          seen.add(norm);

          try {
            const st = await fs.stat(rawFile);
            if (!st.isFile()) continue;
            const meta = await readCodexSessionMeta(rawFile);
            if (!meta || meta.isSubagent) continue;
            rootCandidates.push({
              filePath: rawFile,
              sessionId: meta.id,
            });
          } catch {
            // ignore inaccessible/vanished files
          }
        }

        if (rootCandidates.length > 0) {
          if (resumeId) {
            const matched = rootCandidates.filter((c) => matchesExplicitId(c.filePath, c.sessionId));
            // Explicit resumeId must govern all held fds; any conflict or ambiguity rejects and keeps VT.
            if (matched.length === 1) {
              return { filePath: matched[0]!.filePath, sessionId: matched[0]!.sessionId };
            }
            return null;
          }
          // Without explicit resumeId, only a single unambiguous held root rollout proves ownership.
          if (rootCandidates.length === 1) {
            return {
              filePath: rootCandidates[0]!.filePath,
              sessionId: rootCandidates[0]!.sessionId,
            };
          }
          return null;
        }
      }

      // 2. When no rollout is held open by the process tree, only an explicit resumeId
      // matching a unique non-subagent rollout on disk is accepted. Never guess by cwd/mtime.
      if (resumeId) {
        const recent = await listRecentCodexRollouts(sessionsRoot, 60, 400);
        const diskMatches: Array<{ filePath: string; sessionId?: string }> = [];
        for (const item of recent) {
          const meta = await readCodexSessionMeta(item.filePath);
          if (!meta || meta.isSubagent) continue;
          if (matchesExplicitId(item.filePath, meta.id)) {
            diskMatches.push({ filePath: item.filePath, sessionId: meta.id ?? resumeId });
          }
        }
        if (diskMatches.length === 1) {
          return diskMatches[0]!;
        }
      }

      return null;
    }

    return null;
  }
}
