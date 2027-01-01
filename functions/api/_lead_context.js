import { ensureClientTables } from './_client_db.js';
import { ensureMemoryTable } from './_ai_memory.js';
import { normalize } from './_crm_identity.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'lead', 'client', 'homeowner',
  'para', 'con', 'por', 'del', 'los', 'las', 'una', 'uno', 'que', 'como', 'sobre', 'cliente',
  'casa', 'obra', 'demo', 'test', 'prueba', 'otro', 'otra', 'ficha', 'nuevo', 'nueva',
]);

function hasWord(paddedHaystack, needle) {
  return Boolean(needle) && paddedHaystack.includes(' ' + needle + ' ');
}

// Resolve explicit references independently of the recent dashboard sample.
// Supports accent-insensitive matching, full names, emails, IDs, and first-name tokens.
// Every query checks current ownership, including notes, client memories, and tasks.
export async function loadLeadContext(db, tenantId, question, repId = '') {
  const rawQ = String(question || '').trim();
  const emailNormQ = normalize(rawQ).replace(/[^a-z0-9@._+-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const wordNormQ = normalize(rawQ).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!emailNormQ && !wordNormQ) return [];
  const paddedQ = ' ' + wordNormQ + ' ';

  const { results: candidates } = await db
    .prepare(
      `SELECT id, name, email, updated_at
       FROM leads
       WHERE tenant_id = ? AND (? = '' OR owner_rep_id = ?)
       ORDER BY updated_at DESC`
    )
    .bind(tenantId, repId, repId)
    .all();

  const scored = [];
  for (const row of candidates || []) {
    let rank = 0;
    const id = String(row.id || '');
    const email = normalize(row.email || '');
    const fullName = normalize(row.name || '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (id.length > 5 && rawQ.includes(id)) {
      rank = 4;
    } else if (email.length > 3 && emailNormQ.includes(email)) {
      rank = 4;
    } else if (fullName.length >= 3 && hasWord(paddedQ, fullName)) {
      rank = 3;
    } else if (fullName) {
      const tokens = fullName.split(' ').filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
      const first = tokens[0];
      if (first && hasWord(paddedQ, first)) {
        rank = 1;
      }
    }
    if (rank > 0) {
      scored.push({ id, rank, nameLen: fullName.length, updatedAt: String(row.updated_at || '') });
    }
  }

  if (!scored.length) return [];
  const maxRank = Math.max(...scored.map((s) => s.rank));
  const pool = maxRank >= 3 ? scored.filter((s) => s.rank >= 3) : scored;
  pool.sort((a, b) => b.rank - a.rank || b.nameLen - a.nameLen || b.updatedAt.localeCompare(a.updatedAt));
  const matchedIds = pool.slice(0, 4).map((s) => s.id);

  await Promise.all([ensureClientTables(db), ensureMemoryTable(db)]);
  const loaded = await Promise.all(
    matchedIds.map(async (leadId) => {
      const lead = await db
        .prepare(
          `SELECT id, name, email, phone, city, interest, status, priority, deal_value, message, ai_summary, updated_at
           FROM leads
           WHERE id = ? AND tenant_id = ? AND (? = '' OR owner_rep_id = ?)
           LIMIT 1`
        )
        .bind(leadId, tenantId, repId, repId)
        .first();
      if (!lead) return null;
      const [{ results: notes }, { results: messages }, { results: memories }, { results: tasks }] = await Promise.all([
        db
          .prepare(
            `SELECT n.body, n.author, n.created_at FROM lead_notes n
             JOIN leads l ON l.id = n.lead_id WHERE l.id = ? AND l.tenant_id = ? AND (? = '' OR l.owner_rep_id = ?)
             ORDER BY n.created_at DESC, n.rowid DESC LIMIT 8`
          )
          .bind(lead.id, tenantId, repId, repId)
          .all(),
        db
          .prepare(
            `SELECT m.content, m.created_at FROM client_chat_messages m
             JOIN client_accounts c ON c.id = m.account_id AND c.tenant_id = m.tenant_id
             JOIN leads l ON l.id = c.lead_id AND l.tenant_id = c.tenant_id
             WHERE l.id = ? AND l.tenant_id = ? AND (? = '' OR l.owner_rep_id = ?) AND m.role = 'user' AND m.archived = 0
             ORDER BY m.created_at DESC, m.rowid DESC LIMIT 12`
          )
          .bind(lead.id, tenantId, repId, repId)
          .all(),
        db
          .prepare(
            `SELECT m.fact, m.category, m.source, m.updated_at FROM ai_memories m
             JOIN leads l ON l.id = m.scope_id AND l.tenant_id = m.tenant_id
             WHERE l.id = ? AND l.tenant_id = ? AND (? = '' OR l.owner_rep_id = ?) AND m.scope_type = 'client'
               AND (? = '' OR m.audience IN ('sales', 'client'))
             ORDER BY m.updated_at DESC LIMIT 25`
          )
          .bind(lead.id, tenantId, repId, repId, repId)
          .all(),
        db
          .prepare(
            `SELECT t.id, t.title, t.due_date, t.status, t.assignee FROM tasks t
             JOIN leads l ON l.id = t.lead_id AND l.tenant_id = t.tenant_id
             WHERE l.id = ? AND l.tenant_id = ? AND (? = '' OR (l.owner_rep_id = ? AND t.owner_rep_id = ?))
             ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.due_date ASC, t.created_at DESC LIMIT 8`
          )
          .bind(lead.id, tenantId, repId, repId, repId)
          .all(),
      ]);
      return {
        ...lead,
        recent_notes: notes || [],
        recent_homeowner_messages: messages || [],
        memories: memories || [],
        tasks: tasks || [],
      };
    })
  );
  return loaded.filter(Boolean);
}
