import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DummyLlmServer } from "./helpers/dummyLlm.js";
import { IsolatedPtyDriver, dumpNonEmpty } from "./helpers/ptyDriver.js";

const ENABLED = process.env.RUN_PI_CI === "1";

/**
 * Real Pi (@earendil-works/pi-coding-agent) TUI & tool-execution integration test
 * powered by the unified local DummyLlmServer.
 *
 * Completely offline (--offline --no-session) inside an isolated temp HOME/PI_CODING_AGENT_DIR.
 * Run via: npm run test:pi-ci
 */
describe.skipIf(!ENABLED)("real Pi TUI parser CI suite (Dummy LLM Provider)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it(
    "detects real Pi idle editor, /settings + /model arrow selectors, and executes real bash & write turns via DummyLlmServer",
    async () => {
      const rootTmp = await fs.mkdtemp("/tmp/herdr-pi-ci-");
      const agentDir = path.join(rootTmp, "agent");
      const workDir = path.join(rootTmp, "workspace");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.mkdir(workDir, { recursive: true });

      const dummy = new DummyLlmServer({ workDir });
      await dummy.start();

      await fs.writeFile(
        path.join(agentDir, "models.json"),
        JSON.stringify(dummy.piModelsConfig("anthropic-messages"), null, 2),
        "utf8",
      );

      const driver = new IsolatedPtyDriver({
        argv: ["pi", "--offline", "--no-session", "--provider", "dummy", "--model", "dummy-model"],
        cwd: workDir,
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
        await dummy.stop();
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

      // 3. Open /model selector and verify model list extraction (including dummy provider)
      await driver.sendText("/model");
      const models = await driver.waitFor(
        ({ state, text }) =>
          state.stable &&
          text.includes("[dummy]") &&
          state.interaction.kind === "choice",
        15_000,
        "Pi /model arrow selector",
      );
      console.log("\n[PI 03-model]\n" + dumpNonEmpty(models.grid));
      expect(models.state.interaction.kind).toBe("choice");
      if (models.state.interaction.kind === "choice") {
        expect(models.state.interaction.options.length).toBeGreaterThanOrEqual(2);
      }

      await driver.sendKeys(["esc"]);
      await driver.waitFor(
        ({ state }) => state.stable && state.interaction.kind === "text_input",
        10_000,
        "Pi post-model Esc idle editor",
      );

      // 4. Execute a real bash tool turn through DummyLlmServer
      await driver.sendText("TRIGGER_BASH");
      const afterBash = await driver.waitFor(
        ({ text, state }) =>
          text.includes("DUMMY_TOOL_COMPLETED") &&
          state.interaction.kind === "text_input" &&
          state.stable,
        20_000,
        "Pi post-Bash idle",
      );
      console.log("\n[PI 04-post-bash]\n" + dumpNonEmpty(afterBash.grid));
      const bashMarkerExists = await fs
        .stat(path.join(workDir, "herdr-ci-bash.ok"))
        .then(() => true)
        .catch(() => false);
      expect(bashMarkerExists).toBe(true);

      // 5. Execute a real write tool turn through DummyLlmServer
      await driver.sendText("TRIGGER_WRITE");
      await driver.waitFor(
        ({ text, state }) =>
          text.includes("ci-write-test.txt") &&
          state.interaction.kind === "text_input" &&
          state.stable,
        20_000,
        "Pi post-Write idle",
      );
      const written = await fs.readFile(path.join(workDir, "ci-write-test.txt"), "utf8");
      expect(written).toContain("written-by-real-pi-ci");

      expect(dummy.requests.length).toBeGreaterThanOrEqual(4);
    },
    90_000,
  );
});
