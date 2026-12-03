import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptTitles, titleFromJsonl, claudeProjectRoots } from '../transcriptTitle.js';

const line = (o: object) => `${JSON.stringify(o)}\n`;
const msg = (text: string) => line({ type: 'user', message: { content: text } });
const ai = (t: string) => line({ type: 'ai-title', aiTitle: t, sessionId: 's' });

describe('titleFromJsonl', () => {
  it('takes the newest ai-title, and a /rename over it', () => {
    expect(titleFromJsonl(ai('first') + msg('x') + ai('second'))).toBe('second');
    expect(titleFromJsonl(line({ type: 'custom-title', customTitle: '내 이름' }) + ai('later'))).toBe('내 이름');
    expect(titleFromJsonl(msg('no title here'))).toBeUndefined();
    expect(titleFromJsonl('{"type":"ai-title","aiTi')).toBeUndefined(); // cut line
  });
});

describe('TranscriptTitles', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'tt-'));
    const projects = join(root, 'projects');
    mkdirSync(join(projects, '-w-app'), { recursive: true });
    let now = 1_000_000;
    const titles = new TranscriptTitles({ projectRoots: () => [projects], now: () => now });
    return { projects, titles, advance: (ms: number) => { now += ms; } };
  }

  it('finds a transcript by session id and reads its title', () => {
    const { projects, titles } = setup();
    writeFileSync(join(projects, '-w-app', 'abc.jsonl'), msg('hello') + ai('로그인 리팩터링'));
    expect(titles.get('abc')).toBe('로그인 리팩터링');
  });

  it('uses the known path when the hook reported one', () => {
    const { projects, titles } = setup();
    const p = join(projects, '-w-app', 'elsewhere.jsonl');
    writeFileSync(p, ai('경로로 찾은 것'));
    expect(titles.get('not-the-file-name', p)).toBe('경로로 찾은 것');
  });

  it('only reads the tail, and keeps the last title when the tail no longer has one', () => {
    const { projects, titles } = setup();
    const p = join(projects, '-w-app', 'big.jsonl');
    writeFileSync(p, ai('처음 제목') + msg('x'.repeat(10)));
    expect(titles.get('big')).toBe('처음 제목');
    appendFileSync(p, msg('y'.repeat(200 * 1024))); // pushes the title out of the 128 KB tail
    utimesSync(p, new Date(), new Date(Date.now() + 5000));
    expect(titles.get('big')).toBe('처음 제목');
    appendFileSync(p, ai('새 제목'));
    utimesSync(p, new Date(), new Date(Date.now() + 10_000));
    expect(titles.get('big')).toBe('새 제목');
  });

  it('remembers a miss for a while instead of searching on every poll', () => {
    const { projects, titles, advance } = setup();
    expect(titles.get('later')).toBeUndefined();
    writeFileSync(join(projects, '-w-app', 'later.jsonl'), ai('나중에 생김'));
    expect(titles.get('later')).toBeUndefined();
    advance(6 * 60_000);
    expect(titles.get('later')).toBe('나중에 생김');
  });

  it('never throws on a missing root or file', () => {
    const titles = new TranscriptTitles({ projectRoots: () => ['/nonexistent/projects'] });
    expect(titles.get('x')).toBeUndefined();
    expect(titles.get('x', '/nonexistent/file.jsonl')).toBeUndefined();
  });
});

describe('claudeProjectRoots', () => {
  it('lists ~/.claude and ~/.claude-<account> project dirs that exist', () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude-alt1', 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude-empty'), { recursive: true });
    mkdirSync(join(home, '.config'), { recursive: true });
    const roots = claudeProjectRoots({}, home)();
    expect(roots.sort()).toEqual([join(home, '.claude', 'projects'), join(home, '.claude-alt1', 'projects')].sort());
  });
});
