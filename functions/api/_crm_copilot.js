/**
 * Internal CRM-only Support & Hybrid Voice Copilot for Cloudflare Pages + D1.
 */

import { recordAiTokens, reserveAiQuota } from './_crm_db.js';
import { sanitizeText } from './_crm_security.js';
import { getEnv } from './_shared.js';

export async function askRepIndieAgent(db, env, tenantId, rep, question, history = [], lang = 'es') {
  const isEs = lang !== 'en';
  const q = sanitizeText(String(question || ''), 800);
  const repName = sanitizeText(rep?.name || 'Rep', 120);

  // Pull live leads & tasks assigned to this rep
  const [{ results: repLeads }, { results: repTasks }] = await Promise.all([
    db
      .prepare(
        `SELECT id, name, phone, email, city, interest, status, priority, deal_value, message, ai_summary, updated_at
         FROM leads
         WHERE tenant_id = ? AND assigned_to = ?
         ORDER BY updated_at DESC
         LIMIT 25`
      )
      .bind(tenantId, repName)
      .all(),
    db
      .prepare(
        `SELECT title, due_date, status
         FROM tasks
         WHERE tenant_id = ? AND assignee = ?
         ORDER BY status ASC, due_date ASC
         LIMIT 15`
      )
      .bind(tenantId, repName)
      .all(),
  ]);

  const leadsList = repLeads || [];
  const tasksList = repTasks || [];
  const openLeads = leadsList.filter((l) => !['won', 'lost'].includes(l.status));
  const hotLeads = openLeads.filter((l) => l.priority === 'hot');
  const pipelineVal = openLeads.reduce((sum, l) => sum + Number(l.deal_value || 0), 0);

  const fallback = () => {
    if (isEs) {
      return {
        reply:
          `Resumen rápido para **${repName}** (${rep?.on_shift_now ? 'en turno ahora' : 'fuera de turno'} · ${rep?.shift_start}:00–${rep?.shift_end}:00 PT):\n` +
          `• Leads asignados: **${leadsList.length}** (${openLeads.length} abiertos, ${hotLeads.length} calientes)\n` +
          `• Valor en pipeline: **$${pipelineVal.toLocaleString('en-US')}**\n` +
          `• Tareas pendientes: **${tasksList.filter((t) => t.status === 'open').length}**\n` +
          (openLeads.length
            ? `\nPróximos leads a contactar:\n${openLeads.slice(0, 5).map((l) => `– ${l.name} (${l.interest || 'Consulta'}, ${l.status}${l.phone ? `, ${l.phone}` : ''})`).join('\n')}`
            : `\nAún no hay leads asignados a ${repName}. Puedes asignarlos desde Leads & Contacts.`),
        mode: 'local',
      };
    }
    return {
      reply:
        `Quick snapshot for **${repName}** (${rep?.on_shift_now ? 'on shift now' : 'off shift'} · ${rep?.shift_start}:00–${rep?.shift_end}:00 PT):\n` +
        `• Assigned leads: **${leadsList.length}** (${openLeads.length} open, ${hotLeads.length} hot)\n` +
        `• Pipeline value: **$${pipelineVal.toLocaleString('en-US')}**\n` +
        `• Open tasks: **${tasksList.filter((t) => t.status === 'open').length}**\n` +
        (openLeads.length
          ? `\nTop leads to follow up:\n${openLeads.slice(0, 5).map((l) => `– ${l.name} (${l.interest || 'Inquiry'}, ${l.status}${l.phone ? `, ${l.phone}` : ''})`).join('\n')}`
          : `\nNo leads are assigned to ${repName} yet. You can assign them from Leads & Contacts.`),
      mode: 'local',
    };
  };

  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return fallback();

  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return { ...fallback(), mode: 'quota_fallback' };

  const leadsSummary = leadsList.length
    ? leadsList
        .map(
          (l, i) =>
            `${i + 1}. [id=${l.id}] ${l.name} | status=${l.status} | priority=${l.priority} | interest=${l.interest || 'N/A'} | value=$${Number(l.deal_value || 0)} | city=${l.city || 'N/A'} | phone=${l.phone || 'N/A'} | email=${l.email || 'N/A'} | summary=${sanitizeText(l.ai_summary || l.message || '', 160)}`
        )
        .join('\n')
    : 'No assigned leads yet.';

  const tasksSummary = tasksList.length
    ? tasksList.map((t, i) => `${i + 1}. [${t.status}] ${t.title} (due ${t.due_date || 'unscheduled'})`).join('\n')
    : 'No tasks assigned yet.';

  const systemPrompt =
    `You are Indie, the personal AI sales assistant for ${repName} at IND Construction (Los Angeles, CA — Kitchen/Bath Remodeling, ADUs, Home Additions, Outdoor Living, Plans/Permits & Financing).\n` +
    `Language: Reply in ${isEs ? 'natural, warm neutral Spanish using "tú" (never "vos")' : 'concise US English'}.\n` +
    `Your job is to help ${repName} manage THEIR OWN assigned leads, prioritize calls, draft quick SMS/email scripts, and execute safe CRM actions when requested.\n` +
    `STRICT RULES:\n` +
    `- Only use the live CRM data below for ${repName}. Never invent leads, prices, or discounts.\n` +
    `- Write clean plain text without markdown asterisks (**). Use simple bullets (•) and line breaks.\n` +
    `- ALWAYS put the COMPLETE response—including the FULL drafted SMS, email, call script, or lead list—inside the "reply" string. Never end "reply" with a colon (:) without including the full text right after it inside "reply", and never place drafts in extra JSON keys.\n` +
    `- NEVER delete leads and NEVER reassign leads to another salesperson.\n` +
    `- Only include entries in "actions" when ${repName} explicitly asks to update a lead stage, add a note, or create a task.\n` +
    `- Valid lead stages: new, contacted, qualified, proposal, won, lost.\n` +
    `- Valid priorities: hot, warm, cold.\n\n` +
    `Return ONLY valid JSON matching:\n` +
    `{\n` +
    `  "reply": "Clear, helpful response confirming any actions performed",\n` +
    `  "actions": [\n` +
    `    {"type": "update_lead_stage", "lead_id": "exact id from list", "status": "contacted", "priority": "optional hot|warm|cold"},\n` +
    `    {"type": "add_lead_note", "lead_id": "exact id from list", "body": "note text"},\n` +
    `    {"type": "create_task", "lead_id": "optional id", "title": "task title", "due_date": "optional YYYY-MM-DD"}\n` +
    `  ],\n` +
    `  "draft": null or {"channel": "email" | "sms", "lead_id": "exact id from list", "to_email": "lead email", "to_phone": "lead phone", "subject": "email subject", "body": "exact ready-to-send message text"}\n` +
    `}\n` +
    `(If you drafted an email or SMS for a lead, ALWAYS populate "draft" with the exact ready-to-send text AND include it in "reply". If no CRM change was requested, return "actions": [].)\n\n` +
    `REP PROFILE:\n` +
    `Name: ${repName}\nEmail: ${rep?.email || ''}\nPhone: ${rep?.phone || ''}\nShift: ${rep?.shift} (${rep?.shift_start}:00–${rep?.shift_end}:00 PT) | Currently on shift: ${rep?.on_shift_now ? 'YES' : 'NO'}\nCall clicks logged: ${rep?.call_clicks || 0} | Leads called: ${rep?.leads_called || 0}\nOpen pipeline value: $${pipelineVal}\n\n` +
    `ASSIGNED LEADS (${leadsList.length}):\n${leadsSummary}\n\n` +
    `ASSIGNED TASKS (${tasksList.length}):\n${tasksSummary}`;

  const messages = [{ role: 'system', content: systemPrompt }];
  const safeHist = Array.isArray(history) ? history.slice(-10) : [];
  for (const h of safeHist) {
    if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.body === 'string' && h.body.trim()) {
      messages.push({ role: h.role, content: sanitizeText(h.body, 1200) });
    }
  }
  messages.push({ role: 'user', content: q });

  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.35,
        max_tokens: 900,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return fallback();
    const data = await res.json();
    if (data?.usage?.total_tokens) {
      await recordAiTokens(db, tenantId, data.usage.total_tokens);
    }
    const rawContent = data?.choices?.[0]?.message?.content || '{}';
    let parsed = {};
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      parsed = { reply: rawContent, actions: [] };
    }
    let combinedReply = String(parsed?.reply || '').trim();
    for (const extraKey of ['sms', 'draft', 'email', 'script', 'message', 'text', 'body']) {
      const val = parsed?.[extraKey];
      if (typeof val === 'string' && val.trim() && !combinedReply.includes(val.trim())) {
        combinedReply = combinedReply ? `${combinedReply}\n\n${val.trim()}` : val.trim();
      }
    }
    const reply = sanitizeText(combinedReply.replace(/\*\*([^*]+)\*\*/g, '$1'), 3000);
    const actions = Array.isArray(parsed?.actions) ? parsed.actions.slice(0, 5) : [];
    let draft = null;
    if (parsed?.draft && typeof parsed.draft === 'object' && typeof parsed.draft.body === 'string' && parsed.draft.body.trim()) {
      const matchedLead = leadsList.find((l) => l.id === parsed.draft.lead_id) || (leadsList.length === 1 ? leadsList[0] : null);
      draft = {
        channel: parsed.draft.channel === 'email' ? 'email' : 'sms',
        lead_id: matchedLead?.id || sanitizeText(parsed.draft.lead_id || '', 80),
        to_email: sanitizeText(parsed.draft.to_email || matchedLead?.email || '', 160),
        to_phone: sanitizeText(parsed.draft.to_phone || matchedLead?.phone || '', 40),
        subject: sanitizeText(parsed.draft.subject || '', 160),
        body: sanitizeText(parsed.draft.body.replace(/\*\*([^*]+)\*\*/g, '$1'), 2000),
      };
    }
    if (!reply) return fallback();
    return { reply, actions, draft, mode: 'gpt' };
  } catch {
    return fallback();
  }
}

export async function draftFirstResponse(db, env, tenantId, lead, channel = 'email', lang = 'en') {
  const ch = channel === 'sms' ? 'sms' : 'email';
  const isEs = lang === 'es';
  const firstName = sanitizeText(String(lead?.name || '').split(/\s+/)[0] || (isEs ? 'Hola' : 'there'), 60);
  const company = sanitizeText(lead?.company || '', 100);
  const interest = sanitizeText(lead?.interest || (isEs ? 'crecimiento digital' : 'digital growth'), 120);
  const contextText = sanitizeText([lead?.message, lead?.ai_summary].filter(Boolean).join('\n'), 800);

  const fallbackDraft = () => {
    if (ch === 'sms') {
      return {
        channel: 'sms',
        subject: '',
        body: isEs
          ? `Hola ${firstName}, soy de IND Construction. Recibimos tu consulta sobre ${interest}${company ? ` para ${company}` : ''}. ¿Tenés 10 minutos hoy o mañana para una llamada rápida?`
          : `Hi ${firstName}, this is IND Construction. Thanks for reaching out about ${interest}${company ? ` for ${company}` : ''}. Do you have 10 minutes today or tomorrow for a quick call?`,
        mode: 'local',
      };
    }
    return {
      channel: 'email',
      subject: isEs
        ? `Tu consulta en IND Construction — ${interest}`
        : `Following up on your ${interest} inquiry — IND Construction`,
      body: isEs
        ? `Hola ${firstName},\n\nGracias por comunicarte con IND Construction${company ? ` desde ${company}` : ''}. Revisé tu interés en ${interest} y me encantaría ayudarte a planificar tu proyecto de remodelación.\n\n¿Te viene bien una llamada breve de 15 minutos mañana o esta semana?\n\nSaludos,\nIND Construction`
        : `Hi ${firstName},\n\nThanks for reaching out to IND Construction${company ? ` from ${company}` : ''}. I reviewed your inquiry about ${interest} and would love to walk through how we can help plan your remodeling project.\n\nWould a quick 15-minute consultation work tomorrow or later this week?\n\nBest,\nIND Construction`,
      mode: 'local',
    };
  };

  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return fallbackDraft();

  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return { ...fallbackDraft(), mode: 'quota_fallback' };

  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';
  const prompt =
    `Write a concise, human, high-converting first-response ${ch.toUpperCase()} from IND Construction in ${isEs ? 'Latin American Spanish (natural, warm, concise)' : 'US English'}.\n` +
    `RULES:\n` +
    `- Do NOT invent pricing, discounts, guarantees, or unverified results.\n` +
    `- For SMS: keep under 300 characters, no subject.\n` +
    `- For Email: short greeting, acknowledge their interest/message, 1 clear CTA to book a 15-min call, sign as IND Construction.\n` +
    `- Return ONLY valid JSON: {"subject": string, "body": string}.\n\n` +
    `LEAD:\nName: ${sanitizeText(lead?.name || '', 120)}\nCompany: ${company}\nInterest: ${interest}\nSource: ${lead?.source || ''}\nScore: ${lead?.lead_score ?? 'n/a'}/100\nContext: ${contextText || 'None'}`;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.4,
        max_tokens: ch === 'sms' ? 140 : 320,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return fallbackDraft();
    const data = await res.json();
    if (data?.usage?.total_tokens) {
      await recordAiTokens(db, tenantId, data.usage.total_tokens);
    }
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || '{}');
    const body = sanitizeText(parsed?.body || '', 1600);
    if (!body) return fallbackDraft();
    return {
      channel: ch,
      subject: ch === 'sms' ? '' : sanitizeText(parsed?.subject || '', 160),
      body,
      mode: 'ai',
    };
  } catch {
    return fallbackDraft();
  }
}

export async function transcribeAudioCloudflare(db, env, tenantId, audioBlob, contentType = 'audio/webm') {
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return { ok: false, error: 'Use browser speech recognition.', mode: 'browser_fallback' };
  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return { ok: false, error: quota.reason, mode: 'quota_exceeded' };

  const ext = contentType.includes('wav') ? 'wav' : contentType.includes('mp4') ? 'mp4' : 'webm';
  const form = new FormData();
  form.append('model', 'whisper-1');
  form.append('file', new Blob([audioBlob], { type: contentType }), `voice.${ext}`);

  try {
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { ok: false, error: 'Transcription unavailable.', mode: 'error' };
    const data = await res.json();
    const text = sanitizeText(data?.text || '', 800);
    return text ? { ok: true, text, mode: 'openai_whisper' } : { ok: false, error: 'No speech detected.', mode: 'empty' };
  } catch {
    return { ok: false, error: 'Transcription unavailable.', mode: 'error' };
  }
}

export async function synthesizeSpeechCloudflare(db, env, tenantId, text) {
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return null;
  const clean = sanitizeText(text, 900);
  if (!clean) return null;
  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return null;

  const ttsModel = getEnv(env, 'OPENAI_TTS_MODEL') || 'gpt-4o-mini-tts';
  const voice = getEnv(env, 'OPENAI_TTS_VOICE') || 'alloy';

  try {
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: ttsModel, voice, input: clean, response_format: 'mp3' }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}
