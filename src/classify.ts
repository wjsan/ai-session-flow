/**
 * Maps an agent's tool call to what it means for the stage (spec §10):
 * - edit: a file changed → implementation;
 * - run: something executed → experimentation before any code change, testing after;
 * - review: a pull request was opened.
 */
export type ToolEffect = { kind: "edit"; path: string } | { kind: "run"; command: string } | { kind: "review"; command: string };

export interface ClassifyPatterns {
  run: RegExp[];
  review: RegExp[];
}

export const DEFAULT_RUN_PATTERNS = [
  String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|start|dev|build|serve)\b`,
  String.raw`\bnpx\s+\S+`,
  String.raw`\bnode\s+\S+`,
  String.raw`\bdeno\s+(run|test|task)\b`,
  String.raw`\bdotnet\s+(test|run|build|watch)\b`,
  String.raw`\bcargo\s+(test|run|build|bench)\b`,
  String.raw`\bgo\s+(test|run|build)\b`,
  String.raw`\b(pytest|tox|nox)\b`,
  String.raw`\bpython[\d.]*(\.exe)?\s+(-m\s+)?\S+`,
  String.raw`\b(make|cmake|ninja|gradle|gradlew|mvn)\b`,
  String.raw`\bpio\s+(run|test)\b`,
  String.raw`\b(curl|wget|grpcurl|httpie|http)\s`,
  String.raw`\bdocker(-compose)?\s+(run|compose|start|exec)\b`,
  String.raw`\.(exe|sh|ps1|bat|cmd)\b`,
];

export const DEFAULT_REVIEW_PATTERNS = [String.raw`\bgh\s+pr\s+create\b`];

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

export function compilePatterns(extra: { run?: string[]; review?: string[] } = {}): ClassifyPatterns {
  const compile = (list: string[]) => list.map((p) => new RegExp(p, "i"));
  return {
    run: compile([...DEFAULT_RUN_PATTERNS, ...(extra.run ?? [])]),
    review: compile([...DEFAULT_REVIEW_PATTERNS, ...(extra.review ?? [])]),
  };
}

export function classifyTool(toolName: string, input: Record<string, unknown> | undefined, patterns: ClassifyPatterns): ToolEffect | undefined {
  if (!input) return undefined;
  if (EDIT_TOOLS.has(toolName)) {
    const path = input.file_path ?? input.notebook_path;
    return typeof path === "string" ? { kind: "edit", path } : undefined;
  }
  if (SHELL_TOOLS.has(toolName)) {
    const command = input.command;
    if (typeof command !== "string") return undefined;
    // the tracker's own commands never count
    if (/ai-session-flow/.test(command)) return undefined;
    if (patterns.review.some((r) => r.test(command))) return { kind: "review", command };
    if (patterns.run.some((r) => r.test(command))) return { kind: "run", command };
  }
  return undefined;
}
