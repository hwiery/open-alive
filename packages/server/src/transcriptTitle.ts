/**
 * Claude's own title for a session, read from its transcript.
 *
 * Claude Code names every conversation (`ai-title`, or `custom-title` after a
 * /rename) and shows it in the terminal's status line. The session list used to
 * ignore it and fall back to "새 세션 · 14:02" for most sessions, so on a phone a
 * dozen rows looked identical and the one you tapped was rarely the one you
 * meant. This reads that title so the list says what the PC says.
 *
 * Cheap by construction — the list is polled every few seconds:
 * - only the last 128 KB of a transcript is read (Claude re-writes the title
 *   entry throughout a session, so the latest one is always near the end);
 * - a file is re-read only when its size or mtime changed (one `stat` otherwise);
 * - transcripts are found through one index of every `<id>.jsonl`, rebuilt at
 *   most every few minutes and only when an unknown id is asked for.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TAIL_BYTES = 128 * 1024;
const MISS_RETRY_MS = 5 * 60_000;
const ROOTS_TTL_MS = 60_000;
const MAX_ENTRIES = 5000;

/** The newest title in a chunk of JSONL: a /rename beats Claude's generated one. */
export function titleFromJsonl(text: string): string | undefined {
  let custom: string | undefined;
  let ai: string | undefined;
  for (const line of text.split('\n')) {
    // Cheap pre-filter: almost every line is a message, not a title.
    if (!line.includes('-title"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; customTitle?: unknown; aiTitle?: unknown };
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') custom = entry.customTitle;
      else if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') ai = entry.aiTitle;
    } catch {
      // the chunk's first line is usually cut mid-way
    }
  }
  const title = (custom ?? ai)?.trim();
  return title ? title : undefined;
}

interface FileState {
  size: number;
  mtimeMs: number;
  title: string | undefined;
}

export interface TranscriptTitleDeps {
  /** Directories that hold `<project>/<sessionId>.jsonl`. */
  projectRoots: () => string[];
  now?: () => number;
}

export class TranscriptTitles {
  /** Session id → transcript path, from the last directory scan. */
  private readonly index = new Map<string, string>();
  private indexedAt = -Infinity;
  private readonly files = new Map<string, FileState>();
  private readonly now: () => number;

  constructor(private readonly deps: TranscriptTitleDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Claude's title for a session, or undefined when there is none (yet). Never throws. */
  get(providerSessionId: string, knownPath?: string): string | undefined {
    try {
      const path = this.locate(providerSessionId, knownPath);
      return path ? this.read(path) : undefined;
    } catch {
      return undefined;
    }
  }

  private locate(id: string, knownPath?: string): string | undefined {
    if (knownPath) return knownPath;
    const found = this.index.get(id);
    if (found) return found;
    // Unknown id: rebuild the index, at most once per MISS_RETRY_MS. One
    // directory listing per project folder, instead of a lookup per session.
    if (this.now() - this.indexedAt < MISS_RETRY_MS) return undefined;
    this.indexedAt = this.now();
    this.index.clear();
    for (const root of this.deps.projectRoots()) {
      let dirs: string[];
      try {
        dirs = readdirSync(root);
      } catch {
        continue;
      }
      for (const dir of dirs) {
        let files: string[];
        try {
          files = readdirSync(join(root, dir));
        } catch {
          continue;
        }
        for (const file of files) {
          if (file.endsWith('.jsonl')) this.index.set(file.slice(0, -6), join(root, dir, file));
        }
      }
    }
    return this.index.get(id);
  }

  private read(path: string): string | undefined {
    let st;
    try {
      st = statSync(path);
    } catch {
      return undefined;
    }
    const prev = this.files.get(path);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev.title;

    const length = Math.min(TAIL_BYTES, st.size);
    const buf = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buf, 0, length, st.size - length);
    } finally {
      closeSync(fd);
    }
    // Keep the last known title if this tail happens not to repeat it.
    const title = titleFromJsonl(buf.toString('utf8')) ?? prev?.title;
    this.bound(this.files);
    this.files.set(path, { size: st.size, mtimeMs: st.mtimeMs, title });
    return title;
  }

  private bound(map: Map<string, unknown>): void {
    if (map.size >= MAX_ENTRIES) map.clear();
  }
}

/**
 * `~/.claude/projects`, every `~/.claude-<account>/projects` (account rotation)
 * and `$CLAUDE_CONFIG_DIR/projects`. Re-listed at most once a minute.
 */
export function claudeProjectRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): () => string[] {
  let cached: string[] = [];
  let at = -Infinity;
  return () => {
    const now = Date.now();
    if (now - at < ROOTS_TTL_MS) return cached;
    at = now;
    const dirs = new Set<string>();
    if (env.CLAUDE_CONFIG_DIR?.trim()) dirs.add(env.CLAUDE_CONFIG_DIR.trim());
    try {
      for (const name of readdirSync(home)) {
        if (name === '.claude' || name.startsWith('.claude-')) dirs.add(join(home, name));
      }
    } catch {
      // unreadable home: no roots
    }
    cached = [...dirs].map((d) => join(d, 'projects')).filter((p) => existsSync(p));
    return cached;
  };
}
