// KJJ Tech review approval worker
// Routes:
//   POST /submit                         — form POST from leave-review.html; stores + pings Discord
//   GET  /review/:id/approve?t=<hmac>    — approve + auto-commit to GitHub
//   GET  /review/:id/deny?t=<hmac>       — deny (stays in DB, never published)
//   GET  /review/:id/remove?t=<hmac>     — remove an already-published review from GitHub
//   GET  /list?key=<ADMIN_KEY>           — list recent reviews (for debugging)
//   POST /checklist                      — checklist PDF download form; stores lead + pings Discord
//   POST /lead                           — website contact forms (direct, no Formspree); stores, then Zoho CRM+Desk, email backup, Discord
//   GET|POST /unsubscribe?id=&t=<hmac>   — opt a checklist lead out of follow-up emails
//   GET  /admin/lead-emails?key=<ADMIN_KEY>  — dry run: who would be emailed right now
//   POST /admin/lead-emails?key=<ADMIN_KEY>  — send due lead emails now (normally the 8 AM ET cron)
//   GET  /google-reviews                 — live Google rating + reviews for the homepage (daily-capped)
//   cron hourly                          — lead emails at 8 AM America/New_York; Google new-review check every run

import { createZohoLead, zohoEnabled, buildLead } from './zoho-crm.js';
import { createDeskTicket } from './zoho-desk.js';
import { handleGoogleReviews, checkNewGoogleReviews } from './google-reviews.js';
import { runLeadEmails, postRunSummary, scheduledLeadEmails, unsubscribeToken, welcomeEmail, followupEmail, graphToken, graphSend } from './lead-emails.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---- Spam filtering ----------------------------------------------------
// Conservative content heuristics for the /submit endpoint. Real client
// reviews come from real email domains and contain readable text with no
// links in the name/business fields, so these signals don't catch them.
// Anything flagged is stored as status='spam' (auditable) and never pings
// Discord. Tune SPAM_THRESHOLD up to be stricter, down to be looser.

const SPAM_THRESHOLD = 3;

// Disposable / throwaway email domains seen in the spam (and common ones).
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'web-library.net', 'mailinator.com', 'guerrillamail.com', 'sharklasers.com',
  'guerrillamail.info', 'grr.la', 'temp-mail.org', 'tempmail.com', '10minutemail.com',
  'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc',
  'throwawaymail.com', 'fakeinbox.com', 'mohmal.com', 'emailondeck.com',
]);

// URL / link patterns. Anything link-shaped in a name or business field is a
// near-certain spam signal — clients never put a URL there.
const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|ru|xyz|top|info|biz|online|site|link|click|me|cc|tk|app|shop|store|live|vip)\b|t\.me\/|telegra\.ph|graph\.org)/i;

// Phrase markers common to crypto/sex/transfer spam.
const SPAM_MARKERS = [
  '>>', '<<', 'transfer to you', 'transaction to you', 'us-dollars', 'us dollars',
  'balance-', 'bitcoin', 'btc', 'crypto', 'wallet', 'girlfriend', 'sex', 'porn',
  'earn $', 'make money', 'click here', 'free gift', 'viagra', 'casino', 'forex',
];

// ---- Cloudflare Turnstile ----------------------------------------------
// Verifies the cf-turnstile-response token a real browser obtains from the
// widget on leave-review.html. Bots that POST directly to /submit never
// render the page, so they carry no valid token and get rejected. Only
// enforced when TURNSTILE_SECRET is set, so the form keeps working during
// rollout until the secret is in place.
async function verifyTurnstile(env, token, ip) {
  if (!token) return false;
  const form = new URLSearchParams();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.success === true;
}
// ------------------------------------------------------------------------

function emailDomain(email) {
  const at = String(email || '').lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).trim().toLowerCase();
}

// Returns { spam: bool, score: number, reasons: string[] }.
function scoreSpam(body) {
  const name = String(body.name || '');
  const business = String(body.business_or_role || '');
  const review = String(body.review || '');
  const haystack = `${name}\n${business}\n${review}`.toLowerCase();

  let score = 0;
  const reasons = [];

  if (URL_RE.test(name)) { score += 3; reasons.push('url-in-name'); }
  if (URL_RE.test(business)) { score += 3; reasons.push('url-in-business'); }
  if (URL_RE.test(review)) { score += 2; reasons.push('url-in-review'); }

  const dom = emailDomain(body.email);
  if (dom && DISPOSABLE_EMAIL_DOMAINS.has(dom)) { score += 3; reasons.push(`disposable-email:${dom}`); }

  for (const marker of SPAM_MARKERS) {
    if (haystack.includes(marker)) { score += 2; reasons.push(`marker:${marker}`); }
  }

  return { spam: score >= SPAM_THRESHOLD, score, reasons };
}
// ------------------------------------------------------------------------

function b64encodeUtf8(str) {
  const bytes = enc.encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signAction(env, id, action) {
  const sig = await hmac(env.HMAC_SECRET, `${id}:${action}`);
  return `${env.WORKER_ORIGIN}/review/${id}/${action}?t=${sig}`;
}

async function makeSubmitLinks(env, id) {
  return {
    approve: await signAction(env, id, 'approve'),
    deny: await signAction(env, id, 'deny'),
  };
}

function buildTestimonialBlock(review) {
  const rating = Math.max(1, Math.min(5, parseInt(review.rating, 10) || 5));
  const stars = '★'.repeat(rating);
  const isAnon = review.display_anonymously === 'Yes';
  const displayName = isAnon ? 'Verified Client' : review.name;
  const role = review.service_type || 'Client Review';
  const quote = String(review.review || '').trim();
  const id = review.id;
  const datePublished = (review.decided_at || review.created_at || new Date().toISOString().slice(0, 10)).slice(0, 10);

  // Google's Review structured data rejects generic author names like "Verified Client".
  // Emit JSON-LD only when we have a real person name to cite.
  // "<" is escaped so review text can never close the script tag and inject code.
  const jsonLd = isAnon ? '' : `
          <script type="application/ld+json">
          ${JSON.stringify({
            "@context": "https://schema.org",
            "@type": "Review",
            "itemReviewed": {
              "@type": "LocalBusiness",
              "name": "KJJ Tech",
              "url": "https://kjjtech.com"
            },
            "reviewRating": {
              "@type": "Rating",
              "ratingValue": String(rating),
              "bestRating": "5"
            },
            "author": { "@type": "Person", "name": review.name },
            "reviewBody": quote,
            "datePublished": datePublished
          }).replace(/</g, '\\u003c')}
          </script>`;

  return `        <!-- review:${id} -->
        <div class="testimonial" data-review-id="${escapeHtml(id)}">
          <div class="testimonial__stars">${stars}</div>
          <p class="testimonial__quote">"${escapeHtml(quote)}"</p>
          <div class="testimonial__author">
            <span class="testimonial__name">${escapeHtml(displayName)}</span>
            <span class="testimonial__role">${escapeHtml(role)}</span>
          </div>${jsonLd}
        </div>
        <!-- /review:${id} -->
        `;
}

async function sendSubmissionDiscord(env, review, links) {
  const ratingStars = '★'.repeat(review.rating) + '☆'.repeat(5 - review.rating);
  const displayAs = review.display_anonymously === 'Yes'
    ? `Verified Client (real name: ${review.name})`
    : review.name;

  const embed = {
    title: 'New review submission',
    color: 0xf5b50a,
    fields: [
      { name: 'Rating', value: ratingStars, inline: true },
      { name: 'Service', value: review.service_type || '—', inline: true },
      { name: 'Display As', value: displayAs, inline: false },
      { name: 'Business / Role', value: review.business_or_role || '—', inline: true },
      { name: 'Email', value: review.email || '—', inline: true },
      { name: 'Review', value: String(review.review || '').slice(0, 1000) || '—' },
    ],
    footer: { text: `ID: ${review.id}` },
    timestamp: new Date().toISOString(),
  };

  const content = `**[✅ Approve & Publish](${links.approve})** · **[❌ Deny](${links.deny})**`;

  const res = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, embeds: [embed] }),
  });
  if (!res.ok) throw new Error(`Discord webhook failed: ${res.status} ${await res.text()}`);
}

async function sendApprovedDiscord(env, review, removeUrl) {
  const displayName = review.display_anonymously === 'Yes' ? 'Verified Client' : review.name;
  const embed = {
    title: 'Review published',
    description: `"${String(review.review || '').slice(0, 200)}${(review.review || '').length > 200 ? '…' : ''}"`,
    color: 0x22c55e,
    fields: [
      { name: 'Display As', value: displayName, inline: true },
      { name: 'Rating', value: '★'.repeat(review.rating), inline: true },
    ],
    footer: { text: `ID: ${review.id}` },
    timestamp: new Date().toISOString(),
  };
  const content = `Live on kjjtech.com within ~60s. Need to pull it down later? **[🗑 Remove from site](${removeUrl})**`;
  await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, embeds: [embed] }),
  });
}

// ---- Website contact forms (POST /lead) --------------------------------

const LEAD_TITLES = {
  free_assessment: '🆕 Free assessment request',
  client_intake: '🆕 New client intake',
  quick_question: '💬 Quick question',
};

// Lead types that @mention DISCORD_MENTION_USER_ID so Discord sends a push.
const MENTION_LEAD_TYPES = new Set(['client_intake', 'free_assessment']);

function leadMention(env, type) {
  const id = String(env.DISCORD_MENTION_USER_ID || '').trim();
  if (!/^\d{15,25}$/.test(id) || !MENTION_LEAD_TYPES.has(type)) return {};
  return { content: `<@${id}> ${LEAD_TITLES[type]}`, allowed_mentions: { users: [id] } };
}

// Website forms post here directly (Formspree retired 2026-12). The visitor
// gets an answer as soon as the lead is stored in D1; Zoho CRM + Desk, the
// backup email and the Discord ping run afterwards in ctx.waitUntil.
//   fetch() from main.js (Accept: application/json) -> JSON {ok} / {ok:false,error}
//   plain HTML POST (no JS)                         -> 303 to the form's _next
const LEAD_ORIGIN_RE = /^https:\/\/(www\.)?kjjtech\.com$/;
const LEAD_CORS = { 'Access-Control-Allow-Origin': 'https://kjjtech.com', 'Vary': 'Origin' };

function leadNext(body) {
  const n = String(body._next || '');
  return /^https:\/\/kjjtech\.com\/[^\s]*$/.test(n) ? n : 'https://kjjtech.com/thanks.html';
}

function leadReply(req, body, ok, error) {
  const wantsJson = (req.headers.get('Accept') || '').includes('application/json');
  if (wantsJson) {
    return Response.json(ok ? { ok: true } : { ok: false, error }, { status: ok ? 200 : 400, headers: LEAD_CORS });
  }
  if (ok) return Response.redirect(leadNext(body), 303);
  return new Response(`${error} Please go back and try again, or call/text (914) 527-9957.`,
    { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// Leads must be reachable: a real-looking email, or a phone number (7+ digits).
function isReachable(contact) {
  return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(contact) || (contact.match(/\d/g) || []).length >= 7;
}

// Link markup is never typed by a real customer; a plain pasted URL or two can be.
const LINK_MARKUP_RE = /<a\s[^>]*href|\[url[=\]]|\[link[=\]]/i;
const PHARMA_RE = /\b(cytotec|misoprostol|propecia|cialis|viagra|levitra|sildenafil|tadalafil|tramadol|xanax|ivermectin)\b/i;

// Spam heuristics for the contact forms (scoreSpam signals plus message links).
function scoreLeadSpam(body) {
  let score = 0;
  const reasons = [];
  const name = String(body.name || `${body.first_name || ''} ${body.last_name || ''}`);
  const biz = String(body.business_name || body.company || '');
  if (URL_RE.test(name)) { score += 3; reasons.push('url-in-name'); }
  if (URL_RE.test(biz)) { score += 3; reasons.push('url-in-business'); }
  const dom = emailDomain(body.email);
  if (dom && DISPOSABLE_EMAIL_DOMAINS.has(dom)) { score += 3; reasons.push(`disposable-email:${dom}`); }
  const text = Object.entries(body).filter(([k]) => !k.startsWith('_')).map(([, v]) => String(v)).join('\n').toLowerCase();
  if (LINK_MARKUP_RE.test(text)) { score += 3; reasons.push('link-markup'); }
  if ((text.match(/https?:\/\//g) || []).length >= 4) { score += 3; reasons.push('many-links'); }
  if (PHARMA_RE.test(text)) { score += 3; reasons.push('pharma'); }
  for (const marker of SPAM_MARKERS) {
    if (text.includes(marker)) { score += 2; reasons.push(`marker:${marker}`); }
  }
  // Link markup and drug spam is certain; anything else flagged could be a real
  // customer (e.g. a business called "Booking.com"), so it still reaches Discord.
  const certain = reasons.includes('link-markup') || reasons.includes('pharma');
  return { spam: score >= SPAM_THRESHOLD, certain, score, reasons };
}

// Flagged but uncertain leads: Discord only, clearly labelled, no @mention.
async function notifyPossibleSpam(env, type, fields, reasons) {
  const hook = env.LEADS_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
  if (!hook) return;
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [{
      title: `⚠️ Possible spam: ${(LEAD_TITLES[type] || '🆕 Website form submission').replace(/^\S+\s/, '')}`,
      description: 'Flagged by the spam filter. Not added to Zoho or emailed. If it looks real, reply to them directly.',
      color: 0x9ca3af,
      fields: [...fields.slice(0, 24), { name: 'Why flagged', value: reasons.join(', ').slice(0, 500), inline: false }],
      footer: { text: 'kjjtech.com website form' },
      timestamp: new Date().toISOString(),
    }] }),
  });
  if (!res.ok) console.error('Possible-spam Discord ping failed', res.status, await res.text());
}

function leadEmailHtml(title, fields) {
  const rows = fields.map(f =>
    `<tr><td style="padding:6px 12px 6px 0;color:#555;vertical-align:top;white-space:nowrap"><b>${escapeHtml(f.name)}</b></td>` +
    `<td style="padding:6px 0;white-space:pre-wrap">${escapeHtml(f.value)}</td></tr>`).join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111">` +
    `<h2 style="margin:0 0 12px;font-size:18px">${escapeHtml(title)}</h2>` +
    `<table style="border-collapse:collapse">${rows}</table>` +
    `<p style="margin:16px 0 0;color:#777;font-size:12px">Backup copy from the kjjtech.com lead worker. ` +
    `It is also in Zoho CRM, Zoho Desk and Discord. Reply to answer the sender.</p></div>`;
}

async function emailLeadBackup(env, subject, title, fields, replyTo) {
  if (!env.LEAD_EMAIL_TO || !env.MS_CLIENT_ID) return;
  const token = await graphToken(env);
  await graphSend(env, token, env.LEAD_EMAIL_TO, {
    subject, html: leadEmailHtml(title, fields),
    replyTo: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) ? replyTo : undefined,
  });
}

async function notifyLead(env, body, type, page, fields) {
  const title = (LEAD_TITLES[type] || '🆕 Website form submission').replace(/^\S+\s/, '');
  const subject = String(body._subject || `${title} from KJJ Tech website`).slice(0, 150);
  const plain = fields.slice();

  // Email backup does not depend on Zoho, so it runs alongside it.
  const emailP = emailLeadBackup(env, subject, title, plain, String(body.email || '').trim())
    .then(() => ({ ok: true }), e => { console.error('Lead backup email failed', e); return { ok: false, e }; });

  const zohoP = (async () => {
    if (!zohoEnabled(env)) return;
    let crmUrl = '';
    try {
      const id = await createZohoLead(env, body, type, page);
      if (id) {
        crmUrl = `https://crm.zoho.com/crm/${env.ZOHO_CRM_ORG || 'org922574101'}/tab/Leads/${id}`;
        fields.push({ name: 'Zoho CRM', value: `[Open lead](${crmUrl})`, inline: true });
      }
    } catch (e) {
      console.error('Zoho CRM lead failed', e);
      fields.push({ name: '⚠️ Zoho CRM', value: String(e.message || e).slice(0, 200), inline: false });
    }
    // Zoho Desk ticket (set ZOHO_DESK_TICKETS = "off" to disable)
    if (env.ZOHO_DESK_TICKETS !== 'off') {
      try {
        const t = await createDeskTicket(env, buildLead(body, type, page), type, crmUrl);
        fields.push({ name: 'Zoho Desk', value: t.url ? `[Ticket #${t.number}](${t.url})` : `Ticket #${t.number}`, inline: true });
      } catch (e) {
        console.error('Zoho Desk ticket failed', e);
        fields.push({ name: '⚠️ Zoho Desk', value: String(e.message || e).slice(0, 200), inline: false });
      }
    }
  })();

  const [email] = await Promise.all([emailP, zohoP]);
  if (env.LEAD_EMAIL_TO && env.MS_CLIENT_ID) {
    fields.push(email.ok
      ? { name: 'Email backup', value: `Sent to ${env.LEAD_EMAIL_TO}`, inline: true }
      : { name: '⚠️ Email backup', value: String(email.e && email.e.message || email.e).slice(0, 200), inline: false });
  }

  const hook = env.LEADS_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
  if (!hook) return;
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...leadMention(env, type),
      embeds: [{
        title: LEAD_TITLES[type] || '🆕 Website form submission',
        color: 0x1d4ed8,
        fields: fields.slice(0, 25),
        footer: { text: 'kjjtech.com website form' },
        timestamp: new Date().toISOString(),
      }],
    }),
  });
  if (!res.ok) console.error('Lead Discord ping failed', res.status, await res.text());
}

async function handleLead(req, env, ctx) {
  const origin = req.headers.get('Origin') || '';
  if (origin && !LEAD_ORIGIN_RE.test(origin)) {
    return new Response('forbidden', { status: 403 });
  }
  let body = {};
  const ct = req.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) body = await req.json();
    else body = Object.fromEntries((await req.formData()).entries());
  } catch { return new Response('bad request', { status: 400 }); }

  // Honeypots filled in by bots: pretend it worked.
  if (body._gotcha || body.website) return leadReply(req, body, true);

  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const type = clip(body.form_type, 40) || 'website_form';
  let page = clip(body.page, 200);
  if (!page) { try { page = new URL(req.headers.get('Referer') || '').pathname.slice(0, 200); } catch {} }
  const contact = clip(body.email || body.contact || body.phone, 200);
  if (!contact) return leadReply(req, body, false, 'Please include an email address or phone number.');
  if (!isReachable(contact)) return leadReply(req, body, false, 'Please enter a valid email address or phone number.');

  // Bots that POST straight here have no Turnstile token. Real visitors who fail
  // the check see an error with our phone number, so no lead disappears silently.
  if (env.TURNSTILE_SECRET) {
    const ip = req.headers.get('CF-Connecting-IP') || '';
    if (!(await verifyTurnstile(env, body['cf-turnstile-response'] || '', ip))) {
      console.log('Lead rejected: Turnstile failed', type, page);
      return leadReply(req, body, false, "We couldn't confirm you're human.");
    }
  }

  const skip = new Set(['form_type', 'page', 'cf-turnstile-response']);
  const fields = [];
  for (const [k, v] of Object.entries(body)) {
    if (skip.has(k) || k.startsWith('_')) continue;
    const val = clip(v, 900);
    if (!val) continue;
    const label = k.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 60);
    fields.push({ name: label, value: val, inline: val.length <= 60 });
    if (fields.length >= 20) break;
  }
  if (page) fields.push({ name: 'Page', value: page, inline: true });

  const verdict = scoreLeadSpam(body);
  const status = verdict.spam ? 'spam' : 'new';
  if (verdict.spam) console.log('Lead flagged as spam', verdict.reasons.join(','));
  const notify = async () => {
    if (status === 'new') await notifyLead(env, body, type, page, fields);
    else if (!verdict.certain) await notifyPossibleSpam(env, type, fields, verdict.reasons);
  };

  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS leads (
         id TEXT PRIMARY KEY, email TEXT NOT NULL, source TEXT, resource TEXT,
         status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL)`
    ).run();
    await env.DB.prepare(
      `INSERT INTO leads (id, email, source, resource, status, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`
    ).bind(crypto.randomUUID(), contact, page, type, status).run();
  } catch (e) {
    // Not stored: still try every notification before answering, so nothing is lost.
    console.error('Lead store failed', e);
    await notify();
    return leadReply(req, body, true);
  }

  ctx.waitUntil(notify());
  return leadReply(req, body, true);
}

async function ghHeaders(env) {
  return {
    'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kjjtech-review-worker',
  };
}

async function fetchIndexHtml(env) {
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || 'main';
  const headers = await ghHeaders(env);
  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/index.html?ref=${branch}`,
    { headers }
  );
  if (!res.ok) throw new Error(`GitHub GET failed: ${res.status} ${await res.text()}`);
  const cur = await res.json();
  return { content: b64decodeUtf8(cur.content), sha: cur.sha };
}

async function putIndexHtml(env, newContent, sha, commitMessage) {
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || 'main';
  const headers = await ghHeaders(env);
  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/index.html`,
    {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: commitMessage,
        content: b64encodeUtf8(newContent),
        sha,
        branch,
      }),
    }
  );
  if (!res.ok) throw new Error(`GitHub PUT failed: ${res.status} ${await res.text()}`);
}

// Recompute the LocalBusiness aggregateRating JSON-LD from the testimonials
// actually rendered on the page, so the structured data always matches what
// visitors can see (Google penalizes ratings that don't match on-page reviews).
function syncAggregateRating(content) {
  const stars = [...content.matchAll(/class="testimonial__stars">(★+)</g)].map(m => m[1].length);
  const blockRe = /[ \t]*"aggregateRating":\s*\{[^}]*\},?\n/;
  // No on-page reviews: drop aggregateRating entirely (a rating with nothing
  // visible behind it violates Google's structured-data guidelines).
  if (!stars.length) return content.replace(blockRe, '');
  const avg = stars.reduce((a, b) => a + b, 0) / stars.length;
  const ratingValue = String(Math.round(avg * 10) / 10);
  const block = `    "aggregateRating": {\n      "@type": "AggregateRating",\n      "ratingValue": "${ratingValue}",\n      "bestRating": "5",\n      "reviewCount": "${stars.length}"\n    },\n`;
  if (blockRe.test(content)) return content.replace(blockRe, block);
  // Re-add it (e.g. first review after all were removed) just before "hasMap".
  return content.replace(/([ \t]*"hasMap":)/, `${block}$1`);
}

async function commitApprovalToGitHub(env, review) {
  const { content, sha } = await fetchIndexHtml(env);
  const marker = '<!-- REVIEWS:END -->';
  if (!content.includes(marker)) {
    throw new Error('Insertion marker <!-- REVIEWS:END --> not found in index.html');
  }
  const block = buildTestimonialBlock(review);
  const newContent = syncAggregateRating(content.replace(marker, () => `${block}${marker}`));
  const displayName = review.display_anonymously === 'Yes' ? 'Verified Client' : review.name;
  await putIndexHtml(env, newContent, sha, `Publish approved review from ${displayName}`);
}

async function commitRemovalToGitHub(env, review) {
  const { content, sha } = await fetchIndexHtml(env);
  const id = review.id;
  const blockRe = new RegExp(
    `[ \\t]*<!-- review:${escapeRegExp(id)} -->[\\s\\S]*?<!-- /review:${escapeRegExp(id)} -->[ \\t]*\\n?`,
    ''
  );
  if (!blockRe.test(content)) {
    throw new Error(`Could not find review block ${id} in index.html — it may have been edited or already removed.`);
  }
  const newContent = syncAggregateRating(content.replace(blockRe, ''));
  const displayName = review.display_anonymously === 'Yes' ? 'Verified Client' : review.name;
  await putIndexHtml(env, newContent, sha, `Remove review from ${displayName}`);
}

function htmlPage(title, body, opts = {}) {
  const color = opts.error ? '#b00020' : '#0a0a0a';
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} — KJJ Tech Reviews</title><style>
      body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:4rem auto;padding:2rem;text-align:center;color:${color};line-height:1.6;}
      h1{font-weight:300;letter-spacing:0.02em;font-size:1.6rem;margin-bottom:1rem;}
      p{color:#555;}
      a{color:#0a0a0a;}
      .card{border:1px solid #eee;border-radius:8px;padding:1.5rem;margin-top:1.5rem;text-align:left;background:#fafafa;font-size:0.9rem;}
    </style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    { status: opts.status || 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const { pathname } = url;

    try {
      // Submission from leave-review.html
      if (pathname === '/submit' && req.method === 'POST') {
        const ct = req.headers.get('content-type') || '';
        let body;
        if (ct.includes('application/json')) {
          body = await req.json();
        } else {
          const form = await req.formData();
          body = Object.fromEntries(form.entries());
        }

        if (body.form_type !== 'client_review') {
          return new Response('ignored (not a review submission)', { status: 200 });
        }

        // Turnstile gate (front line). Only enforced once TURNSTILE_SECRET is
        // set, so deploying this code before the secret never breaks the form.
        if (env.TURNSTILE_SECRET) {
          const tsToken = body['cf-turnstile-response'] || '';
          const ip = req.headers.get('CF-Connecting-IP') || '';
          if (!(await verifyTurnstile(env, tsToken, ip))) {
            return htmlPage(
              'Verification failed',
              `<p>We couldn't confirm you're human. Please go back, complete the verification box, and submit again.</p>
               <p><a href="https://kjjtech.com/leave-review.html">← Back to the review form</a></p>`,
              { status: 403, error: true }
            );
          }
        }

        const id = crypto.randomUUID();
        const rating = Math.max(1, Math.min(5, parseInt(body.rating, 10) || 5));

        // Spam screening. Flagged submissions are recorded as status='spam'
        // (auditable, queryable) but never pinged to Discord. We still return
        // the normal thank-you redirect so bots get no signal they were caught.
        const verdict = scoreSpam(body);
        const status = verdict.spam ? 'spam' : 'pending';

        await env.DB.prepare(
          `INSERT INTO reviews (id, name, email, business_or_role, rating, service_type, review, display_anonymously, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        ).bind(
          id,
          body.name || '',
          body.email || '',
          body.business_or_role || '',
          rating,
          body.service_type || '',
          body.review || '',
          body.display_anonymously || 'No',
          status
        ).run();

        if (verdict.spam) {
          console.log(`Spam blocked ${id} (score ${verdict.score}): ${verdict.reasons.join(', ')}`);
        } else {
          const links = await makeSubmitLinks(env, id);
          await sendSubmissionDiscord(env, { ...body, id, rating }, links);
        }

        return Response.redirect('https://kjjtech.com/thanks.html?review=1', 303);
      }

      // Checklist download from blog posts — capture the lead, then hand over the PDF
      if (pathname === '/checklist' && req.method === 'POST') {
        const form = await req.formData();
        const body = Object.fromEntries(form.entries());
        const pdfUrl = 'https://kjjtech.com/downloads/unifi-security-checklist.pdf';

        // Honeypot: real visitors never see or fill the "website" field.
        if (body.website) return Response.redirect(pdfUrl, 303);

        if (env.TURNSTILE_SECRET) {
          const tsToken = body['cf-turnstile-response'] || '';
          const ip = req.headers.get('CF-Connecting-IP') || '';
          if (!(await verifyTurnstile(env, tsToken, ip))) {
            return htmlPage(
              'Verification failed',
              `<p>We couldn't confirm you're human. Please go back, complete the verification box, and try again.</p>`,
              { status: 403, error: true }
            );
          }
        }

        const email = String(body.email || '').trim().slice(0, 200);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return htmlPage('Invalid email', '<p>Please go back and enter a valid email address.</p>', { status: 400, error: true });
        }
        const source = String(body.source || '').slice(0, 200);
        const dom = emailDomain(email);
        const status = DISPOSABLE_EMAIL_DOMAINS.has(dom) ? 'spam' : 'new';

        await env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS leads (
             id TEXT PRIMARY KEY, email TEXT NOT NULL, source TEXT, resource TEXT,
             status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL)`
        ).run();
        await env.DB.prepare(
          `INSERT INTO leads (id, email, source, resource, status, created_at)
           VALUES (?, ?, ?, 'unifi-security-checklist', ?, datetime('now'))`
        ).bind(crypto.randomUUID(), email, source, status).run();

        if (status === 'new') {
          try {
            await fetch(env.LEADS_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                embeds: [{
                  title: 'New checklist download',
                  color: 0x3b82f6,
                  fields: [
                    { name: 'Email', value: email, inline: true },
                    { name: 'From page', value: source || '—', inline: true },
                  ],
                  timestamp: new Date().toISOString(),
                }],
              }),
            });
          } catch (e) { console.error('Lead Discord ping failed', e); }
        }

        return Response.redirect(pdfUrl, 303);
      }

      // Live Google reviews for the homepage (no caching per Places API terms)
      if (pathname === '/google-reviews' && req.method === 'GET') return await handleGoogleReviews(req, env);

      // Unsubscribe from checklist follow-up emails. GET shows a confirm button
      // (so link scanners that prefetch URLs don't unsubscribe people); POST applies it.
      if (pathname === '/unsubscribe' && (req.method === 'GET' || req.method === 'POST')) {
        const id = url.searchParams.get('id') || '';
        const t = url.searchParams.get('t') || '';
        if (!id || !(await timingSafeEqual(t, await unsubscribeToken(env, id)))) {
          return htmlPage('Link not valid', '<p>This unsubscribe link is invalid or incomplete. Reply to any of our emails and we\'ll remove you by hand.</p>', { status: 400, error: true });
        }
        if (req.method === 'GET') {
          return htmlPage('Unsubscribe', `<p>Stop receiving follow-up emails from KJJ Tech about the UniFi checklist?</p>
            <form method="POST" action="/unsubscribe?id=${encodeURIComponent(id)}&t=${encodeURIComponent(t)}">
            <button type="submit" style="font-size:1rem;padding:.6rem 1.4rem;border-radius:6px;border:1px solid #0a0a0a;background:#0a0a0a;color:#fff;cursor:pointer">Unsubscribe</button></form>`);
        }
        const row = await env.DB.prepare('SELECT email FROM leads WHERE id = ?').bind(id).first();
        if (row) {
          await env.DB.prepare(`UPDATE leads SET unsubscribed_at = datetime('now') WHERE lower(email) = lower(?) AND unsubscribed_at IS NULL`).bind(row.email).run();
        }
        return htmlPage('You\'re unsubscribed', '<p>You won\'t get any more follow-up emails from us. Thanks for reading!</p>');
      }

      // Lead email admin: GET = dry run, POST = send now. ?preview=welcome|followup renders the email.
      if (pathname === '/admin/lead-emails') {
        const key = url.searchParams.get('key') || '';
        if (!env.ADMIN_KEY || !(await timingSafeEqual(key, env.ADMIN_KEY))) {
          return new Response('forbidden', { status: 403 });
        }
        const preview = url.searchParams.get('preview');
        if (preview === 'welcome' || preview === 'followup') {
          const lead = { id: 'preview', source: url.searchParams.get('source') || 'unifi-vlan-setup-guide' };
          const mail = (preview === 'welcome' ? welcomeEmail : followupEmail)(env, lead, '#unsubscribe');
          return new Response(`<p style="font:13px sans-serif;color:#666">Subject: <b>${escapeHtml(mail.subject)}</b></p><hr>${mail.html}`,
            { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        if (req.method === 'POST') {
          const report = await runLeadEmails(env);
          await postRunSummary(env, report);
          return Response.json(report);
        }
        return Response.json(await runLeadEmails(env, { dryRun: true }));
      }

      // Website contact forms → D1, then Zoho CRM + Desk, email backup, Discord
      if (pathname === '/lead' && req.method === 'POST') return await handleLead(req, env, ctx);

      // Approve / deny / remove
      const m =pathname.match(/^\/review\/([^/]+)\/(approve|deny|remove)$/);
      if (m && req.method === 'GET') {
        const [, id, action] = m;
        const token = url.searchParams.get('t') || '';
        const expected = await hmac(env.HMAC_SECRET, `${id}:${action}`);
        if (!(await timingSafeEqual(token, expected))) {
          return htmlPage('Invalid link', '<p>This link is invalid or has been tampered with.</p>', { status: 403, error: true });
        }

        const row = await env.DB.prepare('SELECT * FROM reviews WHERE id = ?').bind(id).first();
        if (!row) {
          return htmlPage('Not found', '<p>No review matches this link.</p>', { status: 404, error: true });
        }

        // State machine:
        //   pending → approve | deny
        //   approved → remove
        //   denied | removed → no further actions

        if (action === 'approve') {
          if (row.status !== 'pending') {
            return htmlPage('Already handled', `<p>This review was already marked <strong>${escapeHtml(row.status)}</strong>.</p>`);
          }
          await commitApprovalToGitHub(env, row);
          await env.DB.prepare("UPDATE reviews SET status = 'approved', decided_at = datetime('now') WHERE id = ?").bind(id).run();
          const removeUrl = await signAction(env, id, 'remove');
          try { await sendApprovedDiscord(env, row, removeUrl); } catch (e) { console.error('Discord followup failed', e); }
          return htmlPage(
            'Review approved',
            `<p>Committed to <code>main</code>. GitHub Pages will redeploy in about a minute.</p>
             <p><a href="https://kjjtech.com/#testimonials">View testimonials →</a></p>
             <p style="margin-top:2rem;font-size:0.85rem;color:#888;">Need to take it down later? <a href="${removeUrl}">Remove from site</a></p>`
          );
        }

        if (action === 'deny') {
          if (row.status !== 'pending') {
            return htmlPage('Already handled', `<p>This review was already marked <strong>${escapeHtml(row.status)}</strong>.</p>`);
          }
          await env.DB.prepare("UPDATE reviews SET status = 'denied', decided_at = datetime('now') WHERE id = ?").bind(id).run();
          return htmlPage('Review denied', '<p>The review was rejected. It will never be published.</p>');
        }

        if (action === 'remove') {
          if (row.status !== 'approved') {
            return htmlPage('Cannot remove', `<p>Only approved reviews can be removed. This review is currently <strong>${escapeHtml(row.status)}</strong>.</p>`, { status: 409, error: true });
          }
          await commitRemovalToGitHub(env, row);
          await env.DB.prepare("UPDATE reviews SET status = 'removed', decided_at = datetime('now') WHERE id = ?").bind(id).run();
          return htmlPage(
            'Review removed',
            '<p>The testimonial has been stripped from <code>index.html</code>. GitHub Pages will redeploy in about a minute.</p>'
          );
        }
      }

      // Weekly digest — posts a summary to Discord and returns JSON
      if (pathname === '/admin/digest' && req.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!env.ADMIN_KEY || !(await timingSafeEqual(key, env.ADMIN_KEY))) {
          return new Response('forbidden', { status: 403 });
        }

        const pending = await env.DB
          .prepare("SELECT id, name, rating, created_at FROM reviews WHERE status = 'pending' ORDER BY created_at ASC")
          .all();
        const weekStats = await env.DB
          .prepare("SELECT status, COUNT(*) AS n FROM reviews WHERE decided_at >= datetime('now', '-7 days') OR created_at >= datetime('now', '-7 days') GROUP BY status")
          .all();

        const counts = { pending: 0, approved: 0, denied: 0, removed: 0, spam: 0 };
        for (const row of weekStats.results || []) counts[row.status] = row.n;
        const pendingCount = (pending.results || []).length;

        // leads table only exists after the first checklist download
        let checklistLeads = 0;
        try {
          const row = await env.DB
            .prepare("SELECT COUNT(*) AS n FROM leads WHERE status = 'new' AND created_at >= datetime('now', '-7 days')")
            .first();
          checklistLeads = row ? row.n : 0;
        } catch (e) { /* no leads table yet */ }

        const lines = [];
        if (pendingCount === 0) {
          lines.push('No pending reviews this week.');
        } else {
          lines.push(`**${pendingCount} pending review${pendingCount === 1 ? '' : 's'} waiting for you:**`);
          for (const r of pending.results.slice(0, 10)) {
            const age = Math.floor((Date.now() - new Date(r.created_at + 'Z').getTime()) / 86400000);
            lines.push(`• **${r.name}** — ${'★'.repeat(r.rating)} — submitted ${age}d ago`);
          }
          if (pendingCount > 10) lines.push(`…and ${pendingCount - 10} more.`);
        }

        const embed = {
          title: 'Weekly review digest',
          color: 0x0a0a0a,
          description: lines.join('\n'),
          fields: [
            { name: 'Last 7 days', value: `Approved: **${counts.approved}** · Denied: **${counts.denied}** · Removed: **${counts.removed}** · Blocked spam: **${counts.spam}**` },
            { name: 'Checklist downloads (7 days)', value: `**${checklistLeads}**` },
          ],
          timestamp: new Date().toISOString(),
        };

        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed] }),
        });

        return Response.json({ ok: true, pending: pendingCount, last_7_days: counts });
      }

      // Debug listing
      if (pathname === '/list' && req.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!env.ADMIN_KEY || !(await timingSafeEqual(key, env.ADMIN_KEY))) {
          return new Response('forbidden', { status: 403 });
        }
        const { results } = await env.DB
          .prepare('SELECT id, name, rating, status, created_at, decided_at FROM reviews ORDER BY created_at DESC LIMIT 50')
          .all();
        return Response.json(results);
      }

      if (pathname === '/' || pathname === '/health') {
        return new Response('kjjtech-reviews: ok', { status: 200 });
      }

      return new Response('not found', { status: 404 });
    } catch (err) {
      console.error(err);
      return new Response(`error: ${err.message}`, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduledLeadEmails(env));
    ctx.waitUntil(checkNewGoogleReviews(env));
  },
};
