import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { CONTEXT_BUDGET, formatNotices, sessionStartContext } from "../src/hooks.js";
import { newSession } from "../src/state.js";

// Everything a hook hands to the model is paid in every later request of the session.
// These tests hold that text to a budget, with worst-case inputs.

const config = parseConfig("project: { owner: a-rather-long-organization-name, number: 123 }", "x.yml");
const script = "C:/Users/someone-with-a-long-name/.claude/plugins/cache/ai-session-flow/ai-session-flow/10.20.30/dist/ai-session-flow.mjs";

test("session start context stays within budget", () => {
  const s = newSession("claude-code", "0b28c000-ecd2-49c8-a489-12300a59314f", "/w", "x.yml");
  const fresh = sessionStartContext(s, config, script);
  assert.ok(fresh.length <= CONTEXT_BUDGET.sessionStart, `fresh session: ${fresh.length} chars`);

  for (let i = 1; i <= 20; i++) s.issues[`a-rather-long-organization-name/a-long-repository-name#${1000 + i}`] = { max: "implementation", active: ["implementation"] };
  s.focus = "a-rather-long-organization-name/a-long-repository-name#1001";
  const resumed = sessionStartContext(s, config, script);
  assert.ok(resumed.length <= CONTEXT_BUDGET.sessionStart, `resumed session with 20 issues: ${resumed.length} chars`);
});

test("the start context gives facts, not instructions that change every turn", () => {
  const text = sessionStartContext(newSession("claude-code", "x", "/w", "x.yml"), config, script).toLowerCase();
  assert.ok(!/end (your|each) (turn|reply)|summar(y|ize) (at|in) the end/.test(text), "asks for extra output in every turn");
});

test("notices stay within budget however many pile up", () => {
  const many = Array.from({ length: 50 }, (_, i) => `issue ${i} is now held by session claude-code:machine:${"x".repeat(200)}. This session stopped writing to it.`);
  const out = formatNotices(many);
  assert.ok(out.length <= CONTEXT_BUDGET.notices, `${out.length} chars`);
  assert.match(out, /47 older notice\(s\) omitted/);
  assert.equal(formatNotices([]), "");
});
