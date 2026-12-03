import type { Config } from "./config.js";
import { createSingleSelectField, createTextField, getProject } from "./project.js";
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

const ATTENTION_COLORS: Record<Attention, string> = { working: "GREEN", waiting: "YELLOW", stopped: "GRAY" };

/**
 * Creates the missing session fields and checks the board map.
 * Existing fields are never changed: problems are reported for a person to fix.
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
      const missing = options.filter((o) => !field.options?.some((x) => x.name === o.name)).map((o) => o.name);
      report.push(missing.length ? `ERROR field "${name}" is missing options: ${missing.join(", ")}` : `ok field "${name}"`);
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
