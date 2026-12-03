import { describe, it, expect, vi } from 'vitest';
import { SessionLiveness, looksLikeClaude, parsePid, processExists, type ProcessInfo } from '../sessionLiveness.js';

const HOST = 'test-host';

/** A fake process table: pid → {ppid, comm}; `alive` decides kill(pid, 0). */
function setup(table: Record<number, ProcessInfo>, alive = new Set(Object.keys(table).map(Number))) {
  const inspect = vi.fn(async (pid: number) => table[pid] ?? null);
  const liveness = new SessionLiveness({ inspect, isAlive: (pid) => alive.has(pid), hostname: HOST });
  return { liveness, inspect, alive };
}

const root = (sessionId: string, state = 'idle') => ({ sessionId, parentId: null, state });

describe('SessionLiveness', () => {
  it('tracks a hook whose parent is Claude itself and reports it dead once the process is gone', async () => {
    const { liveness, alive } = setup({ 100: { ppid: 1, comm: 'claude' } });
    await liveness.note('s1', 100, HOST);
    expect(liveness.findDead([root('s1')])).toEqual([]);

    alive.delete(100);
    expect(liveness.findDead([root('s1')])).toEqual(['s1']);
    // Forgotten after being reported: a second sweep does not repeat it.
    expect(liveness.findDead([root('s1')])).toEqual([]);
  });

  it('walks past a wrapping shell to Claude', async () => {
    const { liveness, alive } = setup({
      200: { ppid: 100, comm: '/bin/sh' },
      100: { ppid: 1, comm: '/Users/u/.local/share/claude/versions/2.1.0' },
    });
    await liveness.note('s1', 200, HOST);
    alive.delete(200); // the hook's shell exits — the session must not look dead
    expect(liveness.findDead([root('s1')])).toEqual([]);
    alive.delete(100);
    expect(liveness.findDead([root('s1')])).toEqual(['s1']);
  });

  it('never tracks a pid from another host', async () => {
    const { liveness, inspect } = setup({ 100: { ppid: 1, comm: 'claude' } }, new Set());
    await liveness.note('s1', 100, 'remote-box');
    await liveness.note('s1', 100, undefined);
    expect(inspect).not.toHaveBeenCalled();
    expect(liveness.findDead([root('s1')])).toEqual([]);
  });

  it('never tracks a process that does not look like Claude (a short-lived wrapper)', async () => {
    const { liveness, alive } = setup({ 300: { ppid: 1, comm: 'timeout' } });
    await liveness.note('s1', 300, HOST);
    alive.delete(300);
    expect(liveness.findDead([root('s1')])).toEqual([]);
    expect(liveness.trackedCount).toBe(0);
  });

  it('does not run ps again once the session has a live pid', async () => {
    const { liveness, inspect } = setup({ 100: { ppid: 1, comm: 'claude' } });
    await liveness.note('s1', 100, HOST);
    await liveness.note('s1', 100, HOST);
    await liveness.note('s1', 100, HOST);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it('reuses a resolved pid for another session from the same process without ps', async () => {
    const { liveness, inspect } = setup({ 100: { ppid: 1, comm: 'claude' } });
    await liveness.note('s1', 100, HOST);
    await liveness.note('s2', 100, HOST); // e.g. /clear started a new session id
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(liveness.trackedCount).toBe(2);
  });

  it('re-resolves when a session moves to a new process (resume elsewhere)', async () => {
    const { liveness, alive } = setup({
      100: { ppid: 1, comm: 'claude' },
      101: { ppid: 1, comm: 'claude' },
    });
    await liveness.note('s1', 100, HOST);
    alive.delete(100);
    await liveness.note('s1', 101, HOST);
    expect(liveness.findDead([root('s1')])).toEqual([]);
  });

  it('gives up after repeated failures instead of running ps on every event', async () => {
    const { liveness, inspect } = setup({});
    for (let i = 0; i < 10; i++) await liveness.note('s1', 500 + i, HOST);
    expect(inspect).toHaveBeenCalledTimes(3);
  });

  it('reports the subagents of a dead session, and skips sessions already ending', async () => {
    const { liveness, alive } = setup({ 100: { ppid: 1, comm: 'claude' }, 101: { ppid: 1, comm: 'claude' } });
    await liveness.note('s1', 100, HOST);
    await liveness.note('s2', 101, HOST);
    alive.clear();
    const dead = liveness.findDead([
      root('s1'),
      { sessionId: 'sub1', parentId: 's1', state: 'active' },
      root('s2', 'despawning'),
    ]);
    expect(dead).toEqual(['s1', 'sub1']);
  });

  it('never reports an untracked session and drops bookkeeping for sessions that left the list', async () => {
    const { liveness } = setup({ 100: { ppid: 1, comm: 'claude' } }, new Set());
    expect(liveness.findDead([root('unknown')])).toEqual([]);
    await liveness.note('s1', 100, HOST);
    liveness.findDead([]);
    expect(liveness.trackedCount).toBe(0);
  });
});

describe('helpers', () => {
  it('looksLikeClaude', () => {
    expect(looksLikeClaude('claude')).toBe(true);
    expect(looksLikeClaude('/usr/local/bin/node')).toBe(true);
    expect(looksLikeClaude('2.1.3')).toBe(true);
    expect(looksLikeClaude('timeout')).toBe(false);
    expect(looksLikeClaude('curl')).toBe(false);
  });

  it('parsePid accepts only plain positive integers above 1', () => {
    expect(parsePid('1234')).toBe(1234);
    expect(parsePid('1')).toBeUndefined();
    expect(parsePid('12a')).toBeUndefined();
    expect(parsePid(undefined)).toBeUndefined();
    expect(parsePid(['1234'])).toBeUndefined();
  });

  it('processExists sees this process and not an impossible pid', () => {
    expect(processExists(process.pid)).toBe(true);
    expect(processExists(999_999_999)).toBe(false);
  });
});
