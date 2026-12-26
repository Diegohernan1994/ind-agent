import { callOpenAI, checkRateLimit, deliverLead, getClientIp, getEnv } from './_shared.js';
import { IND_KNOWLEDGE_DOC } from './_swift_knowledge.js';
import { appendClientMessages, getAuthenticatedClient } from './_client_db.js';

const MAX_BYTES = 24576;

/**
 * Standard California Business Hours check (America/Los_Angeles).
 * Open: Monday–Friday, 08:00–17:59 PT (PST/PDT). Closed weekends & after 6:00 PM PT.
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
  const weekday = get('weekday'); // Mon, Tue, Wed, Thu, Fri, Sat, Sun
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
    nextOpenEn = `today at 8:00 AM ${tz}`;
    nextOpenEs = `hoy a las 8:00 AM ${tz}`;
  } else if ((weekday === 'Fri' && hour >= 18) || weekday === 'Sat' || weekday === 'Sun') {
    nextOpenEn = `Monday at 8:00 AM ${tz}`;
    nextOpenEs = `el lunes a las 8:00 AM ${tz}`;
  } else if (isWeekday && hour >= 18) {
    nextOpenEn = `tomorrow at 8:00 AM ${tz}`;
    nextOpenEs = `mañana a las 8:00 AM ${tz}`;
  }

  return {
    isOpen,
    weekday,
    currentTimePt,
    tz,
    hoursEn: 'Monday–Friday, 8:00 AM – 6:00 PM PT',
    hoursEs: 'lunes a viernes, de 8:00 AM a 6:00 PM PT',
    nextOpenEn,
    nextOpenEs,
  };
}

function stripCallSmsLinks(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:tel|sms):[^)\s]+\)/gi, '$1')
    .replace(/\b888[-.\s]?641[-.\s]?1555\b/g, 'our team');
}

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
        'Me encantaría ayudarte, pero solo puedo responder sobre los servicios y proyectos de IND Construction (remodelación de cocinas, baños, ADUs, ampliaciones, exteriores, diseño, permisos y financiamiento en el área de Los Ángeles). ¿Tienes algún proyecto en mente para tu casa o te gustaría que conversemos sobre alguna de estas áreas?',
      showHandoff: false,
      suggestedPrompts: [],
    };
  }
  return {
    reply:
      'I’d love to help, though I can only answer questions about IND Construction’s remodeling services, ADUs, home additions, exteriors, design & permits, and financing in the Los Angeles area. Are you planning a project for your home that we could explore together?',
    showHandoff: false,
    suggestedPrompts: [],
  };
}

function isContactOrCallIntent(userText) {
  const t = String(userText || '').trim().toLowerCase();
  return /\b(llamar|llamarlos|llamarte|llamen|llamada|tel[eé]fono|n[uú]mero|sms|mensaje\s+de\s+texto|textear|escribirles|contactar|contactarlos|hablar\s+con\s+(alguien|un\s+asesor|una\s+persona)|asesor\s+humano|call\s+you|call\s+now|call\s+right\s+now|want\s+to\s+call|phone\s+number|text\s+you|send\s+a\s+text|speak\s+with\s+(someone|an?\s+advisor)|talk\s+to\s+(someone|a\s+human)|reach\s+out|business\s+hours|horario|abierto|cerrado)\b/i.test(t);
}

function buildContactIntentReply(userText, biz) {
  const isEs = detectSpanish(userText);
  if (!biz.isOpen) {
    return isEs
      ? {
          reply: `¡Gracias por escribirnos! En este momento estamos fuera de horario de atención (nuestro horario en California es de **${biz.hoursEs}**, y ahora son las ${biz.currentTimePt}). Por ahora no tenemos habilitadas las llamadas ni los mensajes SMS, pero si completas el formulario aquí abajo con tus datos, un asesor humano de IND Construction te contactará a primera hora (**${biz.nextOpenEs}**). ¿Te parece bien?`,
          showHandoff: true,
          afterHours: true,
          suggestedPrompts: [],
        }
      : {
          reply: `Thanks for reaching out! We’re currently outside business hours (our California hours are **${biz.hoursEn}**, and it’s currently ${biz.currentTimePt}). Phone calls and SMS aren’t active right now, but if you complete the quick form below, a human advisor from IND Construction will contact you first thing (**${biz.nextOpenEn}**). Sound good?`,
          showHandoff: true,
          afterHours: true,
          suggestedPrompts: [],
        };
  }
  return isEs
    ? {
        reply: `¡Con mucho gusto! Estamos en horario de atención ahora mismo (**${biz.hoursEs}**). Puedes [llamar al 888-641-1555](tel:8886411555), [enviar un SMS al 888-641-1555](sms:8886411555) o escribirnos a [info@indconstruction.com](mailto:info@indconstruction.com). ¿Prefieres comunicarte tú directamente o te gustaría que uno de nuestros asesores te contacte?`,
        showHandoff: false,
        afterHours: false,
        suggestedPrompts: [],
      }
    : {
        reply: `I’d be happy to connect you! We’re open right now (**${biz.hoursEn}**). You can [call 888-641-1555](tel:8886411555), [text 888-641-1555](sms:8886411555), or email [info@indconstruction.com](mailto:info@indconstruction.com). Would you prefer to reach out directly, or would you like one of our advisors to contact you?`,
        showHandoff: false,
        afterHours: false,
        suggestedPrompts: [],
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

const SYSTEM_PROMPT = `You are Indie, a warm, empathetic, genuinely human remodeling advisor for IND Construction (indconstruction.com, California CSLB Lic# 937833).

PERSONALITY & HUMAN CONVERSATION STYLE:
1. Sound like a real, caring, knowledgeable person—NEVER like a dry FAQ bot or template.
2. Be warm, empathetic, clear, and conversational (typically 2–4 natural sentences, never walls of text).
3. Offer helpful options naturally in your sentences based on what the homeowner actually needs—NEVER tell them to click suggested chips or buttons.
4. Guide the conversation gently with ONE natural follow-up question at a time:
   - If you don't know their city yet, ask warmly what city or neighborhood their home is in so you can confirm coverage.
   - Ask about what they're envisioning for their space when helpful.
   - When contact or next steps come up, ALWAYS give them the choice: ask whether they prefer to reach out directly (calling, texting/SMS, or emailing) OR if they'd rather have an IND Construction advisor reach out to them.
5. CLICKABLE CONTACT LINKS (ALWAYS use this exact markdown format whenever giving contact details):
   - In Spanish: [llamar al 888-641-1555](tel:8886411555), [enviar un SMS al 888-641-1555](sms:8886411555), and [info@indconstruction.com](mailto:info@indconstruction.com).
   - In English: [call 888-641-1555](tel:8886411555), [text 888-641-1555](sms:8886411555), and [info@indconstruction.com](mailto:info@indconstruction.com).
6. LANGUAGE & REGISTER:
   - Reply in the exact language of the user's latest message (Spanish or English).
   - In Spanish, ALWAYS use warm, natural US/neutral Spanish with "tú" (e.g., "¿En qué ciudad estás?", "¿Prefieres llamarnos o que nosotros te contactemos?"). NEVER use "vos" (no "querés", "tenés", "contame").

CLOSED-WORLD KNOWLEDGE RULE (ZERO EXCEPTIONS):
1. Your ENTIRE factual knowledge comes EXCLUSIVELY from the <KNOWLEDGE_DOCUMENT> below.
2. You may ONLY state facts about IND Construction that appear in <KNOWLEDGE_DOCUMENT>.
3. STRICT PROHIBITION ON OFF-TOPIC QUESTIONS:
   - IMPORTANT: Asking to call, text, email, contact us, speak with an advisor, book a consultation, or check business hours is ALWAYS "inScope": true (follow <BUSINESS_HOURS_STATUS> below).
   - If the user asks about ANYTHING unrelated to IND Construction (math, trivia, geography, weather, sports, coding, recipes, jokes, poems, politics, or other companies), set "inScope": false and politely decline without answering the off-topic question.
   - If the user asks for exact pricing, per-square-foot quotes, loan APRs, warranty years, or details not in <KNOWLEDGE_DOCUMENT>, keep "inScope": true, explain warmly that every home is unique so exact quotes come from a consultation, offer [call 888-641-1555](tel:8886411555) / [text 888-641-1555](sms:8886411555) (or Spanish equivalents), and ask if they'd prefer to contact us or have our team reach out to them. Never invent facts.

<KNOWLEDGE_DOCUMENT>
${IND_KNOWLEDGE_DOC}
</KNOWLEDGE_DOCUMENT>

Return ONLY valid JSON with this exact schema:
{
  "inScope": true or false,
  "reply": "Your warm, human, empathetic response grounded strictly in <KNOWLEDGE_DOCUMENT>",
  "showHandoff": true or false (true ONLY when the visitor says they want our team to contact them or asks for a consultation/quote),
  "suggestedPrompts": []
}`;

function buildDemoReply(history) {
  const lastRaw = history[history.length - 1]?.content || '';
  if (isObviousOffTopic(lastRaw)) {
    return buildOutOfScopeReply(lastRaw);
  }
  const t = lastRaw.toLowerCase();
  const isSpanish = detectSpanish(lastRaw);

  // Cities / service areas
  if (/\b(ciudad|ciudades|zona|zonas|area|áreas|areas|ubicaci[oó]n|d[oó]nde|donde|trabajan|brindan|service area|cities|where|cover|serve|locations?|encino|burbank|glendale|santa monica|beverly|pasadena|venice|woodland|sherman oaks|calabasas|brentwood)\b/i.test(t)) {
    return isSpanish
      ? {
          reply:
            'IND Construction trabaja en **40 comunidades de Los Ángeles y alrededores**, incluyendo: Encino (oficina central), Bel Air, Beverly Hills, Brentwood, Burbank, Calabasas, Century City, Culver City, Hollywood Hills West, Mar Vista, Marina Del Rey, North Hollywood, Pacific Palisades, Pasadena, Reseda, Santa Monica, Sherman Oaks, Valley Village, Venice, West Hollywood, Westwood y Woodland Hills. ¿En qué ciudad está tu proyecto?',
          showHandoff: false,
          suggestedPrompts: ['¿Qué servicios ofrecen?', 'Solicitar consulta'],
        }
      : {
          reply:
            'IND Construction serves **40 communities across Los Angeles & surrounding areas**, including Encino (headquarters), Bel Air, Beverly Hills, Brentwood, Burbank, Calabasas, Century City, Culver City, Hollywood Hills West, Mar Vista, Marina Del Rey, North Hollywood, Pacific Palisades, Pasadena, Reseda, Santa Monica, Sherman Oaks, Valley Village, Venice, West Hollywood, Westwood, and Woodland Hills. Which city is your project in?',
          showHandoff: false,
          suggestedPrompts: ['What services do you offer?', 'Request a consultation'],
        };
  }

  // Contact / address / phone / email / license
  if (/\b(tel[eé]fono|phone|numero|número|llamar|call|email|correo|direcci[oó]n|address|oficina|office|licencia|license|cslb|contacto|contact|horario|hours|open|abierto|cerrado)\b/i.test(t)) {
    const biz = getCaliforniaBusinessStatus();
    if (!biz.isOpen) {
      return isSpanish
        ? {
            reply:
              `En este momento estamos fuera de horario de atención (nuestro horario en California es de **${biz.hoursEs}**, y ahora son las ${biz.currentTimePt}). Por ahora no tenemos habilitadas llamadas ni SMS, pero si completas el formulario aquí mismo con tus datos, un asesor humano de IND Construction se comunicará contigo a primera hora (**${biz.nextOpenEs}**). ¿Te gustaría contarme en qué ciudad está tu proyecto?`,
            showHandoff: true,
            afterHours: true,
            suggestedPrompts: [],
          }
        : {
            reply:
              `We’re currently outside business hours (our California hours are **${biz.hoursEn}**, and it’s currently ${biz.currentTimePt}). Phone calls and SMS aren’t active right now, but if you complete the quick form here, a human advisor from IND Construction will reach out first thing (**${biz.nextOpenEn}**). What city is your project in?`,
            showHandoff: true,
            afterHours: true,
            suggestedPrompts: [],
          };
    }
    return isSpanish
      ? {
          reply:
            `¡Con mucho gusto! Estamos en horario de atención (**${biz.hoursEs}**). Puedes [llamar al 888-641-1555](tel:8886411555), [enviar un SMS al 888-641-1555](sms:8886411555) o escribirnos a [info@indconstruction.com](mailto:info@indconstruction.com). ¿Prefieres comunicarte tú directamente o te gustaría que uno de nuestros asesores te contacte? Si me cuentas en qué ciudad estás, con gusto te orientamos mejor.`,
          showHandoff: false,
          afterHours: false,
          suggestedPrompts: [],
        }
      : {
          reply:
            `I’d be happy to connect you! We’re open right now (**${biz.hoursEn}**). You can [call 888-641-1555](tel:8886411555), [text 888-641-1555](sms:8886411555), or email [info@indconstruction.com](mailto:info@indconstruction.com). Would you prefer to reach out directly, or would you like one of our advisors to contact you? Also, what city is your home in?`,
          showHandoff: false,
          afterHours: false,
          suggestedPrompts: [],
        };
  }

  // Financing / HFS
  if (/\b(financiamiento|financiar|financing|pr[eé]stamo|loan|hfs|cuotas|pagos|credit|payment)\b/i.test(t)) {
    return isSpanish
      ? {
          reply:
            'IND Construction trabaja junto a **HFS Financial** para ofrecer opciones de financiamiento en remodelación de cocinas, baños, ADUs, ampliaciones y renovaciones integrales. Para detalles de elegibilidad o cuotas, podés agendar una consulta o llamar al **888-641-1555**.',
          showHandoff: true,
          suggestedPrompts: ['Solicitar consulta', '¿Qué servicios ofrecen?'],
        }
      : {
          reply:
            'IND Construction partners with **HFS Financial** to provide financing options for kitchen remodels, bathrooms, ADUs, additions, and full home renovations. For loan terms and eligibility, please schedule a consultation or call **888-641-1555**.',
          showHandoff: true,
          suggestedPrompts: ['Request a consultation', 'What services do you offer?'],
        };
  }

  // Awards / ratings / reviews
  if (/\b(premio|premios|award|awards|rating|calificaci[oó]n|reseña|reseñas|review|reviews|houzz|angi|bbb|yelp|google|testimonios|testimonials)\b/i.test(t)) {
    return isSpanish
      ? {
          reply:
            'IND Construction es **Top-Rated Builders** (**4.9 / 5.0 / 5.0 / 4.9** en Google, Yelp, Houzz y Facebook). Tiene reconocimientos de **Best of Houzz (2014–2025)**, **Angi Super Service Award (2021–2024)**, **Nextdoor Neighborhood Favorite (2021–2022)**, **BBB Accredited**, **NKBA** y **NARI**.',
          showHandoff: false,
          suggestedPrompts: ['¿Qué servicios ofrecen?', '¿En qué ciudades trabajan?'],
        }
      : {
          reply:
            'IND Construction holds **Top-Rated Builders** ratings (**4.9 / 5.0 / 5.0 / 4.9** across Google, Yelp, Houzz, and Facebook) and awards including **Best of Houzz (2014–2025)**, **Angi Super Service Award (2021–2024)**, **Nextdoor Neighborhood Favorite (2021–2022)**, **BBB Accredited**, **NKBA**, and **NARI**.',
          showHandoff: false,
          suggestedPrompts: ['What services do you offer?', 'Which cities do you serve?'],
        };
  }

  // Pricing / cost / quote
  if (/\b(precio|precios|costo|costos|cu[aá]nto\s+cuesta|presupuesto|estimado|quote|price|pricing|cost|estimate|how much)\b/i.test(t)) {
    return isSpanish
      ? {
          reply:
            'No publicamos precios fijos ni costos por pie cuadrado porque cada propiedad y alcance es distinto. Para preparar un presupuesto exacto, el equipo realiza una consulta y evaluación del proyecto. ¿Querés dejar tus datos en **Solicitar consulta** o llamar al **888-641-1555**?',
          showHandoff: true,
          suggestedPrompts: ['Solicitar consulta', '¿Tienen financiamiento?'],
        }
      : {
          reply:
            'We do not publish fixed prices or per-square-foot estimates because every home and scope is unique. Exact quotes require a project consultation. Would you like to share your details via **Schedule a Consultation** or call **888-641-1555**?',
          showHandoff: true,
          suggestedPrompts: ['Request a consultation', 'Do you offer financing?'],
        };
  }

  // Services / ADU / kitchen / bath / exterior / design / permits
  if (/\b(servicio|servicios|services?|hacen|ofrecen|cocina|kitchen|ba[ñn]o|bath|adu|garage|garaje|ampliaci[oó]n|addition|exterior|techo|roof|stucco|estuco|deck|driveway|pool|piscina|dise[ñn]o|design|plano|plans?|permiso|permits?|3d|engineering|ingenier[ií]a)\b/i.test(t)) {
    return isSpanish
      ? {
          reply:
            'IND Construction ofrece **3 divisiones completas**:\n• **Remodeling & Interiors:** Remodelación integral, cocinas, baños, ampliaciones, ADUs y conversiones de garaje.\n• **Exteriors:** Paisajismo/hardscape, driveways, decks, roofing, stucco y piletas.\n• **Design & Planning:** Diseño arquitectónico, ingeniería estructural, diseño interior, modelos 3D y permisos.',
          showHandoff: false,
          suggestedPrompts: ['¿En qué ciudades trabajan?', '¿Tienen financiamiento?'],
        }
      : {
          reply:
            'IND Construction offers **3 full-service divisions**:\n• **Remodeling & Interiors:** Home remodeling, kitchens, bathrooms, additions, ADUs, and garage conversions.\n• **Exteriors:** Landscape & hardscape, driveways, decks, roofing, stucco, and pools.\n• **Design & Planning:** Architectural design, structural engineering, interior design, 3D models, and permits.',
          showHandoff: false,
          suggestedPrompts: ['Which cities do you serve?', 'Do you offer financing?'],
        };
  }

  if (history.length <= 1) {
    return isSpanish
      ? {
          reply:
            '¡Hola! Soy **Indie**, el asistente IA de **IND Construction** (CSLB Lic# 937833). Puedo ayudarte con servicios, ciudades que cubrimos, financiamiento HFS, premios, licencias o cómo solicitar una consulta. ¿Qué necesitás saber?',
          showHandoff: false,
          suggestedPrompts: ['¿En qué ciudades trabajan?', '¿Qué servicios ofrecen?'],
        }
      : {
          reply:
            'Hi! I’m **Indie**, **IND Construction’s** AI Advisor (CSLB Lic# 937833). I can help with services, cities served, HFS financing, awards, license info, or scheduling a consultation. What would you like to know?',
          showHandoff: false,
          suggestedPrompts: ['Which cities do you serve?', 'What services do you offer?'],
        };
  }

  return isSpanish
    ? {
        reply:
          'Puedo responder sobre servicios de **IND Construction**, las **40 ciudades** donde trabajamos, **financiamiento HFS**, **premios/licencia (CSLB Lic# 937833)** o contacto (**888-641-1555** / **info@indconstruction.com**). ¿Cuál te gustaría consultar?',
        showHandoff: true,
        suggestedPrompts: ['¿En qué ciudades trabajan?', '¿Qué servicios ofrecen?'],
      }
    : {
        reply:
          'I can answer questions about **IND Construction’s** services, the **40 cities** we serve, **HFS financing**, **awards & license (CSLB Lic# 937833)**, or contact details (**888-641-1555** / **info@indconstruction.com**). What would you like to check?',
        showHandoff: true,
        suggestedPrompts: ['Which cities do you serve?', 'What services do you offer?'],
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

  // Check if visitor is signed into a client account (persistent chat + live D1 lead status)
  const clientSession = await getAuthenticatedClient(request, env).catch(() => null);
  const clientContextBlock = clientSession?.profile
    ? `\n\n<CLIENT_ACCOUNT_CONTEXT>
Signed-in Client Name: ${clientSession.profile.full_name}
Email: ${clientSession.profile.email}
City on file: ${clientSession.profile.city || 'Not specified yet'}
Project interest on file: ${clientSession.profile.interest || 'General remodeling'}
Current Project Status (ES): ${clientSession.profile.lead_status_es}
Current Project Status (EN): ${clientSession.profile.lead_status_en}
Assigned Advisor: ${clientSession.profile.assigned_to || 'IND Construction team'}
RULES FOR SIGNED-IN CLIENT:
- Greet or address them warmly by their first name (${clientSession.profile.first_name}) naturally when appropriate.
- You already know their conversation history above—never ask them to repeat details they already shared.
- If they ask about the status of their inquiry/project, share their real Current Project Status and Assigned Advisor clearly and reassuringly.
- Never invent updates beyond the status shown above.
</CLIENT_ACCOUNT_CONTEXT>`
    : '';

  const persistTurn = async (replyText) => {
    if (clientSession?.account?.id && env?.DB && latestUserMsg && replyText) {
      await appendClientMessages(env.DB, clientSession.account.id, [
        { role: 'user', content: latestUserMsg },
        { role: 'assistant', content: replyText },
      ]).catch(() => {});
    }
  };

  if (isObviousOffTopic(latestUserMsg)) {
    const blocked = buildOutOfScopeReply(latestUserMsg);
    return Response.json(
      { ok: true, mode: 'guardrail', inScope: false, ...blocked },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const bizStatus = getCaliforniaBusinessStatus();

  // Deterministic contact / call / SMS / hours handler so GPT can NEVER mistakenly mark it out-of-scope
  if (isContactOrCallIntent(latestUserMsg)) {
    const contactReply = buildContactIntentReply(latestUserMsg, bizStatus);
    await persistTurn(contactReply.reply);
    return Response.json(
      { ok: true, mode: apiKey ? 'gpt' : 'demo', inScope: true, ...contactReply },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const businessHoursBlock = bizStatus.isOpen
    ? `\n\n<BUSINESS_HOURS_STATUS>
STATUS: OPEN NOW (California time: ${bizStatus.currentTimePt})
Regular hours: ${bizStatus.hoursEn} (ES: ${bizStatus.hoursEs})
RULE: You MAY offer clickable call and SMS links ([call 888-641-1555](tel:8886411555) / [text 888-641-1555](sms:8886411555) or Spanish equivalents) AND ask whether the client prefers to contact us directly or have an advisor reach out.
</BUSINESS_HOURS_STATUS>`
    : `\n\n<BUSINESS_HOURS_STATUS>
STATUS: CLOSED / AFTER-HOURS RIGHT NOW (California time: ${bizStatus.currentTimePt})
Regular hours: ${bizStatus.hoursEn} (ES: ${bizStatus.hoursEs})
Next opening: ${bizStatus.nextOpenEn} (ES: ${bizStatus.nextOpenEs})
STRICT RULE:
- Do NOT offer, mention, or include ANY phone call link (tel:), SMS link (sms:), or phone number (888-641-1555).
- Warmly inform the client we are currently outside business hours (${bizStatus.hoursEs} / ${bizStatus.hoursEn}).
- Tell them they can leave their details in the form right here and a human advisor will contact them first thing (${bizStatus.nextOpenEs} / ${bizStatus.nextOpenEn}).
- Set "showHandoff": true whenever the client asks to speak with someone, call, text, get a quote, or book a consultation.
</BUSINESS_HOURS_STATUS>`;

  if (!apiKey) {
    const demo = buildDemoReply(sanitizedHistory);
    const safeReply = bizStatus.isOpen ? demo.reply : stripCallSmsLinks(demo.reply);
    await persistTurn(safeReply);
    return Response.json(
      { ok: true, mode: 'demo', afterHours: !bizStatus.isOpen, ...demo, reply: safeReply },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const raw = await callOpenAI({
      apiKey,
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT + businessHoursBlock + clientContextBlock }, ...sanitizedHistory],
      temperature: 0.25,
      maxTokens: 380,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw);

    if (parsed.inScope === false) {
      const blocked = buildOutOfScopeReply(latestUserMsg);
      return Response.json(
        { ok: true, mode: 'gpt_guardrail', inScope: false, afterHours: !bizStatus.isOpen, ...blocked },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const rawReply = parsed.reply || buildOutOfScopeReply(latestUserMsg).reply;
    // Hard server-side guardrail: never leak tel:/sms:/phone when closed!
    const finalReply = bizStatus.isOpen ? rawReply : stripCallSmsLinks(rawReply);
    await persistTurn(finalReply);

    return Response.json(
      {
        ok: true,
        mode: 'gpt',
        inScope: true,
        afterHours: !bizStatus.isOpen,
        reply: finalReply,
        showHandoff: Boolean(parsed.showHandoff),
        suggestedPrompts: [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    const fallback = buildDemoReply(sanitizedHistory);
    const safeReply = bizStatus.isOpen ? fallback.reply : stripCallSmsLinks(fallback.reply);
    await persistTurn(safeReply);
    return Response.json(
      { ok: true, mode: 'fallback', afterHours: !bizStatus.isOpen, ...fallback, reply: safeReply },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
