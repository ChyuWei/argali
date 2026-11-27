import { useRef, useState, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import type { ActionRequest, TerminalSnapshot, TranscriptAsk } from "@argali/protocol";
import { colors } from "./theme";

interface ActionDockProps {
  terminal: TerminalSnapshot;
  activeAsk?: TranscriptAsk | null;
  draft: string;
  draftSuspended?: boolean;
  onDraftChange: (value: string) => void;
  busy: boolean;
  connected: boolean;
  terminalMode: boolean;
  onOpenTerminal: () => void;
  onAction: (action: ActionRequest) => Promise<boolean>;
  onClearSubmittedDraft: (submittedDraft: string) => void;
}

const terminalKeys = [
  { key: "esc", label: "Esc", description: "退出 Esc" },
  { key: "up", label: "↑", description: "上方向键" },
  { key: "down", label: "↓", description: "下方向键" },
  { key: "enter", label: "Enter", description: "回车 Enter" },
  { key: "tab", label: "Tab", description: "切换 Tab" },
  { key: "left", label: "←", description: "左方向键" },
  { key: "right", label: "→", description: "右方向键" },
];

const choiceLabels = {
  permission: "权限确认",
  trust: "信任确认",
  question: "等待选择",
  general: "终端选择",
};

function PromptCard({ label, children }: { label: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(true);
  const { height } = useWindowDimensions();

  return (
    <View style={styles.promptCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={styles.promptHeader}
      >
        <Text style={styles.promptLabel}>{label}</Text>
        <Text style={styles.secondaryText}>{expanded ? "收起" : "展开"}</Text>
      </Pressable>
      {expanded && (
        <ScrollView
          style={{ maxHeight: Math.min(220, height * 0.28) }}
          contentContainerStyle={styles.promptContent}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
      )}
    </View>
  );
}

function DockButton({
  label,
  accessibilityLabel,
  disabled,
  onPress,
  tone = "neutral",
}: {
  label: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress: () => void;
  tone?: "neutral" | "primary" | "danger";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        tone === "primary" && styles.primaryButton,
        disabled ? styles.disabled : pressed && styles.pressed,
      ]}
    >
      <Text
        style={[
          styles.buttonText,
          tone === "primary" && styles.primaryText,
          tone === "danger" && styles.dangerText,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function ActionDock({
  terminal,
  activeAsk,
  draft,
  draftSuspended = false,
  onDraftChange,
  busy,
  connected,
  terminalMode,
  onOpenTerminal,
  onAction,
  onClearSubmittedDraft,
}: ActionDockProps) {
  const pendingRef = useRef(false);
  const [pending, setPending] = useState<ActionRequest["type"] | null>(null);
  const [error, setError] = useState(false);
  const interaction = terminal.interaction;
  const choice = interaction.kind === "choice" ? interaction : null;
  const choiceContext = choice?.contextLines
    .filter((line) => line.trim() && line.trim() !== choice.title?.trim())
    .join("\n");
  const confirmation = interaction.kind === "confirm" ? interaction : null;
  const showKeys = terminalMode || interaction.kind === "terminal_only";
  const showComposer = terminalMode || (!choice && !confirmation);
  const replyingToPrompt = terminalMode && Boolean(choice || confirmation);
  const disabled = busy || pending !== null || !connected || !terminal.live;
  const logOnlyAsk = !showKeys && !choice && !confirmation ? activeAsk : null;

  async function perform(action: ActionRequest, submittedDraft?: string) {
    if (disabled || pendingRef.current) return;
    pendingRef.current = true;
    setPending(action.type);
    setError(false);
    try {
      if (await onAction(action)) {
        if (submittedDraft !== undefined) onClearSubmittedDraft(submittedDraft);
      }
    } catch {
      setError(true);
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  }

  function submitDraft() {
    if (draftSuspended || !draft.trim()) return;
    const stableTextInput = interaction.kind === "text_input" && terminal.stable && terminal.state !== "working";
    void perform(
      {
        type: "send_text",
        text: draft,
        expectedHash: stableTextInput || replyingToPrompt ? interaction.snapshotHash : undefined,
        force: replyingToPrompt || undefined,
      },
      draft,
    );
  }

  const confirmationActions = confirmation && (
    <View style={styles.buttonRow}>
      <DockButton
        label="拒绝"
        tone="danger"
        disabled={disabled}
        onPress={() => void perform({ type: "confirm", accepted: false, expectedHash: confirmation.snapshotHash })}
      />
      <DockButton
        label="确认"
        tone="primary"
        disabled={disabled}
        onPress={() => void perform({ type: "confirm", accepted: true, expectedHash: confirmation.snapshotHash })}
      />
    </View>
  );

  return (
    <View style={styles.dock}>
      {!connected && <Text style={styles.secondaryText}>连接恢复后可发送</Text>}
      {error && (
        <Text accessibilityRole="alert" style={styles.dangerText}>
          操作失败，请刷新当前会话后重试。
        </Text>
      )}
      {!showKeys && choice && (
        <PromptCard key={choice.snapshotHash} label={choiceLabels[choice.intent ?? "general"]}>
          {choice.title && <Text style={styles.question}>{choice.title}</Text>}
          {choiceContext ? <Text selectable style={styles.context}>{choiceContext}</Text> : null}
          {choice.options.map((option) => (
            <Pressable
              key={option.index}
              accessibilityRole="button"
              accessibilityState={{ disabled, selected: option.selected }}
              disabled={disabled}
              onPress={() =>
                void perform({
                  type: "select_option",
                  optionIndex: option.index,
                  expectedHash: choice.snapshotHash,
                })
              }
              style={({ pressed }) => [
                styles.option,
                option.selected && styles.selectedOption,
                disabled ? styles.disabled : pressed && styles.pressed,
              ]}
            >
              <Text style={styles.optionKey}>{option.shortcutKey ?? option.index + 1}</Text>
              <View style={styles.optionCopy}>
                <Text style={styles.buttonText}>{option.label}</Text>
                {option.description && <Text style={styles.secondaryText}>{option.description}</Text>}
              </View>
            </Pressable>
          ))}
        </PromptCard>
      )}
      {!showKeys && confirmation && (
        <PromptCard key={confirmation.snapshotHash} label="操作确认">
          <Text style={styles.question}>{confirmation.question}</Text>
          {confirmation.contextLines.length > 0 && (
            <Text selectable style={styles.context}>{confirmation.contextLines.join("\n")}</Text>
          )}
          {confirmationActions}
        </PromptCard>
      )}
      {logOnlyAsk && logOnlyAsk.questions.length > 0 && (
        <PromptCard key={logOnlyAsk.id} label="会话日志中的提问">
          {logOnlyAsk.questions.map((question, index) => (
            <View key={index} style={styles.logQuestion}>
              <Text style={styles.question}>{question.text}</Text>
              {question.options.map((option, optionIndex) => (
                <View key={optionIndex} style={styles.logQuestion}>
                  <Text style={styles.buttonText}>{optionIndex + 1}. {option.label}</Text>
                  {option.description && <Text style={styles.secondaryText}>{option.description}</Text>}
                </View>
              ))}
            </View>
          ))}
          <DockButton label="前往终端处理" onPress={onOpenTerminal} />
        </PromptCard>
      )}
      {showKeys && (
        <View style={styles.keyControls}>
          <ScrollView
            horizontal
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.keyBar}
            style={styles.keyBarFrame}
          >
            {terminalKeys.map(({ key, label, description }) => (
              <DockButton
                key={key}
                label={label}
                accessibilityLabel={description}
                disabled={disabled}
                onPress={() => void perform({ type: "keys", keys: [key] })}
              />
            ))}
          </ScrollView>
          <DockButton
            label="Ctrl+C"
            accessibilityLabel="中断当前操作"
            tone="danger"
            disabled={disabled}
            onPress={() => void perform({ type: "interrupt" })}
          />
        </View>
      )}
      {terminalMode && confirmation && (
        <View style={styles.inlineConfirm}>
          <Text numberOfLines={2} style={styles.inlineQuestion}>{confirmation.question}</Text>
          {confirmationActions}
        </View>
      )}
      {showComposer && draftSuspended && (
        <Text style={styles.secondaryText}>前台进程确认后可发送草稿</Text>
      )}
      {showComposer && (
        <View style={styles.composer}>
          <TextInput
            accessibilityLabel={showKeys ? "终端输入" : "消息草稿"}
            autoCapitalize="none"
            autoCorrect={false}
            editable={terminal.live && !draftSuspended}
            multiline
            onChangeText={onDraftChange}
            placeholder={replyingToPrompt ? "回复当前终端提示…" : showKeys ? "输入终端文本…" : "发给当前会话…"}
            placeholderTextColor={colors.subtle}
            style={styles.input}
            submitBehavior="newline"
            value={draft}
          />
          {!showKeys && terminal.state === "working" && (
            <DockButton label="中断" tone="danger" disabled={disabled} onPress={() => void perform({ type: "interrupt" })} />
          )}
          <DockButton
            label={pending === "send_text" ? "发送中…" : replyingToPrompt ? "回复提示" : "发送"}
            tone="primary"
            disabled={disabled || draftSuspended || !draft.trim()}
            onPress={submitDraft}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    flexShrink: 0,
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 10,
    backgroundColor: colors.canvas,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  promptCard: { backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: 14 },
  promptHeader: {
    minHeight: 44,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  promptLabel: { color: colors.warning, fontSize: 14, fontWeight: "600" },
  promptContent: { paddingHorizontal: 10, paddingBottom: 10, gap: 8 },
  question: { color: colors.text, fontSize: 16, lineHeight: 22, fontWeight: "600" },
  context: {
    color: colors.muted,
    backgroundColor: colors.canvas,
    padding: 10,
    borderRadius: 8,
    fontSize: 12,
    lineHeight: 18,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
  option: {
    minHeight: 46,
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
    backgroundColor: colors.elevated,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
  },
  selectedOption: { borderColor: colors.accent, backgroundColor: colors.accentBackground },
  optionKey: { minWidth: 18, color: colors.accent, fontWeight: "700", fontSize: 13, textAlign: "center" },
  optionCopy: { flex: 1, gap: 3 },
  logQuestion: { gap: 3 },
  secondaryText: { color: colors.muted, fontSize: 13, lineHeight: 18 },
  buttonRow: { flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 8 },
  button: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.elevated,
    borderColor: colors.border,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  buttonText: { color: colors.text, fontSize: 14, fontWeight: "600" },
  primaryButton: { backgroundColor: colors.accent, borderColor: colors.accent },
  primaryText: { color: colors.accentText },
  dangerText: { color: colors.danger },
  pressed: { opacity: 0.72 },
  disabled: { opacity: 0.45 },
  keyControls: { flexDirection: "row", gap: 8 },
  keyBar: { flexDirection: "row", gap: 6, paddingRight: 4 },
  keyBarFrame: { flex: 1, minWidth: 0, maxHeight: 50 },
  inlineConfirm: { flexDirection: "row", alignItems: "center", gap: 8 },
  inlineQuestion: { flex: 1, color: colors.text, fontSize: 14, lineHeight: 19 },
  composer: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 104,
    borderRadius: 11,
    paddingHorizontal: 11,
    paddingVertical: 10,
    color: colors.text,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    fontSize: 16,
    lineHeight: 22,
    textAlignVertical: "top",
  },
});
