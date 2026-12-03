import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Attention, ProgressStage } from "./stages.js";

export interface IssueState {
  max: ProgressStage | "abandoned";
  active: ProgressStage[];
  /** Project item id, cached after the first lookup. */
  itemId?: string;
}

export interface SessionState {
  id: string;
  agent: string;
  machine: string;
  cwd: string;
  startedAt: string;
  lastActivity: string;
  attention: Attention;
  /** Issue the session acts on when no branch tells otherwise (spec §6). */
  focus?: string;
  issues: Record<string, IssueState>;
}

export function stateDir(): string {
  return process.env.AI_SESSION_FLOW_HOME ?? join(homedir(), ".ai-session-flow");
}

function sessionsDir(): string {
  const dir = join(stateDir(), "sessions");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** `agent:machine:id`, the value written to the Session field (the lock). */
export function sessionKey(s: Pick<SessionState, "agent" | "machine" | "id">): string {
  return `${s.agent}:${s.machine}:${s.id}`;
}

export function newSession(agent: string, id?: string, cwd = process.cwd()): SessionState {
  const now = new Date().toISOString();
  return {
    id: id ?? randomUUID(),
    agent,
    machine: hostname(),
    cwd,
    startedAt: now,
    lastActivity: now,
    attention: "working",
    issues: {},
  };
}

export function loadSession(id: string): SessionState | undefined {
  const file = join(sessionsDir(), `${safeName(id)}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as SessionState;
}

export function saveSession(session: SessionState): void {
  const file = join(sessionsDir(), `${safeName(session.id)}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(session, null, 2));
  renameSync(tmp, file);
  writeFileSync(join(stateDir(), "current"), session.id);
}

export function listSessions(): SessionState[] {
  return readdirSync(sessionsDir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(sessionsDir(), f), "utf8")) as SessionState)
    .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
}

/**
 * Session to act on: --session, then AI_SESSION_FLOW_SESSION, then the last one used on this machine.
 * The last-used fallback is for a person typing commands; with several sessions on one machine it can
 * pick the wrong one, so agents and hooks must always pass the id.
 */
export function resolveSession(explicit?: string): SessionState {
  let id = explicit ?? process.env.AI_SESSION_FLOW_SESSION;
  if (!id) {
    id = readCurrent();
    if (id) console.error(`note: no --session given; using the last session used on this machine (${id}).`);
  }
  if (!id) throw new Error("No session. Run `ai-session-flow start` first, or pass --session <id>.");
  const session = loadSession(id);
  if (!session) throw new Error(`Session ${id} not found on this machine.`);
  return session;
}

function readCurrent(): string | undefined {
  const file = join(stateDir(), "current");
  return existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined;
}
