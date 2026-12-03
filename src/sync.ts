/**
 * Reconciliation (spec §9): what changes while no session is writing.
 * - review → validation when the work is ready to validate (merged, and the release when required);
 * - a session whose agent is gone, or that stopped working long ago, becomes ⚪ stopped.
 * Runs from `ai-session-flow sync`, at session start (async hook) and in the scheduled workflow.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentAlive, listProcesses, type ProcessInfo } from "./agent-process.js";
import type { Config } from "./config.js";
import { fieldNames, isStale } from "./flush.js";
import { formatRef } from "./issue-ref.js";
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
import { listSessions, sessionKey, stateDir, updateSession } from "./state.js";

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

export interface SyncReport {
  toValidation: { issue: string; reason: string }[];
  waiting: { issue: string; reason: string }[];
  stopped: { issue: string; reason: string }[];
}

export async function sync(config: Config, opts: { now?: Date; processes?: ProcessInfo[] } = {}): Promise<SyncReport> {
  const now = opts.now ?? new Date();
  const f = config.fields;
  const project = await getProject(config.project.owner, config.project.number);
  const items = await listProjectItems(project, fieldNames(config));
  const boardOptions = config.board ? project.fields.get(config.board.field)?.options : undefined;
  const report: SyncReport = { toValidation: [], waiting: [], stopped: [] };
  const writes: FieldWrite[] = [];
  const cards: { ref: { owner: string; repo: string; number: number }; reason: string }[] = [];

  let releases: ReleaseInfo[] | undefined;
  if (config.validation.ready === "release-after-merge" && items.some((i) => i.values[f.stage] === config.stages.review)) {
    releases = await latestReleases(config.validation.release!.repo);
  }

  // local sessions whose agent process is known: alive or gone
  const local = new Map(listSessions().map((s) => [sessionKey(s), s]));
  const processes = opts.processes ?? ([...local.values()].some((s) => s.agentPid) ? listProcesses() : []);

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

    // attention: only a live session can be working or waiting
    const attention = v[f.attention];
    if (attention && attention !== config.attention.stopped) {
      const holder = v[f.session];
      const session = holder ? local.get(holder) : undefined;
      let reason: string | undefined;
      if (session?.agentPid && processes.length && !agentAlive(processes, session.agentPid)) {
        reason = "agent process is gone";
      } else if (attention === config.attention.working && isStale(config, v[f.heartbeat], now)) {
        // a session waiting for the person can stay idle for hours: only "working" goes stale
        reason = `no activity since ${v[f.heartbeat] ?? "ever"}`;
      }
      if (reason) {
        writes.push({ itemId: item.itemId, field: f.attention, option: config.attention.stopped });
        report.stopped.push({ issue: key, reason });
        if (session) {
          updateSession(session.id, (s) => {
            if (s) s.attention = "stopped";
            return s;
          });
        }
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
