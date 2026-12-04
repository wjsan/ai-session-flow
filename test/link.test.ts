import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";
import { DEFAULT_REVIEW_PATTERNS } from "../src/classify.js";
import { createsPullRequest, linkedBody, linkKey, mentionsIssue, openFence, pickPullRequest, pullRequestUrl, toolStdout, type LinkRequest } from "../src/link.js";
import { linkQueued } from "../src/flush.js";
import { queueLink } from "../src/local.js";
import { loadSession, newSession, saveSession, updateSession } from "../src/state.js";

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

  assert.equal(run("missing", "").linkPrs, undefined);
  assert.equal(run("off", "link: { pull_request: off }").linkPrs, undefined);
  const refs = run("refs", "link: { pull_request: refs }");
  assert.equal(refs.max, "review");
  assert.equal(refs.linkPrs?.length, 1);
  assert.equal(refs.linkPrs?.[0].url, "https://github.com/acme/svc/pull/12");
  assert.equal(refs.linkPrs?.[0].repo, "acme/svc");
  assert.equal(refs.linkPrs?.[0].branch, "feature-x");
  assert.equal("cwd" in refs.linkPrs![0], false);
  assert.equal(run("closes", "link: { pull_request: closes }").linkPrs?.[0].url, "https://github.com/acme/svc/pull/12");
  // a custom review pattern moves the stage but does not link (D3)
  const custom = run("custom", "link: { pull_request: refs }\nclassify: { review: ['\\bmy-pr-tool\\b'] }", "my-pr-tool open");
  assert.equal(custom.max, "review");
  assert.equal(custom.linkPrs, undefined);
  // `gh pr create` inside a quoted string (a commit message) opens nothing
  assert.equal(run("quoted", "link: { pull_request: refs }", 'git commit -m "docs: run gh pr create later"').linkPrs, undefined);
});

test("mentionsIssue: no false positives from longer paths, other hosts, suffixes, entities or HTML comments", () => {
  assert.equal(mentionsIssue("see foo/acme/svc#9", other, issue), false);
  assert.equal(mentionsIssue("https://notgithub.com/acme/svc/issues/9", other, issue), false);
  assert.equal(mentionsIssue("https://www.github.com/acme/svc/issues/9", other, issue), false);
  assert.equal(mentionsIssue("github.com/acme/svc/issues/9", other, issue), true);
  assert.equal(mentionsIssue("see #9abc", same, issue), false);
  assert.equal(mentionsIssue("acme/svc#9abc", other, issue), false);
  assert.equal(mentionsIssue("tab&#9;stop", same, issue), false);
  assert.equal(mentionsIssue("<!-- Closes #9 -->\nDoes x.", same, issue), false);
  assert.equal(mentionsIssue("<!-- template\nCloses acme/svc#9\n-->", other, issue), false);
  assert.equal(mentionsIssue("Does x. <!-- unclosed Closes #9", same, issue), false);
  assert.equal(mentionsIssue("<!-- note -->\nCloses #9", same, issue), true);
});

test("mentionsIssue: GH-N is a same-repository mention", () => {
  assert.equal(mentionsIssue("Fixes GH-9", same, issue), true);
  assert.equal(mentionsIssue("Fixes GH-9", other, issue), false);
  assert.equal(mentionsIssue("Fixes GH-90", same, issue), false);
  assert.equal(mentionsIssue("Fixes XGH-9", same, issue), false);
});

test("linkedBody keeps CRLF line endings and trailing spaces of the last line", () => {
  assert.equal(linkedBody("refs", "Does x.\r\nAnd y.\r\n\r\n", same, issue), "Does x.\r\nAnd y.\r\n\r\nRefs acme/svc#9");
  assert.equal(linkedBody("refs", "Does x.  \n", same, issue), "Does x.  \n\nRefs acme/svc#9");
  assert.equal(linkedBody("refs", "Does x.\n   \n", same, issue), "Does x.\n\nRefs acme/svc#9");
  assert.equal(linkedBody("refs", " \r\n ", same, issue), "Refs acme/svc#9");
});

test("linkedBody closes a code block left open before the line", () => {
  assert.equal(openFence("```ts\nx\n```"), undefined);
  assert.equal(openFence("```ts\nx"), "```");
  assert.equal(openFence("````\n```\nx"), "````");
  assert.equal(openFence("~~~\nx\n```"), "~~~");
  assert.equal(openFence("``` a`b\nx"), undefined); // not a fence
  assert.equal(linkedBody("refs", "Log:\n```\nerror", same, issue), "Log:\n```\nerror\n```\n\nRefs acme/svc#9");
  assert.equal(linkedBody("refs", "Log:\r\n~~~~\r\nerror\r\n", same, issue), "Log:\r\n~~~~\r\nerror\r\n~~~~\r\n\r\nRefs acme/svc#9");
  assert.equal(linkedBody("refs", "Log:\n```\nerror\n```\n", same, issue), "Log:\n```\nerror\n```\n\nRefs acme/svc#9");
});

test("createsPullRequest: on the command with quoted strings masked, same flags as the review pattern", () => {
  assert.equal(createsPullRequest("gh pr create --title t"), true);
  assert.equal(createsPullRequest("GH PR CREATE"), new RegExp(DEFAULT_REVIEW_PATTERNS[0], "i").test("GH PR CREATE"));
  assert.equal(createsPullRequest('git commit -m "then gh pr create" && git push'), false);
  assert.equal(createsPullRequest("git commit -m 'gh pr create'"), false);
  assert.equal(createsPullRequest('git push && gh pr create --body "Fixes it"'), true);
  assert.equal(createsPullRequest('bash -c "gh pr create --fill"'), true);
  assert.equal(createsPullRequest("git commit -m 'it''s gh pr create'", "powershell"), false);
});

test("pickPullRequest: the newest pull request whose head is in the repository, never a fork's", () => {
  const nodes = [
    { n: 3, headRepository: { nameWithOwner: "someone/svc" } },
    { n: 2, headRepository: null },
    { n: 1, headRepository: { nameWithOwner: "Acme/Svc" } },
    { n: 0, headRepository: { nameWithOwner: "acme/svc" } },
  ];
  assert.equal(pickPullRequest(nodes, "acme/svc")?.n, 1);
  assert.equal(pickPullRequest(nodes.slice(0, 2), "acme/svc"), undefined);
  assert.equal(pickPullRequest([], "acme/svc"), undefined);
});

function sessionWith(id: string, linkPrs: LinkRequest[] | undefined): void {
  const s = newSession("claude-code", id, process.cwd());
  s.issues["acme/svc#9"] = { max: "review", active: ["review"], linkPrs };
  saveSession(s);
}

test("queueLink: every gh pr create is queued, the same pull request once (newest wins)", () => {
  process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-queue-"));
  const config = parseConfig("project: { owner: acme, number: 1 }\nlink: { pull_request: refs }", "x.yml");
  const s = newSession("claude-code", "q", process.cwd());
  s.issues["acme/svc#9"] = { max: "review", active: ["review"] };
  const git = { owner: "acme", repo: "svc", branch: "feature-x" } as any;
  const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m));
  queueLink(s, config, "acme/svc#9", "gh pr create", "https://github.com/acme/svc/pull/12\n", git, at(1));
  queueLink(s, config, "acme/svc#9", "gh pr create", "https://github.com/acme/app/pull/3\n", git, at(2));
  queueLink(s, config, "acme/svc#9", "gh pr create", "https://github.com/acme/svc/pull/12\n", git, at(3));
  queueLink(s, config, "acme/svc#9", "gh pr create --web", "", git, at(4));
  queueLink(s, config, "acme/svc#9", "gh pr create --web", "", git, at(5));
  const list = s.issues["acme/svc#9"].linkPrs!;
  assert.deepEqual(
    list.map((r) => [linkKey(r), r.at]),
    [
      ["https://github.com/acme/app/pull/3", at(2).toISOString()],
      ["https://github.com/acme/svc/pull/12", at(3).toISOString()],
      ["acme/svc@feature-x", at(5).toISOString()],
    ],
  );
});

test("a session file with the old single linkPr (or none) still loads", () => {
  process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-migrate-"));
  const s = newSession("claude-code", "old", process.cwd());
  s.issues["acme/svc#9"] = { max: "review", active: ["review"], linkPr: { url: "https://github.com/acme/svc/pull/12", repo: "acme/svc", branch: "x", cwd: "/w", at: "t" } } as any;
  s.issues["acme/svc#10"] = { max: "review", active: ["review"] };
  saveSession(s);
  const loaded = loadSession("old")!;
  assert.deepEqual(loaded.issues["acme/svc#9"].linkPrs, [{ url: "https://github.com/acme/svc/pull/12", repo: "acme/svc", branch: "x", at: "t" }]);
  assert.equal("linkPr" in loaded.issues["acme/svc#9"], false);
  assert.equal(loaded.issues["acme/svc#10"].linkPrs, undefined);
});

test("linkQueued: claims each request before linking, queues the card event right after the edit", async () => {
  process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-claim-"));
  const a = { url: "https://github.com/acme/svc/pull/12", at: "t1" };
  const b = { url: "https://github.com/acme/svc/pull/13", at: "t2" };
  const c = { url: "https://github.com/acme/svc/pull/14", at: "t3" };
  sessionWith("claim", [a, b]);
  const seen: string[] = [];
  const card = await linkQueued("claim", "acme/svc#9", [a, b], async (r) => {
    // the request is already out of the session when it is linked
    assert.equal(loadSession("claim")!.issues["acme/svc#9"].linkPrs?.some((x) => x.url === r.url) ?? false, false);
    seen.push(r.url!);
    if (r === a || r.url === a.url) throw new Error("GitHub said no");
    // a request queued meanwhile is not claimed
    updateSession("claim", (s) => {
      s!.issues["acme/svc#9"].linkPrs = [...(s!.issues["acme/svc#9"].linkPrs ?? []), c];
      return s;
    });
    return "🔗 linked PR acme/svc#13";
  });
  assert.deepEqual(seen, [a.url, b.url]);
  // the failed one is dropped (one attempt, D4) and told nothing; the edited one is on the card
  const after = loadSession("claim")!.issues["acme/svc#9"];
  assert.deepEqual(after.linkPrs, [c]);
  assert.deepEqual(after.card?.events, ["🔗 linked PR acme/svc#13"]);
  assert.deepEqual(card?.events, ["🔗 linked PR acme/svc#13"]);
  // the event is in the session even if publishing the card fails later: a retry finds it there
});

test("linkQueued: two flushes of the same snapshot link once", async () => {
  process.env.AI_SESSION_FLOW_HOME = mkdtempSync(join(tmpdir(), "asf-race-"));
  const a = { url: "https://github.com/acme/svc/pull/12", at: "t1" };
  sessionWith("race", [a]);
  let calls = 0;
  const link = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return "🔗 linked PR acme/svc#12";
  };
  await Promise.all([linkQueued("race", "acme/svc#9", [a], link), linkQueued("race", "acme/svc#9", [a], link)]);
  assert.equal(calls, 1);
  assert.deepEqual(loadSession("race")!.issues["acme/svc#9"].card?.events, ["🔗 linked PR acme/svc#12"]);
  // nothing found or already mentioned: no event, the request is gone
  sessionWith("none", [a]);
  assert.equal(await linkQueued("none", "acme/svc#9", [a], async () => undefined), undefined);
  assert.equal(loadSession("none")!.issues["acme/svc#9"].linkPrs, undefined);
  assert.equal(loadSession("none")!.issues["acme/svc#9"].card, undefined);
});
