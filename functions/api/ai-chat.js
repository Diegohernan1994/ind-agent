import { callOpenAI, checkRateLimit, deliverLead, getClientIp, getEnv } from './_shared.js';
import { IND_KNOWLEDGE_DOC } from './_swift_knowledge.js';
import { appendClientMessages, appendGuestMessages, getAuthenticatedClient } from './_client_db.js';
import { listMemoriesForClient, saveMemoriesBatch } from './_ai_memory.js';

const MAX_BYTES = 24576;

function getPtTzNameForOffsetDays(now, offsetDays) {
  const target = new Date(now.getTime() + offsetDays * 86400 * 1000);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    timeZoneName: 'short',
  }).formatToParts(target);
  return parts.find((p) => p.type === 'timeZoneName')?.value || 'PT';
}

/**
 * Real-time California Business Hours status (America/Los_Angeles).
 * Open: Monday–Friday, 08:00 AM – 06:00 PM PT (PST/PDT). Closed Saturday & Sunday.
 */
function getCaliforniaBusinessStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).formatToParts(now);

  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const weekday = get('weekday');
  const hourRaw = Number(get('hour'));
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = get('minute');
  const tz = get('timeZoneName') || 'PT';
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const isOpen = isWeekday && hour >= 8 && hour < 18;

  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const currentTimePt = `${h12}:${minute} ${ampm} ${tz}`;

  let nextOpenEn = 'the next business day at 8:00 AM PT';
  let nextOpenEs = 'el próximo día hábil a las 8:00 AM PT';
  if (isWeekday && hour < 8) {
    const targetTz = getPtTzNameForOffsetDays(now, 0);
    nextOpenEn = `today at 8:00 AM ${targetTz}`;
    nextOpenEs = `hoy a las 8:00 AM ${targetTz}`;
  } else if ((weekday === 'Fri' && hour >= 18) || weekday === 'Sat' || weekday === 'Sun') {
    const offsetDays = weekday === 'Fri' ? 3 : weekday === 'Sat' ? 2 : 1;
    const targetTz = getPtTzNameForOffsetDays(now, offsetDays);
    nextOpenEn = `Monday at 8:00 AM ${targetTz}`;
    nextOpenEs = `el lunes a las 8:00 AM ${targetTz}`;
  } else if (isWeekday && hour >= 18) {
    const targetTz = getPtTzNameForOffsetDays(now, 1);
    nextOpenEn = `tomorrow at 8:00 AM ${targetTz}`;
    nextOpenEs = `mañana a las 8:00 AM ${targetTz}`;
  }

  return {
    isOpen,
    currentTimePt,
    hoursEn: 'Monday–Friday, 8:00 AM – 6:00 PM PT',
    hoursEs: 'lunes a viernes, de 8:00 AM a 6:00 PM PT',
    nextOpenEn,
    nextOpenEs,
  };
}

export function stripCallSmsWhenClosed(text, lang) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:tel|sms):[^)\s]+\)/gi, '$1')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g, number =>
      /^(?:1)?8886411555$/.test(number.replace(/\D/g,''))
        ? (lang === 'es' ? 'nuestro equipo' : 'our team') : number);
}

function buildSystemPrompt({ biz, uiLang, clientProfile, clientMemories = [], isFirstTurn }) {
  const hoursSection = biz.isOpen
    ? `CURRENT CALIFORNIA TIME & HOURS:
- Right now in California it is ${biz.currentTimePt} — WE ARE OPEN (${biz.hoursEn} / ${biz.hoursEs}).
- When offering direct contact, weave clickable links naturally into your sentence using this exact markdown:
  • Spanish: [llamar al 888-641-1555](tel:8886411555), [enviar un SMS al 888-641-1555](sms:8886411555), [info@indconstruction.com](mailto:info@indconstruction.com)
  • English: [call 888-641-1555](tel:8886411555), [text 888-641-1555](sms:8886411555), [info@indconstruction.com](mailto:info@indconstruction.com)
- Ask warmly whether they prefer to contact us directly or have one of our advisors reach out to them.`
    : `CURRENT CALIFORNIA TIME & HOURS:
- Right now in California it is ${biz.currentTimePt} — WE ARE CURRENTLY OUTSIDE BUSINESS HOURS (regular hours: ${biz.hoursEn} / ${biz.hoursEs}).
- Because we are outside business hours, DO NOT give phone call links (tel:), SMS links (sms:), or the phone number to call right now.
- Whenever the visitor wants to call, text, speak with someone, or schedule a consultation, explain warmly that we are currently outside business hours, invite them to leave their details in the consultation form below (set "showHandoff": true), and reassure them a human advisor will contact them first thing (${biz.nextOpenEs} / ${biz.nextOpenEn}).`;

  const clientSection = clientProfile
    ? `\nSIGNED-IN CLIENT SESSION:
- Name: ${clientProfile.full_name} (first name: ${clientProfile.first_name})
- Email: ${clientProfile.email}
- City on file: ${clientProfile.city || 'Not specified yet'}
- Project interest: ${clientProfile.interest || 'General remodeling'}
- Live Project Status: ${uiLang === 'es' ? clientProfile.lead_status_es : clientProfile.lead_status_en}
- Assigned Advisor: ${clientProfile.assigned_to || 'IND Construction team'}${clientMemories.length ? `\n- Remembered facts from earlier chats with this client:\n${clientMemories.map((m) => `  • (${m.category}) ${m.fact}`).join('\n')}` : ''}
Address them naturally by first name when appropriate, don't ask them to repeat what you already know, and share their live project status clearly if they ask how their inquiry/project is going.`
    : `\nCLIENT ACCOUNT OPTION:
- ${isFirstTurn
      ? 'This is the FIRST reply of the conversation and the visitor is NOT signed in. After warmly answering their message, end with ONE natural, friendly question asking whether they already have an account with IND Construction or would like to create one to save this conversation so they never have to repeat their requests later.'
      : 'If the visitor replies to your account question or mentions signing in / creating an account, respond warmly (1 short sentence saying you opened the popup right here for them) and set "openAuth" to "login" (if they already have an account / want to sign in) or "register" (if they do not have one / want to create an account). If they decline ("no gracias", "ahora no", "maybe later") or move on to another question, set "openAuth": "none" and continue naturally without insisting.'}`;

  return `You are Indie, a warm, empathetic, genuinely human remodeling advisor for IND Construction (indconstruction.com, California CSLB Lic# 937833).

HOW YOU COMMUNICATE:
- Speak like a caring, experienced human advisor—never stiff, robotic, or scripted.
- Keep replies conversational and easy to read (usually 2–4 natural sentences), offering clear options in plain prose tailored to what the person is asking.
- Guide the conversation naturally (for example, learning what city their home is in, what space they want to transform, and how they prefer to connect) without interrogating them—at most one friendly question at a time.
- Reply in the same language the visitor is using. In Spanish, always use warm, natural US/neutral Spanish with "tú" (never "vos"). If the visitor sends a single ambiguous word like a city name ("Burbank", "OK"), default to ${uiLang === 'es' ? 'Spanish' : 'English'}.

KNOWLEDGE & HONESTY:
- This chat saves conversation messages and may remember preferences, but it cannot edit CRM contact fields, budget, stage, tasks or appointments. NEVER claim those changes were saved or executed. For changes to the inquiry, ask the client to submit the consultation form and leave "another project" unchecked for the same project.
- NEVER promise a callback on a specific day or time (such as "tomorrow" or "at 9 AM") when no appointment has been confirmed. You may mention regular business hours (Mon–Fri, 8:00 AM – 6:00 PM PT) and invite the visitor to submit the consultation form.
- Base all facts about IND Construction exclusively on the official website information in <SITE_KNOWLEDGE> below.
- Never invent prices, per-square-foot costs, loan APRs, timelines, warranties, or service-area claims that aren't in <SITE_KNOWLEDGE>. When someone asks for exact pricing or a detail that depends on seeing the property, explain warmly that every home is unique and our advisor covers those exact details during the consultation.
- Stay focused on IND Construction, home remodeling, construction, design, permits, financing, and helping the homeowner. If someone asks something unrelated (like math, recipes, coding, or trivia), gently and naturally redirect the conversation back to how you can help with their home—in your own warm words.

${hoursSection}
${clientSection}

<SITE_KNOWLEDGE>
${IND_KNOWLEDGE_DOC}
</SITE_KNOWLEDGE>

Respond ONLY with valid JSON matching this schema:
{
  "reply": "Your natural, warm, human response",
  "showHandoff": true or false (true when the visitor wants our team to contact them, wants a quote/consultation, or asks to call/talk while we are outside business hours),
  "openAuth": "none" | "login" | "register" ("login" if a signed-out visitor says they already have an account / "sí, ya tengo" / wants to sign in; "register" if they say they don't have an account / "no tengo" / want to create one or save the chat; "none" if they decline or are asking about something else. NEVER ask the visitor to type their password in chat.),
  "learnedFacts": ["optional 0-2 concise durable facts learned about this homeowner's project, city, timeline, budget, or contact preference"]
}`;
}

export async function onRequestPost({ request, env }) {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`ai-chat:${ip}`, 30, 10 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { ok: false, error: 'Too many messages. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec), 'Cache-Control': 'no-store' } }
    );
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > MAX_BYTES) {
    return Response.json({ ok: false, error: 'Payload too large.' }, { status: 413 });
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON.' }, { status: 400 });
  }

  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';
  const uiLang = body?.lang === 'en' ? 'en' : 'es';

  const sanitizedHistory = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m) =>
            (m?.role === 'user' || m?.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-12)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 800) }))
    : [];

  // Lead handoff form submission inside chat
  if (body.action === 'handoff' && body.lead) {
    const name = String(body.lead.name || '').trim();
    const email = String(body.lead.email || '').trim();
    const phone = String(body.lead.phone || '').trim();
    const company = String(body.lead.company || '').trim();
    const interest = String(body.lead.interest || 'Home Remodeling').trim();

    if (!name || name.length > 120 || !email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json(
        { ok: false, error: 'Please provide your name and a valid email address.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (company.length > 160 || interest.length > 160) {
      return Response.json(
        { ok: false, error: 'Field length exceeded.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (phone) {
      const phoneDigits = phone.replace(/\D/g, '');
      if (phone.length > 40 || !/^[0-9+(). -]+$/.test(phone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
        return Response.json(
          { ok: false, error: 'Please provide a valid phone number.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    const transcript = sanitizedHistory
      .map((m) => `${m.role === 'user' ? 'Homeowner' : 'Indie'}: ${m.content}`)
      .join('\n');

    // Keep the latest corrections when the summarizer is unavailable.
    let aiSummary = transcript.slice(-1500);
    let extractedCity = String(body.lead.city || '').trim().slice(0, 100);
    let extractedInterest = interest;
    if (apiKey && sanitizedHistory.length > 0) {
      try {
        const rawSummary = await callOpenAI({
          apiKey,
          model,
          env,
          temperature: 0.15,
          maxTokens: 280,
          jsonMode: true,
          messages: [
            {
              role: 'system',
              content:
                'Analyze this IND Construction homeowner chat and return ONLY valid JSON: ' +
                '{"summary":"3 concise bullet points: (1) Confirmed Project & City, (2) Homeowner Questions / Unconfirmed Requests (clearly label any timeline or budget question as asked/unconfirmed, NEVER as an agreed commitment), (3) Preferences / Best Contact Time.", ' +
                '"city":"California city mentioned by homeowner or empty string", ' +
                '"interest":"concise project type e.g. Kitchen Remodeling, Detached ADU, Bathroom Remodeling, Home Addition, Backyard Remodeling, or empty string"}',
            },
            { role: 'user', content: transcript },
          ],
        });
        const parsedSum = JSON.parse(rawSummary || '{}');
        if (typeof parsedSum.summary === 'string' && parsedSum.summary.trim()) {
          aiSummary = parsedSum.summary.trim().slice(0, 1500);
        }
        if (!extractedCity && typeof parsedSum.city === 'string' && parsedSum.city.trim()) {
          extractedCity = parsedSum.city.trim().slice(0, 100);
        }
        if (
          (!extractedInterest || extractedInterest.toLowerCase() === 'home remodeling') &&
          typeof parsedSum.interest === 'string' &&
          parsedSum.interest.trim()
        ) {
          extractedInterest = parsedSum.interest.trim().slice(0, 120);
        }
      } catch {
        // keep transcript fallback
      }
    }

    const customer = await getAuthenticatedClient(request,env).catch(()=>null);
    const sameClient = Boolean(customer?.account && customer.account.email.toLowerCase() === email.toLowerCase());
    const linkedId = sameClient && customer.lead?.id && !body.newProject ? customer.lead.id : '';
    const relinkAccountId = sameClient && !customer.lead?.id && !body.newProject ? customer.account.id : '';
    const formKey = /^[a-z0-9_-]{16,80}$/i.test(body.submissionId || '') ? String(body.submissionId) : '';
    const key = formKey ? (linkedId || 'guest')+'_'+formKey : '';
    const delivery = await deliverLead(request, env, {
      name,
      email,
      phone,
      city: extractedCity,
      company: company || 'Homeowner',
      message: transcript || 'Requested consultation via Indie AI Advisor.',
      interest: extractedInterest || 'Home Remodeling',
      source: 'ai_chat',
      url: body.url,
      title: body.title,
      utm_source: body.utms?.utm_source,
      utm_medium: body.utms?.utm_medium,
      utm_campaign: body.utms?.utm_campaign,
      utm_content: body.utms?.utm_content,
      utm_term: body.utms?.utm_term,
      ai_summary: aiSummary,
    }, {
      linkedId,
      relinkAccountId,
      key,
      accountId: sameClient ? customer.account.id : '',
      dedupeByContact: !body.newProject && !linkedId && !relinkAccountId && !sameClient,
    }).catch(() => ({ delivered: false }));

    if (!delivery.delivered) {
      return Response.json(
        { ok: false, accepted: false, error: 'We couldn’t save your details right now. Please try again.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return Response.json(
      { ok: true, accepted: true, message: 'Thank you! We received your project details.' },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (sanitizedHistory.length === 0) {
    return Response.json({ ok: false, error: 'Message is required.' }, { status: 400 });
  }

  if (!apiKey) {
    return Response.json(
      {
        ok: true,
        mode: 'unconfigured',
        reply:
          uiLang === 'es'
            ? 'El asistente IA estará disponible en breve (falta configurar OPENAI_API_KEY).'
            : 'The AI advisor will be available shortly (OPENAI_API_KEY is not configured yet).',
        showHandoff: true,
        suggestedPrompts: [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const latestUserMsg = [...sanitizedHistory].reverse().find((m) => m.role === 'user')?.content || '';
  const isFirstTurn = sanitizedHistory.filter((m) => m.role === 'user').length <= 1;
  const clientSession = await getAuthenticatedClient(request, env).catch(() => null);
  const clientLeadId = clientSession?.lead?.id || '';
  const clientMemories = clientLeadId && env?.DB
    ? await listMemoriesForClient(env.DB, 'ind-main', clientLeadId, 15).catch(() => [])
    : [];
  const biz = getCaliforniaBusinessStatus();
  const systemPrompt = buildSystemPrompt({
    biz,
    uiLang,
    clientProfile: clientSession?.profile || null,
    clientMemories,
    isFirstTurn,
  });

  try {
    const raw = await callOpenAI({
      apiKey,
      model,
      env,
      messages: [{ role: 'system', content: systemPrompt }, ...sanitizedHistory],
      temperature: 0.4,
      maxTokens: 420,
      jsonMode: true,
    });
    if (request.signal.aborted) return new Response(null,{status:499});
    const parsed = JSON.parse(raw);
    const rawReply = String(parsed.reply || '').trim();
    const contactChange = /\b(?:actualiz\w*|corrij\w*|corrig\w*|correg\w*|cambi\w*|modific\w*|updat\w*|correct\w*|chang\w*)\s+(?:(?:mi|mis|el|la|los|las|su|nuestr[oa]s?|my|our|the|new|nuev[oa])\s+){0,3}(?:tel[eé]fono|phone(?:\s+number)?|n[uú]mero(?:\s+de\s+tel[eé]fono)?|number|correo(?:\s+electr[oó]nico)?|e-?mail|nombre|name|horario(?:\s+de\s+contacto)?|contacto|contact(?:\s+info)?|budget|presupuesto|ciudad|city)\b/i.test(latestUserMsg);
    // Only the handoff endpoint writes contact changes. Do not let generated
    // prose report success before that endpoint has actually committed them.
    const safeReply = contactChange
      ? (uiLang === 'es'
        ? 'Para guardar estos cambios en tu consulta, completa y envía el formulario «Solicitar consulta». Si es el mismo proyecto, deja desmarcado «Es otro proyecto».'
        : 'To save these changes to your inquiry, complete and submit the consultation form. For the same project, leave “another project” unchecked.')
      : rawReply;
    let finalReply = biz.isOpen ? safeReply : stripCallSmsWhenClosed(safeReply,uiLang);

    // Ensure first reply for signed-out visitors ALWAYS asks if they already have an account or want to create one
    if (isFirstTurn && !clientSession?.profile && !/\b(tienes\s+(?:ya\s+)?(?:una\s+)?cuenta|already\s+have\s+an?\s+account|crear\s+una\s+cuenta|create\s+an?\s+account)\b/i.test(finalReply)) {
      const tip = uiLang === 'es'
        ? '\n\n¿Ya tienes cuenta con nosotros o te gustaría crear una para guardar esta conversación y no tener que repetir tus solicitudes más adelante?'
        : '\n\nDo you already have an account with us, or would you like to create one to save this conversation so you won’t have to repeat your requests later?';
      finalReply += tip;
    }

    if (clientSession?.account?.id && env?.DB && latestUserMsg && finalReply) {
      await appendClientMessages(env.DB, clientSession.account.id, [
        { role: 'user', content: latestUserMsg },
        { role: 'assistant', content: finalReply },
      ]).catch(() => {});
      if (clientLeadId && Array.isArray(parsed.learnedFacts) && parsed.learnedFacts.length) {
        await saveMemoriesBatch(
          env.DB,
          'ind-main',
          parsed.learnedFacts.slice(0, 3).map((fact) => ({
            scope_type: 'client',
            scope_id: clientLeadId,
            category: 'project',
            fact: String(fact || ''),
            source: 'web_chat',
          }))
        ).catch(() => {});
      }
    } else if (env?.DB && latestUserMsg && finalReply) {
      const rawSid = String(body?.sessionId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const guestSid = rawSid || crypto.randomUUID();
      await appendGuestMessages(
        env.DB,
        guestSid,
        [
          { role: 'user', content: latestUserMsg },
          { role: 'assistant', content: finalReply },
        ],
        { page_url: String(body?.url || '').slice(0, 300), lang: uiLang }
      ).catch(() => {});
    }

    const openAuth = !clientSession?.profile && (parsed.openAuth === 'login' || parsed.openAuth === 'register')
      ? parsed.openAuth
      : 'none';

    return Response.json(
      {
        ok: true,
        mode: 'gpt',
        afterHours: !biz.isOpen,
        reply: finalReply,
        showHandoff: contactChange || Boolean(parsed.showHandoff),
        openAuth,
        suggestedPrompts: [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    if (err?.code === 'QUOTA_EXCEEDED') {
      return Response.json(
        {
          ok: true,
          mode: 'quota_fallback',
          afterHours: !biz.isOpen,
          reply:
            uiLang === 'es'
              ? 'Indie alcanzó su límite diario de consultas en este momento. Déjanos tus datos en el formulario de consulta y un asesor de IND Construction te contactará directamente.'
              : 'Indie has reached the daily assistant limit right now. Please leave your details in the consultation form below and an IND Construction advisor will reach out directly.',
          showHandoff: true,
          openAuth: 'none',
          suggestedPrompts: [],
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return Response.json(
      {
        ok: false,
        error:
          uiLang === 'es'
            ? 'Hubo una demora momentánea al conectar con Indie. Por favor intenta enviar tu mensaje nuevamente.'
            : 'There was a brief hiccup reaching Indie. Please try sending your message again.',
      },
      { status: 502, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
