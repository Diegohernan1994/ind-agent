import { checkRateLimit, getClientIp } from './_shared.js';
import { buildSecurityHeaders, sanitizeText } from './_crm_security.js';
import {
  archiveClientMessages,
  getAuthenticatedClient,
  listAllClientMessages,
  listClientMessages,
  loginClientAccount,
  logoutClientSession,
  makeClientCookie,
  registerClientAccount,
} from './_client_db.js';

const MAX_BYTES = 16384;

function respond(request, status, payload, extraHeaders = {}) {
  return Response.json(payload, {
    status,
    headers: buildSecurityHeaders(request, extraHeaders),
  });
}

function isSameOrigin(request) {
  const reqOrigin = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  if (origin) return origin === reqOrigin;
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return false;
  const referer = request.headers.get('referer');
  if (referer) {
    try {
      return new URL(referer).origin === reqOrigin;
    } catch {
      return false;
    }
  }
  return true;
}

export async function onRequestGet({ request, env }) {
  if (!env?.DB) {
    return respond(request, 200, { ok: true, authenticated: false, dbReady: false });
  }
  try {
    const session = await getAuthenticatedClient(request, env);
    if (!session) {
      return respond(request, 200, { ok: true, authenticated: false, dbReady: true });
    }
    const url = new URL(request.url);
    const includeAll = url.searchParams.get('history') === 'all';
    const messages = await listClientMessages(env.DB, session.account.id, 60);
    const allMessages = includeAll ? await listAllClientMessages(env.DB, session.account.id, 250) : undefined;
    return respond(request, 200, {
      ok: true,
      authenticated: true,
      dbReady: true,
      client: session.profile,
      messages,
      ...(includeAll ? { allMessages } : {}),
    });
  } catch {
    return respond(request, 503, { ok: false, error: 'Account service temporarily unavailable.' });
  }
}

export async function onRequestPost({ request, env }) {
  if (!env?.DB) {
    return respond(request, 503, { ok: false, error: 'Database (D1) is not configured yet.' });
  }

  const ip = getClientIp(request);
  const rate = checkRateLimit(`client-auth:${ip}`, 20, 10 * 60 * 1000);
  if (!rate.allowed) {
    return respond(
      request,
      429,
      { ok: false, error: 'Too many attempts. Please wait a moment and try again.' },
      { 'Retry-After': String(rate.retryAfterSec) }
    );
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > MAX_BYTES) {
    return respond(request, 413, { ok: false, error: 'Payload too large.' });
  }

  let body;
  try {
    body = JSON.parse(rawText);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return respond(request, 400, { ok: false, error: 'Invalid JSON.' });
    }
  } catch {
    return respond(request, 400, { ok: false, error: 'Invalid JSON.' });
  }

  const action = String(body?.action || '').trim();

  try {
    if (action === 'register') {
      const cleanEmail = sanitizeText(body.email || '', 180).toLowerCase();
      if (cleanEmail) {
        const emailRate = checkRateLimit(`client-auth:email:${cleanEmail}`, 10, 15 * 60 * 1000);
        if (!emailRate.allowed) {
          return respond(
            request,
            429,
            { ok: false, error: 'Too many attempts for this email. Please wait a moment and try again.' },
            { 'Retry-After': String(emailRate.retryAfterSec) }
          );
        }
      }
      const res = await registerClientAccount(
        env.DB,
        {
          full_name: body.full_name || body.name || '',
          email: body.email || '',
          password: body.password || '',
          phone: body.phone || '',
          city: body.city || '',
          initialMessages: Array.isArray(body.messages) ? body.messages : [],
        },
        undefined,
        env
      );
      if (!res.ok) {
        return respond(request, res.status || 400, { ok: false, error: res.error });
      }
      return respond(
        request,
        201,
        { ok: true, authenticated: true, client: res.profile, messages: res.messages },
        { 'Set-Cookie': makeClientCookie(request, res.token) }
      );
    }

    if (action === 'login') {
      const cleanEmail = sanitizeText(body.email || '', 180).toLowerCase();
      if (cleanEmail) {
        const emailRate = checkRateLimit(`client-auth:email:${cleanEmail}`, 10, 15 * 60 * 1000);
        if (!emailRate.allowed) {
          return respond(
            request,
            429,
            { ok: false, error: 'Too many login attempts for this email. Please wait and try again.' },
            { 'Retry-After': String(emailRate.retryAfterSec) }
          );
        }
      }
      const res = await loginClientAccount(env.DB, {
        email: body.email || '',
        password: body.password || '',
      });
      if (!res.ok) {
        return respond(request, res.status || 401, { ok: false, error: res.error });
      }
      return respond(
        request,
        200,
        { ok: true, authenticated: true, client: res.profile, messages: res.messages },
        { 'Set-Cookie': makeClientCookie(request, res.token) }
      );
    }

    if (action === 'logout') {
      if (!isSameOrigin(request)) {
        return respond(request, 403, { ok: false, error: 'Cross-origin request rejected.' });
      }
      const session = await getAuthenticatedClient(request, env);
      if (session?.token) {
        await logoutClientSession(env.DB, session.token);
      }
      return respond(
        request,
        200,
        { ok: true, authenticated: false },
        { 'Set-Cookie': makeClientCookie(request, '', 0) }
      );
    }

    if (action === 'reset_chat') {
      if (!isSameOrigin(request)) {
        return respond(request, 403, { ok: false, error: 'Cross-origin request rejected.' });
      }
      const session = await getAuthenticatedClient(request, env);
      if (!session) {
        return respond(request, 401, { ok: false, error: 'Please sign in first.' });
      }
      await archiveClientMessages(env.DB, session.account.id);
      return respond(request, 200, { ok: true, messages: [] });
    }

    return respond(request, 400, { ok: false, error: 'Unsupported action.' });
  } catch (err) {
    return respond(request, 500, { ok: false, error: err?.message || 'Unable to complete account request.' });
  }
}
