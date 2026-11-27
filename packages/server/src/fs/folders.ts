import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FolderBrowseResult, FolderEntry } from "@argali/protocol";

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

export class FolderBrowseError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Strictly read-only directory browser for picking a working directory (`cwd`)
 * from mobile/desktop clients when spawning a new terminal.
 */
export async function browseFolders(
  rawPath?: string,
  options: { showHidden?: boolean; defaultDir?: string } = {},
): Promise<FolderBrowseResult> {
  const home = os.homedir();
  const showHidden = options.showHidden === true;

  let target = (rawPath ?? "").trim();
  if (!target) {
    target = options.defaultDir || home;
  } else if (target === "~") {
    target = home;
  } else if (target.startsWith("~/")) {
    target = path.join(home, target.slice(2));
  }

  if (!path.isAbsolute(target)) {
    throw new FolderBrowseError(400, "Path must be absolute or start with ~");
  }

  const resolved = path.resolve(target);

  let st;
  try {
    st = await fs.stat(resolved);
  } catch {
    throw new FolderBrowseError(404, `Directory not found: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new FolderBrowseError(400, `Path is not a directory: ${resolved}`);
  }

  const dirents = await fs.readdir(resolved, { withFileTypes: true });
  const folders: FolderEntry[] = [];

  for (const d of dirents) {
    const hidden = d.name.startsWith(".");
    if (hidden && !showHidden) continue;

    let isDir = d.isDirectory();
    const full = path.join(resolved, d.name);
    if (!isDir && d.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(full)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const isGitRepo = await hasGitMarker(full);
    folders.push({
      name: d.name,
      path: full,
      isGitRepo,
      hidden,
    });
  }

  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parentDir = path.dirname(resolved);
  const parent = parentDir !== resolved ? parentDir : null;
  const isGitRepo = await hasGitMarker(resolved);

  return {
    path: resolved,
    home,
    parent,
    isGitRepo,
    folders,
  };
}
