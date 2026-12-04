/**
 * Linking a pull request to the bound issue (`link.pull_request`). Pure: the hook queues the
 * request and the flusher does the GitHub calls; these functions decide what to write.
 */
import { DEFAULT_REVIEW_PATTERNS, maskQuoted } from "./classify.js";
import { formatRef, type IssueRef } from "./issue-ref.js";

export type LinkMode = "off" | "refs" | "closes";
export const LINK_MODES: readonly LinkMode[] = ["off", "refs", "closes"];

/** A pull request queued for linking (`IssueState.linkPrs`). */
export interface LinkRequest {
  /** The URL `gh pr create` printed. */
  url?: string;
  /** owner/repo and branch the command ran on: the fallback when there is no URL. */
  repo?: string;
  branch?: string;
  at: string;
}

/** What makes two requests the same pull request: the URL, else the repository and branch. */
export function linkKey(r: Pick<LinkRequest, "url" | "repo" | "branch">): string {
  return r.url ?? `${r.repo ?? ""}@${r.branch ?? ""}`;
}

/**
 * Only the built-in command links (D3): a custom `classify.review` pattern moves the stage,
 * but nothing says it opens a GitHub pull request. Tested with the same flags as the review
 * patterns, on the command with quoted strings masked: `git commit -m "… gh pr create …"`
 * opens nothing.
 */
export function createsPullRequest(command: string, shell: "posix" | "powershell" = "posix"): boolean {
  const masked = maskQuoted(command, shell);
  return DEFAULT_REVIEW_PATTERNS.some((p) => new RegExp(p, "i").test(masked));
}

/** A branch fallback candidate: its head repository (null when the fork was deleted). */
export interface PullRequestCandidate {
  headRepository: { nameWithOwner: string } | null;
}

/**
 * The branch fallback's pick among a repository's open pull requests with that head branch
 * (newest first): the newest whose head is in the repository the command ran in, so a fork's
 * pull request from a branch with the same name (`patch-1`) is never edited.
 */
export function pickPullRequest<T extends PullRequestCandidate>(nodes: readonly T[], headRepo: string): T | undefined {
  return nodes.find((n) => n.headRepository?.nameWithOwner.toLowerCase() === headRepo.toLowerCase());
}

/** Text a shell tool printed, from the PostToolUse `tool_response` (an object with stdout, or a string). */
export function toolStdout(response: unknown): string | undefined {
  if (typeof response === "string") return response;
  if (response && typeof response === "object") {
    const out = (response as Record<string, unknown>).stdout ?? (response as Record<string, unknown>).output;
    if (typeof out === "string") return out;
  }
  return undefined;
}

/** The last pull request URL in a text: `gh pr create` prints it at the end, after any warning. */
export function pullRequestUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const all = [...text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)];
  return all.at(-1)?.[0];
}

export function parsePullRequestUrl(url: string): IssueRef | undefined {
  const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when a pull request body already refers to the issue in a form GitHub links:
 * `owner/repo#N` or the issue URL from anywhere, `#N` and `GH-N` only from the issue's own
 * repository. Closing keywords (`Fixes #N`) need nothing special: they contain one of these forms.
 * HTML comments are ignored (GitHub links nothing in them). Text in code blocks counts; GitHub
 * does not link it, but telling them apart is not worth it.
 */
export function mentionsIssue(body: string | undefined, prRepo: { owner: string; repo: string }, issue: IssueRef): boolean {
  if (!body) return false;
  const text = body.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  const owner = escape(issue.owner);
  const repo = escape(issue.repo);
  const n = issue.number;
  // not part of a longer name or path (`xacme/svc#N`, `foo/acme/svc#N`), not `#N0` or `#Nabc`
  if (new RegExp(`(?<![\\w./-])${owner}/${repo}#${n}(?!\\w)`, "i").test(text)) return true;
  // github.com itself, not `notgithub.com`
  if (new RegExp(`(?<![\\w.-])github\\.com/${owner}/${repo}/issues/${n}(?!\\w)`, "i").test(text)) return true;
  const sameRepo = prRepo.owner.toLowerCase() === issue.owner.toLowerCase() && prRepo.repo.toLowerCase() === issue.repo.toLowerCase();
  if (!sameRepo) return false;
  // `#N` not part of `other/repo#N`, `x#N`, `##N` or the entity `&#N;`; `GH-N` as GitHub writes it
  return new RegExp(`(?<![\\w/#.&-])#${n}(?!\\w)`).test(text) || new RegExp(`(?<![\\w./-])GH-${n}(?!\\w)`).test(text);
}

export function linkLine(mode: Exclude<LinkMode, "off">, issue: IssueRef): string {
  return `${mode === "closes" ? "Closes" : "Refs"} ${formatRef(issue)}`;
}

/** The fence still open at the end of a Markdown text (e.g. "```"), or undefined. */
export function openFence(text: string): string | undefined {
  let open: { char: string; length: number } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    const char = m[1][0];
    if (!open) {
      if (char === "`" && m[2].includes("`")) continue; // not a fence: an info string cannot hold a backtick
      open = { char, length: m[1].length };
    } else if (char === open.char && m[1].length >= open.length && !m[2].trim()) {
      open = undefined;
    }
  }
  return open && open.char.repeat(open.length);
}

/**
 * The new body (D6: a blank line, then the line), or undefined when nothing must change.
 * Keeps the body's line endings (CRLF stays CRLF) and its last line as is (only trailing line
 * breaks go), and closes a code block left open so the line is not hidden in it.
 */
export function linkedBody(mode: LinkMode, body: string | undefined, prRepo: { owner: string; repo: string }, issue: IssueRef): string | undefined {
  if (mode === "off" || mentionsIssue(body, prRepo, issue)) return undefined;
  const line = linkLine(mode, issue);
  const text = (body ?? "").replace(/(?:\r?\n[ \t]*)+$/, "");
  if (!text.trim()) return line;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const fence = openFence(text);
  return `${text}${eol}${fence ? `${fence}${eol}` : ""}${eol}${line}`;
}
