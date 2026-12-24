import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useWebSocket } from '../views/dashboard/hooks/useWebSocket.js';

/** A socket that, like one on a dead network path, never reports its own end. */
class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor() { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 2; }
  open() { this.readyState = 1; this.onopen?.(); }
  heartbeat() { this.onmessage?.({ data: JSON.stringify({ type: 'system:heartbeat', timestamp: 0 }) }); }
}

const sockets = FakeSocket.instances;
const wake = () => act(() => { document.dispatchEvent(new Event('visibilitychange')); });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  sockets.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start() {
  const hook = renderHook(() => useWebSocket('ws://localhost/ws'));
  act(() => sockets[0]!.open());
  return hook;
}

describe('useWebSocket recovery', () => {
  it('replaces a socket that died while the page was away', () => {
    const { result } = start();
    wake();
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: 'ping' })]);
    advance(5_000);
    expect(result.current.connected).toBe(false);
    expect(sockets).toHaveLength(2);
    act(() => sockets[1]!.open());
    expect(result.current.connected).toBe(true);
  });

  it('keeps a socket that answers', () => {
    const { result } = start();
    wake();
    act(() => sockets[0]!.heartbeat());
    advance(5_000);
    expect(sockets).toHaveLength(1);
    expect(result.current.connected).toBe(true);
  });

  it('reconnects at once on return instead of waiting out the retry delay', () => {
    start();
    act(() => { sockets[0]!.readyState = 3; sockets[0]!.onclose?.(); });
    expect(sockets).toHaveLength(1);
    wake();
    expect(sockets).toHaveLength(2);
    advance(2_000);
    expect(sockets).toHaveLength(2);
  });

  it('notices silence without any page event', () => {
    start();
    advance(60_000);
    expect(sockets.length).toBeGreaterThan(1);
  });

  it('retries a handshake that hangs', () => {
    renderHook(() => useWebSocket('ws://localhost/ws'));
    advance(8_000);
    expect(sockets).toHaveLength(2);
  });

  it('does not reconnect after unmount', () => {
    const { unmount } = start();
    unmount();
    wake();
    advance(60_000);
    expect(sockets).toHaveLength(1);
  });
});
