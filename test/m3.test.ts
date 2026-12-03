import assert from "node:assert/strict";
import { test } from "node:test";
import { agentAlive, findAgentPid } from "../src/agent-process.js";
import { leadingCd } from "../src/classify.js";
import { parseConfig } from "../src/config.js";
import type { PullRequestInfo } from "../src/project.js";
import { readiness } from "../src/sync.js";

const merged = parseConfig("project: { owner: acme, number: 1 }\nvalidation: { branch: [develop, main] }\n", "x.yml");
const withRelease = parseConfig(
  "project: { owner: acme, number: 1 }\nvalidation: { branch: develop, ready: release-after-merge, release: { repo: acme/rel, tag: '-alpha$' } }\n",
  "x.yml",
);
const pr = (p: Partial<PullRequestInfo>): PullRequestInfo => ({ repo: "acme/svc", number: 1, state: "OPEN", baseRefName: "develop", headRefName: "5-x", ...p });

test("readiness: merged into a validation branch and nothing open", () => {
  assert.equal(readiness(merged, [], undefined).ready, false);
  assert.equal(readiness(merged, [pr({})], undefined).ready, false);
  assert.equal(readiness(merged, [pr({ state: "MERGED", mergedAt: "2026-12-01T10:00:00Z" })], undefined).ready, true);
  // merged into a branch that is not a validation branch does not count
  assert.equal(readiness(merged, [pr({ state: "MERGED", mergedAt: "2026-12-01T10:00:00Z", baseRefName: "feature" })], undefined).ready, false);
  // a sibling pull request still open (another repository) holds the issue in review
  const r = readiness(merged, [pr({ state: "MERGED", mergedAt: "2026-12-01T10:00:00Z" }), pr({ repo: "acme/app", number: 9, baseRefName: "main" })], undefined);
  assert.equal(r.ready, false);
  assert.match(r.reason, /acme\/app#9/);
  // a closed (abandoned) pull request does not block
  assert.equal(readiness(merged, [pr({ state: "MERGED", mergedAt: "2026-12-01T10:00:00Z" }), pr({ state: "CLOSED", number: 2 })], undefined).ready, true);
});

test("readiness: release-after-merge waits for a matching release published after the merge", () => {
  const prs = [pr({ state: "MERGED", mergedAt: "2026-12-01T10:00:00Z" })];
  assert.equal(readiness(withRelease, prs, []).ready, false);
  assert.equal(readiness(withRelease, prs, [{ tagName: "v1.0-alpha", publishedAt: "2026-12-01T09:00:00Z" }]).ready, false);
  assert.equal(readiness(withRelease, prs, [{ tagName: "v1.1-beta", publishedAt: "2026-12-01T11:00:00Z" }]).ready, false);
  const r = readiness(withRelease, prs, [
    { tagName: "v1.2-alpha", publishedAt: "2026-12-01T12:00:00Z" },
    { tagName: "v1.1-alpha", publishedAt: "2026-12-01T11:00:00Z" },
  ]);
  assert.equal(r.ready, true);
  assert.match(r.reason, /v1\.1-alpha/);
});

test("findAgentPid walks up to the agent process", () => {
  const ps = [
    { pid: 1, ppid: 0, name: "explorer.exe" },
    { pid: 10, ppid: 1, name: "Code.exe" },
    { pid: 20, ppid: 10, name: "claude.exe" },
    { pid: 30, ppid: 20, name: "bash.exe" },
    { pid: 40, ppid: 30, name: "node.exe" },
  ];
  assert.equal(findAgentPid(ps, 40), 20);
  assert.equal(findAgentPid(ps, 10), undefined);
  assert.equal(agentAlive(ps, 20), true);
  assert.equal(agentAlive(ps, 30), false); // pid reused by something else
  assert.equal(agentAlive(ps, 99), false);
});

test("leadingCd reads the folder a command starts in", () => {
  assert.equal(leadingCd('cd "C:/x y" && npm test'), "C:/x y");
  assert.equal(leadingCd("cd repo; make"), "repo");
  assert.equal(leadingCd("npm test"), undefined);
});
