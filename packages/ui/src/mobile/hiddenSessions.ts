type PrefStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * Sessions this phone chose not to list. Kept on the phone only: hiding never
 * touches the PC, the session's process or the desktop dashboard, so it cannot
 * stop or lose anything.
 *
 * Each entry remembers the session's `lastActivityAt` at the moment it was
 * hidden (the PC's clock, not the phone's). A session that moves again after
 * that comes back by itself, so hiding a session you later resume costs
 * nothing.
 */
export type HiddenSessions = Readonly<Record<string, number>>;

export const HIDDEN_SESSIONS_KEY = 'open-alive:mobile-hidden-sessions';
/** Upper bound on remembered entries; the oldest are dropped first. */
export const MAX_HIDDEN = 500;

export function loadHidden(storage: PrefStorage | undefined): HiddenSessions {
  try {
    const raw = storage?.getItem(HIDDEN_SESSIONS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed)) if (typeof at === 'number' && Number.isFinite(at)) out[id] = at;
    return out;
  } catch {
    return {};
  }
}

export function saveHidden(storage: PrefStorage | undefined, hidden: HiddenSessions): void {
  try {
    storage?.setItem(HIDDEN_SESSIONS_KEY, JSON.stringify(hidden));
  } catch {
    // storage disabled or full: hiding lasts until the page reloads
  }
}

export function isHidden(hidden: HiddenSessions, session: { sessionId: string; lastActivityAt: number }): boolean {
  const at = hidden[session.sessionId];
  return at !== undefined && session.lastActivityAt <= at;
}

export function hide(hidden: HiddenSessions, sessions: ReadonlyArray<{ sessionId: string; lastActivityAt: number }>): HiddenSessions {
  const next: Record<string, number> = { ...hidden };
  for (const s of sessions) next[s.sessionId] = s.lastActivityAt;
  return capHidden(next);
}

export function unhide(hidden: HiddenSessions, ids: readonly string[]): HiddenSessions {
  const next: Record<string, number> = { ...hidden };
  for (const id of ids) delete next[id];
  return next;
}

/**
 * Drop entries that no longer hide anything: the session left the list, or it
 * moved again. Only call with a list that actually loaded — pruning against an
 * empty list from a failed fetch would forget everything.
 */
export function pruneHidden(
  hidden: HiddenSessions,
  sessions: ReadonlyArray<{ sessionId: string; lastActivityAt: number }>,
): HiddenSessions {
  const next: Record<string, number> = {};
  let changed = false;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  for (const [id, at] of Object.entries(hidden)) {
    const s = byId.get(id);
    if (s && s.lastActivityAt <= at) next[id] = at;
    else changed = true;
  }
  return changed ? next : hidden;
}

function capHidden(hidden: Record<string, number>): HiddenSessions {
  const entries = Object.entries(hidden);
  if (entries.length <= MAX_HIDDEN) return hidden;
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, MAX_HIDDEN));
}
