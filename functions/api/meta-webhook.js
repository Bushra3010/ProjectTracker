// Lead bot — Cloudflare Pages Function at /api/meta-webhook
//
// Meta calls this address the moment:
//   • someone fills in a Meta (Facebook / Instagram) lead form  → "leadgen" event
//   • someone sends a WhatsApp message to the business number   → "messages" event
// For a new person it adds a lead to the tracker (current month, stage New) and sends them the
// WhatsApp template for the service they asked about (lib/leadbot-config.js). Everything it does
// is written in the lead's history, so it shows in the tracker straight away.
// A message from someone who is already a lead is added to that lead's notes instead.
//
// Settings (Cloudflare → the Pages project → Settings → Variables and secrets). Never put them in code.
//   META_VERIFY_TOKEN       any phrase you choose; type the same one in the Meta app's webhook setup
//   META_APP_SECRET         Meta app → App settings → Basic → App secret (checks the call is from Meta)
//   META_ACCESS_TOKEN       system-user token with leads_retrieval + whatsapp_business_messaging
//   WHATSAPP_PHONE_NUMBER_ID  WhatsApp Manager → the business number's "Phone number ID"
//   SUPABASE_URL            same as in public/config.js
//   SUPABASE_SERVICE_KEY    Supabase → Project settings → API keys → secret key (server only!)
//   AUTO_WHATSAPP           optional: "off" = only add leads, send nothing
//   GRAPH_VERSION           optional: Meta Graph API version, default v23.0

import { SERVICES, FALLBACK, TEMPLATE_LANGUAGE, DEFAULT_COUNTRY_CODE } from '../../lib/leadbot-config.js';

const BOT = 'Lead bot';
const REQUIRED = ['META_VERIFY_TOKEN', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];

// ---------- the two entry points ----------

// Meta checks the address once when you save the webhook; ?check=1 shows which settings are filled in.
export async function onRequestGet({ request, env }) {
  const u = new URL(request.url);
  if (u.searchParams.get('hub.mode') === 'subscribe') {
    const ok = env.META_VERIFY_TOKEN && u.searchParams.get('hub.verify_token') === env.META_VERIFY_TOKEN;
    return ok ? new Response(u.searchParams.get('hub.challenge') || '', { status: 200 }) : new Response('Verify token does not match', { status: 403 });
  }
  if (u.searchParams.has('check')) {
    const settings = Object.fromEntries(REQUIRED.map((k) => [k, env[k] ? 'set' : 'MISSING']));
    return Response.json({ ready: REQUIRED.every((k) => env[k]), settings, autoWhatsApp: env.AUTO_WHATSAPP !== 'off' });
  }
  return new Response('Lead bot is here. Meta sends leads to this address.', { status: 200 });
}

export async function onRequestPost({ request, env, waitUntil }) {
  if (!REQUIRED.every((k) => env[k])) return new Response('Lead bot is not set up yet', { status: 503 });
  const raw = await request.text();
  if (!(await signatureOk(raw, request.headers.get('x-hub-signature-256'), env.META_APP_SECRET))) return new Response('Bad signature', { status: 401 });
  let body;
  try { body = JSON.parse(raw); } catch (e) { return new Response('Bad JSON', { status: 400 }); }
  // Answer Meta at once (it retries slow webhooks); do the work just after.
  const work = handle(body, env).catch((e) => console.error('lead bot failed:', e && e.stack || e));
  if (waitUntil) waitUntil(work); else await work;
  return new Response('ok', { status: 200 });
}

async function handle(body, env) {
  for (const entry of body.entry || []) {
    for (const ch of entry.changes || []) {
      if (body.object === 'page' && ch.field === 'leadgen') await onLeadForm(ch.value || {}, env);
      if (body.object === 'whatsapp_business_account' && ch.field === 'messages') {
        const v = ch.value || {};
        for (const m of v.messages || []) {
          const contact = (v.contacts || []).find((c) => c.wa_id === m.from) || (v.contacts || [])[0] || {};
          await onWhatsApp(m, contact, env);
        }
        // v.statuses (sent / delivered / read) are ignored
      }
    }
  }
}

// ---------- a Meta lead form was filled in ----------

async function onLeadForm(v, env) {
  const leadId = String(v.leadgen_id || ''); if (!leadId) return;
  const records = await listRecords(env);
  if (records.some((r) => r.metaLeadId === leadId)) return; // Meta sent it twice

  const lead = await fetchLead(leadId, env);
  const fields = Object.fromEntries((lead.field_data || []).map((f) => [f.name, (f.values || []).join(', ')]));
  const name = capName(fields.full_name || [fields.first_name, fields.last_name].filter(Boolean).join(' ')) || 'Meta lead';
  const phoneRaw = fields.phone_number || fields.phone || '';
  const email = fields.email || null;
  const STD = new Set(['full_name', 'first_name', 'last_name', 'phone_number', 'phone', 'email']);
  const answers = Object.entries(fields).filter(([k, val]) => !STD.has(k) && val).map(([k, val]) => `${pretty(k)}: ${val}`);
  const service = pickService([...answers, lead.ad_name, lead.adset_name, lead.campaign_name].filter(Boolean).join(' \n '));
  const where = [lead.campaign_name && `campaign “${lead.campaign_name}”`, lead.ad_name && `ad “${lead.ad_name}”`].filter(Boolean).join(', ');
  const wa = waNumber(phoneRaw);

  const existing = wa && records.find((r) => !r.deleted && last10(r.phone) === wa.slice(-10));
  if (existing) {
    await changeRecord(existing.id, env, (r) => {
      r.notes = r.notes || [];
      r.notes.push({ id: uid(), at: nowIso(), by: BOT, source: 'Meta form', text: `Filled in the Meta form again${where ? ` (${where})` : ''}.${answers.length ? '\n' + answers.join('\n') : ''}` });
      r.metaLeadId = r.metaLeadId || leadId;
    });
    return;
  }

  const r = newRecord({ name, phone: wa ? showPhone(wa) : phoneRaw || null, email, waId: wa, service, source: 'Meta form' });
  r.metaLeadId = leadId;
  r.requirement = [service.label, ...answers].join(' · ').slice(0, 500);
  log(r, 'created', { to: r.month, note: `New lead from a Meta form${where ? ` (${where})` : ''}` });
  await addRecord(r, env);
  await sendDetails(r.id, wa, name, service, env);
}

async function fetchLead(id, env) {
  const base = `https://graph.facebook.com/${env.GRAPH_VERSION || 'v23.0'}/${encodeURIComponent(id)}`;
  // Ask for the ad and campaign names too; if Meta refuses those, ask for the answers only.
  for (const fields of ['field_data,created_time,ad_name,adset_name,campaign_name,form_id', 'field_data,created_time']) {
    const res = await fetch(`${base}?fields=${fields}`, { headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}` } });
    if (res.ok) return res.json();
    if (fields.startsWith('field_data,created_time,')) continue;
    throw new Error(`Meta lead ${id}: ${await metaError(res)}`);
  }
}

// ---------- a WhatsApp message came in ----------

async function onWhatsApp(m, contact, env) {
  const wa = String(m.from || ''); if (!wa) return;
  const text = messageText(m);
  const ad = m.referral || null; // set when they tapped a "Click to WhatsApp" ad
  const records = await listRecords(env);
  const existing = records.find((r) => !r.deleted && (r.waId === wa || last10(r.phone) === wa.slice(-10)));

  if (existing) {
    await changeRecord(existing.id, env, (r) => {
      r.notes = r.notes || [];
      if (r.notes.some((n) => n.waMsgId === m.id)) return false; // Meta sent it twice
      r.notes.push({ id: uid(), at: nowIso(), by: contact.profile?.name || 'Client', source: 'WhatsApp', waMsgId: m.id, text: text || `(${m.type} message)` });
      r.waId = r.waId || wa;
    });
    return;
  }

  const name = capName(contact.profile?.name) || `WhatsApp lead (${showPhone(wa)})`;
  const service = pickService([text, ad?.headline, ad?.body].filter(Boolean).join(' \n '));
  const r = newRecord({ name, phone: showPhone(wa), email: null, waId: wa, service, source: ad ? 'WhatsApp ad' : 'WhatsApp' });
  r.requirement = service.label;
  if (text) r.notes.push({ id: uid(), at: nowIso(), by: name, source: 'WhatsApp', waMsgId: m.id, text });
  log(r, 'created', { to: r.month, note: ad ? `New lead from a WhatsApp ad${ad.headline ? ` (“${ad.headline}”)` : ''}` : 'New lead: messaged on WhatsApp' });
  await addRecord(r, env);
  await sendDetails(r.id, wa, name, service, env);
}

function messageText(m) {
  return (m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title
    || m.image?.caption || m.video?.caption || m.document?.caption || '').slice(0, 2000);
}

// ---------- WhatsApp reply ----------

async function sendDetails(recordId, wa, name, service, env) {
  if (env.AUTO_WHATSAPP === 'off') return;
  if (!wa) {
    await changeRecord(recordId, env, (r) => log(r, 'whatsapp_failed', { note: 'No phone number in the form, so no WhatsApp was sent' }));
    return;
  }
  const first = String(name).trim().split(/\s+/)[0] || 'there';
  const res = await fetch(`https://graph.facebook.com/${env.GRAPH_VERSION || 'v23.0'}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: wa, type: 'template',
      template: { name: service.template, language: { code: TEMPLATE_LANGUAGE }, components: [{ type: 'body', parameters: [{ type: 'text', text: first }] }] },
    }),
  });
  const ok = res.ok, why = ok ? '' : await metaError(res);
  await changeRecord(recordId, env, (r) => {
    if (ok) { log(r, 'whatsapp_sent', { note: `${service.label} details (template “${service.template}”)` }); r.autoWhatsAppAt = nowIso(); }
    else log(r, 'whatsapp_failed', { note: `Could not send the “${service.template}” WhatsApp: ${why}` });
  });
}

// ---------- tracker database (Supabase, server-side key) ----------

async function sb(env, path, init = {}) {
  const key = env.SUPABASE_SERVICE_KEY;
  const headers = { apikey: key, 'Content-Type': 'application/json', ...(init.headers || {}) };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`; // older JWT-style service_role key
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${path}`, { ...init, headers });
  if (!res.ok) { const t = await res.text(); const e = new Error(`Database: ${res.status} ${t.slice(0, 300)}`); e.status = res.status; e.body = t; throw e; }
  const t = await res.text(); // inserts with return=minimal answer with an empty body
  return t ? JSON.parse(t) : null;
}

async function listRecords(env) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = await sb(env, `items?kind=eq.records&select=id,phone:data->>phone,waId:data->>waId,metaLeadId:data->>metaLeadId,deleted:data->deleted&order=id&offset=${from}&limit=1000`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

async function addRecord(r, env) {
  try { await sb(env, 'items', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ id: r.id, kind: 'records', data: r, updated_by: BOT }) }); }
  catch (e) {
    if (!/looks like a password/i.test(e.body || '')) throw e;
    // The client wrote something the database treats as a password: keep the lead, drop the text.
    r.notes = r.notes.map((n) => ({ ...n, text: '(message hidden: it looked like a password or key)' }));
    await sb(env, 'items', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ id: r.id, kind: 'records', data: r, updated_by: BOT }) });
  }
}

// Read → change → save only if nobody saved in between (same "version" check the tracker uses).
async function changeRecord(id, env, fn) {
  for (let tries = 0; tries < 4; tries++) {
    const [row] = await sb(env, `items?id=eq.${encodeURIComponent(id)}&select=data,version`);
    if (!row) return;
    const data = row.data;
    if (fn(data) === false) return;
    data.updatedAt = nowIso();
    let saved;
    try { saved = await sb(env, `items?id=eq.${encodeURIComponent(id)}&version=eq.${row.version}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ data, updated_by: BOT }) }); }
    catch (e) {
      if (!/looks like a password/i.test(e.body || '')) throw e;
      return console.error('lead bot: a note was refused because it looked like a password; lead', id);
    }
    if (saved && saved.length) return;
  }
  throw new Error(`Lead ${id} kept changing; gave up saving`);
}

// ---------- helpers ----------

function newRecord({ name, phone, email, waId, service, source }) {
  const d = istDate();
  return { id: uid(), name, phone, email, requirement: null, source, month: d.slice(0, 7), date: d, stage: 'New', nextStep: null, followUp: null,
    progress: null, dealAmount: null, payments: [], notes: [], credentials: [], history: [], createdAt: nowIso(), updatedAt: nowIso(), waId: waId || null, service: service.key };
}
function log(r, type, extra) { (r.history = r.history || []).push({ at: nowIso(), type, by: BOT, ...extra }); }

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KW = SERVICES.map((s) => ({ s, res: s.keywords.map((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(k.toLowerCase())}(?=$|[^\\p{L}\\p{N}])`, 'u')) }));
export function pickService(text) {
  const t = String(text || '').toLowerCase();
  let best = null, bestN = 0;
  for (const { s, res } of KW) { const n = res.filter((re) => re.test(t)).length; if (n > bestN) { best = s; bestN = n; } }
  return best || FALLBACK;
}

// "+91 98765-43210" / "098765 43210" / "9876543210" → "919876543210" (WhatsApp wants digits with country code)
export function waNumber(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = DEFAULT_COUNTRY_CODE + d;
  return d.length >= 11 && d.length <= 15 ? d : null;
}
const showPhone = (wa) => (wa.length === 12 && wa.startsWith('91') ? `+91 ${wa.slice(2, 7)} ${wa.slice(7)}` : `+${wa}`);
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10) || null;
// "ravi kumar" → "Ravi Kumar" (the tracker shows names this way); capitals already typed stay
const capName = (s) => String(s || '').trim().replace(/(^|[\s\-])(\p{Ll})/gu, (m, pre, c) => pre + c.toUpperCase());
const pretty = (k) => k.replace(/[_?]+/g, ' ').trim().replace(/^\w/, (c) => c.toUpperCase());
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join('').slice(0, 10);
const nowIso = () => new Date().toISOString();
const istDate = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // India date, whatever the server clock's zone

async function metaError(res) {
  let msg;
  try { const j = await res.json(); msg = (j.error && (j.error.error_user_msg || j.error.message)) || `HTTP ${res.status}`; } catch (e) { msg = `HTTP ${res.status}`; }
  // e.g. "access token - Session expired" would trip the database's password check: drop the dash.
  return String(msg).slice(0, 300).replace(/(pass(word)?|secret|token|key)\s*[:=–-]+/gi, '$1');
}

async function signatureOk(raw, header, secret) {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const want = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7).toLowerCase();
  if (got.length !== want.length) return false;
  let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}
