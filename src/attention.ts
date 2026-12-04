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
 * Whether the turn that ends leaves background work running (D1): the Stop input's
 * `background_tasks` when Claude Code sends it, else the mark set by PostToolUse this turn.
 */
export function backgroundRunning(tasks: unknown, turnMark: boolean | undefined): boolean {
  if (Array.isArray(tasks)) return tasks.some((t) => !taskFinished(t as BackgroundTask));
  return !!turnMark;
}

/** Attention at the end of a turn (Stop): paused wins, then background work, else the person is needed. */
export function attentionAtStop(paused: boolean | undefined, background: boolean): Attention {
  if (paused) return "paused";
  return background ? "background" : "waiting";
}

/** Marker in the body of the plugin's pause command, to recognise the expanded prompt. */
export const PAUSE_MARKER = "<!-- ai-session-flow:pause -->";

/**
 * The prompt is the plugin's pause command, raw (`/ai-session-flow:pause`, or `/pause` with
 * nothing else) or already expanded (its body carries PAUSE_MARKER). Such a prompt pauses the
 * session instead of resuming it.
 */
export function isPauseCommand(prompt: string | undefined): boolean {
  if (!prompt) return false;
  const text = prompt.trim();
  if (/^\/ai-session-flow:pause(\s|$)/.test(text) || /^\/pause$/.test(text)) return true;
  if (/<command-name>\s*\/?ai-session-flow:pause\s*<\/command-name>/.test(text)) return true;
  return text.includes(PAUSE_MARKER);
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
