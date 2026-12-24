import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { EvalLabel, UsageLimitsSnapshot, WSClientMessage } from '@open-alive/core';
import type { RawMessageSubscribe } from '../App.tsx';
import { useTickets } from '../views/tickets/useTickets.ts';
import { MobileTicketList } from './MobileTicketList.tsx';
import { MobileTicketCompose } from './MobileTicketCompose.tsx';
import type { MobileProject } from './types.ts';
import { MobileTicketDetail } from './MobileTicketDetail.tsx';
import { mergeProjects } from './mobileProjects.ts';
import { MobileSessions } from './MobileSessions.tsx';
import { parseCapabilities, type RemoteCapabilities } from './capabilities.ts';
import { COLORS, TYPE, chip } from './styles.ts';
import { useVisualViewport } from './useVisualViewport.ts';
import type { LiveSessions } from './sessionStatus.ts';
import { UsageSummary } from '../components/UsageSummary.tsx';

const API_BASE = `${window.location.protocol}//${window.location.hostname}:${window.location.port || '3141'}`;

const CAPS_RETRY_MS = 2000;

export interface MobileAppProps {
  subscribeRaw: RawMessageSubscribe;
  connected: boolean;
  send: (msg: WSClientMessage) => void;
  /** The PC's live sessions (its agent list); null while the socket is down. */
  liveSessions?: LiveSessions;
  /** Claude / Codex subscription usage, as the PC header shows it. */
  usageLimits?: UsageLimitsSnapshot | null;
}

/**
 * The whole phone experience: the running sessions first, then tickets.
 *
 * Deliberately not a shrunken dashboard. A phone is where you check what is
 * stuck, answer it, and start something — the pixel office and the analytics
 * have no place on a 390px screen and, for a remote device, the
 * server refuses most of them anyway.
 */
export function MobileApp({ subscribeRaw, connected, send, liveSessions = null, usageLimits = null }: MobileAppProps) {
  const { t } = useTranslation();
  const { tickets, evaluations, refresh, createTicket, retryTicket, replyTicket, cancelTicket, deleteTicket, evaluateTicket } =
    useTickets(true, subscribeRaw);
  const [screen, setScreen] = useState<'list' | 'compose'>('list');
  const [openId, setOpenId] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<MobileProject[]>([]);
  const [tab, setTab] = useState<'tickets' | 'sessions'>('sessions');
  // Bumped by the brand button, so "home" also leaves an open terminal.
  const [homeCount, setHomeCount] = useState(0);
  // Null until the server has answered.
  const [caps, setCaps] = useState<RemoteCapabilities | null>(null);
  const viewport = useVisualViewport();
  // Reset countdowns are minute-grained; a minute tick keeps them honest.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  // Every screen sits in a box sized to the visible area, so the soft keyboard
  // pushes an input bar up instead of covering it.
  const shellStyle: CSSProperties = {
    position: 'fixed', left: 0, right: 0, display: 'flex', flexDirection: 'column', background: COLORS.bg,
    top: viewport?.offsetTop ?? 0,
    height: viewport?.height ?? '100%',
  };

  // Which controls this server will honour. A server without this surface
  // answers 401/404 and the sessions tab stays hidden; one that could not be
  // reached is asked again, or a bad first second would hide the tab for good.
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      fetch(`${API_BASE}/api/remote/capabilities`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => { if (!cancelled) setCaps(parseCapabilities(data)); })
        .catch(() => { if (!cancelled) retry = setTimeout(ask, CAPS_RETRY_MS); });
    };
    ask();
    return () => { cancelled = true; clearTimeout(retry); };
  }, []);

  // The allowlist the server will actually accept. A local-only server answers
  // with an empty list (or 503), and the composer then falls back to history.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/api/remote/projects`)
      .then((res) => (res.ok ? res.json() : { projects: [] }))
      .then((data: { projects?: MobileProject[] }) => {
        if (!cancelled) setAllowed(data.projects ?? []);
      })
      .catch(() => {
        /* offline or not configured — history still gives the composer something */
      });
    return () => { cancelled = true; };
  }, []);

  const projects = useMemo(() => mergeProjects(allowed, tickets), [allowed, tickets]);
  const open = openId ? tickets.find((t) => t.id === openId) ?? null : null;

  // A ticket deleted elsewhere must not leave the phone on a dead screen.
  useEffect(() => {
    if (openId && !tickets.some((t) => t.id === openId)) setOpenId(null);
  }, [openId, tickets]);

  if (open) {
    return (
      <div style={shellStyle}>
      <MobileTicketDetail
        ticket={open}
        evaluation={evaluations[open.id] ?? null}
        onBack={() => setOpenId(null)}
        onReply={(prompt) => replyTicket(open.id, prompt)}
        onCancel={() => { void cancelTicket(open.id); }}
        onRetry={() => { void retryTicket(open.id); }}
        onDelete={() => { void deleteTicket(open.id); setOpenId(null); }}
        onEvaluate={(label: EvalLabel, weight: number) => { void evaluateTicket(open.id, { label, weight }); }}
        onRefresh={refresh}
      />
      </div>
    );
  }

  if (screen === 'compose') {
    return (
      <div style={shellStyle}>
      <MobileTicketCompose
        projects={projects}
        onCancel={() => setScreen('list')}
        onCreate={(draft) =>
          createTicket(
            draft.goal, draft.cwd, draft.location, draft.orchestrated,
            undefined, draft.autoCommit, draft.panelReview,
            { model: draft.model, effort: draft.effort },
          )
        }
      />
      </div>
    );
  }

  const sessionsAvailable = caps?.terminal !== 'off';
  const shownTab = sessionsAvailable ? tab : 'tickets';

  /** Back to the session list (tickets, where sessions are off) from wherever the user is. */
  const goHome = () => {
    setTab('sessions');
    setHomeCount((n) => n + 1);
    setScreen('list');
    setOpenId(null);
  };

  const body =
    shownTab === 'sessions' ? (
      caps === null ? (
        <p style={{ ...TYPE.body, color: COLORS.muted, textAlign: 'center', marginTop: 48 }}>{t('mobile.sessionsLoading')}</p>
      ) :
      <MobileSessions key={homeCount} subscribeRaw={subscribeRaw} connected={connected} send={send} terminalLevel={caps.terminal} projects={projects} live={liveSessions} claudeAccounts={usageLimits?.claudeAccounts} />
    ) : (
      <MobileTicketList
        tickets={tickets}
        evaluations={evaluations}
        connected={connected}
        onOpen={setOpenId}
        onNew={() => setScreen('compose')}
        onRefresh={refresh}
      />
    );

  return (
    <div style={shellStyle}>
      {/* One bar carries both the product mark and the top-level switch, so a
          phone spends no vertical space on a header that only says the name. */}
      <div
        style={{
          display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0,
          padding: '6px 12px', borderBottom: `1px solid ${COLORS.border}`,
        }}
      >
        {/* The mark is the way home: from four screens deep, one tap lands on
            the session list rather than four taps on a back arrow. */}
        <button
          onClick={goHome}
          aria-label={t('mobile.home')}
          style={{
            display: 'flex', alignItems: 'center', gap: 6, minHeight: 40, padding: '0 4px',
            background: 'none', border: 'none', cursor: 'pointer',
            fontSize: 13, fontWeight: 600, letterSpacing: '-0.02em', color: COLORS.text,
          }}
        >
          <img src="/favicon.svg" alt="open-alive logo" width={18} height={18} style={{ display: 'block', borderRadius: 4 }} />
          open-alive
        </button>
        <div role="tablist" style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          {(['sessions', 'tickets'] as const).map((id) => {
            if (id === 'sessions' && !sessionsAvailable) return null;
            return (
              <button
                key={id}
                role="tab"
                aria-selected={shownTab === id}
                onClick={() => setTab(id)}
                style={{
                  ...chip,
                  border: `1px solid ${shownTab === id ? COLORS.accent : COLORS.border}`,
                  background: shownTab === id ? COLORS.accent : 'transparent',
                  color: shownTab === id ? 'var(--on-accent)' : COLORS.muted,
                }}
              >
                {t(id === 'tickets' ? 'mobile.tabTickets' : 'mobile.tabSessions')}
              </button>
            );
          })}
        </div>
      </div>
      {/* Tickets tab only: an open terminal needs every row, more so with the keyboard up. */}
      {usageLimits && shownTab === 'tickets' && (
        <div style={{ flexShrink: 0, padding: '6px 12px', borderBottom: `1px solid ${COLORS.border}` }}>
          <UsageSummary usage={usageLimits} now={now} layout="stacked" />
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>{body}</div>
    </div>
  );
}
