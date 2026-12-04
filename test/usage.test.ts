import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectUsage,
  formatUsage,
  groupStats,
  injectedText,
  isPersonPrompt,
  parseDate,
  parseTranscript,
  percentile,
  readTokens,
  sessionUsage,
  transcriptsRoot,
  usageReport,
  weighted,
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
  assert.equal(sessionUsage("s2", jsonl(assistant("a", u(1, 0, 0, 1))), [], false).pluginShare, undefined);
});

test("subagents are added to the session, their calls counted apart", () => {
  const sub = jsonl(prompt("task", { isSidechain: true }), assistant("sa", u(0, 0, 0, 100, 0), { isSidechain: true }), assistant("sa", u(0, 0, 0, 100), { isSidechain: true }));
  const s = sessionUsage("s", jsonl(prompt("hi"), assistant("m", u(10, 0, 0, 1))), [sub, sub], false);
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

test("group stats: per call, per prompt (sessions with prompts only), small-group flag", () => {
  const mk = (weightedTotal: number, calls: number, prompts: number) => ({ id: "x", tracked: false, calls, subagentCalls: 0, prompts, tokens: readTokens({}), weighted: weightedTotal, injectedTokens: 0 });
  const g = groupStats([mk(100, 10, 2), mk(300, 10, 0), mk(200, 0, 0)]);
  assert.equal(g.sessions, 3);
  assert.ok(g.small);
  assert.equal(g.weightedPerCall.n, 2);
  assert.equal(g.weightedPerCall.median, 20);
  assert.equal(g.weightedPerPrompt.n, 1);
  assert.equal(g.weightedPerPrompt.median, 50);
  assert.equal(g.pluginShare, undefined);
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
});

test("collectUsage walks project folders, subagents, period and project filters", () => {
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
    const all = collectUsage({ since, dir: root }, tracked);
    assert.deepEqual(all.map((s) => s.id).sort(), ["s-other", "s-plain", "s-tracked"]);
    const t = all.find((s) => s.id === "s-tracked")!;
    assert.equal(t.calls, 2);
    assert.equal(t.subagentCalls, 1);
    assert.equal(t.injectedTokens, 20);
    assert.ok(t.tracked && t.pluginShare! > 0);

    assert.deepEqual(collectUsage({ since, dir: root, project: "WORK\\REPO" }, tracked).map((s) => s.id).sort(), ["s-plain", "s-tracked"]);
    assert.deepEqual(collectUsage({ since, until: new Date("2026-11-30T10:30:00Z"), dir: root }, tracked).map((s) => s.id).sort(), ["s-plain", "s-tracked"]);
    assert.deepEqual(collectUsage({ since, dir: join(root, "missing") }, tracked), []);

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
