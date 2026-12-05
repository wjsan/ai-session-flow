/**
 * Claude Code hooks (spec §10). Every hook only changes the local session file
 * and returns; a detached flusher writes to GitHub. A hook never blocks the
 * agent: every path exits 0.
 */
import { compilePatterns, classifyTool } from "./classify.js";
import { findConfigPath, parseConfig, type Config } from "./config.js";
import { findAgentPid, listProcesses } from "./agent-process.js";
import { flushLoop, flushOnce } from "./flush.js";
import { syncIfDue } from "./sync.js";
import { gitInfo } from "./git.js";
import { applyEffect, issueInPrompt, queueCard, queueLink, requestBind, setAttention, touch, usable } from "./local.js";
import { toolStdout } from "./link.js";
import { oneLine, parseBindMarkers, summarize } from "./card.js";
import { loadSession, newSession, updateSession, type SessionState } from "./state.js";
import { attentionAtStop, backgroundRunning, isPauseCommand, startsBackground } from "./attention.js";
import { readFileSync } from "node:fs";

export interface HookInput {
  session_id: string;
  cwd?: string;
  hook_event_name: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  /** PostToolUse: what the tool returned (for shell tools, an object with stdout). */
  tool_response?: unknown;
  notification_type?: string;
  reason?: string;
  last_assistant_message?: string;
  prompt?: string;
  /** Stop: the background tasks of the session (id, type, status, …); absent in older Claude Code. */
  background_tasks?: unknown[];
  /** StopFailure: the API error that ended the turn (rate_limit, server_error, …). */
  error?: unknown;
}

export interface HookOutput {
  /** Printed to stdout. */
  stdout?: string;
}

const AGENT = "claude-code";

/** Path of the CLI script, for the commands suggested to the agent. */
let scriptPath = process.argv[1] ?? "ai-session-flow";

/** Handles one hook event. Returns what to print; never throws for the agent's sake (the caller catches). */
export function handleHook(input: HookInput, script: string, now = new Date()): HookOutput {
  if (!input?.session_id || !input.hook_event_name) return {};
  scriptPath = script;
  const event = input.hook_event_name;
  const cwd = input.cwd ?? process.cwd();

  let config: Config | undefined;
  const session = updateSession(input.session_id, (s) => {
    if (!s) {
      // a session is tracked only where a config exists
      const path = findConfigPath(cwd);
      if (!path) return undefined;
      s = newSession(AGENT, input.session_id, cwd, path);
    }
    if (!s.configPath) return s;
    config = parseConfig(readFileSync(s.configPath, "utf8"), s.configPath);
    applyEvent(s, config, input, now);
    return s;
  });
  if (!session || !config) return {};

  switch (event) {
    case "SessionStart":
      return { stdout: sessionStartContext(session, config, script) };
    case "UserPromptSubmit":
      // the pause command needs no model turn: stop the prompt here (zero tokens)
      if (isPauseCommand(input.prompt)) {
        return { stdout: JSON.stringify({ decision: "block", reason: "ai-session-flow: session paused on the board (🟣). Your next prompt resumes it." }) };
      }
      return { stdout: takeNotices(session.id) };
    case "PostToolUse": {
      const notices = takeNotices(session.id);
      return notices ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notices } }) } : {};
    }
    default:
      return {};
  }
}

/**
 * The local effect of one hook event (attention per spec §4, stages, card, bind). No network.
 * Exported for the unit tests.
 */
export function applyEvent(s: SessionState, config: Config, input: HookInput, now: Date): void {
  switch (input.hook_event_name) {
    case "SessionStart":
      // a new, resumed or cleared session starts unpaused; a compaction keeps the pause
      if (input.source !== "compact") s.paused = false;
      setAttention(s, "working", now);
      return;
    case "UserPromptSubmit":
      s.backgroundTurn = false;
      if (isPauseCommand(input.prompt)) {
        // the pause command itself must not resume the session (D5)
        s.paused = true;
        setAttention(s, "paused", now, true);
        return;
      }
      s.paused = false;
      s.promptTurn = true;
      setAttention(s, "working", now);
      s.lastPrompt = oneLine(input.prompt) ?? s.lastPrompt;
      // the person names the issue: bind it while the session has none
      if (!Object.values(s.issues).some(usable)) {
        const g = gitInfo(input.cwd ?? s.cwd);
        const key = issueInPrompt(input.prompt, g?.owner && g.repo ? { owner: g.owner, repo: g.repo } : undefined, config);
        if (key) requestBind(s, key, { force: false, comment: true }, now);
      }
      return;
    case "PermissionRequest":
      // someone is needed now, even in a paused session (the flag stays for the next end of turn)
      setAttention(s, "waiting", now);
      return;
    case "Notification":
      if (input.notification_type === "permission_prompt" || input.notification_type === "elicitation_dialog") {
        setAttention(s, "waiting", now);
      } else if (input.notification_type === "idle_prompt") {
        // "nobody typed for a while" says nothing new about a paused session or one waiting for its own work (D4)
        // a pending permission prompt (waiting) in a paused session stays: someone is needed now
        if (s.paused) {
          if (s.attention === "working") setAttention(s, "paused", now);
          else touch(s, now);
        } else if (s.attention === "background") touch(s, now);
        else setAttention(s, "waiting", now);
      }
      return;
    case "Stop": {
      const value = attentionAtStop(s.paused, backgroundRunning(input.background_tasks, s.backgroundTurn, s.promptTurn));
      // back to paused after a task re-invoked the agent: written at once, like the pause itself
      setAttention(s, value, now, value === "paused");
      s.backgroundTurn = false;
      s.promptTurn = false;
      // an explicit bind written in the reply (no tool call, nothing to approve)
      for (const key of parseBindMarkers(input.last_assistant_message)) requestBind(s, key, { force: false, comment: true }, now);
      queueTurnCards(s, input, now);
      return;
    }
    case "StopFailure":
      // the turn ended with an API error: the person has to retry (D3)
      setAttention(s, "waiting", now);
      s.backgroundTurn = false;
      s.promptTurn = false;
      queueTurnCards(s, input, now);
      return;
    case "SessionEnd":
      s.paused = false;
      s.backgroundTurn = false;
      s.promptTurn = false;
      setAttention(s, "stopped", now, true);
      return;
    case "PostToolUse": {
      setAttention(s, "working", now);
      if (startsBackground(input.tool_input, input.tool_response)) s.backgroundTurn = true;
      const shellCwd = input.cwd ?? s.cwd;
      for (const effect of classifyTool(input.tool_name ?? "", input.tool_input, compilePatterns(config.classify))) {
        const where = effect.kind === "edit" ? effect.path || shellCwd : (effect.cwd ?? shellCwd);
        const git = gitInfo(where);
        const key = applyEffect(s, config, effect, git, now);
        if (effect.kind === "review") queueLink(s, config, key, effect.command, toolStdout(input.tool_response), git, now, input.tool_name === "PowerShell" ? "powershell" : "posix");
      }
      return;
    }
    default:
      touch(s, now);
  }
}

/** The turn is over: the card of every issue whose stage advanced gets the request and the reply. */
function queueTurnCards(s: SessionState, input: HookInput, now: Date): void {
  const report = summarize(input.last_assistant_message);
  for (const [key, issue] of Object.entries(s.issues)) {
    if (issue.card && !issue.lost) queueCard(s, key, { request: s.lastPrompt, report }, now);
  }
}

function takeNotices(id: string): string {
  let notices: string[] = [];
  updateSession(id, (s) => {
    if (!s) return s;
    notices = s.notices;
    s.notices = [];
    return s;
  });
  return formatNotices(notices);
}

/**
 * Token budget (everything a hook gives the model costs tokens in every later request):
 * the session start context and the notices are capped, and a unit test holds them to it.
 */
export const CONTEXT_BUDGET = { sessionStart: 1500, notices: 1200 } as const;
const MAX_NOTICES = 3;
const MAX_NOTICE_CHARS = 350;

export function formatNotices(notices: string[]): string {
  if (!notices.length) return "";
  const shown = notices.slice(-MAX_NOTICES).map((n) => `ai-session-flow: ${n.length > MAX_NOTICE_CHARS ? n.slice(0, MAX_NOTICE_CHARS - 1) + "…" : n}`);
  if (notices.length > MAX_NOTICES) shown.unshift(`ai-session-flow: ${notices.length - MAX_NOTICES} older notice(s) omitted.`);
  return shown.join("\n");
}

/** The command the agent runs to call the CLI, with forward slashes so it works in any shell. */
export function cliCommand(script: string): string {
  return `node "${script.replace(/\\/g, "/")}"`;
}

export function sessionStartContext(s: SessionState, config: Config, script: string): string {
  const cli = cliCommand(script);
  const bound = Object.entries(s.issues).filter(([, i]) => usable(i));
  const listed = bound.slice(0, 5).map(([k, i]) => `${k} (${i.max})`).join(", ") + (bound.length > 5 ? ` and ${bound.length - 5} more` : "");
  // Facts only, nothing that changes how the agent works or writes (no extra tokens per turn).
  const lines = [
    `ai-session-flow tracks this session on the GitHub Project ${config.project.owner}/${config.project.number} (session id ${s.id}).`,
    bound.length ? `Bound issues: ${listed}. Focus: ${s.focus ?? "none"}.` : "No issue is bound yet; every session must be bound to one.",
    "Stages, attention and the issue's status card are updated automatically from your tool calls. An issue is bound when you switch to or work on a branch named after it (e.g. 42-slug), or when the person names it (#N, owner/repo#N, URL) while none is bound.",
    "If it is unclear which issue the work is for, ask the person. Never write tracking notes in your replies.",
    `When validation is finished: ${cli} stage done --session ${s.id}. Other commands: focus, abandon, sync, status.`,
  ];
  return lines.join("\n");
}

/**
 * The async hook: sends the session to GitHub without blocking the agent.
 * At session end there may be no later chance, so it flushes once right away.
 */
export async function handleFlushHook(input: HookInput): Promise<void> {
  if (!input?.session_id) return;
  const s0 = loadSession(input.session_id);
  if (!s0 && !findConfigPath(input.cwd ?? process.cwd())) return; // not a tracked folder
  // runs in parallel with the synchronous hook, which creates the session at its first event
  let s = s0;
  for (let i = 0; !s && i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    s = loadSession(input.session_id);
  }
  if (!s?.configPath) return;
  if (input.hook_event_name === "SessionEnd") {
    await flushOnce(s.id);
    return;
  }
  if (input.hook_event_name === "SessionStart") {
    // who is the agent process (for liveness), then reconcile the board (at most every few minutes)
    const pid = findAgentPid(listProcesses());
    if (pid) {
      updateSession(s.id, (x) => {
        if (x) x.agentPid = pid;
        return x;
      });
    }
    await syncIfDue(parseConfig(readFileSync(s.configPath, "utf8"), s.configPath));
  }
  // No dirty check here: this hook runs in parallel with the synchronous one, which may not have
  // written the change yet. The flusher waits a moment, then exits at once if there is nothing to send.
  await flushLoop(s.id);
}
