import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import type { ScreenGrid, TerminalSnapshot } from "@argali/protocol";
import { colors } from "./theme";

interface TerminalScreenProps {
  terminal: TerminalSnapshot;
  connected: boolean;
  fetchGrid: (address: string) => Promise<ScreenGrid | null>;
}

const GRID_REFRESH_INTERVAL_MS = 1_800;
const FOLLOW_DISTANCE = 48;

interface GridSnapshot {
  identity: string;
  grid: ScreenGrid | null;
  loading: boolean;
  error: boolean;
}

function TerminalContent({ text }: { text: string }) {
  const verticalScroll = useRef<ScrollView>(null);
  const scrollPosition = useRef({ y: 0, following: true });

  function followOutput() {
    if (scrollPosition.current.following) {
      verticalScroll.current?.scrollToEnd({ animated: false });
    }
  }

  function trackScroll({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const y = Math.max(0, contentOffset.y);
    const position = scrollPosition.current;
    // A resize or horizontal swipe can report unchanged vertical position.
    if (Math.abs(position.y - y) < 1) return;
    position.y = y;
    position.following = contentSize.height - layoutMeasurement.height - y <= FOLLOW_DISTANCE;
  }

  return (
    <ScrollView
      ref={verticalScroll}
      style={styles.screen}
      nestedScrollEnabled
      onLayout={followOutput}
      onContentSizeChange={followOutput}
      onScroll={trackScroll}
      scrollEventThrottle={16}
    >
      <ScrollView horizontal nestedScrollEnabled contentContainerStyle={styles.content}>
        <Text selectable style={styles.code}>{text}</Text>
      </ScrollView>
    </ScrollView>
  );
}

export function TerminalScreen({ terminal, connected, fetchGrid }: TerminalScreenProps) {
  const [snapshot, setSnapshot] = useState<GridSnapshot | null>(null);
  const { address, lastActivityMs } = terminal;
  const identity = JSON.stringify([address, terminal.cliHint, terminal.foreground?.pid]);
  const activityRef = useRef(lastActivityMs);
  const scheduleRef = useRef<((manual?: boolean) => void) | null>(null);

  useEffect(() => {
    activityRef.current = lastActivityMs;
    scheduleRef.current?.();
  }, [lastActivityMs]);

  useEffect(() => {
    if (!connected) return;

    let active = true;
    let inFlight = false;
    let lastRequestAt = 0;
    let requestedActivity: number | undefined;
    let manualRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      timer = undefined;
      if (!active) return;
      inFlight = true;
      manualRequested = false;
      requestedActivity = activityRef.current;
      lastRequestAt = Date.now();
      setSnapshot((prev) => ({
        identity,
        grid: prev?.identity === identity ? prev.grid : null,
        loading: true,
        error: false,
      }));

      const grid = await fetchGrid(address).catch(() => null);
      if (!active) return;
      inFlight = false;
      setSnapshot({ identity, grid, loading: false, error: !grid });
      schedule();
    }

    function schedule(manual = false) {
      manualRequested ||= manual;
      if (!active || inFlight || (!manualRequested && requestedActivity === activityRef.current)) return;
      if (timer !== undefined) {
        if (!manualRequested) return;
        clearTimeout(timer);
      }
      const delay = manualRequested ? 0 : lastRequestAt + GRID_REFRESH_INTERVAL_MS - Date.now();
      if (delay > 0) timer = setTimeout(() => void refresh(), delay);
      else void refresh();
    }

    scheduleRef.current = schedule;
    schedule(true);
    return () => {
      active = false;
      clearTimeout(timer);
      scheduleRef.current = null;
    };
  }, [address, connected, fetchGrid, identity]);

  const current = connected && snapshot?.identity === identity ? snapshot : null;
  const grid = current?.grid;
  const text = grid
    ? grid.lines.map((line) => line.text.trimEnd()).join("\n").trimEnd()
    : terminal.readerLines.map((line) => line.text).join("\n");

  return (
    <View style={styles.container}>
      <View style={styles.bar}>
        <Text style={styles.caption}>
          {current?.error ? "读取画面失败" : `终端快照 · ${grid?.cols ?? terminal.cols}×${grid?.rows ?? terminal.rows}`}
        </Text>
        {current?.loading ? <ActivityIndicator color={colors.accent} /> : (
          <Pressable onPress={() => scheduleRef.current?.(true)} disabled={!connected} accessibilityRole="button" style={styles.refresh}>
            <Text style={styles.refreshText}>刷新</Text>
          </Pressable>
        )}
      </View>
      <TerminalContent key={identity} text={text || "等待终端输出…"} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, minHeight: 0 },
  bar: { paddingHorizontal: 16, minHeight: 44, borderBottomWidth: 1, borderColor: colors.border, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  caption: { color: colors.muted, fontSize: 12 },
  refresh: { minHeight: 44, minWidth: 48, justifyContent: "center", alignItems: "center" },
  refreshText: { color: colors.accent, fontSize: 14, fontWeight: "600" },
  screen: { flex: 1, backgroundColor: "#090e0b" },
  content: { padding: 16 },
  code: { color: colors.text, fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, lineHeight: 18, flexShrink: 0 },
});
