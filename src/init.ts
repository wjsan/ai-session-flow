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
 * Creates the missing session fields, adds the options an existing session field lacks
 * (e.g. attention values added in a later version), and checks the board map. Nothing
 * existing is renamed or deleted: other problems are reported for a person to fix.
 */
export async function init(config: Config, dryRun = false): Promise<string[]> {
  const report: string[] = [];
  const project = await getProject(config.project.owner, config.project.number);
  report.push(`Project: ${project.title}`);

  const selects: { name: string; options: { name: string; color: string }[] }[] = [
    { name: config.fields.stage, options: ALL_STAGES.map((s) => ({ name: config.stages[s], color: STAGE_COLORS[s] })) },
    { name: config.fields.attention, options: ATTENTION.map((a) => ({ name: config.attention[a], color: ATTENTION_COLORS[a] })) },
  ];
  for (const { name, options } of selects) {
    const field = project.fields.get(name);
    if (!field) {
      if (!dryRun) await createSingleSelectField(project, name, options);
      report.push(`${dryRun ? "would create" : "created"} single-select field "${name}"`);
    } else if (field.dataType !== "SINGLE_SELECT") {
      report.push(`ERROR field "${name}" exists but is ${field.dataType}, not single select`);
    } else {
      const merged = mergeOptions(field.options ?? [], options);
      if (!merged.added.length) report.push(`ok field "${name}"`);
      else {
        if (!dryRun) await updateSingleSelectOptions(field, merged.options);
        report.push(`${dryRun ? "would add" : "added"} options to field "${name}": ${merged.added.join(", ")} (existing options kept)`);
      }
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
