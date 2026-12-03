import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyTool, compilePatterns } from "../src/classify.js";
import { parseConfig } from "../src/config.js";
import { planIssue } from "../src/flush.js";
import { originUrl } from "../src/git.js";
import { applyEffect, requestBind, requestRelease, setAttention, stageForEffect } from "../src/local.js";
import { newSession, sessionKey, updateSession, type IssueState } from "../src/state.js";
import { VERSION } from "../src/version.js";

const config = parseConfig(
  `project: { owner: acme, number: 1 }
board: { field: Status, map: { implementation: In Progress, review: In Review } }
`,
  "x.yml",
);
const boardOptions = ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ name }));
const T0 = new Date("2026-12-03T12:00:00Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

test("version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

test("classifyTool maps edits, runs, commits and pull requests", () => {
  const p = compilePatterns({ run: [String.raw`\bprs-dev\b`] });
  const kinds = (tool: string, input: Record<string, unknown>) => classifyTool(tool, input, p).map((e) => e.kind);
  assert.deepEqual(classifyTool("Edit", { file_path: "/r/a.ts" }, p), [{ kind: "edit", path: "/r/a.ts" }]);
  assert.deepEqual(classifyTool("NotebookEdit", { notebook_path: "/r/n.ipynb" }, p), [{ kind: "edit", path: "/r/n.ipynb" }]);
  assert.deepEqual(kinds("Bash", { command: "npm test" }), ["run"]);
  assert.deepEqual(kinds("PowerShell", { command: "dotnet build -c Release" }), ["run"]);
  assert.deepEqual(kinds("Bash", { command: "prs-dev flash pedal" }), ["run"]);
  assert.deepEqual(kinds("Bash", { command: "gh pr create --base main" }), ["review"]);
  assert.deepEqual(kinds("Bash", { command: "git status && ls" }), []);
  assert.deepEqual(kinds("Bash", { command: "gh issue view 3" }), []);
  assert.deepEqual(kinds("Bash", { command: 'node "/x/ai-session-flow.mjs" bind 3' }), []);
  assert.deepEqual(kinds("Bash", { command: "ai-session-flow status" }), []);
  assert.deepEqual(kinds("Read", { file_path: "/r/a.ts" }), []);
  // a repository whose name contains the tool's name still counts (seen in a real session)
  const real = 'cd /d/projetos/ai-session-flow-sandbox && git add teste.txt && git commit -q -m "x" && git push -u origin 2-teste-real && gh pr create --title t --body "Refs #2"';
  assert.deepEqual(kinds("Bash", { command: real }), ["edit", "review"]);
  const cwd = classifyTool("Bash", { command: real }, p)[1];
  assert.equal(cwd.kind === "review" && cwd.cwd, process.platform === "win32" ? "D:/projetos/ai-session-flow-sandbox" : "/d/projetos/ai-session-flow-sandbox");
});

test("stageForEffect: run is experimentation before code changes, testing after, nothing past review", () => {
  const issue = (max: IssueState["max"], active: IssueState["active"] = []): IssueState => ({ max, active });
  const run = { kind: "run" as const, command: "npm test" };
  assert.equal(stageForEffect(issue("planning", ["planning"]), run), "experimentation");
  assert.equal(stageForEffect(issue("implementation", ["implementation"]), run), "testing");
  assert.equal(stageForEffect(issue("review", ["implementation", "review"]), run), undefined);
  assert.equal(stageForEffect(issue("planning"), { kind: "edit", path: "x" }), "implementation");
  assert.equal(stageForEffect(issue("testing"), { kind: "review", command: "gh pr create" }), "review");
});

test("applyEffect binds the branch issue of a tracked repo and ignores edits outside git", () => {
  const s = newSession("claude-code", "s1", "/w", "x.yml");
  const git = { root: "/w/svc", branch: "42-fix", owner: "acme", repo: "svc" };
  assert.equal(applyEffect(s, config, { kind: "edit", path: "/tmp/notes.md" }, undefined, T0), undefined);
  assert.equal(applyEffect(s, config, { kind: "edit", path: "/w/svc/a.ts" }, git, T0), "acme/svc#42");
  assert.equal(s.issues["acme/svc#42"].max, "implementation");
  assert.deepEqual(s.issues["acme/svc#42"].bind, { force: false, comment: true });
  assert.equal(s.focus, "acme/svc#42");
  // a repo of another owner is not auto-bound; the action goes to the focus
  const other = { root: "/w/x", branch: "7-y", owner: "someone", repo: "x" };
  assert.equal(applyEffect(s, config, { kind: "run", command: "npm test" }, other, T0), "acme/svc#42");
  assert.equal(s.issues["someone/x#7"], undefined);
  assert.equal(s.issues["acme/svc#42"].max, "testing");
});

test("planIssue: bind takes a free or stale lock and refuses a live one", () => {
  const s = newSession("claude-code", "s1", "/w", "x.yml");
  requestBind(s, "acme/svc#1", { force: false, comment: true }, T0);
  const issue = s.issues["acme/svc#1"];

  const free = planIssue(config, s, "acme/svc#1", issue, {}, boardOptions, T0);
  assert.equal(free.lost, undefined);
  assert.equal(free.set["Session"], sessionKey(s));
  assert.equal(free.set["Session stage"], "Planning");
  assert.ok(free.started?.includes("started at Planning"));

  const live = { Session: "codex:m:other", "Session heartbeat": at(-60).toISOString() };
  assert.ok(planIssue(config, s, "acme/svc#1", issue, live, boardOptions, T0).lost?.includes("held by live session"));

  const stale = { Session: "codex:m:other", "Session heartbeat": at(-3600).toISOString(), "Session stage": "Review" };
  const took = planIssue(config, s, "acme/svc#1", issue, stale, boardOptions, T0);
  assert.equal(took.lost, undefined);
  assert.equal(took.stages?.max, "review");
  assert.ok(took.started?.includes("ended or inactive"));

  const forced = planIssue(config, s, "acme/svc#1", { ...issue, bind: { force: true, comment: true } }, live, boardOptions, T0);
  assert.ok(forced.started?.includes("forced"));
});

test("planIssue: lost lock, debounced attention, forward-only column, heartbeat", () => {
  const s = newSession("claude-code", "s1", "/w", "x.yml");
  s.attentionChangedAt = T0.toISOString();
  s.lastActivity = T0.toISOString();
  const issue: IssueState = { max: "implementation", active: ["implementation"] };
  const me = sessionKey(s);
  const synced = { Session: me, "Session stage": "Implementation", "Session attention": "🟢 Working", "Session heartbeat": T0.toISOString(), Status: "In Progress" };

  assert.deepEqual(planIssue(config, s, "k", issue, synced, boardOptions, at(1)).set, {});
  assert.ok(planIssue(config, s, "k", issue, { ...synced, Session: "x:y:z" }, boardOptions, at(1)).lost);

  setAttention(s, "waiting", T0);
  const early = planIssue(config, s, "k", issue, synced, boardOptions, at(10));
  assert.equal(early.set["Session attention"], undefined);
  assert.equal(early.retryAt, T0.getTime() + 30_000);
  const late = planIssue(config, s, "k", issue, synced, boardOptions, at(31));
  assert.equal(late.set["Session attention"], "🟡 Waiting");

  const ahead = planIssue(config, s, "k", { max: "review", active: ["review"] }, { ...synced, Status: "Done" }, boardOptions, at(31));
  assert.equal(ahead.set["Status"], undefined);
  assert.equal(ahead.set["Session stage"], "Review");

  s.lastActivity = at(400).toISOString();
  s.attention = "working";
  assert.equal(planIssue(config, s, "k", issue, synced, boardOptions, at(400)).set["Session heartbeat"], at(400).toISOString());
});

test("planIssue: release writes abandoned and clears the lock", () => {
  const s = newSession("claude-code", "s1", "/w", "x.yml");
  s.issues.k = { max: "testing", active: ["testing"] };
  requestRelease(s, "k", T0);
  const plan = planIssue(config, s, "k", s.issues.k, { Session: sessionKey(s) }, boardOptions, T0);
  assert.equal(plan.set["Session stage"], "Abandoned");
  assert.equal(plan.set["Session"], null);
  assert.equal(plan.settled, true);
});

test("originUrl reads the origin remote", () => {
  const cfg = '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/a/b.git\n[remote "origin"]\n\turl = git@github.com:acme/svc.git\n';
  assert.equal(originUrl(cfg), "git@github.com:acme/svc.git");
});

test("updateSession serializes concurrent read-modify-write", async () => {
  process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-"));
  updateSession("c1", () => newSession("t", "c1"));
  const { fork } = await import("node:child_process");
  const script = `
    import { updateSession } from ${JSON.stringify(new URL("../src/state.js", import.meta.url).href)};
    for (let i = 0; i < 50; i++) updateSession("c1", (s) => { s.version += 1; return s; });
  `;
  const runs = Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
    const child = fork("--input-type=module", [], { execArgv: ["--input-type=module", "-e", script], env: process.env });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  }));
  await Promise.all(runs);
  const final = updateSession("c1", (s) => s);
  assert.equal(final?.version, 200);
});
