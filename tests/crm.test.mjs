import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { localDatabase, dispatch } from './site.mjs';
import * as crm from '../functions/api/_crm_db.js';
import * as memory from '../functions/api/_ai_memory.js';
import { registerClientAccount, CLIENT_COOKIE_NAME } from '../functions/api/_client_db.js';
import { SESSION_COOKIE_NAME } from '../functions/api/_crm_security.js';

const tid = 'ind-main';
let db, stop, a, b;
const desk = 'rep-desk/ethan/';
before(async () => {
  ({ db, stop } = await localDatabase());
  await crm.ensureDefaultTenant(db, tid);
  [a, b] = await crm.listSalesReps(db, tid);
});
after(async () => {
  await stop?.();
});
const run = (sql, ...args) =>
  db
    .prepare(sql)
    .bind(...args)
    .run();
const create = (name) =>
  crm.createLead(db, tid, { name, assigned_to: a.name, email: 'test@example.test', phone: '+12135550123' });
async function api(path, body, options = {}) {
  const request = new Request('https://demo.test/api/' + path, {
    method: options.method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...options.headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(request, { DB: db, ...options.env });
  const data = await res.json();
  assert.equal(res.status, options.status || 200, path + ' ' + (data.error || ''));
  return data;
}

test('Una venta transferida conserva su tarea abierta, nota y fecha de contacto real', async () => {
  const l = await create('Ana Prueba');
  const task = await crm.createTask(db, tid, { lead_id: l.id, title: 'Solicitar planos' }, a.id);
  await crm.recordCallClick(db, tid, l.id, 'Demo', a.id);
  const attempted = await crm.getLead(db, tid, l.id, a.id);
  assert.equal(attempted.call_clicks, 1);
  assert.ok(!attempted.first_contacted_at);
  await crm.updateLead(db, tid, l.id, { status: 'qualified' }, a.id);
  await crm.addRepPanelMessage(db, tid, a.id, 'user', 'Conversación sobre Ana');
  await crm.updateLead(db, tid, l.id, { assigned_to: b.name });
  assert.equal(await crm.getLead(db, tid, l.id, a.id), null);
  const now = await crm.getLead(db, tid, l.id, b.id);
  assert.ok(now.first_contacted_at);
  assert.equal(now.tasks[0].assignee, b.name);
  assert.equal(now.tasks[0].id, task.id);
  assert.ok(now.notes.length);
  const old = await crm.getRepActivitySnapshot(db, tid, a.id);
  assert.equal(old.totals.pending, 0);
  assert.equal(old.agent_messages.length, 0);
  assert.equal(old.call_clicks.length, 0);
  const archive = await api('crm/rep-panels/' + a.id + '/messages?archive=1');
  assert.equal(archive.messages[0].body, 'Conversación sobre Ana');
  assert.equal(await crm.updateTask(db, tid, task.id, 'done', b.id), true);
  await crm.updateLead(db, tid, l.id, { assigned_to: a.name });
  assert.equal(await crm.updateTask(db, tid, task.id, 'open'), true);
  assert.equal((await crm.listTasks(db, tid, a.id))[0].id, task.id);
  await crm.updateLead(db, tid, l.id, { assigned_to: b.name });
});

test('Memoria por audiencia, con publicación explícita del administrador y traspaso de cartera', async () => {
  const l = await create('Carla Prueba');
  const client = (source) =>
    memory.saveMemory(db, tid, {
      scope_type: 'client',
      scope_id: l.id,
      source,
      fact: 'Preferencia ' + source,
    });
  await client('web_chat');
  await client('rep_chat');
  await client('admin_chat');
  const owner = await memory.saveMemory(db, tid, {
    scope_type: 'admin',
    source: 'admin_chat',
    fact: 'Procedimiento interno de ejemplo',
  });
  const mine = await memory.listMemoriesForRep(db, tid, a.id);
  assert.equal(mine.admin.length, 0);
  assert.deepEqual(mine.client.map((c) => c.source).sort(), ['rep_chat', 'web_chat']);
  assert.deepEqual(
    (await memory.listMemoriesForClient(db, tid, l.id)).map((c) => c.source),
    ['web_chat'],
  );
  assert.equal((await memory.listMemoriesForRep(db, tid, b.id)).client.length, 0);
  await api('crm/memories/' + owner.id, { audience: 'sales' }, { method: 'PATCH' });
  assert.equal((await memory.listMemoriesForRep(db, tid, b.id)).admin[0].id, owner.id);
  await crm.updateLead(db, tid, l.id, { assigned_to: b.name });
  assert.equal((await memory.listMemoriesForRep(db, tid, a.id)).client.length, 0);
  assert.equal((await memory.listMemoriesForRep(db, tid, b.id)).client.length, 2);
});

test('El CRM y el escritorio aplican los mismos permisos a una sesión de vendedor', async () => {
  const l = await create('Raúl Prueba');
  const user = await crm.createUser(db, tid, 'vendedorqa', crypto.randomUUID(), 'agent', a.name, a.id);
  const session = await crm.createSession(db, user.id, tid);
  const env = { REQUIRE_LOGIN: '1' };
  const headers = { cookie: SESSION_COOKIE_NAME + '=' + session.token, 'x-csrf-token': session.csrf_token };
  await api(desk + 'bootstrap', null, { env, status: 401 });
  const panel = await api(desk + 'bootstrap', null, { env, headers });
  assert.equal(panel.rep.id, a.id);
  assert.deepEqual(
    panel.leads.map((row) => row.id),
    [l.id],
  );
  const mine = await api('crm/rep-panels', null, { env, headers });
  assert.deepEqual(
    mine.panels.map((p) => p.id),
    [a.id],
  );
  for (const path of [
    'rep-desk/noah/bootstrap',
    'crm/rep-panels/' + b.id + '/activity',
    'crm/memories',
    'crm/agent-conversations',
  ]) {
    await api(path, null, { env, headers, status: 403 });
  }
  const report = {
    subject: 'Consulta propia',
    message: 'Necesito ayuda con la agenda',
    attachments: [{ name: 'img.png', dataUrl: 'data:image/png;base64,AAAA' }],
  };
  await api('crm/support', report, { env, headers, status: 201 });
  await api('crm/support', { ...report, subject: 'Consulta de administración' }, { status: 201 });
  const tickets = (await api('crm/support', null, { env, headers })).tickets;
  assert.deepEqual(
    tickets.map((t) => t.subject),
    [report.subject],
  );
  assert.equal(tickets[0].attachments[0].name, 'img.png');
  assert.equal((await api('crm/support')).tickets.length, 2);
  const one = await api('crm/leads/' + l.id, null, { env, headers });
  assert.equal(one.lead.id, l.id);
  assert.equal(one.lead.client_ip, undefined);
  await crm.updateSalesRep(db, tid, a.id, { name: 'Rafael Demo' });
  assert.equal((await api(desk + 'bootstrap', null, { env, headers })).leads[0].id, l.id);
  await crm.updateSalesRep(db, tid, a.id, { name: a.name });
});

test('Propuesta verificada, cancelación, confirmación única y recuperación del borrador', async (t) => {
  const l = await create('Valeria Prueba');
  await crm.updateLead(db, tid, l.id, { status: 'qualified' });
  const env = { OPENAI_API_KEY: 'mock' };
  const actions = [
    { type: 'update_lead_stage', lead_id: l.id, priority: 'hot' },
    { type: 'create_task', lead_id: l.id, title: 'Visitar obra', due_date: '2027-02-09' },
    { type: 'add_lead_note', lead_id: l.id, body: 'Revisar planos' },
  ];
  const draft = { channel: 'email', lead_id: l.id, body: 'Hola Valeria', subject: 'Visita' };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(String(url).endsWith('/chat/completions'));
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ actions, reply: 'Hecho', draft }) } }],
    });
  });
  const ask = () =>
    api(
      desk + 'chat',
      { question: 'Prioriza a Valeria Prueba, agrega la nota y prepara una visita.' },
      { env },
    );
  const decide = (turn, decision, status = 200) =>
    api(desk + 'proposals/' + turn.assistant_message.id, { decision }, { status });
  const first = await ask();
  assert.equal(first.proposal?.state, 'pending');
  assert.equal((await decide(first, 'cancel')).state, 'cancelled');
  assert.notEqual((await crm.getLead(db, tid, l.id)).priority, 'hot');
  const turn = await ask();
  assert.equal((await decide(turn, 'confirm')).state, 'confirmed');
  assert.equal((await decide(turn, 'confirm')).state, 'confirmed');
  const lead = await crm.getLead(db, tid, l.id);
  assert.equal(lead.priority, 'hot');
  assert.equal(lead.status, 'qualified');
  assert.equal(lead.tasks.length, 1);
  assert.equal(lead.notes.length, 1);
  const last = (await api(desk + 'bootstrap')).agent_messages.at(-1);
  assert.equal(last.draft.body, draft.body);
  assert.equal(last.proposal.state, 'confirmed');
  const pending = await ask();
  await crm.updateLead(db, tid, l.id, { assigned_to: b.name });
  await decide(pending, 'confirm', 409);
  assert.equal((await crm.getLead(db, tid, l.id, b.id)).tasks.length, 1);
});

test('La mascota mantiene la ficha de la sesión, distingue proyectos nuevos y admite reintentos', async () => {
  const email = 'cuenta@example.test';
  const old = await crm.createLead(db, tid, { name: 'Contacto anterior', email, assigned_to: b.name });
  const account = await registerClientAccount(db, {
    full_name: 'Sol Prueba',
    email,
    password: crypto.randomUUID(),
  });
  assert.ok(account.token);
  const { lead_id } = await db
    .prepare('SELECT lead_id FROM client_accounts WHERE email=?')
    .bind(email)
    .first();
  assert.ok(lead_id && lead_id !== old.id);
  const headers = { cookie: CLIENT_COOKIE_NAME + '=' + account.token };
  const send = (body) => api('ai-chat', body, { headers, status: 201 });
  const request = {
    action: 'handoff',
    submissionId: crypto.randomUUID(),
    lead: { name: 'Sol Prueba', email },
    messages: [{ role: 'user', content: 'Planificar el proyecto de cocina' }],
  };
  await send(request);
  await send(request);
  assert.equal((await crm.getLead(db, tid, lead_id)).notes.length, 1);
  assert.equal((await crm.getLead(db, tid, old.id)).notes.length, 0);
  assert.equal(await crm.countLeads(db, tid, { search: email }), 2);
  const next = { ...request, submissionId: crypto.randomUUID(), newProject: true };
  await send(next);
  await send(next);
  assert.equal(await crm.countLeads(db, tid, { search: email }), 3);
});

test('Los totales se calculan en D1 antes de paginar y sin consumir IA', async (t) => {
  const totals = await crm.repTotals(db, tid, a.id);
  await run(
    `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<104)
    INSERT INTO leads(id,tenant_id,name,assigned_to,owner_rep_id,deal_value,created_at,updated_at)
    SELECT 'lead'||x,?,'Demo '||x,?,?,100,datetime('now'),datetime('now') FROM n`,
    tid,
    a.name,
    a.id,
  );
  await run(
    `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100)
    INSERT INTO tasks(id,tenant_id,title,assignee,owner_rep_id,created_at,status)
    SELECT 'task'||x,?,'Demo '||x,?,?,datetime('now'),'done' FROM n`,
    tid,
    a.name,
    a.id,
  );
  await crm.createTask(db, tid, { title: 'Tarea a la vista' }, a.id);
  const first = await api(desk + 'bootstrap'),
    last = await api(desk + 'bootstrap?page=2');
  assert.equal(first.leads.length, 100);
  assert.equal(first.hasMore, true);
  assert.equal(last.hasMore, false);
  assert.equal(first.totals.assigned, totals.assigned + 104);
  assert.equal(first.totals.pipeline, totals.pipeline + 10400);
  assert.equal(new Set([...first.leads, ...last.leads].map((x) => x.id)).size, first.totals.assigned);
  assert.equal(first.tasks[0].status, 'open');
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No network in tests');
  });
  const env = { OPENAI_API_KEY: 'mock' };
  const summary = await api(desk + 'chat', { question: 'Mis tareas pendientes', lang: 'es' }, { env });
  assert.ok(summary.assistant_message.body.includes('Tareas pendientes: ' + (totals.pending + 1)));
  const count = await crm.countLeads(db, tid);
  const admin = await api('crm/copilot/chat', { question: '¿Cuántos clientes tengo?', lang: 'es' }, { env });
  assert.ok(admin.reply.includes(String(count)), admin.reply);
  assert.equal(network.mock.callCount(), 0);
});

test('Reservas diarias para ventas y administración, con bloqueo si D1 falla', async () => {
  const quotaTenant = 'quota-qa';
  await crm.ensureDefaultTenant(db, quotaTenant);
  await run('UPDATE tenants SET daily_ai_limit=20 WHERE id=?', quotaTenant);
  const reserve = async (channel) => (await crm.reserveAiQuota(db, quotaTenant, {}, channel)).allowed;
  for (let i = 0; i < 15; i++) assert.equal(await reserve('public'), true);
  assert.equal(await reserve('public'), false);
  for (let i = 0; i < 3; i++) assert.equal(await reserve('sales'), true);
  assert.equal(await reserve('sales'), false);
  for (let i = 0; i < 2; i++) assert.equal(await reserve('admin'), true);
  assert.equal(await reserve('admin'), false);
  assert.equal((await crm.reserveAiQuota(null, tid, {}, 'public')).allowed, false);
});

test('Los cuatro escritorios preparan el contexto de IA con su propia cartera y memoria', async (t) => {
  const site = await localDatabase();
  const local = site.db;
  t.after(() => site.stop());
  await crm.ensureDefaultTenant(local, tid);
  const slugs = ['ethan', 'noah', 'liam', 'mason'];
  const env = { DB: local, OPENAI_API_KEY: 'mock' };
  const reps = [];
  for (const name of slugs) {
    const { rep } = await api('rep-desk/' + name + '/bootstrap', null, { env });
    reps.push(rep);
    await crm.createLead(local, tid, {
      name: 'Proyecto ' + name,
      assigned_to: rep.name,
      email: name + '-qa@example.test',
    });
    await memory.saveMemory(local, tid, {
      scope_type: 'rep',
      scope_id: rep.id,
      fact: 'Agenda local ' + name,
      source: 'rep_chat',
    });
  }
  assert.equal(new Set(reps.map((r) => r.id)).size, 4);
  await memory.saveMemory(local, tid, {
    scope_type: 'admin',
    fact: 'Estrategia privada de administración',
    source: 'admin_chat',
  });
  let prompt = '';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(String(url).endsWith('/chat/completions'));
    prompt = JSON.parse(options.body).messages[0].content;
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ reply: 'Resumen de prueba' }) } }],
    });
  });
  for (const name of slugs) {
    prompt = '';
    await api('rep-desk/' + name + '/chat', { question: 'Prepara mi agenda para el viernes' }, { env });
    assert.ok(prompt.includes(name + '-qa@example.test'));
    assert.equal(prompt.includes('Estrategia privada de administración'), false);
    for (const key of slugs) {
      assert.equal(prompt.includes(key + '-qa@example.test'), key === name);
      assert.equal(prompt.includes('Agenda local ' + key), key === name);
    }
  }
});

test('Migración de D1 conserva registros y evita asignar nombres ambiguos', async () => {
  const sql = await readFile(new URL('../crm-d1-schema.sql', import.meta.url), 'utf8');
  const old = sql
    .replace(/^.*(?:idx_ind_|owner_rep_id|handoff_id|audience TEXT|details TEXT).*$/gm, '')
    .replace('archived INTEGER NOT NULL DEFAULT 0,', '');
  const site = await localDatabase(old);
  const legacy = site.db;
  try {
    await crm.ensureDefaultTenant(legacy, tid);
    const insert = (sql, ...params) => legacy.prepare(sql).bind(...params);
    await legacy.batch([
      ...['Mia', 'Max', 'Max'].map((name, i) =>
        insert(
          `INSERT INTO sales_reps (id,tenant_id,name,shift,created_at)
        VALUES (?,?,?,'morning',datetime('now'))`,
          'r' + i,
          tid,
          name,
        ),
      ),
      ...['Mia', 'Max'].map((name, i) =>
        insert(
          `INSERT INTO leads (id,tenant_id,name,assigned_to,created_at,updated_at)
        VALUES (?,?,?, ?,datetime('now'),datetime('now'))`,
          'l' + i,
          tid,
          'Contacto ' + i,
          name,
        ),
      ),
      insert(
        `INSERT INTO tasks (id,tenant_id,title,assignee,lead_id,created_at) VALUES ('t',?,'Tarea','Mia','l0',datetime('now'))`,
        tid,
      ),
      insert(
        `INSERT INTO ai_memories(id,tenant_id,scope_type,scope_id,fact,source,created_at,updated_at)
        VALUES ('memo',?,'admin',?,'Regla interna','admin_chat',datetime('now'),datetime('now'))`,
        tid,
        tid,
      ),
    ]);
    await crm.ensureSalesTables(legacy, tid);
    const visible = await crm.getRepActivitySnapshot(legacy, tid, 'r0');
    assert.equal(visible.leads.length, 1);
    assert.equal(visible.tasks.length, 1);
    assert.equal((await crm.getLead(legacy, tid, 'l1')).owner_rep_id, '');
    assert.equal((await memory.listAllMemoriesForAdmin(legacy, tid))[0].audience, 'private');
  } finally {
    await site.stop();
  }
});
