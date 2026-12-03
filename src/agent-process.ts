/**
 * Finds the agent's own process (e.g. claude.exe) among a hook's ancestors, so
 * that sync can tell a session that is idle (alive, waiting for the person)
 * from one whose agent is gone (closed window, crash) on this machine.
 */
import { execFileSync } from "node:child_process";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
}

const AGENT_NAMES = /^(claude|codex|cursor-agent)(\.exe)?$/i;

export function listProcesses(): ProcessInfo[] {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)\" }"],
        { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: ["ignore", "pipe", "ignore"] },
      );
      return parse(out);
    }
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return out
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3].split("/").pop()! }));
  } catch {
    return [];
  }
}

function parse(out: string): ProcessInfo[] {
  return out
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((p) => p.length === 3 && p[0])
    .map(([pid, ppid, name]) => ({ pid: Number(pid), ppid: Number(ppid), name }));
}

/** Nearest ancestor of `start` whose name is a known agent. */
export function findAgentPid(processes: ProcessInfo[], start = process.pid): number | undefined {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  let current = byPid.get(start);
  for (let depth = 0; current && depth < 20; depth++) {
    if (current.pid !== start && AGENT_NAMES.test(current.name)) return current.pid;
    if (current.ppid === current.pid) break;
    current = byPid.get(current.ppid);
  }
  return undefined;
}

/** True if the pid is still an agent process (guards against pid reuse). */
export function agentAlive(processes: ProcessInfo[], pid: number): boolean {
  const p = processes.find((x) => x.pid === pid);
  return !!p && AGENT_NAMES.test(p.name);
}
