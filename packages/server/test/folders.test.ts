import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FolderBrowseError, browseFolders } from "../src/fs/folders.js";

describe("read-only folder browser (/api/folders)", () => {
  it("lists subfolders, detects git repos, and respects hidden filter", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-folders-test-"));
    try {
      await fs.mkdir(path.join(root, "alpha-repo", ".git"), { recursive: true });
      await fs.mkdir(path.join(root, "beta-dir"));
      await fs.mkdir(path.join(root, ".secret-dir"));
      await fs.writeFile(path.join(root, "plain-file.txt"), "hello", "utf8");

      const visible = await browseFolders(root);
      expect(visible.path).toBe(path.resolve(root));
      expect(visible.isGitRepo).toBe(false);
      expect(visible.folders.map((f) => [f.name, f.isGitRepo])).toEqual([
        ["alpha-repo", true],
        ["beta-dir", false],
      ]);

      const withHidden = await browseFolders(root, { showHidden: true });
      expect(withHidden.folders.map((f) => f.name)).toContain(".secret-dir");

      const insideGit = await browseFolders(path.join(root, "alpha-repo"));
      expect(insideGit.isGitRepo).toBe(true);
      expect(insideGit.parent).toBe(path.resolve(root));

      await expect(browseFolders("relative/path")).rejects.toBeInstanceOf(FolderBrowseError);
      await expect(browseFolders(path.join(root, "plain-file.txt"))).rejects.toMatchObject({
        status: 400,
      });
      await expect(browseFolders(path.join(root, "does-not-exist"))).rejects.toMatchObject({
        status: 404,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
