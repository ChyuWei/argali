import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitDiffSnapshot, GitFileStat } from "@herdr-lens/protocol";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/**
 * Side-channel deterministic Git diff reader for a terminal's working directory.
 * Never parses diff characters from terminal output.
 */
export async function readGitDiffSnapshot(cwd: string): Promise<GitDiffSnapshot> {
  const capturedAtMs = Date.now();
  const top = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!top.ok || top.stdout.trim() !== "true") {
    return { isGitRepo: false, files: [], diff: "", capturedAtMs };
  }

  const [branchRes, statusRes, numstatRes, diffRes] = await Promise.all([
    runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(cwd, ["status", "--porcelain=v1"]),
    runGit(cwd, ["diff", "--numstat"]),
    runGit(cwd, ["diff", "--no-color"]),
  ]);

  const statMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    statMap.set(parts[2], { additions, deletions });
  }

  const files: GitFileStat[] = [];
  for (const line of statusRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2).trim() || "M";
    const filePath = line.slice(3).trim();
    const counts = statMap.get(filePath) ?? { additions: 0, deletions: 0 };
    files.push({
      path: filePath,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
    });
  }

  return {
    isGitRepo: true,
    branch: branchRes.stdout.trim() || undefined,
    files,
    diff: diffRes.stdout.slice(0, 250_000),
    capturedAtMs,
  };
}
