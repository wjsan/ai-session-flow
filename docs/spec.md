# ai-session-flow — specification (draft)

## 1. Problem

A developer runs many AI sessions at the same time. Each one may be planning, poking at the running application, changing code, testing, or helping a person validate a release. There is no single place that answers:

- Which sessions are done?
- Which ones are waiting for me?
- Which ones died or were dropped halfway?
- How far did the work on this issue get, and which session did it?

## 2. Concepts

| Term | Meaning |
|---|---|
| **Session** | One conversation with an AI agent (a Claude Code session, a Codex thread, …). Identified by `agent:machine:session-id`. |
| **Issue** | A GitHub issue on the Project board. The unit of work a session is bound to. |
| **Binding** | The link between a session and an issue. A session can be bound to several issues; an issue has at most one active session. |
| **Stage** | How far a session got on an issue (axis 1). |
| **Attention** | Whether the session needs the person right now (axis 2). |

## 3. Axis 1 — stage

| # | Stage | Enters when the session… |
|---|---|---|
| 1 | **planning** | starts. Only reads code, issues, logs and writes plans. |
| 2 | **experimentation** | runs something against the current application or hardware: starts the app or service, sends requests, flashes firmware, reads a device. Optional: many sessions skip it. It answers "was a real test of the current state needed?". |
| 3 | **implementation** | changes code. |
| 4 | **testing** | runs code it changed (build, unit tests, running the changed app). Can start before implementation ends; both can be active. |
| 5 | **review** | opened a pull request. The AI helps the review: summarizes, answers comments, applies fixes. |
| 6 | **validation** | the work is ready to validate: by default, the pull request was merged into the validation branch (configurable, e.g. `develop`); a project can also require a build or release published after the merge (§5.1). The AI runs the validation script (see [validation.md](validation.md)), watches logs and hardware while a person tests the installed build, checks that the required tests were done and turns the script into the report. |
| 7 | **done** | validation finished and the report is on the issue. |
| — | **abandoned** | the session was dropped, or another session took over the issue (see §6). |

Rules:

- The card shows the **most advanced stage reached**. The issue comment history and `ai-session-flow status` show which stages are still **active** (e.g. implementation + testing).
- Stages can be skipped (planning → implementation) and revisited (testing again after a review fix). The shown stage never goes back, except to **abandoned**.
- Stages are tracked **per issue**. A session bound to two issues can be in implementation on one and planning on the other.

## 4. Axis 2 — attention

| Value | Meaning | Signal |
|---|---|---|
| 🟢 **working** | The agent is running. | A prompt was sent or a tool ran. |
| 🟡 **waiting** | The agent stopped and needs the person: a question, a permission prompt, or end of turn. | Agent "stop" / "notification" events. |
| ⚪ **stopped** | No live session. Either it ended, or its heartbeat is stale (§7), or the issue moved to a stage that needs a new session (e.g. merged → validation). | Session end, stale heartbeat, reconciliation. |

Attention flips at every turn, so writes are debounced (default: at most one write per issue every 30 s, latest value wins).

## 5. Where the status lives

On the **GitHub Project** (v2) that holds the issues, as custom fields:

| Field (default name) | Type | Content |
|---|---|---|
| `Session stage` | single select | stage values from §3 |
| `Session attention` | single select | values from §4 |
| `Session` | text | `agent:machine:session-id` of the active session (the lock) |
| `Session heartbeat` | text | ISO 8601 timestamp of the last activity |

Why Project fields and not labels:

- One set of fields covers every repository in the Project; labels must be created in each repo.
- Label changes are written to the issue timeline. Attention flips at every turn and would flood it. Custom field changes do not appear in the timeline (verified: only changes of the built-in Status field do).
- The board can filter, group and sort by fields.

Labels remain an optional backend for repos without a Project (stage only; attention is not written to labels).

**Issue comments** carry the history, written only at meaningful moments, never per tool call:

- the session card: one comment per issue with the stage, the session (and how to resume it), handoffs, the last request and report, and a short history (§8);
- the validation script: one comment, drafted at planning, detailed at review, filled at validation until it becomes the report ([validation.md](validation.md));

### 5.1 Your board's own columns

The flow must fit any board, whatever its columns. A board usually already has a status field (columns such as To do, In progress, In review, Done) describing where the **issue** is in the delivery. The session stage describes how far the **session** got. They overlap from review on, and before review the stage gives detail the column does not have (planning? testing?).

So the session also moves the board's own status field, through a **configurable map** from stage to column:

- **Any field, any names.** The map points to one single-select field of the Project (usually `Status`) and to its options by name, in any language.
- **Partial.** Stages left out of the map do not move the card. Several stages can map to the same column.
- **Forward only.** The column order of the field defines "forward". The session never moves a card back, and never moves it if a person already put it further ahead.
- **The rest of the board is untouched.** Columns before the work starts (backlog, triage) and after validation (release, deploy, closed) stay with the people and automations that already manage them.
- **No map, no moves.** Without a map, only the session fields are written.

Example — a board with release channels:

```yaml
status_field: Status
status_map:
  experimentation: In progress
  implementation: In progress
  testing: In progress
  review: In review
  validation: Validating (alpha)
  done: Validated
  # planning and abandoned are not mapped: refining a backlog card is not starting the work,
  # and a column never goes back.
```

**Ready to validate.** On some boards "validation" means more than "merged": the build to test must exist. The condition that moves a session to validation is configurable:

- `merged` (default): the pull request was merged into the validation branch;
- `release-after-merge`: merged **and** a release (or tag matching a pattern, possibly in another repository) was published after the merge.

Until the condition is met, the issue stays in review with attention ⚪, and reconciliation (§9) moves it when the build appears.

## 6. Binding and locking

- **Every session is bound to at least one issue.** A session that starts without one asks which issue to use, or creates one.
- **One active session per issue.** Binding writes the `Session` field. If another live session already holds the issue, the binding is refused with a message naming that session, unless the person explicitly confirms a forced takeover (§8).
- **Losing the lock.** Before every write, the CLI checks that the `Session` field still names this session. If another session took over, this session stops writing to GitHub and tells the person in the chat which session holds the issue now.
- **Parallel work → sub-issues.** If two sessions need to work on the same subject, split it into sub-issues.
- **Handoff.** A new session can bind to an issue at any stage (for example, a validation session after the merge). It takes the lock, marks the previous session as abandoned on that issue if it was still holding it, and comments with a link to it.
- **Which issue does an action belong to?**
  - code changes: the issue of the current branch (branch name `<issue-number>-slug`, pattern configurable);
  - anything else (requests, firmware flashing, app runs): the session's **active issue**, declared at binding and switchable with `ai-session-flow focus <issue>`.

## 7. Staleness

A session can die without notice (terminal closed, crash). Every write updates `Session heartbeat`. A session whose heartbeat is older than the threshold (default 30 min) is **stale**. A stale session, or one that ended (attention ⚪, written at session end), no longer holds its issues: another session takes them without confirmation.

What reconciliation shows as ⚪ stopped:

- a session shown as **working** whose heartbeat is stale (working sessions write all the time; silence means it died);
- a session whose **agent process is gone**, when it ran on the machine doing the reconciliation (the agent's process id is recorded at session start);
- a session shown as **waiting** is *not* stopped by age alone: waiting for the person for hours is normal, and is exactly what the board must keep showing.

## 8. Checkpoints and moving between machines

A session lives on one machine. Its conversation and any work not pushed stay there. The status does not: it is on GitHub. To let another machine (or another agent) continue:

- **Session card.** Each issue has one status card comment (stage, session, branch and push, uncommitted files, the last request and the agent's last reply, a short history). It is rewritten when the stage advances, when a session takes the issue and when it becomes ready to validate; edited in place while it is the last comment, otherwise posted again at the bottom with the previous one minimized as outdated. A session that takes over reads it first. It is built from git and the agent's last reply: the agent writes nothing extra, so there is no chat noise, no extra tokens and nothing for a permission layer to block (a command that posted and pushed was blocked by Claude Code's auto mode in the first real test).
- **Automatic push.** At each card update the session commits nothing on its own, but pushes the issue branch, so its commits never stay only on one machine. Uncommitted changes still stay local; the checkpoint lists them (files changed) so the next session knows something may be left behind.
- **Taking over from another machine:**
  - previous session stale (§7): the new session takes the issue, marks the previous one as abandoned and links to it;
  - previous session still live: only after the person explicitly confirms a forced takeover. The previous session finds out at its next write (§6) and stops.
- **Continuing the same session remotely** (e.g. an agent's own remote-control feature) is an alternative when available; nothing in this spec depends on it.

## 9. Reconciliation

Some changes happen with no session open, mainly the merge of the pull request.

- **How sync finds an issue's pull requests.** From the issue's timeline (pull requests that mention it or are linked to it) and from the pull requests of its repository whose branch is named after it (`branch_pattern`). A pull request with neither is invisible to sync. With `link.pull_request: refs | closes` (off by default), the Claude Code plugin closes that gap: after `gh pr create` in a session bound to an issue, the background flush finds the pull request (from the URL the command printed, else the newest open one of the branch whose head is in the repository the command ran in, never a fork's) and, when its body does not mention the issue, appends `Refs owner/repo#N` / `Closes owner/repo#N`; the mention creates the cross-reference sync reads. One attempt per `gh pr create`; nothing is told to the model.
- **Required — CLI sync.** `ai-session-flow sync` checks every bound issue on the Project: ready to validate (§5.1) → stage validation (and the mapped column), attention ⚪; stale heartbeats → ⚪. It runs automatically when any session starts.
- **Optional — scheduled workflow.** A reusable GitHub Actions workflow runs the same sync on a schedule (e.g. every 30 min), so the board is current even when no session is open. It is installed in **one** repository, not in every repo, and needs a token that can write the Project (fine-grained PAT or GitHub App), since the default Actions token cannot write organization Projects.

## 10. Architecture

```
agent (Claude Code, Codex, Cursor, …)
   │  hooks (automatic)  or  AGENTS.md instructions (fallback)
   ▼
ai-session-flow CLI  ──►  local session state (per machine)
   │
   ▼  gh / GitHub GraphQL
GitHub Project fields + issue comments
```

- **Core:** a cross-platform CLI (Windows, macOS, Linux). Commands (draft): `start`, `bind <issue>`, `focus <issue>`, `stage <name>`, `attention <value>`, `handoff`, `abandon`, `sync`, `status`.
- **Adapters:**
  - **Claude Code plugin:** hooks map events to the CLI — prompt/tool events → working; permission request, stop and idle notification → waiting; session end → stopped; tool calls classified into stages (file edits → implementation; build/test commands → testing; app runs, requests, flashing → experimentation; `gh pr create` → review).
  - **Other agents with hooks:** same mapping.
  - **Agents without hooks:** an `AGENTS.md` snippet telling the agent to call the CLI at each transition. Less reliable, still useful.
- **Token budget:** what the hooks give the model is paid in every later request, so it is kept to facts (no instruction that changes how the agent writes every turn) and capped: the session start context (≈300 tokens, once per session and after a compaction) and the notices (only when something happens, at most three). Unit tests hold both to the budget; everything else (stages, attention, the card, the push, sync) runs as code, with no model call.
- **Command classification** (which shell command means experimentation or testing) is configurable per project.

## 11. Configuration (draft)

- Project (owner + number), field names and option names (so stages can be shown in any language).
- Status field and stage → column map (§5.1).
- Validation branch, ready-to-validate condition (`merged` or `release-after-merge` with repo and tag pattern) and branch-to-issue pattern.
- Stale threshold, attention debounce, scheduled sync interval.
- Command classification patterns.
- Linking pull requests to the bound issue (`link.pull_request`: off, refs, closes; §9).

## 12. Open questions

- Language of the CLI implementation.

