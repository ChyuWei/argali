import { memo, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type {
  ListRenderItemInfo,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleProp,
  ViewStyle,
} from "react-native";
import type {
  ReaderLine,
  TerminalSnapshot,
  TranscriptEntry,
  TranscriptSnapshot,
  TranscriptStepDetail,
  TranscriptToolItem,
} from "@argali/protocol";
import { colors } from "./theme";

interface ConversationProps {
  terminal: TerminalSnapshot;
  transcript?: TranscriptSnapshot;
  loading: boolean;
  onLoadMore: () => void;
  onLoadStepDetail: (stepId: string) => Promise<TranscriptStepDetail | null>;
}

type TimelineRow =
  | { key: string; entry: TranscriptEntry }
  | { key: string; line: ReaderLine };

type ReplyBlock = {
  kind: "paragraph" | "heading" | "quote" | "code";
  text: string;
  language?: string;
};

const FOLLOW_DISTANCE = 72;
const KEEP_VISIBLE = { minIndexForVisible: 0, autoscrollToTopThreshold: FOLLOW_DISTANCE };
const mono = Platform.select({ ios: "Menlo", default: "monospace" });

const TOOL_LABELS: Record<TranscriptToolItem["kind"], string> = {
  read: "读取",
  edit: "修改",
  run: "执行",
  search: "搜索",
  web: "网页",
  agent: "代理",
  other: "工具",
};

const TOOL_STATUS: Record<TranscriptToolItem["status"], { label: string; color: string }> = {
  running: { label: "运行中", color: colors.info },
  done: { label: "完成", color: colors.accent },
  error: { label: "失败", color: colors.danger },
};

function splitReply(text: string): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  const lines = text.split(/\r?\n/);
  const pending: string[] = [];

  const flushParagraph = () => {
    if (pending.length === 0) return;
    blocks.push({ kind: "paragraph", text: pending.join("\n") });
    pending.length = 0;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([^\s]*)\s*$/);
    if (fence) {
      flushParagraph();
      const code: string[] = [];
      const closeFence = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (++index < lines.length && !closeFence.test(lines[index])) {
        code.push(lines[index]);
      }
      blocks.push({ kind: "code", language: fence[2], text: code.join("\n") });
      continue;
    }

    const heading = line.match(/^\s*#{1,6}\s+(.+)$/)?.[1];
    const quote = line.match(/^\s*> ?(.*)$/)?.[1];
    const blockText = heading ?? quote;
    if (blockText !== undefined) {
      flushParagraph();
      blocks.push({ kind: heading ? "heading" : "quote", text: blockText });
    } else if (line.trim()) {
      pending.push(line.replace(/^(\s*)[-+*] +/, "$1• "));
    } else {
      flushParagraph();
    }
  }
  flushParagraph();
  return blocks;
}

function inlineText(text: string): ReactNode {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*)/g).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith("`")) {
      return <Text key={index} style={styles.inlineCode}>{part.slice(1, -1)}</Text>;
    }
    const bold = part.startsWith("**") || part.startsWith("__");
    const edge = bold ? 2 : 1;
    return <Text key={index} style={bold ? styles.strong : styles.italic}>{part.slice(edge, -edge)}</Text>;
  });
}

function CodePanel({ children, language }: { children: ReactNode; language?: string }) {
  return (
    <View style={styles.codePanel}>
      {language ? <Text style={styles.codeLabel}>{language}</Text> : null}
      <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <Text selectable style={styles.codeText}>{children}</Text>
      </ScrollView>
    </View>
  );
}

const Reply = memo(function Reply({ text }: { text: string }) {
  const blocks = useMemo(() => splitReply(text), [text]);

  return (
    <View style={styles.reply}>
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return <CodePanel key={index} language={block.language}>{block.text}</CodePanel>;
        }
        return (
          <Text
            key={index}
            selectable
            style={[
              styles.body,
              block.kind === "heading" && styles.heading,
              block.kind === "quote" && styles.quote,
            ]}
          >
            {inlineText(block.text)}
          </Text>
        );
      })}
    </View>
  );
});

function Disclosure({
  title,
  children,
  style,
}: {
  title: string;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={[styles.disclosure, style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((previous) => !previous)}
        style={({ pressed }) => [styles.disclosureButton, pressed && styles.pressed]}
      >
        <Text style={styles.disclosureTitle}>{title}</Text>
        <Text accessible={false} style={styles.disclosureMark}>{open ? "⌄" : "›"}</Text>
      </Pressable>
      {open ? children : null}
    </View>
  );
}

function StepDetail({ detail }: { detail: TranscriptStepDetail }) {
  const diff = detail.diffLines ?? [];
  return (
    <View style={styles.stepDetails}>
      {detail.command ? <CodePanel language="命令">{detail.command}</CodePanel> : null}
      {diff.length ? (
        <CodePanel language="改动">
          {diff.map((line, index) => (
            <Text
              key={index}
              style={
                line.startsWith("+") && !line.startsWith("+++")
                  ? styles.diffAdded
                  : line.startsWith("-") && !line.startsWith("---")
                    ? styles.diffDeleted
                    : undefined
              }
            >
              {line}{index < diff.length - 1 ? "\n" : ""}
            </Text>
          ))}
        </CodePanel>
      ) : null}
      {detail.input && !detail.command && !diff.length
        ? <CodePanel language="输入">{detail.input}</CodePanel>
        : null}
      {detail.output ? <CodePanel language="输出">{detail.output}</CodePanel> : null}
    </View>
  );
}

function ToolRow({
  tool,
  onLoadStepDetail,
}: {
  tool: TranscriptToolItem;
  onLoadStepDetail: ConversationProps["onLoadStepDetail"];
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<TranscriptStepDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const pending = useRef(false);
  const status = TOOL_STATUS[tool.status];
  const counts = [
    tool.added ? `+${tool.added}` : "",
    tool.deleted ? `−${tool.deleted}` : "",
  ].filter(Boolean).join(" ");

  const toggleDetails = () => {
    setOpen(!open);
    if (open || pending.current || detail?.status === tool.status) return;
    pending.current = true;
    setLoading(true);
    void onLoadStepDetail(tool.id)
      .then(setDetail)
      .catch(() => setDetail(null))
      .finally(() => {
        pending.current = false;
        setLoading(false);
      });
  };

  const label = (
    <>
      <View style={styles.toolCopy}>
        <Text numberOfLines={2} style={styles.toolSummary}>{tool.summary || tool.name}</Text>
        <Text style={styles.toolCaption}>
          {TOOL_LABELS[tool.kind]} · <Text style={{ color: status.color }}>{status.label}</Text>
          {counts ? ` · ${counts}` : ""}
        </Text>
      </View>
      {tool.hasDetail ? <Text accessible={false} style={styles.disclosureMark}>{open ? "⌄" : "›"}</Text> : null}
    </>
  );

  return (
    <View style={styles.toolRow}>
      {tool.hasDetail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open, busy: loading }}
          onPress={toggleDetails}
          style={({ pressed }) => [styles.disclosureButton, pressed && styles.pressed]}
        >
          {label}
        </Pressable>
      ) : (
        <View style={styles.disclosureButton}>{label}</View>
      )}
      {open && (
        loading
          ? <ActivityIndicator color={colors.accent} style={styles.activity} />
          : detail
            ? <StepDetail detail={detail} />
            : <Text style={styles.detailStatus}>暂无步骤详情</Text>
      )}
    </View>
  );
}

const TranscriptRow = memo(function TranscriptRow({
  entry,
  onLoadStepDetail,
}: {
  entry: TranscriptEntry;
  onLoadStepDetail: ConversationProps["onLoadStepDetail"];
}) {
  if (entry.kind === "user") {
    return <Text selectable style={[styles.body, styles.userBubble]}>{entry.text}</Text>;
  }
  if (entry.kind === "system") {
    return <Text selectable style={styles.systemMessage}>{entry.text}</Text>;
  }

  const stepCount = entry.tools.length;
  return (
    <View style={styles.assistant}>
      {entry.thinking ? (
        <Disclosure title="思考过程">
          <Text selectable style={[styles.body, styles.thinking]}>{entry.thinking}</Text>
        </Disclosure>
      ) : null}
      {stepCount ? (
        <Disclosure title={`工具步骤 · ${stepCount}`} style={styles.toolsDisclosure}>
          {entry.tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} onLoadStepDetail={onLoadStepDetail} />
          ))}
        </Disclosure>
      ) : null}
      {entry.text ? <Reply text={entry.text} /> : null}
    </View>
  );
});

function TerminalLine({ line }: { line: ReaderLine }) {
  if (line.kind === "rule") return <View style={styles.rule} />;
  if (line.kind === "user") {
    return <Text selectable style={[styles.body, styles.userBubble]}>{line.text}</Text>;
  }
  return (
    <Text
      selectable
      style={[
        styles.body,
        line.kind === "meta" && styles.terminalMeta,
        line.kind === "tool" && styles.terminalTool,
      ]}
    >
      {line.text}
    </Text>
  );
}

function ConversationList({
  terminal,
  transcript,
  loading,
  onLoadMore,
  onLoadStepDetail,
}: ConversationProps) {
  const list = useRef<FlatList<TimelineRow>>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const entries = transcript?.entries;
  const canLoadMore = transcript?.hasMore ?? false;
  const fallbackLines = entries?.length ? undefined : terminal.readerLines;
  const rows = useMemo<TimelineRow[]>(() => {
    if (entries?.length) {
      return entries.map((entry) => ({ key: entry.id, entry })).reverse();
    }
    return (fallbackLines ?? []).map((line, index) => ({ key: `line-${index}`, line })).reverse();
  }, [entries, fallbackLines]);

  if (rows.length === 0 && !canLoadMore) {
    return (
      <View style={styles.empty}>
        {loading ? <ActivityIndicator color={colors.accent} /> : null}
        <Text style={styles.emptyText}>{loading ? "正在读取对话…" : "暂无对话内容"}</Text>
      </View>
    );
  }

  const renderRow = ({ item }: ListRenderItemInfo<TimelineRow>) => (
    <View style={styles.listRow}>
      {"entry" in item
        ? <TranscriptRow entry={item.entry} onLoadStepDetail={onLoadStepDetail} />
        : <TerminalLine line={item.line} />}
    </View>
  );

  const trackScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    setAwayFromLatest(event.nativeEvent.contentOffset.y > FOLLOW_DISTANCE);
  };

  const historyButton = canLoadMore ? (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: loading, busy: loading }}
      disabled={loading}
      onPress={onLoadMore}
      style={({ pressed }) => [styles.historyButton, pressed && styles.pressed]}
    >
      <Text style={styles.historyText}>{loading ? "正在加载…" : "加载更早的对话"}</Text>
    </Pressable>
  ) : null;

  return (
    <View style={styles.reader}>
      <FlatList
        ref={list}
        data={rows}
        inverted
        keyExtractor={(row) => row.key}
        renderItem={renderRow}
        ListFooterComponent={historyButton}
        maintainVisibleContentPosition={KEEP_VISIBLE}
        contentContainerStyle={styles.listContent}
        style={styles.reader}
        onScroll={trackScroll}
        scrollEventThrottle={64}
        keyboardDismissMode="none"
        keyboardShouldPersistTaps="handled"
      />
      {awayFromLatest ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          style={({ pressed }) => [styles.latestButton, pressed && styles.pressed]}
        >
          <Text style={styles.historyText}>回到最新 ↓</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Conversation(props: ConversationProps) {
  const { terminal, transcript } = props;
  const active = transcript?.source === "jsonl" ? transcript : undefined;
  const identity = active ? [active.cli, active.sessionId, active.filePath].join("|") : "terminal";

  return <ConversationList key={`${terminal.address}:${identity}`} {...props} transcript={active} />;
}

const styles = StyleSheet.create({
  reader: { flex: 1 },
  listContent: { paddingHorizontal: 16, paddingVertical: 12 },
  listRow: { marginBottom: 12 },
  assistant: { gap: 8 },
  reply: { gap: 9 },
  body: { color: colors.text, fontSize: 16, lineHeight: 24 },
  heading: { fontSize: 18, fontWeight: "700", lineHeight: 26 },
  quote: { borderLeftColor: colors.border, borderLeftWidth: 2, color: colors.muted, paddingLeft: 10 },
  strong: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  inlineCode: { color: colors.accent, fontFamily: mono, fontSize: 14 },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "92%",
    backgroundColor: colors.accentBackground,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  systemMessage: { color: colors.muted, fontSize: 13, lineHeight: 20, textAlign: "center" },
  terminalMeta: { color: colors.muted, fontSize: 13, lineHeight: 20 },
  terminalTool: { color: colors.info, fontFamily: mono, fontSize: 14, lineHeight: 22 },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  disclosure: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 11,
    overflow: "hidden",
  },
  toolsDisclosure: { backgroundColor: colors.elevated },
  disclosureButton: {
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  disclosureTitle: { color: colors.text, fontSize: 14, fontWeight: "600", flex: 1 },
  disclosureMark: { color: colors.muted, fontSize: 19, minWidth: 13, textAlign: "center" },
  pressed: { opacity: 0.78 },
  thinking: { color: colors.muted, fontSize: 14, lineHeight: 22, padding: 12, paddingTop: 2 },
  toolRow: { borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
  toolCopy: { flex: 1, gap: 3 },
  toolSummary: { color: colors.text, fontSize: 14, lineHeight: 19 },
  toolCaption: { color: colors.muted, fontSize: 12, lineHeight: 16 },
  stepDetails: { gap: 8, paddingHorizontal: 10, paddingBottom: 10 },
  activity: { padding: 10 },
  detailStatus: { color: colors.muted, fontSize: 13, paddingHorizontal: 12, paddingBottom: 10 },
  codePanel: {
    backgroundColor: colors.canvas,
    borderColor: colors.border,
    borderRadius: 9,
    borderWidth: 1,
    overflow: "hidden",
  },
  codeLabel: {
    color: colors.muted,
    fontSize: 12,
    marginTop: 8,
    marginHorizontal: 10,
  },
  codeText: { color: colors.text, fontFamily: mono, fontSize: 13, lineHeight: 20, padding: 10 },
  diffAdded: { color: colors.accent },
  diffDeleted: { color: colors.danger },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 16 },
  emptyText: { color: colors.muted, fontSize: 14 },
  historyButton: { alignSelf: "center", minHeight: 44, justifyContent: "center", paddingHorizontal: 10 },
  historyText: { color: colors.accent, fontSize: 14, fontWeight: "600" },
  latestButton: {
    position: "absolute",
    alignSelf: "center",
    bottom: 12,
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 14,
    backgroundColor: colors.elevated,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 22,
  },
});
