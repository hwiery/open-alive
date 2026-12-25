import '@testing-library/jest-dom/vitest';
import '@open-alive/i18n';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { WSClientMessage, WSServerMessage } from '@open-alive/core';
import type { RawMessageSubscribe } from '../../App.tsx';
import { MobileSessions } from '../MobileSessions.tsx';

vi.mock('../MobileXterm.tsx', () => ({ MobileXterm: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TREE = {
  locations: [{ workspaces: [{
    workspace: { rootPath: '/work/app', displayName: 'app' },
    sessions: [{ sessionId: 's1', providerSessionId: 'p1', title: 'Fix login', state: 'ready', lastActiveAt: 1 }],
  }] }],
};

/** `terminal` answers the lookup of the session's pty. */
function stubFetch(terminal: () => unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/terminal')) return new Response(JSON.stringify(terminal()), { status: 200 });
    if (String(url).includes('workspace-tree')) return new Response(JSON.stringify(TREE), { status: 200 });
    return new Response('{}', { status: 200 });
  }));
}

function view(connected: boolean, send = vi.fn()) {
  return <MobileSessions subscribeRaw={() => () => {}} connected={connected} send={send} terminalLevel="shell" projects={[]} />;
}

describe('MobileSessions across a dropped connection', () => {
  it('attaches the open terminal again when the socket comes back', async () => {
    stubFetch(() => ({ available: true, live: true, tabId: 'tab-1' }));
    const send = vi.fn();
    const { rerender } = render(view(true, send));
    fireEvent.click(await screen.findByText('Fix login'));
    const attach = { type: 'terminal:attach', tabId: 'tab-1' };
    await waitFor(() => expect(send).toHaveBeenCalledWith(attach));
    send.mockClear();

    rerender(view(false, send));
    expect(screen.getByRole('status')).toHaveTextContent(/다시 연결|Reconnecting/);
    expect(send).not.toHaveBeenCalled();
    rerender(view(true, send));
    expect(send.mock.calls).toEqual([[attach]]);
  });

  it('shows a screen the server replays before the next render', async () => {
    stubFetch(() => ({ available: true, live: true, tabId: 'tab-1' }));
    const handlers = new Set<(msg: WSServerMessage) => void>();
    const send = vi.fn((msg: WSClientMessage) => {
      if (msg.type !== 'terminal:attach') return;
      for (const h of handlers) h({ type: 'terminal:restore', tabId: msg.tabId, data: 'hello' });
    });
    const subscribe: RawMessageSubscribe = (h) => {
      handlers.add(h);
      return () => { handlers.delete(h); };
    };
    render(<MobileSessions subscribeRaw={subscribe} connected send={send} terminalLevel="shell" projects={[]} />);
    fireEvent.click(await screen.findByText('Fix login'));
    await waitFor(() => expect(send).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/연결 중|Attaching/)).not.toBeInTheDocument());
    // Refresh asks for the same replay again, into a new feed.
    fireEvent.click(screen.getByRole('button', { name: /다시 연결|Reattach/ }));
    expect(send).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText(/연결 중|Attaching/)).not.toBeInTheDocument());
  });

  it('keeps typed text while offline instead of dropping it', async () => {
    stubFetch(() => ({ available: true, live: true, tabId: 'tab-1' }));
    const send = vi.fn();
    const { rerender } = render(view(true, send));
    fireEvent.click(await screen.findByText('Fix login'));
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: 'yes' } });
    rerender(view(false, send));
    send.mockClear();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    expect(box).toHaveValue('yes');
  });

  it('retries a lookup that never reached the server, without calling the session ended', async () => {
    let calls = 0;
    stubFetch(() => {
      calls += 1;
      if (calls === 1) throw new TypeError('Load failed');
      return { available: true, live: true, tabId: 'tab-1' };
    });
    const send = vi.fn();
    render(view(true, send));
    fireEvent.click(await screen.findByText('Fix login'));
    await waitFor(() => expect(calls).toBe(1));
    expect(screen.queryByText(/종료되었습니다|has exited/)).not.toBeInTheDocument();
    await waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'terminal:attach', tabId: 'tab-1' }), { timeout: 5000 });
  });

  it('says a session started outside open-alive has no screen here, not that it exited', async () => {
    stubFetch(() => ({ available: false, live: false, reason: 'not-spawned-by-alive' }));
    render(view(true));
    fireEvent.click(await screen.findByText('Fix login'));
    expect(await screen.findByText(/open-alive 밖|outside open-alive/)).toBeInTheDocument();
    expect(screen.queryByText(/이 터미널은 종료|This terminal has exited/)).not.toBeInTheDocument();
  });
});
