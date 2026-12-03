import { describe, it, expect } from 'vitest';
import { HIDDEN_SESSIONS_KEY, MAX_HIDDEN, hide, isHidden, loadHidden, pruneHidden, saveHidden, unhide } from '../hiddenSessions.ts';

const s = (sessionId: string, lastActivityAt: number) => ({ sessionId, lastActivityAt });

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => { data[k] = v; },
  };
}

describe('hiddenSessions', () => {
  it('hides a session until it moves again', () => {
    const hidden = hide({}, [s('a', 100)]);
    expect(isHidden(hidden, s('a', 100))).toBe(true);
    expect(isHidden(hidden, s('a', 101))).toBe(false);
    expect(isHidden(hidden, s('b', 100))).toBe(false);
  });

  it('unhides', () => {
    expect(isHidden(unhide(hide({}, [s('a', 1)]), ['a']), s('a', 1))).toBe(false);
  });

  it('prunes entries whose session left the list or moved, and keeps the same object when nothing changed', () => {
    const hidden = hide({}, [s('a', 1), s('b', 1), s('c', 1)]);
    const pruned = pruneHidden(hidden, [s('a', 1), s('b', 5)]);
    expect(pruned).toEqual({ a: 1 });
    expect(pruneHidden(pruned, [s('a', 1)])).toBe(pruned);
  });

  it('caps the number of remembered entries, dropping the oldest', () => {
    const many = Array.from({ length: MAX_HIDDEN + 10 }, (_, i) => s(`x${i}`, i));
    const hidden = hide({}, many);
    expect(Object.keys(hidden)).toHaveLength(MAX_HIDDEN);
    expect(hidden.x0).toBeUndefined();
  });

  it('round-trips through storage and survives garbage or a throwing storage', () => {
    const storage = memoryStorage();
    saveHidden(storage, { a: 3 });
    expect(loadHidden(storage)).toEqual({ a: 3 });
    expect(loadHidden(memoryStorage({ [HIDDEN_SESSIONS_KEY]: 'not json' }))).toEqual({});
    expect(loadHidden(memoryStorage({ [HIDDEN_SESSIONS_KEY]: '{"a":"x","b":2}' }))).toEqual({ b: 2 });
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadHidden(broken)).toEqual({});
    expect(() => saveHidden(broken, { a: 1 })).not.toThrow();
  });
});
