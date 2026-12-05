import type { Config } from "./config.js";
import { createSingleSelectField, createTextField, getProject, updateSingleSelectOptions, type SelectOption } from "./project.js";
import { ALL_STAGES, ATTENTION, type Attention, type Stage } from "./stages.js";

const STAGE_COLORS: Record<Stage, string> = {
  planning: "GRAY",
  experimentation: "PINK",
  implementation: "YELLOW",
  testing: "ORANGE",
  review: "BLUE",
  validation: "PURPLE",
  done: "GREEN",
  abandoned: "RED",
};

const ATTENTION_COLORS: Record<Attention, string> = {
  working: "GREEN",
  waiting: "YELLOW",
  background: "BLUE",
  paused: "PURPLE",
  idle: "ORANGE",
  stopped: "GRAY",
};

export interface OptionInput {
  id?: string;
  name: string;
  color: string;
  description: string;
}

/**
 * Option list that adds the wanted options a field lacks (D8). Every existing option is kept
 * as it is, with its id (so items keep their values), never renamed, removed or moved relative
 * to the others; a new option goes right before the first existing option that follows it in
 * the wanted order, or at the end. Pure.
 */
export function mergeOptions(existing: SelectOption[], wanted: { name: string; color: string }[]): { options: OptionInput[]; added: string[] } {
  const options: OptionInput[] = existing.map((o) => ({ id: o.id, name: o.name, color: o.color ?? "GRAY", description: o.description ?? "" }));
  const added: string[] = [];
  wanted.forEach((w, i) => {
    if (options.some((o) => o.name === w.name)) return;
    const later = new Set(wanted.slice(i + 1).map((x) => x.name));
    const at = options.findIndex((o) => o.id && later.has(o.name));
    options.splice(at < 0 ? options.length : at, 0, { name: w.name, color: w.color, description: "" });
    added.push(w.name);
  });
  return { options, added };
}

/**
 * What init does with an existing single-select field: report it ok, add the missing options
 * (only when `addMissing`, i.e. the attention field), or report them as an error. Pure.
 */
export function planSelectField(
  name: string,
  existing: SelectOption[],
  wanted: { name: string; color: string }[],
  addMissing: boolean,
  dryRun: boolean,
): { report: string; update?: OptionInput[] } {
  const merged = mergeOptions(existing, wanted);
  if (!merged.added.length) return { report: `ok field "${name}"` };
  if (!addMissing) return { report: `ERROR field "${name}" is missing options: ${merged.added.join(", ")}` };
  return {
    report: `${dryRun ? "would add" : "added"} options to field "${name}": ${merged.added.join(", ")} (existing options kept)`,
    update: merged.options,
  };
}

/**
 * Creates the missing session fields, adds the options the attention field lacks (values added
 * in a later version), and checks the board map. Nothing existing is renamed or deleted: other
 * problems (e.g. stage names that do not match the board) are reported for a person to fix.
 */
export async function init(config: Config, dryRun = false): Promise<string[]> {
  const report: string[] = [];
  const project = await getProject(config.project.owner, config.project.number);
  report.push(`Project: ${project.title}`);

  // Only the attention field gets missing options added (values added in a later version). On the
  // stage field a missing option almost always means the config's names do not match the board,
  // and adding them would create duplicate columns: that stays a report for a person to fix.
  const selects: { name: string; options: { name: string; color: string }[]; addMissing: boolean }[] = [
    { name: config.fields.stage, options: ALL_STAGES.map((s) => ({ name: config.stages[s], color: STAGE_COLORS[s] })), addMissing: false },
    { name: config.fields.attention, options: ATTENTION.map((a) => ({ name: config.attention[a], color: ATTENTION_COLORS[a] })), addMissing: true },
  ];
  for (const { name, options, addMissing } of selects) {
    const field = project.fields.get(name);
    if (!field) {
      if (!dryRun) await createSingleSelectField(project, name, options);
      report.push(`${dryRun ? "would create" : "created"} single-select field "${name}"`);
    } else if (field.dataType !== "SINGLE_SELECT") {
      report.push(`ERROR field "${name}" exists but is ${field.dataType}, not single select`);
    } else {
      const plan = planSelectField(name, field.options ?? [], options, addMissing, dryRun);
      if (plan.update && !dryRun) await updateSingleSelectOptions(field, plan.update);
      report.push(plan.report);
    }
  }

  for (const name of [config.fields.session, config.fields.heartbeat]) {
    const field = project.fields.get(name);
    if (!field) {
      if (!dryRun) await createTextField(project, name);
      report.push(`${dryRun ? "would create" : "created"} text field "${name}"`);
    } else if (field.dataType !== "TEXT") {
      report.push(`ERROR field "${name}" exists but is ${field.dataType}, not text`);
    } else {
      report.push(`ok field "${name}"`);
    }
  }

  if (config.board) {
    const field = project.fields.get(config.board.field);
    if (!field?.options) {
      report.push(`ERROR board field "${config.board.field}" is not a single-select field of the project`);
    } else {
      for (const [stage, column] of Object.entries(config.board.map)) {
        const ok = field.options.some((o) => o.name === column);
        report.push(ok ? `ok board map ${stage} → ${column}` : `ERROR board map ${stage} → "${column}": no such column`);
      }
    }
  } else {
    report.push("no board map: cards are never moved");
  }
  return report;
}
