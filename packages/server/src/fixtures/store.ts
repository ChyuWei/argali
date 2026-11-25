import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { CapturedFixture } from "@herdr-lens/protocol";

export class FixtureStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async save(fixture: Omit<CapturedFixture, "id">): Promise<CapturedFixture> {
    await fs.mkdir(this.dir, { recursive: true });
    const stamp = new Date(fixture.capturedAtMs).toISOString().replace(/[:.]/g, "-");
    const safeLabel = fixture.label
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    const suffix = crypto.randomBytes(3).toString("hex");
    const id = `${stamp}_${fixture.cliHint}_${safeLabel || "frame"}_${suffix}`;
    const full: CapturedFixture = { id, ...fixture };
    const filePath = path.join(this.dir, `${id}.json`);
    await fs.writeFile(filePath, JSON.stringify(full, null, 2), "utf8");
    return full;
  }

  async list(): Promise<
    Array<{
      id: string;
      label: string;
      cliHint: string;
      kind: string;
      ruleId: string;
      capturedAtMs: number;
    }>
  > {
    try {
      const entries = await fs.readdir(this.dir);
      const out: Array<{
        id: string;
        label: string;
        cliHint: string;
        kind: string;
        ruleId: string;
        capturedAtMs: number;
      }> = [];
      for (const name of entries.sort().reverse()) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = await fs.readFile(path.join(this.dir, name), "utf8");
          const parsed = JSON.parse(raw) as CapturedFixture;
          out.push({
            id: parsed.id,
            label: parsed.label,
            cliHint: parsed.cliHint,
            kind: parsed.extracted.kind,
            ruleId: parsed.extracted.ruleId,
            capturedAtMs: parsed.capturedAtMs,
          });
        } catch {
          // skip unreadable fixture
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async get(id: string): Promise<CapturedFixture | null> {
    const safeId = path.basename(id);
    try {
      const raw = await fs.readFile(path.join(this.dir, `${safeId}.json`), "utf8");
      return JSON.parse(raw) as CapturedFixture;
    } catch {
      return null;
    }
  }
}
