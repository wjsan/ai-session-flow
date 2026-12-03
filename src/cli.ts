#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { init } from "./init.js";
import { abandon, attention, bind, Context, focus, LockError, resolveIssue, stage } from "./ops.js";
import { isAttention, STAGES, type ProgressStage } from "./stages.js";
import { listSessions, newSession, resolveSession, saveSession } from "./state.js";

const HELP = `ai-session-flow — track AI coding sessions on a GitHub Project board

Usage: ai-session-flow <command> [options]

  init [--dry-run]                 create the session fields on the Project and check the board map
  start [--agent <name>] [--session-id <id>]
                                   start a session on this machine and print its id
  bind <issue> [--force] [--no-comment]
                                   bind the session to an issue (takes the lock)
  focus <issue>                    set the issue for actions that have no branch
  stage <stage> [--issue <issue>] [--end]
                                   enter (or end, with --end) a stage: ${STAGES.join(", ")}
  attention <working|waiting|stopped>
                                   set the attention on every issue the session holds
  abandon [<issue>]                abandon the issue (default: the focus) and release the lock
  status [--json]                  list the sessions on this machine

Common options:
  --session <id>                   session to act on (default: $AI_SESSION_FLOW_SESSION, then the last one used)

Issues: owner/repo#N, repo#N, #N (current repo) or an issue URL.
Config: .ai-session-flow.yml from the current folder upwards, or ~/.ai-session-flow/config.yml.`;

interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["force", "no-comment", "end", "json", "dry-run", "help", "version"]);

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [name, inline] = a.slice(2).split("=", 2);
      if (inline !== undefined) flags[name] = inline;
      else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
      else {
        const value = argv[++i];
        if (value === undefined) throw new Error(`--${name} needs a value.`);
        flags[name] = value;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

function str(flag: string | true | undefined): string | undefined {
  return typeof flag === "string" ? flag : undefined;
}

function context(args: Args): Context {
  return new Context(loadConfig(), resolveSession(str(args.flags.session)));
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [command, ...rest] = args.positional;

  if (!command || command === "help" || args.flags.help) {
    console.log(HELP);
    return 0;
  }
  if (command === "version" || args.flags.version) {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
    return 0;
  }

  switch (command) {
    case "init": {
      const report = await init(loadConfig(), args.flags["dry-run"] === true);
      for (const line of report) console.log(line);
      return report.some((l) => l.startsWith("ERROR")) ? 1 : 0;
    }
    case "start": {
      const session = newSession(str(args.flags.agent) ?? "manual", str(args.flags["session-id"]));
      saveSession(session);
      console.log(session.id);
      return 0;
    }
    case "bind": {
      if (!rest[0]) throw new Error("bind needs an issue.");
      const ctx = context(args);
      const key = await bind(ctx, rest[0], { force: args.flags.force === true, comment: args.flags["no-comment"] !== true });
      console.log(`bound ${key} at stage ${ctx.session.issues[key].max}`);
      return 0;
    }
    case "focus": {
      if (!rest[0]) throw new Error("focus needs an issue.");
      console.log(`focus ${focus(context(args), rest[0])}`);
      return 0;
    }
    case "stage": {
      const name = rest[0];
      if (!name || !(STAGES as readonly string[]).includes(name)) throw new Error(`stage needs one of: ${STAGES.join(", ")}.`);
      const ctx = context(args);
      const key = resolveIssue(ctx, str(args.flags.issue));
      const r = await stage(ctx, name as ProgressStage, key, { end: args.flags.end === true });
      console.log(`${key}: ${r.shown} (active: ${r.active.join(", ") || "none"})${r.moved ? ` → column ${r.moved}` : ""}`);
      return 0;
    }
    case "attention": {
      const value = rest[0];
      if (!value || !isAttention(value)) throw new Error("attention needs working, waiting or stopped.");
      const { written, lost } = await attention(context(args), value);
      console.log(`${value} on ${written.length ? written.join(", ") : "no issue"}`);
      for (const message of lost) console.error(`lock: ${message}`);
      return lost.length ? 3 : 0;
    }
    case "abandon": {
      const ctx = context(args);
      const key = resolveIssue(ctx, rest[0]);
      await abandon(ctx, key);
      console.log(`abandoned ${key}`);
      return 0;
    }
    case "status": {
      const sessions = listSessions();
      if (args.flags.json) {
        console.log(JSON.stringify(sessions, null, 2));
        return 0;
      }
      if (!sessions.length) console.log("no sessions on this machine");
      for (const s of sessions) {
        console.log(`${s.agent}:${s.machine}:${s.id}  ${s.attention}  last ${s.lastActivity}`);
        for (const [key, i] of Object.entries(s.issues)) {
          console.log(`  ${key === s.focus ? "*" : " "} ${key}  ${i.max}${i.active.length ? ` (active: ${i.active.join(", ")})` : ""}`);
        }
      }
      return 0;
    }
    default:
      throw new Error(`Unknown command "${command}". Run \`ai-session-flow help\`.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`${e instanceof LockError ? "lock: " : "error: "}${msg}`);
    process.exit(e instanceof LockError ? 3 : 1);
  },
);
