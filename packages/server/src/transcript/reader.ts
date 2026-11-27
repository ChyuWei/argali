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

  return null;
}

/**
 * Strictly read-only JSONL transcript locator & cached incremental reader.
 * Supports Claude Code (~/.claude/projects), Pi (~/.pi/agent/sessions),
 * and Antigravity CLI (~/.gemini/antigravity-cli/presence + brain).
 * Never creates or modifies any agent config or session file.
 */
export class TranscriptReader {
  private cache = new Map<string, CachedTranscript>();
  private claudeConfigDir: string;
  private piAgentDir: string;
  private agyDir: string;
  private openFilesProvider?: (pids: number[]) => Promise<string[]>;

  constructor(
    options: {
      claudeConfigDir?: string;
      piAgentDir?: string;
      agyDir?: string;
      openFilesProvider?: (pids: number[]) => Promise<string[]>;
    } = {},
  ) {
    const home = os.homedir();
    this.claudeConfigDir =
      options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
    this.piAgentDir =
      options.piAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
    this.agyDir = options.agyDir ?? path.join(home, ".gemini", "antigravity-cli");
    this.openFilesProvider = options.openFilesProvider;
  }

  clear(address: string): void {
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

  async getStepDetail(
    ctx: TranscriptLocateContext,
    stepId: string,
  ): Promise<TranscriptStepDetail | null> {
    const cached = this.cache.get(ctx.address);
    if (cached && stepId in cached.details) {
      return cached.details[stepId] ?? null;
    }
    await this.read(ctx);
    return this.cache.get(ctx.address)?.details[stepId] ?? null;
  }

  async read(
    ctx: TranscriptLocateContext,
    limit = 120,
  ): Promise<{ snapshot: TranscriptSnapshot; changed: boolean }> {
    // In isolated Mock mode, parse synthetic Claude/Pi JSONL through the REAL parsers
    // without ever reading the host user's ~/.claude, ~/.pi, or ~/.gemini session files.
    if (ctx.mode === "mock") {
      const mockRaw = buildMockJsonl(ctx.cliHint, ctx.cwd);
      if (!mockRaw) {
        return {
          changed: false,
          snapshot: {
            source: "none",
            cli: ctx.cliHint,
            updatedAtMs: Date.now(),
            totalEntries: 0,
            hasMore: false,
            entries: [],
          },
        };
      }
      const prev = this.cache.get(ctx.address);
      const { snapshot, details } = parseTranscriptWithDetails(ctx.cliHint, mockRaw, {
        limit,
        filePath: `mock://${ctx.cliHint}/${ctx.address}.jsonl`,
        updatedAtMs: prev?.mtimeMs ?? Date.now(),
      });
      const changed = !prev || prev.snapshot.totalEntries !== snapshot.totalEntries;
      this.cache.set(ctx.address, {
        filePath: snapshot.filePath!,
        size: mockRaw.length,
        mtimeMs: snapshot.updatedAtMs,
        snapshot,
        details,
      });
      return { snapshot, changed };
    }

    if (ctx.cliHint !== "claude" && ctx.cliHint !== "pi" && ctx.cliHint !== "agy") {
      return {
        changed: false,
        snapshot: {
          source: "none",
          cli: ctx.cliHint,
          updatedAtMs: Date.now(),
          totalEntries: 0,
          hasMore: false,
          entries: [],
        },
      };
    }

    const located = await this.locateFile(ctx);
    if (!located) {
      this.cache.delete(ctx.address);
      return {
        changed: false,
        snapshot: {
          source: "none",
          cli: ctx.cliHint,
          updatedAtMs: Date.now(),
          totalEntries: 0,
          hasMore: false,
          entries: [],
        },
      };
    }

    let st;
    try {
      st = await fs.stat(located.filePath);
      if (!st.isFile()) throw new Error("Not a regular file");
    } catch {
      return {
        changed: false,
        snapshot: {
          source: "none",
          cli: ctx.cliHint,
          updatedAtMs: Date.now(),
          totalEntries: 0,
          hasMore: false,
          entries: [],
        },
      };
    }

    const prev = this.cache.get(ctx.address);
    if (
      prev &&
      prev.filePath === located.filePath &&
      prev.size === st.size &&
      prev.mtimeMs === st.mtimeMs &&
      prev.snapshot.entries.length >= Math.min(limit, prev.snapshot.totalEntries)
    ) {
      const sliced =
        prev.snapshot.entries.length > limit
          ? {
              ...prev.snapshot,
              hasMore: true,
              entries: prev.snapshot.entries.slice(-limit),
            }
          : prev.snapshot;
      return { snapshot: sliced, changed: false };
    }

    const raw = await readTailUtf8(located.filePath, st.size);
    const { snapshot, details } = parseTranscriptWithDetails(ctx.cliHint, raw, {
      limit,
      filePath: located.filePath,
      sessionId: located.sessionId,
      updatedAtMs: Math.round(st.mtimeMs),
    });
    this.cache.set(ctx.address, {
      filePath: located.filePath,
      size: st.size,
      mtimeMs: st.mtimeMs,
      snapshot,
      details,
    });
    return { snapshot, changed: true };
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

    return null;
  }
}
