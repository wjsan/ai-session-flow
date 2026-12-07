import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attentionOption, backgroundRunning, isPauseCommand, noticeFallbackOnce, startsBackground, taskFinished } from "../src/attention.js";
import { ConfigError, parseConfig } from "../src/config.js";
import { holderGone, planIssue, settleImmediate } from "../src/flush.js";
import { applyEvent, handleHook, type HookInput } from "../src/hooks.js";
import { mergeOptions, planSelectField } from "../src/init.js";
import { setExplicitAttention } from "../src/local.js";
import { ATTENTION, SETTABLE_ATTENTION } from "../src/stages.js";
import { newSession, resolveSession, saveSession, sessionKey, type SessionState } from "../src/state.js";
import { applyVerdictLocally, attentionVerdict, judgedAttention } from "../src/sync.js";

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
  // re-invoked turn (no prompt since the last Stop), a task still running: background, even with no mark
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
  ev(s, "UserPromptSubmit", { prompt: "/ai-session-flow:pause" });
  assert.equal(s.attention, "paused");
  assert.equal(s.attentionImmediate, true);
  ev(s, "SessionEnd");
  assert.equal(s.attention, "stopped");
  assert.equal(s.paused, false);
});

test("isPauseCommand: raw, namespaced and expanded forms only", () => {
  assert.equal(isPauseCommand("/ai-session-flow:pause"), true);
  assert.equal(isPauseCommand("  /ai-session-flow:pause  "), true);
  assert.equal(isPauseCommand("/pause"), false); // may be another plugin's command
  assert.equal(isPauseCommand("<command-message>ai-session-flow:pause</command-message>\n<command-name>/ai-session-flow:pause</command-name>"), true);
  assert.equal(isPauseCommand("x\n<!-- ai-session-flow:pause -->\nReply only: paused."), true);
  assert.equal(isPauseCommand("/ai-session-flow:pause now"), false); // the command alone, nothing else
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

// ---- review fixes ----

const devServer = [{ id: "d1", type: "shell", status: "running", command: "npm run dev" }];

test("Stop: a long-lived task started earlier does not hide a reply to the person's prompt", () => {
  // dev server started in an earlier turn
  const s = ev(session(), "UserPromptSubmit", { prompt: "start the dev server" });
  ev(ev(s, "PostToolUse", bgBash), "Stop", { background_tasks: devServer });
  assert.equal(s.attention, "background");
  // the person asks something, the agent replies with a question and starts nothing: waiting
  ev(s, "UserPromptSubmit", { prompt: "what should the button say?" });
  ev(ev(s, "PostToolUse", { tool_name: "Read" }), "Stop", { background_tasks: devServer });
  assert.equal(s.attention, "waiting");
  assert.equal(s.promptTurn, false); // cleared at Stop
  // the agent re-invoked by a task or a wake-up (no prompt since the last Stop), a task still running
  ev(ev(s, "PostToolUse", { tool_name: "Read" }), "Stop", { background_tasks: devServer });
  assert.equal(s.attention, "background");
  // a new background task in a turn started by a prompt
  ev(s, "UserPromptSubmit", { prompt: "run the e2e suite" });
  ev(ev(s, "PostToolUse", bgAgent), "Stop", { background_tasks: [...devServer, { id: "a1", type: "subagent", status: "running" }] });
  assert.equal(s.attention, "background");
  // StopFailure also ends the prompt's turn
  ev(s, "UserPromptSubmit", { prompt: "again" });
  ev(s, "StopFailure", { error: "server_error" });
  assert.equal(s.promptTurn, false);
});

test("backgroundRunning: the rule with and without the list", () => {
  const running = [{ status: "running" }];
  assert.equal(backgroundRunning(running, false, true), false); // prompt turn, nothing started
  assert.equal(backgroundRunning(running, true, true), true); // prompt turn, started one
  assert.equal(backgroundRunning(running, false, false), true); // re-invoked turn
  assert.equal(backgroundRunning([{ status: "completed" }], true, false), false);
  assert.equal(backgroundRunning(undefined, false, false), false); // no list: mark only
  assert.equal(backgroundRunning(undefined, true, true), true);
});

test("isPauseCommand: anchored, a pasted text quoting the command or the marker is a normal prompt", () => {
  const diff = [
    "Review this diff please:",
    "diff --git a/plugins/claude-code/commands/pause.md b/plugins/claude-code/commands/pause.md",
    "+<!-- ai-session-flow:pause -->",
    "+The session is paused on the board. Reply only: paused.",
  ].join("\n");
  assert.equal(isPauseCommand(diff), false); // the marker is not alone on its line
  const transcript = "Here is what happened:\n> /ai-session-flow:pause\n<command-name>/ai-session-flow:pause</command-name>\nwhy?";
  assert.equal(isPauseCommand(transcript), false); // the tag is not at the start
  const long = "Context:\n" + "x".repeat(1200) + "\n<!-- ai-session-flow:pause -->\n";
  assert.equal(isPauseCommand(long), false); // the marker alone on its line, but far longer than the command
  // the real expanded command, with Claude Code's framing
  const expanded = "Base directory for this command: C:/x/plugins/claude-code\n\npaused\n\n<!-- ai-session-flow:pause -->\nThe session is paused on the board. Reply only: paused.";
  assert.equal(isPauseCommand(expanded), true);
  assert.equal(isPauseCommand("<command-name>/ai-session-flow:pause</command-name>"), true);
  assert.equal(isPauseCommand("/ai-session-flow:pause\nand also fix the bug"), false);
});

test("handleHook does not block a pasted diff that contains the pause marker", () => {
  const cfg = join(cwd, ".ai-session-flow.yml");
  writeFileSync(cfg, "project: { owner: acme, number: 1 }\n");
  const base = { session_id: "hook-paste", cwd };
  handleHook({ ...base, hook_event_name: "SessionStart" }, "/x/cli.mjs");
  const out = handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "look at this:\n+<!-- ai-session-flow:pause -->\n" + "y".repeat(50) }, "/x/cli.mjs");
  assert.ok(!out.stdout?.includes("block"));
});

test("idle_prompt while paused: back to paused only from working, a pending permission prompt stays", () => {
  const s = session();
  setExplicitAttention(s, "paused", T0);
  ev(s, "Notification", { notification_type: "permission_prompt" });
  assert.equal(s.attention, "waiting");
  ev(s, "Notification", { notification_type: "idle_prompt" });
  assert.equal(s.attention, "waiting"); // someone is still needed (D4)
  assert.equal(s.paused, true);
  // a task re-invoked the agent and its turn never ended (no Stop): working → paused
  ev(s, "PostToolUse", { tool_name: "Read" });
  ev(s, "Notification", { notification_type: "idle_prompt" });
  assert.equal(s.attention, "paused");
});

test("SessionStart clears the pause on startup, resume and clear, keeps it on compact", () => {
  for (const source of ["startup", "resume", "clear"]) {
    const s = session();
    setExplicitAttention(s, "paused", T0);
    ev(s, "SessionStart", { source });
    assert.equal(s.paused, false, source);
  }
  const c = session();
  setExplicitAttention(c, "paused", T0);
  ev(c, "SessionStart", { source: "compact" });
  assert.equal(c.paused, true);
  ev(c, "Stop");
  assert.equal(c.attention, "paused");
});

test("sync judges a local session by its own attention, never the fallback board name", () => {
  // un-migrated board: background shows as working, paused as waiting
  const bg = { ...session(), attention: "background" as const };
  assert.equal(judgedAttention(config, "🟢 Working", bg), "background");
  assert.equal(attentionVerdict(config, judgedAttention(config, "🟢 Working", bg), minutesAgo(60), T0, "alive"), undefined);
  const paused = { ...session(), attention: "working" as const, paused: true };
  assert.equal(judgedAttention(config, "🟢 Working", paused), "paused"); // a task re-invoked it
  assert.equal(attentionVerdict(config, "paused", minutesAgo(600), T0, "alive"), undefined);
  // no local session: the board's value
  assert.equal(judgedAttention(config, "🟢 Working"), "working");
  // an ended local session: the board's value (its last flush may not have landed)
  assert.equal(judgedAttention(config, "🟢 Working", { attention: "stopped" }), "working");
});

test("sync writes the local session only when it did not move on, and bumps its version", () => {
  const s = session();
  s.version = s.flushedVersion = 7;
  const judged = { version: 7, attention: "working" as const, paused: undefined };
  assert.equal(applyVerdictLocally(s, judged, "idle", "alive", at(40)), true);
  assert.equal(s.attention, "idle");
  assert.equal(s.attentionChangedAt, at(40).toISOString());
  assert.equal(s.version, 8);
  assert.equal(s.flushedVersion, 8); // sync writes the board itself

  // a hook changed the session after sync read it: skipped
  const moved = session();
  moved.version = 8;
  moved.flushedVersion = 7;
  moved.attention = "waiting";
  assert.equal(applyVerdictLocally(moved, judged, "idle", "alive", at(40)), false);
  assert.equal(moved.attention, "waiting");
  // same version but not flushed yet: the flusher has newer work, skipped
  const pending = session();
  pending.version = 7;
  pending.flushedVersion = 6;
  assert.equal(applyVerdictLocally(pending, judged, "idle", "alive", at(40)), false);
  // the agent process is gone: nothing newer can come, applied
  assert.equal(applyVerdictLocally(moved, judged, "stopped", "gone", at(40)), true);
  assert.equal(moved.attention, "stopped");
  assert.equal(moved.paused, false);
});

test("flush keeps attentionImmediate when a newer value landed after the snapshot", () => {
  const s = session();
  s.version = 5;
  s.attentionImmediate = true;
  settleImmediate(s, 4, undefined); // paused landed after the snapshot (version 4)
  assert.equal(s.attentionImmediate, true);
  settleImmediate(s, 5, Date.now() + 1000); // waiting for the debounce
  assert.equal(s.attentionImmediate, true);
  settleImmediate(s, 5, undefined);
  assert.equal(s.attentionImmediate, false);
});

test("init adds missing options only to the attention field; the stage field reports them", () => {
  const stage = [{ id: "s1", name: "Planning", color: "GRAY", description: "" }];
  const wanted = [{ name: "Planning", color: "GRAY" }, { name: "Testing", color: "BLUE" }];
  const st = planSelectField("Session stage", stage, wanted, false, false);
  assert.equal(st.report, 'ERROR field "Session stage" is missing options: Testing');
  assert.equal(st.update, undefined);
  const att = planSelectField("Session attention", stage, wanted, true, true);
  assert.match(att.report, /^would add options to field "Session attention": Testing/);
  assert.equal(att.update?.length, 2);
  assert.equal(planSelectField("x", stage, [wanted[0]], false, false).report, 'ok field "x"');
});

test("resolveSession: an unknown CLAUDE_CODE_SESSION_ID says where the id came from", () => {
  assert.throws(() => resolveSession(undefined, { CLAUDE_CODE_SESSION_ID: "nope" }), /nope \(from CLAUDE_CODE_SESSION_ID\).*--session/);
  assert.throws(() => resolveSession("nope", {}), (e: Error) => !e.message.includes("CLAUDE_CODE_SESSION_ID"));
});

test("config: durations must be positive numbers (the debounce may be 0)", () => {
  const base = "project: { owner: a, number: 1 }\n";
  for (const key of ["stale_minutes", "background_stale_minutes", "heartbeat_minutes", "attention_debounce_seconds"]) {
    assert.throws(() => parseConfig(base + key + ": -5\n", "x.yml"), ConfigError, key);
    assert.throws(() => parseConfig(base + key + ": soon\n", "x.yml"), ConfigError, key);
  }
  for (const key of ["stale_minutes", "background_stale_minutes", "heartbeat_minutes"]) {
    assert.throws(() => parseConfig(base + key + ": 0\n", "x.yml"), ConfigError, key);
  }
  assert.equal(parseConfig(base + "attention_debounce_seconds: 0\n", "x.yml").attentionDebounceSeconds, 0);
  assert.equal(parseConfig(base + "background_stale_minutes: 90\n", "x.yml").backgroundStaleMinutes, 90);
  assert.equal(parseConfig(base + "stale_minutes: '45'\n", "x.yml").staleMinutes, 45);
});
