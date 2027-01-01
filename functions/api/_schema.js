// Additive upgrades for existing D1 databases. A failed migration is retried on the next request.
const upgrades = new WeakMap();

export function upgrade(db, table, fields, after = []) {
  let cache = upgrades.get(db);
  if (!cache) {
    cache = new Map();
    upgrades.set(db, cache);
  }
  if (!cache.has(table)) {
    const pending = (async () => {
      const columns = async () =>
        new Set((await db.prepare(`PRAGMA table_info(${table})`).all()).results.map((c) => c.name));
      const present = await columns();
      if (!present.size) throw new Error('Missing CRM table: ' + table);
      const missing = Object.entries(fields).filter(([name]) => !present.has(name));
      if (!missing.length) return;
      // One transaction, including the backfill. Another worker may have finished it first.
      try {
        await db.batch([
          ...missing.map(([name, type]) => db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)),
          ...after.map((sql) => db.prepare(sql)),
        ]);
      } catch (err) {
        const actual = await columns();
        if (missing.some(([name]) => !actual.has(name))) throw err;
      }
    })().catch((err) => {
      cache.delete(table);
      throw err;
    });
    cache.set(table, pending);
  }
  return cache.get(table);
}

const emptyText = "TEXT NOT NULL DEFAULT ''";
export async function ensureOwnership(db) {
  const fill = (table, field) => `UPDATE ${table} SET owner_rep_id = COALESCE(
    (SELECT MIN(r.id) FROM sales_reps r WHERE r.tenant_id = ${table}.tenant_id
      AND r.name = ${table}.${field} HAVING COUNT(*) = 1), '') WHERE owner_rep_id = ''`;
  await upgrade(
    db,
    'leads',
    {
      owner_rep_id: emptyText,
      handoff_id: emptyText,
      sms_consent: 'INTEGER NOT NULL DEFAULT 0',
      sms_consent_at: emptyText,
    },
    [
      fill('leads', 'assigned_to'),
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_ind_handoff ON leads(tenant_id, handoff_id) WHERE handoff_id <> ''",
      'CREATE INDEX IF NOT EXISTS idx_ind_owner ON leads(tenant_id, owner_rep_id, created_at)',
    ],
  );
  await upgrade(db, 'tasks', { owner_rep_id: emptyText }, [
    fill('tasks', 'assignee'),
    `UPDATE tasks SET (assignee, owner_rep_id) = (SELECT assigned_to,owner_rep_id FROM leads
      WHERE leads.id=tasks.lead_id AND leads.tenant_id=tasks.tenant_id)
      WHERE status='open' AND EXISTS (SELECT 1 FROM leads WHERE leads.id=tasks.lead_id
      AND leads.tenant_id=tasks.tenant_id AND owner_rep_id<>'')`,
    'CREATE INDEX IF NOT EXISTS idx_ind_tasks ON tasks(tenant_id, owner_rep_id, status)',
  ]);
}

export const upgradeMessages = (db) =>
  upgrade(db, 'rep_agent_messages', {
    archived: 'INTEGER NOT NULL DEFAULT 0',
    details: emptyText,
  });
export const upgradeMemories = (db) =>
  upgrade(
    db,
    'ai_memories',
    {
      audience: "TEXT NOT NULL DEFAULT 'private'",
    },
    [
      "UPDATE ai_memories SET audience='client' WHERE scope_type='client' AND source='web_chat'",
      "UPDATE ai_memories SET audience='sales' WHERE (scope_type='rep' OR scope_type='client') AND source='rep_chat'",
    ],
  );
