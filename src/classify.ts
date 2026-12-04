/**
 * Maps an agent's tool call to what it means for the stage (spec §10):
 * - edit: a file changed (edit tool, or a git commit from the shell) → implementation;
 * - run: something executed → experimentation before any code change, testing after;
 * - review: a pull request was opened.
 * One shell command can carry several effects (`git commit && npm test && gh pr create`).
 */
export type ToolEffect =
  | { kind: "edit"; path: string }
  | { kind: "run"; command: string; cwd?: string }
  | { kind: "review"; command: string; cwd?: string }
  | { kind: "switch"; cwd?: string };

export interface ClassifyPatterns {
  run: RegExp[];
  review: RegExp[];
  commit: RegExp[];
  /** REDIRECT_PATTERN, tested on the masked command. */
  redirect: RegExp;
  switch: RegExp[];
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

/**
 * Redirection to a file (not 2>&1, not /dev/null or $null). Tested on the command with quoted
 * strings and heredoc bodies masked (see maskQuoted): `node -e 'x=>y'` writes nothing.
 */
export const REDIRECT_PATTERN = String.raw`(^|[^\d&>])>>?\s*(?!&|/dev/null\b|\$null\b|nul\b)["']?[\w.~/\\-]`;

/** Code changed through the shell: a commit, or files written by commands (besides REDIRECT_PATTERN). */
export const DEFAULT_COMMIT_PATTERNS = [
  String.raw`\bgit\s+(-C\s+\S+\s+)?commit\b`,
  String.raw`\b(sed|perl)\s+(-\w+\s+)*-i`,
  String.raw`\|\s*tee\b`,
  String.raw`\b(Set-Content|Add-Content|Out-File)\b`,
];

/** Commands that switch the repository to another branch: the branch may name an issue. */
export const DEFAULT_SWITCH_PATTERNS = [String.raw`\bgit\s+(-C\s+\S+\s+)?(checkout|switch)\b`, String.raw`\bgh\s+issue\s+develop\b`];

/** The tracker's own commands never count. Paths that merely contain the name (e.g. a repo called ai-session-flow-x) do. */
const SELF = /ai-session-flow\.mjs|\bai-session-flow\s+(init|start|bind|focus|stage|attention|abandon|status|flush|hook|hook-flush|help|version)\b/;

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

export function compilePatterns(extra: { run?: string[]; review?: string[] } = {}): ClassifyPatterns {
  const compile = (list: string[]) => list.map((p) => new RegExp(p, "i"));
  return {
    run: compile([...DEFAULT_RUN_PATTERNS, ...(extra.run ?? [])]),
    review: compile([...DEFAULT_REVIEW_PATTERNS, ...(extra.review ?? [])]),
    commit: compile(DEFAULT_COMMIT_PATTERNS),
    redirect: new RegExp(REDIRECT_PATTERN, "i"),
    switch: compile(DEFAULT_SWITCH_PATTERNS),
  };
}

/** Folder a shell command works in when it starts with `cd <dir> &&` (Git Bash /d/... paths become D:/...). */
export function leadingCd(command: string): string | undefined {
  const m = /^\s*(?:cd|Set-Location|pushd)\s+("([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)/i.exec(command);
  const dir = m?.[2] ?? m?.[3] ?? m?.[4];
  if (!dir) return undefined;
  return process.platform === "win32" ? dir.replace(/^\/([a-zA-Z])(\/|$)/, (_, d: string) => `${d.toUpperCase()}:/`) : dir;
}

/**
 * The command as the shell sees its operators: heredoc bodies dropped and the content of each
 * quoted string replaced by Q (the quotes stay, so `> "out file.txt"` is still a redirection).
 */
export function maskQuoted(command: string): string {
  const kept: string[] = [];
  let end: string | undefined;
  for (const line of command.split(/\r?\n/)) {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      continue;
    }
    const heredoc = /<<-?\s*(['"]?)([\w.-]+)\1/.exec(line);
    if (heredoc) end = heredoc[2];
    kept.push(line);
  }
  return kept.join("\n").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => `${q[0]}Q${q[0]}`);
}

export function classifyTool(toolName: string, input: Record<string, unknown> | undefined, patterns: ClassifyPatterns): ToolEffect[] {
  if (!input) return [];
  if (EDIT_TOOLS.has(toolName)) {
    const path = input.file_path ?? input.notebook_path;
    return typeof path === "string" ? [{ kind: "edit", path }] : [];
  }
  if (!SHELL_TOOLS.has(toolName)) return [];
  const command = input.command;
  if (typeof command !== "string" || SELF.test(command)) return [];
  const cwd = leadingCd(command);
  const effects: ToolEffect[] = [];
  // in the order a pipeline would usually run: commit, run, then open the pull request
  if (patterns.switch.some((r) => r.test(command))) effects.push({ kind: "switch", cwd });
  if (patterns.commit.some((r) => r.test(command)) || patterns.redirect.test(maskQuoted(command))) effects.push({ kind: "edit", path: cwd ?? "" });
  if (patterns.run.some((r) => r.test(command))) effects.push({ kind: "run", command, cwd });
  if (patterns.review.some((r) => r.test(command))) effects.push({ kind: "review", command, cwd });
  return effects;
}
