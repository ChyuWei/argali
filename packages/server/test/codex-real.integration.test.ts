import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCodexJsonl } from "@argali/parsers";
import { DummyLlmServer } from "./helpers/dummyLlm.js";
import { IsolatedPtyDriver, dumpNonEmpty } from "./helpers/ptyDriver.js";

const ENABLED = process.env.RUN_CODEX_CI === "1";

/**
 * Real OpenAI Codex CLI (@openai/codex) TUI & rollout JSONL integration test
 * powered by the unified local DummyLlmServer (OpenAI Responses API).
 *
 * Runs completely offline inside an isolated temp CODEX_HOME with zero API cost.
 * Run via: npm run test:codex-ci
 */
describe.skipIf(!ENABLED)("real Codex CLI TUI parser CI suite (Dummy LLM Provider)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it(
    "parses and completes real Codex startup, command approval, request_user_input, and rollout JSONL",
    async () => {
      const rootTmp = await fs.mkdtemp("/tmp/herdr-codex-ci-");
      const codexHome = path.join(rootTmp, "codex-home");
      const workDir = path.join(rootTmp, "workspace");
      await fs.mkdir(codexHome, { recursive: true });
      await fs.mkdir(workDir, { recursive: true });

      const dummy = new DummyLlmServer({ workDir });
      await dummy.start();

      await fs.writeFile(
        path.join(codexHome, "config.toml"),
        dummy.codexConfigToml({
          model: "gpt-5.4",
          approvalPolicy: "on-request",
          sandboxMode: "workspace-write",
        }),
        "utf8",
      );

      const driver = new IsolatedPtyDriver({
        argv: ["codex", "--no-alt-screen", "-C", workDir],
        cwd: workDir,
        cols: 200,
        rows: 120,
        settleMs: 600,
        env: {
          HOME: rootTmp,
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: "sk-dummy-codex-ci-key",
        },
      });

      cleanups.push(async () => {
        await driver.stop();
        await dummy.stop();
        await fs.rm(rootTmp, { recursive: true, force: true });
      });

      driver.start();

      // 1. Wait for Codex idle prompt (handle any first-run choice dialog if shown)
      let guard = 0;
      while (guard < 4) {
        guard++;
        const cur = await driver.waitFor(
          ({ state }) =>
            state.stable &&
            (state.interaction.kind === "text_input" || state.interaction.kind === "choice"),
          20_000,
          `Codex boot settle #${guard}`,
        );
        console.log(`\n[CODEX boot #${guard}] cli=${cur.state.cliHint} kind=${cur.state.interaction.kind}\n` + dumpNonEmpty(cur.grid));
        if (cur.state.interaction.kind === "text_input") break;
        if (cur.state.interaction.kind === "choice") {
          const idx = Math.max(
            0,
            cur.state.interaction.options.findIndex((o) => /yes|trust|allow|continue/i.test(o.label)),
          );
          await selectChoice(driver, cur.state.interaction.activeIndex, idx);
          await new Promise((r) => setTimeout(r, 700));
        }
      }

      const idle = await driver.waitFor(
        ({ state }) =>
          state.stable &&
          state.cliHint === "codex" &&
          state.interaction.kind === "text_input",
        20_000,
        "Codex idle prompt",
      );
      expect(idle.state.cliHint).toBe("codex");
      expect(idle.state.interaction.kind).toBe("text_input");

      // 2. Trigger real Codex escalated exec_command approval prompt
      await driver.sendText("TRIGGER_BASH");
      const bashPrompt = await driver.waitFor(
        ({ text, state }) =>
          text.includes("HERDR_CI_BASH_OK") &&
          state.interaction.kind === "choice" &&
          state.stable,
        25_000,
        "Codex command approval choice prompt (settled)",
      );
      console.log("\n[CODEX 02-bash-approval]\n" + dumpNonEmpty(bashPrompt.grid));
      expect(bashPrompt.state.interaction.kind).toBe("choice");
      if (bashPrompt.state.interaction.kind === "choice") {
        expect(bashPrompt.state.interaction.options.length).toBeGreaterThanOrEqual(2);
        const yesIdx = Math.max(
          0,
          bashPrompt.state.interaction.options.findIndex((o) => /^yes\b/i.test(o.label)),
        );
        await selectChoice(driver, bashPrompt.state.interaction.activeIndex, yesIdx);
      }

      await driver.waitFor(
        ({ text, state }) =>
          text.includes("DUMMY_TOOL_COMPLETED") &&
          state.interaction.kind === "text_input" &&
          state.stable,
        25_000,
        "Codex post-Bash idle",
      );
      const bashMarkerExists = await fs
        .stat(path.join(workDir, "herdr-ci-bash.ok"))
        .then(() => true)
        .catch(() => false);
      expect(bashMarkerExists).toBe(true);

      // 3. Switch to Plan mode (Shift+Tab) where Codex enables request_user_input,
      // then trigger real multi-choice question prompt!
      await driver.sendKeys(["shift+tab"]);
      await driver.waitFor(
        ({ text, state }) =>
          /plan\s+mode/i.test(text) &&
          state.interaction.kind === "text_input" &&
          state.stable,
        10_000,
        "Codex Plan mode enabled",
      );

      await driver.sendText("TRIGGER_ASK");
      const askPrompt = await driver.waitFor(
        ({ text, state }) =>
          text.includes("Tailscale WS") &&
          state.interaction.kind === "choice" &&
          state.stable,
        25_000,
        "Codex request_user_input prompt (settled)",
      );
      console.log("\n[CODEX 03-ask]\n" + dumpNonEmpty(askPrompt.grid));
      expect(askPrompt.state.interaction.kind).toBe("choice");
      if (askPrompt.state.interaction.kind === "choice") {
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
        25_000,
        "Codex post-Ask idle",
      );

      // 4. Verify Codex wrote a real rollout JSONL file and our parser reads it cleanly
      const rolloutPath = await findRolloutFile(path.join(codexHome, "sessions"));
      expect(rolloutPath).toBeTruthy();
      if (rolloutPath) {
        const raw = await fs.readFile(rolloutPath, "utf8");
        const parsed = parseCodexJsonl(raw);
        expect(parsed.entries.some((e) => e.kind === "user" && e.text.includes("TRIGGER_BASH"))).toBe(true);
        expect(parsed.entries.some((e) => e.kind === "assistant" && e.text.includes("DUMMY_TOOL_COMPLETED"))).toBe(true);
      }

      expect(dummy.requests.every((r) => r.protocol === "openai-responses")).toBe(true);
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

async function findRolloutFile(dir: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = await findRolloutFile(full);
      if (hit) return hit;
    } else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
      return full;
    }
  }
  return null;
}
