import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useIsPhone } from '../useIsPhone.ts';

afterEach(() => vi.unstubAllGlobals());

/** Answers the two features the query uses, for a device of this width and pointer. */
function stubDevice(width: number, pointer: 'coarse' | 'fine') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.split(',').some((part) => {
      const max = /max-width:\s*(\d+)px/.exec(part);
      if (max) return width <= Number(max[1]);
      return part.includes(`pointer: ${pointer}`);
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('useIsPhone', () => {
  it.each([
    ['phone', 390, 'coarse', true],
    ['phone on its side', 844, 'coarse', true],
    ['11" tablet', 834, 'coarse', true],
    ['11" tablet on its side', 1194, 'coarse', true],
    ['PC', 1440, 'fine', false],
    ['narrow PC window', 600, 'fine', true],
  ] as const)('%s (%ipx, %s) -> %s', (_name, width, pointer, expected) => {
    stubDevice(width, pointer);
    expect(renderHook(() => useIsPhone()).result.current).toBe(expected);
  });
});
