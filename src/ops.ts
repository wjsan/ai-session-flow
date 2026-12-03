import { execFileSync } from "node:child_process";
import type { Config } from "./config.js";
import { currentRepo, formatRef, issueFromBranch, parseIssueRef, type IssueRef } from "./issue-ref.js";
import {
  addComment,
  clearField,
  forwardColumn,
  getOrAddItem,
  getProject,
  setSingleSelect,
  setText,
  type ProjectInfo,
  type ProjectItem,
} from "./project.js";
import { enterStage, endStage, isStage, type Attention, type ProgressStage, type Stage } from "./stages.js";
import { saveSession, sessionKey, type SessionState } from "./state.js";

export class LockError extends Error {}

export class Context {
  private projectPromise?: Promise<ProjectInfo>;
  constructor(
    readonly config: Config,
    readonly session: SessionState,
    readonly now: () => Date = () => new Date(),
  ) {}

  project(): Promise<ProjectInfo> {
    this.projectPromise ??= getProject(this.config.project.owner, this.config.project.number);
    return this.projectPromise;
  }

  get key(): string {
    return sessionKey(this.session);
  }

  fieldNames(): string[] {
    const f = this.config.fields;
    const names = [f.stage, f.attention, f.session, f.heartbeat];
    if (this.config.board) names.push(this.config.board.field);
    return names;
  }

  stageFromName(name: string | undefined): Stage | undefined {
    if (!name) return undefined;
    const entry = Object.entries(this.config.stages).find(([, display]) => display === name);
    return entry && isStage(entry[0]) ? entry[0] : undefined;
  }

  isStale(heartbeat: string | undefined): boolean {
    if (!heartbeat) return true;
    const t = Date.parse(heartbeat);
    if (Number.isNaN(t)) return true;
    return this.now().getTime() - t > this.config.staleMinutes * 60_000;
  }

  save(): void {
    this.session.lastActivity = this.now().toISOString();
    saveSession(this.session);
  }
}

/** Issue an action belongs to: explicit ref, then the branch of cwd, then the session focus (spec §6). */
export function resolveIssue(ctx: Context, explicit?: string, cwd = process.cwd()): string {
  const here = currentRepo(cwd);
  if (explicit) return formatRef(parseIssueRef(explicit, here));
  if (here) {
    const branch = currentBranch(cwd);
    const number = branch ? issueFromBranch(branch, ctx.config.branchPattern) : undefined;
    if (number) {
      const ref = formatRef({ ...here, number });
      if (ctx.session.issues[ref]) return ref;
    }
  }
  if (ctx.session.focus) return ctx.session.focus;
  throw new Error("No issue: pass --issue, work on a branch named after a bound issue, or `bind` one first.");
}

function currentBranch(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function toRef(key: string): IssueRef {
  return parseIssueRef(key);
}

/** Reads the item and checks that this session still holds the lock (spec §6, "losing the lock"). */
async function readOwnedItem(ctx: Context, key: string): Promise<ProjectItem> {
  const project = await ctx.project();
  const item = await getOrAddItem(project, toRef(key), ctx.fieldNames());
  const holder = item.values[ctx.config.fields.session];
  if (holder !== ctx.key) {
    const issue = ctx.session.issues[key];
    if (issue) {
      issue.max = "abandoned";
      issue.active = [];
    }
    ctx.save();
    throw new LockError(
      holder
        ? `${key} is now held by session ${holder}. This session stopped writing to it.`
        : `${key} is no longer held by this session. This session stopped writing to it.`,
    );
  }
  return item;
}

export interface BindOptions {
  force?: boolean;
  comment?: boolean;
}

export async function bind(ctx: Context, issueText: string, opts: BindOptions = {}): Promise<string> {
  const ref = parseIssueRef(issueText, currentRepo());
  const key = formatRef(ref);
  const project = await ctx.project();
  const item = await getOrAddItem(project, ref, ctx.fieldNames());
  const { fields } = ctx.config;

  const holder = item.values[fields.session];
  let previous: { key: string; how: "stale" | "forced" } | undefined;
  if (holder && holder !== ctx.key) {
    const stale = ctx.isStale(item.values[fields.heartbeat]);
    if (!stale && !opts.force) {
      throw new LockError(
        `${key} is held by live session ${holder} (last activity ${item.values[fields.heartbeat]}). ` +
          `Use sub-issues for parallel work, or --force to take it over.`,
      );
    }
    previous = { key: holder, how: stale ? "stale" : "forced" };
  }

  const rebind = holder === ctx.key && ctx.session.issues[key] !== undefined && ctx.session.issues[key].max !== "abandoned";
  const shown = ctx.stageFromName(item.values[fields.stage]);
  const start: ProgressStage = shown && shown !== "abandoned" ? shown : "planning";
  const now = ctx.now().toISOString();

  await setText(project, item.itemId, fields.session, ctx.key);
  await setText(project, item.itemId, fields.heartbeat, now);
  await setSingleSelect(project, item.itemId, fields.attention, ctx.config.attention.working);
  if (shown !== start) await setSingleSelect(project, item.itemId, fields.stage, ctx.config.stages[start]);

  // Read-then-write is not atomic: if another session bound at the same moment, the last write wins.
  // Read back so that the loser finds out now instead of at its next write.
  const check = await getOrAddItem(project, ref, [fields.session]);
  if (check.values[fields.session] !== ctx.key) {
    throw new LockError(`${key} was bound by session ${check.values[fields.session]} at the same time. Try again or use sub-issues.`);
  }

  if (!rebind) ctx.session.issues[key] = { max: start, active: [start], itemId: item.itemId };
  ctx.session.focus ??= key;
  ctx.session.attention = "working";
  ctx.save();

  if (opts.comment !== false && !rebind) await addComment(item.issueId, startComment(ctx, start, previous));
  return key;
}

function startComment(ctx: Context, stage: ProgressStage, previous?: { key: string; how: "stale" | "forced" }): string {
  const s = ctx.session;
  const lines = [
    "<!-- ai-session-flow:session-start -->",
    `🤖 **Session started** at stage **${ctx.config.stages[stage]}**`,
    "",
    `- Session: \`${ctx.key}\``,
    `- Agent: ${s.agent} · Machine: ${s.machine}`,
  ];
  if (s.agent === "claude-code") lines.push(`- Resume on that machine: \`claude --resume ${s.id}\``);
  if (previous) {
    lines.push(`- Took over from \`${previous.key}\` (${previous.how === "stale" ? "no activity, stale" : "forced takeover"}).`);
  }
  return lines.join("\n");
}

export async function stage(ctx: Context, stageName: ProgressStage, issueKey: string, opts: { end?: boolean } = {}): Promise<{ shown: string; active: ProgressStage[]; moved?: string }> {
  const local = ctx.session.issues[issueKey];
  if (!local) throw new Error(`${issueKey} is not bound to this session. Run \`ai-session-flow bind ${issueKey}\`.`);
  if (local.max === "abandoned") throw new LockError(`${issueKey} was abandoned or taken over; bind it again to resume.`);

  const item = await readOwnedItem(ctx, issueKey);
  const project = await ctx.project();
  const { fields } = ctx.config;

  const before = local.max;
  const progress = opts.end ? endStage({ max: local.max, active: local.active }, stageName) : enterStage({ max: local.max, active: local.active }, stageName);
  local.max = progress.max;
  local.active = progress.active;

  if (item.values[fields.stage] !== ctx.config.stages[progress.max] || before !== progress.max) {
    await setSingleSelect(project, item.itemId, fields.stage, ctx.config.stages[progress.max]);
  }
  const moved = opts.end ? undefined : await moveBoard(ctx, project, item, progress.max);
  await setText(project, item.itemId, fields.heartbeat, ctx.now().toISOString());
  ctx.save();
  return { shown: progress.max, active: progress.active, moved };
}

async function moveBoard(ctx: Context, project: ProjectInfo, item: ProjectItem, shown: Stage): Promise<string | undefined> {
  const board = ctx.config.board;
  const target = board?.map[shown];
  if (!board || !target) return undefined;
  const field = project.fields.get(board.field);
  if (!field?.options) throw new Error(`Board field "${board.field}" is not a single-select field of the project.`);
  const column = forwardColumn(field.options, item.values[board.field], target);
  if (column) await setSingleSelect(project, item.itemId, board.field, column);
  return column;
}

/** Writes attention on every issue the session still holds; `lost` lists the issues another session took. */
export async function attention(ctx: Context, value: Attention): Promise<{ written: string[]; lost: string[] }> {
  ctx.session.attention = value;
  const project = await ctx.project();
  const written: string[] = [];
  const lost: string[] = [];
  for (const [key, local] of Object.entries(ctx.session.issues)) {
    if (local.max === "abandoned") continue;
    try {
      const item = await readOwnedItem(ctx, key);
      await setSingleSelect(project, item.itemId, ctx.config.fields.attention, ctx.config.attention[value]);
      await setText(project, item.itemId, ctx.config.fields.heartbeat, ctx.now().toISOString());
      written.push(key);
    } catch (e) {
      if (!(e instanceof LockError)) throw e;
      lost.push(e.message);
    }
  }
  ctx.save();
  return { written, lost };
}

export async function abandon(ctx: Context, issueKey: string): Promise<void> {
  const local = ctx.session.issues[issueKey];
  if (!local) throw new Error(`${issueKey} is not bound to this session.`);
  const project = await ctx.project();
  const item = await readOwnedItem(ctx, issueKey);
  const { fields } = ctx.config;
  await setSingleSelect(project, item.itemId, fields.stage, ctx.config.stages.abandoned);
  await setSingleSelect(project, item.itemId, fields.attention, ctx.config.attention.stopped);
  await clearField(project, item.itemId, fields.session);
  local.max = "abandoned";
  local.active = [];
  if (ctx.session.focus === issueKey) ctx.session.focus = undefined;
  ctx.save();
}

export function focus(ctx: Context, issueText: string): string {
  const key = formatRef(parseIssueRef(issueText, currentRepo()));
  if (!ctx.session.issues[key]) throw new Error(`${key} is not bound to this session. Run \`ai-session-flow bind ${key}\`.`);
  ctx.session.focus = key;
  ctx.save();
  return key;
}
