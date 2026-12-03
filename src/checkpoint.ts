/**
 * Checkpoint comments (spec §8). The agent writes the summary in its reply,
 * inside markers; the Stop hook picks it up and the flusher publishes it and
 * pushes the issue branch. No tool call: nothing for a permission layer to
 * block, and the person reads the summary in the chat.
 */
import { execFileSync } from "node:child_process";
import type { Config } from "./config.js";
import { gitInfo } from "./git.js";
import { formatRef, issueFromBranch, parseIssueRef } from "./issue-ref.js";
import { addCommentUrl, findComment, getOrAddItem, updateComment, type ProjectInfo } from "./project.js";
import { sessionKey, type IssueState, type SessionState } from "./state.js";

const ISSUE = String.raw`([^\s/#]+\/[^\s/#]+#\d+)`;
const CHECKPOINT = new RegExp(String.raw`<!--\s*ai-session-flow:checkpoint\s+${ISSUE}\s*-->([\s\S]*?)<!--\s*\/ai-session-flow:checkpoint\s*-->`, "g");
const BIND = new RegExp(String.raw`<!--\s*ai-session-flow:bind\s+${ISSUE}\s*-->`, "g");

export interface Markers {
  binds: string[];
  checkpoints: { key: string; summary: string }[];
}

/** Markers the agent left in a reply. Pure. */
export function parseMarkers(text: string | undefined): Markers {
  const out: Markers = { binds: [], checkpoints: [] };
  if (!text) return out;
  for (const m of text.matchAll(BIND)) out.binds.push(formatRef(parseIssueRef(m[1])));
  for (const m of text.matchAll(CHECKPOINT)) {
    const summary = m[2].trim();
    if (summary) out.checkpoints.push({ key: formatRef(parseIssueRef(m[1])), summary });
  }
  return out;
}

export function checkpointMarker(s: SessionState): string {
  return `<!-- ai-session-flow:checkpoint-comment session=${sessionKey(s)} -->`;
}

/** What the agent is asked to add to its reply. */
export function checkpointTemplate(key: string): string {
  return `<!-- ai-session-flow:checkpoint ${key} -->\n<where you are; what was tried and ruled out; what is next; open questions>\n<!-- /ai-session-flow:checkpoint -->`;
}

function gitOut(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
  } catch {
    return undefined;
  }
}

/** Pushes the branch (setting the upstream the first time); commits nothing. Returns a short status. */
export function pushBranch(root: string, branch: string): string {
  const upstream = gitOut(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  if (upstream && gitOut(root, ["rev-list", "--count", `${upstream}..${branch}`]) === "0") return "pushed ✓ (up to date)";
  try {
    execFileSync("git", upstream ? ["push", "origin", branch] : ["push", "-u", "origin", branch], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return "pushed ✓";
  } catch (e: any) {
    const msg = String(e?.stderr ?? e?.message ?? e).trim().split(/\r?\n/).pop();
    return `⚠️ push failed: ${msg}`;
  }
}

/** Branch facts for the checkpoint, and the push, when the repository is on the issue's branch. */
function branchFacts(config: Config, key: string, root: string | undefined, machine: string): string[] {
  if (!root) return [];
  const ref = parseIssueRef(key);
  const git = gitInfo(root);
  if (!git?.branch || git.owner !== ref.owner || git.repo !== ref.repo || issueFromBranch(git.branch, config.branchPattern) !== ref.number) return [];
  const push = pushBranch(git.root, git.branch);
  const head = gitOut(git.root, ["rev-parse", "--short", "HEAD"]);
  const dirty = gitOut(git.root, ["status", "--porcelain"])?.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3)) ?? [];
  return [
    `- Branch: \`${git.branch}\` at \`${head ?? "?"}\` — ${push}`,
    dirty.length
      ? `- ⚠️ Uncommitted on ${machine}: ${dirty.slice(0, 20).map((d) => `\`${d}\``).join(", ")}${dirty.length > 20 ? ` and ${dirty.length - 20} more` : ""}`
      : "- No uncommitted changes.",
  ];
}

/** Creates or rewrites the session's checkpoint comment on the issue. Returns its URL. */
export async function publishCheckpoint(
  config: Config,
  project: ProjectInfo,
  s: SessionState,
  key: string,
  issue: IssueState,
  summary: string,
  at: string,
): Promise<string> {
  const ref = parseIssueRef(key);
  const marker = checkpointMarker(s);
  const stage = issue.max === "abandoned" ? config.stages.abandoned : config.stages[issue.max];
  const active = issue.active.length ? ` (active: ${issue.active.map((a) => config.stages[a]).join(", ")})` : "";
  const body = [
    marker,
    `🧭 **Checkpoint** — stage **${stage}**${active} · ${at}`,
    "",
    `- Session: \`${sessionKey(s)}\``,
    ...branchFacts(config, key, issue.root, s.machine),
    "",
    summary.trim(),
  ].join("\n");
  const existing = await findComment(ref, marker);
  if (existing) return updateComment(existing.id, body);
  const item = await getOrAddItem(project, ref, [config.fields.session]);
  return addCommentUrl(item.issueId, body);
}
