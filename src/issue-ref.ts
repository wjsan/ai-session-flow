import { execFileSync } from "node:child_process";

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

export function formatRef(ref: IssueRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}

/** Owner/repo of the `origin` remote of the git repository at cwd, if any. */
export function currentRepo(cwd = process.cwd()): { owner: string; repo: string } | undefined {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return parseRemoteUrl(url);
  } catch {
    return undefined;
  }
}

export function parseRemoteUrl(url: string): { owner: string; repo: string } | undefined {
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : undefined;
}

/**
 * Accepts `owner/repo#12`, `repo#12` (owner from the current repo), `#12`, `12`
 * and issue URLs.
 */
export function parseIssueRef(text: string, here?: { owner: string; repo: string }): IssueRef {
  const value = text.trim();
  let m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(value);
  if (m) return { owner: m[1], repo: m[2], number: Number(m[3]) };
  m = /^([^/#\s]+)\/([^/#\s]+)#(\d+)$/.exec(value);
  if (m) return { owner: m[1], repo: m[2], number: Number(m[3]) };
  m = /^([^/#\s]+)#(\d+)$/.exec(value);
  if (m) {
    if (!here) throw new Error(`"${value}": cannot tell the owner outside a GitHub repository; use owner/repo#N.`);
    return { owner: here.owner, repo: m[1], number: Number(m[2]) };
  }
  m = /^#?(\d+)$/.exec(value);
  if (m) {
    if (!here) throw new Error(`"${value}": not inside a GitHub repository; use owner/repo#N.`);
    return { owner: here.owner, repo: here.repo, number: Number(m[1]) };
  }
  throw new Error(`"${value}" is not an issue reference (owner/repo#N, #N or an issue URL).`);
}

/** Issue number from a branch name, using the configured pattern (first capture group). */
export function issueFromBranch(branch: string, pattern: string): number | undefined {
  const m = new RegExp(pattern).exec(branch);
  return m?.[1] ? Number(m[1]) : undefined;
}
