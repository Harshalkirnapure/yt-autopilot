import type { FastifyInstance } from 'fastify';
import { clearSessionCookie, resolveCredential, setSessionCookie } from '../auth.js';
import { unauthorized } from '../utils/errors.js';
import { requireString } from '../utils/validate.js';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Sign in with an API token; the response sets the signed session cookie. The name comes from the
   * credential (APPROVER_NAME or one of APPROVER_TOKENS), never from the body: a typed name would
   * make the audit trail's "who approved" unverified.
   */
  app.post('/api/login', async (request, reply) => {
    const body = request.body;
    const token = requireString(body, 'token', { maxLength: 200, label: 'token' });
    const credential = resolveCredential(token);
    if (!credential) throw unauthorized('That API token is not valid.');

    setSessionCookie(reply, credential.name);
    return { authenticated: true, approver: credential.name };
  });

  /**
   * Browser sign-in. A link cannot POST, and the OAuth flow needs the session cookie before it
   * starts, so this sets the cookie from `?token=` and forwards to `next`.
   */
  app.get('/api/login', async (request, reply) => {
    const query = request.query as { token?: string; next?: string };
    const token = typeof query.token === 'string' ? query.token.trim() : '';
    if (token === '') throw unauthorized('Add ?token=<API token> to the sign-in link.');
    const credential = resolveCredential(token);
    if (!credential) throw unauthorized('That API token is not valid.');

    setSessionCookie(reply, credential.name);
    // A same-site path only: an absolute URL would let the link forward the session anywhere.
    const next =
      typeof query.next === 'string' && query.next.startsWith('/') && !query.next.startsWith('//')
        ? query.next
        : null;
    if (next) return reply.redirect(next);
    return { authenticated: true, approver: credential.name };
  });

  app.post('/api/logout', async (_request, reply) => {
    clearSessionCookie(reply);
    return { authenticated: false };
  });

  /** Lets the SPA decide whether to show the sign-in screen. */
  app.get('/api/session', async (request) => ({
    authenticated: Boolean(request.session),
    approver: request.session?.name ?? null,
  }));
}
