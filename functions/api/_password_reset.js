/**
 * Secure password reset tokens (Cloudflare D1) for:
 *  - 'client' (homeowner accounts in `client_accounts`)
 *  - 'staff'  (sales reps & admins in `users`)
 *
 * Only SHA-256 hashes of reset tokens are stored in D1.
 * Tokens expire after 1 hour, are single-use, and revoke all existing sessions on reset.
 */
import { generateToken, hashPassword, sanitizeText } from './_crm_security.js';
import { getEnv } from './_shared.js';

const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const readyDbs = new WeakSet();

export async function ensureResetTable(db) {
  if (!db || readyDbs.has(db)) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        subject_type TEXT NOT NULL CHECK(subject_type IN ('client', 'staff')),
        subject_id TEXT NOT NULL,
        email TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_pwd_reset_subject ON password_reset_tokens(subject_type, subject_id, used, expires_at)`
    ),
  ]);
  readyDbs.add(db);
}

async function sha256Hex(raw) {
  const bytes = new TextEncoder().encode(String(raw || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function createPasswordResetToken(db, { tenantId = 'ind-main', subjectType, subjectId, email }) {
  await ensureResetTable(db);
  const rawToken = generateToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();

  await db.batch([
    db.prepare(`DELETE FROM password_reset_tokens WHERE expires_at <= ? OR used = 1`).bind(now),
    db
      .prepare(`UPDATE password_reset_tokens SET used = 1 WHERE subject_type = ? AND subject_id = ? AND used = 0`)
      .bind(subjectType, subjectId),
    db
      .prepare(`
        INSERT INTO password_reset_tokens (token_hash, tenant_id, subject_type, subject_id, email, expires_at, used, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `)
      .bind(tokenHash, tenantId, subjectType, subjectId, sanitizeText(email, 180).toLowerCase(), expiresAt, now),
  ]);

  return { rawToken, expiresAt };
}

export async function sendPasswordResetEmail(env, { to, name = '', resetUrl, lang = 'es', subjectType = 'client' }) {
  const resendKey = getEnv(env, 'RESEND_API_KEY');
  if (!resendKey) {
    return { sent: false, reason: 'RESEND_API_KEY not configured' };
  }
  const fromEmail = getEnv(env, 'SUPPORT_FROM_EMAIL') || 'IND Construction <onboarding@resend.dev>';
  const isEs = lang !== 'en';
  const esc = (s) =>
    String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeName = esc(name || (isEs ? 'hola' : 'there'));
  const scopeLabel =
    subjectType === 'staff'
      ? isEs
        ? 'tu panel de IND AI Desk'
        : 'your IND AI Desk account'
      : isEs
        ? 'tu cuenta de IND Construction'
        : 'your IND Construction account';

  const subject = isEs
    ? 'Restablece tu contraseña — IND Construction'
    : 'Reset your password — IND Construction';

  const html = isEs
    ? `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1a1d20;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden">` +
      `<div style="background:#1a1d20;color:#fff;padding:18px 22px;border-bottom:4px solid #f04a23"><strong style="font-size:16px">IND Construction</strong></div>` +
      `<div style="padding:22px">` +
      `<p>Hola ${safeName},</p>` +
      `<p>Recibimos una solicitud para restablecer la contraseña de ${scopeLabel}.</p>` +
      `<p style="margin:22px 0"><a href="${esc(resetUrl)}" style="background:#f04a23;color:#fff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;display:inline-block">Crear nueva contraseña</a></p>` +
      `<p style="font-size:13px;color:#5b6066">Este enlace vence en 1 hora y solo puede usarse una vez. Si no solicitaste este cambio, puedes ignorar este correo.</p>` +
      `</div></div>`
    : `<div style="font-family:Arial,sans-serif;max-width:560px;color:#1a1d20;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden">` +
      `<div style="background:#1a1d20;color:#fff;padding:18px 22px;border-bottom:4px solid #f04a23"><strong style="font-size:16px">IND Construction</strong></div>` +
      `<div style="padding:22px">` +
      `<p>Hi ${safeName},</p>` +
      `<p>We received a request to reset the password for ${scopeLabel}.</p>` +
      `<p style="margin:22px 0"><a href="${esc(resetUrl)}" style="background:#f04a23;color:#fff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;display:inline-block">Set new password</a></p>` +
      `<p style="font-size:13px;color:#5b6066">This link expires in 1 hour and can only be used once. If you did not request this, you can safely ignore this email.</p>` +
      `</div></div>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: fromEmail, to: [to], subject, html }),
      signal: AbortSignal.timeout(12000),
    });
    return { sent: res.ok, reason: res.ok ? 'ok' : `HTTP ${res.status}` };
  } catch (err) {
    return { sent: false, reason: err?.message || 'email_error' };
  }
}

export async function consumePasswordResetToken(db, { rawToken, subjectType, newPassword }) {
  await ensureResetTable(db);
  const cleanToken = String(rawToken || '').trim();
  if (cleanToken.length < 24) {
    return { ok: false, status: 400, error: 'Invalid or expired reset link.' };
  }
  const minLen = subjectType === 'staff' ? 8 : 8;
  if (!newPassword || String(newPassword).length < minLen) {
    return { ok: false, status: 400, error: `Password must be at least ${minLen} characters.` };
  }

  const tokenHash = await sha256Hex(cleanToken);
  const now = new Date().toISOString();
  const row = await db
    .prepare(`
      SELECT * FROM password_reset_tokens
      WHERE token_hash = ? AND subject_type = ? AND used = 0 AND expires_at > ?
      LIMIT 1
    `)
    .bind(tokenHash, subjectType, now)
    .first()
    .catch(() => null);

  if (!row) {
    return { ok: false, status: 400, error: 'Invalid or expired reset link.' };
  }

  if (subjectType === 'staff') {
    const staffRow = await db
      .prepare(
        `SELECT u.id, u.rep_id, COALESCE(r.active, 1) AS rep_active
         FROM users u
         LEFT JOIN sales_reps r ON r.id = u.rep_id AND r.tenant_id = u.tenant_id
         WHERE u.id = ? AND u.tenant_id = ?
         LIMIT 1`
      )
      .bind(row.subject_id, row.tenant_id)
      .first()
      .catch(() => null);
    if (!staffRow || (staffRow.rep_id && Number(staffRow.rep_active) === 0)) {
      await db.prepare(`UPDATE password_reset_tokens SET used = 1 WHERE token_hash = ?`).bind(tokenHash).run().catch(() => {});
      return { ok: false, status: 403, error: 'This sales rep account has been deactivated.' };
    }
  }

  const newHash = await hashPassword(String(newPassword), minLen);

  if (subjectType === 'client') {
    await db.batch([
      db
        .prepare(`UPDATE client_accounts SET password_hash = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`)
        .bind(newHash, now, row.subject_id, row.tenant_id),
      db.prepare(`DELETE FROM client_sessions WHERE account_id = ?`).bind(row.subject_id),
      db.prepare(`UPDATE password_reset_tokens SET used = 1 WHERE token_hash = ?`).bind(tokenHash),
    ]);
  } else {
    await db.batch([
      db
        .prepare(`UPDATE users SET password_hash = ? WHERE id = ? AND tenant_id = ?`)
        .bind(newHash, row.subject_id, row.tenant_id),
      db.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(row.subject_id),
      db.prepare(`UPDATE password_reset_tokens SET used = 1 WHERE token_hash = ?`).bind(tokenHash),
    ]);
  }

  return { ok: true, subjectId: row.subject_id, email: row.email };
}
