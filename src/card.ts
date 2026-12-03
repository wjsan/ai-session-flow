/**
 * The session card (spec §5, §8): one comment per issue that tells where the work
 * is, who is on it, the last request and report, and the history. It is edited in
 * place while it is the last comment; when people commented after it, it is posted
 * again at the bottom and the old one is minimized as outdated, so it never piles up.
 * Built from git, the stage and the agent's last reply: the agent writes nothing extra.
 */
import { execFileSync } from "node:child_process";
import type { Config } from "./config.js";
import { gitInfo } from "./git.js";
import { formatRef, issueFromBranch, parseIssueRef, type IssueRef } from "./issue-ref.js";
import { graphql } from "./github.js";

const MARKER = "<!-- ai-session-flow:card -->";
const DATA = /<!-- ai-session-flow:card-data ([A-Za-z0-9+/=]+) -->/;
const MAX_HISTORY = 15;

export interface CardData {
  stage?: string;
  session?: string;
  branch?: string;
  request?: string;
  report?: string;
  history: { at: string; text: string }[];
}

/** What a publisher knows; fields left out keep their previous value. */
export interface CardUpdate {
  stage?: string;
  session?: string;
  branch?: string;
  request?: string;
  report?: string;
  events?: string[];
  at: string;
}

export function mergeCard(previous: CardData | undefined, u: CardUpdate): CardData {
  const history = [...(previous?.history ?? []), ...(u.events ?? []).map((text) => ({ at: u.at, text }))].slice(-MAX_HISTORY);
  return {
    stage: u.stage ?? previous?.stage,
    session: u.session ?? previous?.session,
    branch: u.branch ?? previous?.branch,
    request: u.request ?? previous?.request,
    report: u.report ?? previous?.report,
    history,
  };
}

function when(iso: string): string {
  return iso.slice(0, 16).replace("T", " ") + " UTC";
}

function quote(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
}

export function renderCard(d: CardData, at: string): string {
  const encoded = Buffer.from(JSON.stringify(d), "utf8").toString("base64");
  const lines = [MARKER, `🤖 **ai-session-flow** · **${d.stage ?? "?"}** · updated ${when(at)}`, ""];
  const meta = [d.session && `Session \`${d.session}\``, d.branch].filter(Boolean);
  if (meta.length) lines.push(meta.join(" · "), "");
  if (d.request) lines.push("**Last request**", quote(d.request), "");
  if (d.report) lines.push("**Last report**", quote(d.report), "");
  if (d.history.length) {
    lines.push("<details><summary>History</summary>", "");
    for (const h of d.history) lines.push(`- ${when(h.at)} — ${h.text}`);
    lines.push("", "</details>");
  }
  lines.push(`<!-- ai-session-flow:card-data ${encoded} -->`);
  return lines.join("\n");
}

export function readCardData(body: string): CardData | undefined {
  const m = DATA.exec(body);
  if (!m) return undefined;
  try {
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as CardData;
  } catch {
    return undefined;
  }
}

/** First paragraphs of a reply, without markers or code, short enough for a card. Pure. */
export function summarize(text: string | undefined, max = 700): string | undefined {
  if (!text) return undefined;
  const clean = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return undefined;
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const para = cut.lastIndexOf("\n\n");
  return (para > max / 2 ? cut.slice(0, para) : cut.slice(0, cut.lastIndexOf(" "))) + " …";
}

export function oneLine(text: string | undefined, max = 200): string | undefined {
  if (!text) return undefined;
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t || undefined;
}

// ---- binds written in a reply --------------------------------------------------

const BIND = /<!--\s*ai-session-flow:bind\s+([^\s/#]+\/[^\s/#]+#\d+)\s*-->/g;

export function parseBindMarkers(text: string | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(BIND)].map((m) => formatRef(parseIssueRef(m[1])));
}

// ---- git facts and push ----------------------------------------------------------

function gitRaw(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch {
    return undefined;
  }
}

function gitOut(root: string, args: string[]): string | undefined {
  return gitRaw(root, args)?.trim();
}

/** Pushes the branch (setting the upstream the first time); commits nothing. Returns a short status. */
export function pushBranch(root: string, branch: string): string {
  const upstream = gitOut(root, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  if (upstream && gitOut(root, ["rev-list", "--count", `${upstream}..${branch}`]) === "0") return "pushed ✓";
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

/** "branch `5-x` @ `abc1234` · pushed ✓ · ⚠️ uncommitted: …", pushing first; undefined when not on the issue's branch. */
export function branchLine(config: Config, ref: IssueRef, root: string | undefined, machine: string): string | undefined {
  if (!root) return undefined;
  const git = gitInfo(root);
  if (!git?.branch || git.owner !== ref.owner || git.repo !== ref.repo || issueFromBranch(git.branch, config.branchPattern) !== ref.number) return undefined;
  const push = pushBranch(git.root, git.branch);
  const head = gitOut(git.root, ["rev-parse", "--short", "HEAD"]);
  // not trimmed: a porcelain line starts with a status column that may be a space (" M file")
  const dirty = gitRaw(git.root, ["status", "--porcelain"])?.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3)) ?? [];
  const parts = [`branch \`${git.branch}\` @ \`${head ?? "?"}\``, push];
  if (dirty.length) parts.push(`⚠️ uncommitted on ${machine}: ${dirty.slice(0, 8).map((d) => `\`${d}\``).join(", ")}${dirty.length > 8 ? ` +${dirty.length - 8}` : ""}`);
  return parts.join(" · ");
}

// ---- publishing ---------------------------------------------------------------------

interface CommentNode {
  id: string;
  body: string;
  isMinimized: boolean;
}

/**
 * Creates or updates the issue's card. Edited in place while it is the last comment
 * (no notification); otherwise, or when `notify` is set, posted again at the bottom
 * and the previous one minimized as outdated.
 */
export async function publishCard(ref: IssueRef, update: CardUpdate, opts: { notify?: boolean } = {}): Promise<void> {
  const data: any = await graphql(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { issue(number: $number) { id comments(last: 100) { nodes { id body isMinimized } } } }
    }`,
    { owner: ref.owner, repo: ref.repo, number: ref.number },
  );
  const issue = data.repository?.issue;
  if (!issue) throw new Error(`Issue ${formatRef(ref)} not found.`);
  const comments: CommentNode[] = issue.comments.nodes;
  let cardIndex = -1;
  for (let i = comments.length - 1; i >= 0; i--) {
    if (!comments[i].isMinimized && comments[i].body.includes(MARKER)) {
      cardIndex = i;
      break;
    }
  }
  const current = cardIndex >= 0 ? comments[cardIndex] : undefined;
  const body = renderCard(mergeCard(current ? readCardData(current.body) : undefined, update), update.at);

  if (current && cardIndex === comments.length - 1 && !opts.notify) {
    await graphql(`mutation($id: ID!, $b: String!) { updateIssueComment(input: { id: $id, body: $b }) { clientMutationId } }`, { id: current.id, b: body });
    return;
  }
  await graphql(`mutation($s: ID!, $b: String!) { addComment(input: { subjectId: $s, body: $b }) { clientMutationId } }`, { s: issue.id, b: body });
  if (current) {
    await graphql(`mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { clientMutationId } }`, { id: current.id });
  }
}
