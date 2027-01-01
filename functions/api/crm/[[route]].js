/**
 * Catch-all Cloudflare Pages Function for IND AI Desk CRM (/api/crm/*).
 * Requires Cloudflare D1 binding named "DB".
 *
 * Explicit CSRF exemptions:
 *  - POST /api/crm/auth/setup           (only if ALLOW_SETUP=1 and 0 users in D1)
 *  - POST /api/crm/auth/login           (unauthenticated credential exchange)
 *  - POST /api/crm/webhook/leads/*      (HMAC-SHA256 + timestamp + event-id anti-replay)
 *  - POST /api/crm/webhook/analytics/*  (HMAC-SHA256 + timestamp + event-id anti-replay)
 */

import { askCrmCopilot, resolveContact } from '../_crm_answers.js';
import { validateFields } from '../_crm_identity.js';
import {
  askAdminMemoryCopilot,
  draftFirstResponse,
  synthesizeSpeechCloudflare,
  transcribeAudioCloudflare,
} from '../_crm_copilot.js';
import { startRepTurn, decideRepTurn } from '../_rep_turn.js';
import { changeAudience, deleteMemory, listAllMemoriesForAdmin } from '../_ai_memory.js';
import { getAgentConversationDetail, listAgentConversations } from '../_client_db.js';
import {
  addLeadNote,
  clearRepPanelMessages,
  countLeads,
  countUsers,
  createLead,
  createSalesRep,
  createSession,
  createSupportTicket,
  createTask,
  createUser,
  deleteLead,
  deleteSession,
  ensureDefaultTenant,
  exportLeadBatches,
  getCaliforniaHour,
  getCrmAnalytics,
  getLead,
  getRepActivitySnapshot,
  getSalesRepById,
  getSession,
  getTenant,
  getUserByUsername,
  listAuditLogs,
  logAuditEvent,
  getWebAnalytics,
  listLeads,
  listRecentCallClicks,
  listRepPanelMessages,
  listRepPanels,
  listSalesReps,
  listSupportTickets,
  listTasks,
  listWebhookEvents,
  notifyLeadAssigned,
  recordCallClick,
  recordVisit,
  resolveOwner,
  upsertRepUserAccount,
  VALID_LEAD_STATUSES,
  VALID_PRIORITIES,
  VALID_TASK_STATUSES,
  registerWebhookEventAtomic,
  rotateWebhookSecret,
  syncClientAccountFromLead,
  updateLead,
  updateSalesRep,
  updateSupportTicketStatus,
  updateTask,
} from '../_crm_db.js';
import {
  buildSecurityHeaders,
  computeWebhookSignature,
  generateToken,
  jsonResponse,
  makeSessionCookie,
  parseCookie,
  sanitizeText,
  SESSION_COOKIE_NAME,
  timingSafeEqual,
  verifyPassword,
  verifyWebhookRequest,
} from '../_crm_security.js';
import { checkRateLimit, getClientIp, getEnv } from '../_shared.js';
import {
  consumePasswordResetToken,
  createPasswordResetToken,
  sendPasswordResetEmail,
} from '../_password_reset.js';

const CSV_FIELDS = [
  'id', 'name', 'email', 'phone', 'company', 'status', 'priority', 'deal_value',
  'interest', 'source', 'city', 'website', 'message', 'ai_summary', 'page_url',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'assigned_to', 'submission_date_time', 'created_at',
];

function csvEscape(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function leadError(db, tid, data, leadId) {
  const error = validateFields(data);
  if (error) return error;
  if ('status' in data && !VALID_LEAD_STATUSES.includes(data.status)) return 'Invalid stage.';
  if ('priority' in data && !VALID_PRIORITIES.includes(data.priority)) return 'Invalid priority.';
  if (data.assigned_to) {
    const owner = await resolveOwner(db, tid, data.assigned_to, data.owner_id);
    if (owner) data.assigned_to = owner.name;
    else if (!leadId || data.owner_id || (await getLead(db, tid, leadId))?.assigned_to !== data.assigned_to) {
      return 'Choose one active sales rep.';
    }
  }
  return '';
}

function leadFilters(url) {
  return Object.fromEntries(['status', 'source', 'priority', 'search'].map(key => [key, url.searchParams.get(key) || '']));
}

function exportLeads(db, tenantId, url, request) {
  const json = url.searchParams.get('format')?.toLowerCase() === 'json';
  const batches = exportLeadBatches(db, tenantId, leadFilters(url));
  const encoder = new TextEncoder();
  let count = 0;
  const stream = new ReadableStream({
    start(controller) {
      const head = json ? `{"exported_at":"${new Date().toISOString()}","leads":[` : '\ufeff' + CSV_FIELDS.join(',') + '\r\n';
      controller.enqueue(encoder.encode(head));
    },
    async pull(controller) {
      const { done, value } = await batches.next();
      if (done) {
        if (json) controller.enqueue(encoder.encode(`],"count":${count}}`));
        controller.close();
        return;
      }
      const chunk = json
        ? (count ? ',' : '') + value.map(row => JSON.stringify(row)).join(',')
        : value.map(row => CSV_FIELDS.map(key => csvEscape(row[key])).join(',')).join('\r\n') + '\r\n';
      controller.enqueue(encoder.encode(chunk));
      count += value.length;
    },
    cancel() { return batches.return(); },
  });
  return new Response(stream, {
    headers: {
      ...buildSecurityHeaders(request),
      'Content-Type': (json ? 'application/json' : 'text/csv') + '; charset=utf-8',
      'Content-Disposition': `attachment; filename="ind-crm-leads.${json ? 'json' : 'csv'}"`,
    },
  });
}

async function readJson(request, maxBytes = 128000) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > maxBytes) {
    return { error: 'Payload too large.', status: 413 };
  }
  if (!raw) return { data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'Expected JSON object.', status: 400 };
    }
    return { data: parsed };
  } catch {
    return { error: 'Invalid JSON body.', status: 400 };
  }
}

const useDemo = (request,env) => env.REQUIRE_LOGIN !== '1' && !parseCookie(request,SESSION_COOKIE_NAME);

const TEMP_ADMIN_SESSION = {
  token: 'temp-no-auth',
  user_id: 'temp_admin',
  tenant_id: 'ind-main',
  csrf_token: 'temp-csrf-token',
  username: 'admin',
  full_name: 'Owner / CEO',
  role: 'superadmin',
  rep_id: '',
};

async function requireAuth(request, db, env, requireCsrf = false) {
  if (useDemo(request,env)) {
    return { session: TEMP_ADMIN_SESSION };
  }
  const token = parseCookie(request, SESSION_COOKIE_NAME);
  const session = await getSession(db, token);
  if (!session) {
    return { errorRes: jsonResponse(request, 401, { ok: false, error: 'Authentication required.' }) };
  }
  if (requireCsrf) {
    const provided = (request.headers.get('x-csrf-token') || '').trim();
    if (!provided || !timingSafeEqual(provided, session.csrf_token)) {
      return { errorRes: jsonResponse(request, 403, { ok: false, error: 'Invalid or missing CSRF token.' }) };
    }
  }
  return { session };
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const segments = Array.isArray(params.route) ? params.route : params.route ? [params.route] : [];
  const route = segments.join('/');
  const url = new URL(request.url);
  const db = env?.DB;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildSecurityHeaders(request) });
  }

  if (!db) {
    return jsonResponse(request, 503, {
      ok: false,
      error: 'Cloudflare D1 binding "DB" is not configured yet. Bind a D1 database named DB in Cloudflare Pages Settings -> Bindings.',
    });
  }

  try {
    await ensureDefaultTenant(db);
  } catch (err) {
    return jsonResponse(request, 503, {
      ok: false,
      error: 'D1 tables not initialized yet. Run crm-d1-schema.sql in Cloudflare D1 Console.',
    });
  }

  const voiceMode = getEnv(env, 'OPENAI_API_KEY') ? 'hybrid_openai' : 'browser';

  // ---------- AUTH ----------
  if (method === 'GET' && route === 'auth/me') {
    if (useDemo(request,env)) {
      const tenant = await getTenant(db, 'ind-main').catch(() => null);
      return jsonResponse(request, 200, {
        ok: true,
        authenticated: true,
        setupAllowed: false,
        tempNoAuth: true,
        csrfToken: TEMP_ADMIN_SESSION.csrf_token,
        user: {
          id: TEMP_ADMIN_SESSION.user_id,
          username: TEMP_ADMIN_SESSION.username,
          full_name: TEMP_ADMIN_SESSION.full_name,
          role: TEMP_ADMIN_SESSION.role,
          rep_id: '',
        },
        tenant: {
          id: tenant?.id || 'ind-main',
          name: tenant?.name || 'IND Construction',
          domain: tenant?.domain || 'indconstruction.com',
        },
        voiceMode,
      });
    }
    const allowSetup = getEnv(env, 'ALLOW_SETUP') === '1';
    const userCount = await countUsers(db);
    const setupAllowed = allowSetup && userCount === 0;
    const token = parseCookie(request, SESSION_COOKIE_NAME);
    const session = await getSession(db, token);
    if (!session) {
      return jsonResponse(request, 200, { ok: true, authenticated: false, setupAllowed, voiceMode });
    }
    const tenant = await getTenant(db, session.tenant_id);
    return jsonResponse(request, 200, {
      ok: true,
      authenticated: true,
      setupAllowed: false,
      csrfToken: session.csrf_token,
      user: {
        id: session.user_id,
        username: session.username,
        full_name: session.full_name,
        role: session.role,
        rep_id: session.rep_id || '',
      },
      tenant: {
        id: tenant?.id || session.tenant_id,
        name: tenant?.name || 'IND Construction',
        domain: tenant?.domain || 'indconstruction.com',
      },
      voiceMode,
    });
  }

  if (method === 'POST' && route === 'auth/setup') {
    const allowSetup = getEnv(env, 'ALLOW_SETUP') === '1';
    const userCount = await countUsers(db);
    if (!allowSetup || userCount > 0) {
      return jsonResponse(request, 403, { ok: false, error: 'Setup is disabled. Set ALLOW_SETUP=1 only for initial admin creation.' });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const tenant = await ensureDefaultTenant(db);
    try {
      const user = await createUser(
        db,
        tenant.id,
        parsed.data.username,
        parsed.data.password,
        'superadmin',
        parsed.data.full_name || 'IND Admin'
      );
      const sess = await createSession(db, user.id, tenant.id);
      return jsonResponse(
        request,
        201,
        { ok: true, user, csrfToken: sess.csrf_token },
        { 'Set-Cookie': makeSessionCookie(request, sess.token) }
      );
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Setup failed.' });
    }
  }

  if (method === 'POST' && route === 'auth/login') {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-login:ip:${ip}`, 5, 15 * 60 * 1000);
    if (!rIp.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Too many login attempts.' }, { 'Retry-After': String(rIp.retryAfterSec) });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const username = sanitizeText(parsed.data.username || '', 80).toLowerCase();
    const password = String(parsed.data.password || '');
    if (!username || !password) {
      return jsonResponse(request, 400, { ok: false, error: 'Username and password are required.' });
    }
    const rAcc = checkRateLimit(`crm-login:user:${username}`, 5, 15 * 60 * 1000);
    if (!rAcc.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Account temporarily locked.' }, { 'Retry-After': String(rAcc.retryAfterSec) });
    }
    const user = await getUserByUsername(db, username);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return jsonResponse(request, 401, { ok: false, error: 'Invalid credentials.' });
    }
    if (user.rep_id) {
      const repRow = await getSalesRepById(db, user.tenant_id, user.rep_id);
      if (repRow && !repRow.active) {
        return jsonResponse(request, 403, { ok: false, error: 'This sales rep account has been deactivated.' });
      }
    }
    const sess = await createSession(db, user.id, user.tenant_id);
    return jsonResponse(
      request,
      200,
      {
        ok: true,
        csrfToken: sess.csrf_token,
        user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role, rep_id: user.rep_id || '' },
      },
      { 'Set-Cookie': makeSessionCookie(request, sess.token) }
    );
  }

  if (method === 'POST' && route === 'auth/logout') {
    const auth = await requireAuth(request, db, env, true);
    if (auth.errorRes) return auth.errorRes;
    await deleteSession(db, auth.session.token);
    return jsonResponse(request, 200, { ok: true }, { 'Set-Cookie': makeSessionCookie(request, '', 0) });
  }

  if (method === 'POST' && route === 'auth/forgot') {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-forgot:ip:${ip}`, 8, 15 * 60 * 1000);
    if (!rIp.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Too many requests.' }, { 'Retry-After': String(rIp.retryAfterSec) });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const query = sanitizeText(parsed.data.email || parsed.data.username || '', 180).toLowerCase();
    const lang = parsed.data.lang === 'en' ? 'en' : 'es';
    if (!query) return jsonResponse(request, 400, { ok: false, error: 'Email or username is required.' });

    // Compute emailConfigured before account lookup to prevent email/account enumeration.
    const emailConfigured = Boolean(getEnv(env, 'RESEND_API_KEY'));

    // Match user by username or via linked sales_reps.email
    let user = await getUserByUsername(db, query);
    let targetEmail = user && user.username.includes('@') ? user.username : '';
    let repRow = null;
    if (user?.rep_id) {
      repRow = await db.prepare('SELECT id, email, name, active FROM sales_reps WHERE id = ? LIMIT 1').bind(user.rep_id).first().catch(() => null);
      if (repRow?.email) targetEmail = repRow.email;
    }
    if (!user && query.includes('@')) {
      repRow = await db.prepare('SELECT id, email, name, active FROM sales_reps WHERE lower(email) = lower(?) LIMIT 1').bind(query).first().catch(() => null);
      if (repRow?.id) {
        user = await db.prepare('SELECT * FROM users WHERE rep_id = ? LIMIT 1').bind(repRow.id).first().catch(() => null);
        targetEmail = repRow.email;
      }
    }

    const isInactiveRep = Boolean((user?.rep_id && (!repRow || !repRow.active)) || (repRow?.id && !repRow.active));
    if (user && !isInactiveRep && targetEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      const { rawToken } = await createPasswordResetToken(db, {
        tenantId: user.tenant_id,
        subjectType: 'staff',
        subjectId: user.id,
        email: targetEmail,
      });
      const origin = new URL(request.url).origin;
      const staticDeskById = {
        [`${user.tenant_id}_rep_camila`]: 'ethan',
        [`${user.tenant_id}_rep_ethan`]: 'ethan',
        [`${user.tenant_id}_rep_lucas`]: 'noah',
        [`${user.tenant_id}_rep_noah`]: 'noah',
        [`${user.tenant_id}_rep_valentina`]: 'liam',
        [`${user.tenant_id}_rep_liam`]: 'liam',
        [`${user.tenant_id}_rep_mateo`]: 'mason',
        [`${user.tenant_id}_rep_mason`]: 'mason',
      };
      let resetUrl;
      if (user.role === 'agent' && user.rep_id) {
        const staticSlug = staticDeskById[user.rep_id];
        resetUrl = staticSlug
          ? `${origin}/vendedor/${staticSlug}/?reset_token=${encodeURIComponent(rawToken)}`
          : `${origin}/vendedor/desk/?id=${encodeURIComponent(user.rep_id)}&reset_token=${encodeURIComponent(rawToken)}`;
      } else {
        resetUrl = `${origin}/crm/?reset_token=${encodeURIComponent(rawToken)}`;
      }
      await sendPasswordResetEmail(env, {
        to: targetEmail,
        name: user.full_name || user.username,
        resetUrl,
        lang,
        subjectType: 'staff',
      });
    }

    return jsonResponse(request, 200, {
      ok: true,
      emailConfigured,
      message: lang === 'es'
        ? 'Si la cuenta existe y tiene correo asociado, enviamos un enlace para restablecer la contraseña (válido por 1 hora).'
        : 'If the account exists with an email on file, we sent a password reset link (valid for 1 hour).',
    });
  }

  if (method === 'POST' && route === 'auth/reset') {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-reset:ip:${ip}`, 10, 15 * 60 * 1000);
    if (!rIp.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Too many requests.' }, { 'Retry-After': String(rIp.retryAfterSec) });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const res = await consumePasswordResetToken(db, {
      rawToken: parsed.data.token || '',
      subjectType: 'staff',
      newPassword: parsed.data.password || '',
    });
    if (!res.ok) return jsonResponse(request, res.status || 400, { ok: false, error: res.error });
    return jsonResponse(request, 200, {
      ok: true,
      message: parsed.data.lang === 'en' ? 'Password updated. You can sign in now.' : 'Contraseña actualizada. Ya puedes iniciar sesión.',
    }, { 'Set-Cookie': makeSessionCookie(request, '', 0) });
  }

  // ---------- SIGNED SERVER-TO-SERVER WEBHOOKS ----------
  if (method === 'POST' && segments[0] === 'webhook' && segments[1] === 'leads' && segments[2]) {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-wh-leads:${ip}`, 30, 60 * 1000);
    if (!rIp.allowed) return jsonResponse(request, 429, { ok: false, error: 'Rate limit exceeded.' });

    const tenant = await getTenant(db, segments[2]);
    if (!tenant) return jsonResponse(request, 401, { ok: false, error: 'Unauthorized webhook target.' });

    const rawBody = await request.text();
    const tsHdr = request.headers.get('x-ind-timestamp') || request.headers.get('x-swift-timestamp');
    const evHdr = request.headers.get('x-ind-event-id') || request.headers.get('x-swift-event-id');
    const sigHdr = request.headers.get('x-ind-signature') || request.headers.get('x-swift-signature');
    const check = await verifyWebhookRequest(tenant.webhook_secret, tsHdr, evHdr, sigHdr, rawBody);
    if (!check.ok) return jsonResponse(request, 401, { ok: false, error: check.reason });

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON.' });
    }

    const isNew = await registerWebhookEventAtomic(
      db,
      tenant.id,
      evHdr,
      'leads',
      ip,
      payload.name || payload.email || 'lead'
    );
    if (!isNew) return jsonResponse(request, 409, { ok: false, error: 'Duplicate event (replay rejected).' });

    const lead = await createLead(db, tenant.id, payload);
    await notifyLeadAssigned(db, env, tenant.id, lead).catch(() => {});
    return jsonResponse(request, 200, { ok: true, lead_id: lead.id });
  }

  if (method === 'POST' && segments[0] === 'webhook' && segments[1] === 'analytics' && segments[2]) {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-wh-an:${ip}`, 120, 60 * 1000);
    if (!rIp.allowed) return jsonResponse(request, 429, { ok: false, error: 'Rate limit exceeded.' });

    const tenant = await getTenant(db, segments[2]);
    if (!tenant) return jsonResponse(request, 401, { ok: false, error: 'Unauthorized analytics target.' });

    const rawBody = await request.text();
    const tsHdr = request.headers.get('x-ind-timestamp') || request.headers.get('x-swift-timestamp');
    const evHdr = request.headers.get('x-ind-event-id') || request.headers.get('x-swift-event-id');
    const sigHdr = request.headers.get('x-ind-signature') || request.headers.get('x-swift-signature');
    const check = await verifyWebhookRequest(tenant.analytics_secret, tsHdr, evHdr, sigHdr, rawBody);
    if (!check.ok) return jsonResponse(request, 401, { ok: false, error: check.reason });

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON.' });
    }

    const isNew = await registerWebhookEventAtomic(
      db,
      tenant.id,
      evHdr,
      'analytics',
      ip,
      `${payload.event_name || 'pageview'} ${payload.page_path || '/'}`
    );
    if (!isNew) return jsonResponse(request, 409, { ok: false, error: 'Duplicate analytics event.' });

    const visit = await recordVisit(db, tenant.id, payload);
    return jsonResponse(request, 200, { ok: true, visit_id: visit.id });
  }

  // ---------- AUTHENTICATED CRM ROUTES ----------
  const isMutation = !['GET', 'HEAD'].includes(method);
  const auth = await requireAuth(request, db, env, isMutation);
  if (auth.errorRes) return auth.errorRes;
  const { session } = auth;
  const tid = session.tenant_id;
  const isAdmin = session.role === 'superadmin' || session.role === 'tenant_admin';
  const sessionRepId = session.rep_id || '';
  let cachedOwnRep = undefined;
  async function getOwnRep() {
    if (cachedOwnRep === undefined) {
      cachedOwnRep = sessionRepId ? await getSalesRepById(db, tid, sessionRepId) : null;
    }
    return cachedOwnRep;
  }

  if (!isAdmin) {
    const own = await getOwnRep();
    if (session.role !== 'agent' || !own?.active ||
        !['leads','rep-panels','tasks','support'].includes(segments[0])) {
      return jsonResponse(request,403,{ok:false,error:'Restricted CRM section.'});
    }
  }
  const scope = isAdmin ? '' : sessionRepId;

  // ---------- ALL AGENT CONVERSATIONS (LOGGED-IN VS GUESTS) ----------
  if (method === 'GET' && route === 'agent-conversations') {
    if (!isAdmin) {
      return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    }
    const data = await listAgentConversations(db, tid);
    return jsonResponse(request, 200, { ok: true, ...data });
  }

  if (method === 'GET' && segments[0] === 'agent-conversations' && (segments[1] === 'client' || segments[1] === 'guest') && segments[2]) {
    if (!isAdmin) {
      return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    }
    const detail = await getAgentConversationDetail(db, segments[1], segments[2], tid);
    if (!detail) {
      return jsonResponse(request, 404, { ok: false, error: 'Conversation not found.' });
    }
    return jsonResponse(request, 200, { ok: true, ...detail });
  }

  // ---------- SALES REP INDIVIDUAL AI PANELS ----------
  if (method === 'GET' && route === 'rep-panels') {
    if (!isAdmin && !sessionRepId) {
      return jsonResponse(request, 200, { ok: true, is_admin: false, panels: [] });
    }
    const panels = await listRepPanels(db, tid, isAdmin ? '' : sessionRepId);
    return jsonResponse(request, 200, {
      ok: true,
      is_admin: isAdmin,
      california_hour: getCaliforniaHour(),
      panels,
    });
  }

  if (method === 'GET' && segments[0] === 'rep-panels' && segments[1] && segments[2] === 'activity') {
    const repId = segments[1];
    if (!isAdmin && repId !== sessionRepId) {
      return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own activity panel.' });
    }
    const snapshot = await getRepActivitySnapshot(db, tid, repId, url.searchParams.get('page'));
    if (!snapshot) return jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });
    return jsonResponse(request, 200, { ok: true, ...snapshot });
  }

  // Owner-only Audit Log
  if (method === 'GET' && route === 'audit-logs') {
    if (!isAdmin) {
      return jsonResponse(request, 403, { ok: false, error: 'Only the business owner can view the audit log.' });
    }
    const actorRole = url.searchParams.get('role') || '';
    const search = url.searchParams.get('search') || '';
    const limit = url.searchParams.get('limit') || '150';
    const logs = await listAuditLogs(db, tid, { actorRole, search, limit });
    return jsonResponse(request, 200, { ok: true, logs });
  }

  if (method === 'GET' && segments[0] === 'rep-panels' && segments[1] && segments[2] === 'export') {
    if (!isAdmin) {
      return jsonResponse(request, 403, {
        ok: false,
        error: 'Only the business owner can export sales rep chat transcripts.',
      });
    }
    const repId = segments[1];
    const rep = await getSalesRepById(db, tid, repId);
    if (!rep) return jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });
    const includeArchive = url.searchParams.get('archive') === '1';
    const [activeMessages, archivedMessages] = await Promise.all([
      listRepPanelMessages(db, tid, repId, 500, false),
      includeArchive ? listRepPanelMessages(db, tid, repId, 500, true) : Promise.resolve([]),
    ]);
    await logAuditEvent(db, tid, {
      actor_role: 'owner',
      actor_name: session.full_name || session.username || 'Owner',
      actor_id: session.user_id || '',
      action: 'chat.export_pdf',
      target_type: 'rep',
      target_id: repId,
      summary: `Exported AI chat transcript PDF for ${rep.name} (${activeMessages.length + archivedMessages.length} msgs).`,
    });
    return jsonResponse(request, 200, {
      ok: true,
      rep,
      exported_at: new Date().toISOString(),
      exported_by: session.full_name || session.username || 'Owner',
      include_archive: includeArchive,
      messages: activeMessages,
      archived_messages: archivedMessages,
    });
  }

  if (segments[0] === 'rep-panels' && segments[1] && segments[2] === 'messages') {
    const repId = segments[1];
    if (!isAdmin && repId !== sessionRepId) {
      return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own AI panel.' });
    }
    const rep = await getSalesRepById(db, tid, repId);
    if (!rep) return jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });

    if (method === 'GET') {
      const messages = await listRepPanelMessages(db, tid, repId, 150, isAdmin && url.searchParams.get('archive')==='1');
      return jsonResponse(request, 200, { ok: true, rep, messages });
    }
    if (method === 'DELETE') {
      if (isAdmin) {
        return jsonResponse(request, 403, {
          ok: false,
          error: 'Read-only supervision mode: only the sales rep can reset their chat from their own portal.',
        });
      }
      const deleted = await clearRepPanelMessages(db, tid, repId);
      return jsonResponse(request, 200, { ok: true, deleted });
    }
  }

  if (method === 'POST' && segments[0]==='rep-panels' && segments[2]==='proposals' && segments[3]) {
    if (isAdmin) {
      return jsonResponse(request, 403, {
        ok: false,
        error: 'Read-only supervision mode: only the sales rep can confirm or reject agent actions.',
      });
    }
    if (scope !== segments[1]) return jsonResponse(request,403,{ok:false,error:'Restricted desk.'});
    const rep=await getSalesRepById(db,tid,segments[1]);
    const parsed=await readJson(request);
    const result=rep?.active && await decideRepTurn(db,tid,rep,segments[3],session.user_id,session.username,parsed.data?.decision,
      isAdmin ? 'owner' : 'rep');
    return result ? jsonResponse(request,200,result) : jsonResponse(request,409,{ok:false,error:'Proposal unavailable. Refresh the desk.'});
  }

  if (method === 'POST' && segments[0] === 'rep-panels' && segments[1] && segments[2] === 'chat') {
    if (isAdmin) {
      return jsonResponse(request, 403, {
        ok: false,
        error: 'Read-only supervision mode: only the sales rep can interact with their Indie AI agent from their own portal.',
      });
    }
    const repId = segments[1];
    if (repId !== sessionRepId) {
      return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own AI panel.' });
    }
    const rep = await getSalesRepById(db, tid, repId);
    if (!rep) return jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });

    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const question = String(parsed.data.question || '').trim();
    if (!question) return jsonResponse(request, 400, { ok: false, error: 'Message is required.' });
    if (question.length > 800) return jsonResponse(request, 400, { ok: false, error: 'Message too long.' });
    const lang = parsed.data.lang === 'en' ? 'en' : 'es';

    if (!rep.active) return jsonResponse(request,403,{ok:false,error:'Sales desk inactive.'});
    const result=await startRepTurn(db,env,tid,rep,question,lang,session.username,session.user_id);
    return result ? jsonResponse(request,200,result) : jsonResponse(request,409,{ok:false,error:'Conversation changed.'});
  }

  // Admin-only: create or update login credentials for a sales rep
  if (method === 'POST' && route === 'team/accounts') {
    if (!isAdmin) {
      return jsonResponse(request, 403, { ok: false, error: 'Only the general administrator can manage rep accounts.' });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    try {
      const account = await upsertRepUserAccount(
        db,
        tid,
        String(parsed.data.rep_id || '').trim(),
        String(parsed.data.username || '').trim(),
        String(parsed.data.password || ''),
        String(parsed.data.full_name || '').trim()
      );
      await logAuditEvent(db, tid, {
        actor_role: 'owner',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: session.user_id || '',
        action: 'rep.account_upsert',
        target_type: 'rep',
        target_id: account.rep_id || '',
        summary: `${account.updated ? 'Updated' : 'Created'} login account "${account.username}" for ${account.full_name}`,
      });
      return jsonResponse(request, account.updated ? 200 : 201, { ok: true, account });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Could not save rep account.' });
    }
  }

  // Leads
  if (method === 'GET' && route === 'leads') {
    const filters = leadFilters(url);
    const compact = url.searchParams.get('view') === 'board';
    const limit = compact ? 500 : 50;
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      if (!ownRep?.name) {
        return jsonResponse(request, 200, { ok: true, leads: [], total: 0, page: 1, limit });
      }
      filters.repId = ownRep.id;
    }
    const total = await countLeads(db, tid, filters);
    const requested = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
    const page = Math.min(requested, Math.max(1, Math.ceil(total / limit)));
    const leads = await listLeads(db, tid, { ...filters, compact, limit, offset: (page - 1) * limit });
    return jsonResponse(request, 200, { ok: true, leads, total, page, limit });
  }

  if (method === 'POST' && route === 'leads') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!String(parsed.data.name || '').trim()) {
      return jsonResponse(request, 400, { ok: false, error: 'Lead name is required.' });
    }
    const payload = { ...parsed.data };
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      if (!ownRep?.name) return jsonResponse(request, 403, { ok: false, error: 'Sales rep profile required.' });
      payload.owner_id = ownRep.id;
      payload.assigned_to = ownRep.name;
    }
    const error = await leadError(db, tid, payload);
    if (error) return jsonResponse(request, 400, { ok: false, error });
    const lead = await createLead(db, tid, { source: 'manual', ...payload });
    await logAuditEvent(db, tid, {
      actor_role: isAdmin ? 'owner' : 'rep',
      actor_name: session.full_name || session.username || 'Owner',
      actor_id: session.user_id || '',
      action: 'lead.create',
      target_type: 'lead',
      target_id: lead?.id || '',
      summary: `Created lead: ${lead?.name || payload.name || ''}${lead?.assigned_to ? ` → ${lead.assigned_to}` : ''}`,
    });
    const emailNotify = await notifyLeadAssigned(db, env, tid, lead);
    return jsonResponse(request, 201, { ok: true, lead, assignmentEmailSent: emailNotify.sent });
  }

  if (method === 'GET' && route === 'leads/export') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    return exportLeads(db, tid, url, request);
  }

  if (segments[0] === 'leads' && segments[1] && segments.length === 2) {
    const leadId = segments[1];
    if (method === 'GET') {
      const lead = await getLead(db, tid, leadId, scope);
      if (!lead) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
      if (!isAdmin) {
        const ownRep = await getOwnRep();
        if (!ownRep?.name || lead.owner_rep_id !== ownRep.id) {
          return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own leads.' });
        }
      }
      return jsonResponse(request, 200, { ok: true, lead });
    }
    if (method === 'PATCH') {
      const parsed = await readJson(request);
      if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
      const prev = await getLead(db, tid, leadId, scope);
      if (!prev) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
      const patch = { ...parsed.data };
      if ('deal_value' in patch && (patch.deal_value === '' || patch.deal_value == null)) {
        patch.deal_value = 0;
      }
      if (!isAdmin) {
        const ownRep = await getOwnRep();
        if (!ownRep?.name || prev.owner_rep_id !== ownRep.id) {
          return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own leads.' });
        }
        delete patch.assigned_to;
        delete patch.owner_id;
      }
      const error = await leadError(db, tid, patch, leadId);
      if (error) return jsonResponse(request, 400, { ok: false, error });
      const updated = await updateLead(db, tid, leadId, patch, scope, session.username);
      if (updated) {
        await syncClientAccountFromLead(db, tid, leadId, patch);
        const changes = Object.keys(patch).join(', ');
        await logAuditEvent(db, tid, {
          actor_role: isAdmin ? 'owner' : 'rep',
          actor_name: session.full_name || session.username || 'Owner',
          actor_id: session.user_id || '',
          action: 'lead.update',
          target_type: 'lead',
          target_id: leadId,
          summary: `Updated lead ${updated.name} (${changes || 'details'}${patch.status ? ` → ${patch.status}` : ''})`,
        });
      }
      let assignmentEmailSent = false;
      if (updated && updated.assigned_to && prev && updated.assigned_to !== prev.assigned_to) {
        const emailNotify = await notifyLeadAssigned(db, env, tid, updated);
        assignmentEmailSent = emailNotify.sent;
      }
      return updated
        ? jsonResponse(request, 200, { ok: true, lead: updated, assignmentEmailSent })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    }
    if (method === 'DELETE') {
      if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
      const prev = await getLead(db, tid, leadId);
      const ok = await deleteLead(db, tid, leadId);
      if (ok) {
        await logAuditEvent(db, tid, {
          actor_role: 'owner',
          actor_name: session.full_name || session.username || 'Owner',
          actor_id: session.user_id || '',
          action: 'lead.delete',
          target_type: 'lead',
          target_id: leadId,
          summary: `Deleted lead: ${prev?.name || leadId}`,
        });
      }
      return ok
        ? jsonResponse(request, 200, { ok: true })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    }
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'notes') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      const targetLead = await getLead(db, tid, segments[1], scope);
      if (!targetLead) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
      if (!ownRep?.name || targetLead.owner_rep_id !== ownRep.id) {
        return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own leads.' });
      }
    }
    try {
      const note = await addLeadNote(db, tid, segments[1], session.full_name || session.username, parsed.data.body, scope);
      if (note) {
        await logAuditEvent(db, tid, {
          actor_role: isAdmin ? 'owner' : 'rep',
          actor_name: session.full_name || session.username || 'Owner',
          actor_id: isAdmin ? (session.user_id || '') : sessionRepId,
          action: 'lead.note',
          target_type: 'lead',
          target_id: segments[1],
          summary: `Added note on lead ${segments[1]}: "${sanitizeText(note.body, 120)}"`,
        });
      }
      return note
        ? jsonResponse(request, 201, { ok: true, note })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid note.' });
    }
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'draft') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const lead = await getLead(db, tid, segments[1], scope);
    if (!lead) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      if (!ownRep?.name || lead.owner_rep_id !== ownRep.id) {
        return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own leads.' });
      }
    }
    const channel = parsed.data.channel === 'sms' ? 'sms' : 'email';
    const lang = parsed.data.lang === 'es' ? 'es' : 'en';
    const draft = await draftFirstResponse(db, env, tid, lead, channel, lang, isAdmin ? 'admin' : 'sales');
    return jsonResponse(request, 200, { ok: true, ...draft });
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'call-click') {
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      const targetLead = await getLead(db, tid, segments[1], scope);
      if (!targetLead) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
      if (!ownRep?.name || targetLead.owner_rep_id !== ownRep.id) {
        return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own leads.' });
      }
    }
    const click = await recordCallClick(db, tid, segments[1], session.full_name || session.username, scope);
    if (click) {
      await logAuditEvent(db, tid, {
        actor_role: isAdmin ? 'owner' : 'rep',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: isAdmin ? (session.user_id || '') : sessionRepId,
        action: 'lead.call_click',
        target_type: 'lead',
        target_id: segments[1],
        summary: `Clicked Call on lead ${segments[1]} (${click.lead_phone || '—'}).`,
      });
    }
    return click
      ? jsonResponse(request, 201, { ok: true, click })
      : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
  }

  // Sales Team & Shifts
  if (method === 'GET' && route === 'team') {
    const [reps, recentClicks] = await Promise.all([
      listSalesReps(db, tid),
      listRecentCallClicks(db, tid, 50),
    ]);
    return jsonResponse(request, 200, {
      ok: true,
      california_hour: getCaliforniaHour(),
      reps,
      recent_clicks: recentClicks,
    });
  }

  if (method === 'POST' && route === 'team') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    try {
      const rep = await createSalesRep(db, tid, parsed.data);
      await logAuditEvent(db, tid, {
        actor_role: 'owner',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: session.user_id || '',
        action: 'rep.create',
        target_type: 'rep',
        target_id: rep?.id || '',
        summary: `Created sales rep: ${rep?.name || ''} (${rep?.email || ''})`,
      });
      return jsonResponse(request, 201, { ok: true, rep });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid sales rep.' });
    }
  }

  if (method === 'PATCH' && segments[0] === 'team' && segments[1]) {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    let updated;
    try {
      updated = await updateSalesRep(db, tid, segments[1], parsed.data);
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid sales rep.' });
    }
    if (updated) {
      const action =
        'active' in parsed.data ? (parsed.data.active ? 'rep.reactivate' : 'rep.revoke') : 'rep.update';
      const detail =
        action === 'rep.revoke'
          ? `Revoked access for ${updated.name} (sessions closed, ${updated.reassigned_leads || 0} open leads & ${updated.reassigned_tasks || 0} open tasks reassigned).`
          : action === 'rep.reactivate'
            ? `Reactivated access for ${updated.name}.`
            : `Updated sales rep ${updated.name}.`;
      await logAuditEvent(db, tid, {
        actor_role: 'owner',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: session.user_id || '',
        action,
        target_type: 'rep',
        target_id: updated.id,
        summary: detail,
      });
    }
    return updated
      ? jsonResponse(request, 200, { ok: true, rep: updated })
      : jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });
  }

  // Tasks
  if (method === 'GET' && route === 'tasks') {
    const tasks = await listTasks(db, tid, scope);
    return jsonResponse(request, 200, { ok: true, tasks });
  }
  if (method === 'POST' && route === 'tasks') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const taskPayload = { assignee: session.full_name || session.username, ...parsed.data };
    if (!isAdmin) {
      const ownRep = await getOwnRep();
      if (!ownRep?.name) return jsonResponse(request, 403, { ok: false, error: 'Sales rep profile required.' });
      taskPayload.assignee = ownRep.name;
      if (taskPayload.lead_id) {
        const targetLead = await getLead(db, tid, String(taskPayload.lead_id));
        if (!targetLead || targetLead.owner_rep_id !== ownRep.id) {
          return jsonResponse(request, 403, { ok: false, error: 'You can only link tasks to your own leads.' });
        }
      }
    }
    try {
      const task = await createTask(db, tid, taskPayload, scope);
      await logAuditEvent(db, tid, {
        actor_role: isAdmin ? 'owner' : 'rep',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: isAdmin ? (session.user_id || '') : sessionRepId,
        action: 'task.create',
        target_type: 'task',
        target_id: task.id,
        summary: `Created task: "${sanitizeText(task.title, 120)}"${task.assignee ? ` (${task.assignee})` : ''}`,
      });
      return jsonResponse(request, 201, { ok: true, task });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid task.' });
    }
  }
  if (method === 'PATCH' && segments[0] === 'tasks' && segments[1]) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!VALID_TASK_STATUSES.includes(parsed.data.status)) return jsonResponse(request, 400, { ok: false, error: 'Invalid task status.' });
    const ok = await updateTask(db, tid, segments[1], parsed.data.status, scope);
    if (ok) {
      await logAuditEvent(db, tid, {
        actor_role: isAdmin ? 'owner' : 'rep',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: isAdmin ? (session.user_id || '') : sessionRepId,
        action: 'task.update',
        target_type: 'task',
        target_id: segments[1],
        summary: `Updated task ${segments[1]} status → ${parsed.data.status}`,
      });
    }
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Task not found.' });
  }

  // Support Reports & Screenshots
  if (method === 'GET' && route === 'support') {
    const tickets = await listSupportTickets(db, tid, 50, isAdmin ? '' : session.user_id);
    const emailEnabled = Boolean(getEnv(env, 'RESEND_API_KEY') && getEnv(env, 'SUPPORT_EMAIL'));
    return jsonResponse(request, 200, { ok: true, emailEnabled, tickets });
  }

  if (method === 'POST' && route === 'support') {
    const parsed = await readJson(request, 4_500_000);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const subject = sanitizeText(parsed.data.subject || '', 160);
    const message = sanitizeText(parsed.data.message || '', 4000);
    if (!subject || !message) {
      return jsonResponse(request, 400, { ok: false, error: 'Subject and description are required.' });
    }
    const rawAttachments = Array.isArray(parsed.data.attachments) ? parsed.data.attachments.slice(0, 3) : [];
    const attachments = [];
    for (const att of rawAttachments) {
      const dataUrl = String(att?.dataUrl || '');
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) continue;
      if (match[2].length > 1_400_000) continue;
      const ext = match[1] === 'image/jpeg' ? 'jpg' : match[1].split('/')[1];
      const name = sanitizeText(att?.name || `screenshot-${attachments.length + 1}.${ext}`, 100);
      attachments.push({ name, type: match[1], dataUrl, base64: match[2] });
    }

    const supportEmail = getEnv(env, 'SUPPORT_EMAIL') || '';
    const resendKey = getEnv(env, 'RESEND_API_KEY');
    const fromEmail = getEnv(env, 'SUPPORT_FROM_EMAIL') || 'IND AI Desk Support <onboarding@resend.dev>';
    const reporterName = session.full_name || session.username;

    let emailSent = false;
    let emailError = '';
    if (resendKey && supportEmail) {
      const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [supportEmail],
            subject: `[IND AI Desk Support] [${String(parsed.data.priority || 'normal').toUpperCase()}] ${subject}`,
            html:
              `<div style="font-family:Arial,sans-serif;max-width:600px;color:#14131a">` +
              `<h2 style="background:#0d0d11;color:#fff;padding:14px 18px;border-bottom:3px solid #f04a23;margin:0">IND AI Desk — Support Report</h2>` +
              `<div style="padding:16px 18px;border:1px solid #e6e2dc">` +
              `<p><strong>From:</strong> ${esc(reporterName)} (${esc(session.username)})</p>` +
              `<p><strong>Category:</strong> ${esc(parsed.data.category || 'bug')} &nbsp;|&nbsp; <strong>Priority:</strong> ${esc(parsed.data.priority || 'normal')}</p>` +
              `<p><strong>Subject:</strong> ${esc(subject)}</p>` +
              `<div style="background:#faf7f2;padding:12px;border-left:4px solid #f04a23;white-space:pre-wrap;margin-top:10px">${esc(message)}</div>` +
              `<p style="font-size:12px;color:#666;margin-top:14px">Attachments: ${attachments.length}</p>` +
              `</div></div>`,
            attachments: attachments.map((a) => ({
              filename: a.name,
              content: a.base64,
            })),
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) {
          emailSent = true;
        } else {
          emailError = `Email API returned ${res.status}`;
        }
      } catch (err) {
        emailError = err?.message || 'Email delivery failed';
      }
    } else {
      emailError = 'RESEND_API_KEY not configured';
    }

    // Enforce Cloudflare D1 1 MB row-size limit: keep stored attachment dataUrls safely under 650 KB total.
    const MAX_D1_ATTACHMENTS_BYTES = 650_000;
    let storedBytes = 2;
    const storedAttachments = [];
    for (const { name, type, dataUrl } of attachments) {
      const candidate = { name, type, dataUrl };
      const size = JSON.stringify(candidate).length + 1;
      if (storedBytes + size <= MAX_D1_ATTACHMENTS_BYTES) {
        storedAttachments.push(candidate);
        storedBytes += size;
      } else {
        storedAttachments.push({ name, type, dataUrl: '', email_only: true });
      }
    }

    try {
      const ticket = await createSupportTicket(db, tid, {
        reporter_id: session.user_id,
        reporter_name: reporterName,
        reporter_username: session.username,
        subject,
        category: parsed.data.category,
        priority: parsed.data.priority,
        message,
        attachments: storedAttachments,
        email_sent: emailSent,
        email_error: emailError,
      });
      return jsonResponse(request, 201, { ok: true, ticket, emailSent, supportEmail, emailEnabled: Boolean(resendKey) });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Could not save support report.' });
    }
  }

  if (method === 'PATCH' && segments[0] === 'support' && segments[1]) {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const status = parsed.data.status === 'resolved' ? 'resolved' : 'open';
    const ok = await updateSupportTicketStatus(db, tid, segments[1], status);
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Ticket not found.' });
  }

  // Analytics
  if (method === 'GET' && route === 'analytics/crm') {
    const days = Math.max(1, Math.min(Number(url.searchParams.get('days') || 30) || 30, 365));
    return jsonResponse(request, 200, { ok: true, analytics: await getCrmAnalytics(db, tid, days) });
  }
  if (method === 'GET' && route === 'analytics/web') {
    const days = Math.max(1, Math.min(Number(url.searchParams.get('days') || 30) || 30, 365));
    return jsonResponse(request, 200, { ok: true, analytics: await getWebAnalytics(db, tid, days) });
  }

  // Webhooks config, rotate & test
  if (method === 'GET' && route === 'webhooks/config') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const tenant = await getTenant(db, tid);
    const origin = url.origin;
    const leadUrl = `${origin}/api/crm/webhook/leads/${tenant.id}`;
    const anUrl = `${origin}/api/crm/webhook/analytics/${tenant.id}`;
    const events = await listWebhookEvents(db, tid, 30);
    return jsonResponse(request, 200, {
      ok: true,
      tenant_id: tenant.id,
      leads_webhook_url: leadUrl,
      leads_webhook_secret: tenant.webhook_secret,
      analytics_webhook_url: anUrl,
      analytics_webhook_secret: tenant.analytics_secret,
      cloudflare_env_snippet:
        `# Direct D1 is already active on this site!\n` +
        `# Use these variables on ANY external landing page or client site:\n` +
        `LEAD_WEBHOOK_URL=${leadUrl}\n` +
        `LEAD_WEBHOOK_SECRET=${tenant.webhook_secret}\n` +
        `ANALYTICS_WEBHOOK_URL=${anUrl}\n` +
        `ANALYTICS_WEBHOOK_SECRET=${tenant.analytics_secret}`,
      events,
    });
  }

  if (method === 'POST' && route === 'webhooks/rotate') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const kind = parsed.data.kind === 'analytics' ? 'analytics' : 'leads';
    const secret = await rotateWebhookSecret(db, tid, kind);
    await logAuditEvent(db, tid, {
      actor_role: 'owner',
      actor_name: session.full_name || session.username || 'Owner',
      actor_id: session.user_id || '',
      action: 'webhook.rotate',
      target_type: 'webhook',
      target_id: kind,
      summary: `Rotated ${kind} webhook secret.`,
    });
    return jsonResponse(request, 200, { ok: true, kind, secret });
  }

  if (method === 'POST' && route === 'webhooks/test') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const tenant = await getTenant(db, tid);
    const eventId = `test_${generateToken(8)}`;
    const payload = {
      name: 'Jordan Blake (Webhook Test)',
      email: 'jordan.blake@example.com',
      phone: '+1 (310) 555-0192',
      company: 'Homeowner',
      city: 'Sherman Oaks, CA',
      message: 'Simulated HMAC-SHA256 signed webhook test inside Cloudflare D1 for IND Construction.',
      interest: 'Kitchen Remodeling & Custom Island',
      source: 'webhook',
      deal_value: 68000,
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'la_kitchen_remodel',
      ai_summary: 'Sherman Oaks homeowner interested in a full kitchen remodel with custom cabinetry and island.',
    };
    const raw = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await computeWebhookSignature(tenant.webhook_secret, ts, eventId, raw);
    const check = await verifyWebhookRequest(tenant.webhook_secret, ts, eventId, sig, raw);
    if (!check.ok) return jsonResponse(request, 500, { ok: false, error: 'Self-test failed.' });
    await registerWebhookEventAtomic(db, tid, eventId, 'leads_test', getClientIp(request), payload.name);
    const lead = await createLead(db, tid, payload);
    return jsonResponse(request, 201, { ok: true, event_id: eventId, lead });
  }

  // Copilot & Hybrid Voice (Admin AI Agent with Persistent Learning & Memory)
  if (method === 'GET' && route === 'memories') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const memories = await listAllMemoriesForAdmin(db, tid, 100);
    return jsonResponse(request, 200, { ok: true, memories });
  }

  if (method === 'PATCH' && segments[0] === 'memories' && segments[1] && isAdmin) {
    const parsed = await readJson(request);
    const ok = await changeAudience(db,tid,segments[1],parsed.data?.audience);
    if (ok) {
      await logAuditEvent(db, tid, {
        actor_role: 'owner',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: session.user_id || '',
        action: 'memory.update',
        target_type: 'memory',
        target_id: segments[1],
        summary: `Updated memory audience → ${sanitizeText(parsed.data?.audience || '', 40)}`,
      });
    }
    return jsonResponse(request,ok ? 200 : 400,{ok});
  }

  if (method === 'DELETE' && segments[0] === 'memories' && segments[1]) {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const ok = await deleteMemory(db, tid, segments[1]);
    if (ok) {
      await logAuditEvent(db, tid, {
        actor_role: 'owner',
        actor_name: session.full_name || session.username || 'Owner',
        actor_id: session.user_id || '',
        action: 'memory.delete',
        target_type: 'memory',
        target_id: segments[1],
        summary: `Deleted memory ${segments[1]}.`,
      });
    }
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Memory not found.' });
  }

  if (method === 'POST' && route === 'copilot/chat') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const q = String(parsed.data.question || '').trim();
    if (!q) return jsonResponse(request, 400, { ok: false, error: 'Question is required.' });
    if (q.length > 800) return jsonResponse(request, 400, { ok: false, error: 'Question too long.' });
    const lang = parsed.data.lang === 'en' ? 'en' : 'es';

    // Resolve verified totals and CRM commands before considering model output.
    const result = await askCrmCopilot(db,tid,q,parsed.data);
    const learning = /\b(recuerda|recorda|aprende|memoriza|guarda (?:esta |la )?(?:regla|nota|preferencia)|ten en cuenta|siempre prioriza|remember|learn|keep in mind|always prioritize)\b/i.test(q);
    if ((learning || result?.mode === 'fallback') && getEnv(env, 'OPENAI_API_KEY')) {
      const history = Array.isArray(parsed.data.history) ? parsed.data.history : [];
      const ai = await askAdminMemoryCopilot(db,env,tid,q,lang,history);
      if (ai) return jsonResponse(request,200,{ok:true,...ai});
    }
    return jsonResponse(request, 200, { ok: true, ...result });
  }

  if (method === 'POST' && route === 'copilot/resolve') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const { kind, query } = parsed.data;
    if (!['lead', 'rep'].includes(kind) || typeof query !== 'string' || !query.trim() || query.length > 254) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid contact lookup.' });
    }
    const result = await resolveContact(db, tid, kind, query);
    return jsonResponse(request, 200, { ok: true, ...result });
  }

  if (method === 'POST' && route === 'copilot/transcribe') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const audioBuf = await request.arrayBuffer();
    if (!audioBuf.byteLength || audioBuf.byteLength > 5_000_000) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid audio payload.' });
    }
    const ctype = (request.headers.get('content-type') || 'audio/webm').split(';')[0].trim();
    const res = await transcribeAudioCloudflare(db, env, tid, audioBuf, ctype);
    return jsonResponse(request, 200, res);
  }

  if (method === 'POST' && route === 'copilot/speak') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const mp3 = await synthesizeSpeechCloudflare(db, env, tid, parsed.data.text || '');
    if (!mp3) return jsonResponse(request, 200, { ok: false, mode: 'browser_fallback', fallback: 'browser' });
    return new Response(mp3, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-IND-Voice-Mode': 'openai_tts',
        ...buildSecurityHeaders(request),
      },
    });
  }

  // Demo seed (IND Construction Los Angeles remodeling samples with duplicate guard)
  if (method === 'POST' && route === 'demo/seed') {
    if (!isAdmin) return jsonResponse(request, 403, { ok: false, error: 'Admin access required.' });
    const samples = [
      {
        name: 'Elena Martinez',
        email: 'elena.martinez@example.com',
        phone: '+1 (818) 555-0142',
        company: 'Homeowner',
        interest: 'Kitchen Remodeling',
        source: 'ai_chat',
        status: 'qualified',
        priority: 'hot',
        deal_value: 85000,
        city: 'Burbank, CA',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'la_kitchen_remodel',
        message: 'Looking for a full kitchen remodel with custom cabinetry, quartz island, and new recessed lighting.',
        ai_summary: 'Qualified Burbank homeowner planning a full kitchen renovation; prefers morning on-site walkthrough.',
      },
      {
        name: 'Marcus Chen',
        email: 'marcus.chen@example.com',
        phone: '+1 (310) 555-0188',
        company: 'Homeowner',
        interest: 'ADU & Garage Conversion',
        source: 'contact_form',
        status: 'proposal',
        priority: 'hot',
        deal_value: 195000,
        city: 'Sherman Oaks, CA',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'la_adu_construction',
        message: 'Interested in building a 750 sq ft detached backyard ADU with architectural plans and LA city permits.',
        ai_summary: 'High-intent Sherman Oaks homeowner requesting design-build proposal for a detached 2-bed ADU.',
      },
      {
        name: 'Sofia Morales',
        email: 'sofia.morales@example.com',
        phone: '+1 (424) 555-0133',
        company: 'Homeowner',
        interest: 'Bathroom Remodeling',
        source: 'contact_form',
        status: 'new',
        priority: 'warm',
        deal_value: 42000,
        city: 'Pasadena, CA',
        utm_source: 'instagram',
        utm_medium: 'paid_social',
        utm_campaign: 'pasadena_bath_remodel',
        message: 'Want to remodel our primary bathroom with a walk-in shower, double vanity, and heated porcelain floors.',
        ai_summary: 'Pasadena homeowner inquiring about a primary bathroom remodel; open to design consultation next week.',
      },
      {
        name: 'David Kowalski',
        email: 'david.kowalski@example.com',
        phone: '+1 (626) 555-0164',
        company: 'Homeowner',
        interest: 'Full Home Renovation',
        source: 'contact_form',
        status: 'won',
        priority: 'hot',
        deal_value: 260000,
        city: 'Studio City, CA',
        utm_source: 'google',
        utm_medium: 'organic',
        utm_campaign: 'brand_search',
        message: 'Approved full interior remodel including kitchen, two bathrooms, hardwood flooring, and patio doors.',
        ai_summary: 'Closed-won Studio City full home renovation with IND Construction design-build team.',
      },
    ];
    const sampleEmails = samples.map((s) => s.email.toLowerCase());
    const { results: existingDemo } = await db
      .prepare(`SELECT lower(email) AS email FROM leads WHERE tenant_id = ? AND lower(email) IN (${sampleEmails.map(() => '?').join(',')})`)
      .bind(tid, ...sampleEmails)
      .all()
      .catch(() => ({ results: [] }));
    const existingSet = new Set((existingDemo || []).map((r) => r.email));
    const created = [];
    for (const s of samples) {
      if (existingSet.has(s.email.toLowerCase())) continue;
      created.push(await createLead(db, tid, s));
    }
    if (!created.length) {
      return jsonResponse(request, 200, { ok: true, created_leads: 0, already_seeded: true });
    }
    await createTask(db, tid, {
      lead_id: created[0].id,
      title: `Confirm on-site remodeling consultation with ${created[0].name}`,
      due_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      assignee: session.full_name || session.username,
    });
    for (const v of [
      { visitor_id: 'v101', session_id: 's101', page_path: '/', referrer_domain: 'google.com', utm_source: 'google', utm_campaign: 'la_kitchen_remodel', dwell_seconds: 148, scroll_depth: 92, event_name: 'pageview', device_type: 'desktop', browser: 'Chrome', os: 'Windows', country: 'US', city: 'Los Angeles' },
      { visitor_id: 'v101', session_id: 's101', page_path: '/', referrer_domain: 'google.com', utm_source: 'google', utm_campaign: 'la_kitchen_remodel', dwell_seconds: 148, scroll_depth: 92, event_name: 'ai_chat_open', cta_label: 'Indie AI Advisor', device_type: 'desktop', browser: 'Chrome', os: 'Windows', country: 'US', city: 'Los Angeles' },
      { visitor_id: 'v102', session_id: 's102', page_path: '/', referrer_domain: 'google.com', utm_source: 'google', utm_campaign: 'la_adu_construction', dwell_seconds: 215, scroll_depth: 100, event_name: 'pageview', device_type: 'mobile', browser: 'Safari', os: 'iOS', country: 'US', city: 'Burbank' },
      { visitor_id: 'v103', session_id: 's103', page_path: '/mi-cuenta/', referrer_domain: 'instagram.com', utm_source: 'instagram', utm_campaign: 'pasadena_bath_remodel', dwell_seconds: 84, scroll_depth: 68, event_name: 'pageview', device_type: 'mobile', browser: 'Chrome', os: 'Android', country: 'US', city: 'Pasadena' },
    ]) {
      await recordVisit(db, tid, v);
    }
    return jsonResponse(request, 201, { ok: true, created_leads: created.length });
  }

  return jsonResponse(request, 404, { ok: false, error: 'CRM endpoint not found.' });
}
