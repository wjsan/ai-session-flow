import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { LINK_MODES, type LinkMode } from "./link.js";
import { ALL_STAGES, ATTENTION, type Attention, type Stage } from "./stages.js";

export const CONFIG_FILE = ".ai-session-flow.yml";

export interface Config {
  /** Path of the file the config was read from. */
  path: string;
  project: { owner: string; number: number };
  fields: { stage: string; attention: string; session: string; heartbeat: string };
  /** Display name of each stage on the board. */
  stages: Record<Stage, string>;
  /** Display name of each attention value on the board. */
  attention: Record<Attention, string>;
  /** Board status field and stage → column map (spec §5.1). */
  board?: { field: string; map: Partial<Record<Stage, string>> };
  validation: {
    /** Pull requests merged into one of these branches count (e.g. develop, and main in repos without develop). */
    branches: string[];
    ready: "merged" | "release-after-merge";
    release?: { repo: string; tag: string };
  };
  branchPattern: string;
  /** Repositories whose branches bind issues automatically (default: any repo of the Project owner). */
  repos?: string[];
  staleMinutes: number;
  /**
   * A session in background (waiting for a process it started) does not move its heartbeat:
   * it goes stale only after this long, and only where its agent process cannot be checked.
   */
  backgroundStaleMinutes: number;
  /** Minimum interval between heartbeat writes when nothing else changes. */
  heartbeatMinutes: number;
  attentionDebounceSeconds: number;
  /** Extra regular expressions for command classification (spec §10). */
  classify: { run: string[]; review: string[] };
  /** After `gh pr create`, add `Refs|Closes owner/repo#N` to a pull request body that does not mention the issue. */
  link: { pullRequest: LinkMode };
}

const DEFAULT_STAGE_NAMES: Record<Stage, string> = {
  planning: "Planning",
  experimentation: "Experimentation",
  implementation: "Implementation",
  testing: "Testing",
  review: "Review",
  validation: "Validation",
  done: "Done",
  abandoned: "Abandoned",
};

const DEFAULT_ATTENTION_NAMES: Record<Attention, string> = {
  working: "🟢 Working",
  waiting: "🟡 Waiting",
  background: "🔵 Background",
  paused: "🟣 Paused",
  idle: "🟠 Idle",
  stopped: "⚪ Stopped",
};

export class ConfigError extends Error {}

/** Config file location: env var, then the nearest file upwards from cwd, then the home folder. */
export function findConfigPath(cwd = process.cwd()): string | undefined {
  const fromEnv = process.env.AI_SESSION_FLOW_CONFIG;
  if (fromEnv) return resolve(fromEnv);
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const home = join(homedir(), ".ai-session-flow", "config.yml");
  return existsSync(home) ? home : undefined;
}

export function loadConfig(cwd = process.cwd()): Config {
  const path = findConfigPath(cwd);
  if (!path) {
    throw new ConfigError(
      `No ${CONFIG_FILE} found from ${cwd} upwards, nor ~/.ai-session-flow/config.yml. Create one (see README).`,
    );
  }
  return parseConfig(readFileSync(path, "utf8"), path);
}

export function parseConfig(text: string, path: string): Config {
  const raw = (parse(text) ?? {}) as Record<string, any>;
  const owner = raw.project?.owner;
  const number = Number(raw.project?.number);
  if (typeof owner !== "string" || !owner || !Number.isInteger(number) || number <= 0) {
    throw new ConfigError(`${path}: project.owner and project.number are required.`);
  }

  const stages = { ...DEFAULT_STAGE_NAMES, ...(raw.stages ?? {}) };
  for (const key of Object.keys(raw.stages ?? {})) {
    if (!(ALL_STAGES as readonly string[]).includes(key)) throw new ConfigError(`${path}: unknown stage "${key}".`);
  }
  const attention = { ...DEFAULT_ATTENTION_NAMES, ...(raw.attention ?? {}) };
  for (const key of Object.keys(raw.attention ?? {})) {
    if (!(ATTENTION as readonly string[]).includes(key)) throw new ConfigError(`${path}: unknown attention "${key}".`);
  }

  let board: Config["board"];
  if (raw.board) {
    if (typeof raw.board.field !== "string") throw new ConfigError(`${path}: board.field is required when board is set.`);
    const map = raw.board.map ?? {};
    for (const key of Object.keys(map)) {
      if (!(ALL_STAGES as readonly string[]).includes(key)) throw new ConfigError(`${path}: board.map has unknown stage "${key}".`);
    }
    board = { field: raw.board.field, map };
  }

  const ready = raw.validation?.ready ?? "merged";
  if (ready !== "merged" && ready !== "release-after-merge") {
    throw new ConfigError(`${path}: validation.ready must be "merged" or "release-after-merge".`);
  }
  if (ready === "release-after-merge" && (!raw.validation?.release?.repo || !raw.validation?.release?.tag)) {
    throw new ConfigError(`${path}: validation.release.repo and validation.release.tag are required for release-after-merge.`);
  }

  // YAML 1.1 habits: `off` may arrive as false
  const pullRequest = raw.link?.pull_request === false ? "off" : (raw.link?.pull_request ?? "off");
  if (!(LINK_MODES as readonly unknown[]).includes(pullRequest)) {
    throw new ConfigError(`${path}: link.pull_request must be "off", "refs" or "closes".`);
  }

  // durations: a zero or negative threshold would stop every session at once (the debounce may be 0)
  const duration = (key: string, fallback: number, allowZero = false): number => {
    const value = raw[key] ?? fallback;
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(n) || n < 0 || (n === 0 && !allowZero)) {
      throw new ConfigError(`${path}: ${key} must be a ${allowZero ? "non-negative" : "positive"} number (got ${JSON.stringify(value)}).`);
    }
    return n;
  };

  return {
    path,
    project: { owner, number },
    fields: {
      stage: raw.fields?.stage ?? "Session stage",
      attention: raw.fields?.attention ?? "Session attention",
      session: raw.fields?.session ?? "Session",
      heartbeat: raw.fields?.heartbeat ?? "Session heartbeat",
    },
    stages,
    attention,
    board,
    validation: {
      branches: [raw.validation?.branch ?? "main"].flat().map(String),
      ready,
      release: raw.validation?.release,
    },
    branchPattern: raw.branch_pattern ?? "^(\\d+)-",
    repos: Array.isArray(raw.repos) ? raw.repos.map(String) : undefined,
    staleMinutes: duration("stale_minutes", 30),
    backgroundStaleMinutes: duration("background_stale_minutes", 240),
    heartbeatMinutes: duration("heartbeat_minutes", 5),
    attentionDebounceSeconds: duration("attention_debounce_seconds", 30, true),
    classify: {
      run: Array.isArray(raw.classify?.run) ? raw.classify.run.map(String) : [],
      review: Array.isArray(raw.classify?.review) ? raw.classify.review.map(String) : [],
    },
    link: { pullRequest },
  };
}
