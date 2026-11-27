import React, { useEffect, useRef, useState } from "react";
import type { ActionRequest, TerminalSnapshot, TranscriptAsk } from "@argali/protocol";

interface InteractionDockProps {
  terminal: TerminalSnapshot;
  activeAsk?: TranscriptAsk | null;
  draft: string;
  onDraftChange: (value: string) => void;
  onClearSubmittedDraft: (address: string, submittedDraft: string) => void;
  busy: boolean;
  showKeybar: boolean;
  onToggleKeybar: () => void;
  onAction: (action: ActionRequest) => Promise<boolean>;
}

export function InteractionDock({
  terminal,
  activeAsk,
  draft,
  onDraftChange,
  onClearSubmittedDraft,
  busy,
  showKeybar,
  onToggleKeybar,
  onAction,
}: InteractionDockProps) {
  const [collapsed, setCollapsed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const interaction = terminal.interaction;

  // Auto-grow textarea cleanly up to 5 lines.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [draft]);

  const submitText = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const submittedDraft = draft;
    const text = submittedDraft.trim();
    if (!text || busy) return;
    const targetAddress = terminal.address;
    const ok = await onAction({
      type: "send_text",
      text,
      expectedHash:
        interaction.kind === "text_input" ? interaction.snapshotHash : undefined,
      force: interaction.kind === "terminal_only",
    });
    if (ok) onClearSubmittedDraft(targetAddress, submittedDraft);
  };

  // Terminal-only mode: NO extracted cards or popups, just raw command input pill.
  if (interaction.kind === "terminal_only") {
    return (
      <div className="dock-container">
        <div className="dock-column">
          <form className="composer-card composer-compact" onSubmit={submitText}>
            <input
              className="composer-inline-input"
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              placeholder={`向 ${interaction.foreground?.name ?? terminal.cliHint} 发送整行命令…`}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <button
              className="send-circle"
              type="submit"
              disabled={busy || !draft.trim()}
              aria-label="发送命令"
            >
              ↑
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Choice / Approval Prompt Card (VT screen primary; enriched with untruncated JSONL Ask metadata when present)
  if (interaction.kind === "choice") {
    const intent = interaction.intent ?? "general";
    const intentLabel =
      intent === "permission"
        ? "需要权限确认"
        : intent === "trust"
          ? "安全信任确认"
          : intent === "question"
            ? "等待你的选择"
            : "请选择一项";

    const matchingAskQ =
      intent === "question" && activeAsk?.questions.length ? activeAsk.questions[0] : undefined;
    const displayTitle = matchingAskQ?.text ?? interaction.title ?? "";
    const extraContextLines = interaction.contextLines.filter(
      (line) => line.trim().length > 0 && line.trim() !== displayTitle.trim(),
    );

    return (
      <div className="dock-container" aria-live="polite">
        <div className="dock-column">
          {collapsed ? (
            <button
              className={`prompt-pill intent-${intent}`}
              onClick={() => setCollapsed(false)}
            >
              <span className="pulse-dot" />
              <span className="prompt-pill-text">
                {displayTitle || intentLabel} · {interaction.options.length} 项
              </span>
              <span className="prompt-pill-action">展开</span>
            </button>
          ) : (
            <div className={`prompt-card intent-${intent}`}>
              <div className="prompt-head">
                <div className="prompt-head-left">
                  <span className={`prompt-status-label intent-${intent}`}>
                    {matchingAskQ?.header ? `${intentLabel} · ${matchingAskQ.header}` : intentLabel}
                  </span>
                </div>
                <button
                  className="ghost-text-btn"
                  onClick={() => setCollapsed(true)}
                  aria-label="暂时收起"
                >
                  收起
                </button>
              </div>

              {displayTitle && <div className="prompt-question">{displayTitle}</div>}

              {extraContextLines.length > 0 && !matchingAskQ && (
                <div className="prompt-context-box">{extraContextLines.join("\n")}</div>
              )}

              <div className="prompt-options">
                {interaction.options.map((opt) => {
                  const askOpt = matchingAskQ?.options[opt.index];
                  const desc = askOpt?.description ?? opt.description;
                  return (
                    <button
                      key={opt.index}
                      className={`option-row ${opt.selected ? "is-selected" : ""}`}
                      disabled={busy}
                      onClick={() =>
                        void onAction({
                          type: "select_option",
                          optionIndex: opt.index,
                          expectedHash: interaction.snapshotHash,
                        })
                      }
                    >
                      <span className="option-keycap">
                        {opt.shortcutKey ?? opt.index + 1}
                      </span>
                      <span className="option-copy">
                        <span className="option-label">
                          {askOpt?.label ?? opt.label}
                          {askOpt?.recommended && <span className="rec-badge">推荐</span>}
                        </span>
                        {desc && <span className="option-desc">{desc}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Hybrid Fallback: Structured JSONL Ask (e.g. agy ask_question / Claude AskUserQuestion)
  // when VT did not match a numbered menu.
  if (
    interaction.kind !== "confirm" &&
    activeAsk &&
    activeAsk.questions.length > 0 &&
    activeAsk.questions[0].options.length > 0
  ) {
    const q = activeAsk.questions[0];
    return (
      <div className="dock-container" aria-live="polite">
        <div className="dock-column">
          {collapsed ? (
            <button
              className="prompt-pill intent-question"
              onClick={() => setCollapsed(false)}
            >
              <span className="pulse-dot" />
              <span className="prompt-pill-text">
                {q.text} · {q.options.length} 项
              </span>
              <span className="prompt-pill-action">展开</span>
            </button>
          ) : (
            <div className="prompt-card intent-question">
              <div className="prompt-head">
                <span className="prompt-status-label intent-question">
                  {q.header ? `交互提问 · ${q.header}` : "交互提问（来自会话记录）"}
                  {activeAsk.questions.length > 1 && ` · 共 ${activeAsk.questions.length} 题`}
                </span>
                <button
                  className="ghost-text-btn"
                  onClick={() => setCollapsed(true)}
                  aria-label="暂时收起"
                >
                  收起
                </button>
              </div>
              <div className="prompt-question">{q.text}</div>
              {q.multi && <div className="ask-multi-hint">支持多选；若需多选可切到终端模式操作</div>}
              <div className="prompt-options">
                {q.options.map((opt, idx) => (
                  <button
                    key={idx}
                    className="option-row"
                    disabled={busy}
                    onClick={() => {
                      const keys: string[] = [];
                      for (let step = 0; step < idx; step++) keys.push("down");
                      keys.push("enter");
                      void onAction({ type: "keys", keys });
                    }}
                  >
                    <span className="option-keycap">{idx + 1}</span>
                    <span className="option-copy">
                      <span className="option-label">
                        {opt.label}
                        {opt.recommended && <span className="rec-badge">推荐</span>}
                      </span>
                      {opt.description && <span className="option-desc">{opt.description}</span>}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Classic [y/N] Confirmation Card
  if (interaction.kind === "confirm") {
    return (
      <div className="dock-container" aria-live="polite">
        <div className="dock-column">
          <div className="prompt-card intent-permission">
            <div className="prompt-head">
              <span className="prompt-status-label intent-permission">
                操作确认
              </span>
            </div>
            {interaction.contextLines.length > 0 && (
              <div className="prompt-context-box">
                {interaction.contextLines.join("\n")}
              </div>
            )}
            <div className="prompt-question">{interaction.question}</div>
            <div className="confirm-row">
              <button
                className="confirm-action reject"
                disabled={busy}
                onClick={() =>
                  void onAction({
                    type: "confirm",
                    accepted: false,
                    expectedHash: interaction.snapshotHash,
                  })
                }
              >
                拒绝 ({interaction.noKey})
              </button>
              <button
                className="confirm-action approve"
                disabled={busy}
                onClick={() =>
                  void onAction({
                    type: "confirm",
                    accepted: true,
                    expectedHash: interaction.snapshotHash,
                  })
                }
              >
                同意 ({interaction.yesKey})
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Floating Card Composer (Idle / Working / Fallback)
  const isWorking = terminal.state === "working";
  const hasDraft = draft.trim().length > 0;

  return (
    <div className="dock-container">
      <div className="dock-column">
        {interaction.kind === "text_input" && interaction.prompt && (
          <div className="composer-callout">{interaction.prompt}</div>
        )}

        <form className="composer-card" onSubmit={submitText}>
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submitText();
              }
            }}
            placeholder={
              isWorking
                ? "Agent 运行中，可随时输入下一条指令或停止…"
                : interaction.kind === "text_input" && interaction.placeholder
                  ? interaction.placeholder
                  : `给 ${terminal.name ?? terminal.address} 发指令…`
            }
          />

          <div className="composer-footer">
            <div className="composer-meta">
              <button
                type="button"
                className={`meta-ghost-btn ${showKeybar ? "is-on" : ""}`}
                onClick={onToggleKeybar}
                title="显示/隐藏虚拟按键栏"
              >
                ⌨ 按键
              </button>

              {terminal.meta?.permissionMode && (
                <button
                  type="button"
                  className="meta-ghost-btn"
                  disabled={busy}
                  onClick={() => void onAction({ type: "keys", keys: ["shift+tab"] })}
                  title="切换权限模式 (Shift+Tab)"
                >
                  {terminal.meta.permissionMode} ↻
                </button>
              )}

              {terminal.meta?.model && (
                <span className="meta-quiet-label">{terminal.meta.model}</span>
              )}
            </div>

            <div className="composer-actions">
              {isWorking && !hasDraft ? (
                <button
                  type="button"
                  className="stop-circle"
                  disabled={busy}
                  onClick={() => void onAction({ type: "interrupt" })}
                  aria-label="停止执行"
                  title="发送中断 (Ctrl+C)"
                >
                  ■
                </button>
              ) : (
                <button
                  className="send-circle"
                  type="submit"
                  disabled={busy || !hasDraft}
                  aria-label="发送"
                >
                  ↑
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
