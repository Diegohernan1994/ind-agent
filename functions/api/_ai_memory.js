/**
 * Persistent Long-Term AI Memory & Learning Store (Cloudflare D1).
 * Stores structured, deduplicated memories learned across:
 *  - 'client' (scoped to lead_id): homeowner preferences, project details, objections, best contact time
 *  - 'rep'    (scoped to rep_id): salesperson's style, playbooks, recurring patterns
 *  - 'admin'  (scoped to tenantId): owner rules, company-wide insights across all 4 reps
 */

import { generateToken, sanitizeText } from './_crm_security.js';

import { upgradeMemories } from './_schema.js';
const initialized = new WeakSet();

export async function ensureMemoryTable(db) {
  if (!db || initialized.has(db)) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS ai_memories (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        scope_type TEXT NOT NULL CHECK(scope_type IN ('client', 'rep', 'admin')),
        scope_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'insight',
        fact TEXT NOT NULL,
        confidence INTEGER NOT NULL DEFAULT 80,
        source TEXT NOT NULL DEFAULT 'chat',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_ai_mem_scope ON ai_memories(tenant_id, scope_type, scope_id, updated_at DESC)'),
  ]);
  await upgradeMemories(db);
  initialized.add(db);
}

function normFact(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export async function saveMemory(db, tenantId, { scope_type, scope_id = '', category = 'insight', fact, confidence = 85, source = 'chat' }) {
  if (!db) return null;
  await ensureMemoryTable(db);
  const validType = ['client', 'rep', 'admin'].includes(scope_type) ? scope_type : 'client';
  const cleanFact = sanitizeText(String(fact || ''), 400);
  if (cleanFact.length < 6) return null;
  const cleanScopeId = sanitizeText(String(scope_id || (validType === 'admin' ? tenantId : '')), 120);
  const cleanCat = sanitizeText(String(category || 'insight').toLowerCase(), 40) || 'insight';
  const cleanSource = sanitizeText(String(source || 'chat'), 60);
  const now = new Date().toISOString();

  if (!cleanScopeId) return null;
  const audience = cleanSource === 'web_chat' && validType === 'client' ? 'client' :
    cleanSource === 'rep_chat' && validType !== 'admin' ? 'sales' : 'private';

  // Deduplicate against recent memories in the same scope
  const { results: existing } = await db
    .prepare('SELECT id, fact FROM ai_memories WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? AND audience = ? AND source = ? ORDER BY updated_at DESC LIMIT 100')
    .bind(tenantId, validType, cleanScopeId, audience, cleanSource)
    .all()
    .catch(() => ({ results: [] }));

  const targetNorm = normFact(cleanFact);
  for (const row of existing || []) {
    const rowNorm = normFact(row.fact);
    if (rowNorm === targetNorm || (targetNorm.length > 20 && (rowNorm.includes(targetNorm) || targetNorm.includes(rowNorm)))) {
      const keptFact = cleanFact.length >= row.fact.length ? cleanFact : row.fact;
      await db
        .prepare('UPDATE ai_memories SET fact = ?, category = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND audience = ?')
        .bind(keptFact, cleanCat, now, row.id, tenantId, audience)
        .run()
        .catch(() => {});
      return { id: row.id, scope_type: validType, scope_id: cleanScopeId, category: cleanCat, fact: keptFact, updated: true };
    }
  }

  const id = `mem_${generateToken(10)}`;
  await db
    .prepare(
      `INSERT INTO ai_memories (id, tenant_id, scope_type, scope_id, category, fact, confidence, source, created_at, updated_at, audience)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, tenantId, validType, cleanScopeId, cleanCat, cleanFact, Math.min(100, Math.max(10, Number(confidence) || 85)), cleanSource, now, now, audience)
    .run();

  return { id, scope_type: validType, scope_id: cleanScopeId, category: cleanCat, fact: cleanFact, updated: false };
}

export async function saveMemoriesBatch(db, tenantId, items = []) {
  if (!db || !Array.isArray(items) || !items.length) return [];
  const saved = [];
  for (const item of items.slice(0, 6)) {
    const res = await saveMemory(db, tenantId, item).catch(() => null);
    if (res) saved.push(res);
  }
  return saved;
}

export async function listMemoriesForRep(db, tenantId, repId, limit = 60) {
  if (!db) return { client: [], rep: [], admin: [] };
  await ensureMemoryTable(db);
  // Never accept the caller's lead list as proof of assignment.
  const [{results: repRows}, {results: adminRows}, {results: clientRows}] = await Promise.all([
    db.prepare(`SELECT id,scope_type,scope_id,category,fact,source,updated_at FROM ai_memories
      WHERE tenant_id=? AND scope_type='rep' AND scope_id=? AND audience='sales'
      ORDER BY updated_at DESC LIMIT 25`).bind(tenantId,repId).all(),
    db.prepare(`SELECT id,scope_type,scope_id,category,fact,source,updated_at FROM ai_memories
      WHERE tenant_id=? AND scope_type='admin' AND audience='sales'
      ORDER BY updated_at DESC LIMIT 20`).bind(tenantId).all(),
    db.prepare(`SELECT m.id,m.scope_type,m.scope_id,m.category,m.fact,m.source,m.updated_at,l.name AS lead_name
      FROM ai_memories m JOIN leads l ON l.tenant_id=m.tenant_id AND l.id=m.scope_id
      WHERE m.tenant_id=? AND l.owner_rep_id=? AND m.scope_type='client' AND m.audience IN ('sales','client')
      ORDER BY m.updated_at DESC LIMIT ?`).bind(tenantId,repId,limit).all(),
  ]);
  return {client:clientRows, rep:repRows, admin:adminRows};
}

export async function listMemoriesForClient(db, tenantId, leadId, limit = 20) {
  if (!db || !leadId) return [];
  await ensureMemoryTable(db);
  const { results } = await db
    .prepare('SELECT id, category, fact, source, updated_at FROM ai_memories WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? AND audience = ? ORDER BY updated_at DESC LIMIT ?')
    .bind(tenantId, 'client', leadId, 'client', limit)
    .all()
    .catch(() => ({ results: [] }));
  return results || [];
}

export async function listAllMemoriesForAdmin(db, tenantId, limit = 100) {
  if (!db) return [];
  await ensureMemoryTable(db);
  const { results } = await db
    .prepare(
      `SELECT m.id, m.scope_type, m.scope_id, m.category, m.fact, m.source, m.updated_at, m.audience,
              l.name AS lead_name,
              r.name AS rep_name
       FROM ai_memories m
       LEFT JOIN leads l ON m.scope_type = 'client' AND l.id = m.scope_id AND l.tenant_id = m.tenant_id
       LEFT JOIN sales_reps r ON m.scope_type = 'rep' AND r.id = m.scope_id AND r.tenant_id = m.tenant_id
       WHERE m.tenant_id = ?
       ORDER BY m.updated_at DESC
       LIMIT ?`
    )
    .bind(tenantId, limit)
    .all()
    .catch(() => ({ results: [] }));
  return results || [];
}

export async function deleteMemory(db, tenantId, memoryId, repId = '') {
  if (!db || !memoryId) return false;
  await ensureMemoryTable(db);
  const res = repId
    ? await db.prepare(`DELETE FROM ai_memories WHERE id=? AND tenant_id=? AND source='rep_chat' AND audience='sales'
        AND ((scope_type='rep' AND scope_id=?) OR (scope_type='client' AND scope_id IN
          (SELECT id FROM leads WHERE tenant_id=? AND owner_rep_id=?)))`).bind(memoryId,tenantId,repId,tenantId,repId).run()
    : await db.prepare('DELETE FROM ai_memories WHERE id=? AND tenant_id=?').bind(memoryId,tenantId).run();
  return !!res.meta?.changes;
}

export async function changeAudience(db, tid, id, audience) {
  await ensureMemoryTable(db);
  if (!['private','sales','client'].includes(audience)) return false;
  const res = await db.prepare(`UPDATE ai_memories SET audience=?,updated_at=?
    WHERE id=? AND tenant_id=? AND (? <> 'client' OR scope_type='client')`)
    .bind(audience,new Date().toISOString(),id,tid,audience).run();
  return !!res.meta?.changes;
}


