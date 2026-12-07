/**
 * Local changes to a session. No network: hooks call these and return in
 * milliseconds; the flusher sends the result to GitHub (spec §10).
 */
import type { Config } from "./config.js";
import type { ToolEffect } from "./classify.js";
import type { GitInfo } from "./git.js";
import { formatRef, issueFromBranch } from "./issue-ref.js";
import { createsPullRequest, linkKey, pullRequestUrl, type LinkRequest } from "./link.js";
import { endStage, enterStage, stageOrder, type Attention, type ProgressStage } from "./stages.js";
import type { IssueState, SessionState } from "./state.js";

export function touch(s: SessionState, now: Date): void {
  s.lastActivity = now.toISOString();
  s.version += 1;
}

export function setAttention(s: SessionState, value: Attention, now: Date, immediate = false): void {
  if (s.attention !== value) {
    s.attention = value;
    s.attentionChangedAt = now.toISOString();
  }
  if (immediate) s.attentionImmediate = true;
  touch(s, now);
}

/**
 * `ai-session-flow attention <value>`: written at once. `paused` sets the session's paused flag
 * (it survives tool use and ends of turn); any other value clears it.
 */
export function setExplicitAttention(s: SessionState, value: Attention, now: Date): void {
  s.paused = value === "paused";
  setAttention(s, value, now, true);
}

/** An issue the session can still write to. */
export function usable(issue: IssueState | undefined): issue is IssueState {
  return !!issue && !issue.lost && issue.max !== "abandoned";
}

/** Queues a bind; the flusher takes the lock. Re-binding an issue already held keeps its stages. */
export function requestBind(s: SessionState, key: string, opts: { force: boolean; comment: boolean }, now: Date): void {
  const current = s.issues[key];
  if (usable(current) && !opts.force) {
    s.focus ??= key;
    touch(s, now);
    return;
  }
  s.issues[key] = {
    max: "planning",
    active: ["planning"],
    bind: opts,
    itemId: current?.itemId,
    issueId: current?.issueId,
  };
  s.focus ??= key;
  // the card gets this turn's request and report when it ends
  queueCard(s, key, {}, now);
}

export function applyStage(s: SessionState, key: string, stage: ProgressStage, now: Date, end = false, names?: Record<string, string>): void {
  const issue = s.issues[key];
  if (!issue) throw new Error(`${key} is not bound to this session.`);
  if (!usable(issue)) throw new Error(`${key} was abandoned or taken over by another session; bind it again to resume.`);
  const from = issue.max;
  const progress = end ? endStage({ max: issue.max as ProgressStage, active: issue.active }, stage) : enterStage({ max: issue.max as ProgressStage, active: issue.active }, stage);
  issue.max = progress.max;
  issue.active = progress.active;
  touch(s, now);
  if (from !== issue.max && !issue.bind) queueCard(s, key, { events: [`${names?.[from] ?? from} → ${names?.[issue.max] ?? issue.max}`] }, now);
}

export function requestRelease(s: SessionState, key: string, now: Date): void {
  const issue = s.issues[key];
  if (!usable(issue)) throw new Error(`${key} is not held by this session.`);
  issue.release = true;
  queueCard(s, key, { events: [`session \`${s.agent}:${s.machine}:${s.id}\` abandoned the issue`] }, now);
  issue.max = "abandoned";
  issue.active = [];
  if (s.focus === key) s.focus = undefined;
  touch(s, now);
}

/**
 * Issue a tool call belongs to (spec §6): the issue of the branch it ran on, then the focus.
 * A branch named after an issue of a repository the Project tracks binds that issue automatically.
 */
export function issueForGit(s: SessionState, config: Config, git: GitInfo | undefined, now: Date): string | undefined {
  if (git?.branch && git.owner && git.repo) {
    const number = issueFromBranch(git.branch, config.branchPattern);
    if (number && tracksRepo(config, git.owner, git.repo)) {
      const key = formatRef({ owner: git.owner, repo: git.repo, number });
      const issue = s.issues[key];
      if (!issue) requestBind(s, key, { force: false, comment: true }, now);
      if (!issue || usable(issue)) {
        s.issues[key].root = git.root;
        return key;
      }
    }
  }
  return s.focus && usable(s.issues[s.focus]) ? s.focus : undefined;
}

export function tracksRepo(config: Config, owner: string, repo: string): boolean {
  if (config.repos) return config.repos.some((r) => r.toLowerCase() === `${owner}/${repo}`.toLowerCase());
  return owner.toLowerCase() === config.project.owner.toLowerCase();
}

/** Stage a tool effect leads to, given how far the issue got. */
export function stageForEffect(issue: IssueState, effect: ToolEffect): ProgressStage | undefined {
  if (effect.kind === "switch") return undefined; // switching to a branch only binds its issue
  if (effect.kind === "edit") return "implementation";
  if (effect.kind === "review") return "review";
  // run: past review, running things is part of review/validation work
  const max = issue.max === "abandoned" ? "planning" : issue.max;
  if (stageOrder(max) >= stageOrder("review")) return undefined;
  const changedCode = stageOrder(max) >= stageOrder("implementation") || issue.active.includes("implementation");
  return changedCode ? "testing" : "experimentation";
}

export function applyEffect(s: SessionState, config: Config, effect: ToolEffect, git: GitInfo | undefined, now: Date): string | undefined {
  // edits outside any git repository (notes, plans, scratch files) are not code changes
  if (effect.kind === "edit" && !git) return undefined;
  const key = issueForGit(s, config, git, now);
  if (!key) return undefined;
  const issue = s.issues[key];
  const stage = stageForEffect(issue, effect);
  if (!stage) return key;
  const before = `${issue.max}|${issue.active.join(",")}`;
  const from = issue.max;
  const progress = enterStage({ max: issue.max as ProgressStage, active: issue.active }, stage);
  issue.max = progress.max;
  issue.active = progress.active;
  if (`${issue.max}|${issue.active.join(",")}` !== before) touch(s, now);
  // the shown stage advanced: the card tells it at the end of the turn
  if (from !== issue.max && !issue.bind) queueCard(s, key, { events: [`${config.stages[from]} → ${config.stages[issue.max]}`] }, now);
  return key;
}

/**
 * After `gh pr create` (only the built-in pattern, D3), queues the pull request to be linked to
 * the issue the review effect went to (D2). No network: the flusher finds the pull request.
 * Each `gh pr create` adds an entry; the same pull request (linkKey) is queued once, the newest wins.
 */
export function queueLink(
  s: SessionState,
  config: Config,
  key: string | undefined,
  command: string,
  stdout: string | undefined,
  git: GitInfo | undefined,
  now: Date,
  shell: "posix" | "powershell" = "posix",
): boolean {
  const issue = key ? s.issues[key] : undefined;
  if (config.link.pullRequest === "off" || !usable(issue) || !createsPullRequest(command, shell)) return false;
  const request: LinkRequest = {
    url: pullRequestUrl(stdout),
    repo: git?.owner && git.repo ? `${git.owner}/${git.repo}` : undefined,
    branch: git?.branch,
    at: now.toISOString(),
  };
  const same = linkKey(request);
  issue.linkPrs = [...(issue.linkPrs ?? []).filter((r) => linkKey(r) !== same), request];
  touch(s, now);
  return true;
}

/**
 * Takes the given link requests out of the session (same pull request and same time) and returns
 * those still there: whoever removes a request links it, so concurrent flushes never link twice
 * and each request gets one attempt (D4). A request queued meanwhile stays.
 */
export function claimLinks(s: SessionState, key: string, requests: readonly LinkRequest[]): LinkRequest[] {
  const issue = s.issues[key];
  if (!issue?.linkPrs?.length) return [];
  const wanted = new Set(requests.map((r) => `${linkKey(r)}|${r.at}`));
  const claimed = issue.linkPrs.filter((r) => wanted.has(`${linkKey(r)}|${r.at}`));
  const rest = issue.linkPrs.filter((r) => !wanted.has(`${linkKey(r)}|${r.at}`));
  issue.linkPrs = rest.length ? rest : undefined;
  return claimed;
}

/** Queues a card update for the flusher. Returns false if the session cannot write to the issue. */
export function queueCard(
  s: SessionState,
  key: string,
  u: { events?: string[]; request?: string; report?: string; notify?: boolean; immediate?: boolean },
  now: Date,
): boolean {
  const issue = s.issues[key];
  if (!issue || issue.lost) return false;
  const card = issue.card ?? { events: [], at: now.toISOString() };
  card.events.push(...(u.events ?? []));
  if (u.request !== undefined) card.request = u.request;
  if (u.report !== undefined) card.report = u.report;
  if (u.notify) card.notify = true;
  if (u.immediate) card.immediate = true;
  card.at = now.toISOString();
  issue.card = card;
  touch(s, now);
  return true;
}

/**
 * First issue the person names in a prompt: an issue URL, owner/repo#N, or #N of the
 * current repository. Only issues of repositories the Project tracks.
 */
export function issueInPrompt(prompt: string | undefined, here: { owner: string; repo: string } | undefined, config: Config): string | undefined {
  if (!prompt) return undefined;
  const found: { owner: string; repo: string; number: number }[] = [];
  for (const m of prompt.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/g)) found.push({ owner: m[1], repo: m[2], number: Number(m[3]) });
  for (const m of prompt.matchAll(/(?<![\w/])([\w.-]+)\/([\w.-]+)#(\d+)\b/g)) found.push({ owner: m[1], repo: m[2], number: Number(m[3]) });
  if (here) for (const m of prompt.matchAll(/(?<![\w/#])#(\d+)\b/g)) found.push({ ...here, number: Number(m[1]) });
  const first = found.find((r) => tracksRepo(config, r.owner, r.repo));
  return first ? formatRef(first) : undefined;
}
