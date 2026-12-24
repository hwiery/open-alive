import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversation, type ConversationItem } from '../hooks/useConversation.ts';
import { copyText } from '../lib/clipboard.ts';
import { relativeTime } from './sessionStatus.ts';
import { COLORS, TYPE, body, chip, screen, secondaryButton, topBar } from './styles.ts';

export interface MobileCopySheetProps {
  /** Catalog id of the session; null when it has no conversation (a plain shell). */
  sessionId: string | null;
  /** What the terminal shows, scrollback included. */
  terminalText: string;
  onClose: () => void;
}

/** Messages shown at first, and added per "show older". */
const PAGE = 30;
/** Longer messages start folded. */
const FOLD_CHARS = 400;
const NOTE_MS = 2500;

type Spoken = ConversationItem & { text: string };

/** Text Claude Code puts in the transcript as the user: command echoes, notices. */
const INJECTED = /^\s*<(command-|local-command|system-reminder|task-notification)/;

/** What was said, newest first; tool calls and injected notices are not worth copying. */
export function spokenItems(items: readonly ConversationItem[]): Spoken[] {
  return items
    .filter((i): i is Spoken => (i.kind === 'user' || i.kind === 'assistant') && !!i.text?.trim() && !(i.kind === 'user' && INJECTED.test(i.text)))
    .reverse();
}

/**
 * Getting text out of a session on a phone.
 *
 * The terminal cannot be selected by touch, and its text is broken at the pty's
 * width anyway. This offers the conversation as it was written, a tap per
 * message, and the raw terminal text for everything else.
 */
export function MobileCopySheet({ sessionId, terminalText, onClose }: MobileCopySheetProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'conversation' | 'terminal'>(sessionId ? 'conversation' : 'terminal');
  const conversation = useConversation(sessionId);
  const spoken = spokenItems(conversation.items);
  const [shown, setShown] = useState(PAGE);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(noteTimer.current), []);

  const copy = async (text: string) => {
    const ok = await copyText(text);
    setNote({ ok, text: ok ? t('mobile.copied', { count: text.length }) : t('mobile.copyFailed') });
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), NOTE_MS);
  };
  const toggle = (id: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const role = (item: Spoken) => t(item.kind === 'user' ? 'mobile.roleUser' : 'mobile.roleAssistant');
  const wholeText = tab === 'terminal'
    ? terminalText
    : [...spoken].reverse().map((i) => `[${role(i)}]\n${i.text}`).join('\n\n');
  const problem = conversation.error ?? (conversation.unavailable ? 'HTTP 503' : null);

  return (
    <div role="dialog" aria-label={t('mobile.copyTitle')} style={{ ...screen, zIndex: 5 }}>
      <div style={{ ...topBar, padding: '8px 12px' }}>
        <button
          onClick={onClose}
          aria-label={t('mobile.back')}
          style={{ background: 'none', border: 'none', color: COLORS.text, fontSize: 22, minWidth: 32, minHeight: 44, cursor: 'pointer' }}
        >
          ‹
        </button>
        {sessionId ? (
          <div role="tablist" style={{ display: 'flex', gap: 4 }}>
            {(['conversation', 'terminal'] as const).map((id) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                style={{
                  ...chip,
                  border: `1px solid ${tab === id ? COLORS.accent : COLORS.border}`,
                  background: tab === id ? COLORS.accent : 'transparent',
                  color: tab === id ? 'var(--on-accent)' : COLORS.muted,
                }}
              >
                {t(id === 'conversation' ? 'mobile.copyConversation' : 'mobile.copyTerminal')}
              </button>
            ))}
          </div>
        ) : (
          <span style={TYPE.title}>{t('mobile.copyTitle')}</span>
        )}
        <button
          onClick={() => void copy(wholeText)}
          disabled={!wholeText}
          style={{ ...secondaryButton, ...TYPE.button, padding: '0 12px', marginLeft: 'auto', opacity: wholeText ? 1 : 0.5 }}
        >
          {t('mobile.copyAll')}
        </button>
      </div>

      {tab === 'terminal' ? (
        // A textarea: long-press selection and its handles work in it on every phone.
        <textarea
          readOnly
          value={terminalText}
          aria-label={t('mobile.copyTerminal')}
          style={{
            ...TYPE.code, flex: 1, minHeight: 0, margin: 12, padding: 12, resize: 'none', borderRadius: 10,
            border: `1px solid ${COLORS.border}`, background: COLORS.surface, color: COLORS.text,
            fontSize: 16, // smaller makes iOS zoom the page on focus
          }}
        />
      ) : (
        <div style={{ ...body, paddingBottom: 72 }}>
          {conversation.loading && <p style={{ ...TYPE.body, color: COLORS.muted }}>{t('mobile.sessionsLoading')}</p>}
          {problem && <p role="alert" style={{ ...TYPE.body, color: 'var(--accent-red)' }}>{t('mobile.copyLoadFailed', { detail: problem })}</p>}
          {!conversation.loading && !problem && spoken.length === 0 && (
            <p style={{ ...TYPE.body, color: COLORS.muted }}>{t('mobile.conversationEmpty')}</p>
          )}
          {spoken.slice(0, shown).map((item) => {
            const long = item.text.length > FOLD_CHARS;
            const open = !long || expanded.has(item.itemId);
            return (
              <article
                key={item.itemId}
                style={{ background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: '6px 12px 12px', marginBottom: 8 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ ...TYPE.label, fontWeight: 700, color: item.kind === 'user' ? COLORS.muted : COLORS.accent }}>{role(item)}</span>
                  <span style={{ ...TYPE.meta, color: COLORS.muted }}>{relativeTime(Date.now(), item.occurredAt, t)}</span>
                  <button
                    onClick={() => void copy(item.text)}
                    style={{ ...TYPE.button, marginLeft: 'auto', minHeight: 44, padding: '0 8px', background: 'none', border: 'none', color: COLORS.accent, cursor: 'pointer' }}
                  >
                    {t('mobile.copy')}
                  </button>
                </div>
                <div style={{ ...TYPE.body, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text', WebkitUserSelect: 'text' }}>
                  {open ? item.text : `${item.text.slice(0, FOLD_CHARS)}…`}
                </div>
                {long && (
                  <button
                    onClick={() => toggle(item.itemId)}
                    aria-expanded={open}
                    style={{ ...TYPE.label, minHeight: 44, padding: 0, background: 'none', border: 'none', color: COLORS.muted, fontWeight: 600, cursor: 'pointer' }}
                  >
                    {open ? t('mobile.copyFold') : t('mobile.copyUnfold', { count: item.text.length })}
                  </button>
                )}
              </article>
            );
          })}
          {spoken.length > shown && (
            <button style={{ ...secondaryButton, width: '100%' }} onClick={() => setShown(shown + PAGE)}>{t('mobile.copyOlder')}</button>
          )}
        </div>
      )}

      {note && (
        <div
          role="status"
          style={{
            ...TYPE.body, position: 'absolute', left: 12, right: 12, bottom: 'calc(16px + env(safe-area-inset-bottom))',
            padding: '12px 14px', borderRadius: 12, textAlign: 'center', background: COLORS.surface,
            color: note.ok ? COLORS.text : 'var(--accent-red)',
            border: `1px solid ${COLORS.border}`, boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
          }}
        >
          {note.text}
        </div>
      )}
    </div>
  );
}
