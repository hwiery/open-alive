import { useRef, useState } from 'react';
import { browserStorage, readTerminalPref, saveTerminalPref } from '../state/terminalDock.ts';
import { useTranslation } from 'react-i18next';
import { COLORS, screen, topBar, secondaryButton, input, TYPE, clamp1 } from './styles.ts';
import { MobileXterm, type PaneFit } from './MobileXterm.tsx';
import { MobileCopySheet } from './MobileCopySheet.tsx';
import type { TermFeed } from './termFeed.ts';

export interface MobileTerminalProps {
  title: string;
  /** The checkout this pty runs in, shown under the title. */
  subtitle?: string;
  /** Catalog id, for copying from the conversation; null when there is none. */
  sessionId?: string | null;
  /** Raw pty bytes and size changes, drained by the emulator. */
  feed: TermFeed;
  /** False until the pty has sent anything, so the pane can say it is connecting. */
  hasOutput: boolean;
  /** False at the `watch` level: the pane renders, the keyboard does not. */
  canType: boolean;
  exited: boolean;
  /** Why there is nothing running here; defaults to "this terminal has exited". */
  endedNote?: string;
  /** Socket state; while down, input is held back rather than lost. */
  connected?: boolean;
  onBack: () => void;
  onSend: (data: string) => void;
  onKey: (sequence: string) => void;
  /** Re-attach and replay the scrollback — the only refresh a live pty has. */
  onRefresh?: () => void | Promise<void>;
  /** The grid that fills the pane, and that the user touched it (see MobileXterm). */
  onFit?: (fit: PaneFit) => void;
  onUse?: () => void;
  /** End the session on the PC (asks first). Absent when this device may not, or nothing runs. */
  onEnd?: () => void;
}

/**
 * Keys a phone keyboard has no way to produce, and that an interactive prompt
 * needs constantly: interrupt, escape, completion, history.
 */
const KEYS: ReadonlyArray<{ label: string; sequence: string }> = [
  { label: 'Ctrl-C', sequence: '\x03' },
  { label: 'Esc', sequence: '\x1b' },
  { label: 'Tab', sequence: '\t' },
  { label: '↑', sequence: '\x1b[A' },
  { label: '↓', sequence: '\x1b[B' },
  { label: '←', sequence: '\x1b[D' },
  { label: '→', sequence: '\x1b[C' },
  { label: 'Enter', sequence: '\r' },
  { label: 'Ctrl-D', sequence: '\x04' },
];

const ZOOM_KEY = 'open-alive:mobile-terminal-zoom';

/**
 * A pty on a phone.
 *
 * Output renders in the same emulator as the desktop (see `MobileXterm`), so a
 * Claude session keeps its layout. Input still goes a line at a time: typing
 * into a character-level emulator with a soft keyboard is worse than useless —
 * "read what it said, answer the prompt, press Ctrl-C" is what a phone is for.
 */
export function MobileTerminal({ title, subtitle, sessionId = null, feed, hasOutput, canType, exited, endedNote, connected = true, onBack, onSend, onKey, onRefresh, onFit, onUse, onEnd }: MobileTerminalProps) {
  const { t } = useTranslation();
  const [line, setLine] = useState('');
  const textRef = useRef<(() => string) | null>(null);
  /** The terminal's text when copying started; null while the sheet is closed. */
  const [copying, setCopying] = useState<string | null>(null);
  // Fit shrinks an 80+ column pty to the phone width; zoom keeps it readable and scrolls sideways.
  const [zoomed, setZoomed] = useState(() => readTerminalPref(browserStorage(), ZOOM_KEY) === '1');
  const toggleZoom = () => {
    const next = !zoomed;
    setZoomed(next);
    saveTerminalPref(browserStorage(), ZOOM_KEY, next ? '1' : '0');
  };

  const send = () => {
    const text = line.trim();
    // Offline, keep what was typed: the socket would drop it without a word.
    if (!text || !connected) return;
    onSend(`${text}\r`);
    setLine('');
  };

  return (
    <div style={screen}>
      <div style={{ ...topBar, alignItems: 'flex-start' }}>
        <button
          onClick={onBack}
          aria-label={t('mobile.back')}
          style={{ background: 'none', border: 'none', color: COLORS.text, fontSize: 22, lineHeight: 1.1, cursor: 'pointer', padding: '0 6px 0 0' }}
        >
          ‹
        </button>
        <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <span style={{ ...TYPE.title, ...clamp1 }}>{title}</span>
          {subtitle && <span style={{ ...TYPE.meta, ...clamp1, color: COLORS.muted }}>{subtitle}</span>}
        </span>
        <button
          onClick={() => setCopying(textRef.current?.() ?? '')}
          style={{ ...secondaryButton, ...TYPE.button, marginLeft: 'auto', minHeight: 36, padding: '0 10px', flexShrink: 0 }}
        >
          {t('mobile.copy')}
        </button>
        {onRefresh && (
          <button
            onClick={() => { void onRefresh(); }}
            aria-label={t('mobile.terminalReattach')}
            title={t('mobile.terminalReattach')}
            style={{ ...secondaryButton, ...TYPE.button, minHeight: 36, padding: '0 10px', flexShrink: 0 }}
          >
            ↻
          </button>
        )}
        <button
          onClick={toggleZoom}
          aria-pressed={zoomed}
          aria-label={t('mobile.terminalZoom')}
          style={{
            ...secondaryButton, ...TYPE.button, minHeight: 36, padding: '0 10px', flexShrink: 0,
            color: zoomed ? COLORS.accent : COLORS.text,
            borderColor: zoomed ? COLORS.accent : COLORS.border,
          }}
        >
          {zoomed ? t('mobile.terminalFit') : t('mobile.terminalZoom')}
        </button>
        {onEnd && (
          <button
            onClick={() => {
              // A real process stops here, so ask first; leaving the screen (‹) never does.
              if (window.confirm(t('mobile.endSessionConfirm'))) onEnd();
            }}
            style={{
              ...secondaryButton, ...TYPE.button, minHeight: 36, padding: '0 10px', flexShrink: 0,
              color: 'var(--accent-red)', borderColor: 'var(--accent-red)',
            }}
          >
            {t('mobile.endSession')}
          </button>
        )}
      </div>

      {/* No pull-to-refresh: a downward swipe here means "scroll back", and a
          refresh clears the output mid-read. Re-attach is the ↻ button. */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '8px 4px' }}>
        {!connected && (
          <p role="status" style={{ ...TYPE.meta, color: 'var(--accent-amber)', margin: '0 8px 8px' }}>{t('mobile.reconnecting')}</p>
        )}
        {connected && !hasOutput && !exited && (
          <p style={{ ...TYPE.meta, color: COLORS.muted, margin: '0 8px 8px' }}>{t('mobile.terminalAttaching')}</p>
        )}
        <MobileXterm feed={feed} zoomed={zoomed} onFit={onFit} onUse={onUse} textRef={textRef} />
        {exited && (
          <p style={{ ...TYPE.meta, color: 'var(--accent-red)', margin: '12px 8px 0' }}>{endedNote ?? t('mobile.terminalGone')}</p>
        )}
      </div>

      {canType ? (
        <div style={{ borderTop: `1px solid ${COLORS.border}`, padding: '8px 12px calc(8px + env(safe-area-inset-bottom))', flexShrink: 0 }}>
          <div style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 8 }}>
            {KEYS.map((key) => (
              <button
                key={key.label}
                onClick={() => onKey(key.sequence)}
                disabled={!connected}
                style={{ ...secondaryButton, opacity: connected ? 1 : 0.5, ...TYPE.button, minHeight: 40, padding: '0 12px', whiteSpace: 'nowrap' }}
              >
                {key.label}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              value={line}
              placeholder={t('mobile.terminalInput')}
              onChange={(e) => setLine(e.target.value)}
              onKeyDown={(e) => {
                // Korean IME: a bare Enter while composing repeats the last syllable.
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) send();
              }}
              style={{ ...input, flex: 1, fontFamily: 'var(--font-mono, monospace)' }}
            />
            <button
              onClick={send}
              disabled={!connected}
              style={{ ...secondaryButton, opacity: connected ? 1 : 0.5, minHeight: 48, background: COLORS.accent, color: 'var(--on-accent)', border: 'none', fontWeight: 600 }}
            >
              {t('mobile.terminalSend')}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ borderTop: `1px solid ${COLORS.border}`, padding: '12px 16px', flexShrink: 0 }}>
          <span style={{ ...TYPE.meta, color: COLORS.muted }}>{t('mobile.terminalReadOnly')}</span>
        </div>
      )}
      {copying !== null && <MobileCopySheet sessionId={sessionId} terminalText={copying} onClose={() => setCopying(null)} />}
    </div>
  );
}
