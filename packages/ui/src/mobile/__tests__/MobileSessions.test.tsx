import '@testing-library/jest-dom/vitest';
import '@open-alive/i18n';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { WSClientMessage, WSServerMessage } from '@open-alive/core';
import type { RawMessageSubscribe } from '../../App.tsx';
import type { PaneFit } from '../MobileXterm.tsx';
import { MobileSessions } from '../MobileSessions.tsx';

// jsdom lays nothing out; the stub hands the pane's callbacks to the test.
const pane = vi.hoisted(() => ({ props: {} as { onFit?: (fit: PaneFit) => void; onUse?: () => void } }));
vi.mock('../MobileXterm.tsx', () => ({
  MIN_FIT_COLS: 60,
  MobileXterm: (props: typeof pane.props) => { pane.props = props; return null; },
}));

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

describe('MobileSessions terminal size', () => {
  const FIT = { cols: 106, rows: 50, frame: '834x900@13' };

  async function openTerminal(terminalLevel: 'watch' | 'shell') {
    stubFetch(() => ({ available: true, live: true, tabId: 'tab-1' }));
    let emit: (msg: WSServerMessage) => void = () => {};
    const send = vi.fn();
    const subscribe: RawMessageSubscribe = (h) => { emit = h; return () => {}; };
    render(<MobileSessions subscribeRaw={subscribe} connected send={send} terminalLevel={terminalLevel} projects={[]} />);
    fireEvent.click(await screen.findByText('Fix login'));
    await waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'terminal:attach', tabId: 'tab-1' }));
    const size = (cols: number, rows: number) => emit({ type: 'terminal:size', tabId: 'tab-1', cols, rows });
    const resizes = () => send.mock.calls.map(([m]) => m as WSClientMessage).filter((m) => m.type === 'terminal:resize');
    return { size, resizes };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('sizes the pty to the pane on open and on rotation', async () => {
    const { size, resizes } = await openTerminal('shell');
    size(80, 24);
    pane.props.onFit!(FIT);
    await settle();
    expect(resizes()).toEqual([{ type: 'terminal:resize', tabId: 'tab-1', cols: 106, rows: 50 }]);
    pane.props.onFit!({ cols: 153, rows: 30, frame: '1194x540@13' });
    await settle();
    expect(resizes().at(-1)).toMatchObject({ cols: 153, rows: 30 });
  });

  it('leaves a size another device took until this one is used again', async () => {
    const { size, resizes } = await openTerminal('shell');
    size(80, 24);
    pane.props.onFit!(FIT);
    await settle();
    size(60, 40);
    pane.props.onFit!({ ...FIT, rows: 49 }); // re-measured at the other grid's font
    await settle();
    expect(resizes()).toHaveLength(1);
    pane.props.onUse!();
    expect(resizes()).toHaveLength(2);
    pane.props.onUse!();
    expect(resizes()).toHaveLength(2);
  });

  it('never resizes from a watch-only device', async () => {
    const { size, resizes } = await openTerminal('watch');
    size(80, 24);
    pane.props.onFit!(FIT);
    pane.props.onUse!();
    await settle();
    expect(resizes()).toEqual([]);
  });
});
