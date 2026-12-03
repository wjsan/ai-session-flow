import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";
import { issueFromBranch, parseIssueRef, parseRemoteUrl } from "../src/issue-ref.js";
import { forwardColumn } from "../src/project.js";
import { endStage, enterStage } from "../src/stages.js";

test("enterStage keeps the most advanced stage and the implementation/testing pair", () => {
  let p = enterStage(undefined, "planning");
  assert.deepEqual(p, { max: "planning", active: ["planning"] });
  p = enterStage(p, "experimentation");
  assert.deepEqual(p, { max: "experimentation", active: ["experimentation"] });
  p = enterStage(p, "implementation");
  p = enterStage(p, "testing");
  assert.deepEqual(p, { max: "testing", active: ["implementation", "testing"] });
  p = enterStage(p, "implementation");
  assert.deepEqual(p, { max: "testing", active: ["implementation", "testing"] });
  p = enterStage(p, "review");
  assert.deepEqual(p, { max: "review", active: ["review"] });
  // a review fix: implementation again, the shown stage does not go back
  p = enterStage(p, "implementation");
  assert.deepEqual(p, { max: "review", active: ["implementation", "review"] });
  p = endStage(p, "implementation");
  assert.deepEqual(p, { max: "review", active: ["review"] });
});

test("enterStage allows skipping stages", () => {
  assert.deepEqual(enterStage(enterStage(undefined, "planning"), "implementation"), {
    max: "implementation",
    active: ["implementation"],
  });
});

test("parseIssueRef accepts every documented form", () => {
  const here = { owner: "me", repo: "app" };
  assert.deepEqual(parseIssueRef("acme/svc#12", here), { owner: "acme", repo: "svc", number: 12 });
  assert.deepEqual(parseIssueRef("svc#12", here), { owner: "me", repo: "svc", number: 12 });
  assert.deepEqual(parseIssueRef("#7", here), { owner: "me", repo: "app", number: 7 });
  assert.deepEqual(parseIssueRef("7", here), { owner: "me", repo: "app", number: 7 });
  assert.deepEqual(parseIssueRef("https://github.com/acme/svc/issues/3"), { owner: "acme", repo: "svc", number: 3 });
  assert.throws(() => parseIssueRef("#7"));
  assert.throws(() => parseIssueRef("nope"));
});

test("parseRemoteUrl handles https and ssh remotes", () => {
  assert.deepEqual(parseRemoteUrl("https://github.com/acme/svc.git"), { owner: "acme", repo: "svc" });
  assert.deepEqual(parseRemoteUrl("git@github.com:acme/svc.git"), { owner: "acme", repo: "svc" });
  assert.deepEqual(parseRemoteUrl("https://github.com/acme/svc"), { owner: "acme", repo: "svc" });
  assert.equal(parseRemoteUrl("https://gitlab.com/acme/svc"), undefined);
});

test("issueFromBranch uses the first capture group", () => {
  assert.equal(issueFromBranch("395-endpoint-grpc", "^(\\d+)-"), 395);
  assert.equal(issueFromBranch("main", "^(\\d+)-"), undefined);
  assert.equal(issueFromBranch("feature/42-x", "/(\\d+)-"), 42);
});

test("forwardColumn only moves forward by option order", () => {
  const options = ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ name }));
  assert.equal(forwardColumn(options, undefined, "In Progress"), "In Progress");
  assert.equal(forwardColumn(options, "Todo", "In Progress"), "In Progress");
  assert.equal(forwardColumn(options, "In Progress", "In Progress"), undefined);
  assert.equal(forwardColumn(options, "Done", "In Review"), undefined);
  assert.throws(() => forwardColumn(options, "Todo", "Missing"));
});

test("parseConfig applies defaults and validates", () => {
  const c = parseConfig("project: { owner: acme, number: 3 }\n", "x.yml");
  assert.equal(c.fields.stage, "Session stage");
  assert.equal(c.stages.done, "Done");
  assert.equal(c.validation.ready, "merged");
  assert.equal(c.staleMinutes, 30);
  assert.equal(c.board, undefined);

  const pt = parseConfig(
    `project: { owner: acme, number: 3 }
stages: { planning: Planejamento }
board:
  field: Status
  map: { review: Em revisão }
validation: { ready: release-after-merge, release: { repo: acme/rel, tag: "-alpha$" } }
`,
    "x.yml",
  );
  assert.equal(pt.stages.planning, "Planejamento");
  assert.equal(pt.stages.review, "Review");
  assert.equal(pt.board?.map.review, "Em revisão");

  assert.throws(() => parseConfig("project: { owner: acme }", "x.yml"), ConfigError);
  assert.throws(() => parseConfig("project: { owner: a, number: 1 }\nstages: { foo: Bar }", "x.yml"), ConfigError);
  assert.throws(() => parseConfig("project: { owner: a, number: 1 }\nvalidation: { ready: release-after-merge }", "x.yml"), ConfigError);
});
