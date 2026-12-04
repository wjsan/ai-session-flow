import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attentionOption, backgroundRunning, isPauseCommand, noticeFallbackOnce, startsBackground, taskFinished } from "../src/attention.js";
import { parseConfig } from "../src/config.js";
import { holderGone, planIssue } from "../src/flush.js";
import { applyEvent, handleHook, type HookInput } from "../src/hooks.js";
import { mergeOptions } from "../src/init.js";
import { setExplicitAttention } from "../src/local.js";
import { ATTENTION, SETTABLE_ATTENTION } from "../src/stages.js";
import { newSession, resolveSession, saveSession, sessionKey, type SessionState } from "../src/state.js";
import { attentionVerdict } from "../src/sync.js";

// No hook reads git here: the session's cwd is not a repository.
process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-att-"));
const cwd = mkdtempSync(join(tmpdir(), "asf-cwd-"));
const config = parseConfig("project: { owner: acme, number: 1 }\n", "x.yml");
const T0 = new Date("2026-12-04T12:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const minutesAgo = (m: number) => at(-m).toISOString();

function session(): SessionState {
  return newSession("claude-code", "s1", cwd, "x.yml");
}
function ev(s: SessionState, hook_event_name: string, extra: Partial<HookInput> = {}, now = T0): SessionState {
  applyEvent(s, config, { session_id: s.id, cwd, hook_event_name, ...extra }, now);
  return s;
}
const bgBash = { tool_name: "Bash", tool_input: { command: "npm run watch", run_in_background: true }, tool_response: { backgroundTaskId: "b1" } };
const bgAgent = { tool_name: "Agent", tool_input: { prompt: "x" }, tool_response: { status: "async_launched", agentId: "a1" } };

test("ATTENTION has the five values plus idle, in board order; idle cannot be set by hand", () => {
  assert.deepEqual([...ATTENTION], ["working", "waiting", "background", "paused", "idle", "stopped"]);
  assert.deepEqual([...SETTABLE_ATTENTION], ["working", "waiting", "background", "paused", "stopped"]);
});

test("config: display names and background_stale_minutes", () => {
  assert.equal(config.attention.background, "🔵 Background");
  assert.equal(config.attention.paused, "🟣 Paused");
  assert.equal(config.attention.idle, "🟠 Idle");
  assert.equal(config.backgroundStaleMinutes, 240);
  const custom = parseConfig("project: { owner: a, number: 1 }\nattention: { paused: Pausada, idle: Parada }\nbackground_stale_minutes: 60\n", "x.yml");
  assert.equal(custom.attention.paused, "Pausada");
  assert.equal(custom.attention.idle, "Parada");
  assert.equal(custom.attention.background, "🔵 Background");
  assert.equal(custom.backgroundStaleMinutes, 60);
});

test("a background task is read from the tool input or the async response", () => {
  assert.equal(startsBackground(bgBash.tool_input, bgBash.tool_response), true);
  assert.equal(startsBackground(bgAgent.tool_input, bgAgent.tool_response), true);
  assert.equal(startsBackground({ command: "npm test" }, { stdout: "ok" }), false);
  assert.equal(startsBackground(undefined, "text"), false);
  assert.equal(taskFinished({ status: "completed" }), true);
  assert.equal(taskFinished({ status: "Killed" }), true);
  assert.equal(taskFinished({ status: "running" }), false);
  assert.equal(taskFinished({}), false); // unknown counts as running
  assert.equal(backgroundRunning([{ status: "completed" }, { status: "running" }], false), true);
  assert.equal(backgroundRunning([{ status: "failed" }], true), false); // the list wins over the mark
  assert.equal(backgroundRunning(undefined, true), true);
  assert.equal(backgroundRunning(undefined, undefined), false);
});

test("Stop: background while a task runs, waiting otherwise (D1)", () => {
  const running = [{ id: "b1", type: "shell", status: "running" }];
  assert.equal(ev(ev(session(), "PostToolUse", bgBash), "Stop", { background_tasks: running }).attention, "background");
  // the field is there and every task finished: the person is needed, whatever the mark says
  assert.equal(ev(ev(session(), "PostToolUse", bgBash), "Stop", { background_tasks: [{ status: "completed" }] }).attention, "waiting");
  assert.equal(ev(ev(session(), "PostToolUse", bgBash), "Stop", { background_tasks: [] }).attention, "waiting");
  // a task started in an earlier turn still running: background, even with no mark this turn
  assert.equal(ev(ev(session(), "PostToolUse", { tool_name: "Read" }), "Stop", { background_tasks: running }).attention, "background");
  assert.equal(ev(ev(session(), "PostToolUse", { tool_name: "Read" }), "Stop").attention, "waiting");
});

test("Stop without background_tasks (older Claude Code) falls back to the turn mark", () => {
  const s = ev(session(), "PostToolUse", bgAgent);
  assert.equal(s.backgroundTurn, true);
  ev(s, "Stop");
  assert.equal(s.attention, "background");
  assert.equal(s.backgroundTurn, false); // cleared at every Stop
  // the agent is re-invoked when the task ends, starts nothing new: waiting
  ev(ev(s, "PostToolUse", { tool_name: "Read" }), "Stop");
  assert.equal(s.attention, "waiting");
  // the mark is also cleared by a prompt
  const p = ev(session(), "PostToolUse", bgBash);
  ev(p, "UserPromptSubmit", { prompt: "go on" });
  assert.equal(p.backgroundTurn, false);
});

test("idle_prompt does not override background; it still sets waiting otherwise", () => {
  const s = ev(ev(session(), "PostToolUse", bgBash), "Stop", { background_tasks: [{ status: "running" }] });
  ev(s, "Notification", { notification_type: "idle_prompt" });
  assert.equal(s.attention, "background");
  const w = ev(ev(session(), "PostToolUse", { tool_name: "Read" }), "Notification", { notification_type: "idle_prompt" });
  assert.equal(w.attention, "waiting");
  // a permission prompt in background: someone is needed now
  ev(s, "Notification", { notification_type: "permission_prompt" });
  assert.equal(s.attention, "waiting");
});

test("paused survives tool use, Stop and notifications; written at once", () => {
  const s = session();
  setExplicitAttention(s, "paused", T0);
  assert.equal(s.paused, true);
  assert.equal(s.attention, "paused");
  assert.equal(s.attentionImmediate, true);
  s.attentionImmediate = false;

  // a background task re-invokes the agent: working while it acts...
  ev(s, "PostToolUse", { tool_name: "Read" });
  assert.equal(s.attention, "working");
  // ...and paused again at the end of the turn, not waiting or background
  ev(s, "Stop", { background_tasks: [{ status: "running" }] });
  assert.equal(s.attention, "paused");
  assert.equal(s.attentionImmediate, true);

  ev(s, "Notification", { notification_type: "idle_prompt" });
  assert.equal(s.attention, "paused");
  // a permission prompt needs someone now (D4); the flag stays for the next end of turn
  ev(s, "Notification", { notification_type: "permission_prompt" });
  assert.equal(s.attention, "waiting");
  assert.equal(s.paused, true);
  ev(s, "Stop");
  assert.equal(s.attention, "paused");
});

test("paused is cleared by a prompt or an explicit attention command, not by the pause command", () => {
  const s = session();
  setExplicitAttention(s, "paused", T0);
  ev(s, "UserPromptSubmit", { prompt: "/ai-session-flow:pause" });
  assert.equal(s.paused, true);
  assert.equal(s.attention, "paused");
  ev(s, "UserPromptSubmit", { prompt: "Base directory...\n<!-- ai-session-flow:pause -->\nReply only: paused." });
  assert.equal(s.paused, true);
  assert.equal(s.lastPrompt, undefined); // the pause command is not the request shown on the card

  ev(s, "UserPromptSubmit", { prompt: "I'm back, continue" });
  assert.equal(s.paused, false);
  assert.equal(s.attention, "working");
  ev(s, "Stop");
  assert.equal(s.attention, "waiting");

  setExplicitAttention(s, "paused", T0);
  setExplicitAttention(s, "working", T0);
  assert.equal(s.paused, false);
  setExplicitAttention(s, "paused", T0);
  setExplicitAttention(s, "waiting", T0);
  assert.equal(s.paused, false);
});

test("the pause prompt sets paused from any attention, and SessionEnd clears the flag", () => {
  const s = ev(ev(session(), "PostToolUse", bgBash), "Stop", { background_tasks: [{ status: "running" }] });
  ev(s, "UserPromptSubmit", { prompt: "/pause" });
  assert.equal(s.attention, "paused");
  assert.equal(s.attentionImmediate, true);
  ev(s, "SessionEnd");
  assert.equal(s.attention, "stopped");
  assert.equal(s.paused, false);
});

test("isPauseCommand: raw, namespaced and expanded forms only", () => {
  assert.equal(isPauseCommand("/ai-session-flow:pause"), true);
  assert.equal(isPauseCommand("  /ai-session-flow:pause  "), true);
  assert.equal(isPauseCommand("/pause"), true);
  assert.equal(isPauseCommand("<command-message>ai-session-flow:pause</command-message>\n<command-name>/ai-session-flow:pause</command-name>"), true);
  assert.equal(isPauseCommand("x\n<!-- ai-session-flow:pause -->\nReply only: paused."), true);
  assert.equal(isPauseCommand("/pause the build please"), false); // /pause with words is not clearly ours
  assert.equal(isPauseCommand("please pause the session"), false);
  assert.equal(isPauseCommand("/ai-session-flow:pauser"), false);
  assert.equal(isPauseCommand(undefined), false);
});

test("StopFailure: an API error ends the turn waiting for the person (D3)", () => {
  const s = ev(ev(session(), "PostToolUse", bgBash), "StopFailure", { error: "rate_limit" });
  assert.equal(s.attention, "waiting");
  assert.equal(s.backgroundTurn, false);
});

test("a hook after sync wrote idle brings the session back to working (D11)", () => {
  const s = session();
  s.attention = "idle";
  ev(s, "PostToolUse", { tool_name: "Read" }, at(1));
  assert.equal(s.attention, "working");
  assert.equal(s.attentionChangedAt, at(1).toISOString());
});

test("handleHook blocks the pause command prompt (zero tokens) and pauses the session", () => {
  const cfg = join(cwd, ".ai-session-flow.yml");
  writeFileSync(cfg, "project: { owner: acme, number: 1 }\n");
  const base = { session_id: "hook-pause", cwd };
  handleHook({ ...base, hook_event_name: "SessionStart" }, "/x/cli.mjs");
  const out = handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "/ai-session-flow:pause" }, "/x/cli.mjs");
  assert.equal(JSON.parse(out.stdout!).decision, "block");
  const normal = handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hello" }, "/x/cli.mjs");
  assert.ok(!normal.stdout?.includes("block"));
});

test("resolveSession: --session, AI_SESSION_FLOW_SESSION, then CLAUDE_CODE_SESSION_ID (D6)", () => {
  saveSession(newSession("claude-code", "from-claude", cwd));
  saveSession(newSession("claude-code", "from-env", cwd));
  saveSession(newSession("claude-code", "last-used", cwd));
  assert.equal(resolveSession(undefined, { CLAUDE_CODE_SESSION_ID: "from-claude" }).id, "from-claude");
  assert.equal(resolveSession(undefined, { AI_SESSION_FLOW_SESSION: "from-env", CLAUDE_CODE_SESSION_ID: "from-claude" }).id, "from-env");
  assert.equal(resolveSession("from-env", { CLAUDE_CODE_SESSION_ID: "from-claude" }).id, "from-env");
  assert.equal(resolveSession(undefined, {}).id, "last-used");
});

test("holderGone: paused never by heartbeat, background after background_stale_minutes (D7)", () => {
  const remote = (attention: string, minutes: number) => ({ "Session attention": attention, "Session heartbeat": minutesAgo(minutes), Session: "codex:m:other" });
  assert.equal(holderGone(config, remote("🟣 Paused", 60 * 24 * 7), T0), false);
  assert.equal(holderGone(config, remote("🔵 Background", 60), T0), false);
  assert.equal(holderGone(config, remote("🔵 Background", 241), T0), true);
  // waiting keeps today's rule
  assert.equal(holderGone(config, remote("🟡 Waiting", 29), T0), false);
  assert.equal(holderGone(config, remote("🟡 Waiting", 31), T0), true);
  assert.equal(holderGone(config, remote("🟠 Idle", 1), T0), true);
  assert.equal(holderGone(config, remote("⚪ Stopped", 1), T0), true);
});

test("planIssue: a stale paused holder is not taken over without --force", () => {
  const s = session();
  s.issues["acme/svc#1"] = { max: "planning", active: ["planning"], bind: { force: false, comment: true } };
  const paused = { Session: "codex:m:other", "Session attention": "🟣 Paused", "Session heartbeat": minutesAgo(600) };
  assert.ok(planIssue(config, s, "acme/svc#1", s.issues["acme/svc#1"], paused, undefined, T0).lost?.includes("held by live session"));
  const forced = planIssue(config, s, "acme/svc#1", { ...s.issues["acme/svc#1"], bind: { force: true, comment: true } }, paused, undefined, T0);
  assert.equal(forced.lost, undefined);
  assert.ok(forced.started?.includes("forced"));
  const bg = { ...paused, "Session attention": "🔵 Background", "Session heartbeat": minutesAgo(60) };
  assert.ok(planIssue(config, s, "acme/svc#1", s.issues["acme/svc#1"], bg, undefined, T0).lost);
  assert.equal(planIssue(config, s, "acme/svc#1", s.issues["acme/svc#1"], { ...bg, "Session heartbeat": minutesAgo(300) }, undefined, T0).lost, undefined);
});

test("sync: working + stale → idle with the agent alive, stopped when gone or unknown", () => {
  const stale = minutesAgo(31);
  const fresh = minutesAgo(5);
  assert.equal(attentionVerdict(config, "working", stale, T0, "alive")?.to, "idle");
  assert.equal(attentionVerdict(config, "working", stale, T0, "unknown")?.to, "stopped");
  assert.equal(attentionVerdict(config, "working", fresh, T0, "alive"), undefined);
  for (const a of ["working", "waiting", "background", "paused", "idle"] as const) {
    assert.equal(attentionVerdict(config, a, fresh, T0, "gone")?.to, "stopped", a);
  }
  assert.equal(attentionVerdict(config, "stopped", stale, T0, "gone"), undefined);
});

test("sync: paused and waiting never go stale; background only after background_stale_minutes without process info", () => {
  const week = minutesAgo(60 * 24 * 7);
  for (const agent of ["alive", "unknown"] as const) {
    assert.equal(attentionVerdict(config, "paused", week, T0, agent), undefined);
    assert.equal(attentionVerdict(config, "waiting", week, T0, agent), undefined);
    assert.equal(attentionVerdict(config, "idle", week, T0, agent), undefined);
  }
  assert.equal(attentionVerdict(config, "background", minutesAgo(60), T0, "unknown"), undefined);
  assert.equal(attentionVerdict(config, "background", minutesAgo(241), T0, "unknown")?.to, "stopped");
  // the process is running: its own work goes on, however long
  assert.equal(attentionVerdict(config, "background", week, T0, "alive"), undefined);
});

test("option fallback: the closest older value, and one notice per session (D9)", () => {
  const old = ["🟢 Working", "🟡 Waiting", "⚪ Stopped"].map((name) => ({ name }));
  assert.deepEqual(attentionOption(config, "background", old), { name: "🟢 Working", fallback: true });
  assert.deepEqual(attentionOption(config, "paused", old), { name: "🟡 Waiting", fallback: true });
  assert.deepEqual(attentionOption(config, "idle", old), { name: "⚪ Stopped", fallback: true });
  assert.deepEqual(attentionOption(config, "waiting", old), { name: "🟡 Waiting", fallback: false });
  assert.deepEqual(attentionOption(config, "paused", [...old, { name: "🟣 Paused" }]), { name: "🟣 Paused", fallback: false });
  assert.deepEqual(attentionOption(config, "paused", undefined), { name: "🟣 Paused", fallback: false });

  const s = session();
  s.issues.k = { max: "implementation", active: ["implementation"] };
  setExplicitAttention(s, "paused", T0);
  const remote = { Session: sessionKey(s), "Session stage": "Implementation", "Session attention": "🟢 Working", "Session heartbeat": T0.toISOString() };
  const plan = planIssue(config, s, "k", s.issues.k, remote, undefined, T0, old);
  assert.equal(plan.set["Session attention"], "🟡 Waiting");
  assert.equal(plan.attentionFallback, "🟡 Waiting");
  // already showing the fallback: nothing to write
  assert.equal(planIssue(config, s, "k", s.issues.k, { ...remote, "Session attention": "🟡 Waiting" }, undefined, T0, old).set["Session attention"], undefined);

  noticeFallbackOnce(s, config, "paused", "🟡 Waiting");
  noticeFallbackOnce(s, config, "background", "🟢 Working");
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0], /no option "🟣 Paused".*"🟡 Waiting".*ai-session-flow init/);
});

test("init mergeOptions adds only the missing options, keeping every existing one with its id", () => {
  const existing = [
    { id: "o1", name: "🟢 Working", color: "GREEN", description: "" },
    { id: "o2", name: "🟡 Waiting", color: "YELLOW", description: "needs you" },
    { id: "o3", name: "⚪ Stopped", color: "GRAY", description: "" },
    { id: "o4", name: "Custom", color: "RED", description: "" },
  ];
  const wanted = ATTENTION.map((a) => ({ name: config.attention[a], color: a }));
  const { options, added } = mergeOptions(existing, wanted);
  assert.deepEqual(added, ["🔵 Background", "🟣 Paused", "🟠 Idle"]);
  assert.deepEqual(options.map((o) => o.name), ["🟢 Working", "🟡 Waiting", "🔵 Background", "🟣 Paused", "🟠 Idle", "⚪ Stopped", "Custom"]);
  for (const e of existing) assert.deepEqual(options.find((o) => o.id === e.id), e); // kept as it was
  assert.equal(options.filter((o) => !o.id).length, 3);
  // nothing to add: the same list back, nothing added
  const again = mergeOptions(options.map((o, i) => ({ ...o, id: o.id ?? `n${i}` })), wanted);
  assert.deepEqual(again.added, []);
});
