/**
 * Reconciliation (spec §9): what changes while no session is writing.
 * - review → validation when the work is ready to validate (merged, and the release when required);
 * - a session whose agent is gone, or that stopped working long ago, becomes ⚪ stopped, or 🟠 idle
 *   when its agent process is still alive on this machine (spec §7).
 * Runs from `ai-session-flow sync`, at session start (async hook) and in the scheduled workflow.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentAlive, listProcesses, type ProcessInfo } from "./agent-process.js";
import type { Config } from "./config.js";
import { fieldNames, isStale } from "./flush.js";
import { formatRef } from "./issue-ref.js";
import { attentionFromName, attentionOption } from "./attention.js";
import type { Attention } from "./stages.js";
import {
  forwardColumn,
  getProject,
  issuePullRequests,
  latestReleases,
  listProjectItems,
  writeFields,
  type FieldWrite,
  type PullRequestInfo,
  type ReleaseInfo,
} from "./project.js";
import { publishCard } from "./card.js";
import { listSessions, sessionKey, stateDir, updateSession, type SessionState } from "./state.js";

export interface Readiness {
  ready: boolean;
  /** Why, for the comment and the report. */
  reason: string;
}

/** Ready to validate: merged into a validation branch, nothing still open, and the release when required. Pure. */
export function readiness(config: Config, prs: PullRequestInfo[], releases: ReleaseInfo[] | undefined): Readiness {
  const relevant = prs.filter((p) => config.validation.branches.includes(p.baseRefName));
  const merged = relevant.filter((p) => p.state === "MERGED" && p.mergedAt);
  const open = relevant.filter((p) => p.state === "OPEN");
  if (!merged.length) return { ready: false, reason: "no pull request merged yet" };
  if (open.length) return { ready: false, reason: `still open: ${open.map((p) => `${p.repo}#${p.number}`).join(", ")}` };
  const list = merged.map((p) => `${p.repo}#${p.number}`).join(", ");
  if (config.validation.ready === "merged") return { ready: true, reason: `merged: ${list}` };

  const lastMerge = Math.max(...merged.map((p) => Date.parse(p.mergedAt!)));
  const tag = new RegExp(config.validation.release!.tag);
  const release = (releases ?? [])
    .filter((r) => tag.test(r.tagName) && Date.parse(r.publishedAt) > lastMerge)
    .sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt))[0];
  if (!release) return { ready: false, reason: `merged (${list}), waiting for a release of ${config.validation.release!.repo} after the merge` };
  return { ready: true, reason: `merged: ${list}; release ${release.tagName} published after the merge` };
}

/** What sync knows about the holder's agent process: only sessions of this machine can be checked. */
export type ProcessState = "alive" | "gone" | "unknown";

/**
 * Attention sync writes for an issue, or undefined to leave it (spec §7). Pure.
 * - agent process gone (this machine) → stopped, whatever the value;
 * - working with a stale heartbeat → idle when the process is alive (interrupt, API error, lost
 *   connection: no event tells it), stopped when it cannot be checked;
 * - background → stopped after background_stale_minutes, only when the process cannot be checked
 *   (its heartbeat does not move while the process runs);
 * - waiting, paused and idle are never moved by age alone.
 */
export function attentionVerdict(
  config: Config,
  attention: Attention | undefined,
  heartbeat: string | undefined,
  now: Date,
  agent: ProcessState,
): { to: "idle" | "stopped"; reason: string } | undefined {
  if (attention === "stopped") return undefined;
  if (agent === "gone") return { to: "stopped", reason: "agent process is gone" };
  const silent = `no activity since ${heartbeat ?? "ever"}`;
  if (attention === "working" && isStale(config, heartbeat, now)) {
    return agent === "alive" ? { to: "idle", reason: `${silent}, agent still running` } : { to: "stopped", reason: silent };
  }
  if (attention === "background" && agent === "unknown" && isStale(config, heartbeat, now, config.backgroundStaleMinutes)) {
    return { to: "stopped", reason: silent };
  }
  return undefined;
}

/**
 * The attention sync judges for an issue. When the holder session is on this machine its own
 * value counts, not the board's: the board may show a fallback option (a Project without the
 * newer options shows background as working), and a paused session stays paused while a task
 * re-invoked it. Without a local session, the board's value. Pure.
 */
export function judgedAttention(
  config: Config,
  boardName: string | undefined,
  session?: Pick<SessionState, "attention" | "paused">,
): Attention | undefined {
  // an ended session whose last flush did not land: the board's value is what needs fixing
  if (!session || session.attention === "stopped") return attentionFromName(config, boardName);
  if (session.paused) return "paused";
  return session.attention;
}

/**
 * Writes sync's verdict to the local session (D11), unless the session changed since sync read it
 * (`judged`, the copy sync judged) or has changes its flusher has not sent yet: then the session is
 * newer than the verdict and is left alone (returns false). An agent process that is gone cannot
 * change it any more. Version and attentionChangedAt move as with any change; sync writes the
 * board itself, so the new version counts as flushed. Mutates `s` only.
 */
export function applyVerdictLocally(
  s: SessionState,
  judged: Pick<SessionState, "version" | "attention" | "paused">,
  to: "idle" | "stopped",
  agent: ProcessState,
  now: Date,
): boolean {
  if (agent !== "gone") {
    const unchanged = s.version === judged.version && s.attention === judged.attention && !!s.paused === !!judged.paused;
    // an ended session (stopped) has no flusher left to send what is pending: sync does it
    if (!unchanged || (s.version !== s.flushedVersion && s.attention !== "stopped")) return false;
  }
  if (s.attention !== to) {
    s.attention = to;
    s.attentionChangedAt = now.toISOString();
  }
  if (to === "stopped") s.paused = false;
  const wasFlushed = s.version === s.flushedVersion;
  s.version += 1;
  if (wasFlushed) s.flushedVersion = s.version;
  return true;
}

export interface SyncReport {
  toValidation: { issue: string; reason: string }[];
  waiting: { issue: string; reason: string }[];
  idle: { issue: string; reason: string }[];
  stopped: { issue: string; reason: string }[];
  /** One line per run when the attention field lacks an option and a fallback was written (D9). */
  notes: string[];
}

export async function sync(config: Config, opts: { now?: Date; processes?: ProcessInfo[] } = {}): Promise<SyncReport> {
  const now = opts.now ?? new Date();
  const f = config.fields;
  const project = await getProject(config.project.owner, config.project.number);
  const items = await listProjectItems(project, fieldNames(config));
  const boardOptions = config.board ? project.fields.get(config.board.field)?.options : undefined;
  const attentionOptions = project.fields.get(f.attention)?.options;
  const report: SyncReport = { toValidation: [], waiting: [], idle: [], stopped: [], notes: [] };
  const writes: FieldWrite[] = [];
  let fallbackNoted = false;
  const cards: { ref: { owner: string; repo: string; number: number }; reason: string }[] = [];

  let releases: ReleaseInfo[] | undefined;
  if (config.validation.ready === "release-after-merge" && items.some((i) => i.values[f.stage] === config.stages.review)) {
    releases = await latestReleases(config.validation.release!.repo);
  }

  // local sessions whose agent process is known: alive or gone
  const local = new Map(listSessions().map((s) => [sessionKey(s), s]));
  const processes = opts.processes ?? ([...local.values()].some((s) => s.agentPid) ? listProcesses() : []);
  // session id → the value written to it, or false when it was newer than the verdict
  const localVerdicts = new Map<string, "idle" | "stopped" | false>();

  for (const item of items) {
    const key = formatRef(item);
    const v = item.values;

    if (v[f.stage] === config.stages.review) {
      const r = readiness(config, await issuePullRequests(item, config.branchPattern), releases);
      if (r.ready) {
        writes.push({ itemId: item.itemId, field: f.stage, option: config.stages.validation });
        writes.push({ itemId: item.itemId, field: f.attention, option: config.attention.stopped });
        const target = config.board?.map.validation;
        if (config.board && target && boardOptions) {
          const column = forwardColumn(boardOptions, v[config.board.field], target);
          if (column) writes.push({ itemId: item.itemId, field: config.board.field, option: column });
        }
        cards.push({ ref: item, reason: r.reason });
        report.toValidation.push({ issue: key, reason: r.reason });
        moveLocalSessions(key, "validation");
        continue;
      }
      report.waiting.push({ issue: key, reason: r.reason });
    }

    // attention: only a live session can be working, waiting, in background or paused
    const attention = v[f.attention];
    if (attention && attention !== config.attention.stopped) {
      const holder = v[f.session];
      const session = holder ? local.get(holder) : undefined;
      const agent: ProcessState =
        session?.agentPid && processes.length ? (agentAlive(processes, session.agentPid) ? "alive" : "gone") : "unknown";
      // the local session's own value and last activity when it is on this machine (never the fallback board name)
      const judged = judgedAttention(config, attention, session);
      const heartbeat = session && !(Date.parse(session.lastActivity) <= Date.parse(v[f.heartbeat] ?? "")) ? session.lastActivity : v[f.heartbeat];
      const verdict = attentionVerdict(config, judged, heartbeat, now, agent);
      if (verdict) {
        if (session) {
          // the local session follows (D11), once for all its issues; a session that moved on
          // meanwhile is newer than the verdict, and its issues are left to its flusher
          if (!localVerdicts.has(session.id)) {
            let ok = false;
            updateSession(session.id, (s) => {
              if (s) ok = applyVerdictLocally(s, session, verdict.to, agent, now);
              return s;
            });
            localVerdicts.set(session.id, ok ? verdict.to : false);
          }
          if (localVerdicts.get(session.id) !== verdict.to) continue;
        }
        const option = attentionOption(config, verdict.to, attentionOptions);
        if (option.fallback && !fallbackNoted) {
          report.notes.push(`field "${f.attention}" has no option "${config.attention[verdict.to]}": wrote "${option.name}" instead. Run \`ai-session-flow init\` to add the missing options.`);
          fallbackNoted = true;
        }
        if (option.name !== attention) writes.push({ itemId: item.itemId, field: f.attention, option: option.name });
        report[verdict.to].push({ issue: key, reason: verdict.reason });
      }
    }
  }

  await writeFields(project, writes);
  // the card is posted again (a notification): someone has to start the validation
  for (const c of cards) {
    await publishCard(c.ref, { stage: config.stages.validation, events: [`✅ ready to validate — ${c.reason}`], at: now.toISOString() }, { notify: true });
  }
  return report;
}

/** Sessions on this machine that hold the issue follow it to the new stage. */
function moveLocalSessions(key: string, stage: "validation"): void {
  for (const s of listSessions()) {
    const issue = s.issues[key];
    if (!issue || issue.lost || issue.max === "abandoned") continue;
    updateSession(s.id, (x) => {
      const i = x?.issues[key];
      if (i) {
        i.max = stage;
        i.active = [stage];
      }
      return x;
    });
  }
}

const SYNC_INTERVAL_MS = 5 * 60_000;

/** Sync at most every few minutes per machine (it runs at every session start). */
export async function syncIfDue(config: Config, now = new Date()): Promise<SyncReport | undefined> {
  const file = join(stateDir(), `last-sync-${config.project.owner}-${config.project.number}`);
  if (existsSync(file) && now.getTime() - Number(readFileSync(file, "utf8")) < SYNC_INTERVAL_MS) return undefined;
  writeFileSync(file, String(now.getTime()));
  return sync(config, { now });
}
