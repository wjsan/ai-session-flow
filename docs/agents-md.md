# Agents without hooks: AGENTS.md snippet

Agents with hooks (Claude Code, through the plugin) are tracked automatically. For any other agent (Codex, Cursor, Copilot agent mode, …), paste the snippet below into the `AGENTS.md` (or the agent's own instructions file) of the repository. The agent then calls the CLI at each transition.

This is the fallback of spec §10: it depends on the agent following instructions, so expect gaps (a forgotten `attention waiting`, a stage set late). Prefer hooks where the agent offers them.

Requirements on the machine:

```sh
npm install -g https://github.com/wjsan/ai-session-flow/tarball/v0.5.0
```

and a GitHub login (`gh auth login --scopes project`) or `GH_TOKEN`.

## Snippet

````markdown
## Session tracking (ai-session-flow)

This repository tracks AI sessions on the GitHub Project board with the `ai-session-flow` CLI.
Run these commands yourself, exactly at the moments below. Keep the session id from step 1
and pass it as `--session <id>` to every later command.

1. **Start of the session:** `ai-session-flow start --agent <your agent name, e.g. codex>`
   prints the session id.
2. **Bind the issue** the work is for, as soon as you know it (ask the person if unclear):
   `ai-session-flow bind <owner/repo#N> --session <id>`. If it says the issue is held by
   another live session, stop and tell the person.
3. **Stages**, when they begin (`ai-session-flow stage <name> --session <id>`):
   - `experimentation`: you run the application, send requests or touch hardware
     before changing any code;
   - `implementation`: you change code;
   - `testing`: you run code you changed (build, tests, the app);
   - `review`: you opened the pull request;
   - `done`: the validation is finished and reported on the issue.
4. **Attention:** `ai-session-flow attention waiting --session <id>` when you stop and
   need the person (a question, a decision, the end of the task);
   `ai-session-flow attention working --session <id>` when you resume.
5. **Report:** after each stage change, publish a short summary on the issue's card
   (where you are, what was tried, what is next; it also pushes the branch):
   `ai-session-flow checkpoint --session <id> --body "<summary>"`.
6. **End of the session:** `ai-session-flow attention stopped --session <id>`.

Never write tracking text in your replies to the person.
````
