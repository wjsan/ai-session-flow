import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseRemoteUrl } from "./issue-ref.js";

export interface GitInfo {
  root: string;
  branch?: string;
  owner?: string;
  repo?: string;
}

/**
 * Repository, branch and origin of a path, read straight from the .git folder:
 * hooks run at every tool call, and spawning git each time is too slow.
 */
export function gitInfo(path: string): GitInfo | undefined {
  let dir = resolve(path);
  try {
    if (!statSync(dir).isDirectory()) dir = dirname(dir);
  } catch {
    dir = dirname(dir); // a file that does not exist yet (Write of a new file)
  }
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) return readGit(dir, dotGit);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readGit(root: string, dotGit: string): GitInfo {
  let gitDir = dotGit;
  let commonDir = dotGit;
  try {
    if (statSync(dotGit).isFile()) {
      // worktree or submodule: "gitdir: <path>"
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m) gitDir = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim());
      const common = join(gitDir, "commondir");
      commonDir = existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir;
    }
  } catch {
    return { root };
  }
  const info: GitInfo = { root };
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (m) info.branch = m[1];
  } catch {
    // no HEAD
  }
  try {
    const config = readFileSync(join(commonDir, "config"), "utf8");
    const url = originUrl(config);
    const remote = url ? parseRemoteUrl(url) : undefined;
    if (remote) Object.assign(info, remote);
  } catch {
    // no config
  }
  return info;
}

export function originUrl(config: string): string | undefined {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/.test(section[1].trim());
      continue;
    }
    if (inOrigin) {
      const m = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
      if (m) return m[1];
    }
  }
  return undefined;
}
