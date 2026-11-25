import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { ActionRequest, CliHint, ServerWsMessage } from "@herdr-cp/protocol";
import { ControlPlaneManager } from "./manager.js";
import { MockHerdrCore } from "./mock/mockCore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const PORT = Number(process.env.PORT ?? 4318);
const HOST = process.env.HOST ?? "0.0.0.0";
const FIXED_COLS = Number(process.env.FIXED_COLS ?? 200);
const FIXED_ROWS = Number(process.env.FIXED_ROWS ?? 120);
const EXPLICIT_SOCKET = process.env.HC_SOCKET?.trim() || "";
const SUPPORTED_CLIS: CliHint[] = (process.env.SUPPORTED_CLIS ?? "claude,pi")
  .split(",")
  .map((s) => s.trim())
  .filter((s): s is CliHint => s === "claude" || s === "pi" || s === "codex" || s === "generic");
const FIXTURE_DIR = process.env.FIXTURE_DIR || path.join(REPO_ROOT, "fixtures", "captured");
const WEB_DIST_DIR = path.join(REPO_ROOT, "packages", "web", "dist");

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

async function tryServeStatic(reqPath: string, res: http.ServerResponse): Promise<boolean> {
  const clean = reqPath === "/" ? "/index.html" : reqPath.split("?")[0];
  const resolved = path.normalize(path.join(WEB_DIST_DIR, clean));
  if (!resolved.startsWith(WEB_DIST_DIR)) return false;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return false;
    const ext = path.extname(resolved).toLowerCase();
    const mime =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".js"
          ? "application/javascript; charset=utf-8"
          : ext === ".css"
            ? "text/css; charset=utf-8"
            : ext === ".json"
              ? "application/json; charset=utf-8"
              : "application/octet-stream";
    const data = await fs.readFile(resolved);
    res.writeHead(200, { "content-type": mime });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

export async function startServer() {
  // Safety guarantee: NEVER touch the host's default herdr-core unless HC_SOCKET is explicitly set.
  let mockCore: MockHerdrCore | null = null;
  let socketPath = EXPLICIT_SOCKET;
  let mode: "mock" | "herdr" = "herdr";

  if (!socketPath) {
    mode = "mock";
    mockCore = new MockHerdrCore();
    socketPath = await mockCore.start(true);
    console.log(`[herdr-cp] Running in isolated MOCK herdr-core mode (${socketPath})`);
    console.log(`[herdr-cp] Set HC_SOCKET=/path/to/isolated.sock to connect to a real herdr-core.`);
  } else {
    console.log(`[herdr-cp] Connecting to explicit herdr-core socket: ${socketPath}`);
  }

  const manager = new ControlPlaneManager({
    socketPath,
    mode,
    fixedCols: FIXED_COLS,
    fixedRows: FIXED_ROWS,
    fixtureDir: FIXTURE_DIR,
    supportedClis: SUPPORTED_CLIS.length > 0 ? SUPPORTED_CLIS : ["claude", "pi"],
  });

  await manager.start();

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          mode,
          socketPath,
          fixedSize: manager.fixedSize,
          terminals: manager.listSnapshots().length,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/terminals") {
        sendJson(res, 200, { terminals: manager.listSnapshots() });
        return;
      }

      if (req.method === "POST" && pathname === "/api/terminals") {
        const body = await readJsonBody<{
          argv?: string[];
          line?: string;
          cwd?: string;
          name?: string;
        }>(req);
        const snap = await manager.spawnTerminal(body);
        sendJson(res, 201, { terminal: snap });
        return;
      }

      const termMatch = pathname.match(/^\/api\/terminals\/([^/]+)(?:\/([^/]+))?$/);
      if (termMatch) {
        const address = decodeURIComponent(termMatch[1]);
        const sub = termMatch[2];

        if (!sub && req.method === "GET") {
          const snap = manager.getSnapshot(address);
          if (!snap) return sendJson(res, 404, { error: "Terminal not found" });
          sendJson(res, 200, { terminal: snap });
          return;
        }

        if (!sub && req.method === "DELETE") {
          await manager.killTerminal(address);
          sendJson(res, 200, { ok: true });
          return;
        }

        if (sub === "grid" && req.method === "GET") {
          const grid = manager.getGrid(address);
          if (!grid) return sendJson(res, 404, { error: "Terminal not found" });
          sendJson(res, 200, { grid });
          return;
        }

        if (sub === "action" && req.method === "POST") {
          const body = await readJsonBody<ActionRequest>(req);
          const result = await manager.performAction(address, body);
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }

        if (sub === "capture" && req.method === "POST") {
          const body = await readJsonBody<{ label?: string }>(req);
          const fixture = await manager.captureFixture(address, body.label ?? "");
          sendJson(res, 201, { fixture });
          return;
        }

        if (sub === "diff" && req.method === "GET") {
          const diff = await manager.getGitDiff(address);
          sendJson(res, 200, diff);
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/fixtures") {
        const fixtures = await manager.fixtures.list();
        sendJson(res, 200, { fixtures });
        return;
      }

      const fixtureMatch = pathname.match(/^\/api\/fixtures\/([^/]+)$/);
      if (fixtureMatch && req.method === "GET") {
        const fixture = await manager.fixtures.get(decodeURIComponent(fixtureMatch[1]));
        if (!fixture) return sendJson(res, 404, { error: "Fixture not found" });
        sendJson(res, 200, { fixture });
        return;
      }

      if (req.method === "GET" && (await tryServeStatic(pathname, res))) {
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  const clients = new Set<WebSocket>();

  const broadcast = (msg: ServerWsMessage) => {
    const raw = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(raw);
      }
    }
  };

  manager.on("terminal_update", (terminal) => {
    broadcast({ type: "terminal_update", terminal });
  });

  manager.on("terminal_removed", (address: string) => {
    broadcast({ type: "terminal_removed", address });
  });

  manager.on("vt_chunk", (address: string, chunk: Buffer) => {
    broadcast({
      type: "vt_chunk",
      address,
      dataBase64: chunk.toString("base64"),
    });
  });

  wss.on("connection", (ws) => {
    clients.add(ws);
    const terminals = manager.listSnapshots();
    const hello: ServerWsMessage = {
      type: "hello",
      mode,
      socketPath,
      fixedSize: manager.fixedSize,
      terminals,
    };
    ws.send(JSON.stringify(hello));

    // Replay current VT buffers so connected browsers paint immediately.
    for (const t of terminals) {
      const buf = manager.getReplayBuffer(t.address);
      if (buf.byteLength > 0) {
        const chunkMsg: ServerWsMessage = {
          type: "vt_chunk",
          address: t.address,
          dataBase64: buf.toString("base64"),
          reset: true,
        };
        ws.send(JSON.stringify(chunkMsg));
      }
    }

    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
  });

  await new Promise<void>((resolve) => server.listen(PORT, HOST, resolve));
  console.log(`[herdr-cp] Server listening on http://${HOST}:${PORT} (fixed grid ${FIXED_COLS}x${FIXED_ROWS})`);

  const shutdown = async () => {
    wss.close();
    server.close();
    await manager.stop();
    await mockCore?.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return { server, manager, mockCore };
}

// Run when invoked directly.
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  void startServer();
}
