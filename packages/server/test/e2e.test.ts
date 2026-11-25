import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { MockHerdrCore } from "../src/mock/mockCore.js";
import { ControlPlaneManager } from "../src/manager.js";

describe("end-to-end framed socket + VT grid + parser + optimistic-lock injection", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("extracts Claude/Codex prompts over Unix socket framed mode and safely injects choices", async () => {
    const fixtureDir = await fs.mkdtemp(path.join("/tmp", "herdr-cp-fixtures-"));
    const mock = new MockHerdrCore();
    const socketPath = await mock.start(true);
    const manager = new ControlPlaneManager({
      socketPath,
      mode: "mock",
      fixedCols: 200,
      fixedRows: 120,
      fixtureDir,
      settleMs: 80,
    });
    cleanups.push(async () => {
      await manager.stop();
      await mock.stop();
      await fs.rm(fixtureDir, { recursive: true, force: true });
    });

    await manager.start();
    // Allow initial paint VT frames to flush through @xterm/headless.
    await new Promise((r) => setTimeout(r, 120));

    const list = manager.listSnapshots();
    expect(list.length).toBe(3);

    const claude = list.find((t) => t.name === "claude-auth")!;
    expect(claude).toBeDefined();
    expect(claude.cols).toBe(200);
    expect(claude.rows).toBe(120);
    expect(claude.state).toBe("blocked");
    expect(claude.stateSource).toBe("osc7501");
    expect(claude.interaction.kind).toBe("choice");

    // 1. Stale snapshot hash must be rejected to prevent mis-clicking.
    const stale = await manager.performAction(claude.address, {
      type: "select_option",
      optionIndex: 0,
      expectedHash: "wrong-hash",
    });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe("stale_snapshot");

    // 1b. Guard against pasting text while a choice menu is open (ESC in bracketed paste would cancel it).
    const blockedPaste = await manager.performAction(claude.address, {
      type: "send_text",
      text: "accidental paste",
      expectedHash: claude.interaction.snapshotHash,
    });
    expect(blockedPaste.ok).toBe(false);
    expect(blockedPaste.code).toBe("invalid_action");

    // 2. Valid hash approves Claude permission via arrow/enter navigation -> transitions to question prompt.
    const approved = await manager.performAction(claude.address, {
      type: "select_option",
      optionIndex: 0,
      expectedHash: claude.interaction.snapshotHash,
    });
    expect(approved.ok).toBe(true);
    expect(approved.sentKeys).toEqual(["enter"]);

    await new Promise((r) => setTimeout(r, 120));
    const afterClaude = manager.getSnapshot(claude.address)!;
    expect(afterClaude.interaction.kind).toBe("choice");
    if (afterClaude.interaction.kind === "choice") {
      expect(afterClaude.interaction.contextLines.join("\n")).toContain("mobile bridge");
    }

    // 3. Codex uses heuristic state detection (no OSC 7501) and arrow+enter navigation.
    const codex = list.find((t) => t.name === "codex-api")!;
    expect(codex.state).toBe("blocked");
    expect(codex.stateSource).toBe("heuristic");
    expect(codex.interaction.kind).toBe("choice");

    const codexAction = await manager.performAction(codex.address, {
      type: "select_option",
      optionIndex: 1,
      expectedHash: codex.interaction.snapshotHash,
    });
    expect(codexAction.ok).toBe(true);
    expect(codexAction.sentKeys).toEqual(["down", "enter"]);

    await new Promise((r) => setTimeout(r, 150));
    const afterCodex = manager.getSnapshot(codex.address)!;
    expect(afterCodex.interaction.kind).toBe("text_input");
    expect(afterCodex.state).toBe("idle");

    // 4. Fixture capture saves full cell grid + extracted result to disk.
    const captured = await manager.captureFixture(afterClaude.address, "claude-question");
    expect(captured.grid.cols).toBe(200);
    expect(captured.extracted.kind).toBe("choice");
    const savedList = await manager.fixtures.list();
    expect(savedList.some((f) => f.id === captured.id)).toBe(true);
  });
});
