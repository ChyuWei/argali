import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActionRequest,
  ActionResult,
  FolderBrowseResult,
  GitDiffSnapshot,
  ServerWsMessage,
  TerminalSnapshot,
  TranscriptSnapshot,
  TranscriptStepDetail,
} from "@argali/protocol";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function transcriptIdentity(t?: TranscriptSnapshot | null): string {
  if (!t || t.source !== "jsonl") return "none";
  return `${t.cli}|${t.sessionId ?? ""}|${t.filePath ?? ""}`;
}

export type VtChunkListener = (address: string, bytes: Uint8Array, reset?: boolean) => void;

export interface SpawnTerminalParams {
  name?: string;
  argv?: string[];
  line?: string;
  cwd?: string;
}

/**
 * Frontend-agnostic connection & state hook for @argali/server.
 * Handles WS auto-reconnect with exponential backoff, per-terminal VT chunk buffering,
 * optimistic-locked actions, fixture capture, diff fetching, and terminal spawn/kill.
 */
export function useLensClient() {
  const [mode, setMode] = useState<"mock" | "herdr">("mock");
  const [fixedSize, setFixedSize] = useState({ cols: 200, rows: 120 });
  const [connectionState, setConnectionState] = useState<"connecting" | "open" | "reconnecting">(
    "connecting",
  );
  const [helloCount, setHelloCount] = useState(0);
  const [terminals, setTerminals] = useState<Record<string, TerminalSnapshot>>({});
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptSnapshot>>({});
  const [busy, setBusy] = useState(false);

  const vtHistoryRef = useRef<Map<string, Uint8Array[]>>(new Map());
  const vtListenersRef = useRef<Set<VtChunkListener>>(new Set());
  const stepDetailCacheRef = useRef<Map<string, TranscriptStepDetail>>(new Map());
  const transcriptIdentityRef = useRef<Map<string, string>>(new Map());
  const transcriptBindingGenRef = useRef<Map<string, number>>(new Map());
  const transcriptFetchSeqRef = useRef<Map<string, number>>(new Map());

  const bumpBindingGen = useCallback((address: string): number => {
    const next = (transcriptBindingGenRef.current.get(address) ?? 0) + 1;
    transcriptBindingGenRef.current.set(address, next);
    return next;
  }, []);

  const bumpFetchSeq = useCallback((address: string): number => {
    const next = (transcriptFetchSeqRef.current.get(address) ?? 0) + 1;
    transcriptFetchSeqRef.current.set(address, next);
    return next;
  }, []);

  const clearStepDetailsForAddress = useCallback((address: string) => {
    const prefix = `${address}:`;
    for (const key of stepDetailCacheRef.current.keys()) {
      if (key.startsWith(prefix)) {
        stepDetailCacheRef.current.delete(key);
      }
    }
  }, []);

  const applyTranscript = useCallback(
    (address: string, next: TranscriptSnapshot) => {
      const nextId = transcriptIdentity(next);
      const prevId = transcriptIdentityRef.current.get(address) ?? "none";
      if (nextId !== prevId) {
        clearStepDetailsForAddress(address);
        transcriptIdentityRef.current.set(address, nextId);
        bumpBindingGen(address);
      }
      setTranscripts((prev) => ({ ...prev, [address]: next }));
    },
    [bumpBindingGen, clearStepDetailsForAddress],
  );

  const subscribeVt = useCallback((listener: VtChunkListener) => {
    vtListenersRef.current.add(listener);
    return () => {
      vtListenersRef.current.delete(listener);
    };
  }, []);

  const getVtHistory = useCallback((address: string): Uint8Array[] => {
    return vtHistoryRef.current.get(address) ?? [];
  }, []);

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let retryMs = 800;
    let retryTimer: number | null = null;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${window.location.host}/ws`);

      ws.onopen = () => {
        if (disposed) return;
        retryMs = 800;
        setConnectionState("open");
      };

      ws.onclose = () => {
        if (disposed) return;
        setConnectionState("reconnecting");
        retryTimer = window.setTimeout(() => {
          retryMs = Math.min(retryMs * 1.6, 8000);
          connect();
        }, retryMs);
      };

      ws.onerror = () => {
        ws?.close();
      };

      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
        if (msg.type === "hello") {
          setMode(msg.mode);
          setFixedSize(msg.fixedSize);
          const map: Record<string, TerminalSnapshot> = {};
          for (const t of msg.terminals) {
            map[t.address] = t;
          }
          // Invalidate any pre-reconnect in-flight GET /transcript requests across all addresses.
          const knownAddrs = new Set<string>([
            ...transcriptIdentityRef.current.keys(),
            ...transcriptFetchSeqRef.current.keys(),
            ...Object.keys(map),
          ]);
          for (const addr of knownAddrs) {
            bumpFetchSeq(addr);
            if (!(addr in map)) {
              clearStepDetailsForAddress(addr);
              transcriptIdentityRef.current.delete(addr);
              bumpBindingGen(addr);
            }
          }
          setTerminals(map);
          setHelloCount((c) => c + 1);
        } else if (msg.type === "terminal_update") {
          setTerminals((prev) => ({
            ...prev,
            [msg.terminal.address]: msg.terminal,
          }));
        } else if (msg.type === "terminal_removed") {
          vtHistoryRef.current.delete(msg.address);
          clearStepDetailsForAddress(msg.address);
          transcriptIdentityRef.current.delete(msg.address);
          bumpBindingGen(msg.address);
          bumpFetchSeq(msg.address);
          setTerminals((prev) => {
            const next = { ...prev };
            delete next[msg.address];
            return next;
          });
          setTranscripts((prev) => {
            if (!(msg.address in prev)) return prev;
            const next = { ...prev };
            delete next[msg.address];
            return next;
          });
        } else if (msg.type === "transcript_update") {
          applyTranscript(msg.address, msg.transcript);
        } else if (msg.type === "vt_chunk") {
          const bytes = base64ToBytes(msg.dataBase64);
          const list = msg.reset ? [] : (vtHistoryRef.current.get(msg.address) ?? []);
          list.push(bytes);
          if (list.length > 400) list.splice(0, list.length - 400);
          vtHistoryRef.current.set(msg.address, list);

          for (const fn of vtListenersRef.current) {
            fn(msg.address, bytes, msg.reset);
          }
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  const terminalList = useMemo(() => {
    const rank = (s: TerminalSnapshot["state"]) =>
      s === "blocked" ? 0 : s === "error" ? 1 : s === "working" ? 2 : s === "idle" ? 3 : 4;
    return Object.values(terminals).sort((a, b) => {
      const dr = rank(a.state) - rank(b.state);
      return dr !== 0 ? dr : a.address.localeCompare(b.address);
    });
  }, [terminals]);

  const sendAction = useCallback(
    async (address: string, action: ActionRequest): Promise<ActionResult> => {
      setBusy(true);
      try {
        const res = await fetch(`/api/terminals/${encodeURIComponent(address)}/action`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(action),
        });
        return (await res.json()) as ActionResult;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const captureFixture = useCallback(
    async (address: string, label: string): Promise<{ id: string } | null> => {
      setBusy(true);
      try {
        const res = await fetch(`/api/terminals/${encodeURIComponent(address)}/capture`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label }),
        });
        const data = (await res.json()) as { fixture?: { id: string } };
        return data.fixture ?? null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const fetchDiff = useCallback(async (address: string): Promise<GitDiffSnapshot | null> => {
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(address)}/diff`);
      if (!res.ok) return null;
      return (await res.json()) as GitDiffSnapshot;
    } catch {
      return null;
    }
  }, []);

  const fetchTranscript = useCallback(
    async (address: string, limit = 120): Promise<TranscriptSnapshot | null> => {
      const startGen = transcriptBindingGenRef.current.get(address) ?? 0;
      const startSeq = bumpFetchSeq(address);
      try {
        const res = await fetch(
          `/api/terminals/${encodeURIComponent(address)}/transcript?limit=${limit}`,
        );
        if (!res.ok) return null;
        const data = (await res.json()) as { transcript?: TranscriptSnapshot };
        if (!data.transcript) return null;
        // Reject stale HTTP response if binding generation changed (B->none, A->none->A,
        // or terminal removed) or a newer fetch/reconnect superseded this request.
        if (
          (transcriptBindingGenRef.current.get(address) ?? 0) !== startGen ||
          (transcriptFetchSeqRef.current.get(address) ?? 0) !== startSeq
        ) {
          return null;
        }
        applyTranscript(address, data.transcript);
        return data.transcript;
      } catch {
        return null;
      }
    },
    [applyTranscript, bumpFetchSeq],
  );

  const fetchStepDetail = useCallback(
    async (address: string, stepId: string): Promise<TranscriptStepDetail | null> => {
      const startIdentity = transcriptIdentityRef.current.get(address) ?? "none";
      const startGen = transcriptBindingGenRef.current.get(address) ?? 0;
      if (startIdentity === "none") {
        return null;
      }
      const cacheKey = `${address}:${startGen}:${stepId}`;
      const cached = stepDetailCacheRef.current.get(cacheKey);
      if (cached && cached.status !== "running") {
        return cached;
      }
      try {
        const res = await fetch(
          `/api/terminals/${encodeURIComponent(address)}/transcript/detail?stepId=${encodeURIComponent(stepId)}`,
        );
        if (!res.ok) {
          stepDetailCacheRef.current.delete(cacheKey);
          return null;
        }
        const data = (await res.json()) as { detail?: TranscriptStepDetail };
        if (!data.detail) return null;
        // Discard stale responses if binding generation changed while in flight (covers A->none, A->B, A->none->A).
        if (
          (transcriptBindingGenRef.current.get(address) ?? 0) !== startGen ||
          (transcriptIdentityRef.current.get(address) ?? "none") !== startIdentity
        ) {
          return null;
        }
        stepDetailCacheRef.current.set(cacheKey, data.detail);
        return data.detail;
      } catch {
        return null;
      }
    },
    [],
  );

  const browseFolders = useCallback(
    async (targetPath?: string, showHidden = false): Promise<{
      data?: FolderBrowseResult;
      error?: string;
    }> => {
      try {
        const qs = new URLSearchParams();
        if (targetPath) qs.set("path", targetPath);
        if (showHidden) qs.set("hidden", "1");
        const res = await fetch(`/api/folders?${qs.toString()}`);
        const body = (await res.json()) as FolderBrowseResult & { error?: string };
        if (!res.ok) return { error: body.error ?? "读取目录失败" };
        return { data: body };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    [],
  );

  const spawnTerminal = useCallback(
    async (params: SpawnTerminalParams): Promise<TerminalSnapshot | null> => {
      setBusy(true);
      try {
        const res = await fetch("/api/terminals", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { terminal?: TerminalSnapshot };
        return data.terminal ?? null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const killTerminal = useCallback(async (address: string): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(address)}`, {
        method: "DELETE",
      });
      return res.ok;
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    mode,
    fixedSize,
    connectionState,
    helloCount,
    terminals,
    transcripts,
    terminalList,
    busy,
    subscribeVt,
    getVtHistory,
    sendAction,
    captureFixture,
    fetchDiff,
    fetchTranscript,
    fetchStepDetail,
    browseFolders,
    spawnTerminal,
    killTerminal,
  };
}
