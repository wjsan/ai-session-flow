/** Explicit CLI commands: change the session locally, then flush right away and report. */
import { findConfigPath } from "./config.js";
import { flushOnce } from "./flush.js";
import { gitInfo } from "./git.js";
import { formatRef, issueFromBranch, parseIssueRef } from "./issue-ref.js";
import { applyStage, requestBind, queueCard, requestRelease, setAttention, setExplicitAttention, usable } from "./local.js";
import type { Attention, ProgressStage } from "./stages.js";
import { newSession, saveSession, updateSession, type SessionState } from "./state.js";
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
    applyStage(x, key, name, new Date(), end, sessionConfig(x).stages);
  });
  await flushAndCheck(id, key);
  return { key, max: s.issues[key].max, active: s.issues[key].active };
}

export async function attention(id: string, value: Attention): Promise<void> {
  mutate(id, (s) => setExplicitAttention(s, value, new Date()));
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

/**
 * Queues a checkpoint written by hand and publishes it right away (agents with the
 * plugin write the block in their reply instead; see checkpoint.ts).
 */
export async function checkpoint(id: string, issueText: string | undefined, summary: string, cwd = process.cwd()): Promise<string> {
  let key = "";
  const now = new Date();
  mutate(id, (s) => {
    key = resolveIssue(s, issueText, cwd);
    const git = gitInfo(cwd);
    if (git) s.issues[key].root = git.root;
    if (!usable(s.issues[key]) || !queueCard(s, key, { report: summary, events: ["checkpoint"], immediate: true }, now)) throw new Error(`${key} is not held by this session.`);
  });
  await flushAndCheck(id, key);
  return key;
}
