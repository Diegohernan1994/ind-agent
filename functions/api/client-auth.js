import { checkRateLimit, getClientIp } from './_shared.js';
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

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function onRequestGet({ request, env }) {
  if (!env?.DB) {
    return Response.json({ ok: true, authenticated: false, dbReady: false }, { status: 200, headers: NO_STORE });
  }
  const session = await getAuthenticatedClient(request, env);
  if (!session) {
    return Response.json({ ok: true, authenticated: false, dbReady: true }, { status: 200, headers: NO_STORE });
  }
  const url = new URL(request.url);
  const includeAll = url.searchParams.get('history') === 'all';
  const messages = await listClientMessages(env.DB, session.account.id, 60);
  const allMessages = includeAll ? await listAllClientMessages(env.DB, session.account.id, 250) : undefined;
  return Response.json(
    {
      ok: true,
      authenticated: true,
      dbReady: true,
      client: session.profile,
      messages,
      ...(includeAll ? { allMessages } : {}),
    },
    { status: 200, headers: NO_STORE }
  );
}

export async function onRequestPost({ request, env }) {
  if (!env?.DB) {
    return Response.json(
      { ok: false, error: 'Database (D1) is not configured yet.' },
      { status: 503, headers: NO_STORE }
    );
  }

  const ip = getClientIp(request);
  const rate = checkRateLimit(`client-auth:${ip}`, 20, 10 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { ok: false, error: 'Too many attempts. Please wait a moment and try again.' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rate.retryAfterSec) } }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON.' }, { status: 400, headers: NO_STORE });
  }

  const action = String(body?.action || '').trim();

  if (action === 'register') {
    const res = await registerClientAccount(env.DB, {
      full_name: body.full_name || body.name || '',
      email: body.email || '',
      password: body.password || '',
      phone: body.phone || '',
      city: body.city || '',
      initialMessages: Array.isArray(body.messages) ? body.messages : [],
    });
    if (!res.ok) {
      return Response.json({ ok: false, error: res.error }, { status: res.status || 400, headers: NO_STORE });
    }
    return Response.json(
      { ok: true, authenticated: true, client: res.profile, messages: res.messages },
      {
        status: 201,
        headers: {
          ...NO_STORE,
          'Set-Cookie': makeClientCookie(request, res.token),
        },
      }
    );
  }

  if (action === 'login') {
    const res = await loginClientAccount(env.DB, {
      email: body.email || '',
      password: body.password || '',
    });
    if (!res.ok) {
      return Response.json({ ok: false, error: res.error }, { status: res.status || 401, headers: NO_STORE });
    }
    return Response.json(
      { ok: true, authenticated: true, client: res.profile, messages: res.messages },
      {
        status: 200,
        headers: {
          ...NO_STORE,
          'Set-Cookie': makeClientCookie(request, res.token),
        },
      }
    );
  }

  if (action === 'logout') {
    const session = await getAuthenticatedClient(request, env);
    if (session?.token) {
      await logoutClientSession(env.DB, session.token);
    }
    return Response.json(
      { ok: true, authenticated: false },
      {
        status: 200,
        headers: {
          ...NO_STORE,
          'Set-Cookie': makeClientCookie(request, '', 0),
        },
      }
    );
  }

  if (action === 'reset_chat') {
    const session = await getAuthenticatedClient(request, env);
    if (!session) {
      return Response.json({ ok: false, error: 'Please sign in first.' }, { status: 401, headers: NO_STORE });
    }
    await archiveClientMessages(env.DB, session.account.id);
    return Response.json({ ok: true, messages: [] }, { status: 200, headers: NO_STORE });
  }

  return Response.json({ ok: false, error: 'Unsupported action.' }, { status: 400, headers: NO_STORE });
}
