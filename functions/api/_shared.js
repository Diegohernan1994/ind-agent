import { createLead, ensureDefaultTenant, notifyLeadAssigned, recordAiTokens, reserveAiQuota } from './_crm_db.js';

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
      const {key='', linkedId=''} = handoff;
      let createdLead;
      if (linkedId) {
        const noteId = key ? 'consult_'+key : crypto.randomUUID();
        const now = new Date().toISOString();
        const note = ['Consulta de Indie',payload.name,payload.phone,payload.email,payload.ai_summary || payload.message].filter(Boolean).join(' · ');
        const [written] = await env.DB.batch([
          env.DB.prepare(`INSERT OR IGNORE INTO lead_notes(id,lead_id,author,body,created_at)
            SELECT ?,id,'Indie',?,? FROM leads WHERE tenant_id=? AND id=?`)
            .bind(noteId,note.slice(0,2000),now,'ind-main',linkedId),
          env.DB.prepare('UPDATE leads SET updated_at=? WHERE tenant_id=? AND id=? AND changes()>0')
            .bind(now,'ind-main',linkedId),
        ]);
        if (!written.meta?.changes) {
          const repeat = await env.DB.prepare('SELECT id FROM lead_notes WHERE id=? AND lead_id=?').bind(noteId,linkedId).first();
          return {delivered:!!repeat,mode:'existing'};
        }
        const existingLead = await env.DB.prepare('SELECT * FROM leads WHERE tenant_id=? AND id=?').bind('ind-main',linkedId).first();
        if (existingLead) {
          const enrichCols = [];
          const enrichParams = [];
          const cleanPhone = String(payload.phone || '').trim().slice(0, 40);
          const cleanCity = String(payload.city || '').trim().slice(0, 100);
          const cleanInterest = String(payload.interest || '').trim().slice(0, 120);
          const cleanSummary = String(payload.ai_summary || '').trim().slice(0, 1500);
          const cleanMsg = String(payload.message || '').trim().slice(0, 2000);
          if (cleanPhone && !String(existingLead.phone || '').trim()) {
            enrichCols.push('phone = ?');
            enrichParams.push(cleanPhone);
          }
          if (cleanCity && !String(existingLead.city || '').trim()) {
            enrichCols.push('city = ?');
            enrichParams.push(cleanCity);
          }
          if (
            cleanInterest &&
            cleanInterest.toLowerCase() !== 'home remodeling' &&
            (!String(existingLead.interest || '').trim() || String(existingLead.interest || '').trim().toLowerCase() === 'home remodeling')
          ) {
            enrichCols.push('interest = ?');
            enrichParams.push(cleanInterest);
          }
          if (cleanSummary) {
            enrichCols.push('ai_summary = ?');
            enrichParams.push(cleanSummary);
          }
          if (
            cleanMsg &&
            (!String(existingLead.message || '').trim() || String(existingLead.message || '').trim() === 'Created client account in Indie AI Advisor.')
          ) {
            enrichCols.push('message = ?');
            enrichParams.push(cleanMsg);
          }
          if (cleanPhone && String(existingLead.priority || '').toLowerCase() === 'warm') {
            enrichCols.push('priority = ?');
            enrichParams.push('hot');
          }
          if (enrichCols.length > 0) {
            enrichCols.push('updated_at = ?');
            enrichParams.push(now);
            await env.DB
              .prepare(`UPDATE leads SET ${enrichCols.join(', ')} WHERE tenant_id = ? AND id = ?`)
              .bind(...enrichParams, 'ind-main', linkedId)
              .run()
              .catch(() => {});
          }
          // Also backfill empty phone/city on the linked client_accounts row so /mi-cuenta/ stays in sync
          if (cleanPhone || cleanCity) {
            await env.DB
              .prepare(
                `UPDATE client_accounts
                 SET phone = CASE WHEN COALESCE(phone, '') = '' AND ? <> '' THEN ? ELSE phone END,
                     city = CASE WHEN COALESCE(city, '') = '' AND ? <> '' THEN ? ELSE city END,
                     updated_at = ?
                 WHERE tenant_id = ? AND lead_id = ?`
              )
              .bind(cleanPhone, cleanPhone, cleanCity, cleanCity, now, 'ind-main', linkedId)
              .run()
              .catch(() => {});
          }
        }
        createdLead = await env.DB.prepare('SELECT * FROM leads WHERE tenant_id=? AND id=?').bind('ind-main',linkedId).first();
      } else {
        try { createdLead = await createLead(env.DB, 'ind-main', payload, key); }
        catch (err) {
          if (key && await env.DB.prepare('SELECT id FROM leads WHERE tenant_id=? AND handoff_id=?').bind('ind-main',key).first()) {
            return {delivered:true,mode:'existing'};
          }
          throw err;
        }
      }
      savedToD1 = true;
      await notifyLeadAssigned(env.DB, env, 'ind-main', createdLead).catch(() => {});
    } catch {
      if (handoff.linkedId) return {delivered:false,mode:'existing'};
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
