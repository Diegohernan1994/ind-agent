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

import { askRepIndieAgent } from '../_crm_copilot.js';
import { deleteMemory, listMemoriesForRep, saveMemory } from '../_ai_memory.js';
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
    panels.find((p) => (p.name || '').toLowerCase().startsWith(clean)) ||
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

async function executeRepAiActions(db, tid, rep, actions = []) {
  const executed = [];
  if (!Array.isArray(actions) || !actions.length) return executed;

  for (const act of actions.slice(0, 5)) {
    const type = String(act?.type || '');
    if (type === 'update_lead_stage' && act.lead_id) {
      const lead = await getLead(db, tid, String(act.lead_id));
      if (!lead || lead.assigned_to !== rep.name) continue;
      const patch = {};
      if (act.status && VALID_LEAD_STATUSES.includes(act.status)) patch.status = act.status;
      if (act.priority && VALID_PRIORITIES.includes(act.priority)) patch.priority = act.priority;
      if (Object.keys(patch).length > 0) {
        const updated = await updateLead(db, tid, lead.id, patch);
        if (updated) {
          executed.push({ type, lead_id: lead.id, lead_name: lead.name, ...patch });
        }
      }
    } else if (type === 'add_lead_note' && act.lead_id && act.body) {
      const lead = await getLead(db, tid, String(act.lead_id));
      if (!lead || lead.assigned_to !== rep.name) continue;
      const body = sanitizeText(String(act.body), 1500);
      if (!body) continue;
      const note = await addLeadNote(db, tid, lead.id, `${rep.name} (via Indie IA)`, body);
      if (note) {
        executed.push({ type, lead_id: lead.id, lead_name: lead.name, body });
      }
    } else if (type === 'create_task' && act.title) {
      const title = sanitizeText(String(act.title), 200);
      if (!title) continue;
      let leadId = '';
      if (act.lead_id) {
        const lead = await getLead(db, tid, String(act.lead_id));
        if (lead && lead.assigned_to === rep.name) leadId = lead.id;
      }
      const task = await createTask(db, tid, {
        lead_id: leadId || null,
        title,
        due_date: sanitizeText(String(act.due_date || ''), 20),
        assignee: rep.name,
      });
      if (task) {
        executed.push({ type, task_id: task.id, title: task.title });
      }
    }
  }
  return executed;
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

  // Auth gate (when TEMP_REP_DESK_NO_AUTH is set to false)
  let actorName = rep.name;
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
    const lead = await createLead(db, TENANT_ID, {
      name,
      email: sanitizeText(parsed.data.email || '', 160),
      phone: sanitizeText(parsed.data.phone || '', 40),
      city: sanitizeText(parsed.data.city || '', 100),
      interest: sanitizeText(parsed.data.interest || 'Home Remodeling', 120),
      priority: VALID_PRIORITIES.includes(parsed.data.priority) ? parsed.data.priority : 'warm',
      status: VALID_LEAD_STATUSES.includes(parsed.data.status) ? parsed.data.status : 'new',
      deal_value: Number(parsed.data.deal_value || 0) || 0,
      message: sanitizeText(parsed.data.message || '', 1500),
      source: 'manual',
      assigned_to: rep.name,
    });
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
      if ('status' in parsed.data && VALID_LEAD_STATUSES.includes(parsed.data.status)) patch.status = parsed.data.status;
      if ('priority' in parsed.data && VALID_PRIORITIES.includes(parsed.data.priority)) patch.priority = parsed.data.priority;
      if ('deal_value' in parsed.data) patch.deal_value = Number(parsed.data.deal_value || 0) || 0;
      if ('phone' in parsed.data) patch.phone = sanitizeText(parsed.data.phone || '', 40);
      if ('email' in parsed.data) patch.email = sanitizeText(parsed.data.email || '', 160);
      if ('city' in parsed.data) patch.city = sanitizeText(parsed.data.city || '', 100);
      if ('interest' in parsed.data) patch.interest = sanitizeText(parsed.data.interest || '', 120);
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
      await saveMemory(db, TENANT_ID, {
        scope_type: 'client',
        scope_id: subId,
        category: 'note',
        fact: body,
        source: 'rep_note',
      }).catch(() => {});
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
    let leadId = null;
    if (parsed.data.lead_id) {
      const l = await getLead(db, TENANT_ID, String(parsed.data.lead_id));
      if (l && l.assigned_to === rep.name) leadId = l.id;
    }
    const task = await createTask(db, TENANT_ID, {
      lead_id: leadId,
      title,
      due_date: sanitizeText(parsed.data.due_date || '', 20),
      assignee: rep.name,
    });
    return jsonResponse(request, 201, { ok: true, task });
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
