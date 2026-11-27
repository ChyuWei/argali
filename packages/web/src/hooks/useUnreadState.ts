import { useEffect, useMemo, useState } from "react";
import type { AgentState, TerminalSnapshot } from "@argali/protocol";

const STORAGE_KEY = "argali:seen:v1";

interface SeenRecord {
  turn: number;
  statusChangedMs: number;
  state: AgentState;
}

type SeenMap = Record<string, SeenRecord>;

function loadSeenMap(): SeenMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as SeenMap) : {};
  } catch {
    return {};
  }
}

function saveSeenMap(map: SeenMap): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota / private mode failures
  }
}

/**
 * Client-side unread tracker layered on top of herdr-core's `turn`, `state`, and `statusChangedMs`.
 * Marks the active terminal as read while the page is visible, and flags background sessions
 * that reached `done`, `blocked`, or `error` since the user last looked at them.
 */
export function useUnreadState(
  terminals: TerminalSnapshot[],
  activeAddress: string | null,
): Record<string, boolean> {
  const [seen, setSeen] = useState<SeenMap>(() =>
    typeof window !== "undefined" ? loadSeenMap() : {},
  );
  const [pageVisible, setPageVisible] = useState<boolean>(() =>
    typeof document !== "undefined" ? !document.hidden : true,
  );

  useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Mark currently focused terminal as seen whenever it updates while the tab is visible.
  useEffect(() => {
    if (!activeAddress || !pageVisible) return;
    const active = terminals.find((t) => t.address === activeAddress);
    if (!active) return;

    setSeen((prev) => {
      const cur = prev[active.address];
      if (
        cur &&
        cur.turn >= active.turn &&
        cur.statusChangedMs >= active.statusChangedMs &&
        cur.state === active.state
      ) {
        return prev;
      }
      const next: SeenMap = {
        ...prev,
        [active.address]: {
          turn: active.turn,
          statusChangedMs: active.statusChangedMs,
          state: active.state,
        },
      };
      saveSeenMap(next);
      return next;
    });
  }, [activeAddress, pageVisible, terminals]);

  return useMemo(() => {
    const unread: Record<string, boolean> = {};
    for (const t of terminals) {
      if (t.address === activeAddress && pageVisible) {
        unread[t.address] = false;
        continue;
      }
      const needsAttention =
        t.state === "done" || t.state === "blocked" || t.state === "error";
      if (!needsAttention) {
        unread[t.address] = false;
        continue;
      }

      const rec = seen[t.address];
      if (!rec) {
        // Never viewed on this device: flag blocked/error or a completed turn (>0).
        unread[t.address] =
          t.state === "blocked" || t.state === "error" || (t.state === "done" && t.turn > 0);
        continue;
      }

      const advancedTurn = t.turn > rec.turn;
      const advancedStatus = t.statusChangedMs > rec.statusChangedMs;
      const finishedSinceSeen = rec.state === "working" && t.state !== "working";
      const newlyBlocked =
        (t.state === "blocked" || t.state === "error") && rec.state !== t.state;

      unread[t.address] =
        advancedTurn || advancedStatus || finishedSinceSeen || newlyBlocked;
    }
    return unread;
  }, [terminals, activeAddress, pageVisible, seen]);
}
