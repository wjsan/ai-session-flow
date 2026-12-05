/**
 * Attention rules that are not tied to one module (spec §4): how an end of turn is read,
 * the pause command, and the fallback for Project fields that lack the newer options.
 * Pure functions only.
 */
import type { Config } from "./config.js";
import { ATTENTION_FALLBACK, type Attention } from "./stages.js";

/** A background task as Claude Code lists it in the Stop input. */
export interface BackgroundTask {
  id?: string;
  type?: string;
  status?: string;
  description?: string;
  command?: string;
}

/**
 * Statuses that mean a background task is over. Anything else (running, pending, an unknown
 * or missing status) counts as still running: showing 🔵 a bit too long is better than
 * telling the person the session waits for them while work is still going on.
 */
const FINISHED_TASK_STATUSES = new Set([
  "completed",
  "complete",
  "succeeded",
  "success",
  "done",
  "finished",
  "exited",
  "failed",
  "failure",
  "error",
  "errored",
  "killed",
  "stopped",
  "cancelled",
  "canceled",
  "aborted",
  "terminated",
  "timeout",
  "timed_out",
]);

export function taskFinished(task: BackgroundTask): boolean {
  return typeof task?.status === "string" && FINISHED_TASK_STATUSES.has(task.status.toLowerCase());
}

/** A tool call that started work which goes on after the turn (Bash/Agent in background). */
export function startsBackground(toolInput: Record<string, unknown> | undefined, toolResponse: unknown): boolean {
  if (toolInput?.run_in_background === true) return true;
  // background subagents have no documented input flag; their response says so
  return !!toolResponse && typeof toolResponse === "object" && (toolResponse as { status?: unknown }).status === "async_launched";
}

/**
 * Whether the turn that ends leaves the session waiting for background work rather than for the
 * person (D1). With Claude Code's `background_tasks` list, a running task counts only when
 * - this turn started background work (the PostToolUse mark), or
 * - the turn did not start from a person's prompt (the agent was re-invoked by a finished task or
 *   a wake-up: no prompt since the previous end of turn).
 * A long-lived task started earlier (dev server, watcher, monitor) must not hide a reply that asks
 * the person something. Without the list (older Claude Code), only the mark counts.
 */
export function backgroundRunning(tasks: unknown, turnMark: boolean | undefined, promptTurn?: boolean): boolean {
  if (!Array.isArray(tasks)) return !!turnMark;
  if (!tasks.some((t) => !taskFinished(t as BackgroundTask))) return false;
  return !!turnMark || !promptTurn;
}

/** Attention at the end of a turn (Stop): paused wins, then background work, else the person is needed. */
export function attentionAtStop(paused: boolean | undefined, background: boolean): Attention {
  if (paused) return "paused";
  return background ? "background" : "waiting";
}

/** Marker in the body of the plugin's pause command, to recognise the expanded prompt. */
export const PAUSE_MARKER = "<!-- ai-session-flow:pause -->";

/** Longest expanded pause prompt: the command file's body plus Claude Code's framing, not a pasted text. */
export const PAUSE_PROMPT_MAX_CHARS = 1000;

const PAUSE_RAW = /^\/ai-session-flow:pause$/;
// Claude Code's form of a typed slash command, optionally after its <command-message> tag
const PAUSE_TAG = /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/?ai-session-flow:pause\s*<\/command-name>/;

/**
 * The prompt is the plugin's pause command, and nothing else: raw (`/ai-session-flow:pause` as
 * the whole prompt), Claude Code's `<command-name>` form at the start of the prompt, or the
 * expanded command body (PAUSE_MARKER on its own line, in a prompt about the size of the command
 * file). A prompt that only quotes the command or the marker (a pasted diff, a transcript) is a
 * normal prompt. Such a prompt pauses the session instead of resuming it.
 */
export function isPauseCommand(prompt: string | undefined): boolean {
  if (!prompt) return false;
  const text = prompt.trim();
  if (PAUSE_RAW.test(text) || PAUSE_TAG.test(text)) return true;
  if (text.length > PAUSE_PROMPT_MAX_CHARS) return false;
  return text.split(/\r?\n/).some((line) => line.trim() === PAUSE_MARKER);
}

/**
 * Option to write for an attention value. When the Project field lacks it (created before the
 * value existed), the closest older value that exists is written instead.
 */
export function attentionOption(config: Config, value: Attention, options: { name: string }[] | undefined): { name: string; fallback: boolean } {
  let shown = value;
  if (options) {
    const exists = (a: Attention) => options.some((o) => o.name === config.attention[a]);
    while (!exists(shown) && ATTENTION_FALLBACK[shown]) shown = ATTENTION_FALLBACK[shown]!;
  }
  return { name: config.attention[shown], fallback: shown !== value };
}

/** Attention value of a board option name (display names come from the config). */
export function attentionFromName(config: Config, name: string | undefined): Attention | undefined {
  if (!name) return undefined;
  const entry = Object.entries(config.attention).find(([, display]) => display === name);
  return entry?.[0] as Attention | undefined;
}

/**
 * Tells the session once (flag in the session file, D9) that its attention option is missing
 * on the Project and which one was written instead.
 */
export function noticeFallbackOnce(
  s: { notices: string[]; attentionFallbackNoticed?: boolean },
  config: Config,
  wanted: Attention,
  shown: string,
): void {
  if (s.attentionFallbackNoticed) return;
  s.notices.push(
    `field "${config.fields.attention}" has no option "${config.attention[wanted]}" yet, so "${shown}" was written. Run \`ai-session-flow init\` to add the missing options.`,
  );
  s.attentionFallbackNoticed = true;
}
