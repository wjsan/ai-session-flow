/**
 * Claude Code hooks (spec §10). Every hook only changes the local session file
 * and returns; a detached flusher writes to GitHub. A hook never blocks the
 * agent: every path exits 0.
 */
import { compilePatterns, classifyTool } from "./classify.js";
import { findConfigPath, parseConfig, type Config } from "./config.js";
import { flushLoop, flushOnce } from "./flush.js";
import { gitInfo } from "./git.js";
import { applyEffect, setAttention, touch, usable } from "./local.js";
import { loadSession, newSession, updateSession, type SessionState } from "./state.js";
import { readFileSync } from "node:fs";

export interface HookInput {
  session_id: string;
  cwd?: string;
  hook_event_name: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  notification_type?: string;
  reason?: string;
}

export interface HookOutput {
  /** Printed to stdout. */
  stdout?: string;
}

const AGENT = "claude-code";

/** Handles one hook event. Returns what to print; never throws for the agent's sake (the caller catches). */
export function handleHook(input: HookInput, script: string, now = new Date()): HookOutput {
  if (!input?.session_id || !input.hook_event_name) return {};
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
    s.agentPid = process.ppid;
    applyEvent(s, config, input, now);
    return s;
  });
  if (!session || !config) return {};

  switch (event) {
    case "SessionStart":
      return { stdout: sessionStartContext(session, config, script) };
    case "UserPromptSubmit":
      return { stdout: takeNotices(session.id) };
    case "PostToolUse": {
      const notices = takeNotices(session.id);
      return notices ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notices } }) } : {};
    }
    default:
      return {};
  }
}

function applyEvent(s: SessionState, config: Config, input: HookInput, now: Date): void {
  switch (input.hook_event_name) {
    case "SessionStart":
      setAttention(s, "working", now);
      return;
    case "UserPromptSubmit":
      setAttention(s, "working", now);
      return;
    case "PermissionRequest":
      setAttention(s, "waiting", now);
      return;
    case "Notification":
      if (input.notification_type === "permission_prompt" || input.notification_type === "idle_prompt" || input.notification_type === "elicitation_dialog") {
        setAttention(s, "waiting", now);
      }
      return;
    case "Stop":
      setAttention(s, "waiting", now);
      return;
    case "SessionEnd":
      setAttention(s, "stopped", now, true);
      return;
    case "PostToolUse": {
      setAttention(s, "working", now);
      const shellCwd = input.cwd ?? s.cwd;
      for (const effect of classifyTool(input.tool_name ?? "", input.tool_input, compilePatterns(config.classify))) {
        const where = effect.kind === "edit" ? effect.path || shellCwd : (effect.cwd ?? shellCwd);
        applyEffect(s, config, effect, gitInfo(where), now);
      }
      return;
    }
    default:
      touch(s, now);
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
  return notices.length ? notices.map((n) => `ai-session-flow: ${n}`).join("\n") : "";
}

/** The command the agent runs to call the CLI, with forward slashes so it works in any shell. */
export function cliCommand(script: string): string {
  return `node "${script.replace(/\\/g, "/")}"`;
}

function sessionStartContext(s: SessionState, config: Config, script: string): string {
  const cli = cliCommand(script);
  const bound = Object.entries(s.issues).filter(([, i]) => usable(i));
  const lines = [
    `ai-session-flow tracks this session on the GitHub Project ${config.project.owner}/${config.project.number} (session id ${s.id}).`,
    bound.length
      ? `Bound issues: ${bound.map(([k, i]) => `${k} (${i.max})`).join(", ")}. Focus: ${s.focus ?? "none"}.`
      : "No issue is bound yet. Every session must be bound to at least one issue.",
    "Stages and attention are updated automatically from your tool calls. Working on a branch named after an issue (e.g. 42-slug) binds that issue.",
    `To bind an issue explicitly (ask the person if it is unclear which one): ${cli} bind <owner/repo#N> --session ${s.id}`,
    `Stages the hooks cannot see are set explicitly, e.g. when validation is finished: ${cli} stage done --session ${s.id}`,
    `Other commands: focus <issue>, abandon [<issue>], status (always pass --session ${s.id}).`,
  ];
  return lines.join("\n");
}

/**
 * The async hook: sends the session to GitHub without blocking the agent.
 * At session end there may be no later chance, so it flushes once right away.
 */
export async function handleFlushHook(input: HookInput): Promise<void> {
  if (!input?.session_id) return;
  const s = loadSession(input.session_id);
  if (!s?.configPath) return;
  if (input.hook_event_name === "SessionEnd") {
    await flushOnce(s.id);
    return;
  }
  // No dirty check here: this hook runs in parallel with the synchronous one, which may not have
  // written the change yet. The flusher waits a moment, then exits at once if there is nothing to send.
  await flushLoop(s.id);
}
