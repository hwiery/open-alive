import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { projectName } from '../views/tickets/ticketDisplay.ts';
import { browserStorage, readTerminalPref, saveTerminalPref } from '../state/terminalDock.ts';
import { COLORS, screen, body, card, TYPE, clamp1, clamp2 } from './styles.ts';
import { PullToRefresh } from './PullToRefresh.tsx';
import { SESSION_STATUS_COLOR, groupByProject, relativeTime, splitQuiet, splitSessions, type LiveSessions, type ProjectGroup, type SessionRow } from './sessionStatus.ts';
import { hide, isHidden, loadHidden, pruneHidden, saveHidden, unhide, type HiddenSessions } from './hiddenSessions.ts';

export interface MobileSession {
  sessionId: string;
  /** Claude's own session id — the key the PC's live agent list uses. */
  providerSessionId: string;
  displayName: string;
  state: string;
  cwd: string;
  lastActivityAt: number;
  /** The session is blocked on a human approving a tool call. */
  needsApproval: boolean;
  /** Tool running right now, if the catalog knows. */
  currentTool?: string;
  /** The workspace's name as the PC shows it (custom name, repo, folder). */
  projectName?: string;
}

export interface MobileSessionListProps {
  sessions: MobileSession[];
  loading: boolean;
  /** Socket state; a disconnected phone is showing stale rows. */
  connected?: boolean;
  /** Why the list could not be fetched; null when the last fetch worked. */
  error?: string | null;
  onOpen: (sessionId: string) => void;
  /** Refetch, for the pull gesture. */
  onRefresh?: () => void | Promise<void>;
  /** The PC's live sessions (what its sidebar shows); null while unknown. */
  live?: LiveSessions;
  /** Clock for "5분 전"; injectable for tests. */
  now?: number;
}

const SHOW_ENDED_KEY = 'open-alive:mobile-show-ended';
const SHOW_QUIET_KEY = 'open-alive:mobile-show-quiet';
/** How long the "hidden · undo" note stays up. */
const UNDO_MS = 5000;

/**
 * Sessions on this machine: what is running now on top, ended ones folded away.
 *
 * Each card leads with what you open the phone to learn — is it waiting on me,
 * which session is it, and when did it last move — and only then where it runs.
 */
export function MobileSessionList({ sessions, loading, connected = true, error = null, onOpen, onRefresh, live = null, now = Date.now() }: MobileSessionListProps) {
  const { t } = useTranslation();
  const [showEnded, setShowEnded] = useState(() => readTerminalPref(browserStorage(), SHOW_ENDED_KEY) === '1');
  const [showQuiet, setShowQuiet] = useState(() => readTerminalPref(browserStorage(), SHOW_QUIET_KEY) === '1');
  const [hidden, setHidden] = useState<HiddenSessions>(() => loadHidden(browserStorage()));
  // The last hide, so it can be undone; cleared after UNDO_MS.
  const [undo, setUndo] = useState<{ ids: string[] } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const visible = useMemo(() => sessions.filter((s) => !isHidden(hidden, s)), [sessions, hidden]);
  const hiddenCount = sessions.length - visible.length;
  const { active, ended } = useMemo(() => splitSessions(visible, live), [visible, live]);
  const { recent, quiet } = useMemo(() => splitQuiet(active), [active]);

  const updateHidden = (next: HiddenSessions) => {
    setHidden(next);
    saveHidden(browserStorage(), next);
  };

  // Forget entries that no longer hide anything, but only against a list that
  // actually loaded: an empty list from a failed fetch would wipe them all.
  useEffect(() => {
    if (loading || error || sessions.length === 0) return;
    const pruned = pruneHidden(hidden, sessions);
    if (pruned !== hidden) updateHidden(pruned);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, loading, error]);

  useEffect(() => () => { if (undoTimer.current) clearTimeout(undoTimer.current); }, []);

  const hideRows = (rows: readonly SessionRow[]) => {
    if (rows.length === 0) return;
    updateHidden(hide(hidden, rows.map((r) => r.session)));
    setUndo({ ids: rows.map((r) => r.session.sessionId) });
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
  };

  const undoHide = () => {
    if (!undo) return;
    updateHidden(unhide(hidden, undo.ids));
    setUndo(null);
  };

  const toggle = (key: string, value: boolean, set: (v: boolean) => void) => {
    set(!value);
    saveTerminalPref(browserStorage(), key, value ? '0' : '1');
  };

  const renderRow = (row: SessionRow) => {
    const { session: s, status } = row;
    const label = t(`mobile.sessionStatus.${status}`);
    const color = SESSION_STATUS_COLOR[status];
    const tool = status === 'working' && s.currentTool ? s.currentTool : null;
    return (
      <div key={s.sessionId} style={{ position: 'relative' }}>
        <button
          style={{ ...card, paddingRight: 44, opacity: status === 'ended' ? 0.72 : 1 }}
          onClick={() => onOpen(s.sessionId)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: color, flexShrink: 0 }} />
            <span aria-label={label} style={{ ...TYPE.label, fontWeight: 700, color, flexShrink: 0 }}>{label}</span>
            {tool && <span style={{ ...TYPE.meta, ...clamp1, color: COLORS.muted }}>{tool}</span>}
            <span style={{ ...TYPE.meta, color: COLORS.muted, marginLeft: 'auto', flexShrink: 0 }}>
              {relativeTime(now, s.lastActivityAt, t)}
            </span>
          </div>
          <div style={{ ...TYPE.body, ...clamp2, fontWeight: 600 }}>{s.displayName || s.sessionId.slice(0, 12)}</div>
        </button>
        {/* Hides on this phone only — the session and the PC are untouched. */}
        <button
          aria-label={t('mobile.hideSession')}
          title={t('mobile.hideSession')}
          onClick={() => hideRows([row])}
          style={{
            position: 'absolute', top: 0, right: 0, width: 44, height: 44,
            background: 'none', border: 'none', color: COLORS.muted, fontSize: 16, cursor: 'pointer',
          }}
        >
          ✕
        </button>
      </div>
    );
  };

  /** A folded section's header: ▸/▾ toggle, plus an optional action on the right. */
  const renderFold = (label: string, open: boolean, onToggle: () => void, action?: { label: string; run: () => void }) => (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <button
        onClick={onToggle}
        aria-expanded={open}
        style={{
          ...TYPE.label, display: 'flex', alignItems: 'center', gap: 6, flex: 1, minHeight: 44,
          background: 'none', border: 'none', color: COLORS.muted, cursor: 'pointer',
          padding: '4px 2px', fontWeight: 600, textAlign: 'left',
        }}
      >
        <span>{open ? '▾' : '▸'}</span>
        {label}
      </button>
      {action && (
        <button
          onClick={action.run}
          style={{ ...TYPE.label, minHeight: 44, padding: '0 8px', background: 'none', border: 'none', color: COLORS.accent, fontWeight: 600, cursor: 'pointer' }}
        >
          {action.label}
        </button>
      )}
    </div>
  );

  /**
   * One project root, as the PC sidebar groups it: the folder name in bold with
   * the tail of its path, so two checkouts of the same repo cannot be mixed up,
   * then its sessions.
   */
  const renderGroup = ({ key, rows }: ProjectGroup) => {
    const name = rows[0]?.session.projectName || projectName(key) || t('mobile.noProject');
    return (
      <section key={key} aria-label={name} style={{ marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '0 2px 6px' }}>
          <span style={{ ...TYPE.label, fontWeight: 700, color: COLORS.text, flexShrink: 0, maxWidth: '60%', ...clamp1 }}>{name}</span>
          <span style={{ ...TYPE.meta, ...clamp1, color: COLORS.muted, minWidth: 0 }}>{pathTail(key)}</span>
          <span style={{ ...TYPE.meta, color: COLORS.muted, marginLeft: 'auto', flexShrink: 0 }}>{rows.length}</span>
        </div>
        {rows.map(renderRow)}
      </section>
    );
  };

  const empty = active.length === 0 && ended.length === 0;

  return (
    // `screen` is absolutely positioned on purpose: overriding it to `relative`
    // let the list grow to its content height, so the pane never scrolled.
    <div style={screen}>
      {/* No title bar — the tab above names this list. Bottom padding (from
          `body`) clears the fixed "new terminal" bar. */}
      <PullToRefresh onRefresh={onRefresh} style={{ ...body, paddingTop: 12 }}>
        {!connected && (
          <p role="status" style={{ ...TYPE.label, color: 'var(--accent-amber)', margin: '0 2px 10px' }}>{t('mobile.reconnecting')}</p>
        )}
        {error && (
          <p role="alert" style={{ ...TYPE.body, color: 'var(--accent-red)', margin: '8px 2px 16px' }}>
            {t('mobile.sessionsError', { detail: error })}
          </p>
        )}
        {loading && empty && !error ? (
          <p style={{ ...TYPE.body, color: COLORS.muted, textAlign: 'center', marginTop: 48 }}>{t('mobile.sessionsLoading')}</p>
        ) : (
          <>
            {active.length === 0 && !error && (
              <p style={{ ...TYPE.body, color: COLORS.muted, textAlign: 'center', margin: '32px 0' }}>{t('mobile.sessionsEmpty')}</p>
            )}
            {groupByProject(recent).map(renderGroup)}
            {quiet.length > 0 && (
              <>
                {renderFold(
                  t('mobile.quietSection', { count: quiet.length }),
                  showQuiet,
                  () => toggle(SHOW_QUIET_KEY, showQuiet, setShowQuiet),
                  { label: t('mobile.hideAllQuiet'), run: () => hideRows(quiet) },
                )}
                {showQuiet && groupByProject(quiet).map(renderGroup)}
              </>
            )}
            {ended.length > 0 && (
              <>
                {renderFold(
                  t('mobile.endedSection', { count: ended.length }),
                  showEnded,
                  () => toggle(SHOW_ENDED_KEY, showEnded, setShowEnded),
                )}
                {showEnded && groupByProject(ended).map(renderGroup)}
              </>
            )}
            {hiddenCount > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', minHeight: 44, padding: '4px 2px' }}>
                <span style={{ ...TYPE.label, color: COLORS.muted, flex: 1 }}>{t('mobile.hiddenSection', { count: hiddenCount })}</span>
                <button
                  onClick={() => updateHidden({})}
                  style={{ ...TYPE.label, minHeight: 44, padding: '0 8px', background: 'none', border: 'none', color: COLORS.accent, fontWeight: 600, cursor: 'pointer' }}
                >
                  {t('mobile.showHidden')}
                </button>
              </div>
            )}
          </>
        )}
      </PullToRefresh>
      {undo && (
        <div
          role="status"
          style={{
            position: 'absolute', left: 12, right: 12, bottom: 96, display: 'flex', alignItems: 'center', gap: 8,
            padding: '8px 8px 8px 14px', borderRadius: 12, background: COLORS.surface,
            border: `1px solid ${COLORS.border}`, boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
          }}
        >
          <span style={{ ...TYPE.label, flex: 1, color: COLORS.text }}>
            {undo.ids.length === 1 ? t('mobile.sessionHidden') : t('mobile.sessionsHidden', { count: undo.ids.length })}
          </span>
          <button
            onClick={undoHide}
            style={{ ...TYPE.button, minHeight: 44, padding: '0 12px', background: 'none', border: 'none', color: COLORS.accent, cursor: 'pointer' }}
          >
            {t('mobile.undo')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Last two path segments (`work/app`): enough to tell same-named folders apart. */
export function pathTail(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}
