import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeAccountsUsage, WSClientMessage, WSServerMessage } from '@open-alive/core';
import type { RawMessageSubscribe } from '../App.tsx';
import { MobileSessionList, type MobileSession } from './MobileSessionList.tsx';
import { MobileTerminal } from './MobileTerminal.tsx';
import { MIN_FIT_COLS, type PaneFit } from './MobileXterm.tsx';
import { MobileSpawnPicker, type MobileSpawnRequest } from './MobileSpawnPicker.tsx';
import { phoneSpawnMessage } from './phoneSpawn.ts';
import { useLocalModel } from '../hooks/useLaunchOptions.ts';
import { generateFallbackUuid } from '../views/chat/tabId.ts';
import { loadRecentFolders, pushRecentFolder } from '../views/chat/recentFolders.ts';
import { splitSessions } from './sessionStatus.ts';
import { createTermFeed, type TermFeed } from './termFeed.ts';
import { projectName } from '../views/tickets/ticketDisplay.ts';
import type { MobileProject } from './types.ts';
import type { RemoteTerminalLevel } from './capabilities.ts';
import type { LiveSessions } from './sessionStatus.ts';
import { primaryButton, actionBar } from './styles.ts';
import { useTranslation } from 'react-i18next';

const API_BASE = `${window.location.protocol}//${window.location.hostname}:${window.location.port || '3141'}`;

/** How often the session list is refetched. */
const POLL_MS = 4000;
/** Retry delay when the terminal lookup could not reach the server. */
const LOOKUP_RETRY_MS = 2000;
/** Why there is no running terminal to show; each reads differently to the user. */
type Ended = 'exited' | 'external' | 'dormant' | 'failed';
const ENDED_NOTE: Record<Ended, string> = {
  exited: 'mobile.terminalGone',
  external: 'mobile.terminalExternal',
  dormant: 'mobile.terminalDormant',
  failed: 'mobile.terminalLookupFailed',
};
/** Settle time before a new pane size is sent to the pty. */
const CLAIM_DELAY_MS = 200;

export interface MobileSessionsProps {
  subscribeRaw: RawMessageSubscribe;
  /** Socket state. Coming back up reattaches the open terminal. */
  connected?: boolean;
  send: (msg: WSClientMessage) => void;
  terminalLevel: RemoteTerminalLevel;
  /** Where a phone-started shell may run; only used at the `shell` level. */
  projects: MobileProject[];
  /** The PC's live sessions, so the phone calls running what the PC sidebar does. */
  live?: LiveSessions;
  /** Claude account rotation (from the usage snapshot); absent = off. */
  claudeAccounts?: ClaudeAccountsUsage;
}

interface TreeSession {
  sessionId: string;
  providerSessionId?: string;
  currentTool?: string;
  title?: string;
  state?: string;
  pendingApprovals?: number;
  lastActiveAt?: number;
}

interface TreeWorkspace {
  workspace?: { rootPath?: string; displayName?: string };
  sessions?: TreeSession[];
}

interface Tree {
  locations?: Array<{ workspaces?: TreeWorkspace[] }>;
}

/** UUID without a secure context: a phone on plain http over the LAN has no `crypto.randomUUID`. */
function uuid(): string {
  return (typeof crypto !== 'undefined' && crypto.randomUUID?.()) || generateFallbackUuid();
}

/** Flatten locations → workspaces → sessions, carrying the workspace path down. */
export function flattenTree(tree: Tree): MobileSession[] {
  const out: MobileSession[] = [];
  for (const location of tree.locations ?? []) {
    for (const workspace of location.workspaces ?? []) {
      const cwd = workspace.workspace?.rootPath ?? '';
      const name = workspace.workspace?.displayName;
      for (const session of workspace.sessions ?? []) {
        out.push({
          sessionId: session.sessionId,
          providerSessionId: session.providerSessionId ?? session.sessionId,
          displayName: session.title ?? '',
          state: session.state ?? 'unknown',
          cwd,
          lastActivityAt: session.lastActiveAt ?? 0,
          needsApproval: (session.pendingApprovals ?? 0) > 0,
          ...(typeof session.currentTool === 'string' ? { currentTool: session.currentTool } : {}),
          ...(name ? { projectName: name } : {}),
        });
      }
    }
  }
  return out;
}

/**
 * The sessions half of the phone app: what is running on this machine, and its
 * terminal.
 *
 * Tapping a session opens the pty directly. The structured conversation was in
 * between for a while, but it is a second copy of what the terminal already
 * shows and a phone has room for one of them — and only the terminal can be
 * answered.
 */
export function MobileSessions({ subscribeRaw, connected = true, send, terminalLevel, projects, live: liveNow = null, claudeAccounts }: MobileSessionsProps) {
  // Keep the last known list through a drop: falling back to the catalog for a
  // few seconds would reshuffle running and ended sessions on every reconnect.
  const lastLive = useRef<LiveSessions>(liveNow);
  if (liveNow) lastLive.current = liveNow;
  const live = liveNow ?? lastLive.current;
  const { t } = useTranslation();
  const localModel = useLocalModel();
  const [sessions, setSessions] = useState<MobileSession[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the last fetch failed; the list keeps its last good rows meanwhile.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState<MobileSession | null>(null);
  const [attachedTab, setAttachedTabState] = useState<string | null>(null);
  // Read by the socket handler. The server can answer `terminal:attach` before
  // React has re-rendered, and an idle session sends its screen only that once,
  // so the tab and feed must be current the moment the message goes out.
  const attachedTabRef = useRef<string | null>(null);
  const setAttachedTab = useCallback((tabId: string | null) => {
    if (tabId !== attachedTabRef.current) {
      gridRef.current = null;
      claimedFrameRef.current = null;
    }
    attachedTabRef.current = tabId;
    setAttachedTabState(tabId);
  }, []);
  // One pty has one size, so the device in use decides it: the grid that fills
  // this pane, the pty's current grid, and the pane it was last claimed for.
  const fitRef = useRef<PaneFit | null>(null);
  const gridRef = useRef<{ cols: number; rows: number } | null>(null);
  const claimedFrameRef = useRef<string | null>(null);
  const claimTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(claimTimer.current), []);
  // A fresh feed per opened terminal: the xterm resets when it changes.
  const [feed, setFeed] = useState<TermFeed>(() => createTermFeed());
  const feedRef = useRef(feed);
  const [hasOutput, setHasOutput] = useState(false);
  const clearOutput = useCallback(() => {
    feedRef.current = createTermFeed();
    setFeed(feedRef.current);
    setHasOutput(false);
  }, []);
  const [ended, setEnded] = useState<Ended | null>(null);
  // Which open is current, so a slow lookup cannot take over a later one.
  const openSeq = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    openSeq.current += 1;
    clearTimeout(retryTimer.current);
  }, []);
  const [picking, setPicking] = useState(false);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  // The picker's quick picks, as the PC dialog's: folders running now, then
  // folders used before (this device's launches, then the session history).
  const spawnFolders = useMemo(() => {
    const named = (path: string) => ({
      path,
      name: sessions.find((s) => s.cwd === path)?.projectName || projectName(path),
    });
    const { active } = splitSessions(sessions, live);
    const running = [...new Set(active.map((r) => r.session.cwd))].map(named);
    const history = [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt).map((s) => s.cwd);
    const recent = [...new Set([...loadRecentFolders(), ...history])].slice(0, 12).map(named);
    return { running, recent };
  }, [sessions, live]);

  const reload = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/v2/workspace-tree`);
      if (!res.ok) {
        // A 503 here means the server's event log is down; an empty list would
        // read as "nothing is running".
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setLoadError(`HTTP ${res.status}${body?.error ? `: ${body.error}` : ''}`);
        return;
      }
      setSessions(flattenTree((await res.json()) as Tree));
      setLoadError(null);
    } catch (err) {
      // Offline; the next tick retries.
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // The catalog is fetched rather than pushed: `v2:catalog-changed` carries no
  // payload, so one poll covers both that signal and a dropped socket.
  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const mayResize = terminalLevel === 'input' || terminalLevel === 'shell';

  /**
   * Give the pty this pane's grid. Called for what the user does here (opening,
   * rotating, touching, typing), never because another device changed the size:
   * two screens showing one session would otherwise resize it back and forth.
   */
  const claimSize = useCallback(() => {
    clearTimeout(claimTimer.current);
    const tabId = attachedTabRef.current;
    const fit = fitRef.current;
    const grid = gridRef.current;
    if (!mayResize || !tabId || !fit || !grid) return;
    claimedFrameRef.current = fit.frame;
    if (grid.cols === fit.cols && grid.rows === fit.rows) return;
    gridRef.current = { cols: fit.cols, rows: fit.rows };
    send({ type: 'terminal:resize', tabId, cols: fit.cols, rows: fit.rows });
  }, [mayResize, send]);

  // A rotation or the keyboard sliding in reports many sizes; send the last.
  const scheduleClaim = useCallback(() => {
    clearTimeout(claimTimer.current);
    claimTimer.current = setTimeout(claimSize, CLAIM_DELAY_MS);
  }, [claimSize]);

  const onFit = useCallback((fit: PaneFit) => {
    fitRef.current = fit;
    const holdsSize = gridRef.current?.cols === fit.cols;
    if (fit.frame !== claimedFrameRef.current || holdsSize) scheduleClaim();
  }, [scheduleClaim]);

  // Terminal frames ride the shared socket; only this tab's are ours.
  useEffect(() => {
    return subscribeRaw((msg: WSServerMessage) => {
      const tabId = attachedTabRef.current;
      if (!tabId) return;
      if (msg.type === 'terminal:output' && msg.tabId === tabId) {
        feedRef.current.push({ kind: 'data', data: msg.data });
        setHasOutput(true);
      } else if (msg.type === 'terminal:restore' && msg.tabId === tabId) {
        // A replay is the whole scrollback: start from a clean screen.
        feedRef.current.push({ kind: 'reset' });
        feedRef.current.push({ kind: 'data', data: msg.data });
        if (msg.data) setHasOutput(true);
      } else if (msg.type === 'terminal:size' && msg.tabId === tabId) {
        const first = gridRef.current === null;
        gridRef.current = { cols: msg.cols, rows: msg.rows };
        feedRef.current.push({ kind: 'size', cols: msg.cols, rows: msg.rows });
        if (first) scheduleClaim();
      } else if ((msg.type === 'terminal:exited' || msg.type === 'terminal:closed') && msg.tabId === tabId) {
        setEnded('exited');
      } else if (msg.type === 'terminal:dormant' && msg.tabId === tabId) {
        setEnded('dormant');
      } else if (msg.type === 'terminal:missing' && msg.tabId === tabId) {
        setEnded('exited');
      }
    });
  }, [subscribeRaw, scheduleClaim]);

  /** Open a session straight into its pty; a session Alive never spawned has none. */
  const openSession = useCallback(async (session: MobileSession) => {
    const seq = ++openSeq.current;
    clearTimeout(retryTimer.current);
    setOpen(session);
    clearOutput();
    setEnded(null);
    setAttachedTab(null);
    try {
      const res = await fetch(`${API_BASE}/api/v2/sessions/${encodeURIComponent(session.sessionId)}/terminal`);
      const data = res.ok ? ((await res.json()) as { live?: boolean; tabId?: string; reason?: string }) : null;
      if (seq !== openSeq.current) return;
      if (data?.live && data.tabId) {
        setAttachedTab(data.tabId);
        send({ type: 'terminal:attach', tabId: data.tabId });
      } else if (!data || data.reason === 'lookup-failed') {
        setEnded('failed');
      } else {
        setEnded(data.tabId ? 'dormant' : 'external');
      }
    } catch {
      // The server was not reached, which says nothing about the session.
      if (seq !== openSeq.current) return;
      retryTimer.current = setTimeout(() => void openSession(session), LOOKUP_RETRY_MS);
    }
  }, [send, clearOutput, setAttachedTab]);

  // The server forgets a dropped socket's subscriptions, so a new connection
  // gets no terminal output until it attaches again.
  const wasConnected = useRef(connected);
  useEffect(() => {
    const cameBack = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (!cameBack) return;
    void reload();
    if (!open || ended) return;
    if (attachedTab) send({ type: 'terminal:attach', tabId: attachedTab });
    else void openSession(open);
  }, [connected, open, ended, attachedTab, send, reload, openSession]);

  /**
   * Start a terminal from the phone, the way the PC dialog does: Claude with a
   * fresh session id (so the PC links the tab to its session), Codex (cloud or
   * the server's local model), or a plain shell.
   * Starts at the narrowest grid; the pane asks for its own once it is measured.
   */
  const spawn = useCallback(({ cwd, mode, skipPermissions, claudeAccount }: MobileSpawnRequest) => {
    openSeq.current += 1;
    const tabId = `phone-${uuid()}`;
    setPicking(false);
    clearOutput();
    setEnded(null);
    pushRecentFolder(cwd);
    const name = sessionsRef.current.find((s) => s.cwd === cwd)?.projectName || projectName(cwd);
    const claudeId = uuid();
    setOpen({ sessionId: tabId, providerSessionId: mode === 'claude' ? claudeId : '', displayName: name, state: 'running', cwd, lastActivityAt: Date.now(), needsApproval: false });
    setAttachedTab(tabId);
    send(phoneSpawnMessage({ tabId, cwd, mode, skipPermissions, sessionId: claudeId, ...(claudeAccount ? { claudeAccount } : {}) }));
    send({ type: 'terminal:resize', tabId, cols: MIN_FIT_COLS, rows: 24 });
  }, [send, clearOutput, setAttachedTab]);

  const close = () => { openSeq.current += 1; clearTimeout(retryTimer.current); setOpen(null); setAttachedTab(null); clearOutput(); };

  const type = (data: string) => {
    if (!attachedTab) return;
    claimSize();
    send({ type: 'terminal:input', tabId: attachedTab, data });
  };

  /** Stop the session's Claude on the PC; the server tells every screen to drop the tab. */
  const endSession = () => {
    if (!attachedTab) return;
    send({ type: 'terminal:close', tabId: attachedTab });
    close();
    void reload();
  };

  if (open) {
    return (
      <MobileTerminal
        title={open.displayName || open.sessionId.slice(0, 12)}
        subtitle={projectName(open.cwd)}
        // A phone-started tab enters the catalog under its Claude id a moment later.
        sessionId={sessions.find((s) => s.sessionId === open.sessionId || (open.providerSessionId && s.providerSessionId === open.providerSessionId))?.sessionId ?? null}
        feed={feed}
        hasOutput={hasOutput}
        canType={attachedTab !== null && (terminalLevel === 'input' || terminalLevel === 'shell')}
        exited={ended !== null}
        endedNote={ended ? t(ENDED_NOTE[ended]) : undefined}
        connected={connected}
        onBack={close}
        onSend={type}
        onKey={type}
        onRefresh={() => {
          if (!attachedTab) return openSession(open);
          clearOutput();
          setEnded(null);
          send({ type: 'terminal:attach', tabId: attachedTab });
        }}
        onFit={onFit}
        onUse={claimSize}
        // Closing is `shell`-level on the server too (remoteTerminal.ts).
        onEnd={attachedTab && !ended && connected && terminalLevel === 'shell' ? endSession : undefined}
      />
    );
  }

  if (picking) {
    return (
      <MobileSpawnPicker
        running={spawnFolders.running}
        recent={spawnFolders.recent}
        projects={projects}
        localModel={localModel?.model ?? null}
        {...(claudeAccounts ? { accounts: { names: claudeAccounts.accounts.map((a) => a.name), active: claudeAccounts.active } } : {})}
        onCancel={() => setPicking(false)}
        onSpawn={spawn}
      />
    );
  }

  return (
    <>
      <MobileSessionList
        sessions={sessions}
        connected={connected}
        loading={loading}
        error={loadError}
        onOpen={(id) => {
          const session = sessions.find((s) => s.sessionId === id);
          if (session) void openSession(session);
        }}
        onRefresh={reload}
        live={live}
      />
      {terminalLevel === 'shell' && (
        <div style={actionBar}>
          <button style={{ ...primaryButton, opacity: connected ? 1 : 0.5 }} disabled={!connected} onClick={() => setPicking(true)}>{t('mobile.terminalNew')}</button>
        </div>
      )}
    </>
  );
}
