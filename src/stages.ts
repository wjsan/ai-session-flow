export const STAGES = [
  "planning",
  "experimentation",
  "implementation",
  "testing",
  "review",
  "validation",
  "done",
] as const;

export type ProgressStage = (typeof STAGES)[number];
export type Stage = ProgressStage | "abandoned";

export const ALL_STAGES: readonly Stage[] = [...STAGES, "abandoned"];

/** Board order (D10). `idle` is written only by sync: no event tells it (spec §4). */
export const ATTENTION = ["working", "waiting", "background", "paused", "idle", "stopped"] as const;
export type Attention = (typeof ATTENTION)[number];

/** Values a person or an agent may set with `ai-session-flow attention`. */
export const SETTABLE_ATTENTION: readonly Attention[] = ATTENTION.filter((a) => a !== "idle");

/**
 * Closest older value, for Projects whose attention field was created before
 * background/paused/idle existed (the write must not fail until `init` adds them).
 */
export const ATTENTION_FALLBACK: Partial<Record<Attention, Attention>> = { background: "working", paused: "waiting", idle: "stopped" };

export function isStage(value: string): value is Stage {
  return (ALL_STAGES as readonly string[]).includes(value);
}

export function isAttention(value: string): value is Attention {
  return (ATTENTION as readonly string[]).includes(value);
}

export function stageOrder(stage: ProgressStage): number {
  return STAGES.indexOf(stage);
}

/** implementation and testing can be active at the same time (spec §3). */
const PAIRED: Partial<Record<ProgressStage, ProgressStage>> = {
  implementation: "testing",
  testing: "implementation",
};

export interface StageProgress {
  /** Most advanced stage reached: what the card shows. */
  max: ProgressStage;
  /** Stages still active. */
  active: ProgressStage[];
}

/**
 * Enter a stage. The shown stage never goes back; earlier stages stop being
 * active, except the implementation/testing pair, which stays together.
 */
export function enterStage(progress: StageProgress | undefined, stage: ProgressStage): StageProgress {
  const order = stageOrder(stage);
  const keep = (s: ProgressStage) => stageOrder(s) > order || PAIRED[stage] === s;
  const active = (progress?.active ?? []).filter(keep);
  if (!active.includes(stage)) active.push(stage);
  active.sort((a, b) => stageOrder(a) - stageOrder(b));
  const max = progress && stageOrder(progress.max) > order ? progress.max : stage;
  return { max, active };
}

/** End a stage explicitly (it stays reached, but is no longer active). */
export function endStage(progress: StageProgress, stage: ProgressStage): StageProgress {
  return { max: progress.max, active: progress.active.filter((s) => s !== stage) };
}
