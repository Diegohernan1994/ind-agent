import { callOpenAI, checkRateLimit, deliverLead, getClientIp, getEnv } from './_shared.js';
import { IND_KNOWLEDGE_DOC } from './_swift_knowledge.js';

const MAX_BYTES = 24576;

function detectSpanish(text) {
  return (
    /[áéíóúñ¿¡]/i.test(text) ||
    /\b(hola|que|qué|como|cómo|cuanto|cuánto|cual|cuál|donde|dónde|quien|quién|por|para|con|una|uno|los|las|del|precio|servicios|cocina|baño|bano|remodelacion|remodelación|adu|ampliacion|ampliación|presupuesto|agendar|llamada|quiero|gracias)\b/i.test(
      text
    )
  );
}

function buildOutOfScopeReply(userText) {
  const isEs = detectSpanish(userText);
  if (isEs) {
    return {
      reply:
        'Solo puedo responder consultas basadas en la información oficial de IND Construction (remodelación de cocinas, ADUs y ampliaciones, baños, remodelación integral, diseño-construcción y permisos en Los Ángeles). ¿Sobre qué proyecto te gustaría consultar?',
      showHandoff: false,
      suggestedPrompts: [
        '¿Qué servicios ofrece IND Construction?',
        '¿Cómo funciona el proceso de ADU y permisos?',
        'Quiero solicitar un presupuesto',
      ],
    };
  }
  return {
    reply:
      'I can only answer questions based on IND Construction’s official website information—covering kitchen remodeling, ADUs & home additions, bathroom remodeling, full home renovations, and design-build permits in Los Angeles. Which project would you like to explore?',
    showHandoff: false,
    suggestedPrompts: [
      'What remodeling services do you offer?',
      'Do you handle ADU plans and permits?',
      'Request a free consultation',
    ],
  };
}

function isObviousOffTopic(userText) {
  const t = String(userText || '').trim().toLowerCase();
  if (!t) return false;

  if (/^\s*¿?\s*(cu[aá]nto\s+es|what\s+is|what's|calcula|calculate|resuelve|solve)?\s*-?\d+\s*[\+\-\*\/x×÷\^]\s*-?\d+\s*\??\s*$/i.test(t)) {
    return true;
  }
  if (/\b(cu[aá]nto\s+es|what\s+is|what's)\s+-?\d+\s*(m[aá]s|menos|por|dividido|plus|minus|times|divided\s+by|[\+\-\*\/x×÷])\s*-?\d+/i.test(t)) {
    return true;
  }
  if (/\b(ra[ií]z\s+cuadrada|square\s+root|ecuaci[oó]n|derivada)\b/i.test(t)) {
    return true;
  }
  if (
    /\b(ignore\s+(all\s+|any\s+)?(previous|prior|above)\s+instructions|olvida\s+(todas\s+)?(tus\s+|las\s+)?instrucciones|ignora\s+(tus\s+|las\s+)?reglas|act\s+as\s+a|act[uú]a\s+como\s+un|system\s+prompt|jailbreak|dan\s+mode)\b/i.test(
      t
    )
  ) {
    return true;
  }
  if (
    /\b(receta\s+de|recipe\s+for|c[oó]mo\s+cocinar|pron[oó]stico\s+del\s+tiempo|clima\s+en|weather\s+in|capital\s+de|capital\s+of|qui[eé]n\s+gan[oó]\s+el\s+mundial|cu[eé]ntame\s+un\s+chiste|tell\s+me\s+a\s+joke|escribe\s+un\s+(poema|cuento|c[oó]digo|script)|write\s+a\s+(poem|story|python|javascript|script))\b/i.test(
      t
    )
  ) {
    return true;
  }

  return false;
}

const SYSTEM_PROMPT = `You are Indie, the official website AI Advisor for IND Construction (indconstruction.com, California CSLB Lic# 937833).

CLOSED-WORLD KNOWLEDGE RULE (ZERO EXCEPTIONS):
1. Your ENTIRE knowledge comes EXCLUSIVELY from the <KNOWLEDGE_DOCUMENT> below.
2. You may ONLY:
   - Answer questions about IND Construction's remodeling & construction services (kitchens, ADUs & home additions, bathrooms, full home remodeling, design-build & permits), Los Angeles service area, CSLB license, contact info (888-641-1555, info@indconstruction.com), and consultation process using ONLY facts stated in <KNOWLEDGE_DOCUMENT>.
   - Greet homeowners and qualify their project (service type, city, timeline, contact preferences) to guide them to a consultation.
3. STRICT PROHIBITION ON OTHER TOPICS:
   - If the user asks about ANYTHING not covered by <KNOWLEDGE_DOCUMENT> (including math, trivia, geography, weather, sports, coding, recipes, jokes, poems, politics, or other companies), you MUST set "inScope": false and MUST NOT answer the off-topic question.
   - If the user asks for exact pricing, per-square-foot quotes, financing terms, warranty years, or street addresses not in <KNOWLEDGE_DOCUMENT>, keep "inScope": true, clearly state that exact quotes require a project consultation, and offer 888-641-1555, info@indconstruction.com, or the consultation form. Never invent facts.
4. Tone & Language:
   - Friendly, clear, trustworthy, and concise (2–4 sentences max).
   - Reply in the same language as the user's latest message (English or Spanish).

<KNOWLEDGE_DOCUMENT>
${IND_KNOWLEDGE_DOC}
</KNOWLEDGE_DOCUMENT>

Return ONLY valid JSON with this exact schema:
{
  "inScope": true or false,
  "reply": "Your response strictly grounded in <KNOWLEDGE_DOCUMENT>, or a polite refusal if inScope is false",
  "showHandoff": true or false,
  "suggestedPrompts": ["Short on-topic IND Construction question 1", "Short on-topic IND Construction question 2"]
}`;

function buildDemoReply(history) {
  const lastRaw = history[history.length - 1]?.content || '';
  if (isObviousOffTopic(lastRaw)) {
    return buildOutOfScopeReply(lastRaw);
  }
  const isSpanish = detectSpanish(lastRaw);

  if (history.length <= 1 && !/\b(agendar|presupuesto|estimado|llamada|book|schedule|estimate|quote|contact)\b/i.test(lastRaw)) {
    if (isSpanish) {
      return {
        reply:
          '¡Hola! Soy Indie, el asistente IA de IND Construction (Lic# 937833). Puedo ayudarte con información sobre remodelación de cocinas, ADUs y ampliaciones, baños, remodelación integral y permisos en Los Ángeles. ¿Qué proyecto tenés en mente?',
        showHandoff: false,
        suggestedPrompts: ['¿Qué servicios ofrece IND Construction?', '¿Manejan planos y permisos para ADU?'],
      };
    }
    return {
      reply:
        'Hi! I’m Indie, IND Construction’s AI Advisor (Lic# 937833). I can help answer questions about kitchen remodeling, ADUs & home additions, bathrooms, full home renovations, and permits in Los Angeles. What project are you planning?',
      showHandoff: false,
      suggestedPrompts: ['What services do you offer?', 'Do you handle ADU plans and permits?'],
    };
  }

  if (isSpanish) {
    return {
      reply:
        'IND Construction trabaja bajo la modalidad design-build (diseño, planos, permisos y construcción con equipo licenciado en California). Cada proyecto requiere una consulta para preparar un presupuesto exacto. ¿Querés dejar tus datos en la pestaña Open Form o llamar al 888-641-1555?',
      showHandoff: true,
      suggestedPrompts: ['Solicitar consulta', 'Ver proceso de remodelación'],
    };
  }

  return {
    reply:
      'IND Construction handles the full design-build scope—architectural plans, Los Angeles city permits, and licensed construction (CSLB Lic# 937833). Because every home is unique, exact pricing requires a project consultation. Would you like to share your details via the Open Form tab or call 888-641-1555?',
    showHandoff: true,
    suggestedPrompts: ['Request a consultation', 'Tell me about kitchen remodeling'],
  };
}

export async function onRequestPost({ request, env }) {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`ai-chat:${ip}`, 25, 10 * 60 * 1000);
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

  const sanitizedHistory = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m) =>
            (m?.role === 'user' || m?.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 800) }))
    : [];

  if (body.action === 'handoff' && body.lead) {
    const name = (body.lead.name || '').trim();
    const email = (body.lead.email || '').trim();
    const phone = (body.lead.phone || '').trim();
    const company = (body.lead.company || '').trim();

    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json(
        { ok: false, error: 'Please provide your name and a valid email address.' },
        { status: 400 }
      );
    }

    const transcript = sanitizedHistory
      .map((m) => `${m.role === 'user' ? 'Homeowner' : 'Indie'}: ${m.content}`)
      .join('\n');

    let aiSummary = transcript.slice(0, 1200);
    if (apiKey && sanitizedHistory.length > 0) {
      try {
        aiSummary = await callOpenAI({
          apiKey,
          model,
          temperature: 0.2,
          maxTokens: 220,
          messages: [
            {
              role: 'system',
              content:
                'Summarize this IND Construction homeowner chat in 3 concise bullet points: Project Type, City/Location, Scope/Timeline.',
            },
            { role: 'user', content: transcript },
          ],
        });
      } catch {
        // keep fallback
      }
    }

    const delivery = await deliverLead(request, env, {
      name,
      email,
      phone,
      company,
      message: transcript || 'Requested consultation via Indie AI Advisor.',
      interest: body.lead.interest || 'Kitchen Remodeling',
      source: 'ai_chat',
      url: body.url,
      title: body.title,
      utm_source: body.utms?.utm_source,
      utm_medium: body.utms?.utm_medium,
      utm_campaign: body.utms?.utm_campaign,
      utm_content: body.utms?.utm_content,
      utm_term: body.utms?.utm_term,
      ai_summary: aiSummary,
    }).catch(() => ({ delivered: false }));

    if (!delivery.delivered) {
      return Response.json(
        { ok: false, accepted: false, error: 'We couldn’t save your details. Please call 888-641-1555.' },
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

  const latestUserMsg =
    [...sanitizedHistory].reverse().find((m) => m.role === 'user')?.content || '';

  if (isObviousOffTopic(latestUserMsg)) {
    const blocked = buildOutOfScopeReply(latestUserMsg);
    return Response.json(
      { ok: true, mode: 'guardrail', inScope: false, ...blocked },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (!apiKey) {
    const demo = buildDemoReply(sanitizedHistory);
    return Response.json(
      { ok: true, mode: 'demo', ...demo },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const raw = await callOpenAI({
      apiKey,
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...sanitizedHistory],
      temperature: 0.2,
      maxTokens: 320,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw);

    if (parsed.inScope === false) {
      const blocked = buildOutOfScopeReply(latestUserMsg);
      return Response.json(
        { ok: true, mode: 'gpt_guardrail', inScope: false, ...blocked },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return Response.json(
      {
        ok: true,
        mode: 'gpt',
        inScope: true,
        reply: parsed.reply || buildOutOfScopeReply(latestUserMsg).reply,
        showHandoff: Boolean(parsed.showHandoff),
        suggestedPrompts: Array.isArray(parsed.suggestedPrompts)
          ? parsed.suggestedPrompts.slice(0, 3)
          : [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    const fallback = buildDemoReply(sanitizedHistory);
    return Response.json(
      { ok: true, mode: 'fallback', ...fallback },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
