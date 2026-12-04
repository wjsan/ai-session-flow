#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { abandon, attention, bind, checkpoint, focus, LockError, stage, start } from "./commands.js";
import { sync } from "./sync.js";
import { existsSync, readFileSync } from "node:fs";
import { flushLoop, flushOnce } from "./flush.js";
import { handleFlushHook, handleHook, type HookInput } from "./hooks.js";
import { init } from "./init.js";
import { SETTABLE_ATTENTION, STAGES, type Attention, type ProgressStage } from "./stages.js";
import { listSessions, resolveSession } from "./state.js";
import { collectUsage, formatUsage, parseDate, transcriptsRoot, usageReport } from "./usage.js";
import { VERSION } from "./version.js";

const HELP = `ai-session-flow ${VERSION} — track AI coding sessions on a GitHub Project board

Usage: ai-session-flow <command> [options]

  init [--dry-run]                 create the session fields on the Project and check the board map
  start [--agent <name>] [--session-id <id>]
                                   start a session on this machine and print its id
  bind <issue> [--force] [--no-comment]
                                   bind the session to an issue (takes the lock)
  focus <issue>                    set the issue for actions that have no branch
  stage <stage> [--issue <issue>] [--end]
                                   enter (or end, with --end) a stage: ${STAGES.join(", ")}
  attention <${SETTABLE_ATTENTION.join("|")}>
                                   set the attention on every issue the session holds
                                   (paused stays until the next prompt; idle is set by sync only)
  abandon [<issue>]                abandon the issue (default: branch or focus) and release the lock
  checkpoint [--issue <issue>] (--body <text> | --body-file <file>)
                                   rewrite this session's checkpoint comment and push the issue branch
                                   (agents with the plugin write a checkpoint block in their reply instead)
  sync [--json]                    move merged work to validation, stop dead sessions (whole Project)
  status [--json]                  list the sessions on this machine
  usage --since <date> [--until <date>] [--project <text>] [--dir <path>] [--json]
                                   compare the token usage of tracked and untracked sessions
                                   from the local Claude Code transcripts (no network)
  flush [--loop]                   send the session's pending changes to GitHub
  hook                             handle an agent hook event (JSON on stdin); used by the plugins
  hook-flush                       send the session to GitHub from an async hook (JSON on stdin)

Common options:
  --session <id>                   session to act on (default: $AI_SESSION_FLOW_SESSION, then
                                   $CLAUDE_CODE_SESSION_ID, then the last one used)

Issues: owner/repo#N, repo#N, #N (current repo) or an issue URL.
Config: .ai-session-flow.yml from the current folder upwards, or ~/.ai-session-flow/config.yml.`;

interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["force", "no-comment", "end", "json", "dry-run", "help", "version", "loop"]);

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

function sessionId(args: Args): string {
  return resolveSession(str(args.flags.session)).id;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function runHook(): Promise<number> {
  // A hook must never block or break the agent: always exit 0.
  try {
    const input = JSON.parse(await readStdin()) as HookInput;
    const out = handleHook(input, process.argv[1]);
    if (out.stdout) process.stdout.write(out.stdout);
    // at session end there is no later hook: send the final state now
    if (input.hook_event_name === "SessionEnd") await handleFlushHook(input);
  } catch (e) {
    if (process.env.AI_SESSION_FLOW_DEBUG) console.error(e);
  }
  return 0;
}

async function runFlushHook(): Promise<number> {
  try {
    await handleFlushHook(JSON.parse(await readStdin()) as HookInput);
  } catch (e) {
    if (process.env.AI_SESSION_FLOW_DEBUG) console.error(e);
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [command, ...rest] = args.positional;

  if (command === "hook") return runHook();
  if (command === "hook-flush") return runFlushHook();
  if (!command || command === "help" || args.flags.help) {
    console.log(HELP);
    return 0;
  }
  if (command === "version" || args.flags.version) {
    console.log(VERSION);
    return 0;
  }

  switch (command) {
    case "init": {
      const report = await init(loadConfig(), args.flags["dry-run"] === true);
      for (const line of report) console.log(line);
      return report.some((l) => l.startsWith("ERROR")) ? 1 : 0;
    }
    case "start": {
      console.log(start(str(args.flags.agent) ?? "manual", str(args.flags["session-id"])).id);
      return 0;
    }
    case "bind": {
      if (!rest[0]) throw new Error("bind needs an issue.");
      const key = await bind(sessionId(args), rest[0], { force: args.flags.force === true, comment: args.flags["no-comment"] !== true });
      console.log(`bound ${key}`);
      return 0;
    }
    case "focus": {
      if (!rest[0]) throw new Error("focus needs an issue.");
      console.log(`focus ${focus(sessionId(args), rest[0])}`);
      return 0;
    }
    case "stage": {
      const name = rest[0];
      if (!name || !(STAGES as readonly string[]).includes(name)) throw new Error(`stage needs one of: ${STAGES.join(", ")}.`);
      const r = await stage(sessionId(args), str(args.flags.issue), name as ProgressStage, args.flags.end === true);
      console.log(`${r.key}: ${r.max} (active: ${r.active.join(", ") || "none"})`);
      return 0;
    }
    case "attention": {
      const value = rest[0];
      if (!value || !(SETTABLE_ATTENTION as readonly string[]).includes(value)) throw new Error(`attention needs one of: ${SETTABLE_ATTENTION.join(", ")}.`);
      await attention(sessionId(args), value as Attention);
      console.log(value);
      return 0;
    }
    case "abandon": {
      console.log(`abandoned ${await abandon(sessionId(args), rest[0])}`);
      return 0;
    }
    case "flush": {
      const id = sessionId(args);
      if (args.flags.loop) await flushLoop(id);
      else {
        const r = await flushOnce(id);
        for (const m of r.lost) console.error(`lock: ${m}`);
      }
      return 0;
    }
    case "checkpoint": {
      const body = str(args.flags["body-file"]) ? readFileSync(str(args.flags["body-file"])!, "utf8") : str(args.flags.body);
      if (!body?.trim()) throw new Error("checkpoint needs --body or --body-file: where you are, what was tried, what is next, open questions.");
      console.log(`checkpoint of ${await checkpoint(sessionId(args), str(args.flags.issue), body)} published`);
      return 0;
    }
    case "sync": {
      const r = await sync(loadConfig());
      if (args.flags.json) console.log(JSON.stringify(r, null, 2));
      else {
        for (const x of r.toValidation) console.log(`→ validation  ${x.issue}  (${x.reason})`);
        for (const x of r.waiting) console.log(`  review      ${x.issue}  (${x.reason})`);
        for (const x of r.idle) console.log(`🟠 idle        ${x.issue}  (${x.reason})`);
        for (const x of r.stopped) console.log(`⚪ stopped     ${x.issue}  (${x.reason})`);
        for (const n of r.notes) console.log(`note: ${n}`);
        if (!r.toValidation.length && !r.waiting.length && !r.idle.length && !r.stopped.length) console.log("nothing to change");
      }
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
        const pending = s.version !== s.flushedVersion && Object.keys(s.issues).length ? "  (changes not on GitHub yet)" : "";
        console.log(`${s.agent}:${s.machine}:${s.id}  ${s.attention}${s.paused && s.attention !== "paused" ? " (paused)" : ""}  last ${s.lastActivity}${pending}`);
        for (const [key, i] of Object.entries(s.issues)) {
          const flags = [i.lost && "lost", i.bind && "bind pending", i.release && "release pending"].filter(Boolean).join(", ");
          console.log(`  ${key === s.focus ? "*" : " "} ${key}  ${i.max}${i.active.length ? ` (active: ${i.active.join(", ")})` : ""}${flags ? ` [${flags}]` : ""}`);
        }
      }
      return 0;
    }
    case "usage": {
      const since = str(args.flags.since);
      if (!since) throw new Error("usage needs --since <date> (YYYY-MM-DD).");
      const until = str(args.flags.until);
      const opts = { since: parseDate(since), until: until ? parseDate(until, true) : undefined, project: str(args.flags.project), dir: str(args.flags.dir) };
      const root = opts.dir ?? transcriptsRoot();
      if (!existsSync(root)) console.error(`note: no transcripts at ${root} (set CLAUDE_CONFIG_DIR or pass --dir).`);
      const report = usageReport(collectUsage(opts), opts);
      console.log(args.flags.json ? JSON.stringify(report, null, 2) : formatUsage(report));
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
