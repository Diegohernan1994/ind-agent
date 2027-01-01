import { checkRateLimit, getClientIp, getEnv } from './_shared.js';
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
import {
  consumePasswordResetToken,
  createPasswordResetToken,
  sendPasswordResetEmail,
} from './_password_reset.js';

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
          guestSessionId: typeof body.guestSessionId === 'string' ? body.guestSessionId : '',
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
        {
          ok: true,
          authenticated: true,
          client: res.profile,
          messages: res.messages,
          migratedGuestMessages: res.migratedGuestMessages || 0,
        },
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
        guestSessionId: typeof body.guestSessionId === 'string' ? body.guestSessionId : '',
      });
      if (!res.ok) {
        return respond(request, res.status || 401, { ok: false, error: res.error });
      }
      return respond(
        request,
        200,
        {
          ok: true,
          authenticated: true,
          client: res.profile,
          messages: res.messages,
          migratedGuestMessages: res.migratedGuestMessages || 0,
        },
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

    if (action === 'request_reset') {
      const cleanEmail = sanitizeText(body.email || '', 180).toLowerCase();
      const lang = body.lang === 'en' ? 'en' : 'es';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return respond(request, 400, {
          ok: false,
          error: lang === 'es' ? 'Ingresa un correo electrónico válido.' : 'Please enter a valid email address.',
        });
      }
      const emailRate = checkRateLimit(`client-reset:email:${cleanEmail}`, 5, 15 * 60 * 1000);
      if (!emailRate.allowed) {
        return respond(
          request,
          429,
          { ok: false, error: lang === 'es' ? 'Demasiadas solicitudes. Espera unos minutos.' : 'Too many reset requests. Please wait a few minutes.' },
          { 'Retry-After': String(emailRate.retryAfterSec) }
        );
      }

      const account = await env.DB
        .prepare(`SELECT id, tenant_id, email, full_name FROM client_accounts WHERE tenant_id = 'ind-main' AND lower(email) = lower(?) LIMIT 1`)
        .bind(cleanEmail)
        .first()
        .catch(() => null);

      // Compute emailConfigured independently of whether the email exists to avoid account enumeration.
      const emailConfigured = Boolean(getEnv(env, 'RESEND_API_KEY'));
      if (account) {
        const { rawToken } = await createPasswordResetToken(env.DB, {
          tenantId: account.tenant_id,
          subjectType: 'client',
          subjectId: account.id,
          email: account.email,
        });
        const origin = new URL(request.url).origin;
        const resetUrl = `${origin}/mi-cuenta/?reset_token=${encodeURIComponent(rawToken)}`;
        await sendPasswordResetEmail(env, {
          to: account.email,
          name: account.full_name,
          resetUrl,
          lang,
          subjectType: 'client',
        });
      }

      return respond(request, 200, {
        ok: true,
        emailConfigured,
        message: lang === 'es'
          ? 'Si el correo está registrado, enviamos un enlace para restablecer tu contraseña (válido por 1 hora).'
          : 'If that email is registered, we sent a password reset link (valid for 1 hour).',
      });
    }

    if (action === 'confirm_reset') {
      const res = await consumePasswordResetToken(env.DB, {
        rawToken: body.token || '',
        subjectType: 'client',
        newPassword: body.password || '',
      });
      if (!res.ok) {
        return respond(request, res.status || 400, { ok: false, error: res.error });
      }
      return respond(
        request,
        200,
        { ok: true, message: body.lang === 'en' ? 'Password updated. You can sign in now.' : 'Contraseña actualizada. Ya puedes iniciar sesión.' },
        { 'Set-Cookie': makeClientCookie(request, '', 0) }
      );
    }

    return respond(request, 400, { ok: false, error: 'Unsupported action.' });
  } catch (err) {
    return respond(request, 500, { ok: false, error: err?.message || 'Unable to complete account request.' });
  }
}
