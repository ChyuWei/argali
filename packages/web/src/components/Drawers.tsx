import React, { useCallback, useEffect, useState } from "react";
import type {
  ActionRequest,
  FolderBrowseResult,
  GitDiffSnapshot,
  TerminalSnapshot,
} from "@argali/protocol";
import type { SpawnTerminalParams } from "../hooks/useLensClient";

export type DrawerTab = null | "diff" | "inspector" | "spawn";

/* ==================== Shared Helpers ==================== */

export function cliGlyph(cliHint: TerminalSnapshot["cliHint"]): string {
  switch (cliHint) {
    case "claude":
      return "C";
    case "pi":
      return "π";
    case "agy":
      return "A";
    case "codex":
      return "X";
    default:
      return ">_";
  }
}

export function folderName(cwd: string): string {
  const cleaned = cwd.replace(/\/+$/, "");
  if (!cleaned) return "/";
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/* ==================== Session Roster (Desktop Sidebar + Mobile Drawer) ==================== */

interface SessionRosterProps {
  terminals: TerminalSnapshot[];
  selectedAddress: string | null;
  unreadMap: Record<string, boolean>;
  mode: "mock" | "herdr";
  connectionState: "connecting" | "open" | "reconnecting";
  fixedSize: { cols: number; rows: number };
  onSelect: (address: string) => void;
  onSpawnClick: () => void;
}

export function SessionRoster({
  terminals,
  selectedAddress,
  unreadMap,
  mode,
  connectionState,
  fixedSize,
  onSelect,
  onSpawnClick,
}: SessionRosterProps) {
  const needsAttention = terminals.filter((t) => t.state === "blocked" || t.state === "error");
  const others = terminals.filter((t) => t.state !== "blocked" && t.state !== "error");

  const renderRow = (t: TerminalSnapshot) => {
    const active = t.address === selectedAddress;
    const isUnread = Boolean(unreadMap[t.address]);
    const stateLabel =
      t.state === "blocked"
        ? "待确认"
        : t.state === "working"
          ? "运行中"
          : t.state === "done"
            ? "已完成"
            : t.state === "error"
              ? "异常"
              : t.state === "idle"
                ? "待命"
                : "";

    const oscMessage = (t.oscStatus?.msg ?? t.oscStatus?.title)?.trim();
    const subtitle = oscMessage
      ? oscMessage
      : t.interaction.kind === "choice"
        ? t.interaction.title ?? `${t.interaction.options.length} 个选项`
        : t.interaction.kind === "confirm"
          ? t.interaction.question
          : t.interaction.kind === "terminal_only"
            ? `纯终端 · ${t.foreground?.name ?? folderName(t.cwd)}`
            : folderName(t.cwd);

    return (
      <button
        key={t.address}
        className={`roster-row ${active ? "is-active" : ""} ${isUnread ? "is-unread" : ""}`}
        onClick={() => onSelect(t.address)}
      >
        <span className={`cli-mark cli-${t.cliHint}`}>{cliGlyph(t.cliHint)}</span>
        <span className="roster-copy">
          <span className="roster-title-line">
            <span className="roster-name">{t.name ?? t.address}</span>
            <span className="roster-state-wrap">
              {isUnread && <span className={`unread-dot state-${t.state}`} aria-label="未读" />}
              {stateLabel && (
                <span className={`roster-state state-${t.state}`}>{stateLabel}</span>
              )}
            </span>
          </span>
          <span className="roster-sub">{subtitle}</span>
        </span>
      </button>
    );
  };

  return (
    <div className="roster-shell">
      <div className="roster-head">
        <div className="roster-brand">
          <span className={`conn-dot conn-${connectionState}`} />
          <strong>Argali</strong>
        </div>
        <button className="roster-new-btn" onClick={onSpawnClick} title="新建终端会话">
          + 新建
        </button>
      </div>

      <div className="roster-scroll">
        {needsAttention.length > 0 && (
          <div className="roster-group">
            <div className="roster-group-label">需要处理 · {needsAttention.length}</div>
            {needsAttention.map(renderRow)}
          </div>
        )}

        {others.length > 0 && (
          <div className="roster-group">
            <div className="roster-group-label">
              {needsAttention.length > 0 ? `其他会话 · ${others.length}` : `会话 · ${others.length}`}
            </div>
            {others.map(renderRow)}
          </div>
        )}

        {terminals.length === 0 && (
          <div className="roster-empty">暂无活跃终端，点击右上角「+ 新建」启动会话。</div>
        )}
      </div>

      <div className="roster-footer">
        <span className={`mode-tag mode-${mode}`}>
          {mode === "mock" ? "MOCK 演示" : "HERDR 实时"}
        </span>
        <span className="mono-dim">
          {fixedSize.cols}×{fixedSize.rows}
        </span>
      </div>
    </div>
  );
}

/* ==================== More Action Sheet (`⋯` button) ==================== */

interface MoreSheetProps {
  open: boolean;
  onClose: () => void;
  terminal?: TerminalSnapshot;
  showKeybar: boolean;
  busy: boolean;
  onToggleKeybar: () => void;
  onOpenDrawer: (tab: DrawerTab) => void;
  onAction: (action: ActionRequest) => Promise<boolean>;
  onKill?: () => Promise<void>;
}

export function MoreSheet({
  open,
  onClose,
  terminal,
  showKeybar,
  busy,
  onToggleKeybar,
  onOpenDrawer,
  onAction,
  onKill,
}: MoreSheetProps) {
  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="more-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />

        {terminal && (
          <div className="more-context">
            <div className="more-context-title">
              <span className={`cli-mark cli-${terminal.cliHint}`}>
                {cliGlyph(terminal.cliHint)}
              </span>
              <div>
                <strong>{terminal.name ?? terminal.address}</strong>
                <div className="more-context-path mono">{terminal.cwd}</div>
              </div>
            </div>

            <div className="more-meta-grid">
              <span className={`state-tag state-${terminal.state}`}>{terminal.state}</span>
              {terminal.meta?.model && <span className="meta-pill">{terminal.meta.model}</span>}
              {terminal.meta?.thinkingLevel && (
                <span className="meta-pill">thinking: {terminal.meta.thinkingLevel}</span>
              )}
              {terminal.meta?.contextUsage && (
                <span className="meta-pill mono">{terminal.meta.contextUsage}</span>
              )}
              {terminal.foreground && (
                <span className="meta-pill mono">fg: {terminal.foreground.name}</span>
              )}
            </div>
          </div>
        )}

        <div className="more-menu-list">
          {terminal?.meta?.permissionMode && (
            <button
              className="more-menu-item"
              disabled={busy}
              onClick={() => {
                void onAction({ type: "keys", keys: ["shift+tab"] });
                onClose();
              }}
            >
              <span>切换权限模式</span>
              <span className="more-menu-hint">{terminal.meta.permissionMode} ↻</span>
            </button>
          )}

          {terminal && (
            <button
              className="more-menu-item"
              onClick={() => {
                onToggleKeybar();
                onClose();
              }}
            >
              <span>终端虚拟按键栏</span>
              <span className="more-menu-hint">{showKeybar ? "已展开" : "已隐藏"}</span>
            </button>
          )}

          {terminal && (
            <button
              className="more-menu-item"
              onClick={() => {
                onClose();
                onOpenDrawer("diff");
              }}
            >
              <span>查看 Git Diff</span>
              <span className="more-menu-hint">旁路只读</span>
            </button>
          )}

          {terminal && (
            <button
              className="more-menu-item"
              onClick={() => {
                onClose();
                onOpenDrawer("inspector");
              }}
            >
              <span>Parser Inspector & 抓帧</span>
              <span className="more-menu-hint mono">{terminal.interaction.kind}</span>
            </button>
          )}

          <button
            className="more-menu-item"
            onClick={() => {
              onClose();
              onOpenDrawer("spawn");
            }}
          >
            <span>新建终端会话</span>
            <span className="more-menu-hint">Claude / Pi / Shell</span>
          </button>

          {terminal && onKill && (
            <button
              className="more-menu-item is-danger"
              disabled={busy}
              onClick={() => {
                void onKill().then(onClose);
              }}
            >
              <span>结束当前终端</span>
              <span className="more-menu-hint">{terminal.name ?? terminal.address}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ==================== Detail Modal: Diff / Inspector / Spawn ==================== */

interface DrawerModalProps {
  openTab: DrawerTab;
  onClose: () => void;
  terminal?: TerminalSnapshot;
  busy: boolean;
  fetchDiff: (address: string) => Promise<GitDiffSnapshot | null>;
  browseFolders: (
    targetPath?: string,
    showHidden?: boolean,
  ) => Promise<{ data?: FolderBrowseResult; error?: string }>;
  onCapture: (label: string) => Promise<void>;
  onSpawn: (params: SpawnTerminalParams) => Promise<void>;
  onKill?: () => Promise<void>;
}

const PRESETS: Array<{ label: string; argv: string[]; hint: string }> = [
  { label: "Claude Code", argv: ["claude"], hint: "原生 Claude Code CLI" },
  { label: "Pi Agent", argv: ["pi"], hint: "@earendil-works/pi-coding-agent" },
  { label: "Antigravity (agy)", argv: ["agy"], hint: "Google Antigravity CLI" },
  { label: "Shell (zsh)", argv: ["zsh"], hint: "纯终端（terminal_only 模式）" },
];

export function DrawerModal({
  openTab,
  onClose,
  terminal,
  busy,
  fetchDiff,
  browseFolders,
  onCapture,
  onSpawn,
  onKill,
}: DrawerModalProps) {
  const [diff, setDiff] = useState<GitDiffSnapshot | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [captureLabel, setCaptureLabel] = useState("");
  const [spawnPreset, setSpawnPreset] = useState(0);
  const [spawnName, setSpawnName] = useState("");
  const [spawnCwd, setSpawnCwd] = useState("");
  const [folderData, setFolderData] = useState<FolderBrowseResult | null>(null);
  const [folderLoading, setFolderLoading] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const loadFolder = useCallback(
    async (targetPath?: string, hidden = showHidden) => {
      setFolderLoading(true);
      setFolderError(null);
      const res = await browseFolders(targetPath, hidden);
      setFolderLoading(false);
      if (res.data) {
        setFolderData(res.data);
        setSpawnCwd(res.data.path);
      } else {
        setFolderError(res.error ?? "读取目录失败");
      }
    },
    [browseFolders, showHidden],
  );

  useEffect(() => {
    if (openTab !== "diff" || !terminal) return;
    setLoadingDiff(true);
    fetchDiff(terminal.address)
      .then(setDiff)
      .finally(() => setLoadingDiff(false));
  }, [openTab, terminal?.address, fetchDiff]);

  useEffect(() => {
    if (openTab !== "spawn") return;
    void loadFolder(spawnCwd || terminal?.cwd || undefined, showHidden);
    // Load when opening spawn modal or toggling hidden folders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTab, showHidden]);

  if (!openTab) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />
        <div className="modal-header">
          <strong>
            {openTab === "diff"
              ? `Git Diff${diff?.branch ? ` · ${diff.branch}` : ""}`
              : openTab === "inspector"
                ? "Parser Inspector"
                : "新建终端会话"}
          </strong>
          <button className="modal-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="modal-body">
          {openTab === "diff" && (
            <>
              {loadingDiff ? (
                <div className="empty-note">读取旁路 Git 状态中…</div>
              ) : !diff?.isGitRepo ? (
                <div className="empty-note">当前目录不是 Git 仓库。</div>
              ) : (
                <>
                  <div className="diff-files">
                    {diff.files.length === 0 ? (
                      <div className="empty-note">工作区干净，暂无未提交变更。</div>
                    ) : (
                      diff.files.map((f) => (
                        <div key={f.path} className="diff-file-row">
                          <span className="diff-file-path">
                            <span className="diff-status">{f.status}</span>
                            {f.path}
                          </span>
                          <span className="diff-counts">
                            <span className="add">+{f.additions}</span>{" "}
                            <span className="del">-{f.deletions}</span>
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                  {diff.diff && (
                    <pre className="diff-code">
                      {diff.diff.split("\n").map((line, i) => {
                        const cls =
                          line.startsWith("+") && !line.startsWith("+++")
                            ? "diff-add"
                            : line.startsWith("-") && !line.startsWith("---")
                              ? "diff-del"
                              : line.startsWith("@@")
                                ? "diff-hunk"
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
                </>
              )}
            </>
          )}

          {openTab === "inspector" && terminal && (
            <div className="inspector-stack">
              <div className="inspector-section">
                <div className="inspector-label">抓帧存为回归 Fixture</div>
                <div className="inline-form">
                  <input
                    className="field-input"
                    value={captureLabel}
                    onChange={(e) => setCaptureLabel(e.target.value)}
                    placeholder="标签，如 claude-edit-prompt"
                  />
                  <button
                    className="primary-pill"
                    disabled={busy}
                    onClick={() =>
                      void onCapture(captureLabel).then(() => setCaptureLabel(""))
                    }
                  >
                    Capture
                  </button>
                </div>
              </div>

              <div className="inspector-section">
                <div className="inspector-label">
                  结构化快照 JSON（hash: {terminal.interaction.snapshotHash}）
                </div>
                <pre className="json-view">
                  {JSON.stringify(
                    {
                      address: terminal.address,
                      cliHint: terminal.cliHint,
                      supported: terminal.supported,
                      state: terminal.state,
                      stateSource: terminal.stateSource,
                      stable: terminal.stable,
                      foreground: terminal.foreground,
                      meta: terminal.meta,
                      interaction: terminal.interaction,
                    },
                    null,
                    2,
                  )}
                </pre>
              </div>

              {onKill && (
                <button
                  className="danger-full-btn"
                  disabled={busy}
                  onClick={() => void onKill().then(onClose)}
                >
                  结束当前终端 ({terminal.name ?? terminal.address})
                </button>
              )}
            </div>
          )}

          {openTab === "spawn" && (
            <form
              className="spawn-form"
              onSubmit={(e) => {
                e.preventDefault();
                const preset = PRESETS[spawnPreset];
                void onSpawn({
                  argv: preset.argv,
                  name: spawnName.trim() || undefined,
                  cwd: spawnCwd.trim() || undefined,
                }).then(() => {
                  setSpawnName("");
                  setSpawnCwd("");
                  onClose();
                });
              }}
            >
              <div className="preset-grid">
                {PRESETS.map((p, i) => (
                  <button
                    type="button"
                    key={p.label}
                    className={`preset-card ${spawnPreset === i ? "active" : ""}`}
                    onClick={() => setSpawnPreset(i)}
                  >
                    <strong>{p.label}</strong>
                    <span>{p.hint}</span>
                  </button>
                ))}
              </div>
              <input
                className="field-input"
                value={spawnName}
                onChange={(e) => setSpawnName(e.target.value)}
                placeholder="会话名称（可选，如 claude-fix）"
              />

              <div className="folder-picker">
                <div className="folder-picker-bar">
                  <span className="folder-picker-label">
                    工作目录
                    {folderData?.isGitRepo && <span className="git-pill">git</span>}
                  </span>
                  <div className="folder-picker-tools">
                    <button
                      type="button"
                      className="folder-tool-btn"
                      disabled={!folderData?.parent || folderLoading}
                      onClick={() => folderData?.parent && void loadFolder(folderData.parent)}
                    >
                      ↑ 上级
                    </button>
                    <button
                      type="button"
                      className="folder-tool-btn"
                      disabled={folderLoading}
                      onClick={() => void loadFolder("~")}
                    >
                      ~ 主目录
                    </button>
                    <button
                      type="button"
                      className={`folder-tool-btn ${showHidden ? "is-on" : ""}`}
                      onClick={() => setShowHidden((v) => !v)}
                    >
                      隐藏
                    </button>
                  </div>
                </div>

                <div className="folder-path-row">
                  <input
                    className="field-input mono folder-path-input"
                    value={spawnCwd}
                    onChange={(e) => setSpawnCwd(e.target.value)}
                    placeholder="输入或点选工作目录…"
                  />
                  <button
                    type="button"
                    className="folder-go-btn"
                    disabled={folderLoading || !spawnCwd.trim()}
                    onClick={() => void loadFolder(spawnCwd)}
                  >
                    进入
                  </button>
                </div>

                {folderError && <div className="folder-error">{folderError}</div>}

                <div className="folder-list">
                  {folderLoading ? (
                    <div className="folder-empty">加载目录中…</div>
                  ) : !folderData || folderData.folders.length === 0 ? (
                    <div className="folder-empty">当前目录下没有子文件夹</div>
                  ) : (
                    folderData.folders.map((entry) => (
                      <button
                        type="button"
                        key={entry.path}
                        className="folder-row"
                        onClick={() => void loadFolder(entry.path)}
                      >
                        <span className="folder-row-name">
                          <span className="folder-glyph" aria-hidden="true">
                            ▸
                          </span>
                          {entry.name}
                        </span>
                        {entry.isGitRepo && <span className="git-pill">git</span>}
                      </button>
                    ))
                  )}
                </div>
              </div>

              <button className="primary-full-btn" type="submit" disabled={busy}>
                在当前目录启动终端
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
