import { delimiter } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  loadRemoteAccessConfig,
  parseTokens,
  verifyToken,
  bearerFromHeaders,
  isRemoteAllowed,
  isLoopbackAddress,
  needsLoopbackListener,
  authorizeRequest,
  createAuthLimiter,
  MIN_TOKEN_CHARS,
} from '../remoteAccess.js';

const LONG = 'a'.repeat(MIN_TOKEN_CHARS);
const OTHER = 'b'.repeat(MIN_TOKEN_CHARS);

function config(over: Partial<Parameters<typeof authorizeRequest>[1]> = {}) {
  return {
    enabled: true,
    host: '0.0.0.0',
    trustLoopback: false,
    tokens: [{ label: 'phone', value: LONG }],
    ticketRoots: ['/work'],
    sshHosts: [],
    ...over,
  } as Parameters<typeof authorizeRequest>[1];
}

describe('needsLoopbackListener', () => {
  it('adds a loopback listener only when bound to one non-loopback interface', () => {
    expect(needsLoopbackListener('100.101.102.103')).toBe(true); // Tailscale only
    expect(needsLoopbackListener('192.168.0.10')).toBe(true);
    expect(needsLoopbackListener('0.0.0.0')).toBe(false);
    expect(needsLoopbackListener('::')).toBe(false);
    expect(needsLoopbackListener('127.0.0.1')).toBe(false);
    expect(needsLoopbackListener('localhost')).toBe(false);
    expect(needsLoopbackListener('::1')).toBe(false);
  });
});

describe('isLoopbackAddress', () => {
  it('recognises v4, v6 and v4-mapped loopback', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) {
      expect(isLoopbackAddress(a)).toBe(true);
    }
  });
  it('rejects a LAN address and an absent address', () => {
    expect(isLoopbackAddress('192.168.1.9')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

describe('parseTokens', () => {
  it('reads the single-token variable', () => {
    expect(parseTokens({ OPEN_ALIVE_TOKEN: LONG })).toEqual([{ label: 'default', value: LONG }]);
  });
  it('reads labelled entries and trims blanks', () => {
    expect(parseTokens({ OPEN_ALIVE_TOKENS: ` phone:${LONG} , ipad:${OTHER} , ` })).toEqual([
      { label: 'phone', value: LONG },
      { label: 'ipad', value: OTHER },
    ]);
  });
  it('accepts a bare value in the list form', () => {
    expect(parseTokens({ OPEN_ALIVE_TOKENS: LONG })).toEqual([{ label: 'token1', value: LONG }]);
  });
});

describe('verifyToken', () => {
  const tokens = [{ label: 'phone', value: LONG }, { label: 'ipad', value: OTHER }];
  it('returns the matching label', () => {
    expect(verifyToken(OTHER, tokens)).toBe('ipad');
  });
  it('returns null for a wrong or absent token', () => {
    expect(verifyToken('c'.repeat(MIN_TOKEN_CHARS), tokens)).toBeNull();
    expect(verifyToken(undefined, tokens)).toBeNull();
    expect(verifyToken('', tokens)).toBeNull();
  });
  it('does not throw on a length mismatch', () => {
    expect(verifyToken('short', tokens)).toBeNull();
  });
});

describe('bearerFromHeaders', () => {
  it('extracts a bearer value case-insensitively', () => {
    expect(bearerFromHeaders({ authorization: `Bearer ${LONG}` })).toBe(LONG);
    expect(bearerFromHeaders({ authorization: `bearer ${LONG}` })).toBe(LONG);
  });
  it('reads the websocket subprotocol form', () => {
    expect(bearerFromHeaders({ 'sec-websocket-protocol': `open-alive.token.${LONG}` })).toBe(LONG);
  });
  it('returns undefined when absent or malformed', () => {
    expect(bearerFromHeaders({})).toBeUndefined();
    expect(bearerFromHeaders({ authorization: LONG })).toBeUndefined();
  });
});

describe('isRemoteAllowed', () => {
  it('allows the ticket surface the app needs', () => {
    expect(isRemoteAllowed('GET', '/api/tickets')).toBe(true);
    expect(isRemoteAllowed('POST', '/api/tickets')).toBe(true);
    expect(isRemoteAllowed('POST', '/api/tickets/t_1/cancel')).toBe(true);
    expect(isRemoteAllowed('POST', '/api/tickets/t_1/reply')).toBe(true);
    expect(isRemoteAllowed('GET', '/api/remote/projects')).toBe(true);
    expect(isRemoteAllowed('GET', '/health')).toBe(true);
    expect(isRemoteAllowed('GET', '/api/claude/models')).toBe(true);
    expect(isRemoteAllowed('GET', '/api/codex/models')).toBe(true);
    expect(isRemoteAllowed('POST', '/api/claude/models')).toBe(false);
  });
  it('denies everything not named, including new routes', () => {
    for (const [m, p] of [
      ['GET', '/api/fs/browse'],
      ['GET', '/api/git/branches'],
      ['POST', '/api/ssh/browse'],
      ['PUT', '/api/projects/names'],
      ['POST', '/api/event'],
      ['DELETE', '/api/agents/x'],
      ['GET', '/api/prompts'],
      ['POST', '/v1/ingest/web'],
      ['GET', '/api/some-future-route'],
      ['GET', '/'],
    ] as const) {
      expect(isRemoteAllowed(m, p), `${m} ${p}`).toBe(false);
    }
  });
  it('does not let a path prefix smuggle a denied route in', () => {
    expect(isRemoteAllowed('GET', '/api/tickets/guide')).toBe(false);
    expect(isRemoteAllowed('POST', '/api/tickets/t_1/evaluate')).toBe(false);
  });
});

describe('authorizeRequest — remote disabled', () => {
  const off = config({ enabled: false, host: '127.0.0.1' });
  it('reports loopback callers as local', () => {
    expect(authorizeRequest({ method: 'GET', pathname: '/api/tickets', headers: {}, remoteAddress: '127.0.0.1' }, off))
      .toEqual({ kind: 'local' });
  });
  it('reports non-loopback callers as remote-denied so per-route gates still answer 403', () => {
    expect(authorizeRequest({ method: 'GET', pathname: '/api/tickets', headers: {}, remoteAddress: '192.168.1.9' }, off))
      .toEqual({ kind: 'untrusted' });
  });
});

describe('authorizeRequest — remote enabled', () => {
  it('rejects a loopback caller with no token: a tunnel makes every remote request look local', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/tickets', headers: {}, remoteAddress: '127.0.0.1' },
      config(),
    );
    expect(out).toMatchObject({ kind: 'reject', status: 401 });
  });
  it('trusts loopback only when explicitly opted in', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/fs/browse', headers: { host: 'localhost:3141' }, remoteAddress: '127.0.0.1' },
      config({ trustLoopback: true }),
    );
    expect(out).toEqual({ kind: 'local' });
  });
  it('does not trust a loopback connection that arrives under a rebound public name', () => {
    // DNS rebinding: evil.example resolves to 127.0.0.1, the browser sends a
    // same-origin request from this machine with Host: evil.example.
    for (const host of ['evil.example:3141', 'evil.example', undefined]) {
      const out = authorizeRequest(
        { method: 'POST', pathname: '/api/settings/mobile/tokens', headers: host ? { host } : {}, remoteAddress: '127.0.0.1' },
        config({ trustLoopback: true }),
      );
      expect(out).toMatchObject({ kind: 'reject', status: 401 });
    }
    for (const host of ['127.0.0.1:3141', '[::1]:3141', 'localhost']) {
      expect(
        authorizeRequest({ method: 'GET', pathname: '/api/tickets', headers: { host }, remoteAddress: '127.0.0.1' }, config({ trustLoopback: true })),
      ).toEqual({ kind: 'local' });
    }
  });
  it('accepts a valid token on a whitelisted route', () => {
    const out = authorizeRequest(
      { method: 'POST', pathname: '/api/tickets', headers: { authorization: `Bearer ${LONG}` }, remoteAddress: '10.0.0.4' },
      config(),
    );
    expect(out).toEqual({ kind: 'token', label: 'phone', fullAccess: false });
  });
  it('answers 403 for a valid token on a route that is not whitelisted', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/fs/browse', headers: { authorization: `Bearer ${LONG}` }, remoteAddress: '10.0.0.4' },
      config(),
    );
    expect(out).toMatchObject({ kind: 'reject', status: 403 });
  });
  it('answers 401 for a bad token', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/tickets', headers: { authorization: `Bearer ${OTHER}` }, remoteAddress: '10.0.0.4' },
      config(),
    );
    expect(out).toMatchObject({ kind: 'reject', status: 401 });
  });
  it('never echoes the offered token back in the error', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/tickets', headers: { authorization: `Bearer ${OTHER}` }, remoteAddress: '10.0.0.4' },
      config(),
    );
    expect(JSON.stringify(out)).not.toContain(OTHER);
  });
});

describe('createAuthLimiter', () => {
  it('locks a source out after repeated failures and recovers after the window', () => {
    let now = 0;
    const limiter = createAuthLimiter({ maxFailures: 3, windowMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) limiter.fail('10.0.0.4');
    expect(limiter.locked('10.0.0.4')).toBe(true);
    expect(limiter.locked('10.0.0.5')).toBe(false);
    now = 1001;
    expect(limiter.locked('10.0.0.4')).toBe(false);
  });
  it('clears the counter on success', () => {
    const limiter = createAuthLimiter({ maxFailures: 2, windowMs: 1000, now: () => 0 });
    limiter.fail('x');
    limiter.succeed('x');
    limiter.fail('x');
    expect(limiter.locked('x')).toBe(false);
  });
  it('answers 429 while locked out', () => {
    const limiter = createAuthLimiter({ maxFailures: 1, windowMs: 1000, now: () => 0 });
    const req = { method: 'GET', pathname: '/api/tickets', headers: { authorization: `Bearer ${OTHER}` }, remoteAddress: '10.0.0.9' };
    expect(authorizeRequest(req, config(), limiter)).toMatchObject({ kind: 'reject', status: 401 });
    expect(authorizeRequest(req, config(), limiter)).toMatchObject({ kind: 'reject', status: 429 });
  });
});

describe('loadRemoteAccessConfig', () => {
  it('defaults to loopback with remote off', () => {
    const r = loadRemoteAccessConfig({});
    expect(r).toMatchObject({ ok: true, config: { enabled: false, host: '127.0.0.1' } });
  });
  it('refuses a non-loopback host without remote mode', () => {
    const r = loadRemoteAccessConfig({ OPEN_ALIVE_HOST: '0.0.0.0' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toContain('OPEN_ALIVE_REMOTE');
  });
  it('refuses remote mode without a token', () => {
    const r = loadRemoteAccessConfig({ OPEN_ALIVE_REMOTE: '1', OPEN_ALIVE_TICKET_ROOTS: '/work' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toContain('OPEN_ALIVE_TOKEN');
  });
  it('refuses a short token', () => {
    const r = loadRemoteAccessConfig({ OPEN_ALIVE_REMOTE: '1', OPEN_ALIVE_TOKEN: 'short', OPEN_ALIVE_TICKET_ROOTS: '/work' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toMatch(/24|characters/);
  });
  it('refuses remote mode without a ticket-root allowlist', () => {
    const r = loadRemoteAccessConfig({ OPEN_ALIVE_REMOTE: '1', OPEN_ALIVE_TOKEN: LONG });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toContain('OPEN_ALIVE_TICKET_ROOTS');
  });
  it('accepts a complete remote configuration and binds all interfaces by default', () => {
    const r = loadRemoteAccessConfig({
      OPEN_ALIVE_REMOTE: '1',
      OPEN_ALIVE_TOKEN: LONG,
      OPEN_ALIVE_TICKET_ROOTS: ['/work', '/src'].join(delimiter),
      OPEN_ALIVE_REMOTE_SSH_HOSTS: 'build.local',
    });
    expect(r).toMatchObject({
      ok: true,
      config: { enabled: true, host: '0.0.0.0', trustLoopback: false, ticketRoots: ['/work', '/src'], sshHosts: ['build.local'] },
    });
  });
  it('keeps an explicit host in remote mode', () => {
    const r = loadRemoteAccessConfig({
      OPEN_ALIVE_REMOTE: '1', OPEN_ALIVE_HOST: '100.64.0.1',
      OPEN_ALIVE_TOKEN: LONG, OPEN_ALIVE_TICKET_ROOTS: '/work',
    });
    expect(r).toMatchObject({ ok: true, config: { host: '100.64.0.1' } });
  });
});

describe('local full-access token', () => {
  const LOCAL = 'l'.repeat(MIN_TOKEN_CHARS);
  const withLocal = () => config({ localToken: LOCAL });

  it('bypasses the route whitelist so hooks and the local dashboard keep working', () => {
    const out = authorizeRequest(
      { method: 'POST', pathname: '/api/event', headers: { authorization: `Bearer ${LOCAL}` }, remoteAddress: '127.0.0.1' },
      withLocal(),
    );
    expect(out).toEqual({ kind: 'token', label: 'local', fullAccess: true });
  });

  it('is still a token, so a caller without it is refused even on loopback', () => {
    expect(
      authorizeRequest({ method: 'POST', pathname: '/api/event', headers: {}, remoteAddress: '127.0.0.1' }, withLocal()),
    ).toMatchObject({ kind: 'reject', status: 401 });
  });

  it('does not grant full access to a device token', () => {
    const out = authorizeRequest(
      { method: 'POST', pathname: '/api/event', headers: { authorization: `Bearer ${LONG}` }, remoteAddress: '10.0.0.4' },
      withLocal(),
    );
    expect(out).toMatchObject({ kind: 'reject', status: 403 });
  });
});

describe('?token= bootstrap for the served dashboard', () => {
  const LOCAL = 'l'.repeat(MIN_TOKEN_CHARS);
  it('accepts a query token for the UI shell, which has no way to set a header', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/', headers: {}, remoteAddress: '127.0.0.1', searchToken: LOCAL },
      config({ localToken: LOCAL }),
    );
    expect(out).toMatchObject({ kind: 'token', fullAccess: true });
  });
  it('refuses a query token on an API route — URLs end up in logs and referrers', () => {
    const out = authorizeRequest(
      { method: 'GET', pathname: '/api/tickets', headers: {}, remoteAddress: '10.0.0.4', searchToken: LONG },
      config(),
    );
    expect(out).toMatchObject({ kind: 'reject', status: 401 });
  });
});

/**
 * A browser cannot put a header on a navigation or on a `<script src>`, so the
 * shell and its bundle have to be reachable without one. Everything the shell
 * then *asks for* is still gated — which is where the data actually lives.
 */
describe('the served dashboard shell is public in remote mode', () => {
  it('serves the document and its assets without a token', () => {
    for (const path of ['/', '/index.html', '/assets/index-abc123.js', '/favicon.svg']) {
      expect(
        authorizeRequest({ method: 'GET', pathname: path, headers: {}, remoteAddress: '10.0.0.4' }, config()),
        path,
      ).toEqual({ kind: 'public' });
    }
  });

  it('still refuses every API route without a token', () => {
    for (const path of ['/api/tickets', '/api/prompts', '/health', '/v1/ingest/web', '/ws']) {
      expect(
        authorizeRequest({ method: 'GET', pathname: path, headers: {}, remoteAddress: '10.0.0.4' }, config()),
        path,
      ).toMatchObject({ kind: 'reject' });
    }
  });

  it('is read-only: a non-GET to a shell path still needs a token', () => {
    expect(
      authorizeRequest({ method: 'POST', pathname: '/', headers: {}, remoteAddress: '10.0.0.4' }, config()),
    ).toMatchObject({ kind: 'reject', status: 401 });
  });

  it('lets a token through on the same path, so ?token= bootstrap still works', () => {
    expect(
      authorizeRequest(
        { method: 'GET', pathname: '/', headers: {}, remoteAddress: '127.0.0.1', searchToken: 'l'.repeat(MIN_TOKEN_CHARS) },
        config({ localToken: 'l'.repeat(MIN_TOKEN_CHARS) }),
      ),
    ).toMatchObject({ kind: 'token', fullAccess: true });
  });
});

describe('a device token on a shell path', () => {
  it('still gets the page — the shell is public either way', () => {
    // Pasting the device token into the URL used to 403 the document, so the
    // page that would have asked for the token never loaded.
    const out = authorizeRequest(
      { method: 'GET', pathname: '/', headers: {}, remoteAddress: '10.0.0.4', searchToken: LONG },
      config(),
    );
    expect(out).toEqual({ kind: 'public' });
  });

  it('does not extend that to the API', () => {
    expect(
      authorizeRequest(
        { method: 'GET', pathname: '/api/fs/browse', headers: { authorization: `Bearer ${LONG}` }, remoteAddress: '10.0.0.4' },
        config(),
      ),
    ).toMatchObject({ kind: 'reject', status: 403 });
  });
});

describe('the lockout counts guesses, not first visits', () => {
  const req = (token?: string) => ({
    method: 'GET' as const,
    pathname: '/api/tickets',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    remoteAddress: '10.0.0.7',
  });

  it('does not lock a caller out for arriving without a token', () => {
    // A page load fires a dozen requests before the user has pasted anything.
    // Counting those as failed guesses locked the visitor out of their own
    // dashboard for a minute, exactly when they were about to authenticate.
    const limiter = createAuthLimiter({ maxFailures: 3, windowMs: 1000, now: () => 0 });
    for (let i = 0; i < 10; i++) authorizeRequest(req(), config(), limiter);
    expect(authorizeRequest(req(LONG), config(), limiter)).toEqual({ kind: 'token', label: 'phone', fullAccess: false });
  });

  it('still locks out someone offering wrong tokens', () => {
    const limiter = createAuthLimiter({ maxFailures: 3, windowMs: 1000, now: () => 0 });
    for (let i = 0; i < 3; i++) authorizeRequest(req(OTHER), config(), limiter);
    expect(authorizeRequest(req(LONG), config(), limiter)).toMatchObject({ kind: 'reject', status: 429 });
  });
});
