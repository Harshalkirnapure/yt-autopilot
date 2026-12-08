import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { unauthorized } from './utils/errors.js';

export const SESSION_COOKIE = 'yt_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** Session ids carry their kind, so an audit line says how the actor authenticated. */
const SESSION_PREFIX = 'cookie:';
const TOKEN_PREFIX = 'token:';

export interface SessionIdentity {
  /**
   * Immutable display name of the credential that authenticated this request. Never a value typed
   * into a form: /api/login cannot choose it. Stored as `approved_by` and in the audit trail.
   */
  name: string;
  /** Opaque id of this session (or of the token credential), recorded on every audit line. */
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    session: SessionIdentity | null;
  }
}

/** Constant-time comparison that also hides the input length. */
function safeEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

/**
 * The identity a token authenticates, or null. `API_TOKEN` is the operator's credential and is
 * recorded as `APPROVER_NAME`; `APPROVER_TOKENS` gives any additional approver their own token,
 * which is the only way the trail can name more than one person. The name is a property of the
 * credential, never of the request body — that is what makes the actor column evidence.
 */
export function resolveCredential(token: string): { name: string; sessionId: string } | null {
  if (token.length === 0) return null;

  if (safeEqual(token, config.apiToken)) {
    return { name: config.approverName, sessionId: `${TOKEN_PREFIX}${config.approverName}` };
  }
  for (const credential of config.approverTokens) {
    if (safeEqual(token, credential.token)) {
      return { name: credential.name, sessionId: `${TOKEN_PREFIX}${credential.name}` };
    }
  }
  return null;
}

function sign(payload: string): string {
  return createHmac('sha256', config.apiToken).update(payload).digest('base64url');
}

/** Signed cookie: the API token itself never leaves the server. */
function createSessionValue(name: string, sessionId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ name, sid: sessionId, exp: Date.now() + SESSION_TTL_MS }),
    'utf8',
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function decodeSessionValue(raw: string): SessionIdentity | null {
  const [payload, signature] = raw.split('.');
  if (!payload || !signature || !safeEqual(signature, sign(payload))) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      name?: unknown;
      sid?: unknown;
      exp?: unknown;
    };
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    // A session with no id cannot be attributed to anything, so it is not a session. Cookies
    // minted before session ids existed are therefore rejected: signing in again replaces them.
    if (typeof parsed.sid !== 'string' || !parsed.sid.startsWith(SESSION_PREFIX)) return null;
    // Only this server mints these cookies (the signature above proves it), so a missing name is a
    // malformed cookie rather than a request that needs one guessed from config.
    if (typeof parsed.name !== 'string' || parsed.name === '') return null;

    return { name: parsed.name, sessionId: parsed.sid };
  } catch {
    return null;
  }
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/** Bearer token for scripts/curl, or the browser's signed session cookie. */
export function readSession(request: FastifyRequest): SessionIdentity | null {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')) {
    const credential = resolveCredential(authorization.slice(7).trim());
    if (credential) return credential;
  }

  const raw = readCookie(request.headers.cookie, SESSION_COOKIE);
  return raw ? decodeSessionValue(raw) : null;
}

/** Mints the cookie and returns the session id that goes onto audit lines. */
export function setSessionCookie(reply: FastifyReply, name: string): string {
  const sessionId = `${SESSION_PREFIX}${randomUUID()}`;
  reply.header(
    'set-cookie',
    [
      `${SESSION_COOKIE}=${createSessionValue(name, sessionId)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      ...(config.publicBaseUrl.startsWith('https:') ? ['Secure'] : []),
    ].join('; '),
  );
  return sessionId;
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

export interface AuditActor {
  actor: string;
  /** `cookie:<uuid>` or `token:<name>`: the authenticated credential behind `actor`. */
  actorSession: string;
  /** Client IP as this server saw it (the proxy's address when one forwards requests). */
  actorIp: string;
}

/**
 * Provenance for an audit line: the credential's name, the session/token id, and the request's
 * network origin. Width matters more than length here — the name alone cannot show that two people
 * share a token, but the credential id and the IP can.
 */
export function auditActor(request: FastifyRequest): AuditActor {
  const session = request.session;
  // Every caller is behind `authenticate`, so this is a wiring bug. Falling back to
  // `APPROVER_NAME` here would write a name with no credential behind it, which is exactly what
  // the provenance columns exist to prevent.
  if (!session) throw new Error('auditActor() needs an authenticated request.');

  return { actor: session.name, actorSession: session.sessionId, actorIp: request.ip };
}

/** Reachable without a session: the SPA shell, health checks, sign-in and the OAuth redirect. */
const PUBLIC_ROUTES = new Set([
  '/api/health',
  '/api/login',
  '/api/logout',
  '/api/session',
  '/api/youtube/callback',
]);

/**
 * Every other /api route needs a valid session. This is deliberately an allowlist: a new route
 * is protected by default instead of silently shipping open.
 */
export async function authenticate(request: FastifyRequest): Promise<void> {
  request.session = readSession(request);

  const pathname = (request.url.split('?')[0] ?? '').replace(/\/+$/, '');
  if (!pathname.startsWith('/api/') || PUBLIC_ROUTES.has(pathname)) return;
  if (request.session) return;

  throw unauthorized(
    'Sign in first: POST /api/login with the API token, or send "Authorization: Bearer <token>".',
  );
}
