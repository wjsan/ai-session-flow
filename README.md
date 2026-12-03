# ai-session-flow

Track what every AI coding session is doing, right on your GitHub Project board.

When you run dozens of AI sessions in parallel (Claude Code, Codex, Cursor, …), it is hard to tell which ones are still working, which ones are waiting for you and which ones are done. `ai-session-flow` makes each session publish its status on the issue it is working on, so the board becomes the single place to follow all of them.

> **Status:** design phase. The specification is in [docs/spec.md](docs/spec.md) and the validation protocol in [docs/validation.md](docs/validation.md). No code yet.

## In one picture

Each issue card on the Project shows two fields, written by the session that owns it:

| Field | Values |
|---|---|
| **Session stage** | planning → experimentation → implementation ⇄ testing → review → validation → done · abandoned |
| **Session attention** | 🟢 working · 🟡 waiting for you · ⚪ stopped |

- The AI assists every stage, including review, validation and done: it writes the validation script, watches logs and hardware while a person tests, checks that the required tests were really done and writes the final report.
- One session per issue. Parallel work goes into sub-issues.
- A new session can start at any stage (for example, straight into validation) and links to the previous one, so the history stays on the issue.

## Design goals

- **Any AI agent.** A small CLI is the core; agents call it through hooks (automatic) or through instructions in `AGENTS.md` (fallback).
- **No extra front end.** GitHub Projects is the dashboard.
- **Any board.** Your columns stay yours: a configurable map says which stage moves the card to which column, forward only. Stages you don't map never touch the board.
- **No changes to your repos' workflows.** One optional scheduled workflow, installed in a single repo, keeps the board current when no session is open.
- **Configurable names.** Stage names, field names and thresholds are configuration, so a team can use its own language.
