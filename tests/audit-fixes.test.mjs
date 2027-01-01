import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { localDatabase, dispatch } from './site.mjs';
import * as crm from '../functions/api/_crm_db.js';
import * as memory from '../functions/api/_ai_memory.js';
import { registerClientAccount, CLIENT_COOKIE_NAME } from '../functions/api/_client_db.js';
import { SESSION_COOKIE_NAME } from '../functions/api/_crm_security.js';
import { createPasswordResetToken, consumePasswordResetToken } from '../functions/api/_password_reset.js';
import { loadLeadContext } from '../functions/api/_lead_context.js';
import { askRepIndieAgent } from '../functions/api/_crm_copilot.js';
import { askCrmCopilot } from '../functions/api/_crm_answers.js';

const tid = 'ind-main';
let db, stop, repA, repB;

before(async () => {
  ({ db, stop } = await localDatabase());
  await crm.ensureDefaultTenant(db, tid);
  [repA, repB] = await crm.listSalesReps(db, tid);
});

after(async () => {
  await stop?.();
});

async function callApi(route, { method, body, headers = {}, env = {} } = {}) {
  const req = new Request('https://ind.test/api/' + route, {
    method: method || (body ? 'POST' : 'GET'),
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, { DB: db, ...env });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

test('P1: /api/contact persiste sms_consent + city, valida 7-15 dígitos y deduplica leads abiertos sin filtrar PII', async () => {
  // Reject 6-digit phone
  const badPhone = await callApi('contact', {
    body: {
      name: 'Short Phone',
      email: 'short@example.test',
      phone: '555123',
      message: 'Kitchen remodel inquiry',
    },
  });
  assert.equal(badPhone.res.status, 400);

  // Reject 6-digit phone on Indie handoff too
  const badHandoff = await callApi('ai-chat', {
    body: {
      action: 'handoff',
      lead: { name: 'Short Handoff', email: 'shorth@example.test', phone: '555123' },
      messages: [{ role: 'user', content: 'Kitchen remodel' }],
    },
  });
  assert.equal(badHandoff.res.status, 400);

  // First submission with city + sms_consent = true
  const email = 'dedup-consent@example.test';
  const first = await callApi('contact', {
    body: {
      name: 'Elena Consent',
      email,
      phone: '(818) 555-0177',
      city: 'Encino, CA',
      interest: 'Kitchen Remodeling',
      message: 'Full kitchen remodel in Encino.',
      sms_consent: true,
    },
  });
  assert.equal(first.res.status, 201);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.lead, undefined); // never leaks lead PII

  const count1 = await crm.countLeads(db, tid, { search: email });
  assert.equal(count1, 1);
  const lead1 = await db.prepare('SELECT * FROM leads WHERE tenant_id = ? AND lower(email) = ?').bind(tid, email).first();
  assert.equal(lead1.city, 'Encino, CA');
  assert.equal(lead1.sms_consent, 1);
  assert.ok(lead1.sms_consent_at);

  // Second submission with same email and sms_consent: false must deduplicate and NOT downgrade consent
  const second = await callApi('contact', {
    body: {
      name: 'Elena Consent',
      email,
      phone: '(818) 555-0177',
      city: 'Encino, CA',
      interest: 'Kitchen Remodeling',
      message: 'Follow-up detail about quartz countertops.',
      sms_consent: false,
    },
  });
  assert.equal(second.res.status, 201);
  assert.equal(await crm.countLeads(db, tid, { search: email }), 1);

  const leadAfter = await crm.getLead(db, tid, lead1.id);
  assert.equal(leadAfter.owner_rep_id, lead1.owner_rep_id);
  assert.equal(leadAfter.sms_consent, 1);
  assert.ok(leadAfter.notes.length >= 1);

  // Submission without SMS consent stores 0
  const noConsent = await callApi('contact', {
    body: {
      name: 'No SMS Lead',
      email: 'nosms@example.test',
      phone: '(818) 555-0188',
      message: 'Bathroom inquiry without SMS.',
      sms_consent: false,
    },
  });
  assert.equal(noConsent.res.status, 201);
  const noSmsRow = await db.prepare('SELECT sms_consent, sms_consent_at FROM leads WHERE email = ?').bind('nosms@example.test').first();
  assert.equal(noSmsRow.sms_consent, 0);
  assert.equal(noSmsRow.sms_consent_at, '');
});

test('P1: deleteLead limpia client_accounts.lead_id y un nuevo handoff relinka la cuenta automáticamente', async () => {
  const email = 'orphan-heal@example.test';
  const auth = await registerClientAccount(db, {
    full_name: 'Orphan Test',
    email,
    password: crypto.randomUUID(),
  });
  assert.equal(auth.ok, true);
  const beforeRow = await db.prepare('SELECT id, lead_id FROM client_accounts WHERE email = ?').bind(email).first();
  assert.ok(beforeRow.lead_id);

  // Delete lead -> client_accounts.lead_id must be cleared (no dangling foreign ID)
  assert.equal(await crm.deleteLead(db, tid, beforeRow.lead_id), true);
  const cleared = await db.prepare('SELECT lead_id FROM client_accounts WHERE id = ?').bind(beforeRow.id).first();
  assert.equal(cleared.lead_id, '');

  // Logged-in handoff creates a fresh lead and relinks client_accounts.lead_id
  const res = await callApi('ai-chat', {
    headers: { cookie: `${CLIENT_COOKIE_NAME}=${auth.token}` },
    body: {
      action: 'handoff',
      submissionId: crypto.randomUUID(),
      lead: { name: 'Orphan Test', email, phone: '(818) 555-0166', city: 'Burbank', interest: 'ADU' },
      messages: [{ role: 'user', content: 'Building a detached ADU in Burbank.' }],
    },
  });
  assert.equal(res.res.status, 201);

  const relinked = await db.prepare('SELECT lead_id, phone, city FROM client_accounts WHERE id = ?').bind(beforeRow.id).first();
  assert.ok(relinked.lead_id && relinked.lead_id !== beforeRow.lead_id);
  assert.equal(relinked.phone, '(818) 555-0166');
  assert.equal(relinked.city, 'Burbank');
});

test('P1: POST /api/crm/auth/logout requiere sesión y CSRF en modo REQUIRE_LOGIN=1', async () => {
  const admin = await crm.createUser(db, tid, 'logoutadmin', crypto.randomUUID(), 'superadmin', 'CEO Logout');
  const sess = await crm.createSession(db, admin.id, tid);
  const env = { REQUIRE_LOGIN: '1' };

  const noCookie = await callApi('crm/auth/logout', { method: 'POST', env });
  assert.equal(noCookie.res.status, 401);

  const noCsrf = await callApi('crm/auth/logout', {
    method: 'POST',
    env,
    headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.token}` },
  });
  assert.equal(noCsrf.res.status, 403);

  const valid = await callApi('crm/auth/logout', {
    method: 'POST',
    env,
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=${sess.token}`,
      'x-csrf-token': sess.csrf_token,
    },
  });
  assert.equal(valid.res.status, 200);
  assert.equal(await crm.getSession(db, sess.token), null);
});

test('P1: desactivar vendedor reasigna tareas y leads, limpia tokens por subject_id y bloquea forgot/reset', async () => {
  const rep = await crm.createSalesRep(db, tid, {
    name: 'Sofia Dynamic',
    email: 'sofia.dynamic@indconstruction.com',
    phone: '+1 (818) 555-0199',
    shift: 'afternoon',
  });
  const user = await crm.createUser(db, tid, 'sofiadyn', crypto.randomUUID(), 'agent', rep.name, rep.id);
  const sess = await crm.createSession(db, user.id, tid);
  const lead = await crm.createLead(db, tid, { name: 'Lead de Sofia', assigned_to: rep.name, owner_id: rep.id });
  const task = await crm.createTask(db, tid, { lead_id: lead.id, title: 'Llamar a cliente de Sofia' }, rep.id);
  await crm.addRepPanelMessage(db, tid, rep.id, 'user', 'Nota privada antes de baja');
  const { rawToken: preToken } = await createPasswordResetToken(db, {
    tenantId: tid,
    subjectType: 'staff',
    subjectId: user.id,
    email: rep.email,
  });

  // Deactivate with reassignment to repB
  const patch = await callApi(`crm/team/${rep.id}`, {
    method: 'PATCH',
    body: { active: false, reassign_to: repB.id },
  });
  assert.equal(patch.res.status, 200);
  assert.equal(patch.data.rep.reassigned_leads, 1);
  assert.equal(patch.data.rep.reassigned_tasks, 1);

  // Lead and task both reassigned to repB
  const movedLead = await crm.getLead(db, tid, lead.id);
  assert.equal(movedLead.owner_rep_id, repB.id);
  const movedTask = await db.prepare('SELECT owner_rep_id, assignee FROM tasks WHERE id = ?').bind(task.id).first();
  assert.equal(movedTask.owner_rep_id, repB.id);
  assert.equal(movedTask.assignee, repB.name);

  // Session revoked, chat archived, pending reset token deleted
  assert.equal(await crm.getSession(db, sess.token), null);
  assert.equal((await crm.listRepPanelMessages(db, tid, rep.id, 50, false)).length, 0);
  const tokensLeft = await db
    .prepare("SELECT COUNT(*) AS c FROM password_reset_tokens WHERE subject_type = 'staff' AND subject_id = ?")
    .bind(user.id)
    .first();
  assert.equal(tokensLeft.c, 0);

  // auth/forgot for inactive rep must NOT issue a new token
  const forgot = await callApi('crm/auth/forgot', { body: { email: rep.email, lang: 'es' } });
  assert.equal(forgot.res.status, 200);
  const tokensAfterForgot = await db
    .prepare("SELECT COUNT(*) AS c FROM password_reset_tokens WHERE subject_type = 'staff' AND subject_id = ?")
    .bind(user.id)
    .first();
  assert.equal(tokensAfterForgot.c, 0);

  // Even if a token is forcibly created, consumePasswordResetToken must reject inactive rep with 403
  const { rawToken: forcedToken } = await createPasswordResetToken(db, {
    tenantId: tid,
    subjectType: 'staff',
    subjectId: user.id,
    email: rep.email,
  });
  const consumed = await consumePasswordResetToken(db, {
    rawToken: forcedToken,
    subjectType: 'staff',
    newPassword: 'NewPassword123!',
  });
  assert.equal(consumed.ok, false);
  assert.equal(consumed.status, 403);
  assert.ok(preToken.length >= 24);
});

test('P1+P2: reset de contraseña sin oráculo de enumeración y URL dinámica /vendedor/desk/?id= para vendedores nuevos', async (t) => {
  // Without RESEND_API_KEY: emailConfigured is identically false for existing & non-existing emails
  const clientGhost = await callApi('client-auth', { body: { action: 'request_reset', email: 'nobody@example.test', lang: 'en' } });
  assert.equal(clientGhost.data.emailConfigured, false);

  const staffGhost = await callApi('crm/auth/forgot', { body: { email: 'nobody-staff@example.test', lang: 'en' } });
  assert.equal(staffGhost.data.emailConfigured, false);

  // Dynamic 5th active rep receives /vendedor/desk/?id=<rep_id>&reset_token=...
  const dynRep = await crm.createSalesRep(db, tid, {
    name: 'Carlos Fifth',
    email: 'carlos.fifth@indconstruction.com',
    phone: '+1 (818) 555-0155',
    shift: 'afternoon',
  });
  assert.equal(dynRep.shift_end, 18); // P3: afternoon shift ends at 18:00 PT
  await crm.createUser(db, tid, 'carlosfifth', crypto.randomUUID(), 'agent', dynRep.name, dynRep.id);

  const sentBodies = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(String(url), 'https://api.resend.com/emails');
    sentBodies.push(JSON.parse(opts.body));
    return Response.json({ id: 'email_mock_1' });
  });

  const forgotDyn = await callApi('crm/auth/forgot', {
    body: { email: dynRep.email, lang: 'en' },
    env: { RESEND_API_KEY: 're_test_mock' },
  });
  assert.equal(forgotDyn.res.status, 200);
  assert.equal(forgotDyn.data.emailConfigured, true);
  assert.equal(sentBodies.length, 1);
  assert.ok(
    sentBodies[0].html.includes(`/vendedor/desk/?id=${encodeURIComponent(dynRep.id)}&amp;reset_token=`) ||
      sentBodies[0].html.includes(`/vendedor/desk/?id=${encodeURIComponent(dynRep.id)}&reset_token=`),
    sentBodies[0].html,
  );
});

test('P2: rep-desk atribuye Audit Log al owner real, valida campos estrictamente y sincroniza edits a client_accounts', async () => {
  const owner = await crm.createUser(db, tid, 'ceoaudit', crypto.randomUUID(), 'superadmin', 'CEO Real');
  const ownerSess = await crm.createSession(db, owner.id, tid);
  const env = { REQUIRE_LOGIN: '1' };
  const ownerHeaders = {
    cookie: `${SESSION_COOKIE_NAME}=${ownerSess.token}`,
    'x-csrf-token': ownerSess.csrf_token,
  };

  const clientEmail = 'sync-portal@example.test';
  const clientAuth = await registerClientAccount(db, {
    full_name: 'Cliente Sync',
    email: clientEmail,
    password: crypto.randomUUID(),
  });
  const acct = await db.prepare('SELECT id, lead_id FROM client_accounts WHERE email = ?').bind(clientEmail).first();
  await crm.updateLead(db, tid, acct.lead_id, { assigned_to: repA.name });

  // Reject invalid status on rep-desk PATCH
  const badStatus = await callApi(`rep-desk/ethan/leads/${acct.lead_id}`, {
    method: 'PATCH',
    env,
    headers: ownerHeaders,
    body: { status: 'invalid_stage' },
  });
  assert.equal(badStatus.res.status, 400);

  // Coerce empty deal_value to 0 and sync phone/city to client_accounts
  const okPatch = await callApi(`rep-desk/ethan/leads/${acct.lead_id}`, {
    method: 'PATCH',
    env,
    headers: ownerHeaders,
    body: { status: 'qualified', deal_value: '', phone: '(818) 555-0144', city: 'Glendale' },
  });
  assert.equal(okPatch.res.status, 200);
  assert.equal(okPatch.data.lead.deal_value, 0);

  // Verify client_accounts synced AND GET /api/client-auth reads phone + city
  const acctAfter = await db.prepare('SELECT phone, city FROM client_accounts WHERE id = ?').bind(acct.id).first();
  assert.equal(acctAfter.phone, '(818) 555-0144');
  assert.equal(acctAfter.city, 'Glendale');

  const me = await callApi('client-auth', {
    headers: { cookie: `${CLIENT_COOKIE_NAME}=${clientAuth.token}` },
  });
  assert.equal(me.data.client.phone, '(818) 555-0144');
  assert.equal(me.data.client.city, 'Glendale');

  // Verify Audit Log attributes the action to owner ('CEO Real'), NOT rep ('Ethan Parker')
  const logs = (await crm.listAuditLogs(db, tid, { limit: 50 })).filter(
    (l) => l.target_id === acct.lead_id && l.action === 'lead.update',
  );
  assert.ok(logs.length >= 1);
  assert.equal(logs[0].actor_role, 'owner');
  assert.equal(logs[0].actor_name, 'CEO Real');
  assert.equal(logs[0].actor_id, owner.id);

  // Create task via rep-desk -> audited as owner
  const createdTask = await callApi('rep-desk/ethan/tasks', {
    method: 'POST',
    env,
    headers: ownerHeaders,
    body: { title: 'Enviar planos a Cliente Sync', lead_id: acct.lead_id, due_date: '2027-02-15' },
  });
  assert.equal(createdTask.res.status, 201);
  const taskLogs = (await crm.listAuditLogs(db, tid, { limit: 50 })).filter(
    (l) => l.action === 'task.create' && l.target_id === createdTask.data.task.id,
  );
  assert.equal(taskLogs.length, 1);
  assert.equal(taskLogs[0].actor_role, 'owner');

  // Missing CRM audit logs: webhook rotate, memory update/delete, & lead delete
  const rot = await callApi('crm/webhooks/rotate', { method: 'POST', env, headers: ownerHeaders, body: { kind: 'leads' } });
  assert.equal(rot.res.status, 200);
  const rotLogs = (await crm.listAuditLogs(db, tid, { limit: 50 })).filter((l) => l.action === 'webhook.rotate');
  assert.ok(rotLogs.length >= 1);

  const mem = await memory.saveMemory(db, tid, { scope_type: 'admin', source: 'admin_chat', fact: 'Regla auditable de prueba' });
  const memPatch = await callApi(`crm/memories/${mem.id}`, { method: 'PATCH', env, headers: ownerHeaders, body: { audience: 'sales' } });
  assert.equal(memPatch.res.status, 200);
  const memDel = await callApi(`crm/memories/${mem.id}`, { method: 'DELETE', env, headers: ownerHeaders });
  assert.equal(memDel.res.status, 200);
  const allAudit = await crm.listAuditLogs(db, tid, { limit: 80 });
  assert.ok(allAudit.some((l) => l.action === 'memory.update' && l.target_id === mem.id));
  assert.ok(allAudit.some((l) => l.action === 'memory.delete' && l.target_id === mem.id));
});

test('P2: Copiloto CEO responde consultas agregadas sin falsos negativos de contactRequest', async () => {
  for (const q of [
    'Valor del pipeline',
    'Estado de los leads',
    'Turno del equipo',
    'Horarios del equipo',
    'Llamadas del equipo',
  ]) {
    const res = await askCrmCopilot(db, tid, q, { lang: 'es' });
    assert.doesNotMatch(res.reply, /No encontré ese contacto|No encontré ese vendedor/, `Failed for: ${q} -> ${res.reply}`);
    assert.notEqual(res.mode, 'fallback', `Unexpected fallback for: ${q}`);
  }
});

test('P2: loadLeadContext soporta sin tildes, primer nombre e incluye tareas; copilot preserva explicación, acciones válidas y memorias', async (t) => {
  const lead = await crm.createLead(db, tid, {
    name: 'María Gómez',
    assigned_to: repA.name,
    owner_id: repA.id,
    city: 'Pasadena',
    interest: 'Kitchen Remodeling',
  });
  await crm.createTask(db, tid, { lead_id: lead.id, title: 'Confirmar medidas de cocina', due_date: '2027-02-20' }, repA.id);

  // Without accents
  const noAccents = await loadLeadContext(db, tid, 'Revisa el avance de Maria Gomez por favor', repA.id);
  assert.equal(noAccents.length, 1);
  assert.equal(noAccents[0].id, lead.id);
  assert.equal(noAccents[0].tasks.length, 1);
  assert.equal(noAccents[0].tasks[0].title, 'Confirmar medidas de cocina');

  // First name only
  const firstOnly = await loadLeadContext(db, tid, '¿Cómo vamos con Maria?', repA.id);
  assert.ok(firstOnly.some((r) => r.id === lead.id));

  // Rep Copilot: injects California PT date, resolves "tomorrow", keeps valid actions when 1 is invalid, preserves reply + learned_memories
  let capturedSystem = '';
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.ok(String(url).endsWith('/chat/completions'));
    capturedSystem = JSON.parse(opts.body).messages[0].content;
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              reply: 'Preparé el cambio de etapa y la tarea para María Gómez.',
              actions: [
                { type: 'update_lead_stage', lead_id: lead.id, status: 'qualified' },
                { type: 'create_task', lead_id: lead.id, title: 'Llamar mañana', due_date: 'tomorrow' },
                { type: 'update_lead_stage', lead_id: 'nonexistent-lead-id', status: 'won' },
              ],
              learned_memories: [
                { scope_type: 'client', lead_id: lead.id, category: 'preference', fact: 'Prefiere llamadas después de las 2pm' },
              ],
            }),
          },
        },
      ],
    });
  });

  const turn = await askRepIndieAgent(
    db,
    { OPENAI_API_KEY: 'mock' },
    tid,
    repA,
    'Califica a Maria Gomez y crea tarea para mañana',
    [],
    'es',
  );
  assert.ok(capturedSystem.includes('TODAY IN CALIFORNIA (PT):'));
  assert.ok(capturedSystem.includes('Confirmar medidas de cocina'));
  assert.ok(capturedSystem.includes(lead.id));
  assert.equal(turn.actions.length, 2); // 2 valid survived, 1 invalid dropped without wiping valid ones!
  assert.match(turn.actions[1].due_date, /^\d{4}-\d{2}-\d{2}$/); // 'tomorrow' resolved to YYYY-MM-DD
  assert.ok(turn.reply.includes('Preparé el cambio de etapa')); // explanation preserved
  assert.equal(turn.learned_memories.length, 1); // memories NOT discarded when actions exist
});

test('P2: ai-chat contactChange evita falsos positivos en preguntas de obra y detecta cambios de email/nombre', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              reply: 'Con gusto te cuento sobre gabinetes de cocina y opciones de presupuesto.',
              showHandoff: false,
              openAuth: 'none',
              learnedFacts: [],
            }),
          },
        },
      ],
    }),
  );

  // Project question with "cambiar" + "presupuesto" must NOT trigger contactChange canned response
  const projectQ = await callApi('ai-chat', {
    env: { OPENAI_API_KEY: 'mock' },
    body: {
      lang: 'es',
      messages: [{ role: 'user', content: 'Quiero cambiar los gabinetes de mi cocina, ¿qué presupuesto aproximado manejan?' }],
    },
  });
  assert.equal(projectQ.res.status, 200);
  assert.equal(projectQ.data.showHandoff, false);
  assert.ok(projectQ.data.reply.includes('gabinetes de cocina'));

  // Email change request MUST trigger contactChange
  const emailChange = await callApi('ai-chat', {
    env: { OPENAI_API_KEY: 'mock' },
    body: {
      lang: 'es',
      messages: [{ role: 'user', content: 'Quiero cambiar mi correo a nuevo@example.test' }],
    },
  });
  assert.equal(emailChange.res.status, 200);
  assert.equal(emailChange.data.showHandoff, true);
  assert.match(emailChange.data.reply, /formulario/);

  // Name change request in English MUST trigger contactChange
  const nameChange = await callApi('ai-chat', {
    env: { OPENAI_API_KEY: 'mock' },
    body: {
      lang: 'en',
      messages: [{ role: 'user', content: 'Please update my name to Carlos Rivera' }],
    },
  });
  assert.equal(nameChange.res.status, 200);
  assert.equal(nameChange.data.showHandoff, true);
  assert.match(nameChange.data.reply, /consultation form/i);
});

test('P3: _headers sin duplicados, PDF sin inline script, default lang en y shift_end=18', async () => {
  const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
  assert.ok(headers.includes('! X-Frame-Options'));
  assert.ok(headers.includes('! Referrer-Policy'));
  assert.equal((headers.match(/Strict-Transport-Security:/g) || []).length, 1);
  assert.equal((headers.match(/X-Content-Type-Options:/g) || []).length, 1);

  const appJs = await readFile(new URL('../public/crm/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.includes("window.addEventListener('load', () => setTimeout(() => window.print()"), false);
  assert.ok(appJs.includes('win.print()'));
  assert.ok(appJs.includes("'audit', 'overview'"));
  assert.equal(appJs.includes("shift === 'morning' ? 14 : 21"), false);
  assert.ok(appJs.includes("shift === 'morning' ? 14 : 18"));

  const mascot = await readFile(new URL('../src/components/SwiftyMascot.astro', import.meta.url), 'utf8');
  assert.ok(mascot.includes("localStorage.getItem(MASCOT_LANG_KEY) === 'es'"));
  assert.ok(mascot.includes('preserveGuestId: true'));

  const i18n = await readFile(new URL('../public/crm/i18n.js', import.meta.url), 'utf8');
  assert.ok(i18n.includes("label_name: 'Name'"));
  assert.ok(i18n.includes("label_name: 'Nombre'"));
  assert.ok(i18n.includes("label_company: 'Company'"));
  assert.ok(i18n.includes("label_company: 'Empresa'"));

  const crmHtml = await readFile(new URL('../public/crm/index.html', import.meta.url), 'utf8');
  const panelsStart = crmHtml.indexOf('id="tab-rep-panels"');
  const panelsEnd = crmHtml.indexOf('</section>', panelsStart);
  const deactPos = crmHtml.indexOf('id="rep-deactivate-modal"');
  assert.ok(deactPos > panelsEnd, '#rep-deactivate-modal must live outside #tab-rep-panels so it is visible from #tab-team');
});

test('Review fixes: dedup no sobrescribe contacto existente, tildes con puntuación, deal_value vacío en CRM y baja sin reassign_to', async () => {
  // 1. Unauthenticated dedup must NOT overwrite existing non-empty name/phone/city/interest
  const email = 'protected-lead@example.test';
  const orig = await callApi('contact', {
    body: {
      name: 'Rachel Protected',
      email,
      phone: '(818) 555-0101',
      city: 'Beverly Hills',
      interest: 'ADU',
      message: 'Initial verified inquiry.',
      sms_consent: false,
    },
  });
  assert.equal(orig.res.status, 201);
  const attacker = await callApi('contact', {
    body: {
      name: 'Spoofed Name',
      email,
      phone: '(213) 555-9999',
      city: 'Fake City',
      interest: 'Roofing',
      message: 'Second unauthenticated message.',
      sms_consent: true,
    },
  });
  assert.equal(attacker.res.status, 201);
  const after = await db.prepare('SELECT * FROM leads WHERE tenant_id = ? AND lower(email) = ?').bind(tid, email).first();
  assert.equal(after.name, 'Rachel Protected');
  assert.equal(after.phone, '(818) 555-0101');
  assert.equal(after.city, 'Beverly Hills');
  assert.equal(after.interest, 'ADU');
  assert.equal(after.sms_consent, 1); // consent can upgrade 0->1

  // 2. PATCH /api/crm/leads/:id coerces empty deal_value to 0 server-side
  const patchEmpty = await callApi(`crm/leads/${after.id}`, {
    method: 'PATCH',
    body: { deal_value: '' },
  });
  assert.equal(patchEmpty.res.status, 200);
  assert.equal(patchEmpty.data.lead.deal_value, 0);

  // 3. loadLeadContext matches names followed by punctuation (period) and hyphenated names
  const hyph = await crm.createLead(db, tid, {
    name: 'Jean-Luc Picard',
    assigned_to: repA.name,
    owner_id: repA.id,
  });
  const dotMatch = await loadLeadContext(db, tid, 'Revisa a Jean-Luc Picard.', repA.id);
  assert.ok(dotMatch.some((r) => r.id === hyph.id));
  const firstDotMatch = await loadLeadContext(db, tid, 'Info de María.', repA.id);
  assert.ok(firstDotMatch.length >= 1);

  // 4. Deactivating a rep without reassign_to unassigns open leads & tasks instead of stranding them
  const repNoReassign = await crm.createSalesRep(db, tid, {
    name: 'Auto Unassign Rep',
    email: 'autounassign@indconstruction.com',
    phone: '+1 (818) 555-0177',
    shift: 'morning',
  });
  const strandedLead = await crm.createLead(db, tid, { name: 'Lead Sin Reassign', assigned_to: repNoReassign.name, owner_id: repNoReassign.id });
  const strandedTask = await crm.createTask(db, tid, { lead_id: strandedLead.id, title: 'Task Sin Reassign' }, repNoReassign.id);
  const deact = await callApi(`crm/team/${repNoReassign.id}`, {
    method: 'PATCH',
    body: { active: false },
  });
  assert.equal(deact.res.status, 200);
  assert.equal((await crm.getLead(db, tid, strandedLead.id)).owner_rep_id, '');
  const taskAfter = await db.prepare('SELECT owner_rep_id, assignee FROM tasks WHERE id = ?').bind(strandedTask.id).first();
  assert.equal(taskAfter.owner_rep_id, '');
  assert.equal(taskAfter.assignee, '');
});
