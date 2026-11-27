import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionRequest } from "@argali/protocol";
import { useLensClient, type SpawnTerminalParams } from "./hooks/useLensClient";
import { useViewportHeight } from "./hooks/useViewportHeight";
import { useUnreadState } from "./hooks/useUnreadState";
import { TerminalViewport, type ViewMode } from "./components/TerminalViewport";
import { InteractionDock } from "./components/InteractionDock";
import {
  DrawerModal,
  MoreSheet,
  SessionRoster,
  cliGlyph,
  folderName,
  type DrawerTab,
} from "./components/Drawers";

interface ToastMessage {
  id: number;
  text: string;
  tone: "info" | "error";
}

const DRAFTS_STORAGE_KEY = "argali:drafts:v1";

function loadStoredDrafts(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveStoredDrafts(drafts: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    if (Object.keys(drafts).length === 0) {
      window.localStorage.removeItem(DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
    }
  } catch {
    // ignore storage quota / private mode failures
  }
}

function getDefaultViewMode(): ViewMode {
  if (typeof window !== "undefined" && window.innerWidth < 860) {
    return "reader";
  }
  return "terminal";
}

export function App() {
  useViewportHeight();

  const {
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
  } = useLensClient();

  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>(loadStoredDrafts);
  const [transcriptLimits, setTranscriptLimits] = useState<Record<string, number>>({});
  const [viewMode, setViewMode] = useState<ViewMode>(getDefaultViewMode);
  const [keybarOverride, setKeybarOverride] = useState<boolean | null>(null);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((text: string, tone: "info" | "error" = "info") => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), text, tone });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Keep selected terminal valid as terminals appear/disappear.
  useEffect(() => {
    if (terminalList.length === 0) {
      setSelectedAddress(null);
      return;
    }
    if (!selectedAddress || !terminals[selectedAddress]) {
      setSelectedAddress(terminalList[0].address);
    }
  }, [terminalList, terminals, selectedAddress]);

  const active = selectedAddress ? terminals[selectedAddress] : terminalList[0];
  const activeLimit = active ? (transcriptLimits[active.address] ?? 100) : 100;
  const unreadMap = useUnreadState(terminalList, active?.address ?? null);

  useEffect(() => {
    saveStoredDrafts(drafts);
  }, [drafts]);

  // Prune persisted drafts once an authoritative terminal list has been received from the server
  // (covers external terminal_removed events and terminals that ended while disconnected),
  // without wiping restored drafts before the initial hello arrives.
  useEffect(() => {
    if (helloCount === 0) return;
    setDrafts((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [addr, text] of Object.entries(prev)) {
        if (addr in terminals) {
          next[addr] = text;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [helloCount, terminals]);

  useEffect(() => {
    if (!active) return;
    void fetchTranscript(active.address, activeLimit);
  }, [active?.address, activeLimit, helloCount, fetchTranscript]);

  const otherAttentionCount = useMemo(
    () =>
      terminalList.filter(
        (t) =>
          t.address !== active?.address &&
          (t.state === "blocked" || t.state === "error" || Boolean(unreadMap[t.address])),
      ).length,
    [terminalList, active?.address, unreadMap],
  );

  const handleAction = useCallback(
    async (action: ActionRequest): Promise<boolean> => {
      if (!active) return false;
      const res = await sendAction(active.address, action);
      if (!res.ok) {
        if (res.code === "stale_snapshot") {
          showToast("屏幕状态已更新，请重新确认后再操作", "error");
        } else {
          showToast(res.error ?? "操作发送失败", "error");
        }
        return false;
      }
      if (action.type === "interrupt") {
        showToast("已发送中断信号 (Ctrl+C)");
      }
      return true;
    },
    [active, sendAction, showToast],
  );

  const handleCapture = useCallback(
    async (label: string) => {
      if (!active) return;
      const fx = await captureFixture(active.address, label);
      if (fx) {
        showToast(`已保存回归帧 ${fx.id}`);
      } else {
        showToast("保存回归帧失败", "error");
      }
    },
    [active, captureFixture, showToast],
  );

  const handleSpawn = useCallback(
    async (params: SpawnTerminalParams) => {
      const created = await spawnTerminal(params);
      if (created) {
        setSelectedAddress(created.address);
        showToast(`已启动 ${created.name ?? created.address}`);
      } else {
        showToast("启动终端失败", "error");
      }
    },
    [spawnTerminal, showToast],
  );

  const handleKill = useCallback(async () => {
    if (!active) return;
    const addr = active.address;
    const label = active.name ?? addr;
    const ok = await killTerminal(addr);
    if (ok) {
      setDrafts((prev) => {
        if (!(addr in prev)) return prev;
        const copy = { ...prev };
        delete copy[addr];
        return copy;
      });
      showToast(`已结束 ${label}`);
    } else {
      showToast("结束终端失败", "error");
    }
  }, [active, killTerminal, showToast]);

  const handleSelectSession = useCallback((address: string) => {
    setSelectedAddress(address);
    setKeybarOverride(null);
    setRosterOpen(false);
  }, []);

  const handleViewModeChange = useCallback((nextMode: ViewMode) => {
    setViewMode(nextMode);
    setKeybarOverride(null);
  }, []);

  const effectiveMode: ViewMode =
    active?.interaction.kind === "terminal_only" ? "terminal" : viewMode;

  const hasOpenPromptCard =
    active?.interaction.kind === "choice" || active?.interaction.kind === "confirm";

  // Single source of truth for virtual keybar visibility across viewport, More menu, and composer.
  const defaultKeybarVisible =
    Boolean(active) &&
    !hasOpenPromptCard &&
    (effectiveMode === "terminal" ||
      active?.interaction.kind === "terminal_only" ||
      active?.interaction.kind === "fallback");

  const keybarVisible = keybarOverride !== null ? keybarOverride : defaultKeybarVisible;

  const handleToggleKeybar = useCallback(() => {
    setKeybarOverride(!keybarVisible);
  }, [keybarVisible]);

  const activeDraft = active ? (drafts[active.address] ?? "") : "";
  const handleActiveDraftChange = useCallback(
    (nextDraft: string) => {
      if (!active) return;
      const addr = active.address;
      setDrafts((prev) => {
        if (nextDraft === "") {
          if (!(addr in prev)) return prev;
          const copy = { ...prev };
          delete copy[addr];
          return copy;
        }
        return { ...prev, [addr]: nextDraft };
      });
    },
    [active],
  );

  // Only clear a session's draft if it still equals the exact draft that was submitted.
  const handleClearSubmittedDraft = useCallback((address: string, submittedDraft: string) => {
    setDrafts((prev) => {
      if (prev[address] !== submittedDraft) return prev;
      const copy = { ...prev };
      delete copy[address];
      return copy;
    });
  }, []);

  return (
    <div className="lens-shell">
      {/* Desktop Permanent Left Sidebar */}
      <aside className="desktop-sidebar" aria-label="会话列表">
        <SessionRoster
          terminals={terminalList}
          selectedAddress={active?.address ?? null}
          unreadMap={unreadMap}
          mode={mode}
          connectionState={connectionState}
          fixedSize={fixedSize}
          onSelect={handleSelectSession}
          onSpawnClick={() => setDrawerTab("spawn")}
        />
      </aside>

      {/* Main Column: Single-Row Header + Unified Stage */}
      <div className="main-column">
        <header className="top-header">
          <div className="header-left">
            <button
              className="drawer-toggle-btn"
              onClick={() => setRosterOpen(true)}
              aria-label="打开会话列表"
            >
              <span className="hamburger" aria-hidden="true">
                ☰
              </span>
              {otherAttentionCount > 0 && (
                <span className="drawer-badge">{otherAttentionCount}</span>
              )}
            </button>

            {active ? (
              <button
                className="header-context"
                onClick={() => {
                  if (window.innerWidth < 840) setRosterOpen(true);
                }}
                title={`${active.name ?? active.address} · ${active.cwd}`}
              >
                <span className={`cli-mark small cli-${active.cliHint}`}>
                  {cliGlyph(active.cliHint)}
                </span>
                <span className="header-title">{active.name ?? active.address}</span>
                <span className={`status-dot state-${active.state}`} />
                <span className="header-crumb">{folderName(active.cwd)}</span>
              </button>
            ) : (
              <div className="header-context static">
                <span className="header-title">Argali</span>
              </div>
            )}
          </div>

          <div className="header-right">
            {connectionState !== "open" && (
              <span className="conn-chip">
                {connectionState === "reconnecting" ? "重连中…" : "连接中…"}
              </span>
            )}

            {active && active.interaction.kind !== "terminal_only" && (
              <div className="mode-switch" role="tablist" aria-label="视图切换">
                <button
                  role="tab"
                  aria-selected={effectiveMode === "reader"}
                  className={`mode-switch-btn ${effectiveMode === "reader" ? "is-active" : ""}`}
                  onClick={() => handleViewModeChange("reader")}
                >
                  阅读
                </button>
                <button
                  role="tab"
                  aria-selected={effectiveMode === "terminal"}
                  className={`mode-switch-btn ${effectiveMode === "terminal" ? "is-active" : ""}`}
                  onClick={() => handleViewModeChange("terminal")}
                >
                  终端
                </button>
              </div>
            )}

            <button
              className="more-icon-btn"
              onClick={() => setMoreOpen(true)}
              aria-label="更多操作"
            >
              ⋯
            </button>
          </div>
        </header>

        <main className={`stage mode-${effectiveMode}`}>
          {active ? (
            <>
              <TerminalViewport
                terminal={active}
                transcript={transcripts[active.address]}
                fixedSize={fixedSize}
                viewMode={viewMode}
                showKeybar={keybarVisible}
                busy={busy}
                subscribeVt={subscribeVt}
                getVtHistory={getVtHistory}
                onLoadMoreTranscript={() =>
                  setTranscriptLimits((prev) => ({
                    ...prev,
                    [active.address]: (prev[active.address] ?? 100) + 120,
                  }))
                }
                onFetchStepDetail={(stepId) => fetchStepDetail(active.address, stepId)}
                onAction={(act) => void handleAction(act)}
              />
              <InteractionDock
                key={active.address}
                terminal={active}
                activeAsk={transcripts[active.address]?.activeAsk}
                draft={activeDraft}
                onDraftChange={handleActiveDraftChange}
                onClearSubmittedDraft={handleClearSubmittedDraft}
                busy={busy}
                showKeybar={keybarVisible}
                onToggleKeybar={handleToggleKeybar}
                onOpenTerminal={() => handleViewModeChange("terminal")}
                onAction={handleAction}
              />
            </>
          ) : (
            <div className="empty-stage">
              <div className="empty-stage-card">
                <h2>Argali</h2>
                <p>零侵入终端 GUI 壳层。启动一个 Claude、Pi 或原生终端开始使用。</p>
                <button className="primary-pill" onClick={() => setDrawerTab("spawn")}>
                  + 新建终端会话
                </button>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Mobile Slide-Over Session Drawer */}
      {rosterOpen && (
        <div className="drawer-backdrop" onClick={() => setRosterOpen(false)}>
          <div className="mobile-drawer" onClick={(e) => e.stopPropagation()}>
            <SessionRoster
              terminals={terminalList}
              selectedAddress={active?.address ?? null}
              unreadMap={unreadMap}
              mode={mode}
              connectionState={connectionState}
              fixedSize={fixedSize}
              onSelect={handleSelectSession}
              onSpawnClick={() => {
                setRosterOpen(false);
                setDrawerTab("spawn");
              }}
            />
          </div>
        </div>
      )}

      {/* More Action Sheet (`⋯`) */}
      <MoreSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        terminal={active}
        showKeybar={keybarVisible}
        busy={busy}
        onToggleKeybar={handleToggleKeybar}
        onOpenDrawer={setDrawerTab}
        onAction={handleAction}
        onKill={active ? handleKill : undefined}
      />

      {/* Detail Modals: Diff / Parser Inspector / Spawn */}
      <DrawerModal
        openTab={drawerTab}
        onClose={() => setDrawerTab(null)}
        terminal={active}
        busy={busy}
        fetchDiff={fetchDiff}
        browseFolders={browseFolders}
        onCapture={handleCapture}
        onSpawn={handleSpawn}
        onKill={active ? handleKill : undefined}
      />

      {/* Toast Feedback */}
      {toast && (
        <div key={toast.id} className={`toast toast-${toast.tone}`} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
