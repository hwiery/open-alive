import { describe, it, expect } from 'vitest';
import { bufferText } from '../terminalText.ts';

const buffer = (rows: Array<[string, boolean?]>) => ({
  length: rows.length,
  getLine: (y: number) => rows[y] && {
    isWrapped: rows[y]![1] ?? false,
    translateToString: (trim?: boolean) => (trim ? rows[y]![0].trimEnd() : rows[y]![0]),
  },
});

describe('bufferText', () => {
  it('rejoins soft-wrapped rows, keeping a space at the seam', () => {
    expect(bufferText(buffer([['one two '], ['three   ', true], ['next    ']]))).toBe('one two three\nnext');
  });
  it('keeps blank rows inside and drops the unused ones below', () => {
    expect(bufferText(buffer([['a  '], ['   '], ['b  '], ['   '], ['   ']]))).toBe('a\n\nb');
  });
});
