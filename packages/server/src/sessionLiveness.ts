/**
 * Notices Claude sessions whose process is gone without a `SessionEnd`.
 *
 * The live agent list only drops a session when its `SessionEnd` hook arrives.
 * A terminal window closed with the ×, a `kill -9`, a crash or a Mac that slept
 * through the exit never sends one, so those sessions stay "idle" forever and
 * the phone's list fills with them.
 *
 * The hook script now sends its parent pid (`$PPID`, no extra process) and
 * hostname as headers. That pid is resolved to the Claude process once per
 * session: usually it already is Claude, otherwise one or two `ps` hops past a
 * wrapping shell. After that, checking a session costs one `kill(pid, 0)`
 * syscall — no child process, no file read.
 *
 * Built to fail towards "alive":
 * - a pid from another host (SSH executors, tunnels) is never tracked;
 * - a pid that does not resolve to a Claude-looking process is never tracked,
 *   so a short-lived wrapper can never be mistaken for the session;
 * - `EPERM` and anything but `ESRCH` count as alive;
 * - a session nobody tracked is never reported dead.
 * A reused pid can only make a dead session look alive, never the reverse.
 */
import { execFile } from 'node:child_process';
import { hostname as osHostname } from 'node:os';

export interface ProcessInfo {
  ppid: number;
  /** Command name as `ps -o comm=` prints it (may be a full path). */
  comm: string;
}

export interface LivenessDeps {
  /** Parent pid and command name of a process, or null when it is gone. */
  inspect: (pid: number) => Promise<ProcessInfo | null>;
  /** Whether a process exists. Must never throw. */
  isAlive: (pid: number) => boolean;
  /** This machine's hostname, as bash's $HOSTNAME reports it. */
  hostname: string;
}

/** The slice of an agent the sweep needs. */
export interface LivenessAgent {
  sessionId: string;
  parentId: string | null;
  state: string;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh']);
/** Shell hops tolerated between the hook and Claude. */
const MAX_HOPS = 3;
/** Failed resolutions before a session is left untracked for good. */
const MAX_FAILURES = 3;
/** Raw-pid cache bound; cleared wholesale when exceeded. */
const MAX_RAW_CACHE = 512;

function baseName(comm: string): string {
  const name = comm.trim().split('/').pop() ?? '';
  // Login shells show as `-zsh`.
  return name.replace(/^-/, '');
}

/** Claude Code runs as `claude` (native), `node`/`bun` (npm) or a version-named binary. */
export function looksLikeClaude(comm: string): boolean {
  const name = baseName(comm);
  return /claude/i.test(name) || name === 'node' || name === 'bun' || /^\d+\.\d+\.\d+/.test(name);
}

export function parsePid(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return undefined;
  const pid = Number(value);
  return pid > 1 ? pid : undefined;
}

export class SessionLiveness {
  /** Session id → Claude pid. */
  private readonly pids = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  /** Hook parent pid → Claude pid, for the common case where they are the same process. */
  private readonly rawToClaude = new Map<number, number>();

  constructor(private readonly deps: LivenessDeps) {}

  /**
   * Record which process sent a session's hook. Cheap on every event: it only
   * does work when the session has no live pid yet. Resolves once the lookup
   * (if any) is done, so a caller can hold the hook's reply until then — the
   * wrapping shell, if there is one, is only alive while the hook is.
   */
  async note(sessionId: string, hookParentPid: number | undefined, host: string | undefined): Promise<void> {
    if (!hookParentPid || !host || host !== this.deps.hostname) return;

    const known = this.pids.get(sessionId);
    if (known !== undefined && this.deps.isAlive(known)) return;

    const cached = this.rawToClaude.get(hookParentPid);
    if (cached !== undefined && this.deps.isAlive(cached)) {
      this.pids.set(sessionId, cached);
      return;
    }

    if (this.inFlight.has(sessionId)) return;
    if ((this.failures.get(sessionId) ?? 0) >= MAX_FAILURES) return;

    this.inFlight.add(sessionId);
    try {
      const resolved = await this.resolve(hookParentPid);
      if (resolved) {
        this.pids.set(sessionId, resolved.pid);
        this.failures.delete(sessionId);
        if (resolved.hops === 0) {
          if (this.rawToClaude.size >= MAX_RAW_CACHE) this.rawToClaude.clear();
          this.rawToClaude.set(hookParentPid, resolved.pid);
        }
      } else {
        this.failures.set(sessionId, (this.failures.get(sessionId) ?? 0) + 1);
      }
    } catch {
      this.failures.set(sessionId, (this.failures.get(sessionId) ?? 0) + 1);
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  private async resolve(start: number): Promise<{ pid: number; hops: number } | null> {
    let pid = start;
    for (let hops = 0; hops <= MAX_HOPS; hops++) {
      if (pid <= 1) return null;
      const info = await this.deps.inspect(pid);
      if (!info) return null;
      const name = baseName(info.comm);
      if (SHELLS.has(name)) {
        pid = info.ppid;
        continue;
      }
      return looksLikeClaude(info.comm) ? { pid, hops } : null;
    }
    return null;
  }

  /** Stop tracking a session (it ended normally, or was removed). */
  forget(sessionId: string): void {
    this.pids.delete(sessionId);
    this.failures.delete(sessionId);
  }

  /** Number of sessions with a known pid; for tests and diagnostics. */
  get trackedCount(): number {
    return this.pids.size;
  }

  /**
   * Sessions whose Claude process is gone, plus their subagents. Also drops
   * bookkeeping for sessions no longer in the list, so memory stays bounded by
   * the live list itself.
   */
  findDead(agents: readonly LivenessAgent[]): string[] {
    const present = new Set(agents.map((a) => a.sessionId));
    for (const id of this.pids.keys()) if (!present.has(id)) this.pids.delete(id);
    for (const id of this.failures.keys()) if (!present.has(id)) this.failures.delete(id);

    const settled = (state: string) => state === 'despawning' || state === 'removed';
    const deadRoots = new Set<string>();
    for (const agent of agents) {
      if (agent.parentId !== null || settled(agent.state)) continue;
      const pid = this.pids.get(agent.sessionId);
      if (pid !== undefined && !this.deps.isAlive(pid)) deadRoots.add(agent.sessionId);
    }
    if (deadRoots.size === 0) return [];

    const dead = [...deadRoots];
    for (const agent of agents) {
      if (agent.parentId !== null && deadRoots.has(agent.parentId) && !settled(agent.state)) {
        dead.push(agent.sessionId);
      }
    }
    for (const id of deadRoots) this.forget(id);
    return dead;
  }
}

/** `kill(pid, 0)`: only ESRCH means gone. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** One `ps` call with a short timeout. Null when the process is gone or ps failed. */
export function inspectProcess(pid: number): Promise<ProcessInfo | null> {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { timeout: 1000 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = String(stdout).trim().match(/^(\d+)\s+(.+)$/);
      resolve(m ? { ppid: Number(m[1]), comm: m[2]! } : null);
    });
  });
}

/** The real dependencies. Windows has no `ps`, so tracking is off there. */
export function createSessionLiveness(): SessionLiveness | null {
  if (process.platform === 'win32') return null;
  return new SessionLiveness({ inspect: inspectProcess, isAlive: processExists, hostname: osHostname() });
}
