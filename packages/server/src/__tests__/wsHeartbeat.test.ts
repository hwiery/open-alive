import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import WebSocket from 'ws';
import { WSBroadcaster } from '../wsServer.js';

describe('WSBroadcaster heartbeat', () => {
  it('drops a client that stopped answering and keeps one that answers', async () => {
    const onClientDisconnect = vi.fn();
    const broadcaster = new WSBroadcaster({
      getSnapshot: () => ({ agents: [], recentEvents: [], completedSessions: [], stats: null, resumableSessions: [] }),
      heartbeatMs: 100,
      onClientDisconnect,
    });
    const server = createServer();
    server.on('upgrade', (req, socket, head) => broadcaster.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
    const healthy = new WebSocket(url);
    const silent = new WebSocket(url, { autoPong: false });
    try {
      await Promise.all([healthy, silent].map((ws) => new Promise((resolve) => ws.once('open', resolve))));
      await vi.waitFor(() => expect(onClientDisconnect).toHaveBeenCalledTimes(1), { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(broadcaster.getClientCount()).toBe(1);
      expect(healthy.readyState).toBe(WebSocket.OPEN);
    } finally {
      healthy.terminate();
      silent.terminate();
      broadcaster.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
