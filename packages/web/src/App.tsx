import React, { useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import type {
  ActionRequest,
  ActionResult,
  GitDiffSnapshot,
  ServerWsMessage,
  TerminalSnapshot,
} from "@herdr-cp/protocol";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function App() {
  const [mode, setMode] = useState<"mock" | "herdr">("mock");
  const [fixedSize, setFixedSize] = useState({ cols: 200, rows: 120 });
  const [connected, setConnected] = useState(false);
  const [terminals, setTerminals] = useState<Record<string, TerminalSnapshot>>({});
  const [selectedAddr, setSelectedAddr] = useState<string>("");
  const [rightTab, setRightTab] = useState<"card" | "json" | "diff">("card");
  const [inputText, setInputText] = useState("");
  const [captureLabel, setCaptureLabel] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [gitDiff, setGitDiff] = useState<GitDiffSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const vtHistoryRef = useRef<Map<string, Uint8Array[]>>(new Map());
  const selectedAddrRef = useRef<string>("");

  useEffect(() => {
    selectedAddrRef.current = selectedAddr;
  }, [selectedAddr]);

  const terminalList = useMemo(
    () => Object.values(terminals).sort((a, b) => a.address.localeCompare(b.address)),
    [terminals],
  );
  const active = selectedAddr ? terminals[selectedAddr] : terminalList[0];

  useEffect(() => {
    if (!selectedAddr && terminalList.length > 0) {
      setSelectedAddr(terminalList[0].address);
    }
  }, [selectedAddr, terminalList]);

  // Mount xterm.js at the exact fixed logical grid size (never resizes remote PTY).
  useEffect(() => {
    if (!termContainerRef.current) return;
    const term = new Terminal({
      cols: fixedSize.cols,
      rows: fixedSize.rows,
      fontSize: 12,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: {
        background: "#090b10",
        foreground: "#e6ebf5",
        cursor: "#4f8cff",
      },
      convertEol: false,
      scrollback: 1000,
    });
    term.open(termContainerRef.current);
    xtermRef.current = term;
    return () => {
      term.dispose();
      xtermRef.current = null;
    };
  }, [fixedSize.cols, fixedSize.rows]);

  // Replay buffered VT chunks when switching active terminal.
  useEffect(() => {
    const term = xtermRef.current;
    if (!term || !active) return;
    term.reset();
    const chunks = vtHistoryRef.current.get(active.address) ?? [];
    for (const chunk of chunks) {
      term.write(chunk);
    }
    term.scrollToBottom();
    if (termContainerRef.current) {
      termContainerRef.current.scrollTop = termContainerRef.current.scrollHeight;
    }
  }, [active?.address]);

  // Connect to parser server WebSocket.
  useEffect(() => {
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`);

    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as ServerWsMessage;
      if (msg.type === "hello") {
        setMode(msg.mode);
        setFixedSize(msg.fixedSize);
        const map: Record<string, TerminalSnapshot> = {};
        for (const t of msg.terminals) {
          map[t.address] = t;
        }
        setTerminals(map);
        if (msg.terminals.length > 0) {
          setSelectedAddr((prev) => prev || msg.terminals[0].address);
        }
      } else if (msg.type === "terminal_update") {
        setTerminals((prev) => ({
          ...prev,
          [msg.terminal.address]: msg.terminal,
        }));
      } else if (msg.type === "terminal_removed") {
        vtHistoryRef.current.delete(msg.address);
        setTerminals((prev) => {
          const next = { ...prev };
          delete next[msg.address];
          return next;
        });
      } else if (msg.type === "vt_chunk") {
        const bytes = base64ToBytes(msg.dataBase64);
        const list = msg.reset ? [] : (vtHistoryRef.current.get(msg.address) ?? []);
        list.push(bytes);
        if (list.length > 400) list.splice(0, list.length - 400);
        vtHistoryRef.current.set(msg.address, list);

        if (msg.address === selectedAddrRef.current && xtermRef.current) {
          if (msg.reset) xtermRef.current.reset();
          xtermRef.current.write(bytes, () => {
            xtermRef.current?.scrollToBottom();
            if (termContainerRef.current) {
              termContainerRef.current.scrollTop = termContainerRef.current.scrollHeight;
            }
          });
        }
      }
    };

    return () => ws.close();
  }, []);

  // Load side-channel git diff when switching to Diff tab.
  useEffect(() => {
    if (rightTab !== "diff" || !active) return;
    fetch(`/api/terminals/${encodeURIComponent(active.address)}/diff`)
      .then((r) => r.json())
      .then((data: GitDiffSnapshot) => setGitDiff(data))
      .catch(() => setGitDiff(null));
  }, [rightTab, active?.address]);

  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((prev) => (prev === message ? null : prev));
    }, 3500);
  };

  const sendAction = async (action: ActionRequest) => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(active.address)}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action),
      });
      const result = (await res.json()) as ActionResult;
      if (result.ok) {
        showToast(
          result.sentKeys ? `Injected keys: ${result.sentKeys.join(" → ")}` : "Action sent",
        );
      } else {
        showToast(`Blocked (${result.code ?? "error"}): ${result.error}`);
      }
    } catch (err) {
      showToast(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const captureFrame = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/terminals/${encodeURIComponent(active.address)}/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: captureLabel }),
      });
      const data = (await res.json()) as { fixture?: { id: string } };
      if (data.fixture) {
        setCaptureLabel("");
        showToast(`Saved fixture: ${data.fixture.id}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const blockedCount = terminalList.filter((t) => t.state === "blocked").length;

  return (
    <div className="layout">
      <header className="topbar">
        <div className="brand">
          <span>Herdr Parser Lab</span>
          <span className="badge">{mode === "mock" ? "MOCK CORE" : "LIVE HERDR-CORE"}</span>
          <span className="badge">
            Grid {fixedSize.cols}×{fixedSize.rows}
          </span>
          <span className={`badge ${connected ? "idle" : "error"}`}>
            {connected ? "WS Connected" : "Disconnected"}
          </span>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {blockedCount > 0 && (
            <span className="badge blocked">{blockedCount} Blocked · Needs Action</span>
          )}
        </div>
      </header>

      <nav className="tabs">
        {terminalList.map((t) => (
          <button
            key={t.address}
            className={`tab ${active?.address === t.address ? "active" : ""}`}
            onClick={() => setSelectedAddr(t.address)}
          >
            <strong>{t.name ?? t.address}</strong>
            <span className={`badge ${t.state}`}>{t.state}</span>
            <span className="badge">{t.cliHint}</span>
          </button>
        ))}
      </nav>

      <main className="main">
        {/* Left pane: always-visible Live Terminal escape hatch */}
        <section className="left-pane">
          <div className="pane-header">
            <span>
              Live Terminal (Escape Hatch) · {active ? `${active.address} (${active.cols}×${active.rows})` : "—"}
            </span>
            <span>{active ? `source: ${active.stateSource} · ${active.stable ? "stable" : "updating"}` : ""}</span>
          </div>
          <div className="term-wrap" ref={termContainerRef} />
          <div className="keybar">
            {["up", "down", "enter", "tab", "shift+tab", "esc", "1", "2", "3"].map((key) => (
              <button
                key={key}
                className="key-btn"
                disabled={!active || busy}
                onClick={() => sendAction({ type: "keys", keys: [key] })}
              >
                {key}
              </button>
            ))}
            <button
              className="key-btn danger"
              disabled={!active || busy}
              onClick={() => sendAction({ type: "interrupt" })}
            >
              Interrupt (Esc/Ctrl+C)
            </button>
          </div>
        </section>

        {/* Right pane: Extracted mobile interaction card + raw JSON + side-channel Git Diff */}
        <aside className="right-pane">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div className="subtabs">
              <button
                className={`subtab ${rightTab === "card" ? "active" : ""}`}
                onClick={() => setRightTab("card")}
              >
                Mobile Card
              </button>
              <button
                className={`subtab ${rightTab === "json" ? "active" : ""}`}
                onClick={() => setRightTab("json")}
              >
                Parsed JSON
              </button>
              <button
                className={`subtab ${rightTab === "diff" ? "active" : ""}`}
                onClick={() => setRightTab("diff")}
              >
                Git Diff
              </button>
            </div>
            {active && (
              <span className="badge">hash {active.interaction.snapshotHash}</span>
            )}
          </div>

          {toast && <div className="toast">{toast}</div>}

          {active && rightTab === "card" && (
            <>
              <div className="card">
                <div className="card-title">
                  <span>
                    {active.interaction.kind.toUpperCase()} · {active.interaction.ruleId}
                  </span>
                  <span className={`badge ${active.state}`}>
                    {active.state} ({Math.round(active.interaction.confidence * 100)}%)
                  </span>
                </div>

                {active.interaction.kind === "choice" && (
                  <>
                    {active.interaction.contextLines.length > 0 && (
                      <div className="context-box">
                        {active.interaction.contextLines.join("\n")}
                      </div>
                    )}
                    <div className="option-list">
                      {active.interaction.options.map((opt) => (
                        <button
                          key={opt.index}
                          className={`option-btn ${opt.selected ? "selected" : ""}`}
                          disabled={busy}
                          onClick={() =>
                            sendAction({
                              type: "select_option",
                              optionIndex: opt.index,
                              expectedHash: active.interaction.snapshotHash,
                            })
                          }
                        >
                          <span className="option-key">{opt.shortcutKey ?? opt.index + 1}</span>
                          <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <span>{opt.label}</span>
                            {opt.description && (
                              <span style={{ fontSize: 11, color: "var(--muted)" }}>{opt.description}</span>
                            )}
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {active.interaction.kind === "confirm" && (
                  <>
                    {active.interaction.contextLines.length > 0 && (
                      <div className="context-box">
                        {active.interaction.contextLines.join("\n")}
                      </div>
                    )}
                    <div style={{ fontSize: 14, fontWeight: 600 }}>{active.interaction.question}</div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        className="primary-btn"
                        style={{ flex: 1 }}
                        disabled={busy}
                        onClick={() =>
                          sendAction({
                            type: "confirm",
                            accepted: true,
                            expectedHash: active.interaction.snapshotHash,
                          })
                        }
                      >
                        Approve ({active.interaction.yesKey})
                      </button>
                      <button
                        className="secondary-btn"
                        style={{ flex: 1 }}
                        disabled={busy}
                        onClick={() =>
                          sendAction({
                            type: "confirm",
                            accepted: false,
                            expectedHash: active.interaction.snapshotHash,
                          })
                        }
                      >
                        Reject ({active.interaction.noKey})
                      </button>
                    </div>
                  </>
                )}

                {active.interaction.kind === "text_input" && (
                  <>
                    {active.interaction.contextLines.length > 0 && (
                      <div className="context-box">
                        {active.interaction.contextLines.join("\n")}
                      </div>
                    )}
                    <form
                      className="input-row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!inputText.trim()) return;
                        void sendAction({
                          type: "send_text",
                          text: inputText,
                          expectedHash: active.interaction.snapshotHash,
                        }).then(() => setInputText(""));
                      }}
                    >
                      <input
                        className="text-input"
                        value={inputText}
                        onChange={(e) => setInputText(e.target.value)}
                        placeholder={active.interaction.placeholder ?? "Send instruction to agent..."}
                      />
                      <button className="primary-btn" type="submit" disabled={busy || !inputText.trim()}>
                        Send
                      </button>
                    </form>
                  </>
                )}

                {active.interaction.kind === "terminal_only" && (
                  <div style={{ fontSize: 13, color: "var(--muted)", lineHeight: 1.6 }}>
                    <div>
                      <strong>Terminal-Only Mode</strong>
                    </div>
                    <div>{active.interaction.reason}</div>
                    {active.interaction.foreground && (
                      <div className="context-box" style={{ marginTop: 8 }}>
                        pid={active.interaction.foreground.pid} · {active.interaction.foreground.name}{" "}
                        ({active.interaction.foreground.argv.join(" ")})
                      </div>
                    )}
                  </div>
                )}

                {active.interaction.kind === "fallback" && (
                  <>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>
                      {active.interaction.reason} — use the Live Terminal keybar on the left as your escape hatch.
                    </div>
                    <div className="context-box">{active.interaction.bottomLines.join("\n")}</div>
                  </>
                )}
              </div>

              {/* Capture Frame Fixture Card */}
              <div className="card">
                <div className="card-title">
                  <span>Fixture Recorder (Golden Regression Tests)</span>
                </div>
                <div className="input-row">
                  <input
                    className="text-input"
                    value={captureLabel}
                    onChange={(e) => setCaptureLabel(e.target.value)}
                    placeholder="Fixture label, e.g. claude-bash-approve"
                  />
                  <button className="secondary-btn" disabled={busy} onClick={captureFrame}>
                    Capture Frame
                  </button>
                </div>
              </div>
            </>
          )}

          {active && rightTab === "json" && (
            <div className="card">
              <div className="card-title">
                <span>Extracted Snapshot JSON</span>
              </div>
              <pre className="json-pre">{JSON.stringify(active, null, 2)}</pre>
            </div>
          )}

          {active && rightTab === "diff" && (
            <div className="card">
              <div className="card-title">
                <span>Side-Channel Git Diff {gitDiff?.branch ? `(${gitDiff.branch})` : ""}</span>
                <span className="badge">{gitDiff?.files.length ?? 0} changed</span>
              </div>
              {gitDiff?.files.map((f) => (
                <div
                  key={f.path}
                  style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}
                >
                  <span>
                    <strong>[{f.status}]</strong> {f.path}
                  </span>
                  <span>
                    <span style={{ color: "#4ade80" }}>+{f.additions}</span>{" "}
                    <span style={{ color: "#f87171" }}>-{f.deletions}</span>
                  </span>
                </div>
              ))}
              <pre className="json-pre">{gitDiff?.diff || "No unstaged diff in this cwd."}</pre>
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
