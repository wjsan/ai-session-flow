import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { safeName, stateDir } from "./state.js";

// Token usage of Claude Code sessions, read from the agent's local transcripts
// (`<config dir>/projects/<encoded cwd>/<session-id>.jsonl`). No network, no model call.
// The transcript format is internal to Claude Code and changes between versions: every
// reader here skips what it does not understand and never throws on a line.

/** Token counts of one API response, or a sum of them. */
export interface Tokens {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

/** Price of each kind of token relative to an input token (D1): model independent, no price table. */
export const COST_WEIGHTS: Tokens = { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 };

/** Rough tokens of a text with no tokenizer at hand (D2). */
export const CHARS_PER_TOKEN = 4;

/** Below this many sessions a group's percentiles say little (D7). */
export const SMALL_GROUP = 10;

export interface SessionUsage {
  id: string;
  cwd?: string;
  /** First timestamp of the session's own transcript (ISO). */
  startedAt?: string;
  tracked: boolean;
  /** API responses of the main thread and of subagents (D3), each counted once. */
  calls: number;
  subagentCalls: number;
  prompts: number;
  tokens: Tokens;
  /** Input-token equivalents (D1). */
  weighted: number;
  /** Estimated tokens of the text the plugin injected (D2), and its share of the input of the calls that re-read it. */
  injectedTokens: number;
  pluginShare?: number;
}

const zero = (): Tokens => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });

function num(x: unknown): number {
  return typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0;
}

/** The `usage` object of an assistant message, in our terms. Unknown shapes give zeros. */
export function readTokens(usage: any): Tokens {
  if (!usage || typeof usage !== "object") return zero();
  const created = num(usage.cache_creation_input_tokens);
  const oneHour = Math.min(num(usage.cache_creation?.ephemeral_1h_input_tokens), created);
  // without the split (older versions), the cache write is taken as the default 5-minute one
  return { input: num(usage.input_tokens), cacheWrite5m: created - oneHour, cacheWrite1h: oneHour, cacheRead: num(usage.cache_read_input_tokens), output: num(usage.output_tokens) };
}

export function weighted(t: Tokens): number {
  return (Object.keys(COST_WEIGHTS) as (keyof Tokens)[]).reduce((sum, k) => sum + t[k] * COST_WEIGHTS[k], 0);
}

function add(a: Tokens, b: Tokens): Tokens {
  return { input: a.input + b.input, cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output };
}

/** Everything the model read in a call: what was sent fresh, written to the cache or read from it. */
function totalInput(t: Tokens): number {
  return t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
}

function parse(line: string): any {
  if (!line.trim()) return undefined;
  try {
    const o = JSON.parse(line);
    return o && typeof o === "object" ? o : undefined;
  } catch {
    return undefined; // a line cut by a crash, or a format we don't know
  }
}

/** Text the plugin injected, from an `attachment` line of a hook that ran ai-session-flow. */
export function injectedText(o: any): string | undefined {
  const a = o?.type === "attachment" ? o.attachment : undefined;
  if (a?.type !== "hook_success" || typeof a.command !== "string" || !a.command.includes("ai-session-flow")) return undefined;
  if (typeof a.content !== "string" || !a.content.trim()) return undefined;
  // PostToolUse notices go out as JSON; the model reads only the additionalContext inside
  try {
    const extra = JSON.parse(a.content)?.hookSpecificOutput?.additionalContext;
    if (typeof extra === "string") return extra;
  } catch {
    // plain text: the model reads it as is
  }
  return a.content;
}

/** A prompt the person wrote (D4): not a tool result, not a meta or sidechain message. */
export function isPersonPrompt(o: any): boolean {
  if (o?.type !== "user" || o.isMeta || o.isSidechain) return false;
  const content = o.message?.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((c: any) => c?.type === "text" && typeof c.text === "string" && c.text.trim()) && !content.some((c: any) => c?.type === "tool_result");
}

interface Parsed {
  cwd?: string;
  startedAt?: string;
  prompts: number;
  /** One entry per API response, in the order it appeared, with the injected tokens read so far. */
  calls: { tokens: Tokens; injectedBefore: number }[];
  injectedTokens: number;
}

/** Reads one transcript file's lines. Lines sharing `message.id` are one API response: counted once. */
export function parseTranscript(text: string): Parsed {
  const out: Parsed = { prompts: 0, calls: [], injectedTokens: 0 };
  const byId = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const o = parse(line);
    if (!o) continue;
    if (!out.cwd && typeof o.cwd === "string") out.cwd = o.cwd;
    if (!out.startedAt && typeof o.timestamp === "string" && !Number.isNaN(Date.parse(o.timestamp))) out.startedAt = o.timestamp;
    const injected = injectedText(o);
    if (injected !== undefined) {
      out.injectedTokens += Math.ceil(injected.length / CHARS_PER_TOKEN);
      continue;
    }
    if (isPersonPrompt(o)) {
      out.prompts++;
      continue;
    }
    if (o.type !== "assistant" || typeof o.message?.usage !== "object" || !o.message.usage || o.message.model === "<synthetic>") continue;
    const tokens = readTokens(o.message.usage);
    const id = typeof o.message.id === "string" ? o.message.id : undefined;
    const seen = id === undefined ? undefined : byId.get(id);
    // every line of a response repeats its usage; the last one is the most complete
    if (seen !== undefined) out.calls[seen].tokens = tokens;
    else {
      if (id !== undefined) byId.set(id, out.calls.length);
      out.calls.push({ tokens, injectedBefore: out.injectedTokens });
    }
  }
  return out;
}

/**
 * Stats of a session from its transcript and its subagents' (D3). The plugin's share (D2):
 * the injected text is re-read in every later call of the main thread, so it is the sum, over
 * those calls, of the tokens injected so far, over the sum of everything those calls read.
 */
export function sessionUsage(id: string, main: string, subagents: string[], tracked: boolean): SessionUsage {
  const m = parseTranscript(main);
  const subs = subagents.map(parseTranscript);
  let tokens = zero();
  for (const c of [...m.calls, ...subs.flatMap((s) => s.calls)]) tokens = add(tokens, c.tokens);
  const subagentCalls = subs.reduce((n, s) => n + s.calls.length, 0);
  const u: SessionUsage = {
    id,
    cwd: m.cwd,
    startedAt: m.startedAt,
    tracked,
    calls: m.calls.length + subagentCalls,
    subagentCalls,
    prompts: m.prompts,
    tokens,
    weighted: Math.round(weighted(tokens)),
    injectedTokens: m.injectedTokens,
  };
  const read = m.calls.filter((c) => c.injectedBefore > 0);
  const input = read.reduce((n, c) => n + totalInput(c.tokens), 0);
  if (m.injectedTokens > 0) u.pluginShare = input > 0 ? read.reduce((n, c) => n + c.injectedBefore, 0) / input : 0;
  return u;
}

/** Percentile with linear interpolation between the closest ranks; `p` in 0..100. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export interface Distribution {
  n: number;
  median: number;
  p25: number;
  p75: number;
  p90: number;
}

export function distribution(values: number[]): Distribution {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return { n: s.length, median: percentile(s, 50), p25: percentile(s, 25), p75: percentile(s, 75), p90: percentile(s, 90) };
}

export interface GroupStats {
  sessions: number;
  /** Fewer than SMALL_GROUP sessions: the numbers are anecdotes. */
  small: boolean;
  weightedPerCall: Distribution;
  /** Sessions with no prompt of the person (e.g. started and closed) are left out of this one. */
  weightedPerPrompt: Distribution;
  weightedTotal: Distribution;
  calls: Distribution;
  pluginShare?: Distribution;
}

export function groupStats(sessions: SessionUsage[]): GroupStats {
  const shares = sessions.flatMap((s) => (s.pluginShare === undefined ? [] : [s.pluginShare]));
  return {
    sessions: sessions.length,
    small: sessions.length < SMALL_GROUP,
    weightedPerCall: distribution(sessions.filter((s) => s.calls).map((s) => s.weighted / s.calls)),
    weightedPerPrompt: distribution(sessions.filter((s) => s.prompts).map((s) => s.weighted / s.prompts)),
    weightedTotal: distribution(sessions.map((s) => s.weighted)),
    calls: distribution(sessions.map((s) => s.calls)),
    ...(shares.length ? { pluginShare: distribution(shares) } : {}),
  };
}

// ---- files -------------------------------------------------------------------------------

/** Where Claude Code keeps its transcripts, on every OS: `CLAUDE_CONFIG_DIR` or `~/.claude`. */
export function transcriptsRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
}

/** A session is tracked when ai-session-flow has a session file with its id (D6). */
export function isTracked(id: string): boolean {
  return existsSync(join(stateDir(), "sessions", `${safeName(id)}.json`));
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function read(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export interface UsageOptions {
  since: Date;
  /** Exclusive end. */
  until?: Date;
  /** Substring of the session's cwd (D5). */
  project?: string;
  dir?: string;
}

/** Sessions that started in [since, until), from every project folder under the transcripts root. */
export function collectUsage(opts: UsageOptions, tracked: (id: string) => boolean = isTracked): SessionUsage[] {
  const root = opts.dir ?? transcriptsRoot();
  const out: SessionUsage[] = [];
  for (const project of list(root)) {
    const projectDir = join(root, project);
    for (const name of list(projectDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(projectDir, name);
      // a file last written before the period cannot hold a session that started in it
      try {
        if (statSync(file).mtimeMs < opts.since.getTime()) continue;
      } catch {
        continue;
      }
      const id = basename(name, ".jsonl");
      const subDir = join(projectDir, id, "subagents");
      const subs = list(subDir).filter((f) => f.startsWith("agent-") && f.endsWith(".jsonl")).map((f) => read(join(subDir, f)));
      const u = sessionUsage(id, read(file), subs, tracked(id));
      const start = u.startedAt ? Date.parse(u.startedAt) : NaN;
      if (Number.isNaN(start) || start < opts.since.getTime() || (opts.until && start >= opts.until.getTime())) continue;
      if (opts.project && !(u.cwd ?? "").toLowerCase().includes(opts.project.toLowerCase())) continue;
      out.push(u);
    }
  }
  return out.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
}

/**
 * `YYYY-MM-DD` is a local calendar day (the start of it; with `endOfDay`, the start of the next one,
 * so `--until` includes the day named). Anything else goes to Date.
 */
export function parseDate(value: string, endOfDay = false): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (endOfDay ? 1 : 0)) : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`"${value}" is not a date (use YYYY-MM-DD).`);
  return d;
}

// ---- report ------------------------------------------------------------------------------

export interface UsageReport {
  since: string;
  until?: string;
  project?: string;
  weights: Tokens;
  groups: { tracked: GroupStats; untracked: GroupStats };
  sessions: SessionUsage[];
}

export function usageReport(sessions: SessionUsage[], opts: UsageOptions): UsageReport {
  return {
    since: opts.since.toISOString(),
    ...(opts.until ? { until: opts.until.toISOString() } : {}),
    ...(opts.project ? { project: opts.project } : {}),
    weights: COST_WEIGHTS,
    groups: { tracked: groupStats(sessions.filter((s) => s.tracked)), untracked: groupStats(sessions.filter((s) => !s.tracked)) },
    sessions,
  };
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n.toFixed(n < 10 && n % 1 ? 1 : 0);
}

function pct(n: number): string {
  return Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "-";
}

function row(cells: string[], widths: number[]): string {
  return cells.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd();
}

/** Plain-text table of the report: the two groups side by side, then the tracked sessions. */
export function formatUsage(r: UsageReport): string {
  const lines: string[] = [];
  const { tracked, untracked } = r.groups;
  lines.push(`Sessions started ${r.since.slice(0, 10)}${r.until ? ` to ${r.until.slice(0, 10)} (exclusive)` : ""}${r.project ? `, cwd containing "${r.project}"` : ""}: ${tracked.sessions} tracked, ${untracked.sessions} untracked.`);
  lines.push("Tokens are input-token equivalents (input 1, cache write 1.25 / 2 for 1 h, cache read 0.1, output 5).");
  lines.push("");
  const w = [24, 9, 9, 9, 9, 9];
  lines.push(row(["", "n", "p25", "median", "p75", "p90"], w));
  const metrics: [string, keyof GroupStats][] = [["tokens per call", "weightedPerCall"], ["tokens per prompt", "weightedPerPrompt"], ["tokens per session", "weightedTotal"], ["API calls per session", "calls"]];
  for (const [label, g] of [["tracked", tracked], ["untracked", untracked]] as const) {
    lines.push(`${label}${g.small ? `  (fewer than ${SMALL_GROUP} sessions: too few to compare)` : ""}`);
    for (const [name, key] of metrics) {
      const d = g[key] as Distribution;
      lines.push(row([`  ${name}`, String(d.n), fmt(d.p25), fmt(d.median), fmt(d.p75), fmt(d.p90)], w));
    }
    if (g.pluginShare) {
      const d = g.pluginShare;
      lines.push(row(["  plugin share (est.)", String(d.n), pct(d.p25), pct(d.median), pct(d.p75), pct(d.p90)], w));
    }
  }
  const mine = r.sessions.filter((s) => s.tracked);
  if (mine.length) {
    lines.push("");
    lines.push("Tracked sessions (plugin share is an estimate: injected characters / 4, re-read in every later call):");
    const sw = [47, 7, 9, 8, 10, 12, 10];
    lines.push(row(["session", "calls", "subagent", "prompts", "tokens", "injected", "share"], sw));
    for (const s of mine) {
      lines.push(row([`${s.id} ${s.startedAt?.slice(0, 10) ?? ""}`.trim(), String(s.calls), String(s.subagentCalls), String(s.prompts), fmt(s.weighted), String(s.injectedTokens), s.pluginShare === undefined ? "-" : pct(s.pluginShare)], sw));
    }
  }
  return lines.join("\n");
}
