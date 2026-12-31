/**
 * Client-facing account, session, and persistent chat storage (Cloudflare D1).
 * Strictly isolated from internal staff `users` / `sessions` tables.
 */
import { generateToken, hashPassword, parseCookie, sanitizeText, verifyPassword } from './_crm_security.js';
import { createLead, ensureDefaultTenant, notifyLeadAssigned } from './_crm_db.js';

export const CLIENT_COOKIE_NAME = 'ind_client_session';
export const CLIENT_TENANT_ID = 'ind-main';
const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const schemaReady = new WeakSet();

export async function ensureClientTables(db) {
  if (!db) return;
  if (schemaReady.has(db)) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS client_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        email TEXT NOT NULL,
        full_name TEXT NOT NULL,
        phone TEXT DEFAULT '',
        city TEXT DEFAULT '',
        password_hash TEXT NOT NULL,
        lead_id TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(tenant_id, email)
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS client_sessions (
        token TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS client_chat_messages (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_client_chat_acct ON client_chat_messages(account_id, archived, created_at)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS guest_chat_messages (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        page_url TEXT DEFAULT '',
        lang TEXT DEFAULT 'es',
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_guest_chat_sess ON guest_chat_messages(tenant_id, session_key, created_at)`),
  ]);
  schemaReady.add(db);
}

export function makeClientCookie(request, token, maxAge = SESSION_MAX_AGE) {
  const isHttps = new URL(request.url).protocol === 'https:';
  const parts = [
    `${CLIENT_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function formatLeadStatusLabel(status, isEs = true) {
  const s = String(status || 'new').toLowerCase();
  const map = {
    new: isEs ? 'Consulta recibida (en revisión)' : 'Inquiry received (under review)',
    contacted: isEs ? 'Contactado por nuestro equipo' : 'Contacted by our team',
    qualified: isEs ? 'Proyecto calificado' : 'Project qualified',
    proposal: isEs ? 'Propuesta / presupuesto en preparación' : 'Proposal / estimate in progress',
    won: isEs ? 'Proyecto aprobado / en marcha' : 'Project approved / active',
    lost: isEs ? 'Cerrado / pausado' : 'Closed / paused',
  };
  return map[s] || (isEs ? 'En seguimiento' : 'In progress');
}

async function fetchSafeLeadForClient(db, tenantId, account) {
  if (!db || !account) return null;
  let lead = null;
  if (account.lead_id) {
    lead = await db
      .prepare(`SELECT id, status, interest, city, assigned_to, updated_at, created_at FROM leads WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .bind(account.lead_id, tenantId)
      .first()
      .catch(() => null);
  }
  // Only an explicit account-to-project link can expose project information.
  return lead;
}

export function buildPublicClientProfile(account, lead) {
  return {
    id: account.id,
    full_name: account.full_name,
    first_name: String(account.full_name || '').trim().split(/\s+/)[0] || account.full_name,
    email: account.email,
    phone: account.phone || '',
    city: lead?.city || account.city || '',
    interest: lead?.interest || '',
    lead_status: lead?.status || 'new',
    lead_status_es: formatLeadStatusLabel(lead?.status || 'new', true),
    lead_status_en: formatLeadStatusLabel(lead?.status || 'new', false),
    assigned_to: lead?.assigned_to || '',
    lead_updated_at: lead?.updated_at || lead?.created_at || account.updated_at,
  };
}

export async function getAuthenticatedClient(request, env, tenantId = CLIENT_TENANT_ID) {
  if (!env?.DB) return null;
  const token = parseCookie(request, CLIENT_COOKIE_NAME);
  if (!token) return null;
  await ensureClientTables(env.DB);
  const now = new Date().toISOString();
  const row = await env.DB
    .prepare(`
      SELECT a.*
      FROM client_sessions s
      JOIN client_accounts a ON a.id = s.account_id AND a.tenant_id = s.tenant_id
      WHERE s.token = ? AND s.tenant_id = ? AND s.expires_at > ?
      LIMIT 1
    `)
    .bind(token, tenantId, now)
    .first()
    .catch(() => null);
  if (!row) return null;
  const lead = await fetchSafeLeadForClient(env.DB, tenantId, row);
  return {
    token,
    account: row,
    lead,
    profile: buildPublicClientProfile(row, lead),
  };
}

export async function listClientMessages(db, accountId, limit = 40) {
  if (!db || !accountId) return [];
  await ensureClientTables(db);
  const res = await db
    .prepare(`
      SELECT role, content, created_at
      FROM client_chat_messages
      WHERE account_id = ? AND archived = 0
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `)
    .bind(accountId, limit)
    .all()
    .catch(() => ({ results: [] }));
  const rows = Array.isArray(res?.results) ? res.results : [];
  return rows.reverse();
}

export async function listAllClientMessages(db, accountId, limit = 250) {
  if (!db || !accountId) return [];
  await ensureClientTables(db);
  const res = await db
    .prepare(`
      SELECT id, role, content, archived, created_at
      FROM client_chat_messages
      WHERE account_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `)
    .bind(accountId, limit)
    .all()
    .catch(() => ({ results: [] }));
  const rows = Array.isArray(res?.results) ? res.results : [];
  return rows.reverse();
}

export async function appendGuestMessages(db, sessionKey, entries, meta = {}, tenantId = CLIENT_TENANT_ID) {
  if (!db || !sessionKey || !Array.isArray(entries) || entries.length === 0) return;
  await ensureClientTables(db);
  const cleanKey = sanitizeText(String(sessionKey || '').replace(/[^a-zA-Z0-9_-]/g, ''), 80);
  if (!cleanKey) return;
  const pageUrl = sanitizeText(meta.page_url || '', 300);
  const lang = meta.lang === 'en' ? 'en' : 'es';
  const baseMs = Date.now();
  const stmts = [];
  entries.forEach((m, idx) => {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = sanitizeText(m?.content || '', 2500);
    if (!content) return;
    const id = `gmsg_${generateToken(10)}`;
    const createdAt = new Date(baseMs + idx).toISOString();
    stmts.push(
      db
        .prepare(`INSERT INTO guest_chat_messages (id, tenant_id, session_key, role, content, page_url, lang, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, tenantId, cleanKey, role, content, pageUrl, lang, createdAt)
    );
  });
  if (stmts.length > 0) await db.batch(stmts);
}

export async function listAgentConversations(db, tenantId = CLIENT_TENANT_ID) {
  if (!db) return { logged_in: [], guests: [], total_messages: 0 };
  await ensureClientTables(db);

  const [{ results: clientRows }, { results: guestRows }] = await Promise.all([
    db
      .prepare(`
        SELECT a.id, a.full_name, a.email, a.phone, a.city, a.lead_id, a.created_at AS account_created_at,
               COUNT(m.id) AS message_count,
               SUM(CASE WHEN m.archived = 1 THEN 1 ELSE 0 END) AS archived_count,
               MAX(m.created_at) AS last_message_at,
               (SELECT content FROM client_chat_messages m2 WHERE m2.account_id = a.id ORDER BY m2.created_at DESC LIMIT 1) AS last_message,
               (SELECT role FROM client_chat_messages m2 WHERE m2.account_id = a.id ORDER BY m2.created_at DESC LIMIT 1) AS last_role,
               l.status AS lead_status,
               l.assigned_to AS assigned_to
        FROM client_accounts a
        LEFT JOIN client_chat_messages m ON m.account_id = a.id AND m.tenant_id = a.tenant_id
        LEFT JOIN leads l ON l.id = a.lead_id AND l.tenant_id = a.tenant_id
        WHERE a.tenant_id = ?
        GROUP BY a.id
        ORDER BY COALESCE(MAX(m.created_at), a.created_at) DESC
        LIMIT 200
      `)
      .bind(tenantId)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare(`
        SELECT session_key AS id,
               COUNT(*) AS message_count,
               MIN(created_at) AS started_at,
               MAX(created_at) AS last_message_at,
               MAX(lang) AS lang,
               MAX(page_url) AS page_url,
               (SELECT content FROM guest_chat_messages g2 WHERE g2.tenant_id = g.tenant_id AND g2.session_key = g.session_key ORDER BY g2.created_at DESC LIMIT 1) AS last_message,
               (SELECT content FROM guest_chat_messages g3 WHERE g3.tenant_id = g.tenant_id AND g3.session_key = g.session_key AND g3.role = 'user' ORDER BY g3.created_at ASC LIMIT 1) AS first_user_message
        FROM guest_chat_messages g
        WHERE tenant_id = ?
        GROUP BY session_key
        ORDER BY MAX(created_at) DESC
        LIMIT 200
      `)
      .bind(tenantId)
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const logged_in = (clientRows || []).map((r) => ({
    kind: 'client',
    id: r.id,
    full_name: r.full_name || 'Cliente',
    email: r.email || '',
    phone: r.phone || '',
    city: r.city || '',
    lead_id: r.lead_id || '',
    lead_status: r.lead_status || 'new',
    assigned_to: r.assigned_to || '',
    message_count: Number(r.message_count || 0),
    archived_count: Number(r.archived_count || 0),
    last_message_at: r.last_message_at || r.account_created_at || '',
    last_message: sanitizeText(r.last_message || '', 180),
    last_role: r.last_role || '',
  }));

  const guests = (guestRows || []).map((g) => ({
    kind: 'guest',
    id: g.id,
    label: `Guest #${String(g.id).slice(-6).toUpperCase()}`,
    message_count: Number(g.message_count || 0),
    started_at: g.started_at || '',
    last_message_at: g.last_message_at || '',
    lang: g.lang || 'es',
    page_url: g.page_url || '/',
    last_message: sanitizeText(g.last_message || '', 180),
    first_user_message: sanitizeText(g.first_user_message || '', 140),
  }));

  const total_messages =
    logged_in.reduce((acc, r) => acc + r.message_count, 0) +
    guests.reduce((acc, g) => acc + g.message_count, 0);

  return { logged_in, guests, total_messages };
}

export async function getAgentConversationDetail(db, kind, id, tenantId = CLIENT_TENANT_ID) {
  if (!db || !id) return null;
  await ensureClientTables(db);
  if (kind === 'client') {
    const account = await db
      .prepare(`SELECT id, full_name, email, phone, city, lead_id, created_at FROM client_accounts WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .bind(id, tenantId)
      .first()
      .catch(() => null);
    if (!account) return null;
    const messages = await listAllClientMessages(db, account.id, 300);
    return { kind: 'client', meta: account, messages };
  }
  if (kind === 'guest') {
    const res = await db
      .prepare(`
        SELECT id, role, content, page_url, lang, created_at
        FROM guest_chat_messages
        WHERE tenant_id = ? AND session_key = ?
        ORDER BY created_at ASC
        LIMIT 300
      `)
      .bind(tenantId, id)
      .all()
      .catch(() => ({ results: [] }));
    const messages = Array.isArray(res?.results) ? res.results : [];
    if (!messages.length) return null;
    return {
      kind: 'guest',
      meta: {
        id,
        label: `Guest #${String(id).slice(-6).toUpperCase()}`,
        lang: messages[0]?.lang || 'en',
        page_url: messages[0]?.page_url || '/',
        started_at: messages[0]?.created_at || '',
        last_message_at: messages[messages.length - 1]?.created_at || '',
      },
      messages,
    };
  }
  return null;
}

export async function appendClientMessages(db, accountId, entries, tenantId = CLIENT_TENANT_ID) {
  if (!db || !accountId || !Array.isArray(entries) || entries.length === 0) return;
  await ensureClientTables(db);
  const baseMs = Date.now();
  const stmts = [];
  entries.forEach((m, idx) => {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = sanitizeText(m?.content || '', 2500);
    if (!content) return;
    const id = `cmsg_${generateToken(10)}`;
    const ts = new Date(baseMs + idx).toISOString();
    stmts.push(
      db
        .prepare(`INSERT INTO client_chat_messages (id, tenant_id, account_id, role, content, archived, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`)
        .bind(id, tenantId, accountId, role, content, ts)
    );
  });
  if (stmts.length) await db.batch(stmts).catch(() => {});
}

export async function archiveClientMessages(db, accountId) {
  if (!db || !accountId) return;
  await ensureClientTables(db);
  await db
    .prepare(`UPDATE client_chat_messages SET archived = 1 WHERE account_id = ? AND archived = 0`)
    .bind(accountId)
    .run();
}

export async function migrateGuestMessagesToClient(db, sessionKey, accountId, tenantId = CLIENT_TENANT_ID) {
  if (!db || !sessionKey || !accountId) return 0;
  await ensureClientTables(db);
  const cleanKey = sanitizeText(String(sessionKey || '').replace(/[^a-zA-Z0-9_-]/g, ''), 80);
  if (!cleanKey) return 0;

  const res = await db
    .prepare(`
      SELECT id, role, content, created_at
      FROM guest_chat_messages
      WHERE tenant_id = ? AND session_key = ?
      ORDER BY created_at ASC
      LIMIT 60
    `)
    .bind(tenantId, cleanKey)
    .all()
    .catch(() => ({ results: [] }));

  const rows = Array.isArray(res?.results) ? res.results : [];
  if (!rows.length) return 0;

  const stmts = rows.map((row, idx) => {
    const id = `cmsg_${generateToken(10)}`;
    const role = row.role === 'assistant' ? 'assistant' : 'user';
    const content = sanitizeText(row.content || '', 2500);
    const ts = row.created_at || new Date(Date.now() + idx).toISOString();
    return db
      .prepare(`INSERT INTO client_chat_messages (id, tenant_id, account_id, role, content, archived, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`)
      .bind(id, tenantId, accountId, role, content, ts);
  });
  stmts.push(
    db.prepare(`DELETE FROM guest_chat_messages WHERE tenant_id = ? AND session_key = ?`).bind(tenantId, cleanKey)
  );
  await db.batch(stmts).catch(() => {});
  return rows.length;
}

export async function registerClientAccount(db, { full_name, email, password, phone = '', city = '', initialMessages = [], guestSessionId = '' }, tenantId = CLIENT_TENANT_ID, env = null) {
  await ensureClientTables(db);
  await ensureDefaultTenant(db, tenantId).catch(() => {});

  const cleanEmail = sanitizeText(email, 180).toLowerCase();
  const cleanName = sanitizeText(full_name, 120);
  const cleanPhone = sanitizeText(phone, 40);
  const cleanCity = sanitizeText(city, 80);

  if (!cleanName || cleanName.length < 2) {
    return { ok: false, status: 400, error: 'Please enter your name.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, status: 400, error: 'Please enter a valid email address.' };
  }
  if (!password || String(password).length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
  }

  const existing = await db
    .prepare(`SELECT id FROM client_accounts WHERE tenant_id = ? AND lower(email) = lower(?) LIMIT 1`)
    .bind(tenantId, cleanEmail)
    .first()
    .catch(() => null);
  if (existing) {
    return { ok: false, status: 409, error: 'An account with this email already exists. Please sign in.' };
  }

  // Link to an existing lead with the same email if present (avoids duplicate leads when
  // a visitor submits the chat handoff form and then registers in /mi-cuenta/).
  let lead = null;
  let reusedExistingLead = false;
  try {
    const existingLead = await db
      .prepare(`SELECT * FROM leads WHERE tenant_id = ? AND lower(email) = lower(?) ORDER BY created_at DESC LIMIT 1`)
      .bind(tenantId, cleanEmail)
      .first()
      .catch(() => null);
    if (existingLead?.id) {
      reusedExistingLead = true;
      const updates = [];
      const params = [];
      if (cleanPhone && !String(existingLead.phone || '').trim()) {
        updates.push('phone = ?');
        params.push(cleanPhone);
      }
      if (cleanCity && !String(existingLead.city || '').trim()) {
        updates.push('city = ?');
        params.push(cleanCity);
      }
      if (updates.length > 0) {
        updates.push('updated_at = ?');
        params.push(new Date().toISOString());
        await db
          .prepare(`UPDATE leads SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`)
          .bind(...params, existingLead.id, tenantId)
          .run()
          .catch(() => {});
      }
      lead = {
        ...existingLead,
        phone: existingLead.phone || cleanPhone,
        city: existingLead.city || cleanCity,
      };
    } else {
      lead = await createLead(db, tenantId, {
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone,
        city: cleanCity,
        company: 'Homeowner',
        interest: 'Home Remodeling',
        source: 'ai_chat',
        message: 'Created client account in Indie AI Advisor.',
      });
    }
  } catch {
    // Accounts can still be created while the sales tables are unavailable.
  }

  const now = new Date().toISOString();
  const accountId = `cli_${generateToken(10)}`;
  const passwordHash = await hashPassword(String(password), 8);
  const resolvedPhone = cleanPhone || sanitizeText(lead?.phone || '', 40);
  const resolvedCity = cleanCity || sanitizeText(lead?.city || '', 80);

  await db
    .prepare(`
      INSERT INTO client_accounts (id, tenant_id, email, full_name, phone, city, password_hash, lead_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(accountId, tenantId, cleanEmail, cleanName, resolvedPhone, resolvedCity, passwordHash, lead?.id || '', now, now)
    .run();

  if (lead && !reusedExistingLead && env) await notifyLeadAssigned(db, env, tenantId, lead).catch(() => {});
  let migratedGuestMessages = 0;
  if (guestSessionId) {
    migratedGuestMessages = await migrateGuestMessagesToClient(db, guestSessionId, accountId, tenantId);
  }
  if (migratedGuestMessages === 0 && Array.isArray(initialMessages) && initialMessages.length > 0) {
    await appendClientMessages(db, accountId, initialMessages.slice(-20), tenantId);
  }

  const token = generateToken(32);
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE * 1000).toISOString();
  await db.batch([
    db.prepare(`DELETE FROM client_sessions WHERE expires_at <= ?`).bind(now),
    db
      .prepare(`INSERT INTO client_sessions (token, account_id, tenant_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(token, accountId, tenantId, expiresAt, now),
  ]);

  const account = { id: accountId, tenant_id: tenantId, email: cleanEmail, full_name: cleanName, phone: resolvedPhone, city: resolvedCity, lead_id: lead?.id || '', updated_at: now };
  const messages = await listClientMessages(db, accountId);

  return {
    ok: true,
    token,
    migratedGuestMessages,
    profile: buildPublicClientProfile(account, lead),
    messages,
  };
}

export async function loginClientAccount(db, { email, password, guestSessionId = '' }, tenantId = CLIENT_TENANT_ID) {
  await ensureClientTables(db);
  const cleanEmail = sanitizeText(email, 180).toLowerCase();
  if (!cleanEmail || !password) {
    return { ok: false, status: 400, error: 'Email and password are required.' };
  }

  const account = await db
    .prepare(`SELECT * FROM client_accounts WHERE tenant_id = ? AND lower(email) = lower(?) LIMIT 1`)
    .bind(tenantId, cleanEmail)
    .first()
    .catch(() => null);

  if (!account) {
    return { ok: false, status: 401, error: 'Invalid email or password.' };
  }

  const valid = await verifyPassword(String(password), account.password_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'Invalid email or password.' };
  }

  const now = new Date().toISOString();
  const token = generateToken(32);
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE * 1000).toISOString();
  await db.batch([
    db.prepare(`DELETE FROM client_sessions WHERE expires_at <= ?`).bind(now),
    db
      .prepare(`INSERT INTO client_sessions (token, account_id, tenant_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(token, account.id, tenantId, expiresAt, now),
  ]);

  let migratedGuestMessages = 0;
  if (guestSessionId) {
    migratedGuestMessages = await migrateGuestMessagesToClient(db, guestSessionId, account.id, tenantId);
  }

  const lead = await fetchSafeLeadForClient(db, tenantId, account);
  const messages = await listClientMessages(db, account.id);

  return {
    ok: true,
    token,
    migratedGuestMessages,
    profile: buildPublicClientProfile(account, lead),
    messages,
  };
}

export async function logoutClientSession(db, token) {
  if (!db || !token) return;
  await ensureClientTables(db);
  await db.prepare(`DELETE FROM client_sessions WHERE token = ?`).bind(token).run().catch(() => {});
}
