/**
 * Persistent Long-Term AI Memory & Learning Store (Cloudflare D1).
 * Stores structured, deduplicated memories learned across:
 *  - 'client' (scoped to lead_id): homeowner preferences, project details, objections, best contact time
 *  - 'rep'    (scoped to rep_id): salesperson's style, playbooks, recurring patterns
 *  - 'admin'  (scoped to tenantId): owner rules, company-wide insights across all 4 reps
 */

import { generateToken, sanitizeText } from './_crm_security.js';

let memorySchemaReady = false;

export async function ensureMemoryTable(db) {
  if (!db || memorySchemaReady) return;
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
  memorySchemaReady = true;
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

  // Deduplicate against recent memories in the same scope
  const { results: existing } = await db
    .prepare('SELECT id, fact FROM ai_memories WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? ORDER BY updated_at DESC LIMIT 100')
    .bind(tenantId, validType, cleanScopeId)
    .all()
    .catch(() => ({ results: [] }));

  const targetNorm = normFact(cleanFact);
  for (const row of existing || []) {
    const rowNorm = normFact(row.fact);
    if (rowNorm === targetNorm || (targetNorm.length > 20 && (rowNorm.includes(targetNorm) || targetNorm.includes(rowNorm)))) {
      const keptFact = cleanFact.length >= row.fact.length ? cleanFact : row.fact;
      await db
        .prepare('UPDATE ai_memories SET fact = ?, category = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .bind(keptFact, cleanCat, now, row.id, tenantId)
        .run()
        .catch(() => {});
      return { id: row.id, scope_type: validType, scope_id: cleanScopeId, category: cleanCat, fact: keptFact, updated: true };
    }
  }

  const id = `mem_${generateToken(10)}`;
  await db
    .prepare(
      `INSERT INTO ai_memories (id, tenant_id, scope_type, scope_id, category, fact, confidence, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, tenantId, validType, cleanScopeId, cleanCat, cleanFact, Math.min(100, Math.max(10, Number(confidence) || 85)), cleanSource, now, now)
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

export async function listMemoriesForRep(db, tenantId, repId, leadIds = [], limit = 60) {
  if (!db) return { client: [], rep: [], admin: [] };
  await ensureMemoryTable(db);
  const safeLeadIds = Array.isArray(leadIds) ? leadIds.filter(Boolean).slice(0, 40) : [];

  const [{ results: repRows }, { results: adminRows }, clientRows] = await Promise.all([
    db
      .prepare('SELECT id, scope_type, scope_id, category, fact, source, updated_at FROM ai_memories WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? ORDER BY updated_at DESC LIMIT 25')
      .bind(tenantId, 'rep', repId)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare('SELECT id, scope_type, scope_id, category, fact, source, updated_at FROM ai_memories WHERE tenant_id = ? AND scope_type = ? ORDER BY updated_at DESC LIMIT 20')
      .bind(tenantId, 'admin')
      .all()
      .catch(() => ({ results: [] })),
    safeLeadIds.length
      ? db
          .prepare(
            `SELECT id, scope_type, scope_id, category, fact, source, updated_at
             FROM ai_memories
             WHERE tenant_id = ? AND scope_type = 'client' AND scope_id IN (${safeLeadIds.map(() => '?').join(',')})
             ORDER BY updated_at DESC
             LIMIT ?`
          )
          .bind(tenantId, ...safeLeadIds, limit)
          .all()
          .then((r) => r?.results || [])
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  return {
    client: clientRows || [],
    rep: repRows || [],
    admin: adminRows || [],
  };
}

export async function listMemoriesForClient(db, tenantId, leadId, limit = 20) {
  if (!db || !leadId) return [];
  await ensureMemoryTable(db);
  const { results } = await db
    .prepare('SELECT id, category, fact, source, updated_at FROM ai_memories WHERE tenant_id = ? AND scope_type = ? AND scope_id = ? ORDER BY updated_at DESC LIMIT ?')
    .bind(tenantId, 'client', leadId, limit)
    .all()
    .catch(() => ({ results: [] }));
  return results || [];
}

export async function listAllMemoriesForAdmin(db, tenantId, limit = 100) {
  if (!db) return [];
  await ensureMemoryTable(db);
  const { results } = await db
    .prepare(
      `SELECT m.id, m.scope_type, m.scope_id, m.category, m.fact, m.source, m.updated_at,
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

export async function deleteMemory(db, tenantId, memoryId, allowedScopeIds = null) {
  if (!db || !memoryId) return false;
  await ensureMemoryTable(db);
  if (Array.isArray(allowedScopeIds)) {
    const row = await db
      .prepare('SELECT id, scope_type, scope_id FROM ai_memories WHERE id = ? AND tenant_id = ?')
      .bind(memoryId, tenantId)
      .first();
    if (!row || row.scope_type === 'admin' || !allowedScopeIds.includes(row.scope_id)) return false;
  }
  const res = await db.prepare('DELETE FROM ai_memories WHERE id = ? AND tenant_id = ?').bind(memoryId, tenantId).run();
  return Number(res?.meta?.changes || 0) > 0;
}
