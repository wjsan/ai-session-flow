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

/** A quoted string after these is a command line of its own: its content is scanned, not masked. */
const LAUNCHER = /(?:\b(?:ba|z|da|k)?sh(?:\.exe)?\s+(?:-\w+\s+)*-c|\bcmd(?:\.exe)?\s+\/[ck]|\b(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-(?:c|command)|\bssh\s+(?:-\S+\s+)*\S+)\s*$/i;
/** Heredoc start (not `<<<`, not a shift such as `1 << 3`): optional -, then the delimiter, maybe quoted. */
const HEREDOC = /(?<![<\w\d)])<<(?!<)-?\s*(?:\\|(['"]))?([A-Za-z_][\w.-]*)\1?/g;

/**
 * The command as the shell sees its operators, for the redirection check: comments and heredoc
 * (and PowerShell here-string) bodies dropped, and the content of each quoted string replaced by Q;
 * the quotes stay, so `> "out file.txt"` is still a redirection. The content of a string passed to
 * a shell launcher (`bash -c '…'`, `cmd /c "…"`, `pwsh -Command "…"`, `ssh host '…'`) is scanned too.
 * A left-to-right scan, so that a quote inside a comment or an escaped quote pairs with nothing.
 */
export function maskQuoted(command: string, shell: "posix" | "powershell" = "posix"): string {
  // PowerShell escapes with a backtick; a backslash is just a path separator there
  const esc = shell === "powershell" ? "`" : "\\";
  const lines = command.split(/\r?\n/);
  const out: string[] = [];
  let line = "";
  let i = 0;
  let row = 0;
  // the current line's text, joined with the lines that follow while inside a quote
  let text = lines[0] ?? "";
  const ends: { word: string; tabs: boolean }[] = [];
  let hereString: string | undefined;

  const nextLine = (): boolean => {
    out.push(line);
    line = "";
    row += 1;
    if (row >= lines.length) return false;
    // bodies of the heredocs opened on the line just finished, then PowerShell here-strings
    while (ends.length && row < lines.length) {
      const end = ends[0];
      const l = end.tabs ? lines[row].replace(/^\t+/, "") : lines[row];
      if (l.trim() === end.word) ends.shift();
      row += 1;
    }
    if (hereString) {
      while (row < lines.length && !lines[row].startsWith(hereString)) row += 1;
      line += lines[row]?.slice(0, 2) ?? "";
      text = lines[row]?.slice(2) ?? "";
      hereString = undefined;
      i = 0;
      return row < lines.length;
    }
    if (row >= lines.length) return false;
    text = lines[row];
    i = 0;
    return true;
  };

  for (;;) {
    if (i >= text.length) {
      if (!nextLine()) break;
      continue;
    }
    const c = text[i];
    if (c === esc) {
      line += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      i = text.length; // comment
      continue;
    }
    if ((c === "@" && (text[i + 1] === "'" || text[i + 1] === '"')) && text.slice(i + 2).trim() === "") {
      line += `@${text[i + 1]}`;
      hereString = `${text[i + 1]}@`;
      i = text.length;
      continue;
    }
    if (c === "'" || c === '"') {
      // find the closing quote, possibly on a later line
      let content = "";
      let j = i + 1;
      let closed = false;
      for (;;) {
        if (j >= text.length) {
          if (row + 1 >= lines.length) break;
          row += 1;
          text = lines[row];
          content += "\n";
          j = 0;
          continue;
        }
        const d = text[j];
        if (c === '"' && d === esc && j + 1 < text.length) {
          content += text.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (d === c) {
          closed = true;
          break;
        }
        content += d;
        j += 1;
      }
      const inner = LAUNCHER.test(line) ? maskQuoted(content, /cmd|pwsh|powershell/i.test(line.slice(-40)) ? "powershell" : "posix") : "Q";
      line += `${c}${inner}${closed ? c : ""}`;
      i = j + 1;
      continue;
    }
    if (c === "<") {
      HEREDOC.lastIndex = i;
      const m = HEREDOC.exec(text);
      if (m && m.index === i && !/\$\(\([^)]*$/.test(line)) {
        ends.push({ word: m[2], tabs: text.slice(i + 2, i + 3) === "-" });
        line += m[0].replace(/['"\\]/g, "");
        i += m[0].length;
        continue;
      }
    }
    line += c;
    i += 1;
  }
  return out.join("\n");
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
  if (patterns.commit.some((r) => r.test(command)) || patterns.redirect.test(maskQuoted(command, toolName === "PowerShell" ? "powershell" : "posix"))) effects.push({ kind: "edit", path: cwd ?? "" });
  if (patterns.run.some((r) => r.test(command))) effects.push({ kind: "run", command, cwd });
  if (patterns.review.some((r) => r.test(command))) effects.push({ kind: "review", command, cwd });
  return effects;
}
