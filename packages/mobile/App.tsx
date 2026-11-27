import { useEffect, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  ActivityIndicator, BackHandler, FlatList, KeyboardAvoidingView, Platform,
  Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from "react-native-safe-area-context";
import type { ActionRequest, AgentState, CliHint, TerminalSnapshot } from "@argali/protocol";
import { ActionDock } from "./src/ActionDock";
import { normalizeServerUrl, useArgaliClient } from "./src/client";
import { Conversation } from "./src/Conversation";
import { TerminalScreen } from "./src/TerminalScreen";
import { colors } from "./src/theme";

const STORAGE_KEY = "argali:mobile:v1";
const INITIAL_HISTORY_LIMIT = 100;
const MAX_HISTORY_LIMIT = 500;

type DraftsByServer = Record<string, Record<string, string>>;
type ArgaliClient = ReturnType<typeof useArgaliClient>;

const stateLabels: Record<AgentState, { label: string; color: string }> = {
  blocked: { label: "待确认", color: colors.warning },
  working: { label: "运行中", color: colors.info },
  idle: { label: "待命", color: colors.muted },
  done: { label: "已完成", color: colors.accent },
  error: { label: "异常", color: colors.danger },
  unknown: { label: "终端", color: colors.muted },
};

const cliLabels: Record<CliHint, { name: string; mark: string; color: string }> = {
  claude: { name: "Claude Code", mark: "Cl", color: colors.warning },
  codex: { name: "Codex", mark: "Cx", color: colors.accent },
  pi: { name: "Pi", mark: "π", color: colors.info },
  agy: { name: "Antigravity", mark: "Ag", color: "#d5baf0" },
  generic: { name: "Shell", mark: "›_", color: colors.muted },
};

function serverOrNull(value: unknown): string | null {
  try {
    return typeof value === "string" && value.trim() ? normalizeServerUrl(value) : null;
  } catch {
    return null;
  }
}

function restoreDrafts(value: unknown): DraftsByServer {
  if (!value || typeof value !== "object") return {};
  const restored: DraftsByServer = {};
  for (const [origin, drafts] of Object.entries(value)) {
    if (serverOrNull(origin) !== origin || !drafts || typeof drafts !== "object") continue;
    const entries = Object.entries(drafts).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
    );
    if (entries.length) restored[origin] = Object.fromEntries(entries);
  }
  return restored;
}

function draftBindingKey(terminal: TerminalSnapshot): string {
  const inputKind = terminal.interaction.kind === "terminal_only" ? "terminal" : "agent";
  return `${encodeURIComponent(terminal.address)}:${terminal.cliHint}:${terminal.foreground?.pid ?? "none"}:${inputKind}`;
}

function retainedDraft(terminal: TerminalSnapshot, drafts: Record<string, string>): string | undefined {
  if (terminal.foreground?.pid != null) return undefined;
  const [address, cli, , inputKind] = draftBindingKey(terminal).split(":");
  for (const [key, draft] of Object.entries(drafts)) {
    const [owner, ownerCli, ownerPid, ownerInputKind] = key.split(":");
    if (owner === address && ownerCli === cli && ownerInputKind === inputKind && ownerPid !== "none") {
      return draft;
    }
  }
  return undefined;
}

function ConnectionStatus({ client }: { client: ArgaliClient }) {
  const status = client.connectionState;
  const connected = status === "connected";
  const label = connected
    ? client.mode === "mock" ? "模拟会话" : "已连接"
    : status === "reconnecting" ? "正在重连" : status === "connecting" ? "正在连接" : "未连接";
  const color = connected ? colors.accent : colors.warning;
  return (
    <View accessibilityRole="text" style={styles.connectionStatus}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.statusText, { color }]}>{label}</Text>
    </View>
  );
}

function SettingsScreen({
  serverUrl, onConnect, onCancel,
}: { serverUrl: string | null; onConnect: (url: string) => void; onCancel?: () => void }) {
  const [input, setInput] = useState(serverUrl ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);

  function submit() {
    try {
      onConnect(normalizeServerUrl(input));
    } catch {
      setValidationError("请输入有效的 HTTP 或 HTTPS 服务器地址。");
    }
  }

  return (
    <>
      <View style={styles.header}>
        <Text style={styles.brand}>Argali</Text>
        {onCancel && (
          <Pressable accessibilityRole="button" onPress={onCancel} style={styles.headerButton}>
            <Text style={styles.headerButtonText}>返回</Text>
          </Pressable>
        )}
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.settingsContainer}>
        <View style={styles.settingsContent}>
          <Text accessibilityRole="header" style={styles.pageTitle}>连接 Argali</Text>
          <Text style={styles.bodyText}>输入运行 Argali 服务的主机地址。手机与主机可以通过 Tailscale 连通。</Text>
          <Text style={styles.inputLabel}>服务器地址</Text>
          <TextInput
            accessibilityLabel="服务器地址"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            onSubmitEditing={submit}
            onChangeText={(value) => { setInput(value); setValidationError(null); }}
            value={input}
            placeholder="http://work-mac:4318"
            placeholderTextColor={colors.subtle}
            style={styles.addressInput}
          />
          {validationError && <Text accessibilityRole="alert" style={styles.errorText}>{validationError}</Text>}
          <Pressable accessibilityRole="button" onPress={submit} style={styles.connectButton}>
            <Text style={styles.connectText}>连接</Text>
          </Pressable>
        </View>
      </ScrollView>
    </>
  );
}

function SessionRow({ terminal, onPress }: { terminal: TerminalSnapshot; onPress: () => void }) {
  const cli = cliLabels[terminal.cliHint];
  const state = stateLabels[terminal.state];
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.sessionRow, pressed && styles.pressed]}>
      <View style={styles.cliMark}><Text style={[styles.cliGlyph, { color: cli.color }]}>{cli.mark}</Text></View>
      <View style={styles.sessionInfo}>
        <Text numberOfLines={1} style={styles.sessionName}>{terminal.name ?? terminal.address}</Text>
        <Text numberOfLines={1} style={styles.sessionPath}>{cli.name}{terminal.cwd ? ` · ${terminal.cwd}` : ""}</Text>
      </View>
      <Text style={[styles.statusText, { color: state.color }]}>{state.label}</Text>
      <Text style={styles.chevron} accessibilityElementsHidden>›</Text>
    </Pressable>
  );
}

function SessionList({ client, onSelect, onSettings }: {
  client: ArgaliClient;
  onSelect: (terminal: TerminalSnapshot) => void;
  onSettings: () => void;
}) {
  return (
    <>
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <Text accessibilityRole="header" style={styles.brand}>Argali</Text>
          <ConnectionStatus client={client} />
        </View>
        <Pressable accessibilityRole="button" onPress={onSettings} style={styles.headerButton}>
          <Text style={styles.headerButtonText}>设置</Text>
        </Pressable>
      </View>
      <FlatList
        data={client.terminals}
        keyExtractor={(terminal) => terminal.address}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={(
          <View style={styles.listIntro}>
            <Text accessibilityRole="header" style={styles.pageTitle}>会话</Text>
            {client.terminals.length > 0 && <Text style={styles.metaText}>{client.terminals.length} 个会话</Text>}
          </View>
        )}
        ListEmptyComponent={(
          <View style={styles.empty}>
            {client.connectionState === "connecting" && <ActivityIndicator color={colors.accent} />}
            <Text style={styles.bodyText}>{client.connectionState === "connected" ? "在 Herdr 中打开会话后，会显示在这里。" : client.error ?? "正在等待服务器返回会话。"}</Text>
          </View>
        )}
        renderItem={({ item }) => <SessionRow terminal={item} onPress={() => onSelect(item)} />}
      />
    </>
  );
}

function MobileApp() {
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [drafts, setDrafts] = useState<DraftsByServer>({});
  const [selectedAddress, setSelectedAddress] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"reader" | "terminal">("reader");
  const [historyLimit, setHistoryLimit] = useState(INITIAL_HISTORY_LIMIT);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [pendingActions, setPendingActions] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<{ key: string; text: string } | null>(null);
  const pendingRef = useRef(new Set<string>());

  useEffect(() => {
    let alive = true;
    void (async () => {
      let stored: { serverUrl?: unknown; drafts?: unknown } = {};
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        if (raw) stored = JSON.parse(raw) ?? {};
      } catch {
        // A missing or unreadable save starts with connection settings.
      }
      if (!alive) return;
      setServerUrl(serverOrNull(stored.serverUrl) ?? serverOrNull(process.env.EXPO_PUBLIC_ARGALI_URL));
      setDrafts(restoreDrafts(stored.drafts));
      setHydrated(true);
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (hydrated) void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ serverUrl, drafts })).catch(() => {});
  }, [drafts, hydrated, serverUrl]);

  const client = useArgaliClient(serverUrl, connectionAttempt);
  const { connectionState, helloCount, loadTranscript, terminals, transcripts } = client;
  const connected = connectionState === "connected";
  const active = terminals.find((terminal) => terminal.address === selectedAddress);
  const activeAddress = active?.address;
  const shellOnly = active?.interaction.kind === "terminal_only";
  const terminalMode = viewMode === "terminal" || shellOnly;
  const activeDraftKey = active ? draftBindingKey(active) : null;
  const actionKey = activeDraftKey && serverUrl ? `${serverUrl}/${activeDraftKey}` : "";
  const operationKey = activeAddress && serverUrl ? `${serverUrl}/${encodeURIComponent(activeAddress)}` : "";

  useEffect(() => {
    if (!connected || !serverUrl || !helloCount) return;
    if (selectedAddress && !activeAddress) setSelectedAddress(null);
    setDrafts((previous) => {
      const stored = previous[serverUrl];
      if (!stored) return previous;
      const live = new Map(terminals.map((terminal) => [encodeURIComponent(terminal.address), terminal]));
      const remaining = Object.entries(stored).filter(([key]) => {
        const terminal = live.get(key.split(":", 1)[0]);
        // A missing PID can be a temporary gap. Retire the old draft only once its owner is replaced.
        return terminal && (terminal.foreground?.pid == null || key === draftBindingKey(terminal));
      });
      return remaining.length === Object.keys(stored).length
        ? previous
        : { ...previous, [serverUrl]: Object.fromEntries(remaining) };
    });
  }, [activeAddress, connected, helloCount, selectedAddress, serverUrl, terminals]);

  useEffect(() => {
    if (!connected || !activeAddress || shellOnly) return;
    let alive = true;
    setLoadingHistory(true);
    void loadTranscript(activeAddress, historyLimit).finally(() => {
      if (alive) setLoadingHistory(false);
    });
    return () => { alive = false; };
  }, [activeAddress, active?.cliHint, active?.foreground?.pid, shellOnly, connected, helloCount, historyLimit, historyRefresh, loadTranscript]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (settingsOpen) { setSettingsOpen(false); return true; }
      if (selectedAddress) { setSelectedAddress(null); return true; }
      return false;
    });
    return () => subscription.remove();
  }, [selectedAddress, settingsOpen]);

  function setDraft(value: string, submitted?: string) {
    if (!serverUrl || !activeDraftKey) return;
    setDrafts((previous) => {
      const stored = previous[serverUrl] ?? {};
      if (submitted !== undefined && stored[activeDraftKey] !== submitted) return previous;
      if ((stored[activeDraftKey] ?? "") === value) return previous;
      const next = { ...stored };
      if (value) next[activeDraftKey] = value;
      else delete next[activeDraftKey];
      return { ...previous, [serverUrl]: next };
    });
  }

  function loadMore() {
    if (historyLimit < MAX_HISTORY_LIMIT) {
      setHistoryLimit((limit) => Math.min(limit + 120, MAX_HISTORY_LIMIT));
    } else {
      setHistoryRefresh((refresh) => refresh + 1);
    }
  }

  async function performAction(action: ActionRequest): Promise<boolean> {
    if (!activeAddress || !connected || pendingRef.current.has(operationKey)) return false;
    pendingRef.current.add(operationKey);
    setPendingActions(new Set(pendingRef.current));
    setActionError(null);
    try {
      const result = await client.sendAction(activeAddress, action);
      if (!result.ok) {
        setActionError({ key: actionKey, text: result.code === "stale_snapshot" ? "终端已更新，请检查当前提示后重试。" : result.error ?? "操作未发送成功。" });
      }
      return result.ok;
    } catch {
      setActionError({ key: actionKey, text: "操作未发送成功。" });
      return false;
    } finally {
      pendingRef.current.delete(operationKey);
      setPendingActions(new Set(pendingRef.current));
    }
  }

  function connect(origin: string) {
    setServerUrl(origin);
    setConnectionAttempt((attempt) => attempt + 1);
    setSelectedAddress(null);
    setSettingsOpen(false);
    setActionError(null);
  }

  function select(terminal: TerminalSnapshot) {
    setHistoryLimit(INITIAL_HISTORY_LIMIT);
    setSelectedAddress(terminal.address);
    setViewMode("reader");
    setActionError(null);
  }

  let content;
  if (!hydrated) {
    content = <View style={styles.startup}><ActivityIndicator color={colors.accent} /></View>;
  } else if (!serverUrl || settingsOpen) {
    content = <SettingsScreen serverUrl={serverUrl} onConnect={connect} onCancel={serverUrl ? () => setSettingsOpen(false) : undefined} />;
  } else if (!active) {
    content = <SessionList client={client} onSelect={select} onSettings={() => setSettingsOpen(true)} />;
  } else {
    const transcript = transcripts[active.address];
    const shownTranscript = transcript && transcript.entries.length >= MAX_HISTORY_LIMIT
      ? { ...transcript, hasMore: false }
      : transcript;
    const state = stateLabels[active.state];
    const storedDrafts = drafts[serverUrl] ?? {};
    const ownedDraft = activeDraftKey ? storedDrafts[activeDraftKey] : undefined;
    const pausedDraft = ownedDraft === undefined ? retainedDraft(active, storedDrafts) : undefined;
    const draft = ownedDraft ?? pausedDraft ?? "";
    content = (
      <>
        <View style={styles.header}>
          <Pressable accessibilityLabel="返回会话列表" accessibilityRole="button" onPress={() => setSelectedAddress(null)} style={styles.backButton}>
            <Text style={styles.backText}>‹</Text>
          </Pressable>
          <View style={styles.activeTitle}>
            <Text numberOfLines={1} accessibilityRole="header" style={styles.sessionName}>{active.name ?? active.address}</Text>
            <Text numberOfLines={1} style={[styles.statusText, { color: connected ? state.color : colors.warning }]}>{connected ? state.label : "正在重连"}</Text>
          </View>
          {!shellOnly && (
            <View style={styles.modeSwitch}>
              {(["reader", "terminal"] as const).map((mode) => (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  accessibilityState={{ selected: viewMode === mode }}
                  onPress={() => setViewMode(mode)}
                  style={[styles.modeButton, viewMode === mode && styles.modeSelected]}
                >
                  <Text style={[styles.modeText, viewMode === mode && styles.modeSelectedText]}>{mode === "reader" ? "阅读" : "终端"}</Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>
        {terminalMode ? (
          <TerminalScreen key={actionKey} terminal={active} connected={connected} fetchGrid={client.fetchGrid} />
        ) : (
          <Conversation
            terminal={active}
            transcript={shownTranscript}
            loading={loadingHistory && connected}
            onLoadMore={loadMore}
            onLoadStepDetail={(stepId) => client.loadStepDetail(active.address, stepId)}
          />
        )}
        {actionError?.key === actionKey && <Text accessibilityRole="alert" style={styles.actionError}>{actionError.text}</Text>}
        <ActionDock
          key={actionKey}
          terminal={active}
          activeAsk={transcript?.activeAsk}
          draft={draft}
          draftSuspended={pausedDraft !== undefined}
          onDraftChange={setDraft}
          onClearSubmittedDraft={(submitted) => setDraft("", submitted)}
          busy={pendingActions.has(operationKey)}
          connected={connected}
          terminalMode={terminalMode}
          onOpenTerminal={() => setViewMode("terminal")}
          onAction={performAction}
        />
      </>
    );
  }

  return (
    <SafeAreaView style={styles.shell}>
      <StatusBar barStyle="light-content" />
      <KeyboardAvoidingView behavior="padding" enabled={Platform.OS !== "web"} style={styles.shell}>
        {content}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export default function App() {
  return <SafeAreaProvider initialMetrics={initialWindowMetrics}><MobileApp /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  shell: { flex: 1, backgroundColor: colors.canvas },
  startup: { flex: 1, alignItems: "center", justifyContent: "center" },
  header: { minHeight: 64, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, borderBottomWidth: 1, borderBottomColor: colors.border },
  brandRow: { flexDirection: "row", alignItems: "center", gap: 14, flexShrink: 1 },
  brand: { color: colors.text, fontSize: 24, fontWeight: "700", letterSpacing: -1.1 },
  connectionStatus: { flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { fontSize: 12, fontWeight: "600" },
  headerButton: { paddingHorizontal: 12, minHeight: 44, justifyContent: "center" },
  headerButtonText: { color: colors.accent, fontSize: 15, fontWeight: "600" },
  listContent: { paddingHorizontal: 16, paddingBottom: 24, maxWidth: 720, width: "100%", alignSelf: "center" },
  listIntro: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", paddingTop: 26, paddingBottom: 18 },
  pageTitle: { color: colors.text, fontWeight: "700", fontSize: 30, letterSpacing: -0.7 },
  metaText: { color: colors.muted, fontSize: 13 },
  bodyText: { color: colors.muted, fontSize: 15, lineHeight: 24 },
  sessionRow: { minHeight: 76, padding: 12, marginBottom: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 13, backgroundColor: colors.surface, flexDirection: "row", alignItems: "center", gap: 10 },
  pressed: { backgroundColor: colors.elevated },
  cliMark: { width: 40, height: 40, borderRadius: 10, backgroundColor: colors.elevated, justifyContent: "center", alignItems: "center" },
  cliGlyph: { fontSize: 16, fontWeight: "700" },
  sessionInfo: { flex: 1, minWidth: 0, gap: 3 },
  sessionName: { color: colors.text, fontSize: 16, fontWeight: "600" },
  sessionPath: { color: colors.subtle, fontSize: 12 },
  chevron: { color: colors.subtle, fontSize: 22 },
  empty: { padding: 18, backgroundColor: colors.surface, borderRadius: 12, gap: 10, alignItems: "flex-start" },
  settingsContainer: { flexGrow: 1, justifyContent: "center", padding: 20 },
  settingsContent: { width: "100%", maxWidth: 460, alignSelf: "center", gap: 14 },
  inputLabel: { marginTop: 6, color: colors.text, fontWeight: "600", fontSize: 14 },
  addressInput: { minHeight: 52, borderWidth: 1, borderColor: colors.border, borderRadius: 12, backgroundColor: colors.surface, color: colors.text, fontSize: 16, paddingHorizontal: 14 },
  errorText: { color: colors.danger, fontSize: 13 },
  connectButton: { minHeight: 48, borderRadius: 12, justifyContent: "center", alignItems: "center", backgroundColor: colors.accent },
  connectText: { color: colors.accentText, fontSize: 16, fontWeight: "700" },
  backButton: { width: 44, minHeight: 44, justifyContent: "center" },
  backText: { color: colors.accent, fontSize: 32, lineHeight: 36 },
  activeTitle: { flex: 1, minWidth: 0, gap: 3 },
  modeSwitch: { padding: 3, borderRadius: 11, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, flexDirection: "row" },
  modeButton: { minHeight: 44, paddingHorizontal: 10, borderRadius: 8, justifyContent: "center" },
  modeSelected: { backgroundColor: colors.accentBackground },
  modeText: { color: colors.muted, fontWeight: "600", fontSize: 13 },
  modeSelectedText: { color: colors.accent },
  actionError: { color: colors.danger, backgroundColor: colors.surface, paddingHorizontal: 14, paddingVertical: 8, fontSize: 13 },
});
