/**
 * Sends a session's local state to GitHub. Hooks never call GitHub: they change
 * the session file and start a detached flusher, which batches the writes.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseConfig, type Config } from "./config.js";
import { parseIssueRef } from "./issue-ref.js";
import { branchLine, publishCard } from "./card.js";
import { linkedBody, parsePullRequestUrl, type LinkRequest } from "./link.js";
import {
  findPullRequest,
  forwardColumn,
  getOrAddItem,
  getProject,
  updatePullRequestBody,
  writeFields,
  type FieldWrite,
  type FieldValues,
  type ProjectInfo,
} from "./project.js";
import { isStage, stageOrder, type ProgressStage, type Stage } from "./stages.js";
import { claimLinks, queueCard } from "./local.js";
import { attentionFromName, attentionOption, noticeFallbackOnce } from "./attention.js";
import { isAlive, loadSession, safeName, sessionKey, sessionsDir, updateSession, type IssueState, type SessionState } from "./state.js";

export function sessionConfig(s: SessionState): Config {
  return s.configPath ? parseConfig(readFileSync(s.configPath, "utf8"), s.configPath) : loadConfig(s.cwd);
}

export function fieldNames(config: Config): string[] {
  const f = config.fields;
  const names = [f.stage, f.attention, f.session, f.heartbeat];
  if (config.board) names.push(config.board.field);
  return names;
}

function stageFromName(config: Config, name: string | undefined): Stage | undefined {
  if (!name) return undefined;
  const entry = Object.entries(config.stages).find(([, display]) => display === name);
  return entry && isStage(entry[0]) ? entry[0] : undefined;
}

export function isStale(config: Config, heartbeat: string | undefined, now: Date, minutes = config.staleMinutes): boolean {
  if (!heartbeat) return true;
  const t = Date.parse(heartbeat);
  return Number.isNaN(t) || now.getTime() - t > minutes * 60_000;
}

/**
 * The session shown on the board no longer holds the issue, so another one may take it without
 * --force. It ended (stopped) or is idle; or its heartbeat is stale. A paused session keeps its
 * issues whatever the heartbeat (only sync, seeing its agent process gone, frees them); a session
 * in background does not move its heartbeat while its process runs, so it gets the longer threshold (D7).
 */
export function holderGone(config: Config, remote: FieldValues, now: Date): boolean {
  const f = config.fields;
  const attention = attentionFromName(config, remote[f.attention]);
  if (attention === "stopped" || attention === "idle") return true;
  if (attention === "paused") return false;
  return isStale(config, remote[f.heartbeat], now, attention === "background" ? config.backgroundStaleMinutes : config.staleMinutes);
}

export interface IssuePlan {
  /** Field name → value to write (option name or text); null clears the field. */
  set: Record<string, string | null>;
  /** The issue is held by another session: no writes, tell the person. */
  lost?: string;
  /** Card event for a session that took the issue. */
  started?: string;
  /** Stages after a bind (merged with what the board already showed). */
  stages?: { max: ProgressStage; active: ProgressStage[] };
  /** Bind or release done. */
  settled?: boolean;
  /** Attention differs but is still inside the debounce window: flush again at this time. */
  retryAt?: number;
  /** The field lacks the session's attention option: this one was written instead (D9). */
  attentionFallback?: string;
}

/** What to write for one issue, from the local state and the values on the board. Pure. */
export function planIssue(
  config: Config,
  s: SessionState,
  key: string,
  issue: IssueState,
  remote: FieldValues,
  boardOptions: { name: string }[] | undefined,
  now: Date,
  attentionOptions?: { name: string }[],
): IssuePlan {
  const f = config.fields;
  const me = sessionKey(s);
  const holder = remote[f.session];
  const plan: IssuePlan = { set: {} };
  let max = issue.max;
  let active = issue.active;

  if (issue.bind) {
    // a session that ended (attention stopped) or went silent no longer holds the issue
    const gone = holderGone(config, remote, now);
    if (holder && holder !== me && !issue.bind.force && !gone) {
      plan.lost = `${key} is held by live session ${holder} (last activity ${remote[f.heartbeat]}); this session did not bind it. Use sub-issues for parallel work, or bind with --force to take it over.`;
      return plan;
    }
    const shown = stageFromName(config, remote[f.stage]);
    const start: ProgressStage = shown && shown !== "abandoned" ? shown : "planning";
    const local = issue.max === "abandoned" ? "planning" : issue.max;
    max = stageOrder(start) > stageOrder(local) ? start : local;
    active = stageOrder(start) > stageOrder(local) ? [start] : issue.active.length ? issue.active : [max];
    plan.stages = { max, active };
    plan.settled = true;
    if (holder !== me) {
      plan.set[f.session] = me;
      plan.started = startEvent(config, s, max, holder ? { key: holder, how: gone ? "stale" : "forced" } : undefined);
    }
  } else if (holder !== me) {
    plan.lost = holder
      ? `${key} is now held by session ${holder}. This session stopped writing to it.`
      : `${key} is no longer held by this session. This session stopped writing to it.`;
    return plan;
  }

  if (issue.release) {
    plan.set[f.stage] = config.stages.abandoned;
    plan.set[f.attention] = config.attention.stopped;
    plan.set[f.session] = null;
    plan.settled = true;
    return plan;
  }
  if (max === "abandoned") return plan;

  // The board may be ahead (sync moved the issue to validation from another machine or
  // from the scheduled workflow): the shown stage never goes back, so follow it.
  const onBoard = stageFromName(config, remote[f.stage]);
  if (!issue.bind && onBoard && onBoard !== "abandoned" && stageOrder(onBoard) > stageOrder(max)) {
    max = onBoard;
    plan.stages = { max, active: [max] };
  }

  if (remote[f.stage] !== config.stages[max]) plan.set[f.stage] = config.stages[max];

  const option = attentionOption(config, s.attention, attentionOptions);
  const attention = option.name;
  if (option.fallback) plan.attentionFallback = attention;
  if (remote[f.attention] !== attention) {
    const due = Date.parse(s.attentionChangedAt) + config.attentionDebounceSeconds * 1000;
    if (s.attentionImmediate || issue.bind || remote[f.attention] === undefined || now.getTime() >= due) plan.set[f.attention] = attention;
    else plan.retryAt = due;
  }

  const target = config.board?.map[max];
  if (config.board && target && boardOptions) {
    const column = forwardColumn(boardOptions, remote[config.board.field], target);
    if (column) plan.set[config.board.field] = column;
  }

  const lastBeat = Date.parse(remote[f.heartbeat] ?? "");
  const beatDue = Number.isNaN(lastBeat) || now.getTime() - lastBeat >= config.heartbeatMinutes * 60_000;
  if ((Object.keys(plan.set).length || beatDue) && remote[f.heartbeat] !== s.lastActivity) plan.set[f.heartbeat] = s.lastActivity;
  return plan;
}

function startEvent(config: Config, s: SessionState, stage: Stage, previous?: { key: string; how: "stale" | "forced" }): string {
  let text = `session \`${sessionKey(s)}\` started at ${config.stages[stage]}`;
  if (s.agent === "claude-code") text += ` (resume on ${s.machine}: \`claude --resume ${s.id}\`)`;
  if (previous) text += ` — took over from \`${previous.key}\` (${previous.how === "stale" ? "ended or inactive" : "forced"})`;
  return text;
}

/**
 * Links the pull request queued after `gh pr create` to the issue (D1): found from the URL the
 * command printed, else the most recent open one of the branch it ran on. Returns the card event
 * when the body was edited; undefined when it already mentions the issue or was not found.
 */
async function linkPullRequest(config: Config, key: string, request: LinkRequest): Promise<string | undefined> {
  const mode = config.link.pullRequest;
  if (mode === "off") return undefined;
  const byUrl = request.url ? parsePullRequestUrl(request.url) : undefined;
  const [owner, repo] = request.repo?.split("/") ?? [];
  const pr = byUrl
    ? await findPullRequest(byUrl.owner, byUrl.repo, byUrl.number)
    : owner && repo && request.branch
      ? await findPullRequest(owner, repo, request.branch)
      : undefined;
  if (!pr) {
    if (process.env.AI_SESSION_FLOW_DEBUG) console.error(`link ${key}: no pull request found for`, request);
    return undefined;
  }
  const [prOwner, prRepo] = pr.repo.split("/");
  const body = linkedBody(mode, pr.body, { owner: prOwner, repo: prRepo }, parseIssueRef(key));
  if (body === undefined) return undefined;
  await updatePullRequestBody(pr.id, body);
  return `🔗 linked PR ${pr.repo}#${pr.number}`;
}

/**
 * Links an issue's queued pull requests (from the flush snapshot). Each request is first claimed:
 * taken out of the session under its lock, so whoever removes it links it (concurrent flushes
 * never link twice; one attempt each, D4). Right after an edit, the card event is queued in the
 * session on its own, so a failure later in the flush cannot lose it. Returns the issue's queued
 * card after the last event, or undefined when nothing was linked. Never throws for a link.
 */
export async function linkQueued(
  id: string,
  key: string,
  requests: readonly LinkRequest[],
  link: (request: LinkRequest) => Promise<string | undefined>,
  now: () => Date = () => new Date(),
): Promise<IssueState["card"]> {
  let claimed: LinkRequest[] = [];
  updateSession(id, (s) => {
    if (s) claimed = claimLinks(s, key, requests);
    return s;
  });
  let card: IssueState["card"];
  for (const request of claimed) {
    let event: string | undefined;
    try {
      event = await link(request);
    } catch (e) {
      // a convenience: never fail the flush for it
      if (process.env.AI_SESSION_FLOW_DEBUG) console.error(`link ${key}:`, e);
      continue;
    }
    if (!event) continue;
    updateSession(id, (s) => {
      if (s && queueCard(s, key, { events: [event] }, now())) card = structuredClone(s.issues[key].card);
      return s;
    });
  }
  return card;
}

export interface FlushResult {
  /** Issues that lost their lock (messages). */
  lost: string[];
  /** Flush again at this time (attention debounce). */
  retryAt?: number;
}

const projectCache = new Map<string, Promise<ProjectInfo>>();

/** One pass: reads the bound issues, writes every difference in one request, records the result. */
export async function flushOnce(id: string, now = () => new Date()): Promise<FlushResult> {
  const snapshot = loadSession(id);
  if (!snapshot) return { lost: [] };
  const config = sessionConfig(snapshot);
  const cacheKey = `${config.project.owner}/${config.project.number}`;
  if (!projectCache.has(cacheKey)) projectCache.set(cacheKey, getProject(config.project.owner, config.project.number));
  const project = await projectCache.get(cacheKey)!;
  const boardOptions = config.board ? project.fields.get(config.board.field)?.options : undefined;
  const attentionOptions = project.fields.get(config.fields.attention)?.options;

  const writes: FieldWrite[] = [];
  const outcomes = new Map<string, { plan: IssuePlan; itemId: string; issueId: string }>();
  let retryAt: number | undefined;

  for (const [key, issue] of Object.entries(snapshot.issues)) {
    if (issue.lost) continue;
    if (issue.max === "abandoned" && !issue.release && !issue.bind) continue;
    const item = await getOrAddItem(project, parseIssueRef(key), fieldNames(config));
    const plan = planIssue(config, snapshot, key, issue, item.values, boardOptions, now(), attentionOptions);
    outcomes.set(key, { plan, itemId: item.itemId, issueId: item.issueId });
    for (const [field, value] of Object.entries(plan.set)) {
      writes.push(value === null ? { itemId: item.itemId, field, clear: true } : project.fields.get(field)?.dataType === "SINGLE_SELECT" ? { itemId: item.itemId, field, option: value } : { itemId: item.itemId, field, text: value });
    }
    if (plan.retryAt) retryAt = Math.min(retryAt ?? Infinity, plan.retryAt);
  }

  await writeFields(project, writes);

  // A bind is read-then-write: read the lock back so that a session that lost a race finds out now.
  for (const [key, o] of outcomes) {
    if (!o.plan.settled || !snapshot.issues[key].bind || o.plan.lost) continue;
    const check = await getOrAddItem(project, parseIssueRef(key), [config.fields.session]);
    if (check.values[config.fields.session] !== sessionKey(snapshot)) {
      o.plan.lost = `${key} was bound by session ${check.values[config.fields.session]} at the same time. This session did not bind it.`;
      o.plan.started = undefined;
    }
  }
  // pull requests to link (link.pull_request): the card to publish now includes their events
  const linkedCards = new Map<string, NonNullable<IssueState["card"]>>();
  for (const [key, o] of outcomes) {
    const requests = snapshot.issues[key].linkPrs;
    if (!requests?.length || o.plan.lost) continue;
    const card = await linkQueued(id, key, requests, (r) => linkPullRequest(config, key, r), now);
    if (card) linkedCards.set(key, card);
  }

  // the card (spec §8): when the turn is over (the report is the agent's last reply),
  // when a session took the issue, or when it was released
  const published = new Map<string, string>();
  for (const [key, o] of outcomes) {
    const issue = snapshot.issues[key];
    if (o.plan.lost) continue;
    // mid-turn only the start of a session is published; the rest waits for the end of the turn
    // an explicit checkpoint (agents without hooks) is published right away
    const queued = linkedCards.get(key) ?? issue.card;
    const turnOver = snapshot.attention !== "working" || !!issue.release || !!queued?.immediate;
    const card = turnOver ? queued : undefined;
    if (!card && !o.plan.started) continue;
    const max = o.plan.stages?.max ?? issue.max;
    const ref = parseIssueRef(key);
    await publishCard(
      ref,
      {
        stage: max === "abandoned" ? config.stages.abandoned : config.stages[max],
        session: issue.release ? undefined : sessionKey(snapshot),
        branch: branchLine(config, ref, issue.root, snapshot.machine),
        request: card?.request,
        report: card?.report,
        events: [...(o.plan.started ? [o.plan.started] : []), ...(card?.events ?? [])],
        at: now().toISOString(),
      },
      { notify: card?.notify },
    );
    if (card) published.set(key, card.at);
  }

  const lost: string[] = [];
  updateSession(id, (s) => {
    if (!s) return s;
    for (const [key, o] of outcomes) {
      const issue = s.issues[key];
      if (!issue) continue;
      issue.itemId = o.itemId;
      issue.issueId = o.issueId;
      if (o.plan.lost) {
        issue.lost = true;
        issue.bind = undefined;
        issue.linkPrs = undefined;
        issue.active = [];
        s.notices.push(o.plan.lost);
        lost.push(o.plan.lost);
        if (s.focus === key) s.focus = undefined;
        continue;
      }
      if (o.plan.stages && (issue.bind || issue.max !== "abandoned")) {
        // keep local progress made meanwhile (e.g. while a bind was pending)
        const local = issue.max === "abandoned" ? "planning" : issue.max;
        if (stageOrder(o.plan.stages.max) >= stageOrder(local)) {
          issue.max = o.plan.stages.max;
          issue.active = o.plan.stages.active;
        }
      }
      if (o.plan.settled) {
        issue.bind = undefined;
        issue.release = undefined;
      }
      // a newer card update queued meanwhile stays queued
      if (issue.card && published.get(key) === issue.card.at) issue.card = undefined;
    }
    // a missing attention option is told once per session, not at every flush (D9)
    const fallback = [...outcomes.values()].find((o) => o.plan.attentionFallback && !o.plan.lost)?.plan.attentionFallback;
    if (fallback) noticeFallbackOnce(s, config, snapshot.attention, fallback);
    settleImmediate(s, snapshot.version, retryAt);
    s.flushedVersion = Math.max(s.flushedVersion, snapshot.version);
    return s;
  });
  return { lost, retryAt };
}

/**
 * After a flush: the "write attention at once" flag is done with, unless the flush waits for the
 * debounce, or the session changed after the snapshot (a newer immediate value, e.g. paused,
 * landed meanwhile and keeps its flag for the next pass).
 */
export function settleImmediate(s: SessionState, snapshotVersion: number, retryAt: number | undefined): void {
  if (!retryAt && s.version === snapshotVersion) s.attentionImmediate = false;
}

const MIN_INTERVAL_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function pidFile(id: string): string {
  return join(sessionsDir(), `${safeName(id)}.flush.pid`);
}

/**
 * Flusher: one per session at a time, exits when everything is on GitHub.
 * Runs inside an async (non-blocking) agent hook, so no detached process and
 * no console window is ever created.
 */
export async function flushLoop(id: string): Promise<void> {
  for (let round = 0; round < 20; round++) {
    if (!acquire(id)) return; // another flusher of this session is running
    let failed = false;
    try {
      failed = !(await flushUntilClean(id));
    } finally {
      release(id);
    }
    // a hook may have changed the session while this flusher was releasing
    const s = loadSession(id);
    if (failed || !s || s.version === s.flushedVersion) return;
  }
}

function acquire(id: string): boolean {
  const file = pidFile(id);
  try {
    closeSync(openSync(file, "wx"));
  } catch {
    try {
      const pid = Number(readFileSync(file, "utf8"));
      if (pid && pid !== process.pid && isAlive(pid)) return false;
    } catch {
      return false;
    }
  }
  writeFileSync(file, String(process.pid));
  return true;
}

function release(id: string): void {
  const file = pidFile(id);
  try {
    if (readFileSync(file, "utf8") === String(process.pid)) unlinkSync(file);
  } catch {
    // already gone
  }
}

/** Returns false when GitHub could not be reached (a notice is left for the agent). */
async function flushUntilClean(id: string): Promise<boolean> {
  let failures = 0;
  for (;;) {
    await sleep(MIN_INTERVAL_MS); // coalesce bursts of hooks into one flush
    if (!loadSession(id)) return true;
    try {
      const r = await flushOnce(id);
      failures = 0;
      const after = loadSession(id);
      if (!after) return true;
      if (r.retryAt) {
        await sleep(Math.max(0, r.retryAt - Date.now()));
        continue;
      }
      if (after.version === after.flushedVersion) return true;
    } catch (e) {
      failures += 1;
      if (failures >= 3) {
        const msg = e instanceof Error ? e.message : String(e);
        updateSession(id, (x) => {
          if (x) x.notices.push(`ai-session-flow could not update GitHub: ${msg}`);
          return x;
        });
        return false;
      }
      await sleep(MIN_INTERVAL_MS * 2 ** failures);
    }
  }
}
