import { checkRateLimit, deliverLead, getClientIp } from './_shared.js';
import { getAuthenticatedClient } from './_client_db.js';

const requiredLimits = { name: 120, email: 254, phone: 40, message: 4000 };
const optionalCompanyLimit = 160;
const maxBytes = 32768;

export async function onRequestPost({ request, env }) {
  const wantsJson = request.headers.get('accept')?.includes('application/json');

  function reply(status, message, extra = {}) {
    const headers = { 'Cache-Control': 'no-store' };
    if (typeof extra.retryAfter === 'number') {
      headers['Retry-After'] = String(extra.retryAfter);
    }
    return wantsJson
      ? Response.json({ ok: status === 201, accepted: status === 201, message, ...extra }, { status, headers })
      : new Response(message, { status, headers });
  }

  const ip = getClientIp(request);
  const rate = checkRateLimit(`contact:${ip}`, 8, 10 * 60 * 1000);
  if (!rate.allowed) {
    return reply(429, 'Too many submissions. Please wait a moment and try again.', {
      retryAfter: rate.retryAfterSec,
    });
  }

  const contentType = request.headers.get('content-type') || '';
  const isForm = contentType.startsWith('application/x-www-form-urlencoded');
  const isJson = contentType.startsWith('application/json');
  if (!isForm && !isJson) {
    return reply(415, 'Please submit the contact form.');
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > maxBytes) {
    return reply(413, 'Check the length of your message.');
  }

  let raw = {};
  let rawUtms = {};
  if (isJson) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reply(400, 'Invalid JSON payload.');
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (k === 'utms' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [uk, uv] of Object.entries(v)) {
            rawUtms[uk] = typeof uv === 'string' ? uv : '';
          }
        } else if (typeof v === 'boolean') {
          raw[k] = v;
        } else {
          raw[k] = typeof v === 'string' ? v : '';
        }
      }
    } catch {
      return reply(400, 'Invalid JSON payload.');
    }
  } else {
    const params = new URLSearchParams(rawText);
    params.forEach((value, key) => {
      raw[key] = value;
    });
  }

  if (raw._gotcha && raw._gotcha.trim().length > 0) {
    return wantsJson
      ? Response.json({ ok: true, accepted: false, message: 'Thank you!' }, { status: 200 })
      : new Response('Thank you!', { status: 200 });
  }

  const data = {};
  for (const [key, limit] of Object.entries(requiredLimits)) {
    const value = raw[key]?.trim();
    if (!value || value.length > limit) return reply(400, 'Please check all fields.');
    data[key] = value;
  }

  const rawCompany = raw.company?.trim() || '';
  if (rawCompany.length > optionalCompanyLimit) {
    return reply(400, 'Please check all fields.');
  }
  data.company = rawCompany || 'Homeowner';

  const phoneDigits = data.phone.replace(/\D/g, '');
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) ||
    !/^[0-9+(). -]+$/.test(data.phone) ||
    phoneDigits.length < 7 ||
    phoneDigits.length > 15
  ) {
    return reply(400, 'Please check your email address and phone number.');
  }

  const rawConsent = raw.sms_consent ?? raw['terms-n-condition_1'];
  const smsConsent =
    rawConsent === true ||
    rawConsent === 'true' ||
    rawConsent === '1' ||
    rawConsent === 'on';
  const rawCity = typeof raw.city === 'string' ? raw.city.trim().slice(0, 120) : '';
  const customer = await getAuthenticatedClient(request, env).catch(() => null);
  const sameClientEmail =
    customer?.account &&
    customer.account.email.toLowerCase() === data.email.toLowerCase();
  const linkedId = sameClientEmail && customer.lead?.id ? customer.lead.id : '';
  const relinkAccountId = sameClientEmail && !customer.lead?.id ? customer.account.id : '';

  const isAudit = raw.source === 'ai_audit' && Boolean(typeof raw.ai_summary === 'string' && raw.ai_summary.trim());
  try {
    const result = await deliverLead(
      request,
      env,
      {
        name: data.name,
        email: data.email,
        phone: data.phone,
        city: rawCity,
        company: data.company,
        message: data.message,
        interest: (typeof raw.interest === 'string' ? raw.interest.trim() : '') || 'Home Remodeling',
        source: isAudit ? 'ai_audit' : 'contact_form',
        url: typeof raw.url === 'string' ? raw.url : '',
        title: typeof raw.title === 'string' ? raw.title : '',
        utm_source: (typeof raw.utm_source === 'string' ? raw.utm_source : '') || rawUtms.utm_source || '',
        utm_medium: (typeof raw.utm_medium === 'string' ? raw.utm_medium : '') || rawUtms.utm_medium || '',
        utm_campaign: (typeof raw.utm_campaign === 'string' ? raw.utm_campaign : '') || rawUtms.utm_campaign || '',
        utm_content: (typeof raw.utm_content === 'string' ? raw.utm_content : '') || rawUtms.utm_content || '',
        utm_term: (typeof raw.utm_term === 'string' ? raw.utm_term : '') || rawUtms.utm_term || '',
        ai_summary: typeof raw.ai_summary === 'string' ? raw.ai_summary : '',
        sms_consent: smsConsent,
        sms_consent_at: smsConsent ? new Date().toISOString() : '',
      },
      {
        linkedId,
        relinkAccountId,
        accountId: sameClientEmail ? customer.account.id : '',
        dedupeByContact: !linkedId && !relinkAccountId,
      }
    );

    if (!result.delivered) {
      return reply(502, 'We couldn’t deliver your message right now. Please try again.');
    }
  } catch {
    return reply(503, 'We couldn’t save your message. Please try again.');
  }

  return reply(201, 'Thank you! We’ve received your message.');
}
