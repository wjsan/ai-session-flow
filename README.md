# ai-session-flow

Track what every AI coding session is doing, right on your GitHub Project board.

When you run dozens of AI sessions in parallel (Claude Code, Codex, Cursor, …), it is hard to tell which ones are still working, which ones are waiting for you and which ones are done. `ai-session-flow` makes each session publish its status on the issue it is working on, so the board becomes the single place to follow all of them.

> **Status:** early development, usable: the CLI, the Claude Code plugin, sync after merge, the session card, the scheduled workflow and the AGENTS.md snippet for other agents. The specification is in [docs/spec.md](docs/spec.md) and the validation protocol in [docs/validation.md](docs/validation.md).

## In one picture

Each issue card on the Project shows two fields, written by the session that owns it:

| Field | Values |
|---|---|
| **Session stage** | planning → experimentation → implementation ⇄ testing → review → validation → done · abandoned |
| **Session attention** | 🟢 working · 🟡 waiting for you · 🔵 background (waiting for its own process) · 🟣 paused · 🟠 idle · ⚪ stopped |

- The AI assists every stage, including review, validation and done: it writes the validation script, watches logs and hardware while a person tests, checks that the required tests were really done and writes the final report.
- One session per issue. Parallel work goes into sub-issues.
- A new session can start at any stage (for example, straight into validation) and links to the previous one, so the history stays on the issue.

## Getting started

Requirements: Node.js 20 or newer, and a GitHub token with the `repo` and `project` scopes. The CLI uses `GH_TOKEN`, then `GITHUB_TOKEN`, then the login of the [GitHub CLI](https://cli.github.com/) (`gh auth login --scopes project`).

```sh
npm install -g https://github.com/wjsan/ai-session-flow/tarball/v0.5.0
```

1. **Configure.** Copy [examples/ai-session-flow.yml](examples/ai-session-flow.yml) to `.ai-session-flow.yml` in your repository and set the Project owner and number. The CLI looks for the file from the current folder upwards, so one file in a parent folder covers several repositories.
2. **Create the fields.** `ai-session-flow init` creates the session fields on the Project and checks the board map. On an existing attention field it only adds the options it lacks (the values added in 0.5: 🔵 Background, 🟣 Paused, 🟠 Idle), keeping every existing option and the values items already have; it never renames or deletes anything. On the stage field it only reports missing options (usually the config's names do not match the board; adding them would create duplicate columns). `--dry-run` shows what it would do. Until you run it, a value whose option is missing is written as the closest older one (background → working, paused → waiting, idle → stopped) and the session is told once. On such a board, another machine (or the scheduled workflow) reads a background session as working and a paused one as waiting, so they lose their protection there: a paused session can be taken over once its heartbeat is stale, and a background one goes stale after `stale_minutes`. Run `init` to get them.
3. **Use it in a session:**

```sh
ai-session-flow start --agent claude-code     # prints the session id
ai-session-flow bind 42                       # issue #42 of the current repo; takes the lock
ai-session-flow stage implementation          # issue from the branch (42-slug) or the focus
ai-session-flow stage testing
ai-session-flow attention waiting
ai-session-flow stage review
ai-session-flow status                        # sessions on this machine
```

### Claude Code: automatic tracking

With the plugin, you don't call the CLI by hand: hooks follow the session.

```
/plugin marketplace add wjsan/ai-session-flow
/plugin install ai-session-flow@ai-session-flow
```

In the VS Code extension `/plugin` is not available: use the `claude` command line (the extension ships one, e.g. `%USERPROFILE%\.vscode\extensions\anthropic.claude-code-<version>\resources\native-binary\claude.exe` on Windows), from the project folder:

```
claude plugin marketplace add wjsan/ai-session-flow
claude plugin install ai-session-flow@ai-session-flow --scope project
```

Start a new session afterwards: plugins load when a session starts.

The plugin brings its own copy of the CLI (Node.js 20+ is still required). It acts only in folders where a `.ai-session-flow.yml` is found, so it is safe to install for every project.

| Event | Effect |
|---|---|
| Session start | Tells Claude how the session is tracked and how to bind an issue. |
| Prompt sent, tool finished | Attention 🟢 working. |
| End of turn, with a background task (Bash or subagent in background) still running, when the turn started one or was not started by your prompt (a finished task woke the agent) | Attention 🔵 background: nobody is needed, the work goes on. A dev server or watcher started earlier does not count when the agent answers your prompt: that reply shows 🟡. |
| Permission requested, end of turn, idle, API error at the end of the turn | Attention 🟡 waiting (after the debounce). An idle notification leaves 🔵 background and 🟣 paused as they are. |
| `/ai-session-flow:pause` | Attention 🟣 paused at once, until your next prompt (see below). |
| Session end | Attention ⚪ stopped. |
| File edited in a git repository (edit tools, shell redirections, `sed -i`, commits) | Stage implementation. |
| Build, test or run command | Stage experimentation before any code change, testing after. |
| `gh pr create` | Stage review. |
| Switch to or work on a branch named `<issue>-slug` | Binds that issue (repositories of the Project owner, or `repos` in the config). |
| Your prompt names an issue (`#N`, `owner/repo#N`, URL) while none is bound | Binds that issue. |
| `gh pr create`, with `link.pull_request: refs` or `closes` (off by default) | Adds `Refs owner/repo#N` (or `Closes …`) to the pull request body when it does not mention the bound issue. |

Each issue gets **one status card** comment, kept current by the plugin: stage, session, branch (pushed by the plugin; nothing is committed), the last request and the agent's last reply, and a short history. It is updated when the stage advances or a session takes the issue, edited in place while it is the last comment, and posted again at the bottom (the old one minimized as outdated) when people commented after it or when the issue is ready to validate, so it never piles up. The agent writes nothing extra: no chat noise, no extra tokens. Note that the card quotes your last request and the agent's last reply on the issue. An issue is bound when the session switches to or works on a branch named after it, or when you name it in a prompt (`#N`, `owner/repo#N` or its URL) while none is bound.

**Linking the pull request (optional).** `sync` finds an issue's pull requests from their mentions of it and from branches named `<issue>-slug`. When neither exists, the merge goes unseen and the issue stays in review. With

```yaml
link:
  pull_request: refs   # off (default) | refs | closes
```

the plugin, right after a `gh pr create` in a session bound to an issue, appends one line to the new pull request's body: `Refs owner/repo#N` (`Closes owner/repo#N` with `closes`), always with the full reference so it works across repositories. A body that already mentions the issue (`#N`, `GH-N`, `owner/repo#N`, its URL, with or without a closing keyword; not inside an HTML comment) is left untouched, and the card's history says `🔗 linked PR owner/repo#M`. Each `gh pr create` of the session is linked, several in one turn included. The pull request is found from the URL `gh pr create` printed; when there is none, from the newest open pull request of the current branch in the repository of `origin`, whose head is in that same repository. So in a fork clone (`origin` is your fork, the pull request is on the parent repository) that fallback finds nothing; the URL path still works. It is off by default so a team's own linking rule stays untouched. Only `gh pr create` links: custom `classify.review` patterns move the stage only. About `closes`: GitHub closes the issue when the pull request is merged into the repository's **default** branch. If the default branch is your validation branch (e.g. `develop`), the issue closes at the merge, before anyone validated it; on any other base branch GitHub ignores the keyword. `refs` never closes anything.

**Pausing a session.** Leaving the PC and want the board to say so instead of "waiting for you"? Type `/ai-session-flow:pause` (the full name: a bare `/pause` may belong to another plugin and is left alone). The session shows 🟣 paused right away and keeps its issues: no other session takes them over, however old the heartbeat. A background task that wakes the agent shows 🟢 working while it acts, then 🟣 paused again. Your next prompt resumes it. With the npm install you can also type `! ai-session-flow attention paused` in the prompt (Claude Code gives that shell the session id in `CLAUDE_CODE_SESSION_ID`; every process the agent starts inherits it, so a CLI call from a nested tool acts on that session — pass `--session` to choose another). The hook stops the pause prompt before it reaches the model, so pausing costs no tokens; if your Claude Code version does not let it, the command runs the CLI itself and the model answers one word.

At session start the plugin also runs **sync** (at most every 5 minutes): work merged into the validation branch moves from review to validation — after the release, with `ready: release-after-merge` — and sessions that died become ⚪. A session shown as working whose heartbeat is stale but whose Claude Code process is still running on this machine (Esc interrupt, connection lost: no event tells it) becomes 🟠 idle instead; its next prompt or tool call brings it back to 🟢. Run `ai-session-flow sync` to do it by hand.

Hooks only change a local file and return in about 0.1 s. A background process sends the changes to GitHub, all fields in one request, a few seconds later. If another session takes an issue, Claude is told at its next tool call.

Run `ai-session-flow help` for every command. A second session trying to bind an issue held by a live session is refused (exit code 3); `--force` takes it over, and the first session stops writing to that issue.

### Measuring the cost

The plugin adds a short text at session start (read from the cache afterwards) and, rarely, a notice. Everything else runs as code with no model call. To check what that means in your real use, compare the sessions the plugin tracked with the ones it did not:

```sh
ai-session-flow usage --since 2026-11-01                          # every session started since that day
ai-session-flow usage --since 2026-11-01 --until 2026-11-30 --project my-repo --json
```

It reads Claude Code's local transcripts (`$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`, on Windows, macOS and Linux; `--dir` points elsewhere), one line at a time. No network, no model call: it costs no tokens. A session is **tracked** when `~/.ai-session-flow/sessions` (or `AI_SESSION_FLOW_HOME`) has a file with its id. `--project` keeps the sessions whose folder contains the text (`\` and `/` alike, case ignored). Dates are local calendar days and `--until` includes the day named. A session is selected by its **start time**, and then all its calls count, even those made after `--until`. A file that cannot be read is left out with a note on stderr.

What it shows, per group (tracked, untracked): the 25th, 50th (median), 75th and 90th percentiles of tokens per API call, per prompt you wrote and per session, and of API calls per session; for each tracked session, the **plugin share**.

- **Tokens** are input-token equivalents, so one number reflects the cost: input 1, cache write 1.25 (2 for the 1-hour cache), cache read 0.1, output 5, the ratios of Anthropic's current prices to the input price, the same for every model, so no price table is needed. Subagents count in their session (their calls are also shown apart). One API response written on several lines is counted once, and so is a call copied into another session's file when a session is forked or resumed: it counts in the session where it first appeared. Sessions with no API call (opened and closed) are left out of the numbers; the output says how many.
- **Prompts** are what you typed: tool results, compact summaries, slash commands, interruption markers and messages from subagents or task notifications are not prompts. A prompt you typed while the agent was busy (queued) counts.
- **Plugin share** is an estimate: the injected text counted as characters / 4, re-read in every later call of the same transcript (main thread or subagent) until a `/compact`, over everything those calls read. It shows `-` when no call re-read it.

How to read the numbers:

- **Variance is large.** The same task costs very different amounts from one run to the next; the median and the spread between p25 and p75 say more than any single session.
- **Small samples say little.** Under 10 sessions in a group the output warns you; a difference between groups smaller than their p25–p75 spread is noise.
- **Compare like with like.** Projects and kinds of work cost very different amounts: use `--project` and the same period for both groups, or the comparison measures the workload, not the plugin.
- **The format is Claude Code's, and internal.** Lines it does not understand are skipped; Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default), so older periods are empty.

### Keep the board current with no session open (optional)

A pull request merged at night should show the issue as ready to validate in the morning, even if no session started since. Install the scheduled sync in **one** repository:

1. Copy [examples/sync-workflow.yml](examples/sync-workflow.yml) to `.github/workflows/ai-session-flow-sync.yml` in the repository that holds `.ai-session-flow.yml`. It is pinned to a release tag on purpose: the workflow runs with your token, so update the tag (in `uses:` and `version`) when you choose to; a commit SHA is safest.
2. Add the secret `AI_SESSION_FLOW_TOKEN`: a classic personal access token with the `repo` and `project` scopes (or a GitHub App token) that can read every repository of the Project and write the Project. The default Actions token cannot write Projects.

It runs `ai-session-flow sync` every 30 minutes (and on demand from the Actions tab). In the workflow there are no local sessions, so only the time rules apply: a session shown as working with no activity for `stale_minutes` becomes ⚪, and one shown in background after `background_stale_minutes` (default 4 h). Waiting, paused and idle sessions are never stopped by age alone. 🟠 idle is only written by a sync on the session's own machine.

### Other agents (Codex, Cursor, …)

Agents without hooks call the CLI themselves: paste the snippet in [docs/agents-md.md](docs/agents-md.md) into the repository's `AGENTS.md`. It depends on the agent following instructions, so expect gaps; prefer hooks where the agent offers them.

## Design goals

- **Any AI agent.** A small CLI is the core; agents call it through hooks (automatic) or through instructions in `AGENTS.md` (fallback).
- **No extra front end.** GitHub Projects is the dashboard.
- **Any board.** Your columns stay yours: a configurable map says which stage moves the card to which column, forward only. Stages you don't map never touch the board.
- **No changes to your repos' workflows.** One optional scheduled workflow, installed in a single repo, keeps the board current when no session is open.
- **Configurable names.** Stage names, field names and thresholds are configuration, so a team can use its own language.
