export interface Args {
  positional: string[];
  flags: Record<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["force", "no-comment", "end", "json", "dry-run", "help", "version", "loop"]);

/** Flags whose value may start with `--` (a checkpoint body can begin with a Markdown rule). */
const FREE_TEXT_FLAGS = new Set(["body"]);

export function parseArgs(argv: string[]): Args {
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
        // `--project --json` means a missing value, not a project named "--json"
        if (value === undefined || (value.startsWith("--") && !FREE_TEXT_FLAGS.has(name))) throw new Error(`--${name} needs a value.`);
        flags[name] = value;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

export function str(flag: string | true | undefined): string | undefined {
  return typeof flag === "string" ? flag : undefined;
}
