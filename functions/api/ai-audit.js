import { callOpenAI, checkRateLimit, getClientIp, getEnv } from './_shared.js';

const MAX_BYTES = 8192;
const MAX_FETCH_BYTES = 65536;
const MAX_REDIRECTS = 3;

function isPrivateOrDisallowedHost(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/\.$/, '');
  if (!host || !host.includes('.')) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.includes(':') ||
    host.startsWith('[')
  ) {
    return true;
  }
  // Reject integer/hex/octal IP obfuscations (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    if (parts.length !== 4) return true;
    const octets = parts.map((p) => {
      if (/^0x/i.test(p) || (p.length > 1 && p.startsWith('0'))) return -1;
      const n = Number(p);
      return Number.isInteger(n) && n >= 0 && n <= 255 ? n : -1;
    });
    if (octets.some((o) => o < 0)) return true;
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

function isSafePublicUrl(rawUrl) {
  let candidate = String(rawUrl || '').trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;
    if (isPrivateOrDisallowedHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function readBoundedText(response, maxBytes = MAX_FETCH_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      total += slice.byteLength;
      out += decoder.decode(slice, { stream: true });
      if (total >= maxBytes) break;
    }
    out += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out;
}

async function inspectPublicSite(rawUrl) {
  let currentUrl = isSafePublicUrl(rawUrl);
  if (!currentUrl) return null;

  try {
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'INDProjectGuideBot/1.0 (+https://indconstruction.com)' },
        signal: AbortSignal.timeout(4500),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel?.().catch(() => {});
        if (!loc || hop === MAX_REDIRECTS) {
          return { url: currentUrl.toString(), reachable: false };
        }
        let nextResolved;
        try {
          nextResolved = new URL(loc, currentUrl).toString();
        } catch {
          return { url: currentUrl.toString(), reachable: false };
        }
        const safeNext = isSafePublicUrl(nextResolved);
        if (!safeNext) return { url: currentUrl.toString(), reachable: false };
        currentUrl = safeNext;
        continue;
      }
      break;
    }
    if (!res || !res.ok) return { url: currentUrl.toString(), reachable: false };
    const html = await readBoundedText(res, MAX_FETCH_BYTES);
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,300})["']/i
    );
    return {
      url: currentUrl.toString(),
      reachable: true,
      title: titleMatch?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 140) || '',
      description: descMatch?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 240) || '',
      hasForm: /<form[\s>]/i.test(html),
      hasViewport: /name=["']viewport["']/i.test(html),
    };
  } catch {
    return { url: currentUrl.toString(), reachable: false };
  }
}

function buildDemoAudit({ projectType, city, timeline, site }) {
  const siteNote = site?.reachable
    ? `We reviewed your reference link (${site.url}${site.title ? ` — "${site.title}"` : ''}) to inform your remodeling brief.`
    : 'Clarifying scope, layout priorities, and local permit requirements early keeps your remodel on schedule and on budget.';

  return {
    score: site?.reachable ? 78 : 72,
    headline: `3 Smart Planning Steps for Your ${projectType} in ${city}`,
    summary: `${siteNote} Based on your goals (${timeline || 'upcoming remodel'}), partnering with an integrated Los Angeles design-build team streamlines plans, permits, and finishes.`,
    opportunities: [
      {
        area: 'Design-Build Scope & Layout Alignment',
        finding: `Homeowners planning a ${projectType} in ${city} save weeks when architectural layout, structural engineering, and finish selections are aligned before demolition.`,
        action: 'Start with an on-site consultation and 3D layout review to lock down cabinetry, plumbing/electrical locations, and material allowances.',
        impact: 'Fewer mid-project change orders and smoother inspections',
      },
      {
        area: 'City Permits & Title 24 Compliance',
        finding: `${city} residential remodels and ADUs require clean architectural plans, Title 24 energy documentation, and coordinated city plan-check.`,
        action: 'Have IND Construction (CSLB Lic# 937833) prepare permit-ready plans and manage city submittals under one roof.',
        impact: 'Faster permit approvals with zero coordination gaps',
      },
      {
        area: 'Budget & Financing Readiness',
        finding: 'Comparing itemized scope phases alongside flexible home-improvement financing options helps protect your contingency reserve.',
        action: 'Review an itemized proposal and milestone schedule during your complimentary consultation before finalizing start dates.',
        impact: 'Transparent investment milestones from demolition to final walkthrough',
      },
    ],
    recommendedServices: [
      'Kitchen & Bathroom Remodeling',
      'ADUs & Home Additions',
      'Design-Build Plans, 3D Renderings & Permits',
    ],
    nextStep: 'Book a free on-site consultation with an IND Construction advisor to review your property and exact project scope.',
  };
}

export async function onRequestPost({ request, env }) {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`ai-audit:${ip}`, 10, 15 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { ok: false, error: 'Limit reached for now. Please try again in a few minutes.' },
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

  const projectType = (body.projectType || body.businessType || '').trim().slice(0, 120);
  const city = (body.city || '').trim().slice(0, 120);
  const website = (body.website || '').trim().slice(0, 240);
  const timeline = (body.timeline || body.channels || '').trim().slice(0, 200);
  const goal = (body.goal || '').trim().slice(0, 240);

  if (!projectType || !city) {
    return Response.json(
      { ok: false, error: 'Please enter your project type and city/neighborhood.' },
      { status: 400 }
    );
  }

  const site = website ? await inspectPublicSite(website) : null;
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';

  if (!apiKey) {
    return Response.json(
      { ok: true, mode: 'demo', audit: buildDemoAudit({ projectType, city, timeline, goal, site }) },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const prompt = `Create a sharp, practical 3-point Home Remodeling Readiness Brief for this homeowner project:
- Project Type: ${projectType}
- City / Neighborhood: ${city}
- Timeline / Notes: ${timeline || 'Not specified'}
- Primary Goal: ${goal || 'Plan a high-quality residential remodel'}
- Reference Link Snapshot: ${site ? JSON.stringify(site) : 'No link provided'}

Context: You are writing on behalf of IND Construction (CSLB Lic# 937833 — Los Angeles boutique residential design-build firm specializing in kitchen remodeling, ADUs & home additions, bathroom remodeling, full home renovations, outdoor living, and architectural plans & permits).

Rules:
- Match the language of the input (English by default, neutral US Spanish with "tú" if inputs are in Spanish).
- Be concrete and realistic — never invent exact dollar prices, per-sq-ft costs, or guaranteed timelines.
- Return ONLY valid JSON with this exact schema:
{
  "score": number between 55 and 92,
  "headline": "Short clear title",
  "summary": "2 concise sentences referencing their project type, city, and reference link if available",
  "opportunities": [
    {
      "area": "Short category name",
      "finding": "1–2 sentence insight",
      "action": "1–2 sentence concrete recommendation",
      "impact": "Short expected benefit"
    }
  ],
  "recommendedServices": ["Service 1", "Service 2", "Service 3"],
  "nextStep": "1 sentence CTA for a free on-site consultation with IND Construction"
}
Provide exactly 3 items in "opportunities".`;

    const raw = await callOpenAI({
      apiKey,
      model,
      env,
      temperature: 0.4,
      maxTokens: 750,
      jsonMode: true,
      messages: [
        {
          role: 'system',
          content: 'You are a residential remodeling advisor at IND Construction in Los Angeles. Output strictly valid JSON.',
        },
        { role: 'user', content: prompt },
      ],
    });

    const audit = JSON.parse(raw);
    return Response.json(
      { ok: true, mode: 'gpt', audit },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const mode = err?.code === 'QUOTA_EXCEEDED' ? 'quota_fallback' : 'fallback';
    return Response.json(
      { ok: true, mode, audit: buildDemoAudit({ projectType, city, timeline, goal, site }) },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
