import crypto from "node:crypto";
import type { ScreenGrid } from "@herdr-lens/protocol";

/**
 * Deterministic short hash over the active bottom region of the terminal grid
 * (text + highlight markers). Used as an optimistic lock before injecting keys.
 */
export function computeBottomSnapshotHash(grid: ScreenGrid, windowRows = 24): string {
  let lastNonEmpty = grid.lines.length - 1;
  while (lastNonEmpty > 0 && grid.lines[lastNonEmpty].trimmed.length === 0) {
    lastNonEmpty--;
  }
  const start = Math.max(0, lastNonEmpty - windowRows + 1);
  const parts: string[] = [`${grid.cols}x${grid.rows}`];
  for (let i = start; i <= lastNonEmpty; i++) {
    const row = grid.lines[i];
    parts.push(
      `${i}:${row.hasInverse ? "I" : "-"}${row.hasHighlightBg ? "B" : "-"}:${row.text}`,
    );
  }
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);
}

/**
 * Hash of the full visible screen text used by ScreenStabilizer to detect visual settling.
 */
export function computeVisibleScreenHash(grid: ScreenGrid): string {
  const text = grid.lines.map((l) => l.text).join("\n");
  return crypto.createHash("sha1").update(text).digest("hex");
}
