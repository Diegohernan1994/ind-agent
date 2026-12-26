/**
 * Isolated Sales Rep Mini-CRM API (/api/rep-desk/:slug/*).
 * Strictly scoped to a single real salesperson. Every action writes to the shared D1 tables
 * so the business owner supervises 100% of activity in /crm/ -> Vendedores (Equipo).
 *
 * Permissions enforced server-side:
 * - Rep CAN: view own leads, create own leads, update stage/priority/deal_value/notes,
 *   log call clicks, manage own tasks, and chat with their personal Indie AI Agent (with actions).
 * - Rep CANNOT: view other reps' leads, delete leads, reassign leads, or access company CRM routes.
 */

import { askRepIndieAgent, executeRepAiActions } from '../_crm_copilot.js';
import { deleteMemory, listMemoriesForRep } from '../_ai_memory.js';
import { validateFields, validDate } from '../_crm_identity.js';
import {
  addLeadNote,
  addRepPanelMessage,
  clearRepPanelMessages,
  createLead,
  createTask,
  ensureDefaultTenant,
  getCaliforniaHour,
  getLead,
  getRepActivitySnapshot,
  getSession,
  listRepPanelMessages,
  listRepPanels,
  notifyLeadAssigned,
  recordCallClick,
  updateLead,
  updateTask,
  VALID_LEAD_STATUSES,
  VALID_PRIORITIES,
  VALID_TASK_STATUSES,
} from '../_crm_db.js';
import {
  buildSecurityHeaders,
  jsonResponse,
  parseCookie,
  sanitizeText,
  SESSION_COOKIE_NAME,
  timingSafeEqual,
} from '../_crm_security.js';

const TEMP_REP_DESK_NO_AUTH = true; // Matches TEMP_CRM_NO_AUTH during demo/testing — flip to false before launch.
const TENANT_ID = 'ind-main';

function slugForRep(rep) {
  if (rep?.linked_account?.username) return rep.linked_account.username.toLowerCase();
  if (rep?.email && rep.email.includes('@')) return rep.email.split('@')[0].toLowerCase();
  return String(rep?.name || rep?.id || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)[0]
    .replace(/[^a-z0-9_-]/g, '');
}

async function resolveRepBySlug(db, tid, slug) {
  const clean = String(slug || '').trim().toLowerCase();
  if (!clean) return null;
  const panels = await listRepPanels(db, tid);
  return (
    panels.find((p) => p.id.toLowerCase() === clean) ||
    panels.find((p) => slugForRep(p) === clean) ||
    panels.find((p) => String(p.name || '').trim().toLowerCase().split(/\s+/)[0] === clean) ||
    panels.find((p) => p.id.toLowerCase().endsWith(`_${clean}`)) ||
    null
  );
}

async function readJson(request, maxBytes = 64000) {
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

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const segments = Array.isArray(params.route) ? params.route : params.route ? [params.route] : [];
  const db = env?.DB;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildSecurityHeaders(request) });
  }
  if (!db) {
    return jsonResponse(request, 503, { ok: false, error: 'Database (D1) is not configured.' });
  }

  await ensureDefaultTenant(db, TENANT_ID).catch(() => {});

  const slug = segments[0] || '';
  const action = segments[1] || '';
  const subId = segments[2] || '';
  const subAction = segments[3] || '';

  const rep = await resolveRepBySlug(db, TENANT_ID, slug);
  if (!rep) {
    return jsonResponse(request, 404, { ok: false, error: 'Sales representative not found.' });
  }

  // Auth & CSRF gate (when TEMP_REP_DESK_NO_AUTH is set to false)
  let actorName = rep.name;
  let activeSession = null;
  if (!TEMP_REP_DESK_NO_AUTH) {
    const token = parseCookie(request, SESSION_COOKIE_NAME);
    const session = await getSession(db, token);
    if (!session) {
      return jsonResponse(request, 401, { ok: false, error: 'Sign in required.' });
    }
    const isAdmin = session.role === 'superadmin' || session.role === 'tenant_admin';
    if (!isAdmin && session.rep_id !== rep.id) {
      return jsonResponse(request, 403, { ok: false, error: 'You only have access to your own workspace.' });
    }
    if (!['GET', 'HEAD'].includes(method)) {
      const provided = (request.headers.get('x-csrf-token') || '').trim();
      if (!provided || !timingSafeEqual(provided, session.csrf_token)) {
        return jsonResponse(request, 403, { ok: false, error: 'Invalid or missing CSRF token.' });
      }
    }
    activeSession = session;
    actorName = session.full_name || session.username || rep.name;
  }

  // GET /api/rep-desk/:slug/bootstrap
  if (method === 'GET' && action === 'bootstrap') {
    const snapshot = await getRepActivitySnapshot(db, TENANT_ID, rep.id);
    if (!snapshot) return jsonResponse(request, 404, { ok: false, error: 'Workspace unavailable.' });
    const leadIds = (snapshot.leads || []).map((l) => l.id).filter(Boolean);
    const memories = await listMemoriesForRep(db, TENANT_ID, rep.id, leadIds, 60).catch(() => ({ client: [], rep: [], admin: [] }));
    return jsonResponse(request, 200, {
      ok: true,
      csrfToken: activeSession?.csrf_token || (TEMP_REP_DESK_NO_AUTH ? 'temp-csrf-token' : ''),
      california_hour: getCaliforniaHour(),
      memories,
      ...snapshot,
    });
  }

  // DELETE /api/rep-desk/:slug/memories/:memId
  if (method === 'DELETE' && action === 'memories' && subId) {
    const snapshot = await getRepActivitySnapshot(db, TENANT_ID, rep.id);
    const allowedScopes = [rep.id, ...(snapshot?.leads || []).map((l) => l.id)];
    const ok = await deleteMemory(db, TENANT_ID, subId, allowedScopes);
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Memory not found.' });
  }

  // POST /api/rep-desk/:slug/chat
  if (method === 'POST' && action === 'chat') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const question = String(parsed.data.question || '').trim();
    if (!question) return jsonResponse(request, 400, { ok: false, error: 'Message is required.' });
    if (question.length > 800) return jsonResponse(request, 400, { ok: false, error: 'Message too long.' });
    const lang = parsed.data.lang === 'en' ? 'en' : 'es';

    const history = await listRepPanelMessages(db, TENANT_ID, rep.id, 20);
    const userMsg = await addRepPanelMessage(db, TENANT_ID, rep.id, 'user', question, actorName);
    const ai = await askRepIndieAgent(db, env, TENANT_ID, rep, question, history, lang);
    const executed = await executeRepAiActions(db, TENANT_ID, rep, ai.actions || []);
    const assistantMsg = await addRepPanelMessage(db, TENANT_ID, rep.id, 'assistant', ai.reply, 'indie');
    return jsonResponse(request, 200, {
      ok: true,
      mode: ai.mode,
      user_message: userMsg,
      assistant_message: assistantMsg,
      executed_actions: executed,
      learned_memories: ai.learned_memories || [],
      draft: ai.draft || null,
    });
  }

  // DELETE /api/rep-desk/:slug/messages
  if (method === 'DELETE' && action === 'messages') {
    const deleted = await clearRepPanelMessages(db, TENANT_ID, rep.id);
    return jsonResponse(request, 200, { ok: true, deleted });
  }

  // POST /api/rep-desk/:slug/leads (always assigned to THIS rep)
  if (method === 'POST' && action === 'leads' && !subId) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const name = sanitizeText(parsed.data.name || '', 120);
    if (!name) return jsonResponse(request, 400, { ok: false, error: 'Lead name is required.' });
    const toValidate = {
      name,
      email: typeof parsed.data.email === 'string' ? parsed.data.email.trim() : '',
      phone: typeof parsed.data.phone === 'string' ? parsed.data.phone.trim() : '',
      interest: typeof parsed.data.interest === 'string' ? parsed.data.interest.trim() : 'Home Remodeling',
    };
    if ('deal_value' in parsed.data && parsed.data.deal_value !== '' && parsed.data.deal_value != null) {
      toValidate.deal_value = parsed.data.deal_value;
    }
    const fieldErr = validateFields(toValidate);
    if (fieldErr) return jsonResponse(request, 400, { ok: false, error: fieldErr });

    const lead = await createLead(db, TENANT_ID, {
      name,
      email: sanitizeText(toValidate.email, 160),
      phone: sanitizeText(toValidate.phone, 40),
      company: 'Homeowner',
      city: sanitizeText(parsed.data.city || '', 100),
      interest: sanitizeText(toValidate.interest || 'Home Remodeling', 120),
      priority: VALID_PRIORITIES.includes(parsed.data.priority) ? parsed.data.priority : 'warm',
      status: VALID_LEAD_STATUSES.includes(parsed.data.status) ? parsed.data.status : 'new',
      deal_value: Number(parsed.data.deal_value || 0) || 0,
      message: sanitizeText(parsed.data.message || '', 1500),
      source: 'manual',
      assigned_to: rep.name,
    });
    await notifyLeadAssigned(db, env, TENANT_ID, lead).catch(() => {});
    return jsonResponse(request, 201, { ok: true, lead });
  }

  // Lead-specific routes (strictly verify lead belongs to THIS rep; no DELETE, no reassign)
  if (action === 'leads' && subId) {
    const existing = await getLead(db, TENANT_ID, subId);
    if (!existing || existing.assigned_to !== rep.name) {
      return jsonResponse(request, 404, { ok: false, error: 'Lead not found in your workspace.' });
    }

    if (method === 'GET' && !subAction) {
      return jsonResponse(request, 200, { ok: true, lead: existing });
    }

    if (method === 'PATCH' && !subAction) {
      const parsed = await readJson(request);
      if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
      const patch = {};
      const checkPayload = {};
      if ('status' in parsed.data && VALID_LEAD_STATUSES.includes(parsed.data.status)) patch.status = parsed.data.status;
      if ('priority' in parsed.data && VALID_PRIORITIES.includes(parsed.data.priority)) patch.priority = parsed.data.priority;
      if ('deal_value' in parsed.data && parsed.data.deal_value !== '' && parsed.data.deal_value != null) {
        checkPayload.deal_value = parsed.data.deal_value;
        patch.deal_value = Number(parsed.data.deal_value || 0) || 0;
      }
      if ('phone' in parsed.data) {
        checkPayload.phone = typeof parsed.data.phone === 'string' ? parsed.data.phone.trim() : '';
        patch.phone = sanitizeText(checkPayload.phone, 40);
      }
      if ('email' in parsed.data) {
        checkPayload.email = typeof parsed.data.email === 'string' ? parsed.data.email.trim() : '';
        patch.email = sanitizeText(checkPayload.email, 160);
      }
      if ('city' in parsed.data) patch.city = sanitizeText(parsed.data.city || '', 100);
      if ('interest' in parsed.data) {
        checkPayload.interest = typeof parsed.data.interest === 'string' ? parsed.data.interest.trim() : '';
        patch.interest = sanitizeText(checkPayload.interest, 120);
      }
      const fieldErr = validateFields(checkPayload);
      if (fieldErr) return jsonResponse(request, 400, { ok: false, error: fieldErr });
      // assigned_to is intentionally ignored — rep cannot reassign leads
      const updated = await updateLead(db, TENANT_ID, subId, patch);
      return jsonResponse(request, 200, { ok: true, lead: updated });
    }

    if (method === 'POST' && subAction === 'notes') {
      const parsed = await readJson(request);
      if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
      const body = sanitizeText(parsed.data.body || '', 2000);
      if (!body) return jsonResponse(request, 400, { ok: false, error: 'Note body is required.' });
      const note = await addLeadNote(db, TENANT_ID, subId, actorName, body);
      return jsonResponse(request, 201, { ok: true, note });
    }

    if (method === 'POST' && subAction === 'call-click') {
      const click = await recordCallClick(db, TENANT_ID, subId, actorName);
      return jsonResponse(request, 201, { ok: true, click });
    }

    if (method === 'POST' && subAction === 'outreach') {
      const parsed = await readJson(request);
      if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
      const ch = parsed.data.channel === 'sms' ? 'SMS' : 'Email';
      const summary = sanitizeText(parsed.data.summary || `Abrió ${ch} prellenado desde su cuenta personal.`, 400);
      const note = await addLeadNote(db, TENANT_ID, subId, `${actorName} (${ch})`, summary);
      return jsonResponse(request, 201, { ok: true, note });
    }
  }

  // Tasks (strictly scoped to THIS rep)
  if (method === 'POST' && action === 'tasks' && !subId) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const title = sanitizeText(parsed.data.title || '', 200);
    if (!title) return jsonResponse(request, 400, { ok: false, error: 'Task title is required.' });
    const dueDate = sanitizeText(parsed.data.due_date || '', 20);
    if (dueDate && !validDate(dueDate)) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid due date (expected YYYY-MM-DD).' });
    }
    let leadId = null;
    if (parsed.data.lead_id) {
      const l = await getLead(db, TENANT_ID, String(parsed.data.lead_id));
      if (l && l.assigned_to === rep.name) leadId = l.id;
    }
    try {
      const task = await createTask(db, TENANT_ID, {
        lead_id: leadId,
        title,
        due_date: dueDate,
        assignee: rep.name,
      });
      return jsonResponse(request, 201, { ok: true, task });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid task.' });
    }
  }

  if (method === 'PATCH' && action === 'tasks' && subId) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!VALID_TASK_STATUSES.includes(parsed.data.status)) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid task status.' });
    }
    const ownTask = await db
      .prepare('SELECT id FROM tasks WHERE id = ? AND tenant_id = ? AND assignee = ?')
      .bind(subId, TENANT_ID, rep.name)
      .first();
    if (!ownTask) return jsonResponse(request, 404, { ok: false, error: 'Task not found.' });
    const ok = await updateTask(db, TENANT_ID, subId, parsed.data.status);
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Task not found.' });
  }

  return jsonResponse(request, 404, { ok: false, error: 'Rep desk endpoint not found.' });
}
