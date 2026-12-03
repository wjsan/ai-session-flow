/** Explicit CLI commands: change the session locally, then flush right away and report. */
import { execFileSync } from "node:child_process";
import { findConfigPath } from "./config.js";
import { addCommentUrl, findComment, getOrAddItem, getProject, updateComment } from "./project.js";
import { flushOnce } from "./flush.js";
import { gitInfo } from "./git.js";
import { formatRef, issueFromBranch, parseIssueRef } from "./issue-ref.js";
import { applyStage, requestBind, requestRelease, setAttention, usable } from "./local.js";
import type { Attention, ProgressStage } from "./stages.js";
import { loadSession, newSession, saveSession, sessionKey, updateSession, type SessionState } from "./state.js";
import { sessionConfig } from "./flush.js";

export class LockError extends Error {}

function here(cwd: string): { owner: string; repo: string } | undefined {
  const g = gitInfo(cwd);
  return g?.owner && g.repo ? { owner: g.owner, repo: g.repo } : undefined;
}

function mutate(id: string, fn: (s: SessionState) => void): SessionState {
  const s = updateSession(id, (x) => {
    if (!x) throw new Error(`Session ${id} not found on this machine.`);
    fn(x);
    return x;
  });
  return s!;
}

export function start(agent: string, id: string | undefined, cwd = process.cwd()): SessionState {
  const configPath = findConfigPath(cwd);
  if (!configPath) throw new Error("No .ai-session-flow.yml found from this folder upwards.");
  const s = newSession(agent, id, cwd, configPath);
  saveSession(s);
  return s;
}

/** Issue an explicit command acts on: the argument, then the branch of cwd, then the focus (spec §6). */
export function resolveIssue(s: SessionState, explicit: string | undefined, cwd = process.cwd()): string {
  if (explicit) return formatRef(parseIssueRef(explicit, here(cwd)));
  const g = gitInfo(cwd);
  if (g?.branch && g.owner && g.repo) {
    const n = issueFromBranch(g.branch, sessionConfig(s).branchPattern);
    if (n) {
      const key = formatRef({ owner: g.owner, repo: g.repo, number: n });
      if (usable(s.issues[key])) return key;
    }
  }
  if (s.focus && usable(s.issues[s.focus])) return s.focus;
  throw new Error("No issue: pass one, work on a branch named after a bound issue, or `bind` one first.");
}

async function flushAndCheck(id: string, key?: string): Promise<void> {
  const r = await flushOnce(id);
  // the notices were reported here; do not repeat them in the next hook
  if (r.lost.length) {
    updateSession(id, (s) => {
      if (s) s.notices = s.notices.filter((n) => !r.lost.includes(n));
      return s;
    });
  }
  const mine = key ? r.lost.filter((m) => m.startsWith(key + " ")) : r.lost;
  if (mine.length) throw new LockError(mine.join("\n"));
}

export async function bind(id: string, issueText: string, opts: { force: boolean; comment: boolean }, cwd = process.cwd()): Promise<string> {
  const key = formatRef(parseIssueRef(issueText, here(cwd)));
  const now = new Date();
  mutate(id, (s) => {
    requestBind(s, key, opts, now);
    setAttention(s, "working", now, true);
  });
  await flushAndCheck(id, key);
  return key;
}

export function focus(id: string, issueText: string, cwd = process.cwd()): string {
  const key = formatRef(parseIssueRef(issueText, here(cwd)));
  mutate(id, (s) => {
    if (!usable(s.issues[key])) throw new Error(`${key} is not held by this session. Run \`bind ${key}\` first.`);
    s.focus = key;
  });
  return key;
}

export async function stage(id: string, issueText: string | undefined, name: ProgressStage, end: boolean, cwd = process.cwd()): Promise<{ key: string; max: string; active: string[] }> {
  let key = "";
  const s = mutate(id, (x) => {
    key = resolveIssue(x, issueText, cwd);
    applyStage(x, key, name, new Date(), end);
  });
  await flushAndCheck(id, key);
  return { key, max: s.issues[key].max, active: s.issues[key].active };
}

export async function attention(id: string, value: Attention): Promise<void> {
  mutate(id, (s) => setAttention(s, value, new Date(), true));
  await flushAndCheck(id);
}

export async function abandon(id: string, issueText: string | undefined, cwd = process.cwd()): Promise<string> {
  let key = "";
  mutate(id, (s) => {
    key = resolveIssue(s, issueText, cwd);
    requestRelease(s, key, new Date());
  });
  await flushAndCheck(id, key);
  return key;
}

export interface CheckpointResult {
  key: string;
  url: string;
  push: string;
}

/**
 * Rewrites the session's checkpoint comment on the issue (spec §8) and pushes the
 * issue branch, so another machine or agent can take over. Commits nothing.
 */
export async function checkpoint(id: string, issueText: string | undefined, summary: string, cwd = process.cwd()): Promise<CheckpointResult> {
  const s = loadSession(id);
  if (!s) throw new Error(`Session ${id} not found on this machine.`);
  const key = resolveIssue(s, issueText, cwd);
  const issue = s.issues[key];
  const ref = parseIssueRef(key);
  const config = sessionConfig(s);

  const git = gitInfo(cwd);
  const onIssueBranch = !!git?.branch && git.owner === ref.owner && issueFromBranch(git.branch, config.branchPattern) === ref.number;
  const push = onIssueBranch ? pushBranch(git!.root, git!.branch!) : "not on a branch of this issue, nothing pushed";
  const head = onIssueBranch ? gitOut(git!.root, ["rev-parse", "--short", "HEAD"]) : undefined;
  const dirty = onIssueBranch ? gitOut(git!.root, ["status", "--porcelain"])?.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3)) : undefined;

  const marker = `<!-- ai-session-flow:checkpoint session=${sessionKey(s)} -->`;
  const lines = [
    marker,
    `🧭 **Checkpoint** — stage **${config.stages[issue.max]}**${issue.active.length ? ` (active: ${issue.active.map((a) => config.stages[a]).join(", ")})` : ""} · ${new Date().toISOString()}`,
    "",
    `- Session: \`${sessionKey(s)}\``,
  ];
  if (onIssueBranch) {
    lines.push(`- Branch: \`${git!.branch}\` at \`${head ?? "?"}\` — ${push}`);
    lines.push(dirty?.length ? `- ⚠️ Uncommitted on ${s.machine}: ${dirty.slice(0, 20).map((d) => `\`${d}\``).join(", ")}${dirty.length > 20 ? ` and ${dirty.length - 20} more` : ""}` : "- No uncommitted changes.");
  }
  lines.push("", summary.trim());
  const body = lines.join("\n");

  const existing = await findComment(ref, marker);
  let url: string;
  if (existing) url = await updateComment(existing.id, body);
  else {
    const project = await getProject(config.project.owner, config.project.number);
    const item = await getOrAddItem(project, ref, [config.fields.session]);
    url = await addCommentUrl(item.issueId, body);
  }
  return { key, url, push };
}

function gitOut(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
  } catch {
    return undefined;
  }
}

/** Pushes the branch (setting the upstream the first time). Returns a short status line. */
export function pushBranch(root: string, branch: string): string {
  const upstream = gitOut(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  if (upstream) {
    const ahead = gitOut(root, ["rev-list", "--count", `${upstream}..${branch}`]);
    if (ahead === "0") return "pushed ✓ (up to date)";
  }
  try {
    execFileSync("git", upstream ? ["push"] : ["push", "-u", "origin", branch], { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    return "pushed ✓";
  } catch (e: any) {
    const msg = String(e?.stderr ?? e?.message ?? e).trim().split(/\r?\n/).pop();
    return `⚠️ push failed: ${msg}`;
  }
}
