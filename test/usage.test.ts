import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "../src/args.js";
import {
  callKey,
  collectUsage,
  eachLine,
  formatUsage,
  groupStats,
  injectedText,
  isPersonPrompt,
  isQueuedPrompt,
  localDay,
  parseDate,
  parsePeriod,
  parseTranscript,
  percentile,
  projectMatches,
  readTokens,
  sessionUsage,
  transcriptsRoot,
  usageReport,
  weighted,
  type SessionUsage,
} from "../src/usage.js";

// Hand-written transcript lines: the shapes Claude Code writes, with made-up content.

const T0 = "2026-11-30T10:00:00.000Z";
const jsonl = (...lines: unknown[]) => lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");

function assistant(id: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { type: "assistant", timestamp: T0, isSidechain: false, message: { id, model: "claude-x", role: "assistant", usage, content: [{ type: "text", text: "..." }] }, ...extra };
}
const prompt = (text: string, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: T0, cwd: "/work/repo", isSidechain: false, message: { role: "user", content: [{ type: "text", text }] }, ...extra });
const toolResult = { type: "user", timestamp: T0, isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
const hook = (content: string, command = 'node "/plugins/ai-session-flow/dist/ai-session-flow.mjs" hook', hookEvent = "SessionStart") => ({
  type: "attachment",
  timestamp: T0,
  attachment: { type: "hook_success", hookName: hookEvent, hookEvent, command, content, stdout: content, exitCode: 0 },
});
const u = (input: number, cacheCreate: number, cacheRead: number, output: number, oneHour = 0) => ({
  input_tokens: input,
  cache_creation_input_tokens: cacheCreate,
  cache_read_input_tokens: cacheRead,
  output_tokens: output,
  cache_creation: { ephemeral_5m_input_tokens: cacheCreate - oneHour, ephemeral_1h_input_tokens: oneHour },
});

test("lines sharing a message id are one API call, with the last line's usage", () => {
  const p = parseTranscript(
    jsonl(
      assistant("msg_1", u(10, 100, 0, 1)), // thinking block, partial output count
      assistant("msg_1", u(10, 100, 0, 1)), // text block
      assistant("msg_1", u(10, 100, 0, 30)), // tool_use block, final output count
      assistant("msg_2", u(5, 0, 110, 7)),
    ),
  );
  assert.equal(p.calls.length, 2);
  assert.deepEqual(p.calls[0].tokens, { input: 10, cacheWrite5m: 100, cacheWrite1h: 0, cacheRead: 0, output: 30 });
});

test("cost weights: cache writes split by lifetime, missing split counts as 5 minutes", () => {
  const t = readTokens(u(100, 1000, 10000, 10, 400));
  assert.deepEqual(t, { input: 100, cacheWrite5m: 600, cacheWrite1h: 400, cacheRead: 10000, output: 10 });
  assert.equal(weighted(t), 100 + 600 * 1.25 + 400 * 2 + 10000 * 0.1 + 10 * 5);
  assert.equal(readTokens({ input_tokens: 1, cache_creation_input_tokens: 8 }).cacheWrite5m, 8);
  assert.deepEqual(readTokens(undefined), { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });
  assert.equal(readTokens({ input_tokens: "12", output_tokens: -3 }).input, 0);
});

test("person prompts: text from the person only", () => {
  assert.ok(isPersonPrompt(prompt("fix the bug")));
  assert.ok(isPersonPrompt({ type: "user", message: { content: "plain string prompt" } }));
  assert.ok(!isPersonPrompt(toolResult));
  assert.ok(!isPersonPrompt(prompt("<local-command-caveat>", { isMeta: true })));
  assert.ok(!isPersonPrompt(prompt("task for a subagent", { isSidechain: true })));
  assert.ok(!isPersonPrompt(prompt("   ")));
  assert.ok(!isPersonPrompt({ type: "assistant", message: { content: "x" } }));
  const p = parseTranscript(jsonl(prompt("a"), toolResult, prompt("b"), prompt("c", { isMeta: true })));
  assert.equal(p.prompts, 2);
});

test("injected text: only hook_success lines of ai-session-flow; JSON output counts its additionalContext", () => {
  assert.equal(injectedText(hook("x".repeat(40))), "x".repeat(40));
  assert.equal(injectedText(hook("ctx", "node other-plugin.mjs")), undefined);
  assert.equal(injectedText(hook("")), undefined);
  assert.equal(injectedText({ type: "attachment", attachment: { type: "hook_error", command: "ai-session-flow", content: "x" } }), undefined);
  const notice = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "issue taken" } });
  assert.equal(injectedText(hook(notice, "node ai-session-flow.mjs hook", "PostToolUse")), "issue taken");
});

test("plugin share: injected tokens re-read by every later call of the main thread", () => {
  const s = sessionUsage(
    "s1",
    jsonl(
      assistant("before", u(1000, 0, 0, 10)), // a call before the injection does not count
      hook("y".repeat(400)), // 100 tokens
      prompt("go"),
      assistant("c1", u(0, 1000, 0, 10)),
      assistant("c2", u(0, 0, 1000, 10)),
      hook("z".repeat(40), "node ai-session-flow.mjs hook", "UserPromptSubmit"), // 10 more
      assistant("c3", u(0, 0, 1000, 10)),
    ),
    [],
    true,
  );
  assert.equal(s.injectedTokens, 110);
  assert.equal(s.calls, 4);
  assert.equal(s.pluginShare, (100 + 100 + 110) / 3000);
  // untracked sessions have no injection and no share
  assert.equal(sessionUsage("s2", jsonl(assistant("a", u(1, 0, 0, 1))), [], false).pluginShare, null);
});

test("subagents are added to the session, their calls counted apart", () => {
  const sub = (id: string) => jsonl(prompt("task", { isSidechain: true }), assistant(id, u(0, 0, 0, 100, 0), { isSidechain: true }), assistant(id, u(0, 0, 0, 100), { isSidechain: true }));
  const s = sessionUsage("s", jsonl(prompt("hi"), assistant("m", u(10, 0, 0, 1))), [sub("sa"), sub("sb")], false);
  assert.equal(s.calls, 3);
  assert.equal(s.subagentCalls, 2);
  assert.equal(s.prompts, 1);
  assert.equal(s.tokens.output, 201);
});

test("unknown and broken lines are skipped, never thrown", () => {
  const p = parseTranscript(
    jsonl(
      '{"type":"assistant","message":{"id":"cut',
      "not json at all",
      "null",
      "42",
      { type: "something-new", payload: [1, 2] },
      { type: "assistant", message: { id: "x", usage: "weird" } },
      { type: "assistant", message: { id: "syn", model: "<synthetic>", usage: u(0, 0, 0, 0) } },
      { type: "attachment", attachment: null },
      { type: "user", message: null },
      prompt("ok"),
      assistant("good", u(1, 2, 3, 4)),
    ),
  );
  assert.equal(p.prompts, 1);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].tokens.output, 4);
  assert.equal(p.cwd, "/work/repo");
});

test("percentiles interpolate between ranks", () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([10], 90), 10);
  assert.equal(percentile([0, 10], 25), 2.5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9.1);
  assert.ok(Number.isNaN(percentile([], 50)));
});

const mk = (weightedTotal: number, calls: number, prompts: number, extra: Partial<SessionUsage> = {}): SessionUsage => ({
  id: "x",
  cwd: null,
  startedAt: null,
  tracked: false,
  calls,
  subagentCalls: 0,
  prompts,
  tokens: readTokens({}),
  weighted: weightedTotal,
  injectedTokens: 0,
  pluginShare: null,
  ...extra,
});

test("group stats: per call, per prompt (sessions with prompts only), small-group flag", () => {
  const g = groupStats([mk(100, 10, 2), mk(300, 10, 0), mk(200, 0, 0)]);
  assert.equal(g.sessions, 3);
  assert.equal(g.withoutCalls, 1);
  assert.ok(g.small);
  assert.equal(g.weightedPerCall.n, 2);
  assert.equal(g.weightedPerCall.median, 20);
  assert.equal(g.weightedPerPrompt.n, 1);
  assert.equal(g.weightedPerPrompt.median, 50);
  assert.equal(g.pluginShare.n, 0);
  assert.ok(!groupStats(Array.from({ length: 10 }, () => mk(1, 1, 1))).small);
});

test("transcripts root: CLAUDE_CONFIG_DIR, else ~/.claude, joined for the OS", () => {
  assert.equal(transcriptsRoot({ CLAUDE_CONFIG_DIR: join("C:", "cfg") }, "/home/x"), join("C:", "cfg", "projects"));
  assert.equal(transcriptsRoot({}, join("C:", "Users", "x")), join("C:", "Users", "x", ".claude", "projects"));
  assert.equal(transcriptsRoot({ CLAUDE_CONFIG_DIR: "" }, "/home/x"), join("/home/x", ".claude", "projects"));
});

test("dates: a calendar day is local; --until includes the day named", () => {
  assert.equal(parseDate("2026-11-30").getTime(), new Date(2026, 10, 30).getTime());
  assert.equal(parseDate("2026-11-30", true).getTime(), new Date(2026, 11, 1).getTime());
  assert.equal(parseDate("2026-11-30T12:00:00Z").toISOString(), "2026-11-30T12:00:00.000Z");
  assert.throws(() => parseDate("last week"), /not a date/);
  // impossible days are refused, not rolled over into the next month
  assert.throws(() => parseDate("2026-02-31"), /not a date/);
  assert.throws(() => parseDate("2026-13-01"), /not a date/);
  assert.throws(() => parseDate("2026-02-30T10:00:00Z"), /not a date/);
  assert.equal(parseDate("2028-02-29").getDate(), 29);
  // --until must not be before --since; the same day is one whole day
  assert.throws(() => parsePeriod("2026-11-30", "2026-11-29"), /must not be before/);
  const day = parsePeriod("2026-11-30", "2026-11-30");
  assert.equal(day.until!.getTime() - day.since.getTime() > 0, true);
  assert.equal(parsePeriod("2026-11-30").until, undefined);
});

test("collectUsage walks project folders, subagents, period and project filters", async () => {
  const root = mkdtempSync(join(tmpdir(), "asf-usage-"));
  try {
    const proj = join(root, "C--work-repo");
    const other = join(root, "-home-x-other");
    mkdirSync(join(proj, "s-tracked", "subagents"), { recursive: true });
    mkdirSync(other, { recursive: true });
    const at = (ts: string, cwd: string) => (o: Record<string, unknown>) => ({ ...o, timestamp: ts, cwd });
    const inRepo = at("2026-11-30T10:00:00.000Z", "C:\\work\\repo");
    writeFileSync(join(proj, "s-tracked.jsonl"), jsonl(inRepo(hook("x".repeat(80))), inRepo(prompt("p")), inRepo(assistant("a1", u(0, 0, 1000, 10)))));
    writeFileSync(join(proj, "s-tracked", "subagents", "agent-abc.jsonl"), jsonl(assistant("sub1", u(5, 0, 0, 5), { isSidechain: true })));
    writeFileSync(join(proj, "s-tracked", "subagents", "agent-abc.meta.json"), "{}");
    writeFileSync(join(proj, "s-plain.jsonl"), jsonl(inRepo(prompt("p")), inRepo(assistant("b1", u(10, 0, 0, 10)))));
    writeFileSync(join(proj, "s-old.jsonl"), jsonl(at("2026-11-01T10:00:00.000Z", "C:\\work\\repo")(assistant("c1", u(1, 0, 0, 1)))));
    writeFileSync(join(other, "s-other.jsonl"), jsonl(at("2026-11-30T11:00:00.000Z", "/home/x/other")(assistant("d1", u(1, 0, 0, 1)))));
    writeFileSync(join(proj, "notes.txt"), "not a transcript");
    // a file not written since the start of the period is not even read
    const old = join(proj, "s-stale.jsonl");
    writeFileSync(old, jsonl(inRepo(assistant("e1", u(1, 0, 0, 1)))));
    utimesSync(old, new Date("2026-10-01"), new Date("2026-10-01"));

    const tracked = (id: string) => id === "s-tracked";
    const since = new Date("2026-11-20T00:00:00Z");
    const notes: string[] = [];
    const warn = (m: string) => notes.push(m);
    const all = await collectUsage({ since, dir: root }, tracked, warn);
    assert.deepEqual(all.map((s) => s.id).sort(), ["s-other", "s-plain", "s-tracked"]);
    const t = all.find((s) => s.id === "s-tracked")!;
    assert.equal(t.calls, 2);
    assert.equal(t.subagentCalls, 1);
    assert.equal(t.injectedTokens, 20);
    assert.ok(t.tracked && t.pluginShare! > 0);

    assert.deepEqual((await collectUsage({ since, dir: root, project: "WORK\\REPO" }, tracked, warn)).map((s) => s.id).sort(), ["s-plain", "s-tracked"]);
    // \ and / match each other, so a path typed either way works on every OS
    assert.deepEqual((await collectUsage({ since, dir: root, project: "work/repo" }, tracked, warn)).map((s) => s.id).sort(), ["s-plain", "s-tracked"]);
    assert.deepEqual((await collectUsage({ since, until: new Date("2026-11-30T10:30:00Z"), dir: root }, tracked, warn)).map((s) => s.id).sort(), ["s-plain", "s-tracked"]);
    assert.deepEqual(await collectUsage({ since, dir: join(root, "missing") }, tracked, warn), []);
    assert.deepEqual(notes, []);

    const report = usageReport(all, { since });
    assert.equal(report.groups.tracked.sessions, 1);
    assert.equal(report.groups.untracked.sessions, 2);
    const text = formatUsage(report);
    assert.match(text, /1 tracked, 2 untracked/);
    assert.match(text, /too few to compare/);
    assert.match(text, /s-tracked/);
    assert.match(text, /plugin share/);
    JSON.parse(JSON.stringify(report)); // --json output is plain data
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- review fixes ------------------------------------------------------------------------

test("a call copied into a later session file (fork, resume) counts once, in the session where it first appeared", async () => {
  const root = mkdtempSync(join(tmpdir(), "asf-usage-"));
  try {
    const proj = join(root, "C--work-repo");
    mkdirSync(proj, { recursive: true });
    const line = (sessionId: string, ts: string) => (o: Record<string, unknown>) => ({ ...o, sessionId, timestamp: ts, cwd: "/work/repo" });
    const orig = line("z-orig", "2026-11-30T10:00:00.000Z");
    // named so that the folder lists the fork first: order must come from the start time, not the name
    writeFileSync(join(proj, "z-orig.jsonl"), jsonl(orig(prompt("p")), orig({ ...assistant("m1", u(10, 0, 0, 1)), requestId: "r1" }), orig({ ...assistant("m2", u(10, 0, 0, 1)), requestId: "r2" })));
    // the fork copies the earlier lines (one keeps the original session id, one is rewritten), then goes on
    const fork = line("a-fork", "2026-11-30T12:00:00.000Z");
    writeFileSync(
      join(proj, "a-fork.jsonl"),
      jsonl(
        orig({ ...assistant("m1", u(10, 0, 0, 1)), requestId: "r1" }),
        { ...fork({ ...assistant("m2", u(10, 0, 0, 1)), requestId: "r2" }), timestamp: "2026-11-30T10:00:05.000Z" },
        fork(prompt("q")),
        fork({ ...assistant("m3", u(10, 0, 0, 1)), requestId: "r3" }),
      ),
    );
    const all = await collectUsage({ since: new Date("2026-11-29T00:00:00Z"), dir: root }, () => false, () => {});
    const byId = Object.fromEntries(all.map((s) => [s.id, s]));
    assert.equal(byId["z-orig"].calls, 2);
    assert.equal(byId["a-fork"].calls, 1);
    // the fork starts at its first own line, not at the copied original's
    assert.equal(byId["a-fork"].startedAt, "2026-11-30T10:00:05.000Z");
    assert.deepEqual(all.map((s) => s.id), ["z-orig", "a-fork"]);
    // a fork of a session that started before the period still does not count the copied calls
    const late = await collectUsage({ since: new Date("2026-11-30T10:00:02Z"), dir: root }, () => false, () => {});
    assert.deepEqual(late.map((s) => [s.id, s.calls]), [["a-fork", 1]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("call key: message id plus request id, else the request id alone", () => {
  assert.equal(callKey({ message: { id: "m" }, requestId: "r" }), "m|r");
  assert.equal(callKey({ message: { id: "m" } }), "m");
  assert.equal(callKey({ requestId: "r", message: {} }), "req|r");
  assert.equal(callKey({ message: {} }), undefined);
  const seen = new Set<string>();
  assert.equal(parseTranscript(jsonl({ ...assistant("x", u(1, 0, 0, 1)), message: { usage: u(1, 0, 0, 1) }, requestId: "r9" }), { seen }).calls.length, 1);
  assert.equal(parseTranscript(jsonl({ ...assistant("x", u(1, 0, 0, 1)), message: { usage: u(1, 0, 0, 1) }, requestId: "r9" }), { seen }).calls.length, 0);
});

test("prompts: only what a human typed; compact summaries, slash commands, interruptions and queued agent messages are not prompts", () => {
  assert.ok(isPersonPrompt(prompt("go", { origin: { kind: "human" } })));
  assert.ok(!isPersonPrompt(prompt("report from a subagent", { origin: { kind: "peer" } })));
  assert.ok(!isPersonPrompt(prompt("summary of the earlier conversation", { isCompactSummary: true })));
  assert.ok(!isPersonPrompt(prompt("shown only", { isVisibleInTranscriptOnly: true })));
  assert.ok(!isPersonPrompt(prompt("<command-name>/compact</command-name>")));
  assert.ok(!isPersonPrompt(prompt("<local-command-stdout>done</local-command-stdout>")));
  assert.ok(!isPersonPrompt(prompt("[Request interrupted by user]")));
  assert.ok(!isPersonPrompt({ type: "user", message: { content: "<command-message>x</command-message>" } }));
  const queued = (a: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "attachment", attachment: { type: "queued_command", prompt: "also fix the docs", ...a }, ...extra });
  assert.ok(isQueuedPrompt(queued({ commandMode: "prompt", origin: { kind: "human" } })));
  assert.ok(isQueuedPrompt(queued({}))); // older versions: no origin, no mode
  assert.ok(!isQueuedPrompt(queued({ commandMode: "prompt", origin: { kind: "peer" }, isMeta: true })));
  assert.ok(!isQueuedPrompt(queued({ commandMode: "prompt", origin: { kind: "coordinator" } })));
  assert.ok(!isQueuedPrompt(queued({ commandMode: "task-notification", origin: { kind: "task-notification" } })));
  assert.ok(!isQueuedPrompt(queued({}, { isMeta: true })));
  assert.ok(!isQueuedPrompt(queued({ prompt: "" })));
  const p = parseTranscript(jsonl(prompt("a", { origin: { kind: "human" } }), prompt("b", { isCompactSummary: true }), prompt("[Request interrupted by user]"), queued({ commandMode: "prompt", origin: { kind: "human" } })));
  assert.equal(p.prompts, 2);
});

test("plugin share: a compact boundary resets the injected text re-read by later calls", () => {
  const s = sessionUsage(
    "s1",
    jsonl(
      hook("y".repeat(400)), // 100 tokens
      assistant("c1", u(0, 0, 1000, 10)),
      { type: "system", subtype: "compact_boundary", timestamp: T0 },
      assistant("c2", u(0, 0, 1000, 10)), // no longer re-reads the start text
      hook("z".repeat(40)), // 10
      assistant("c3", u(0, 0, 1000, 10)),
      prompt("summary", { isCompactSummary: true }),
      assistant("c4", u(0, 0, 1000, 10)),
    ),
    [],
    true,
  );
  assert.equal(s.injectedTokens, 110);
  assert.equal(s.prompts, 0);
  assert.equal(s.pluginShare, (100 + 10) / 2000);
});

test("plugin share: subagent files count their own injections against their own later calls", () => {
  const main = jsonl(hook("y".repeat(400)), assistant("m1", u(0, 0, 1000, 1))); // 100 / 1000
  const sub = jsonl(assistant("s0", u(0, 0, 500, 1)), hook("z".repeat(80), "node ai-session-flow.mjs hook", "SubagentStart"), assistant("s1", u(0, 0, 1000, 1))); // 20 / 1000
  const s = sessionUsage("s", main, [sub], true);
  assert.equal(s.injectedTokens, 120);
  assert.equal(s.pluginShare, (100 + 20) / 2000);
  // the main thread's text is not re-read by a subagent's calls
  assert.equal(sessionUsage("s", main, [jsonl(assistant("s2", u(0, 0, 9000, 1)))], true).pluginShare, 100 / 1000);
});

test("plugin share is null (shown as -) when no call re-read the injected text", () => {
  const s = sessionUsage("s", jsonl(assistant("a", u(0, 0, 1000, 1)), hook("y".repeat(400))), [], true);
  assert.equal(s.injectedTokens, 100);
  assert.equal(s.pluginShare, null);
  const r = usageReport([{ ...s, startedAt: T0 }], { since: new Date(2026, 10, 1) });
  assert.match(formatUsage(r), /\s100\s+-$/m);
  assert.equal(r.groups.tracked.pluginShare.n, 0);
});

test("files are streamed line by line; an unreadable file is left out with a note", async () => {
  const root = mkdtempSync(join(tmpdir(), "asf-usage-"));
  try {
    const f = join(root, "lines.jsonl");
    writeFileSync(f, "a\r\nb\nc\n");
    const got: string[] = [];
    assert.equal(await eachLine(f, (l) => void got.push(l)), undefined);
    assert.deepEqual(got, ["a", "b", "c"]);
    const first: string[] = [];
    await eachLine(f, (l) => (first.push(l), false));
    assert.deepEqual(first, ["a"]);
    assert.ok((await eachLine(join(root, "missing.jsonl"), () => {})) instanceof Error);

    const proj = join(root, "p");
    mkdirSync(join(proj, "s-ok", "subagents", "agent-broken.jsonl"), { recursive: true }); // a folder: cannot be read as a file
    mkdirSync(join(proj, "s-bad.jsonl"), { recursive: true });
    writeFileSync(join(proj, "s-ok.jsonl"), jsonl({ ...assistant("a", u(1, 0, 0, 1)), cwd: "/w" }));
    const notes: string[] = [];
    const all = await collectUsage({ since: new Date("2026-11-01T00:00:00Z"), dir: root }, () => false, (m) => notes.push(m));
    assert.deepEqual(all.map((s) => [s.id, s.calls]), [["s-ok", 1]]);
    assert.equal(notes.length, 2);
    assert.ok(notes.some((n) => n.includes("s-bad.jsonl")));
    assert.ok(notes.some((n) => n.includes("agent-broken.jsonl")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent files are not read for a session outside the project or the period", async () => {
  const root = mkdtempSync(join(tmpdir(), "asf-usage-"));
  try {
    const proj = join(root, "p");
    // the subagent "file" is a folder: reading it would leave a note
    mkdirSync(join(proj, "s-elsewhere", "subagents", "agent-x.jsonl"), { recursive: true });
    mkdirSync(join(proj, "s-later", "subagents", "agent-x.jsonl"), { recursive: true });
    writeFileSync(join(proj, "s-elsewhere.jsonl"), jsonl({ ...assistant("a", u(1, 0, 0, 1)), sessionId: "s-elsewhere", cwd: "/other" }));
    writeFileSync(join(proj, "s-later.jsonl"), jsonl({ ...assistant("b", u(1, 0, 0, 1)), sessionId: "s-later", cwd: "/w/repo", timestamp: "2026-12-20T10:00:00.000Z" }));
    const notes: string[] = [];
    const all = await collectUsage({ since: new Date("2026-11-01T00:00:00Z"), until: new Date("2026-12-01T00:00:00Z"), dir: root, project: "repo" }, () => false, (m) => notes.push(m));
    assert.deepEqual(all, []);
    assert.deepEqual(notes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sessions with no API call are left out of the distributions and counted apart", () => {
  const g = groupStats([mk(100, 10, 1), mk(0, 0, 1), mk(0, 0, 0)]);
  assert.equal(g.withoutCalls, 2);
  assert.equal(g.calls.n, 1);
  assert.equal(g.calls.median, 10);
  assert.equal(g.weightedTotal.median, 100);
  assert.equal(g.weightedPerPrompt.n, 1);
  const text = formatUsage(usageReport([mk(100, 10, 1, { tracked: true }), mk(0, 0, 1, { tracked: true })], { since: new Date(2026, 10, 1) }));
  assert.match(text, /Left out of the numbers: 1 session with no API call \(1 tracked, 0 untracked\)/);
});

test("report: local days in the header (until shown inclusive), stable JSON keys, no NaN", () => {
  const { since, until } = parsePeriod("2026-11-27", "2026-12-03");
  const r = usageReport([], { since, until });
  const text = formatUsage(r);
  assert.match(text, /Sessions started 2026-11-27 to 2026-12-03 \(local time\)/);
  assert.match(text, /counts by its start time; all its calls count/);
  assert.match(formatUsage(usageReport([], { since })), /2026-11-27 onwards/);
  const s = mk(100, 2, 1, { tracked: true, startedAt: new Date(2026, 10, 28, 23, 30).toISOString() });
  assert.match(formatUsage(usageReport([s], { since })), new RegExp(`x ${localDay(new Date(2026, 10, 28))}`));
  const json = JSON.stringify(r);
  assert.ok(!json.includes("NaN"));
  const back = JSON.parse(json);
  assert.equal(back.project, null);
  assert.equal(back.groups.untracked.calls.median, null);
  assert.deepEqual(Object.keys(back.groups.tracked.pluginShare), ["n", "median", "p25", "p75", "p90"]);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(sessionUsage("s", "", [], false)))).sort(), ["calls", "cwd", "id", "injectedTokens", "pluginShare", "prompts", "startedAt", "subagentCalls", "tokens", "tracked", "weighted"]);
  assert.equal(sessionUsage("s", "", [], false).cwd, null);
});

test("project match: \\ and / alike, case ignored", () => {
  assert.ok(projectMatches("D:\\projetos\\ai-session-flow", "projetos/AI-session-flow"));
  assert.ok(projectMatches("/home/x/ai-session-flow", "x\\ai-session"));
  assert.ok(!projectMatches(null, "x"));
});

test("args: a value flag followed by another flag is a missing value", () => {
  assert.throws(() => parseArgs(["usage", "--since", "2026-11-01", "--project", "--json"]), /--project needs a value/);
  assert.throws(() => parseArgs(["usage", "--since"]), /--since needs a value/);
  assert.deepEqual(parseArgs(["usage", "--project=--odd", "--json"]).flags, { project: "--odd", json: true });
  // a checkpoint body may begin with a Markdown rule
  assert.equal(parseArgs(["checkpoint", "--body", "--- notes"]).flags.body, "--- notes");
});
