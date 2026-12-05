import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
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

/** One session. Every key is always present (null when unknown), so the JSON output has a stable shape. */
export interface SessionUsage {
  id: string;
  cwd: string | null;
  /** First timestamp of the session's own lines (ISO). */
  startedAt: string | null;
  tracked: boolean;
  /** API responses of the main thread and of subagents (D3), each counted once. */
  calls: number;
  subagentCalls: number;
  prompts: number;
  tokens: Tokens;
  /** Input-token equivalents (D1). */
  weighted: number;
  /** Estimated tokens of the text the plugin injected (D2), main thread and subagents. */
  injectedTokens: number;
  /** Share of the input of the calls that re-read the injected text; null when no call re-read any. */
  pluginShare: number | null;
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

/** Text Claude Code writes as a user line but the person did not type as a prompt. */
const NOT_A_PROMPT = /^\s*(<command-|<local-command-|\[Request interrupted)/;

/**
 * A prompt the person wrote (D4): not a tool result, a meta or sidechain message, a compact
 * summary, a slash command or an interruption marker. When the line says where it came from
 * (`origin`), it must come from a human.
 */
export function isPersonPrompt(o: any): boolean {
  if (o?.type !== "user" || o.isMeta || o.isSidechain || o.isCompactSummary || o.isVisibleInTranscriptOnly) return false;
  if (o.origin !== undefined && o.origin?.kind !== "human") return false;
  const content = o.message?.content;
  if (typeof content === "string") return content.trim().length > 0 && !NOT_A_PROMPT.test(content);
  if (!Array.isArray(content) || content.some((c: any) => c?.type === "tool_result")) return false;
  const texts = content.filter((c: any) => c?.type === "text" && typeof c.text === "string" && c.text.trim());
  return texts.length > 0 && !texts.some((c: any) => NOT_A_PROMPT.test(c.text));
}

/**
 * A prompt the person typed while the agent was busy: Claude Code keeps it in a `queued_command`
 * attachment instead of a user line. Messages queued by subagents, task notifications and other
 * non-human origins are not prompts.
 */
export function isQueuedPrompt(o: any): boolean {
  const a = o?.type === "attachment" ? o.attachment : undefined;
  if (a?.type !== "queued_command" || o.isMeta || a.isMeta || o.isSidechain) return false;
  if (a.commandMode !== undefined && a.commandMode !== "prompt") return false;
  if (a.origin !== undefined && a.origin?.kind !== "human") return false;
  return typeof a.prompt === "string" && a.prompt.trim().length > 0 && !NOT_A_PROMPT.test(a.prompt);
}

/** After /compact the earlier context, injected text included, is no longer re-read. */
export function isCompactBoundary(o: any): boolean {
  return (o?.type === "system" && o.subtype === "compact_boundary") || (o?.type === "user" && o.isCompactSummary === true);
}

/** Key of one API response: lines sharing it are the same call. Undefined when the line carries no id. */
export function callKey(o: any): string | undefined {
  const id = typeof o?.message?.id === "string" ? o.message.id : undefined;
  const req = typeof o?.requestId === "string" ? o.requestId : undefined;
  if (id !== undefined) return req !== undefined ? `${id}|${req}` : id;
  return req !== undefined ? `req|${req}` : undefined;
}

export interface Parsed {
  cwd?: string;
  startedAt?: string;
  prompts: number;
  /** One entry per API response, in the order it appeared, with the injected tokens it re-read. */
  calls: { tokens: Tokens; injectedBefore: number }[];
  injectedTokens: number;
}

export interface ParseContext {
  /** The session the file belongs to: lines of another session (copied by a fork or a resume) are not its own. */
  sessionId?: string;
  /** Calls already counted, shared across every file of the walk: a call copied into a later file counts once. */
  seen?: Set<string>;
}

export interface TranscriptParser {
  line(text: string): void;
  /** True once the start time and the cwd of the session are known (enough to decide whether to read on). */
  readonly headKnown: boolean;
  finish(): Parsed;
}

/** Line-by-line reader of one transcript file: feed it lines, then call `finish`. */
export function transcriptParser(ctx: ParseContext = {}): TranscriptParser {
  const out: Parsed = { prompts: 0, calls: [], injectedTokens: 0 };
  const seen = ctx.seen ?? new Set<string>();
  const local = new Map<string, number>();
  let fallbackStart: string | undefined;
  let fallbackCwd: string | undefined;
  let injected = 0; // re-read by every later call, until a compact boundary
  return {
    get headKnown() {
      return out.startedAt !== undefined && out.cwd !== undefined;
    },
    finish() {
      // lines with no session id (older versions) are used only when no line names the session
      out.startedAt ??= fallbackStart;
      out.cwd ??= fallbackCwd;
      return out;
    },
    line(text: string) {
      const o = parse(text);
      if (!o) return;
      const sid = typeof o.sessionId === "string" ? o.sessionId : undefined;
      if (ctx.sessionId !== undefined && sid !== undefined && sid !== ctx.sessionId) return; // copied from another session
      const ts = typeof o.timestamp === "string" && !Number.isNaN(Date.parse(o.timestamp)) ? o.timestamp : undefined;
      const cwd = typeof o.cwd === "string" ? o.cwd : undefined;
      if (sid !== undefined || ctx.sessionId === undefined) {
        out.startedAt ??= ts;
        out.cwd ??= cwd;
      } else {
        fallbackStart ??= ts;
        fallbackCwd ??= cwd;
      }
      if (isCompactBoundary(o)) {
        injected = 0;
        return;
      }
      const inj = injectedText(o);
      if (inj !== undefined) {
        const t = Math.ceil(inj.length / CHARS_PER_TOKEN);
        out.injectedTokens += t;
        injected += t;
        return;
      }
      if (isPersonPrompt(o) || isQueuedPrompt(o)) {
        out.prompts++;
        return;
      }
      if (o.type !== "assistant" || typeof o.message?.usage !== "object" || !o.message.usage || o.message.model === "<synthetic>") return;
      const tokens = readTokens(o.message.usage);
      const key = callKey(o);
      const mine = key === undefined ? undefined : local.get(key);
      // every line of a response repeats its usage; the last one is the most complete
      if (mine !== undefined) out.calls[mine].tokens = tokens;
      else if (key !== undefined && seen.has(key)) return; // counted in the file where it appeared first
      else {
        if (key !== undefined) {
          seen.add(key);
          local.set(key, out.calls.length);
        }
        out.calls.push({ tokens, injectedBefore: injected });
      }
    },
  };
}

/** Reads one transcript's text at once (tests, small inputs). The walker streams files instead. */
export function parseTranscript(text: string, ctx: ParseContext = {}): Parsed {
  const p = transcriptParser(ctx);
  for (const line of text.split(/\r?\n/)) p.line(line);
  return p.finish();
}

/**
 * Stats of a session from its parsed transcript and its subagents' (D3). The plugin's share (D2),
 * per file and then summed: the injected text is re-read in every later call of the same file
 * (until a compact boundary), so the numerator is the sum, over those calls, of the tokens
 * injected so far, and the denominator the sum of everything those calls read.
 */
export function combineSession(id: string, main: Parsed, subs: Parsed[], tracked: boolean): SessionUsage {
  let tokens = zero();
  for (const c of [...main.calls, ...subs.flatMap((s) => s.calls)]) tokens = add(tokens, c.tokens);
  const subagentCalls = subs.reduce((n, s) => n + s.calls.length, 0);
  let reread = 0;
  let input = 0;
  for (const c of [...main.calls, ...subs.flatMap((s) => s.calls)]) {
    if (c.injectedBefore <= 0) continue;
    reread += c.injectedBefore;
    input += totalInput(c.tokens);
  }
  return {
    id,
    cwd: main.cwd ?? null,
    startedAt: main.startedAt ?? null,
    tracked,
    calls: main.calls.length + subagentCalls,
    subagentCalls,
    prompts: main.prompts,
    tokens,
    weighted: Math.round(weighted(tokens)),
    injectedTokens: main.injectedTokens + subs.reduce((n, s) => n + s.injectedTokens, 0),
    pluginShare: reread > 0 && input > 0 ? reread / input : null,
  };
}

/** Convenience over `combineSession` for transcript texts. */
export function sessionUsage(id: string, main: string, subagents: string[], tracked: boolean, seen = new Set<string>()): SessionUsage {
  const m = parseTranscript(main, { sessionId: id, seen });
  return combineSession(id, m, subagents.map((s) => parseTranscript(s, { sessionId: id, seen })), tracked);
}

/** Percentile with linear interpolation between the closest ranks; `p` in 0..100. NaN for no values. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

/** Percentiles of a group; null when there is no value (never NaN, so JSON stays plain). */
export interface Distribution {
  n: number;
  median: number | null;
  p25: number | null;
  p75: number | null;
  p90: number | null;
}

export function distribution(values: number[]): Distribution {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const at = (p: number) => (s.length ? percentile(s, p) : null);
  return { n: s.length, median: at(50), p25: at(25), p75: at(75), p90: at(90) };
}

export interface GroupStats {
  sessions: number;
  /** Sessions with no API call (opened and closed): left out of every distribution. */
  withoutCalls: number;
  /** Fewer than SMALL_GROUP sessions with calls: the numbers are anecdotes. */
  small: boolean;
  weightedPerCall: Distribution;
  /** Sessions with no prompt of the person are left out of this one. */
  weightedPerPrompt: Distribution;
  weightedTotal: Distribution;
  calls: Distribution;
  /** Sessions where some call re-read the plugin's text (n 0 for untracked ones). */
  pluginShare: Distribution;
}

export function groupStats(sessions: SessionUsage[]): GroupStats {
  const active = sessions.filter((s) => s.calls > 0);
  return {
    sessions: sessions.length,
    withoutCalls: sessions.length - active.length,
    small: active.length < SMALL_GROUP,
    weightedPerCall: distribution(active.map((s) => s.weighted / s.calls)),
    weightedPerPrompt: distribution(active.filter((s) => s.prompts).map((s) => s.weighted / s.prompts)),
    weightedTotal: distribution(active.map((s) => s.weighted)),
    calls: distribution(active.map((s) => s.calls)),
    pluginShare: distribution(active.flatMap((s) => (s.pluginShare === null ? [] : [s.pluginShare]))),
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

/** `--project` match (D5): a substring of the cwd, with `\` and `/` alike and case ignored. */
export function projectMatches(cwd: string | null | undefined, text: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();
  return norm(cwd ?? "").includes(norm(text));
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Streams a file line by line into `onLine` (no whole file in memory). `onLine` returns false to
 * stop early. Resolves with the read error, if any.
 */
export function eachLine(file: string, onLine: (line: string) => boolean | void): Promise<Error | undefined> {
  return new Promise((resolve) => {
    const stream = createReadStream(file, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let done = false;
    const finish = (e?: Error) => {
      if (done) return;
      done = true;
      rl.close();
      stream.destroy();
      resolve(e);
    };
    // readline forwards the stream's error too: both must be handled, or it is thrown
    stream.on("error", (e) => finish(e));
    rl.on("error", (e) => finish(e));
    rl.on("line", (l) => {
      if (!done && onLine(l) === false) finish();
    });
    rl.on("close", () => finish());
  });
}

/** Reads a transcript into a parser; undefined (and a note) when the file cannot be read. */
async function readTranscript(file: string, ctx: ParseContext, warn: (msg: string) => void, headOnly = false): Promise<Parsed | undefined> {
  const p = transcriptParser(ctx);
  const err = await eachLine(file, (l) => {
    p.line(l);
    return !(headOnly && p.headKnown);
  });
  if (err) {
    warn(`could not read ${file} (${(err as NodeJS.ErrnoException).code ?? err.message}); left out.`);
    return undefined;
  }
  return p.finish();
}

export interface UsageOptions {
  since: Date;
  /** Exclusive end. */
  until?: Date;
  /** Substring of the session's cwd (D5). */
  project?: string;
  dir?: string;
}

const stderrNote = (msg: string) => process.stderr.write(`note: ${msg}\n`);

/**
 * Sessions that started in [since, until), from every project folder under the transcripts root.
 * A session is selected by its start time; all its calls count, even those after `until`.
 * Files are read in the order the sessions started, with one set of seen calls, so a call
 * copied into a later file (fork, resume) counts once, in the session where it first appeared;
 * sessions started before `since` are read for that only.
 */
export async function collectUsage(opts: UsageOptions, tracked: (id: string) => boolean = isTracked, warn: (msg: string) => void = stderrNote): Promise<SessionUsage[]> {
  const root = opts.dir ?? transcriptsRoot();
  const candidates: { id: string; file: string; projectDir: string; start: number }[] = [];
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
      // start time and cwd from the head of the file, before reading the rest or the subagents
      const head = await readTranscript(file, { sessionId: id }, warn, true);
      const start = head?.startedAt ? Date.parse(head.startedAt) : NaN;
      if (Number.isNaN(start) || (opts.until && start >= opts.until.getTime())) continue;
      if (opts.project && !projectMatches(head?.cwd, opts.project)) continue;
      candidates.push({ id, file, projectDir, start });
    }
  }
  candidates.sort((a, b) => a.start - b.start || a.file.localeCompare(b.file));
  const seen = new Set<string>();
  const out: SessionUsage[] = [];
  for (const c of candidates) {
    const main = await readTranscript(c.file, { sessionId: c.id, seen }, warn);
    if (!main || c.start < opts.since.getTime()) continue;
    const subDir = join(c.projectDir, c.id, "subagents");
    const subs: Parsed[] = [];
    for (const f of list(subDir).filter((f) => f.startsWith("agent-") && f.endsWith(".jsonl")).sort()) {
      const s = await readTranscript(join(subDir, f), { sessionId: c.id, seen }, warn);
      if (s) subs.push(s);
    }
    out.push(combineSession(c.id, main, subs, tracked(c.id)));
  }
  return out;
}

/**
 * `YYYY-MM-DD` is a local calendar day (the start of it; with `endOfDay`, the start of the next one,
 * so `--until` includes the day named). A full ISO date-time is also accepted. Impossible dates
 * (2026-02-31) are refused.
 */
export function parseDate(value: string, endOfDay = false): Date {
  const v = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(v);
  if (!m) throw new Error(`"${value}" is not a date (use YYYY-MM-DD).`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) throw new Error(`"${value}" is not a date (use YYYY-MM-DD).`);
  const date = m[4] ? new Date(v) : new Date(y, mo - 1, d + (endOfDay ? 1 : 0));
  if (Number.isNaN(date.getTime())) throw new Error(`"${value}" is not a date (use YYYY-MM-DD).`);
  return date;
}

/** The period of `--since` / `--until`: until (inclusive day) must come after since. */
export function parsePeriod(since: string, until?: string): { since: Date; until?: Date } {
  const s = parseDate(since);
  const u = until === undefined ? undefined : parseDate(until, true);
  if (u && u.getTime() <= s.getTime()) throw new Error(`--until (${until}) must not be before --since (${since}).`);
  return { since: s, until: u };
}

/** A date as the local calendar day, YYYY-MM-DD. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---- report ------------------------------------------------------------------------------

export interface UsageReport {
  since: string;
  /** Exclusive end (ISO), null when open. */
  until: string | null;
  project: string | null;
  weights: Tokens;
  groups: { tracked: GroupStats; untracked: GroupStats };
  sessions: SessionUsage[];
}

export function usageReport(sessions: SessionUsage[], opts: UsageOptions): UsageReport {
  return {
    since: opts.since.toISOString(),
    until: opts.until ? opts.until.toISOString() : null,
    project: opts.project ?? null,
    weights: COST_WEIGHTS,
    groups: { tracked: groupStats(sessions.filter((s) => s.tracked)), untracked: groupStats(sessions.filter((s) => !s.tracked)) },
    sessions,
  };
}

function fmt(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "-";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n.toFixed(n < 10 && n % 1 ? 1 : 0);
}

function pct(n: number | null): string {
  return n !== null && Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "-";
}

function row(cells: string[], widths: number[]): string {
  return cells.map((c, i) => (i ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd();
}

/** Plain-text table of the report: the two groups side by side, then the tracked sessions. Dates are local days. */
export function formatUsage(r: UsageReport): string {
  const lines: string[] = [];
  const { tracked, untracked } = r.groups;
  const period = `${localDay(new Date(r.since))}${r.until ? ` to ${localDay(new Date(Date.parse(r.until) - 1))}` : " onwards"}`;
  lines.push(`Sessions started ${period} (local time)${r.project ? `, cwd containing "${r.project}"` : ""}: ${tracked.sessions} tracked, ${untracked.sessions} untracked.`);
  const empty = tracked.withoutCalls + untracked.withoutCalls;
  if (empty) lines.push(`Left out of the numbers: ${empty} session${empty === 1 ? "" : "s"} with no API call (${tracked.withoutCalls} tracked, ${untracked.withoutCalls} untracked).`);
  lines.push("A session counts by its start time; all its calls count. Tokens are input-token equivalents (input 1, cache write 1.25 / 2 for 1 h, cache read 0.1, output 5).");
  lines.push("");
  const w = [24, 9, 9, 9, 9, 9];
  lines.push(row(["", "n", "p25", "median", "p75", "p90"], w));
  const metrics: [string, "weightedPerCall" | "weightedPerPrompt" | "weightedTotal" | "calls"][] = [["tokens per call", "weightedPerCall"], ["tokens per prompt", "weightedPerPrompt"], ["tokens per session", "weightedTotal"], ["API calls per session", "calls"]];
  for (const [label, g] of [["tracked", tracked], ["untracked", untracked]] as const) {
    lines.push(`${label}${g.small ? `  (fewer than ${SMALL_GROUP} sessions: too few to compare)` : ""}`);
    for (const [name, key] of metrics) {
      const d = g[key];
      lines.push(row([`  ${name}`, String(d.n), fmt(d.p25), fmt(d.median), fmt(d.p75), fmt(d.p90)], w));
    }
    if (g.pluginShare.n) {
      const d = g.pluginShare;
      lines.push(row(["  plugin share (est.)", String(d.n), pct(d.p25), pct(d.median), pct(d.p75), pct(d.p90)], w));
    }
  }
  const mine = r.sessions.filter((s) => s.tracked);
  if (mine.length) {
    lines.push("");
    lines.push("Tracked sessions (plugin share is an estimate: injected characters / 4, re-read in every later call until a /compact):");
    const sw = [47, 7, 9, 8, 10, 12, 10];
    lines.push(row(["session", "calls", "subagent", "prompts", "tokens", "injected", "share"], sw));
    for (const s of mine) {
      const day = s.startedAt ? localDay(new Date(s.startedAt)) : "";
      lines.push(row([`${s.id} ${day}`.trim(), String(s.calls), String(s.subagentCalls), String(s.prompts), fmt(s.weighted), String(s.injectedTokens), pct(s.pluginShare)], sw));
    }
  }
  return lines.join("\n");
}
