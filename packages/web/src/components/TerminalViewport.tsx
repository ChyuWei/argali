import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import type {
  ActionRequest,
  TerminalSnapshot,
  ToolStepKind,
  TranscriptSnapshot,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import type { VtChunkListener } from "../hooks/useLensClient";
import { MarkdownText } from "./MarkdownText";

export type ViewMode = "reader" | "terminal";

interface TerminalViewportProps {
  terminal: TerminalSnapshot;
  transcript?: TranscriptSnapshot;
  fixedSize: { cols: number; rows: number };
  viewMode: ViewMode;
  showKeybar: boolean;
  busy: boolean;
  subscribeVt: (listener: VtChunkListener) => () => void;
  getVtHistory: (address: string) => Uint8Array[];
  onLoadMoreTranscript?: () => void;
  onFetchStepDetail: (stepId: string) => Promise<TranscriptStepDetail | null>;
  onAction: (action: ActionRequest) => void;
}

const VIRTUAL_KEYS: Array<{ label: string; key: string; tone?: "accent" | "subtle" }> = [
  { label: "Esc", key: "esc" },
  { label: "Tab", key: "tab" },
  { label: "⇧Tab", key: "shift+tab" },
  { label: "↑", key: "up" },
  { label: "↓", key: "down" },
  { label: "←", key: "left" },
  { label: "→", key: "right" },
  { label: "Enter", key: "enter", tone: "accent" },
  { label: "^C", key: "ctrl+c" },
];

const KIND_LABELS: Record<ToolStepKind, string> = {
  read: "读",
  edit: "改",
  run: "跑",
  search: "搜",
  web: "网",
  agent: "代理",
  other: "工具",
};

function ToolStepRow({
  tool,
  onFetchDetail,
}: {
  tool: TranscriptToolItem;
  onFetchDetail: (stepId: string) => Promise<TranscriptStepDetail | null>;
}) {
  const [detail, setDetail] = useState<TranscriptStepDetail | null>(null);
  const [loading, setLoading] = useState(false);

  const handleToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (!e.currentTarget.open) return;
    if (detail && detail.status !== "running") return;
    setLoading(true);
    void onFetchDetail(tool.id)
      .then((res) => {
        if (res) setDetail(res);
      })
      .finally(() => setLoading(false));
  };

  return (
    <details className="tool-item" onToggle={handleToggle}>
      <summary className="tool-item-head">
        <span className={`tool-status status-${tool.status}`}>
          {tool.status === "error" ? "✕" : tool.status === "running" ? "…" : "✓"}
        </span>
        <span className={`tool-kind-badge kind-${tool.kind}`}>{KIND_LABELS[tool.kind]}</span>
        <span className="tool-summary mono">{tool.summary}</span>
        {(tool.added !== undefined || tool.deleted !== undefined) && (
          <span className="tool-diff-stat mono">
            {tool.added ? <span className="add">+{tool.added}</span> : null}
            {tool.deleted ? <span className="del"> -{tool.deleted}</span> : null}
          </span>
        )}
      </summary>

      <div className="tool-detail">
        {loading && !detail ? (
          <div className="tool-loading">按需加载详情中…</div>
        ) : !detail ? (
          <div className="tool-loading">暂无更多详情</div>
        ) : (
          <>
            {detail.command && <pre className="tool-pre">$ {detail.command}</pre>}
            {detail.diffLines && detail.diffLines.length > 0 && (
              <pre className="tool-pre tool-diff-pre">
                {detail.diffLines.map((line, i) => {
                  const cls = line.startsWith("+")
                    ? "diff-add"
                    : line.startsWith("-")
                      ? "diff-del"
                      : "";
                  return (
                    <span key={i} className={cls}>
                      {line}
                      {"\n"}
                    </span>
                  );
                })}
              </pre>
            )}
            {!detail.command && !detail.diffLines?.length && detail.input && (
              <pre className="tool-pre">{detail.input}</pre>
            )}
            {detail.output && <pre className="tool-pre output">{detail.output}</pre>}
          </>
        )}
      </div>
    </details>
  );
}

function ToolGroup({
  tools,
  onFetchDetail,
}: {
  tools: TranscriptToolItem[];
  onFetchDetail: (stepId: string) => Promise<TranscriptStepDetail | null>;
}) {
  const names = [...new Set(tools.map((t) => KIND_LABELS[t.kind] || t.name))].slice(0, 4).join(" · ");
  const hasError = tools.some((t) => t.status === "error");
  const isRunning = tools.some((t) => t.status === "running");

  return (
    <details className={`tool-group ${hasError ? "has-error" : ""}`}>
      <summary className="tool-group-summary">
        <span className={`tool-dot ${isRunning ? "running" : hasError ? "error" : "done"}`} />
        <span className="tool-group-title">
          {isRunning
            ? `执行中 · ${names}`
            : `执行了 ${tools.length} 个步骤 · ${names}`}
        </span>
      </summary>
      <div className="tool-list">
        {tools.map((tool) => (
          <ToolStepRow key={tool.id} tool={tool} onFetchDetail={onFetchDetail} />
        ))}
      </div>
    </details>
  );
}

export function TerminalViewport({
  terminal,
  transcript,
  fixedSize,
  viewMode,
  showKeybar,
  busy,
  subscribeVt,
  getVtHistory,
  onLoadMoreTranscript,
  onFetchStepDetail,
  onAction,
}: TerminalViewportProps) {
  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const activeAddrRef = useRef(terminal.address);
  const stickBottomRef = useRef(true);

  useEffect(() => {
    activeAddrRef.current = terminal.address;
    stickBottomRef.current = true;
  }, [terminal.address]);

  const activeCols = terminal.cols > 0 ? terminal.cols : fixedSize.cols;
  const activeRows = terminal.rows > 0 ? terminal.rows : fixedSize.rows;

  const effectiveMode: ViewMode =
    terminal.interaction.kind === "terminal_only" ? "terminal" : viewMode;

  // Mount xterm.js once, then dynamically match each terminal's actual PTY dimensions
  // (never sends resize back to herdr-core; purely reflects the real cols x rows).
  useEffect(() => {
    if (!xtermHostRef.current) return;
    const term = new Terminal({
      cols: activeCols,
      rows: activeRows,
      fontSize: 12.5,
      lineHeight: 1.32,
      fontFamily: "ui-monospace, 'SF Mono', Menlo, Monaco, Consolas, monospace",
      theme: {
        background: "#090c10",
        foreground: "#dce4ee",
        cursor: "#2dd4bf",
        selectionBackground: "rgba(45, 212, 191, 0.28)",
      },
      convertEol: false,
      scrollback: 1000,
    });
    term.open(xtermHostRef.current);
    xtermRef.current = term;
    return () => {
      term.dispose();
      xtermRef.current = null;
    };
    // Mount once per viewport lifecycle; resize is handled below without recreating xterm.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync xterm dimensions & replay buffered chunks when switching terminals, resizing, or entering terminal view.
  useEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    if (term.cols !== activeCols || term.rows !== activeRows) {
      term.resize(activeCols, activeRows);
    }
    term.reset();
    const chunks = getVtHistory(terminal.address);
    const flushScroll = () => {
      term.scrollToBottom();
      if (xtermHostRef.current) {
        xtermHostRef.current.scrollTop = xtermHostRef.current.scrollHeight;
      }
    };
    if (chunks.length === 0) {
      flushScroll();
      return;
    }
    for (let i = 0; i < chunks.length; i++) {
      if (i === chunks.length - 1) {
        term.write(chunks[i], flushScroll);
      } else {
        term.write(chunks[i]);
      }
    }
  }, [terminal.address, activeCols, activeRows, effectiveMode, getVtHistory]);

  // Stream live VT bytes into xterm.
  useEffect(() => {
    return subscribeVt((addr, bytes, reset) => {
      if (addr !== activeAddrRef.current || !xtermRef.current) return;
      if (reset) xtermRef.current.reset();
      xtermRef.current.write(bytes, () => {
        xtermRef.current?.scrollToBottom();
        if (xtermHostRef.current) {
          xtermHostRef.current.scrollTop = xtermHostRef.current.scrollHeight;
        }
      });
    });
  }, [subscribeVt]);

  const hasJsonlTranscript =
    Boolean(transcript && transcript.source === "jsonl" && transcript.entries.length > 0);

  // Auto-scroll Reader/Chat view ONLY when user is already near the bottom.
  useEffect(() => {
    const el = readerRef.current;
    if (effectiveMode === "reader" && el && stickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [effectiveMode, terminal.address, terminal.readerLines, transcript?.updatedAtMs, transcript?.entries.length]);

  const handleReaderScroll = () => {
    const el = readerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickBottomRef.current = distanceFromBottom < 72;
  };

  const shouldShowKeybar =
    showKeybar ||
    effectiveMode === "terminal" ||
    terminal.interaction.kind === "terminal_only" ||
    terminal.interaction.kind === "fallback";

  return (
    <section className="viewport-section">
      <div className="viewport-body">
        {effectiveMode === "reader" && (
          <div className="reader-surface" ref={readerRef} onScroll={handleReaderScroll}>
            <div className="reader-column">
              {hasJsonlTranscript && transcript ? (
                <div className="transcript-stream">
                  {transcript.hasMore && onLoadMoreTranscript && (
                    <button className="load-more-btn" onClick={onLoadMoreTranscript}>
                      加载更早对话（已显示 {transcript.entries.length} / {transcript.totalEntries} 条）
                    </button>
                  )}

                  {transcript.entries.map((entry) => {
                    if (entry.kind === "user") {
                      return (
                        <div key={entry.id} className="msg-user">
                          {entry.text}
                        </div>
                      );
                    }
                    if (entry.kind === "system") {
                      return (
                        <div key={entry.id} className="msg-system">
                          <span>{entry.text}</span>
                        </div>
                      );
                    }
                    return (
                      <div key={entry.id} className="msg-assistant">
                        {entry.thinking && (
                          <details className="thinking-block">
                            <summary className="thinking-summary">思考过程</summary>
                            <div className="thinking-body">{entry.thinking}</div>
                          </details>
                        )}
                        {entry.tools.length > 0 && (
                          <ToolGroup tools={entry.tools} onFetchDetail={onFetchStepDetail} />
                        )}
                        {entry.text && (
                          <div className="msg-assistant-text">
                            <MarkdownText text={entry.text} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : terminal.readerLines.length === 0 ? (
                <div className="reader-empty">等待终端输出…</div>
              ) : (
                terminal.readerLines.map((line, i) =>
                  line.kind === "rule" ? (
                    <div key={i} className="reader-rule" />
                  ) : (
                    <div key={i} className={`reader-line kind-${line.kind}`}>
                      {line.text}
                    </div>
                  ),
                )
              )}
            </div>
          </div>
        )}

        <div
          className={`xterm-surface ${effectiveMode === "terminal" ? "visible" : "hidden"}`}
          ref={xtermHostRef}
        />
      </div>

      {shouldShowKeybar && (
        <div className="keybar-wrap">
          <div className="keybar" role="toolbar" aria-label="终端快捷键">
            {VIRTUAL_KEYS.map((vk) => (
              <button
                key={vk.key}
                className={`vkey ${vk.tone === "accent" ? "accent" : ""}`}
                disabled={busy}
                onClick={() => onAction({ type: "keys", keys: [vk.key] })}
              >
                {vk.label}
              </button>
            ))}
            <button
              className="vkey danger"
              disabled={busy}
              onClick={() => onAction({ type: "interrupt" })}
            >
              中断
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
