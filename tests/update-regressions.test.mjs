import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { localDatabase, dispatch } from './site.mjs';
import * as crm from '../functions/api/_crm_db.js';
import * as memory from '../functions/api/_ai_memory.js';
import { registerClientAccount, appendClientMessages, CLIENT_COOKIE_NAME } from '../functions/api/_client_db.js';
import { loadLeadContext } from '../functions/api/_lead_context.js';
import { askRepIndieAgent, askAdminMemoryCopilot } from '../functions/api/_crm_copilot.js';
import { stripCallSmsWhenClosed } from '../functions/api/ai-chat.js';
import { deliverLead } from '../functions/api/_shared.js';

const tid = 'ind-main';
let db, stop, rep, other;
before(async () => {
  ({ db, stop } = await localDatabase());
  await crm.ensureDefaultTenant(db, tid);
  [rep, other] = await crm.listSalesReps(db, tid);
});
after(async () => stop?.());
const sql = (query, ...params) => db.prepare(query).bind(...params);
async function account(label) {
  const email = `${label}@example.test`;
  const auth = await registerClientAccount(db, { full_name: label, email, password: crypto.randomUUID() });
  const row = await sql('SELECT * FROM client_accounts WHERE email=?',email).first();
  return { ...row, token: auth.token };
}
async function api(path, body, auth, env = {}) {
  const response = await dispatch(new Request(`https://qa.test/api/${path}`, {
    method: 'POST', headers: { 'content-type':'application/json',
      ...(auth ? { cookie: `${CLIENT_COOKIE_NAME}=${auth.token}` } : {}) },
    body: JSON.stringify(body),
  }), { DB:db, ...env });
  const data = await response.json();
  assert.ok(response.ok, JSON.stringify(data));
  return data;
}
function model(t, handler) {
  return t.mock.method(globalThis,'fetch',async (url, options) => {
    assert.ok(String(url).endsWith('/chat/completions'), 'Unexpected outbound request');
    return Response.json({ choices:[{ message:{ content:JSON.stringify(await handler(JSON.parse(options.body))) } }] });
  });
}

test('El cliente nombrado conserva presupuesto, mensajes y memoria fuera de las muestras recientes', async t => {
  const client = await account('bruno-contexto');
  const original = 'Proyecto de baño en Pasadena. '+ 'Detalle de obra. '.repeat(45) + 'Presupuesto orientativo USD 25000; no es contrato.';
  await crm.updateLead(db,tid,client.lead_id,{ assigned_to:rep.name });
  await sql('UPDATE leads SET name=?,message=?,ai_summary=?,updated_at=? WHERE id=?',
    'Bruno QA Contexto',original,'Resumen viejo sin presupuesto','2000-01-01',client.lead_id).run();
  await appendClientMessages(db,client.id,[{ role:'user',content:'Corrección vigente: solamente de 9 a 11, al (818) 555-0193.' }]);
  await memory.saveMemory(db,tid,{ scope_type:'client',scope_id:client.lead_id,source:'web_chat',fact:'Dato duradero anterior al límite global de memorias' });
  await sql("UPDATE ai_memories SET updated_at='2000-01-01' WHERE scope_id=?",client.lead_id).run();
  // More than a dashboard page of leads and more than the global memory limit.
  await sql(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<105)
    INSERT INTO leads(id,tenant_id,name,owner_rep_id,assigned_to,created_at,updated_at)
    SELECT 'context-filler-'||x,?,'Otra ficha '||x,?,?,datetime('now'),datetime('now') FROM n`,tid,rep.id,rep.name).run();
  for (let i=0;i<55;i++) await memory.saveMemory(db,tid,{ scope_type:'client',scope_id:'context-filler-1',source:'web_chat',fact:`Recuerdo de otro cliente número ${i}` });
  const foreign = await crm.createLead(db,tid,{ name:'Bruno QA Contexto',assigned_to:other.name,message:'SECRETO_DE_OTRO_VENDEDOR' });
  let prompts=[];
  model(t,request=>{ prompts.push(request.messages[0].content); return { reply:'Respuesta simulada para comprobar el contexto.' }; });
  await askRepIndieAgent(db,{ OPENAI_API_KEY:'mock' },tid,rep,'Revisa a Bruno QA Contexto y distingue presupuesto de contrato.');
  assert.equal(prompts.length,1);
  assert.ok(prompts[0].includes('Presupuesto orientativo USD 25000'));
  assert.ok(prompts[0].includes('Corrección vigente: solamente de 9 a 11'));
  assert.ok(prompts[0].includes('Dato duradero anterior al límite global'));
  assert.ok(prompts[0].includes('not the homeowner\'s stated budget'));
  assert.equal(prompts[0].includes('SECRETO_DE_OTRO_VENDEDOR'),false);
  await askRepIndieAgent(db,{OPENAI_API_KEY:'mock'},tid,rep,'¿Y cuál era su presupuesto?',[
    {role:'user',body:'Revisa a Bruno QA Contexto.'},
    {role:'assistant',body:'Una respuesta anterior incompleta.'},
  ]);
  assert.ok(prompts.at(-1).includes('Presupuesto orientativo USD 25000'));
  const [details] = await loadLeadContext(db,tid,'Bruno QA Contexto',rep.id);
  assert.equal(details.id,client.lead_id);
  assert.equal(details.message,original);
  await crm.updateLead(db,tid,foreign.id,{ name:'Otra persona externa' });
  await askAdminMemoryCopilot(db,{ OPENAI_API_KEY:'mock' },tid,'Revisa a Bruno QA Contexto.');
  assert.ok(prompts.at(-1).includes('Presupuesto orientativo USD 25000'));
  await crm.updateLead(db,tid,client.lead_id,{ assigned_to:other.name });
  assert.deepEqual(await loadLeadContext(db,tid,'Bruno QA Contexto',rep.id),[]);
});

test('El formulario corrige la ficha y la cuenta, preserva el negocio y no revierte cambios al reintentar', async () => {
  const client = await account('bruno-handoff');
  await crm.updateLead(db,tid,client.lead_id,{phone:'(818) 555-0192',status:'proposal',deal_value:32000,priority:'warm',assigned_to:rep.name});
  await sql('UPDATE client_accounts SET phone=? WHERE id=?','(818) 555-0192',client.id).run();
  const before = await crm.getLead(db,tid,client.lead_id);
  const first = { action:'handoff',submissionId:crypto.randomUUID(),lead:{ name:client.full_name,email:client.email,
    phone:'(818) 555-0193',city:'Pasadena',interest:'Bathroom Remodeling' },
    messages:[{role:'user',content:'Presupuesto orientativo USD 25000, contacto solamente de 9 a 11.'}] };
  await api('ai-chat',first,client);
  let lead = await crm.getLead(db,tid,client.lead_id);
  assert.equal(lead.phone,'(818) 555-0193');
  assert.equal(lead.city,'Pasadena');
  assert.equal(lead.interest,'Bathroom Remodeling');
  assert.equal(lead.status,before.status);
  assert.equal(lead.deal_value,32000);
  assert.equal(lead.owner_rep_id,rep.id);
  assert.equal(lead.priority,'warm');
  assert.ok(lead.message.includes('USD 25000'));
  assert.equal((await sql('SELECT phone FROM client_accounts WHERE id=?',client.id).first()).phone,lead.phone);
  const second = {...first,submissionId:crypto.randomUUID(),lead:{...first.lead,phone:'(818) 555-0194'}};
  await api('ai-chat',second,client);
  await api('ai-chat',first,client); // A late replay of an older form.
  lead = await crm.getLead(db,tid,client.lead_id);
  assert.equal(lead.phone,'(818) 555-0194');
  assert.equal(lead.notes.length,before.notes.length+2);
  // Search is by summary, so inspect target IDs separately as the CEO API does.
  const events = (await crm.listAuditLogs(db,tid,{limit:300})).filter(e=>e.target_id===client.lead_id);
  assert.equal(events.length,2);
  assert.ok(events.every(e=>e.actor_role==='system' && e.actor_id===client.id));
  assert.ok(events[0].summary.includes('phone:'));
  assert.ok(events.some(e=>e.summary.includes('(818) 555-0192 → (818) 555-0193')));
  assert.equal(await crm.countLeads(db,tid,{search:client.email}),1);
});

test('Una escritura fallida revierte teléfono, nota, cuenta y auditoría juntos', async () => {
  const client = await account('bruno-rollback');
  await crm.updateLead(db,tid,client.lead_id,{phone:'(818) 555-0192'});
  const before = await crm.getLead(db,tid,client.lead_id);
  let rejectBatch=false;
  const broken = {
    prepare(query) { if(query.includes('phone=CASE WHEN')) rejectBatch=true; return db.prepare(query); },
    batch(statements) {
      if(rejectBatch) {
        rejectBatch=false;
        return db.batch([...statements, db.prepare('UPDATE leads SET deliberately_missing_column=1')]);
      }
      return db.batch(statements);
    },
  };
  const delivered = await deliverLead(new Request('https://qa.test/'),{DB:broken},
    {name:client.full_name,email:client.email,phone:'(818) 555-0193',source:'ai_chat'},
    {linkedId:client.lead_id,accountId:client.id,key:crypto.randomUUID()});
  assert.equal(delivered.delivered,false);
  const after = await crm.getLead(db,tid,client.lead_id);
  assert.equal(after.phone,before.phone);
  assert.equal(after.notes.length,0);
  assert.equal((await sql('SELECT phone FROM client_accounts WHERE id=?',client.id).first()).phone,'');
  assert.equal((await crm.listAuditLogs(db,tid,{limit:300})).filter(e=>e.target_id===client.lead_id).length,0);
});

test('El chat ES/EN solicita enviar las correcciones y nunca confirma un cambio inexistente', async t => {
  const client = await account('bruno-publico');
  model(t,()=>({ reply:'He actualizado tu teléfono a (818) 555-0193.',showHandoff:false,learnedFacts:[] }));
  for(const [lang,content] of [['es','Actualizo mi teléfono a (818) 555-0193.'],['es','Corrijo mi teléfono a (818) 555-0198.'],['en','Please correct my phone to (818) 555-0193.']]) {
    const response = await api('ai-chat',{lang,messages:[{role:'user',content}]},client,{OPENAI_API_KEY:'mock'});
    assert.equal(response.showHandoff,true);
    assert.match(response.reply,/formulario|form/);
    assert.doesNotMatch(response.reply,/He actualizado|I have updated|available during business hours/);
  }
  assert.equal((await crm.getLead(db,tid,client.lead_id)).phone,'');
});

test('Fuera de horario se preserva el teléfono del cliente y se quita el enlace de llamada de IND', () => {
  for(const lang of ['es','en']) {
    const reply=stripCallSmsWhenClosed('Tu teléfono es (818) 555-0193. IND: [888-641-1555](tel:8886411555).',lang);
    assert.ok(reply.includes('(818) 555-0193'));
    assert.doesNotMatch(reply,/888-641-1555|tel:|available during business hours/);
  }
});

test('Cada acción confirmada se audita una vez y la auditoría falla junto con la operación', async t => {
  const lead = await crm.createLead(db,tid,{name:'Cliente Auditoría QA',assigned_to:rep.name});
  const actions=[{type:'update_lead_stage',lead_id:lead.id,status:'contacted'},
    {type:'add_lead_note',lead_id:lead.id,body:'Contacto de prueba, sin llamada real'},
    {type:'create_task',lead_id:lead.id,title:'Revisar baño QA',due_date:'2027-01-04'}];
  model(t,()=>({reply:'Propuesta para confirmar',actions}));
  const ask=()=>api('rep-desk/ethan/chat',{question:'Para Cliente Auditoría QA prepara etapa, nota y tarea.'},null,{OPENAI_API_KEY:'mock'});
  const decide=(turn,decision)=>api('rep-desk/ethan/proposals/'+turn.assistant_message.id,{decision});
  const cancelled=await ask();
  await decide(cancelled,'cancel');
  let events=()=>crm.listAuditLogs(db,tid,{search:'Indie proposal',limit:300});
  assert.equal((await events()).filter(e=>e.summary.includes(cancelled.assistant_message.id)).length,0);
  const turn=await ask();
  // Force audit failure and verify atomic rollback, including the proposal state.
  await db.prepare(`CREATE TRIGGER qa_reject_audit BEFORE INSERT ON crm_audit_logs
    WHEN instr(NEW.summary,'${turn.assistant_message.id}')>0 BEGIN SELECT RAISE(ABORT,'QA audit unavailable'); END`).run();
  await assert.rejects(()=>decide(turn,'confirm'));
  let current=await crm.getLead(db,tid,lead.id);
  assert.equal(current.status,'new');
  assert.equal(current.notes.length,0);
  assert.equal(current.tasks.length,0);
  const proposal=await sql('SELECT details FROM rep_agent_messages WHERE id=?',turn.assistant_message.id).first();
  assert.equal(JSON.parse(proposal.details).proposal.state,'pending');
  await db.prepare('DROP TRIGGER qa_reject_audit').run();
  const concurrent=await Promise.allSettled([decide(turn,'confirm'),decide(turn,'confirm')]);
  assert.ok(concurrent.some(result=>result.status==='fulfilled'));
  await decide(turn,'confirm');
  const confirmed=(await events()).filter(e=>e.summary.includes(turn.assistant_message.id));
  assert.deepEqual(confirmed.map(e=>e.action).sort(),['lead.note','lead.update','task.create']);
  assert.ok(confirmed.every(e=>e.actor_role==='rep' && e.actor_id===rep.id));
  current=await crm.getLead(db,tid,lead.id);
  assert.equal(current.status,'contacted');
  assert.equal(current.notes.length,1);
  assert.equal(current.tasks.length,1);
  assert.equal(confirmed.find(e=>e.action==='task.create').target_id,current.tasks[0].id);
});
