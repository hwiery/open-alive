import '@testing-library/jest-dom/vitest';
import '@open-alive/i18n';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { MobileCopySheet } from '../MobileCopySheet.tsx';

const LONG = Array.from({ length: 5000 }, (_, i) => `줄 ${i}`).join('\n');
const ITEMS = [
  { itemId: 'a', kind: 'user', occurredAt: 1, confidence: 'exact', text: '표로 정리해줘' },
  { itemId: 'b', kind: 'tool-call', occurredAt: 2, confidence: 'exact', toolName: 'Bash', detail: 'noise' },
  { itemId: 'c', kind: 'user', occurredAt: 3, confidence: 'exact', text: '<system-reminder>noise</system-reminder>' },
  { itemId: 'd', kind: 'assistant', occurredAt: 4, confidence: 'exact', text: LONG },
];

let copied: string[];
let allow: boolean;
beforeEach(() => {
  copied = [];
  allow = true;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: ITEMS }), { status: 200 })));
  // jsdom, like a phone on plain http, has no navigator.clipboard: the command is what runs.
  document.execCommand = vi.fn(() => {
    const el = document.activeElement as HTMLTextAreaElement;
    if (allow) copied.push(el.value.slice(el.selectionStart, el.selectionEnd));
    return allow;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const COPY = /^(복사|Copy)$/;

describe('MobileCopySheet', () => {
  it('puts the newest message first and copies all of it, folded or not', async () => {
    render(<MobileCopySheet sessionId="s1" terminalText="" onClose={() => {}} />);
    const [first] = await screen.findAllByRole('article');
    expect(first!.textContent!.length).toBeLessThan(1000);
    fireEvent.click(within(first!).getByRole('button', { name: COPY }));
    expect(await screen.findByRole('status')).toHaveTextContent(String(LONG.length));
    expect(copied).toEqual([LONG]);
  });

  it('copies the whole conversation in order, without tool calls or injected notices', async () => {
    render(<MobileCopySheet sessionId="s1" terminalText="" onClose={() => {}} />);
    expect(await screen.findAllByRole('article')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /전체 복사|Copy all/ }));
    await screen.findByRole('status');
    expect(copied[0]!.indexOf('표로 정리해줘')).toBeLessThan(copied[0]!.indexOf('줄 0'));
    expect(copied[0]).not.toContain('noise');
  });

  it('offers only the terminal text for a session without a conversation', async () => {
    render(<MobileCopySheet sessionId={null} terminalText="$ ls" onClose={() => {}} />);
    expect(screen.getByRole('textbox')).toHaveValue('$ ls');
    fireEvent.click(screen.getByRole('button', { name: /전체 복사|Copy all/ }));
    await screen.findByRole('status');
    expect(copied).toEqual(['$ ls']);
  });

  it('says so when the browser refuses', async () => {
    allow = false;
    render(<MobileCopySheet sessionId={null} terminalText="x" onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /전체 복사|Copy all/ }));
    expect(await screen.findByRole('status')).toHaveTextContent(/복사하지 못|Could not copy/);
  });
});
