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

test("bind markers are read from a reply", async () => {
  const { parseBindMarkers } = await import("../src/card.js");
  assert.deepEqual(parseBindMarkers("ok\n<!-- ai-session-flow:bind acme/svc#12 -->\n"), ["acme/svc#12"]);
  assert.deepEqual(parseBindMarkers(undefined), []);
});

test("the card merges updates, keeps its data hidden and caps the history", async () => {
  const { mergeCard, readCardData, renderCard } = await import("../src/card.js");
  let d = mergeCard(undefined, { stage: "Implementation", session: "a:m:1", events: ["session started"], at: "2026-12-03T10:00:00Z" });
  d = mergeCard(d, { stage: "Testing", report: "Ran the tests --> all green", events: ["Implementation → Testing"], at: "2026-12-03T10:05:00Z" });
  assert.equal(d.session, "a:m:1"); // kept when not given
  assert.equal(d.history.length, 2);
  const body = renderCard(d, "2026-12-03T10:05:00Z");
  assert.match(body, /\*\*Testing\*\*/);
  assert.match(body, /> Ran the tests --> all green/);
  assert.deepEqual(readCardData(body), JSON.parse(JSON.stringify(d))); // round trip, even with "-->" in the text
  for (let i = 0; i < 30; i++) d = mergeCard(d, { events: [`e${i}`], at: "2026-12-03T11:00:00Z" });
  assert.equal(d.history.length, 15);
  assert.equal(d.history.at(-1)?.text, "e29");
});

test("summarize keeps the first paragraphs of a reply", async () => {
  const { summarize, oneLine } = await import("../src/card.js");
  assert.equal(summarize(undefined), undefined);
  assert.equal(summarize("Done.\n<!-- x -->"), "Done.");
  assert.equal(summarize("a\n```\ncode\n```\nb"), "a\n[code]\nb");
  const long = "First paragraph. ".repeat(30) + "\n\n" + "Second. ".repeat(100);
  const s = summarize(long, 700)!;
  assert.ok(s.length <= 702 && s.endsWith(" …"));
  assert.equal(oneLine("  a\n  b  "), "a b");
});

test("shell writes count as edits, branch switches only bind", async () => {
  const { classifyTool, compilePatterns } = await import("../src/classify.js");
  const p = compilePatterns();
  const kinds = (command: string) => classifyTool("Bash", { command }, p).map((e) => e.kind);
  // seen in a real session: a file written with echo, then node
  assert.deepEqual(kinds('echo "card editado" >> card.txt && cat card.txt && node -e "console.log(1)"'), ["edit", "run"]);
  assert.deepEqual(kinds("sed -i 's/a/b/' x.txt"), ["edit"]);
  assert.deepEqual(kinds("Set-Content -Path a.txt -Value x"), ["edit"]);
  assert.deepEqual(kinds("echo x | tee out.log"), ["edit"]);
  assert.deepEqual(kinds("git status > /dev/null 2>&1"), []);
  assert.deepEqual(kinds("ls 2>&1"), []);
  assert.deepEqual(kinds("Get-ChildItem > $null"), []);
  assert.deepEqual(kinds("git checkout 9-card && ls"), ["switch"]);
  assert.deepEqual(kinds("gh issue develop 9 --checkout"), ["switch"]);
});

test("a > inside quotes or a heredoc body is not a redirection (#12)", async () => {
  const { classifyTool, compilePatterns } = await import("../src/classify.js");
  const p = compilePatterns();
  const edits = (command: string) => classifyTool("Bash", { command }, p).some((e) => e.kind === "edit");
  // seen in a refinement session that only read files
  assert.equal(edits(`node -e 'const l = lines.map(l=>JSON.parse(l))'`), false);
  assert.equal(edits(`gh pr list --jq '.[] | "\\(.headRefName)->\\(.baseRefName)"'`), false);
  assert.equal(edits(`python -c "print(1 > 0)"`), false);
  assert.equal(edits(`node -e "console.log(\\"a > b\\")"`), false);
  assert.equal(edits("cat <<'EOF'\nif a > b then\nEOF"), false);
  assert.equal(edits("cat <<EOF | node -\nx => y\nEOF\nls"), false);
  // real writes still count
  assert.equal(edits("echo x > out.txt"), true);
  assert.equal(edits(`echo "x" > "out file.txt"`), true);
  assert.equal(edits("npm test >> log.txt"), true);
  assert.equal(edits("cat <<EOF > file.txt\nhello\nEOF"), true);
  assert.equal(edits(`node -e 'x=>y' > out.json`), true);
  // as before: no file
  assert.equal(edits("ls 2>&1"), false);
  assert.equal(edits(`echo "a > b" > /dev/null`), false);
  assert.equal(edits("Get-ChildItem > $null"), false);
  assert.equal(edits("dir > nul"), false);
  // a stray or escaped quote pairs with nothing
  assert.equal(edits("# it's a test\necho x > out.txt\necho 'y'"), true);
  assert.equal(edits("echo don\\'t > out.txt; echo 'ok'"), true);
  assert.equal(edits("echo 'it'\\''s' > out.txt; echo 'x'"), true);
  assert.equal(edits('echo \\" > out.txt; echo "ok"'), true);
  const ps = (command: string) => classifyTool("PowerShell", { command }, p).some((e) => e.kind === "edit");
  assert.equal(ps('Get-ChildItem "C:\\dir\\" > list.txt; Write-Host "done"'), true);
  assert.equal(ps("$x = @'\nit's a > b\n'@\nWrite-Host $x"), false);
  assert.equal(ps('$x = @"\nsay "a > b"\n"@\n$x > out.txt'), true);
  // << that is not a heredoc
  assert.equal(edits('python -c "print(1 << 3)"\necho hi > out.txt'), true);
  assert.equal(edits('echo "usage <<file>>"\necho hi > out.txt'), true);
  assert.equal(edits("x=$((1 << 2))\necho $x > out.txt"), true);
  assert.equal(edits("grep a <<< abc\necho hi > out.txt"), true);
  // several heredocs, <<-, \EOF
  assert.equal(edits("cat <<A\nx > y\nA\ncat <<B\nz > w\nB"), false);
  assert.equal(edits("cat <<A <<B\nx > y\nA\nz > w\nB"), false);
  assert.equal(edits("cat <<-EOF\n\ta > b\n\tEOF\necho ok"), false);
  assert.equal(edits("cat <<\\EOF\na > b\nEOF"), false);
  assert.equal(edits("cat <<A\nx > y\nA\necho z > out.txt"), true);
  // a string run by a shell launcher is a command line of its own
  assert.equal(edits("bash -c 'npm run gen > src/gen.ts'"), true);
  assert.equal(edits('cmd /c "dir > list.txt"'), true);
  assert.equal(edits('pwsh -Command "Get-Date > d.txt"'), true);
  assert.equal(edits("ssh host 'cat > remote.txt'"), true);
  assert.equal(edits(`bash -c 'node -e "x=>y"'`), false);
});

test("issueInPrompt finds the issue the person names", async () => {
  const { issueInPrompt } = await import("../src/local.js");
  const config = parseConfig("project: { owner: acme, number: 1 }", "x.yml");
  const here = { owner: "acme", repo: "svc" };
  assert.equal(issueInPrompt("vamos trabalhar na #9", here, config), "acme/svc#9");
  assert.equal(issueInPrompt("veja acme/app#3 e #9", here, config), "acme/app#3");
  assert.equal(issueInPrompt("https://github.com/acme/app/issues/12 por favor", undefined, config), "acme/app#12");
  assert.equal(issueInPrompt("other/repo#4", here, config), undefined); // not a tracked repository
  assert.equal(issueInPrompt("cor #fff e item 9", undefined, config), undefined);
  assert.equal(issueInPrompt(undefined, here, config), undefined);
});

test("a session that ended does not hold the issue", async () => {
  const { planIssue } = await import("../src/flush.js");
  const { newSession, sessionKey } = await import("../src/state.js");
  const { requestBind } = await import("../src/local.js");
  const config = parseConfig("project: { owner: acme, number: 1 }", "x.yml");
  const s = newSession("claude-code", "s9", "/w", "x.yml");
  const now = new Date("2026-12-03T12:00:00Z");
  requestBind(s, "acme/svc#1", { force: false, comment: true }, now);
  const ended = { Session: "claude-code:m:old", "Session heartbeat": "2026-12-03T11:59:00Z", "Session attention": "⚪ Stopped" };
  const plan = planIssue(config, s, "acme/svc#1", s.issues["acme/svc#1"], ended, undefined, now);
  assert.equal(plan.lost, undefined);
  assert.equal(plan.set["Session"], sessionKey(s));
});

test("a session follows the board when sync moved the issue ahead", async () => {
  const { planIssue } = await import("../src/flush.js");
  const { newSession, sessionKey } = await import("../src/state.js");
  const config = parseConfig("project: { owner: acme, number: 1 }", "x.yml");
  const s = newSession("claude-code", "s7", "/w", "x.yml");
  const now = new Date("2026-12-03T12:00:00Z");
  s.lastActivity = now.toISOString();
  const issue = { max: "review" as const, active: ["review" as const] };
  const remote = { Session: sessionKey(s), "Session stage": "Validation", "Session attention": "🟢 Working", "Session heartbeat": now.toISOString() };
  const plan = planIssue(config, s, "acme/svc#1", issue, remote, undefined, now);
  assert.equal(plan.set["Session stage"], undefined); // never written back to Review
  assert.deepEqual(plan.stages, { max: "validation", active: ["validation"] });
});

test("an explicit checkpoint is marked to be published at once", async () => {
  const { newSession } = await import("../src/state.js");
  const { queueCard } = await import("../src/local.js");
  const s = newSession("codex", "c1", "/w", "x.yml");
  s.issues["acme/svc#1"] = { max: "testing", active: ["testing"] };
  queueCard(s, "acme/svc#1", { report: "r", immediate: true }, new Date());
  assert.equal(s.issues["acme/svc#1"].card?.immediate, true);
  queueCard(s, "acme/svc#1", { events: ["x"] }, new Date());
  assert.equal(s.issues["acme/svc#1"].card?.immediate, true); // kept until published
});
