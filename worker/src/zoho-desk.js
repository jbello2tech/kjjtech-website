// Zoho Desk: open a ticket for each website lead.
// Uses the same Self Client token as zoho-crm.js. The refresh token needs these scopes:
//   ZohoCRM.modules.leads.CREATE,Desk.tickets.CREATE,Desk.contacts.CREATE,Desk.contacts.READ,Desk.basic.READ
// Desk org and department are looked up once and cached in the D1 `kv` table.
// Optional overrides: ZOHO_DESK_ORG_ID, ZOHO_DESK_DEPARTMENT_ID (worker vars).

import { accessToken, FORM_LABELS } from './zoho-crm.js';

const DESK_API = 'https://desk.zoho.com/api/v1';

async function kvGet(env, key) {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}
async function kvSet(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, value).run();
}

async function deskGet(token, path, orgId) {
  const headers = { Authorization: `Zoho-oauthtoken ${token}` };
  if (orgId) headers.orgId = orgId;
  const res = await fetch(`${DESK_API}${path}`, { headers });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Zoho Desk ${path} failed (${res.status}): ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}

async function deskIds(env, token) {
  let orgId = env.ZOHO_DESK_ORG_ID || await kvGet(env, 'zoho_desk_org_id');
  if (!orgId) {
    const j = await deskGet(token, '/organizations');
    const org = (j.data || [])[0];
    if (!org) throw new Error('Zoho Desk: no organization found');
    orgId = String(org.id);
    await kvSet(env, 'zoho_desk_org_id', orgId);
  }
  let deptId = env.ZOHO_DESK_DEPARTMENT_ID || await kvGet(env, 'zoho_desk_department_id');
  if (!deptId) {
    const j = await deskGet(token, '/departments?isEnabled=true&limit=50', orgId);
    const depts = j.data || [];
    const dept = depts.find(d => d.isDefault) || depts[0];
    if (!dept) throw new Error('Zoho Desk: no department found');
    deptId = String(dept.id);
    await kvSet(env, 'zoho_desk_department_id', deptId);
  }
  return { orgId, deptId };
}

// lead: the object from buildLead(); crmUrl: link to the CRM lead, if created
export async function createDeskTicket(env, lead, type, crmUrl) {
  const token = await accessToken(env);
  const { orgId, deptId } = await deskIds(env, token);
  const who = [lead.First_Name, lead.Last_Name].filter(Boolean).join(' ');
  const contact = { lastName: lead.Last_Name };
  if (lead.First_Name) contact.firstName = lead.First_Name;
  if (lead.Email) contact.email = lead.Email;
  if (lead.Phone) contact.phone = lead.Phone;

  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let description = esc(lead.Description).replace(/\n/g, '<br>');
  if (lead.Company && lead.Company !== 'Not provided') description = `Company: ${esc(lead.Company)}<br>` + description;
  if (crmUrl) description += `<br><br><a href="${crmUrl}">Open the lead in Zoho CRM</a>`;

  const ticket = {
    subject: `Website: ${FORM_LABELS[type] || type} from ${who}`.slice(0, 255),
    departmentId: deptId,
    contact,
    description,
    channel: 'Web',
    priority: type === 'quick_question' ? 'Medium' : 'High',
  };
  if (lead.Email) ticket.email = lead.Email;
  if (lead.Phone) ticket.phone = lead.Phone;

  const res = await fetch(`${DESK_API}/tickets`, {
    method: 'POST',
    headers: { Authorization: `Zoho-oauthtoken ${token}`, orgId, 'Content-Type': 'application/json' },
    body: JSON.stringify(ticket),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.id) throw new Error(`Zoho Desk ticket failed (${res.status}): ${JSON.stringify(j).slice(0, 300)}`);
  return { id: j.id, number: j.ticketNumber, url: j.webUrl };
}
