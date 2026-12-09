// Zoho CRM: turn website form submissions into Leads.
// Secrets (set with `npx wrangler secret put ...`):
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN  (API Console "Self Client", US data center)
// The short-lived access token is cached in the D1 `kv` table.

const ACCOUNTS = 'https://accounts.zoho.com';
const LEADS_API = 'https://www.zohoapis.com/crm/v8/Leads';

export const FORM_LABELS = {
  free_assessment: 'Free assessment request',
  client_intake: 'New client intake',
  quick_question: 'Quick question',
  '5g_data_sim': '5G data SIM inquiry',
};

export function zohoEnabled(env) {
  return Boolean(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET && env.ZOHO_REFRESH_TOKEN);
}

export async function accessToken(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)').run();
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = 'zoho_access_token'").first();
  if (row) {
    try {
      const t = JSON.parse(row.value);
      if (t.exp > Date.now() + 60_000) return t.token;
    } catch { /* refresh below */ }
  }
  const res = await fetch(`${ACCOUNTS}/oauth/v2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: env.ZOHO_REFRESH_TOKEN,
      client_id: env.ZOHO_CLIENT_ID,
      client_secret: env.ZOHO_CLIENT_SECRET,
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`Zoho token refresh failed: ${j.error || res.status}`);
  const value = JSON.stringify({ token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
  await env.DB.prepare(
    "INSERT INTO kv (key, value) VALUES ('zoho_access_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(value).run();
  return j.access_token;
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: '', last: 'Website lead' };
  if (parts.length === 1) return { first: '', last: parts[0] };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

// body: the raw form fields; type: form_type; page: page path
export function buildLead(body, type, page) {
  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const { first, last } = splitName(body.name);
  let email = clip(body.email, 100);
  let phone = clip(body.phone, 30);
  const contact = clip(body.contact, 100);
  if (contact && !email && contact.includes('@')) email = contact;
  else if (contact && !phone && !contact.includes('@')) phone = contact.slice(0, 30);

  const skip = new Set(['name', 'email', 'phone', 'contact', 'form_type', 'page', 'website']);
  const lines = [`Form: ${FORM_LABELS[type] || type}`];
  if (page) lines.push(`Page: ${page}`);
  for (const [k, v] of Object.entries(body)) {
    if (skip.has(k) || k.startsWith('_') || k === 'cf-turnstile-response') continue;
    const val = clip(v, 2000);
    if (!val) continue;
    const label = k.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    lines.push(`${label}: ${val}`);
  }

  const lead = {
    Last_Name: clip(last, 80) || 'Website lead',
    Company: clip(body.business_name, 200) || 'Not provided',
    Description: lines.join('\n').slice(0, 32000),
  };
  if (first) lead.First_Name = clip(first, 40);
  if (email) lead.Email = email;
  if (phone) lead.Phone = phone;
  return lead;
}

export async function createZohoLead(env, body, type, page) {
  const token = await accessToken(env);
  const res = await fetch(LEADS_API, {
    method: 'POST',
    headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
    // trigger workflow so CRM rules (assignment, notification emails) run
    body: JSON.stringify({ data: [buildLead(body, type, page)], trigger: ['workflow'] }),
  });
  const j = await res.json().catch(() => ({}));
  const row = j.data && j.data[0];
  if (!res.ok || !row || row.code !== 'SUCCESS') {
    throw new Error(`Zoho lead create failed (${res.status}): ${JSON.stringify(row || j).slice(0, 300)}`);
  }
  return row.details && row.details.id;
}
