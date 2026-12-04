import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";
import { linkedBody, mentionsIssue, pullRequestUrl, toolStdout } from "../src/link.js";

const issue = { owner: "acme", repo: "svc", number: 9 };
const same = { owner: "acme", repo: "svc" };
const other = { owner: "acme", repo: "app" };

test("mentionsIssue: #N only from the issue's own repository, and not #90 or #91", () => {
  assert.equal(mentionsIssue("Part of #9.", same, issue), true);
  assert.equal(mentionsIssue("(#9)", same, issue), true);
  assert.equal(mentionsIssue("see #90 and #91", same, issue), false);
  assert.equal(mentionsIssue("see #19", same, issue), false);
  assert.equal(mentionsIssue("Part of #9.", other, issue), false); // #9 of another repository
  assert.equal(mentionsIssue("acme/app#9", same, issue), false); // another repository's #9
  assert.equal(mentionsIssue("", same, issue), false);
  assert.equal(mentionsIssue(undefined, same, issue), false);
});

test("mentionsIssue: owner/repo#N (any case) and the issue URL, from any repository", () => {
  assert.equal(mentionsIssue("Refs acme/svc#9", other, issue), true);
  assert.equal(mentionsIssue("refs ACME/Svc#9", other, issue), true);
  assert.equal(mentionsIssue("Refs acme/svc#90", other, issue), false);
  assert.equal(mentionsIssue("Refs xacme/svc#9", other, issue), false);
  assert.equal(mentionsIssue("Refs acme/svc-old#9", other, issue), false);
  assert.equal(mentionsIssue("https://github.com/acme/svc/issues/9", other, issue), true);
  assert.equal(mentionsIssue("https://github.com/acme/svc/issues/9#issuecomment-1", other, issue), true);
  assert.equal(mentionsIssue("https://github.com/acme/svc/issues/95", other, issue), false);
  assert.equal(mentionsIssue("https://github.com/acme/svc/pull/9", other, issue), false);
});

test("mentionsIssue: closing keywords and code blocks still count", () => {
  for (const kw of ["Fixes", "fixed", "fix", "Closes", "close", "closed", "Resolves", "resolve", "resolved"]) {
    assert.equal(mentionsIssue(`${kw} #9`, same, issue), true, kw);
    assert.equal(mentionsIssue(`${kw}: acme/svc#9`, other, issue), true, kw);
  }
  assert.equal(mentionsIssue("```\nacme/svc#9\n```", other, issue), true);
});

test("linkedBody edits only when the issue is not mentioned (D6)", () => {
  assert.equal(linkedBody("refs", "Does x.", same, issue), "Does x.\n\nRefs acme/svc#9");
  assert.equal(linkedBody("closes", "Does x.\n\n", other, issue), "Does x.\n\nCloses acme/svc#9");
  assert.equal(linkedBody("refs", "", same, issue), "Refs acme/svc#9");
  assert.equal(linkedBody("refs", undefined, same, issue), "Refs acme/svc#9");
  assert.equal(linkedBody("refs", "Fixes #9", same, issue), undefined);
  assert.equal(linkedBody("closes", "Refs acme/svc#9", other, issue), undefined);
  assert.equal(linkedBody("off", "Does x.", same, issue), undefined);
  // #9 of the PR's own repository is another issue: the full reference is added
  assert.equal(linkedBody("refs", "Fixes #9", other, issue), "Fixes #9\n\nRefs acme/svc#9");
});

test("the pull request URL comes from the output of gh pr create", () => {
  const out = "Warning: 1 uncommitted change\nhttps://github.com/acme/svc/pull/12\n";
  assert.equal(pullRequestUrl(toolStdout({ stdout: out, stderr: "", interrupted: false })), "https://github.com/acme/svc/pull/12");
  assert.equal(pullRequestUrl(toolStdout(out)), "https://github.com/acme/svc/pull/12");
  assert.equal(pullRequestUrl(toolStdout({ stdout: "Opening github.com/acme/svc/pull/new/x in your browser." })), undefined);
  assert.equal(toolStdout(undefined), undefined);
});

test("link.pull_request: off by default, refs or closes, anything else refused (D5)", () => {
  assert.equal(parseConfig("project: { owner: acme, number: 1 }", "x.yml").link.pullRequest, "off");
  assert.equal(parseConfig("project: { owner: acme, number: 1 }\nlink: { pull_request: off }", "x.yml").link.pullRequest, "off");
  assert.equal(parseConfig("project: { owner: acme, number: 1 }\nlink: { pull_request: refs }", "x.yml").link.pullRequest, "refs");
  assert.equal(parseConfig("project: { owner: acme, number: 1 }\nlink: { pull_request: closes }", "x.yml").link.pullRequest, "closes");
  assert.throws(() => parseConfig("project: { owner: acme, number: 1 }\nlink: { pull_request: fixes }", "x.yml"), ConfigError);
});

test("the hook queues the link only when link.pull_request is on, with the URL from tool_response", async () => {
  const root = mkdtempSync(join(tmpdir(), "asf-link-"));
  process.env.AI_SESSION_FLOW_HOME = join(root, "home");
  // a repository on a branch without the issue number: the issue comes from the focus
  const repo = join(root, "svc");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/feature-x\n");
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/svc.git\n');
  const { handleHook } = await import("../src/hooks.js");
  const { loadSession } = await import("../src/state.js");

  const run = (id: string, setting: string, command = "gh pr create --title t --body b") => {
    const config = join(root, `${id}.yml`);
    writeFileSync(config, `project: { owner: acme, number: 1 }\n${setting}`);
    process.env.AI_SESSION_FLOW_CONFIG = config;
    handleHook({ session_id: id, cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "work on #9" }, "x.mjs");
    handleHook(
      {
        session_id: id,
        cwd: repo,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_response: { stdout: "https://github.com/acme/svc/pull/12\n", stderr: "", interrupted: false },
      },
      "x.mjs",
    );
    return loadSession(id)!.issues["acme/svc#9"];
  };

  assert.equal(run("missing", "").linkPr, undefined);
  assert.equal(run("off", "link: { pull_request: off }").linkPr, undefined);
  const refs = run("refs", "link: { pull_request: refs }");
  assert.equal(refs.max, "review");
  assert.equal(refs.linkPr?.url, "https://github.com/acme/svc/pull/12");
  assert.equal(refs.linkPr?.repo, "acme/svc");
  assert.equal(refs.linkPr?.branch, "feature-x");
  assert.equal(run("closes", "link: { pull_request: closes }").linkPr?.url, "https://github.com/acme/svc/pull/12");
  // a custom review pattern moves the stage but does not link (D3)
  const custom = run("custom", "link: { pull_request: refs }\nclassify: { review: ['\\bmy-pr-tool\\b'] }", "my-pr-tool open");
  assert.equal(custom.max, "review");
  assert.equal(custom.linkPr, undefined);
});
