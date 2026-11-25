import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IsolatedPtyDriver, dumpNonEmpty } from "./helpers/ptyDriver.js";

const ENABLED = process.env.RUN_PI_CI === "1";

/**
 * Real Pi (@earendil-works/pi-coding-agent) TUI parser integration test.
 * Completely offline (--offline --no-session) inside an isolated temp HOME/PI_CODING_AGENT_DIR.
 *
 * Run via: npm run test:pi-ci
 */
describe.skipIf(!ENABLED)("real Pi TUI parser CI suite", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it(
    "detects real Pi idle editor, status-bar metadata, and /settings + /model arrow selectors",
    async () => {
      const rootTmp = await fs.mkdtemp("/tmp/herdr-pi-ci-");
      const agentDir = path.join(rootTmp, "agent");
      await fs.mkdir(agentDir, { recursive: true });

      const driver = new IsolatedPtyDriver({
        argv: ["pi", "--offline", "--no-session"],
        cwd: rootTmp,
        cols: 200,
        rows: 120,
        settleMs: 500,
        env: {
          HOME: rootTmp,
          PI_CODING_AGENT_DIR: agentDir,
          ANTHROPIC_API_KEY: "sk-ant-api03-dummy-pi-ci",
        },
      });

      cleanups.push(async () => {
        await driver.stop();
        await fs.rm(rootTmp, { recursive: true, force: true });
      });

      driver.start();

      // 1. Wait for Pi idle editor to settle
      const idle = await driver.waitFor(
        ({ state }) =>
          state.stable &&
          state.cliHint === "pi" &&
          state.interaction.kind === "text_input",
        20_000,
        "Pi idle framed editor",
      );
      console.log("\n[PI 01-idle]\n" + dumpNonEmpty(idle.grid));
      expect(idle.state.interaction.ruleId).toBe("pi.framed_editor");
      expect(idle.state.meta?.model).toBeTruthy();
      expect(idle.state.meta?.thinkingLevel).toBeTruthy();
      expect(idle.state.meta?.contextUsage).toContain("%/");

      // 2. Open /settings selector and verify → arrow choice parsing + arrow navigation
      await driver.sendText("/settings");
      const settings = await driver.waitFor(
        ({ state }) =>
          state.stable &&
          state.interaction.kind === "choice" &&
          state.interaction.ruleId === "pi.arrow_selector",
        15_000,
        "Pi /settings arrow selector",
      );
      console.log("\n[PI 02-settings]\n" + dumpNonEmpty(settings.grid));
      expect(settings.state.interaction.kind).toBe("choice");
      if (settings.state.interaction.kind === "choice") {
        expect(settings.state.interaction.activeIndex).toBe(0);
        expect(settings.state.interaction.options.length).toBeGreaterThanOrEqual(5);
      }

      // Navigate down once and verify activeIndex moves from 0 -> 1
      await driver.sendKeys(["down"]);
      const moved = await driver.waitFor(
        ({ state }) =>
          state.interaction.kind === "choice" && state.interaction.activeIndex === 1,
        10_000,
        "Pi /settings activeIndex -> 1",
      );
      expect(moved.state.interaction.kind).toBe("choice");

      // Close /settings with Esc and verify return to idle editor
      await driver.sendKeys(["esc"]);
      await driver.waitFor(
        ({ state }) => state.stable && state.interaction.kind === "text_input",
        10_000,
        "Pi post-Esc idle editor",
      );

      // 3. Open /model selector and verify model list extraction
      await driver.sendText("/model");
      const models = await driver.waitFor(
        ({ state, text }) =>
          state.stable &&
          text.includes("[anthropic]") &&
          state.interaction.kind === "choice",
        15_000,
        "Pi /model arrow selector",
      );
      console.log("\n[PI 03-model]\n" + dumpNonEmpty(models.grid));
      expect(models.state.interaction.kind).toBe("choice");
      if (models.state.interaction.kind === "choice") {
        expect(models.state.interaction.options.length).toBeGreaterThanOrEqual(3);
      }
    },
    60_000,
  );
});
