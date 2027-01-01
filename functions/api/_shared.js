import { computeLeadScore, createLead, ensureDefaultTenant, ensureSalesTables, notifyLeadAssigned, recordAiTokens, reserveAiQuota, ensureAuditLogTable } from './_crm_db.js';
import { sanitizeText } from './_crm_security.js';

const buckets = new Map();

export function getClientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function getEnv(env, key) {
  const val = env?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : '';
}

export function checkRateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  const existing = buckets.get(key);

  if (!existing || now >= existing.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    if (buckets.size > 2000) {
      for (const [k, v] of buckets) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export async function signWebhookHeaders(secret, rawBody) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const eventId = `ev_${timestamp}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-IND-Timestamp': timestamp,
    'X-IND-Event-Id': eventId,
  };

  if (secret) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const data = encoder.encode(`${timestamp}.${eventId}.${rawBody}`);
    const sigBuf = await crypto.subtle.sign('HMAC', key, data);
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    headers['X-IND-Signature'] = `sha256=${hex}`;
  }

  return headers;
}

export async function callOpenAI({
  apiKey,
  model = 'gpt-4o-mini',
  messages,
  temperature = 0.5,
  maxTokens = 600,
  jsonMode = false,
  env = null,
  tenantId = 'ind-main',
}) {
  if (env?.DB) await ensureDefaultTenant(env.DB,tenantId).catch(()=>{});
  const quota = await reserveAiQuota(env?.DB,tenantId,env,'public');
  if (!quota.allowed) {
    const err = new Error(quota.reason);
    err.code = 'QUOTA_EXCEEDED';
    throw err;
  }

  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(18000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`OpenAI API error (${response.status}): ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  if (env?.DB && data?.usage?.total_tokens) {
    await recordAiTokens(env.DB, tenantId, data.usage.total_tokens).catch(() => {});
  }
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('OpenAI returned an empty response');
  return content;
}

export async function deliverLead(request, env, lead, handoff = {}) {
  const webhookUrl = getEnv(env, 'LEAD_WEBHOOK_URL');
  const webhookSecret = getEnv(env, 'LEAD_WEBHOOK_SECRET');

  const now = new Date();
  let ptDateTime = now.toISOString();
  try {
    ptDateTime =
      now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ' (PT)';
  } catch {
    // fallback to ISO
  }

  const payload = {
    name: lead.name.trim(),
    full_name: lead.name.trim(),
    email: lead.email.trim(),
    phone: (lead.phone || '').trim(),
    city: (lead.city || '').trim(),
    company: (lead.company || '').trim(),
    message: (lead.message || '').trim(),
    Interest: (lead.interest || 'General Inquiry').trim(),
    interest: (lead.interest || 'General Inquiry').trim(),
    source: lead.source,
    landing: 'ind-construction-home',
    Url: (lead.url || request.headers.get('referer') || 'https://indconstruction.com/').trim(),
    Title: (lead.title || 'IND Construction | Los Angeles Remodeling, Kitchens & ADUs').trim(),
    utm_source: lead.utm_source || '',
    utm_medium: lead.utm_medium || '',
    utm_campaign: lead.utm_campaign || '',
    utm_content: lead.utm_content || '',
    utm_term: lead.utm_term || '',
    ai_summary: lead.ai_summary || '',
    ai_qualification: lead.ai_qualification || null,
    sms_consent: Boolean(lead.sms_consent),
    sms_consent_at: lead.sms_consent ? (lead.sms_consent_at || now.toISOString()) : '',
    submission_date_time: ptDateTime,
    submission_date_iso: now.toISOString(),
    client_ip: getClientIp(request),
    user_agent: request.headers.get('user-agent') || '',
  };

  // 1. Direct write into Cloudflare D1 when DB binding is present
  let savedToD1 = false;
  if (env?.DB) {
    try {
      await ensureDefaultTenant(env.DB, 'ind-main');
      await ensureSalesTables(env.DB, 'ind-main');
      const { key = '', linkedId = '', dedupeByContact = false, relinkAccountId = '' } = handoff;
      let targetLeadId = linkedId;
      let matchedByDedupe = false;

      // Option A: Server-side deduplication for unauthenticated inbound submissions (same open lead by email or 7-15 digit phone)
      // without leaking any existing lead PII back in the HTTP response.
      if (!targetLeadId && dedupeByContact) {
        const cleanEmail = payload.email.toLowerCase();
        const phoneDigits = payload.phone.replace(/\D/g, '');
        let existingOpen = null;
        if (cleanEmail) {
          existingOpen = await env.DB
            .prepare(`SELECT id FROM leads WHERE tenant_id = 'ind-main' AND lower(email) = lower(?) AND status NOT IN ('won', 'lost') ORDER BY updated_at DESC LIMIT 1`)
            .bind(cleanEmail)
            .first()
            .catch(() => null);
        }
        if (!existingOpen && phoneDigits.length >= 7 && phoneDigits.length <= 15) {
          const { results: candidates } = await env.DB
            .prepare(`SELECT id, phone FROM leads WHERE tenant_id = 'ind-main' AND phone != '' AND status NOT IN ('won', 'lost') ORDER BY updated_at DESC LIMIT 200`)
            .all()
            .catch(() => ({ results: [] }));
          existingOpen = (candidates || []).find((r) => String(r.phone || '').replace(/\D/g, '') === phoneDigits) || null;
        }
        if (existingOpen?.id) {
          targetLeadId = existingOpen.id;
          matchedByDedupe = true;
        }
      }

      let createdLead;
      if (targetLeadId) {
        const noteId = key ? 'consult_' + key : crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const name = sanitizeText(payload.name, 140);
        const email = sanitizeText(payload.email, 254);
        const phone = sanitizeText(payload.phone, 40);
        const city = sanitizeText(payload.city, 100);
        const interest = sanitizeText(payload.interest, 160);
        const summary = sanitizeText(payload.ai_summary, 1500);
        const message = sanitizeText(payload.message, 4000);
        const smsConsent = payload.sms_consent ? 1 : 0;
        const smsConsentAt = smsConsent ? sanitizeText(payload.sms_consent_at || nowIso, 80) : '';
        const accountId = handoff.accountId || '';

        const existingRow = await env.DB
          .prepare('SELECT * FROM leads WHERE tenant_id = ? AND id = ?')
          .bind('ind-main', targetLeadId)
          .first()
          .catch(() => null);

        let mergedSummary = summary;
        if (existingRow?.ai_summary && summary && !existingRow.ai_summary.includes(summary)) {
          mergedSummary = `${existingRow.ai_summary}\n---\n${summary}`.slice(-2000);
        } else if (!summary) {
          mergedSummary = existingRow?.ai_summary || '';
        }

        const existingInterest = String(existingRow?.interest || '');
        const isDefaultInterest = ['', 'home remodeling', 'general inquiry', 'discovery call'].includes(existingInterest.trim().toLowerCase());
        const mergedRow = matchedByDedupe
          ? {
              ...(existingRow || {}),
              name: existingRow?.name || name || '',
              email: existingRow?.email || email || '',
              phone: existingRow?.phone || phone || '',
              city: existingRow?.city || city || '',
              interest: isDefaultInterest && interest && interest.toLowerCase() !== 'home remodeling' ? interest : (existingInterest || interest),
              ai_summary: mergedSummary,
              message: (!existingRow?.message || existingRow.message === 'Created client account in Indie AI Advisor.') ? message : existingRow.message,
            }
          : {
              ...(existingRow || {}),
              name: name || existingRow?.name || '',
              email: existingRow?.email || email || '',
              phone: phone || existingRow?.phone || '',
              city: city || existingRow?.city || '',
              interest: interest && interest.toLowerCase() !== 'home remodeling' ? interest : (existingInterest || interest),
              ai_summary: mergedSummary,
              message: (!existingRow?.message || existingRow.message === 'Created client account in Indie AI Advisor.') ? message : existingRow.message,
            };
        const scored = computeLeadScore(mergedRow);
        let prevQual = {};
        try { prevQual = JSON.parse(existingRow?.ai_qualification_json || '{}') || {}; } catch { prevQual = {}; }
        const qualJson = JSON.stringify({ ...prevQual, score: scored.score, grade: scored.grade, reasons: scored.reasons }).slice(0, 4000);

        // The note is inserted last. All preceding writes share this guard in
        // one D1 transaction, so a retried submission cannot revert newer data.
        const guard = `NOT EXISTS(SELECT 1 FROM lead_notes WHERE id=?)
          AND EXISTS(SELECT 1 FROM leads WHERE tenant_id=? AND id=?)`;
        const check = [noteId, 'ind-main', targetLeadId];
        await ensureAuditLogTable(env.DB);
        const noteLabel = payload.source === 'contact_form' ? 'Formulario web' : 'Consulta de Indie';
        const auditActorName = matchedByDedupe ? 'Inbound dedup' : 'Indie consultation';
        const phoneAuditExpr = matchedByDedupe
          ? "CASE WHEN COALESCE(phone,'')='' AND ?<>'' THEN ? ELSE COALESCE(phone,'') END"
          : "CASE WHEN ?<>'' THEN ? ELSE COALESCE(phone,'') END";
        // Security (Option A): unauthenticated dedup matches only fill blank/default fields
        // so an unauthenticated caller cannot overwrite an existing lead's verified contact info.
        const updateSql = matchedByDedupe
          ? `UPDATE leads SET
            name=CASE WHEN COALESCE(name,'')='' AND ?<>'' THEN ? ELSE name END,
            email=CASE WHEN COALESCE(email,'')='' AND ?<>'' THEN ? ELSE email END,
            phone=CASE WHEN COALESCE(phone,'')='' AND ?<>'' THEN ? ELSE phone END,
            city=CASE WHEN COALESCE(city,'')='' AND ?<>'' THEN ? ELSE city END,
            interest=CASE WHEN lower(COALESCE(interest,'')) IN ('','home remodeling','general inquiry','discovery call') AND ?<>'' AND lower(?)<>'home remodeling' THEN ? ELSE interest END,
            ai_summary=CASE WHEN ?<>'' THEN ? ELSE ai_summary END,
            ai_qualification_json=?,
            sms_consent=CASE WHEN ?=1 THEN 1 ELSE sms_consent END,
            sms_consent_at=CASE WHEN ?=1 AND COALESCE(sms_consent_at,'')='' THEN ? ELSE sms_consent_at END,
            message=CASE WHEN COALESCE(message,'') IN ('','Created client account in Indie AI Advisor.') THEN ? ELSE message END,
            updated_at=? WHERE tenant_id=? AND id=? AND ${guard}`
          : `UPDATE leads SET
            name=CASE WHEN ?<>'' THEN ? ELSE name END,
            email=CASE WHEN ?<>'' AND COALESCE(email,'')='' THEN ? ELSE email END,
            phone=CASE WHEN ?<>'' THEN ? ELSE phone END,
            city=CASE WHEN ?<>'' THEN ? ELSE city END,
            interest=CASE WHEN ?<>'' AND lower(?)<>'home remodeling' THEN ? ELSE interest END,
            ai_summary=CASE WHEN ?<>'' THEN ? ELSE ai_summary END,
            ai_qualification_json=?,
            sms_consent=CASE WHEN ?=1 THEN 1 ELSE sms_consent END,
            sms_consent_at=CASE WHEN ?=1 AND COALESCE(sms_consent_at,'')='' THEN ? ELSE sms_consent_at END,
            message=CASE WHEN COALESCE(message,'') IN ('','Created client account in Indie AI Advisor.') THEN ? ELSE message END,
            updated_at=? WHERE tenant_id=? AND id=? AND ${guard}`;
        const stmts = [
          // Capture the previous value before updating the actual contact.
          env.DB.prepare(`INSERT INTO crm_audit_logs
            (id,tenant_id,actor_role,actor_name,actor_id,action,target_type,target_id,summary,created_at)
            SELECT ?,'ind-main','system',?,?,'lead.update','lead',id,
              name||' [id='||id||'] Consultation received; phone: '||COALESCE(phone,'')||' → '||
              ${phoneAuditExpr},?
            FROM leads WHERE tenant_id=? AND id=? AND ${guard}`)
            .bind(crypto.randomUUID(), auditActorName, accountId, phone, phone, nowIso, 'ind-main', targetLeadId, ...check),
          env.DB.prepare(updateSql)
            .bind(
              name, name, email, email, phone, phone, city, city,
              interest, interest, interest,
              mergedSummary, mergedSummary,
              qualJson,
              smsConsent, smsConsent, smsConsentAt,
              message, nowIso, 'ind-main', targetLeadId, ...check
            ),
        ];
        if (accountId) {
          stmts.push(
            env.DB.prepare(`UPDATE client_accounts SET
              full_name=CASE WHEN ?<>'' THEN ? ELSE full_name END,
              phone=CASE WHEN ?<>'' THEN ? ELSE phone END,
              city=CASE WHEN ?<>'' THEN ? ELSE city END,updated_at=?
              WHERE tenant_id=? AND lead_id=? AND id=? AND ${guard}`)
              .bind(name, name, phone, phone, city, city, nowIso, 'ind-main', targetLeadId, accountId, ...check)
          );
        }
        stmts.push(
          env.DB.prepare(`INSERT INTO lead_notes(id,lead_id,author,body,created_at)
            SELECT ?,id,?,?,? FROM leads WHERE tenant_id=? AND id=? AND ${guard}`)
            .bind(
              noteId,
              payload.source === 'contact_form' ? 'Web Form' : 'Indie',
              [noteLabel, payload.name, phone, payload.email, summary || message].filter(Boolean).join(' · ').slice(0, 2000),
              nowIso, 'ind-main', targetLeadId, ...check
            )
        );
        const results = await env.DB.batch(stmts);
        if (!results.at(-1).meta?.changes) {
          const repeat = await env.DB.prepare('SELECT id FROM lead_notes WHERE id=? AND lead_id=?').bind(noteId, targetLeadId).first();
          return { delivered: !!repeat, mode: 'existing' };
        }
        createdLead = await env.DB.prepare('SELECT * FROM leads WHERE tenant_id=? AND id=?').bind('ind-main', targetLeadId).first();
      } else {
        try { createdLead = await createLead(env.DB, 'ind-main', payload, key); }
        catch (err) {
          if (key && await env.DB.prepare('SELECT id FROM leads WHERE tenant_id=? AND handoff_id=?').bind('ind-main', key).first()) {
            return { delivered: true, mode: 'existing' };
          }
          throw err;
        }
        if (relinkAccountId && createdLead?.id) {
          const nowIso = new Date().toISOString();
          await env.DB
            .prepare(`UPDATE client_accounts SET lead_id = ?, phone = CASE WHEN ?<>'' THEN ? ELSE phone END, city = CASE WHEN ?<>'' THEN ? ELSE city END, updated_at = ? WHERE tenant_id = 'ind-main' AND id = ?`)
            .bind(createdLead.id, sanitizeText(payload.phone, 40), sanitizeText(payload.phone, 40), sanitizeText(payload.city, 80), sanitizeText(payload.city, 80), nowIso, relinkAccountId)
            .run()
            .catch(() => {});
        }
      }
      savedToD1 = true;
      await notifyLeadAssigned(env.DB, env, 'ind-main', createdLead).catch(() => {});
    } catch {
      if (handoff.linkedId) return { delivered: false, mode: 'existing' };
      // Do not block external webhook if D1 tables aren't initialized yet
    }
  }

  if (!webhookUrl) {
    return { delivered: savedToD1, mode: savedToD1 ? 'd1' : 'unconfigured' };
  }

  const mode = savedToD1 ? 'd1+webhook' : 'webhook';
  let status = 0;
  try {
    const body = JSON.stringify(payload);
    const headers = await signWebhookHeaders(webhookSecret, body);
    // Retry only a signed notification with the same event ID (both D1+webhook and webhook-only modes).
    const attempts = webhookSecret ? 2 : 1;
    for (let i = 0; i < attempts; i++) {
      try {
        const response = await fetch(webhookUrl, {
          method: 'POST', headers, body, signal: AbortSignal.timeout(5000),
        });
        status = response.status;
        if (response.ok) return { delivered: true, mode, status };
        if (status < 500) break;
      } catch {
        status = 0;
      }
    }
  } catch {
    status = 0;
  }
  console.warn('Lead notification failed', { status, savedToD1 });
  return { delivered: savedToD1, mode, status };
}
