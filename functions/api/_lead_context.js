import { ensureClientTables } from './_client_db.js';
import { ensureMemoryTable } from './_ai_memory.js';

// Resolve explicit references independently of the recent dashboard sample.
// Every query checks current ownership, including notes and client memories.
export async function loadLeadContext(db, tenantId, question, repId = '') {
  const { results: leads } = await db.prepare(`
    SELECT id,name,email,phone,city,interest,status,priority,deal_value,message,ai_summary,updated_at
    FROM leads WHERE tenant_id=? AND (?='' OR owner_rep_id=?) AND (
      (length(trim(name))>=3 AND instr(lower(?),lower(trim(name)))>0) OR
      (length(email)>3 AND instr(lower(?),lower(email))>0) OR
      (length(id)>5 AND instr(?,id)>0))
    ORDER BY length(name) DESC,updated_at DESC LIMIT 4`)
    .bind(tenantId, repId, repId, question, question, question).all();
  if (!leads?.length) return [];
  await Promise.all([ensureClientTables(db), ensureMemoryTable(db)]);
  return Promise.all(leads.map(async lead => {
    const [{ results: notes }, { results: messages }, { results: memories }] = await Promise.all([
      db.prepare(`SELECT n.body,n.author,n.created_at FROM lead_notes n
        JOIN leads l ON l.id=n.lead_id WHERE l.id=? AND l.tenant_id=? AND (?='' OR l.owner_rep_id=?)
        ORDER BY n.created_at DESC,n.rowid DESC LIMIT 8`).bind(lead.id,tenantId,repId,repId).all(),
      db.prepare(`SELECT m.content,m.created_at FROM client_chat_messages m
        JOIN client_accounts c ON c.id=m.account_id AND c.tenant_id=m.tenant_id
        JOIN leads l ON l.id=c.lead_id AND l.tenant_id=c.tenant_id
        WHERE l.id=? AND l.tenant_id=? AND (?='' OR l.owner_rep_id=?) AND m.role='user' AND m.archived=0
        ORDER BY m.created_at DESC,m.rowid DESC LIMIT 12`).bind(lead.id,tenantId,repId,repId).all(),
      db.prepare(`SELECT m.fact,m.category,m.source,m.updated_at FROM ai_memories m
        JOIN leads l ON l.id=m.scope_id AND l.tenant_id=m.tenant_id
        WHERE l.id=? AND l.tenant_id=? AND (?='' OR l.owner_rep_id=?) AND m.scope_type='client'
          AND (?='' OR m.audience IN ('sales','client'))
        ORDER BY m.updated_at DESC LIMIT 25`).bind(lead.id,tenantId,repId,repId,repId).all(),
    ]);
    return { ...lead, recent_notes: notes, recent_homeowner_messages: messages, memories };
  }));
}
