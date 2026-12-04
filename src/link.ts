/**
 * Linking a pull request to the bound issue (`link.pull_request`). Pure: the hook queues the
 * request and the flusher does the GitHub calls; these functions decide what to write.
 */
import { formatRef, type IssueRef } from "./issue-ref.js";

export type LinkMode = "off" | "refs" | "closes";
export const LINK_MODES: readonly LinkMode[] = ["off", "refs", "closes"];

/**
 * Only the built-in command links (D3): a custom `classify.review` pattern moves the stage,
 * but nothing says it opens a GitHub pull request.
 */
export function createsPullRequest(command: string): boolean {
  return /\bgh\s+pr\s+create\b/i.test(command);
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
 * `owner/repo#N` or the issue URL from anywhere, `#N` only from the issue's own repository.
 * Closing keywords (`Fixes #N`) need nothing special: they contain one of these forms.
 * Text in code blocks counts too; GitHub does not link it, but telling them apart is not worth it.
 */
export function mentionsIssue(body: string | undefined, prRepo: { owner: string; repo: string }, issue: IssueRef): boolean {
  if (!body) return false;
  const owner = escape(issue.owner);
  const repo = escape(issue.repo);
  const n = issue.number;
  if (new RegExp(`(?<![\\w.-])${owner}/${repo}#${n}(?!\\d)`, "i").test(body)) return true;
  if (new RegExp(`github\\.com/${owner}/${repo}/issues/${n}(?!\\d)`, "i").test(body)) return true;
  const sameRepo = prRepo.owner.toLowerCase() === issue.owner.toLowerCase() && prRepo.repo.toLowerCase() === issue.repo.toLowerCase();
  // `#N` not part of `other/repo#N`, `x#N` or `##N`
  return sameRepo && new RegExp(`(?<![\\w/#.-])#${n}(?!\\d)`).test(body);
}

export function linkLine(mode: Exclude<LinkMode, "off">, issue: IssueRef): string {
  return `${mode === "closes" ? "Closes" : "Refs"} ${formatRef(issue)}`;
}

/** The new body (D6: a blank line, then the line), or undefined when nothing must change. */
export function linkedBody(mode: LinkMode, body: string | undefined, prRepo: { owner: string; repo: string }, issue: IssueRef): string | undefined {
  if (mode === "off" || mentionsIssue(body, prRepo, issue)) return undefined;
  const line = linkLine(mode, issue);
  const text = (body ?? "").trimEnd();
  return text ? `${text}\n\n${line}` : line;
}
