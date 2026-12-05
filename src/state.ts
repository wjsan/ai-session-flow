import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Attention, ProgressStage } from "./stages.js";
import type { LinkRequest } from "./link.js";

export interface IssueState {
  max: ProgressStage | "abandoned";
  active: ProgressStage[];
  /** Project item and issue node ids, cached after the first lookup. */
  itemId?: string;
  issueId?: string;
  /** Bind requested and not yet done on GitHub (the flusher takes the lock). */
  bind?: { force: boolean; comment: boolean };
  /** Release requested: write abandoned/stopped and clear the lock. */
  release?: boolean;
  /** Another session holds the issue: this session no longer writes to it. */
  lost?: boolean;
  /** Root of the local repository whose branch is named after the issue (for the checkpoint push). */
  root?: string;
  /** Card update waiting to be published (spec §8): events, and the last request/report of the turn. */
  card?: { events: string[]; request?: string; report?: string; notify?: boolean; immediate?: boolean; at: string };
  /**
   * Pull requests to link to the issue (`link.pull_request`), queued by the hook after each `gh pr create`:
   * the URL from the command's output, else the repository and branch it ran on. One entry per pull
   * request (see linkKey); the flusher claims an entry and tries it once.
   */
  linkPrs?: LinkRequest[];
}

export interface SessionState {
  id: string;
  agent: string;
  machine: string;
  cwd: string;
  /** Config file the session uses (found from its cwd when it started). */
  configPath?: string;
  startedAt: string;
  lastActivity: string;
  attention: Attention;
  attentionChangedAt: string;
  /** Write attention without waiting for the debounce (explicit commands, session end). */
  attentionImmediate?: boolean;
  /**
   * The person paused the session on purpose: tool use still shows working, but every end of
   * turn shows paused again. Only a prompt or an explicit attention command clears it.
   */
  paused?: boolean;
  /**
   * The current turn started a background task. Only read when the Stop event has no
   * `background_tasks` list (older Claude Code); cleared at every prompt and end of turn.
   */
  backgroundTurn?: boolean;
  /**
   * The current turn started from a person's prompt (set at UserPromptSubmit, cleared at every end
   * of turn). A turn without it was started by a finished background task or a wake-up.
   */
  promptTurn?: boolean;
  /** The "missing attention option" notice was already given to this session (once per session). */
  attentionFallbackNoticed?: boolean;
  /** Process id of the agent itself (found among the hook's ancestors), for liveness checks on this machine. */
  agentPid?: number;
  /** Issue the session acts on when no branch tells otherwise (spec §6). */
  focus?: string;
  issues: Record<string, IssueState>;
  /** Incremented at every local change; the flusher runs until flushedVersion catches up. */
  version: number;
  flushedVersion: number;
  /** The person's last prompt, one line, for the card. */
  lastPrompt?: string;
  /** Messages for the agent/person, shown by the next hook (e.g. a lost lock). */
  notices: string[];
}

export function stateDir(): string {
  return process.env.AI_SESSION_FLOW_HOME ?? join(homedir(), ".ai-session-flow");
}

export function sessionsDir(): string {
  const dir = join(stateDir(), "sessions");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** `agent:machine:id`, the value written to the Session field (the lock). */
export function sessionKey(s: Pick<SessionState, "agent" | "machine" | "id">): string {
  return `${s.agent}:${s.machine}:${s.id}`;
}

export function newSession(agent: string, id?: string, cwd = process.cwd(), configPath?: string): SessionState {
  const now = new Date().toISOString();
  return {
    id: id ?? randomUUID(),
    agent,
    machine: hostname(),
    cwd,
    configPath,
    startedAt: now,
    lastActivity: now,
    attention: "working",
    attentionChangedAt: now,
    issues: {},
    version: 0,
    flushedVersion: 0,
    notices: [],
  };
}

function sessionFile(id: string): string {
  return join(sessionsDir(), `${safeName(id)}.json`);
}

export function loadSession(id: string): SessionState | undefined {
  const file = sessionFile(id);
  if (!existsSync(file)) return undefined;
  return migrate(JSON.parse(readFileSync(file, "utf8")));
}

/** Fills fields added after a session file was written by an older version. */
function migrate(s: SessionState): SessionState {
  s.attentionChangedAt ??= s.lastActivity;
  s.version ??= 0;
  s.flushedVersion ??= 0;
  s.notices ??= [];
  for (const issue of Object.values(s.issues ?? {})) {
    // 0.5.0-dev kept one request per issue in `linkPr`
    const old = (issue as IssueState & { linkPr?: LinkRequest & { cwd?: string } }).linkPr;
    if (old) {
      const { url, repo, branch, at } = old;
      issue.linkPrs = [...(issue.linkPrs ?? []), { url, repo, branch, at }];
      delete (issue as { linkPr?: unknown }).linkPr;
    }
  }
  return s;
}

function writeSession(session: SessionState): void {
  const file = sessionFile(session.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(session, null, 2));
  // Windows refuses to replace a file another process is reading at that moment: retry briefly
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e: any) {
      if ((e?.code !== "EPERM" && e?.code !== "EBUSY" && e?.code !== "EACCES") || attempt >= 50) throw e;
      sleepSync(10);
    }
  }
}

export function saveSession(session: SessionState): void {
  withFileLock(sessionFile(session.id) + ".lock", () => writeSession(session));
  writeFileSync(join(stateDir(), "current"), session.id);
}

/**
 * Read-modify-write of a session file under a lock: hooks of parallel tool calls
 * run at the same time and must not lose each other's changes.
 */
export function updateSession(
  id: string,
  fn: (s: SessionState | undefined) => SessionState | undefined,
): SessionState | undefined {
  return withFileLock(sessionFile(id) + ".lock", () => {
    const next = fn(loadSession(id));
    if (next) writeSession(next);
    return next;
  });
}

export function listSessions(): SessionState[] {
  return readdirSync(sessionsDir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => migrate(JSON.parse(readFileSync(join(sessionsDir(), f), "utf8")) as SessionState))
    .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
}

/**
 * Session to act on: --session, then AI_SESSION_FLOW_SESSION, then CLAUDE_CODE_SESSION_ID (set by
 * Claude Code in the agent's shell and in `!` commands, so a command typed there acts on its own
 * session), then the last one used on this machine. The last-used fallback is for a person typing
 * commands; with several sessions on one machine it can pick the wrong one, so agents and hooks
 * must always pass the id.
 */
export function resolveSession(explicit?: string, env: NodeJS.ProcessEnv = process.env): SessionState {
  let id = explicit ?? (env.AI_SESSION_FLOW_SESSION || undefined);
  const fromClaude = !id && !!env.CLAUDE_CODE_SESSION_ID;
  if (fromClaude) id = env.CLAUDE_CODE_SESSION_ID;
  if (!id) {
    id = readCurrent();
    if (id) console.error(`note: no --session given; using the last session used on this machine (${id}).`);
  }
  if (!id) throw new Error("No session. Run `ai-session-flow start` first, or pass --session <id>.");
  const session = loadSession(id);
  if (!session) {
    // the variable is inherited by every process the agent starts, so it may name another session
    if (fromClaude) throw new Error(`Session ${id} (from CLAUDE_CODE_SESSION_ID) not found on this machine. Pass --session <id> to choose the session.`);
    throw new Error(`Session ${id} not found on this machine.`);
  }
  return session;
}

function readCurrent(): string | undefined {
  const file = join(stateDir(), "current");
  return existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined;
}

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 15000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileLock<T>(lockPath: string, fn: () => T): T {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx"));
      break;
    } catch (e: any) {
      // Windows answers EPERM/EBUSY while the previous lock file is being deleted
      if (e?.code !== "EEXIST" && e?.code !== "EPERM" && e?.code !== "EBUSY") throw e;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue; // the lock vanished between the two calls
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lockPath}.`);
      sleepSync(10 + Math.random() * 20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone
    }
  }
}

/** True if a process with this pid is running. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}
