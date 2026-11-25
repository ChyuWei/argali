import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DummyAnthropicServer } from "./helpers/dummyAnthropic.js";
import { IsolatedPtyDriver, dumpNonEmpty } from "./helpers/ptyDriver.js";

const ENABLED = process.env.RUN_CLAUDE_CI === "1";
const CAPTURE_DIR = path.resolve(process.cwd(), "../../fixtures/claude-ci");

/**
 * Real Claude Code CI Integration Suite powered by DummyAnthropicServer.
 *
 * Runs the REAL `claude` binary inside a fixed 120x40 PTY with a completely isolated
 * temp HOME / CLAUDE_CONFIG_DIR and a deterministic local Anthropic SSE server.
 * Zero API cost, zero host config mutation, 100% deterministic approval prompts.
 *
 * Run via: RUN_CLAUDE_CI=1 npm -w @herdr-lens/server run test -- test/claude-real.integration.test.ts
 */
describe.skipIf(!ENABLED)("real Claude Code TUI parser CI suite (Dummy Anthropic Provider)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it(
    "parses and completes real Claude Code startup, Bash approval, Write approval, and AskUserQuestion prompts",
    async () => {
      const rootTmp = await fs.mkdtemp("/tmp/herdr-claude-ci-");
      const fakeHome = path.join(rootTmp, "home");
      const fakeConfigDir = path.join(fakeHome, ".claude");
      const workDir = path.join(rootTmp, "workspace");
      await fs.mkdir(fakeConfigDir, { recursive: true });
      await fs.mkdir(workDir, { recursive: true });

      // Pre-seed isolated onboarding config in temp HOME so Claude opens directly in workspace
      // (never touches host ~/.claude or ~/.claude.json).
      const onboardingJson = JSON.stringify(
        {
          numStartups: 1,
          hasCompletedOnboarding: true,
          theme: "dark",
          projects: {
            [workDir]: {
              allowedTools: [],
              hasTrustDialogAccepted: true,
              hasCompletedProjectOnboarding: true,
            },
          },
        },
        null,
        2,
      );
      await fs.writeFile(path.join(fakeHome, ".claude.json"), onboardingJson, "utf8");
      await fs.writeFile(path.join(fakeConfigDir, ".claude.json"), onboardingJson, "utf8");

      const dummy = new DummyAnthropicServer({ workDir });
      const baseUrl = await dummy.start();

      const driver = new IsolatedPtyDriver({
        argv: ["claude", "--model", "claude-sonnet-4-6", "--permission-mode", "default"],
        cwd: workDir,
        cols: 200,
        rows: 120,
        settleMs: 600,
        env: {
          HOME: fakeHome,
          CLAUDE_CONFIG_DIR: fakeConfigDir,
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: "sk-ant-api03-dummy-ci-key",
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
        },
      });

      cleanups.push(async () => {
        await driver.stop();
        await dummy.stop();
        await fs.rm(rootTmp, { recursive: true, force: true });
      });

      driver.start();

      // Step 1: Wait until Claude Code settles on either a first-run dialog or idle prompt.
      const boot = await driver.waitFor(
        ({ state }) =>
          state.stable &&
          (state.interaction.kind === "text_input" || state.interaction.kind === "choice"),
        25_000,
        "Claude Code boot screen (settled)",
      );
      await driver.saveCapture(
        path.join(CAPTURE_DIR, "01-boot.json"),
        "claude-boot",
        boot.grid,
        boot.state.interaction,
      );
      console.log("\n[CI 01-boot] modes=" + JSON.stringify(driver.getModes()) + "\n" + dumpNonEmpty(boot.grid));

      // Handle any first-run choice dialogs (Trust Folder / Theme / API key confirm)
      // using our own parser's extracted options!
      let guard = 0;
      while (guard < 6) {
        guard++;
        const cur = await driver.waitFor(
          ({ state }) =>
            state.stable &&
            (state.interaction.kind === "text_input" || state.interaction.kind === "choice"),
          15_000,
          `boot dialog #${guard} settle`,
        );
        if (cur.state.interaction.kind === "text_input") break;
        if (cur.state.interaction.kind === "choice") {
          const choice = cur.state.interaction;
          console.log(
            `[CI boot-choice #${guard}] modes=${JSON.stringify(driver.getModes())} rule=${choice.ruleId} active=${choice.activeIndex} opts=${choice.options
              .map((o) => `${o.index}:${o.label}`)
              .join(" | ")}`,
          );
          let targetIdx = choice.options.findIndex((o) =>
            /yes|trust|allow|continue|dark/i.test(o.label),
          );
          if (targetIdx === -1) targetIdx = 0;
          await selectChoice(driver, choice.activeIndex, targetIdx);
          await new Promise((r) => setTimeout(r, 800));
        }
      }

      const idle = await driver.waitFor(
        ({ state }) => state.interaction.kind === "text_input",
        20_000,
        "Claude Code idle prompt",
      );
      await driver.saveCapture(
        path.join(CAPTURE_DIR, "02-idle.json"),
        "claude-idle",
        idle.grid,
        idle.state.interaction,
      );
      console.log("\n[CI 02-idle]\n" + dumpNonEmpty(idle.grid));
      expect(idle.state.interaction.kind).toBe("text_input");

      // Step 2: Trigger real Bash tool approval prompt (wait until screen settles so Claude's
      // anti-accidental-approval grace period has elapsed!)
      await driver.sendText("TRIGGER_BASH");
      const bashPrompt = await driver.waitFor(
        ({ text, state }) =>
          text.includes("HERDR_CI_BASH_OK") &&
          state.interaction.kind === "choice" &&
          state.stable,
        25_000,
        "Claude Code Bash permission choice prompt (settled)",
      );
      await driver.saveCapture(
        path.join(CAPTURE_DIR, "03-bash-approval.json"),
        "claude-bash-approval",
        bashPrompt.grid,
        bashPrompt.state.interaction,
      );
      console.log("\n[CI 03-bash-approval]\n" + dumpNonEmpty(bashPrompt.grid));
      expect(bashPrompt.state.interaction.kind).toBe("choice");
      if (bashPrompt.state.interaction.kind === "choice") {
        expect(bashPrompt.state.interaction.options.length).toBeGreaterThanOrEqual(2);
        // Approve option 0 ("Yes") via arrow/enter navigation
        await selectChoice(driver, bashPrompt.state.interaction.activeIndex, 0);
      }

      // Wait for command execution & turn completion back to idle
      await driver.waitFor(
        ({ text, state }) =>
          text.includes("DUMMY_TOOL_COMPLETED") &&
          state.interaction.kind === "text_input" &&
          state.stable,
        20_000,
        "Claude Code post-Bash idle",
      );
      const bashMarkerExists = await fs
        .stat(path.join(workDir, "herdr-ci-bash.ok"))
        .then(() => true)
        .catch(() => false);
      expect(bashMarkerExists).toBe(true);

      // Step 3: Trigger real Write tool approval prompt
      await driver.sendText("TRIGGER_WRITE");
      const writePrompt = await driver.waitFor(
        ({ text, state }) =>
          text.includes("ci-write-test.txt") &&
          state.interaction.kind === "choice" &&
          state.stable,
        25_000,
        "Claude Code Write permission choice prompt (settled)",
      );
      await driver.saveCapture(
        path.join(CAPTURE_DIR, "04-write-approval.json"),
        "claude-write-approval",
        writePrompt.grid,
        writePrompt.state.interaction,
      );
      console.log("\n[CI 04-write-approval]\n" + dumpNonEmpty(writePrompt.grid));
      expect(writePrompt.state.interaction.kind).toBe("choice");
      if (writePrompt.state.interaction.kind === "choice") {
        await selectChoice(driver, writePrompt.state.interaction.activeIndex, 0);
      }

      // Verify the real Claude Code process actually wrote the file after our parsed approval!
      await driver.waitFor(
        ({ state }) => state.interaction.kind === "text_input" && state.stable,
        20_000,
        "Claude Code post-Write idle",
      );
      const written = await fs.readFile(path.join(workDir, "ci-write-test.txt"), "utf8");
      expect(written).toContain("written-by-real-claude-ci");

      // Step 4: Trigger real AskUserQuestion multi-choice TUI
      await driver.sendText("TRIGGER_ASK");
      const askPrompt = await driver.waitFor(
        ({ text, state }) =>
          text.includes("Tailscale WS") &&
          state.interaction.kind === "choice" &&
          state.stable,
        25_000,
        "Claude Code AskUserQuestion prompt (settled)",
      );
      await driver.saveCapture(
        path.join(CAPTURE_DIR, "05-ask-question.json"),
        "claude-ask-question",
        askPrompt.grid,
        askPrompt.state.interaction,
      );
      console.log("\n[CI 05-ask-question]\n" + dumpNonEmpty(askPrompt.grid));
      expect(askPrompt.state.interaction.kind).toBe("choice");
      if (askPrompt.state.interaction.kind === "choice") {
        const tailscaleOpt = askPrompt.state.interaction.options.find((o) =>
          o.label.includes("Tailscale"),
        );
        expect(tailscaleOpt).toBeDefined();
        expect(tailscaleOpt?.description).toContain("WebSocket");
        const lanIdx = askPrompt.state.interaction.options.findIndex((o) =>
          o.label.includes("LAN mDNS"),
        );
        expect(lanIdx).toBeGreaterThanOrEqual(0);
        await selectChoice(driver, askPrompt.state.interaction.activeIndex, lanIdx);
      }
      await driver.waitFor(
        ({ text, state }) =>
          text.includes("DUMMY_TOOL_COMPLETED") &&
          state.interaction.kind === "text_input" &&
          state.stable,
        20_000,
        "Claude Code post-AskUserQuestion idle",
      );
    },
    120_000,
  );
});

async function selectChoice(
  driver: IsolatedPtyDriver,
  activeIndex: number,
  targetIndex: number,
): Promise<void> {
  const delta = targetIndex - activeIndex;
  const keys: string[] = [];
  if (delta > 0) {
    for (let i = 0; i < delta; i++) keys.push("down");
  } else if (delta < 0) {
    for (let i = 0; i < -delta; i++) keys.push("up");
  }
  keys.push("enter");
  await driver.sendKeys(keys);
}
