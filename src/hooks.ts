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
import { applyEffect, requestBind, requestCheckpoint, setAttention, touch, usable } from "./local.js";
import { checkpointTemplate, parseMarkers } from "./checkpoint.js";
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
  last_assistant_message?: string;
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
    case "Stop": {
      setAttention(s, "waiting", now);
      // binds and checkpoints the agent wrote in its reply (no tool call, nothing to approve)
      const markers = parseMarkers(input.last_assistant_message);
      for (const key of markers.binds) requestBind(s, key, { force: false, comment: true }, now);
      for (const c of markers.checkpoints) {
        if (!requestCheckpoint(s, c.key, c.summary, now)) s.notices.push(`the checkpoint for ${c.key} was not published: this session does not hold that issue.`);
      }
      return;
    }
    case "SessionEnd":
      setAttention(s, "stopped", now, true);
      return;
    case "PostToolUse": {
      setAttention(s, "working", now);
      const shellCwd = input.cwd ?? s.cwd;
      for (const effect of classifyTool(input.tool_name ?? "", input.tool_input, compilePatterns(config.classify))) {
        const where = effect.kind === "edit" ? effect.path || shellCwd : (effect.cwd ?? shellCwd);
        const before = Object.fromEntries(Object.entries(s.issues).map(([k, i]) => [k, i.max]));
        const key = applyEffect(s, config, effect, gitInfo(where), now);
        const issue = key ? s.issues[key] : undefined;
        if (key && issue && before[key] !== undefined && before[key] !== issue.max) {
          // the person (or another agent) may continue elsewhere: keep the checkpoint current (spec §8)
          s.notices.push(
            `the stage of ${key} is now ${config.stages[issue.max]}. At the end of your final message of this turn, add this checkpoint block ` +
              `(a few lines; the plugin publishes it on the issue and pushes the branch, no command needed):
${checkpointTemplate(key)}`,
          );
        }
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
    "To bind an issue explicitly (ask the person if it is unclear which one), write this line anywhere in your reply: <!-- ai-session-flow:bind owner/repo#N -->",
    `Stages the hooks cannot see are set explicitly, e.g. when validation is finished: ${cli} stage done --session ${s.id}`,
    "When the stage changes you will be asked to end your reply with a short checkpoint block; the plugin publishes it on the issue (so another session or machine can continue) and pushes the branch.",
    `Other commands: focus <issue>, abandon [<issue>], sync, status (always pass --session ${s.id}).`,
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
