import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ActionRequest,
  ActionResult,
  ScreenGrid,
  ServerWsMessage,
  TerminalSnapshot,
  TranscriptSnapshot,
  TranscriptStepDetail,
} from "@argali/protocol";

const CONNECT_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 800;

export function normalizeServerUrl(input: string): string {
  const value = input.trim();
  const address = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`;

  // Validate the literal input before URL normalizes paths or removes empty credentials.
  if (!/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(address)) {
    throw new Error("请输入 HTTP 或 HTTPS 服务地址，地址仅包含主机名和端口。");
  }

  try {
    const parsed = new URL(address);
    if (!parsed.hostname || parsed.username || parsed.password) throw new Error();
    return parsed.origin;
  } catch {
    throw new Error("服务地址无效，请检查主机名和端口。");
  }
}

type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

interface ConnectionTarget {
  url: string | null;
  attempt: number;
}

interface ClientView extends ConnectionTarget {
  connectionState: ConnectionState;
  mode: "mock" | "herdr" | null;
  error: string | null;
  terminals: TerminalSnapshot[];
  transcripts: Record<string, TranscriptSnapshot>;
  helloCount: number;
}

interface TerminalBinding {
  terminal: TerminalSnapshot;
  awaitingForeground: boolean;
  transcript?: TranscriptSnapshot;
  generation: number;
  transcriptRequest: number;
  gridRequest: number;
}

interface Connection extends ConnectionTarget {
  url: string;
  ready: boolean;
  terminals: Map<string, TerminalBinding>;
  requests: AbortController;
}

function sameTarget(left: ConnectionTarget | null, right: ConnectionTarget): boolean {
  return left !== null && left.url === right.url && left.attempt === right.attempt;
}

function initialView(url: string | null, attempt: number): ClientView {
  return {
    url,
    attempt,
    connectionState: url ? "connecting" : "disconnected",
    mode: null,
    error: null,
    terminals: [],
    transcripts: {},
    helloCount: 0,
  };
}

function terminalBinding(terminal: TerminalSnapshot, knownForegrounds: Set<string>): TerminalBinding {
  const hasForeground = terminal.foreground?.pid != null;
  if (hasForeground) knownForegrounds.add(terminal.address);
  return {
    terminal,
    awaitingForeground: !hasForeground && knownForegrounds.has(terminal.address),
    generation: 0,
    transcriptRequest: 0,
    gridRequest: 0,
  };
}

function canReadTranscript(binding: TerminalBinding): boolean {
  return !binding.awaitingForeground && binding.terminal.interaction?.kind !== "terminal_only";
}

function transcriptIdentity(snapshot?: TranscriptSnapshot): string {
  return snapshot?.source === "jsonl"
    ? JSON.stringify([snapshot.cli, snapshot.sessionId, snapshot.filePath])
    : "none";
}

function withoutTranscript(
  transcripts: Record<string, TranscriptSnapshot>,
  address: string,
): Record<string, TranscriptSnapshot> {
  if (!(address in transcripts)) return transcripts;
  const rest = { ...transcripts };
  delete rest[address];
  return rest;
}

async function requestJson<T>(connection: Connection, path: string, init?: RequestInit) {
  const signal = connection.requests.signal;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
  signal.addEventListener("abort", abort, { once: true });

  try {
    const response = await fetch(`${connection.url}${path}`, { ...init, signal: controller.signal });
    return { ok: response.ok, body: (await response.json()) as T };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

const statePriority: Record<TerminalSnapshot["state"], number> = {
  blocked: 0,
  error: 1,
  working: 2,
  done: 3,
  idle: 4,
  unknown: 5,
};

export function useArgaliClient(baseUrl: string | null, connectionAttempt = 0) {
  const [view, setView] = useState(() => initialView(baseUrl, connectionAttempt));
  const connectionRef = useRef<Connection | null>(null);
  const targetRef = useRef<ConnectionTarget | null>(null);
  const foregroundHistoryRef = useRef<{ url: string; addresses: Set<string> } | null>(null);

  // Invalidate the previous committed target before the socket setup effect runs.
  useLayoutEffect(() => {
    targetRef.current = { url: baseUrl, attempt: connectionAttempt };
    return () => { targetRef.current = null; };
  }, [baseUrl, connectionAttempt]);

  const isConnectionCurrent = useCallback((connection: Connection) =>
    connectionRef.current === connection && sameTarget(targetRef.current, connection), []);

  const applyTranscript = useCallback((binding: TerminalBinding, snapshot: TranscriptSnapshot) => {
    if (snapshot.source === "jsonl" && !canReadTranscript(binding)) return null;
    const previous = binding.transcript;
    if (transcriptIdentity(previous) !== transcriptIdentity(snapshot)) {
      ++binding.generation;
    } else if (previous && snapshot.source === "jsonl") {
      // A delayed request may supply less history or older content than an update already shown.
      if (
        snapshot.updatedAtMs < previous.updatedAtMs ||
        (snapshot.updatedAtMs === previous.updatedAtMs &&
          snapshot.totalEntries === previous.totalEntries &&
          snapshot.entries.length < previous.entries.length)
      ) {
        return previous;
      }
    }

    binding.transcript = snapshot;
    const address = binding.terminal.address;
    setView((prev) => ({ ...prev, transcripts: { ...prev.transcripts, [address]: snapshot } }));
    return snapshot;
  }, []);

  useEffect(() => {
    setView(initialView(baseUrl, connectionAttempt));
    if (!baseUrl) return;

    // Retain knowledge of process ownership across reconnects to the same server.
    if (foregroundHistoryRef.current?.url !== baseUrl) {
      foregroundHistoryRef.current = { url: baseUrl, addresses: new Set() };
    }
    const knownForegrounds = foregroundHistoryRef.current.addresses;
    const connection: Connection = {
      url: baseUrl,
      attempt: connectionAttempt,
      ready: false,
      terminals: new Map(),
      requests: new AbortController(),
    };
    connectionRef.current = connection;

    let socket: WebSocket | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = RETRY_DELAY_MS;

    function retry(reason: string) {
      if (!isConnectionCurrent(connection)) return;
      clearTimeout(handshakeTimer);
      const previous = socket;
      socket = undefined;
      previous?.close();
      connection.ready = false;
      connection.requests.abort();
      connection.terminals.clear();
      setView((prev) => ({ ...prev, connectionState: "reconnecting", error: reason }));
      reconnectTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 8_000);
    }

    function connect() {
      if (!isConnectionCurrent(connection)) return;

      let current: WebSocket;
      try {
        current = new WebSocket(`${connection.url.replace(/^http/, "ws")}/ws`);
      } catch {
        retry("无法建立连接，请检查服务地址和网络。");
        return;
      }
      socket = current;
      handshakeTimer = setTimeout(() => {
        if (socket === current) retry("服务响应超时，请检查 Argali 是否正在运行。");
      }, CONNECT_TIMEOUT_MS);

      current.onclose = () => {
        if (socket === current) retry("连接已断开，正在尝试重连。");
      };
      current.onerror = () => {
        if (socket === current) retry("无法连接到 Argali，请检查服务地址和网络。");
      };
      current.onmessage = (event) => {
        if (socket !== current || !isConnectionCurrent(connection)) return;
        let message: ServerWsMessage;
        try {
          message = JSON.parse(String(event.data)) as ServerWsMessage;
        } catch {
          return;
        }
        if (!message || typeof message !== "object") return;

        if (message.type === "hello") {
          if (
            !Array.isArray(message.terminals) ||
            !message.terminals.every((terminal) => typeof terminal?.address === "string") ||
            (message.mode !== "mock" && message.mode !== "herdr")
          ) return;
          clearTimeout(handshakeTimer);
          retryDelay = RETRY_DELAY_MS;
          connection.requests.abort();
          connection.requests = new AbortController();
          connection.terminals = new Map(
            message.terminals.map((terminal) => [terminal.address, terminalBinding(terminal, knownForegrounds)]),
          );
          for (const address of knownForegrounds) {
            if (!connection.terminals.has(address)) knownForegrounds.delete(address);
          }
          connection.ready = true;
          setView((prev) => ({
            ...prev,
            connectionState: "connected",
            error: null,
            mode: message.mode,
            terminals: message.terminals,
            transcripts: {},
            helloCount: prev.helloCount + 1,
          }));
        } else if (connection.ready && message.type === "terminal_update") {
          const terminal = message.terminal;
          if (typeof terminal?.address !== "string") return;
          const binding = connection.terminals.get(terminal.address);
          const previous = binding?.terminal;
          const foregroundChanged =
            previous &&
            (previous.cliHint !== terminal.cliHint ||
              previous.foreground?.pid !== terminal.foreground?.pid ||
              (previous.interaction?.kind === "terminal_only") !==
                (terminal.interaction?.kind === "terminal_only"));

          if (!binding || foregroundChanged) {
            connection.terminals.set(terminal.address, terminalBinding(terminal, knownForegrounds));
          } else {
            binding.terminal = terminal;
          }

          setView((prev) => ({
            ...prev,
            terminals: [...prev.terminals.filter(({ address }) => address !== terminal.address), terminal],
            transcripts: foregroundChanged
              ? withoutTranscript(prev.transcripts, terminal.address)
              : prev.transcripts,
          }));
        } else if (connection.ready && message.type === "terminal_removed") {
          const { address } = message;
          connection.terminals.delete(address);
          knownForegrounds.delete(address);
          setView((prev) => ({
            ...prev,
            terminals: prev.terminals.filter((terminal) => terminal.address !== address),
            transcripts: withoutTranscript(prev.transcripts, address),
          }));
        } else if (connection.ready && message.type === "transcript_update") {
          const binding = connection.terminals.get(message.address);
          const snapshot = message.transcript;
          if (binding && (snapshot?.source === "jsonl" || snapshot?.source === "none")) {
            applyTranscript(binding, snapshot);
          }
        }
      };
    }

    connect();
    return () => {
      if (connectionRef.current === connection) connectionRef.current = null;
      connection.ready = false;
      connection.requests.abort();
      clearTimeout(handshakeTimer);
      clearTimeout(reconnectTimer);
      const previous = socket;
      socket = undefined;
      previous?.close();
    };
  }, [applyTranscript, baseUrl, connectionAttempt, isConnectionCurrent]);

  const requestFor = useCallback((address: string) => {
    const connection = connectionRef.current;
    if (
      !connection?.ready ||
      !sameTarget(connection, { url: baseUrl, attempt: connectionAttempt }) ||
      !isConnectionCurrent(connection)
    ) return null;
    const binding = connection.terminals.get(address);
    if (!binding) return null;
    return {
      connection,
      binding,
      path: `/api/terminals/${encodeURIComponent(address)}`,
      isCurrent: () => isConnectionCurrent(connection) &&
        connection.ready && connection.terminals.get(address) === binding,
    };
  }, [baseUrl, connectionAttempt, isConnectionCurrent]);

  const loadTranscript = useCallback(async (address: string, limit = 120) => {
    const request = requestFor(address);
    if (!request || !canReadTranscript(request.binding)) return null;
    const { connection, binding, path, isCurrent } = request;
    const generation = binding.generation;
    const sequence = ++binding.transcriptRequest;
    try {
      const { ok, body } = await requestJson<{ transcript?: TranscriptSnapshot }>(
        connection,
        `${path}/transcript?limit=${encodeURIComponent(limit)}`,
      );
      if (!ok || !body.transcript || !isCurrent() || binding.transcriptRequest !== sequence) return null;
      if (binding.generation !== generation) return binding.transcript ?? null;
      return applyTranscript(binding, body.transcript);
    } catch {
      return null;
    }
  }, [applyTranscript, requestFor]);

  const loadStepDetail = useCallback(async (address: string, stepId: string) => {
    const request = requestFor(address);
    if (!request || !canReadTranscript(request.binding)) return null;
    const { connection, binding, path, isCurrent } = request;
    const generation = binding.generation;
    try {
      const { ok, body } = await requestJson<{ detail?: TranscriptStepDetail }>(
        connection,
        `${path}/transcript/detail?stepId=${encodeURIComponent(stepId)}`,
      );
      return ok && isCurrent() && binding.generation === generation ? body.detail ?? null : null;
    } catch {
      return null;
    }
  }, [requestFor]);

  const fetchGrid = useCallback(async (address: string) => {
    const request = requestFor(address);
    if (!request) return null;
    const { connection, binding, path, isCurrent } = request;
    const sequence = ++binding.gridRequest;
    try {
      const { ok, body } = await requestJson<{ grid?: ScreenGrid }>(connection, `${path}/grid`);
      return ok && isCurrent() && binding.gridRequest === sequence ? body.grid ?? null : null;
    } catch {
      return null;
    }
  }, [requestFor]);

  const sendAction = useCallback(async (address: string, action: ActionRequest): Promise<ActionResult> => {
    const request = requestFor(address);
    if (!request) return { ok: false, error: "会话当前未连接。" };

    try {
      const { ok, body } = await requestJson<Partial<ActionResult>>(request.connection, `${request.path}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      });
      if (request.isCurrent()) {
        if (ok && body?.ok === true) return { ...body, ok: true };
        return { ...body, ok: false, error: body?.error ?? "Argali 拒绝了该操作。" };
      }
    } catch {
      // Network failures do not establish whether the server applied a submitted action.
    }
    return { ok: false, error: "无法确认操作结果，请查看会话状态。" };
  }, [requestFor]);

  const currentView = sameTarget(view, { url: baseUrl, attempt: connectionAttempt })
    ? view
    : initialView(baseUrl, connectionAttempt);
  const terminals = useMemo(() => [...currentView.terminals].sort((a, b) =>
    statePriority[a.state] - statePriority[b.state] || a.address.localeCompare(b.address),
  ), [currentView.terminals]);

  return {
    connectionState: currentView.connectionState,
    mode: currentView.mode,
    error: currentView.error,
    terminals,
    transcripts: currentView.transcripts,
    helloCount: currentView.helloCount,
    loadTranscript,
    loadStepDetail,
    fetchGrid,
    sendAction,
  };
}
