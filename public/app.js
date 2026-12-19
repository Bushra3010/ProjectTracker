/* Foundly Tracker — single-page app. Data lives in Supabase (table public.items); see supabase/schema.sql. */
'use strict';

const STAGES = ['New', 'Contacted', 'Meeting', 'Proposal', 'Almost Done', 'Won', 'Lost'];
const OPEN_STAGES = ['New', 'Contacted', 'Meeting', 'Proposal', 'Almost Done'];
const PROGRESS = ['Yet to begin', 'In progress', 'Testing', 'Done', 'On hold'];
const CRED_STATUS = ['Move to vault', 'In vault – rotate', 'In vault & rotated'];
const CRED_DONE = 'In vault & rotated';

// Same rules as the database trigger in supabase/schema.sql — passwords and keys never get stored here.
const SECRET_PATTERNS = [
  /(pass(word)?|pswrd|pswd|pwd|secret|token|api[\s_-]?key)\s*[:=\-–]\s*\S+/i,
  /\b(rzp|sk|pk|rk)_(live|test)_[A-Za-z0-9]{6,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\beyJ[\w-]{10,}\.[\w-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const looksSecret = (s) => typeof s === 'string' && SECRET_PATTERNS.some((p) => p.test(s));

// ---------- password vault (encrypted in the browser) ----------
// Each password is encrypted with AES-256-GCM, using a key made from the team's vault passphrase
// (PBKDF2-SHA256, 310,000 rounds, its own random salt). Only the scrambled result is saved, written
// as hex, so Supabase never holds a readable password. The passphrase itself is never saved
// anywhere: it lives in this tab's memory until you lock the vault, sign out or close the tab.
const VAULT_ROUNDS = 310000;
let vaultPass = null, vaultTimer = null;
const keyCache = new Map();
const toHex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
async function vaultKey(pass, saltHex) {
  const k = pass + '|' + saltHex;
  if (!keyCache.has(k)) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    keyCache.set(k, await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: VAULT_ROUNDS }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
  }
  return keyCache.get(k);
}
async function encryptSecret(plain, pass) {
  const salt = toHex(crypto.getRandomValues(new Uint8Array(16))), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await vaultKey(pass, salt), new TextEncoder().encode(plain));
  return { v: 1, salt, iv: toHex(iv), ct: toHex(ct) };
}
async function decryptSecret(enc, pass) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromHex(enc.iv) }, await vaultKey(pass, enc.salt), fromHex(enc.ct));
  return new TextDecoder().decode(pt);
}
const syncLockBtn = () => { const b = document.getElementById('lockVault'); if (b) b.hidden = !vaultPass; };
function lockVault() { vaultPass = null; keyCache.clear(); clearTimeout(vaultTimer); if (ui && ui.view === 'credentials') render(); }
const touchVault = () => { clearTimeout(vaultTimer); vaultTimer = setTimeout(() => { lockVault(); toast('Password vault locked after 15 minutes'); }, 15 * 60 * 1000); };

let db = null;
const ui = { projView: (() => { try { return localStorage.getItem('tracker-projview') || 'board'; } catch (e) { return 'board'; } })(), view: 'dashboard', month: null, stage: 'all', search: '', projMonth: 'all', openId: null, selected: new Set() };

// ---------- helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 12);
const nowIso = () => new Date().toISOString();
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }; // local date, not UTC
const thisMonth = () => today().slice(0, 7);
const money = (n) => (n == null || n === '' || isNaN(n) ? '—' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 }));
// short Indian-style amounts for tight spaces: ₹8.5K, ₹1.2L, ₹2.1Cr
const moneyShort = (n) => { n = +n || 0; if (!n) return '₹0'; const f = (x) => (Math.round(x * 10) / 10).toString(); return n >= 1e7 ? `₹${f(n / 1e7)}Cr` : n >= 1e5 ? `₹${f(n / 1e5)}L` : n >= 1e3 ? `₹${f(n / 1e3)}K` : `₹${n}`; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => (m ? `${MONTHS[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}` : '—');
const addMonths = (m, n) => { const d = new Date(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const when = (iso) => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + (iso.length > 10 ? ' ' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : ''); };
const paid = (r) => (r.payments || []).reduce((s, p) => s + (+p.amount || 0), 0);
const isProject = (r) => r.stage === 'Won';
const byId = (id) => db.records.find((r) => r.id === id);
// Names start each word with a capital: "abhijeet ambade" → "Abhijeet Ambade". Small joining words (and, of, to…) stay small
// unless they come first, and letters already in capitals stay as they are ("NGO", "CRM").
const SMALL_WORDS = new Set(['and', 'or', 'of', 'the', 'to', 'for', 'in', 'on', 'at', 'by', 'a', 'an']);
const capName = (s) => (typeof s === 'string' ? s.replace(/(^|[\s(\-–/&,])(\p{Ll}[\p{L}\p{N}'’.]*)/gu, (m, pre, w, i) => (i > 0 && SMALL_WORDS.has(w) ? m : pre + w[0].toUpperCase() + w.slice(1))) : s);
const NAME_FIELDS = { records: ['name'], apps: ['app', 'client'], retainers: ['client'] };
const capFields = (kind, o) => { (NAME_FIELDS[kind] || []).forEach((k) => { if (typeof o[k] === 'string') o[k] = capName(o[k]); }); return o; };
const pillClass = (s) => String(s).replace(/\s/g, '');
const stageCls = (s) => 's-' + pillClass(s || 'New');
const progCls = (p) => 'p-' + pillClass(p || 'Yet to begin');
const AV = ['#6a4ce2,#ee7fac', '#257de0,#00b894', '#f47230,#f2a600', '#00b894,#7bd88f', '#ec4647,#f47230', '#6a4ce2,#257de0', '#ee7fac,#f2a600'];
const avatar = (name) => {
  const n = String(name || '?').trim(); let h = 0; for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const ini = n.split(/[\s\-–]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  return `<span class="avatar" style="background:linear-gradient(135deg,${AV[h % AV.length]})">${esc(ini)}</span>`;
};
const SVG = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON = {
  leads: SVG('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'),
  rocket: SVG('<path d="M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.2 2.2 0 0 0-2.9-.1z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.9A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22.4 22.4 0 0 1-4 2z"/>'),
  trophy: SVG('<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.7V17c0 .6-.5 1-1 1.2C7.8 18.8 7 20.2 7 22M14 14.7V17c0 .6.5 1 1 1.2 1.2.5 2 2 2 3.8"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2z"/>'),
  wallet: SVG('<path d="M20 12V8H6a2 2 0 0 1 0-4h12v4"/><path d="M4 6v12a2 2 0 0 0 2 2h14v-4"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/>'),
  clock: SVG('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
  repeat: SVG('<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'),
  bell: SVG('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>'),
  lock: SVG('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  chart: SVG('<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-6"/>'),
};
const STAGE_TONE = { New: 'gray', Contacted: 'blue', Meeting: 'violet', Proposal: 'yellow', 'Almost Done': 'orange', Won: 'green', Lost: 'red' };
const PROG_TONE = { 'Yet to begin': 'gray', 'In progress': 'blue', Testing: 'violet', Done: 'green', 'On hold': 'orange' };

// hover tooltip used by the charts
function bindTips(root) {
  const tip = $('#tip');
  root.querySelectorAll('[data-tip]').forEach((el) => {
    el.addEventListener('mouseenter', () => { tip.innerHTML = el.dataset.tip; tip.hidden = false; });
    el.addEventListener('mousemove', (e) => { tip.style.left = e.clientX + 'px'; tip.style.top = e.clientY + 'px'; });
    el.addEventListener('mouseleave', () => (tip.hidden = true));
  });
}
// numbers that count up when a screen first opens
function countUp(root) {
  root.querySelectorAll('[data-n]').forEach((el) => {
    const end = +el.dataset.n, isMoney = el.dataset.fmt === 'money', t0 = performance.now(), dur = 700;
    if (!end || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const step = (t) => { const k = Math.min(1, (t - t0) / dur), v = end * (1 - Math.pow(1 - k, 3)); el.textContent = isMoney ? money(Math.round(v)) : Math.round(v); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}
// a small burst of confetti when a lead is won
function celebrate(name) {
  toast(`🎉 ${name} is now a project`);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const colors = ['#d5fb74', '#6a4ce2', '#ee7fac', '#00b894', '#f2a600', '#257de0', '#f47230'];
  for (let i = 0; i < 90; i++) {
    const c = document.createElement('i'); c.className = 'confetti';
    c.style.background = colors[i % colors.length];
    document.body.appendChild(c);
    const x0 = innerWidth / 2, y0 = innerHeight * 0.35, a = Math.random() * Math.PI * 2, v = 180 + Math.random() * 320;
    c.animate([{ transform: `translate(${x0}px,${y0}px) rotate(0)`, opacity: 1 },
      { transform: `translate(${x0 + Math.cos(a) * v}px,${y0 + Math.sin(a) * v * 0.6 + 380}px) rotate(${Math.random() * 720}deg)`, opacity: 0 }],
      { duration: 1100 + Math.random() * 700, easing: 'cubic-bezier(.2,.7,.4,1)' }).onfinish = () => c.remove();
  }
}
function setTheme(t) { document.documentElement.dataset.theme = t; try { localStorage.setItem('tracker-theme', t); } catch (e) {} }

function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 6000 : 2500);
}

function guard(value) {
  if (looksSecret(value)) {
    toast('That looks like a password or API key, so it was not saved. Put it in your password manager and note only where it lives (e.g. "Bitwarden › Clients › Name").', true);
    return false;
  }
  return true;
}

// ---------- persistence (Supabase) ----------
// Every lead, retainer, expense… is one row in public.items: { id, kind, data, version }.
// Saving only sends the rows that changed. "version" stops two people silently overwriting each other.
const KINDS = ['records', 'retainers', 'marketing', 'expenses', 'todos', 'accounts', 'apps'];
// The Bin: a deleted lead stays in the database as a normal 'records' row with a "deleted" stamp
// ({ at, by, reason }). In memory it lives in db.bin instead of db.records, so no screen, total or
// Excel sheet counts it — only the Bin tab shows it, where it can be restored or deleted forever.
const homeOf = (kind, o) => (kind === 'records' && o.deleted ? db.bin : db[kind]);
const cfg = window.TRACKER_CONFIG || {};
const sb = window.supabase && cfg.SUPABASE_URL && !cfg.SUPABASE_URL.includes('YOUR-PROJECT') ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;
let me = null; // signed-in user's email
const meName = () => (me || '').split('@')[0];
// First name for the greeting: "bushra.khan.network@…" → "Bushra". Emails that don't spell the
// name are matched by a SHA-256 fingerprint so no address is written in this public code.
const NAME_BY_HASH = { '6186c10adb4f70e619568b1a21ff187e8c85b5f1299ca3ff69d7dfc41192869e': 'Alok' };
let myFirstName = null;
const guessFirstName = (email) => { const w = (email || '').split('@')[0].split(/[._\-+]/)[0].replace(/\d+/g, ''); return w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : 'there'; };
async function loadFirstName() {
  myFirstName = guessFirstName(me);
  try { const h = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode((me || '').trim().toLowerCase()))); if (NAME_BY_HASH[h]) myFirstName = NAME_BY_HASH[h]; } catch (e) {}
}
const firstName = () => myFirstName || guessFirstName(me);
const kindOf = new WeakMap(); // object -> kind
const versionOf = new WeakMap(); // object -> db version it was loaded/saved at
const dirty = new Set();
let saveTimer = null, saving = false;

function setSaveState(text, err = false) { const el = $('#saveState'); el.textContent = text; el.className = 'savestate' + (err ? ' err' : ''); }

function track(kind, obj, version) { capFields(kind, obj); kindOf.set(obj, kind); if (version != null) versionOf.set(obj, version); return obj; }
function addItem(kind, obj) { db[kind].push(track(kind, obj)); save(obj); return obj; }

function save(...objs) {
  objs.forEach((o) => o && dirty.add(o));
  setSaveState('Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 400);
}

async function flush() {
  if (saving) { saveTimer = setTimeout(flush, 300); return; }
  saving = true;
  const batch = [...dirty]; dirty.clear();
  let failed = 0;
  for (const obj of batch) {
    const kind = kindOf.get(obj);
    if (!kind || !(db[kind].includes(obj) || db.bin.includes(obj))) continue; // deleted meanwhile
    const data = JSON.parse(JSON.stringify(obj));
    try {
      if (!versionOf.has(obj)) {
        const { data: row, error } = await sb.from('items').insert({ id: obj.id, kind, data }).select('version').single();
        if (error) throw error;
        versionOf.set(obj, row.version);
      } else {
        const { data: rows, error } = await sb.from('items').update({ data }).eq('id', obj.id).eq('version', versionOf.get(obj)).select('version');
        if (error) throw error;
        if (!rows.length) { await resolveConflict(obj, kind); continue; }
        versionOf.set(obj, rows[0].version);
      }
    } catch (e) {
      failed++;
      const msg = /password or API key/.test(e.message) ? e.message : 'Save failed: ' + e.message;
      toast(msg, true);
      if (/password or API key/.test(e.message)) await reloadItem(obj, kind); else dirty.add(obj);
    }
  }
  saving = false;
  if (failed && dirty.size) { setSaveState('Not saved — retrying…', true); saveTimer = setTimeout(flush, 5000); }
  else if (!failed) { setSaveState('Saved ' + new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })); keepOfflineCopy(); }
}

// Someone else saved this item since we loaded it: show their version, ask to redo.
async function resolveConflict(obj, kind) {
  const fresh = await reloadItem(obj, kind);
  const name = fresh ? fresh.name || fresh.app || fresh.client || fresh.platform || fresh.item || fresh.text || fresh.label : 'This item';
  toast(`${name || 'This item'} was changed by your teammate at the same moment. Their version is shown now — please make your change again.`, true);
}
async function reloadItem(obj, kind) {
  const { data: row } = await sb.from('items').select('*').eq('id', obj.id).maybeSingle();
  const list = db.bin.includes(obj) ? db.bin : db[kind], i = list.indexOf(obj);
  if (!row) { if (i >= 0) list.splice(i, 1); render(); return null; }
  const fresh = track(kind, row.data, row.version), dest = homeOf(kind, fresh);
  if (dest === list && i >= 0) list[i] = fresh; else { if (i >= 0) list.splice(i, 1); dest.push(fresh); }
  render();
  return fresh;
}

async function removeItem(kind, obj) {
  db[kind] = db[kind].filter((x) => x !== obj); db.bin = db.bin.filter((x) => x !== obj); dirty.delete(obj);
  if (!versionOf.has(obj)) return;
  const { error } = await sb.from('items').delete().eq('id', obj.id);
  if (error) { toast('Delete failed: ' + error.message, true); await reloadItem(obj, kind); }
  keepOfflineCopy();
}

async function loadAll() {
  const fresh = Object.fromEntries(KINDS.map((k) => [k, []])); fresh.bin = [];
  for (let from = 0; ; from += 1000) {
    const { data: rows, error } = await sb.from('items').select('id,kind,data,version').order('id').range(from, from + 999);
    if (error) throw error;
    rows.forEach((row) => fresh[row.kind] && (row.kind === 'records' && row.data.deleted ? fresh.bin : fresh[row.kind]).push(track(row.kind, row.data, row.version)));
    if (rows.length < 1000) break;
  }
  db = fresh;
}

// Live updates from the other person.
let pendingRender = false;
function renderSoon() {
  const a = document.activeElement;
  if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName) && !$('#login').contains(a)) {
    if (!pendingRender) { pendingRender = true; a.addEventListener('blur', () => { pendingRender = false; render(); }, { once: true }); }
  } else render();
}
function applyRemote(payload) {
  const row = payload.new && payload.new.id ? payload.new : null;
  if (payload.eventType === 'DELETE') {
    const id = payload.old && payload.old.id;
    KINDS.concat('bin').forEach((k) => (db[k] = db[k].filter((x) => x.id !== id))); keepOfflineCopy();
    if (ui.openId === id) ui.openId = null;
    return renderSoon();
  }
  if (!row || !db[row.kind]) return;
  const dest = homeOf(row.kind, row.data);
  const list = row.kind === 'records' && db.bin.some((x) => x.id === row.id) ? db.bin : db[row.kind], i = list.findIndex((x) => x.id === row.id);
  if (i >= 0) {
    const local = list[i];
    if ((versionOf.get(local) || 0) >= row.version || dirty.has(local)) return; // ours, or we have unsaved edits (conflict check handles it)
    const fresh = track(row.kind, row.data, row.version);
    if (dest === list) list[i] = fresh; else { list.splice(i, 1); dest.push(fresh); if (dest === db.bin && ui.openId === row.id) { ui.openId = null; $('#drawer').hidden = true; } } // teammate binned or restored it
  } else dest.push(track(row.kind, row.data, row.version));
  keepOfflineCopy();
  renderSoon();
}

function downloadBackup() {
  const { bin, ...live } = db; // binned leads go back in with the records (they keep their "deleted" stamp), so a restore keeps the Bin
  const blob = new Blob([JSON.stringify({ exportedAt: nowIso(), exportedBy: me, ...live, records: [...db.records, ...bin] }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `foundly-tracker-backup-${today()}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Excel export (.xlsx, written in the browser — no library) ----------
// One readable sheet per section. Credentials list IDs only, never passwords.
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zipStore(files) { // files: [{ name, text }] → Blob (stored, no compression)
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, 0, 2], [12, 0x21, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]]
      .forEach(([o, v, n]) => (n === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true)));
    parts.push(h, name, data);
    const c = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, 0, 2], [14, 0x21, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, off, 4]]
      .forEach(([o, v, n]) => (n === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true)));
    central.push(c, name);
    off += 30 + name.length + data.length;
  }
  const size = central.reduce((n, x) => n + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, off, 4]].forEach(([o, v, n]) => (n === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true)));
  return new Blob([...parts, ...central, e], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
const xesc = (v) => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
const isoSerial = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? (Date.UTC(+m[1], m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000 : null; };
// cols: [{ h: header, t: 'text' | 'money' | 'date' | 'num', w: width }]
function sheetXml(cols, rows) {
  const cell = (v, c, r, ci) => {
    const ref = colName(ci) + r;
    if (v == null || v === '') return '';
    if (c.t === 'date') { const n = isoSerial(v); if (n != null) return `<c r="${ref}" s="3"><v>${n}</v></c>`; }
    if ((c.t === 'money' || c.t === 'num') && Number.isFinite(+v)) return `<c r="${ref}" s="${c.t === 'money' ? 2 : 0}"><v>${+v}</v></c>`;
    return `<c r="${ref}" t="inlineStr" s="4"><is><t xml:space="preserve">${xesc(v)}</t></is></c>`;
  };
  const head = `<row r="1">${cols.map((c, i) => `<c r="${colName(i)}1" t="inlineStr" s="1"><is><t>${xesc(c.h)}</t></is></c>`).join('')}</row>`;
  const body = rows.map((row, ri) => `<row r="${ri + 2}">${row.map((v, ci) => cell(v, cols[ci], ri + 2, ci)).join('')}</row>`).join('');
  const last = colName(cols.length - 1) + Math.max(1, rows.length + 1);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.w || 16}" customWidth="1"/>`).join('')}</cols>
<sheetData>${head}${body}</sheetData>${rows.length ? `<autoFilter ref="A1:${last}"/>` : ''}</worksheet>`;
}
function buildWorkbook(sheets) { // sheets: [{ name, cols, rows }]
  const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const wb = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((sh, i) => `<sheet name="${xesc(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;₹&quot;#,##0"/><numFmt numFmtId="165" formatCode="dd mmm yyyy"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF20221E"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  return zipStore([{ name: '[Content_Types].xml', text: ct }, { name: '_rels/.rels', text: rels }, { name: 'xl/workbook.xml', text: wb }, { name: 'xl/_rels/workbook.xml.rels', text: wbRels }, { name: 'xl/styles.xml', text: styles },
    ...sheets.map((sh, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text: sheetXml(sh.cols, sh.rows) }))]);
}
// ---------- Excel: one sheet list used for both Download Excel and Import Excel ----------
// Every editable sheet ends with a "Row ID" column, so an edited file can be matched back to the
// tracker. Rows without a Row ID are new. Rows deleted in Excel are never deleted here.
const ROW_ID = 'Row ID (leave as is)';
const pad2 = (n) => String(n).padStart(2, '0');
const monthNo = (w) => MONTHS.findIndex((x) => x.toLowerCase() === String(w).slice(0, 3).toLowerCase());
const XL = { // Excel cell → tracker value. Throws with a short reason when the cell can't be read.
  text: (v) => { if (v == null || v === '') return null; const t = String(v).trim(); return t || null; },
  money: (v) => { if (v == null || v === '') return null; const n = typeof v === 'number' ? v : +String(v).replace(/[₹,\s]|rs\.?|inr/gi, ''); if (!Number.isFinite(n)) throw new Error('should be a number'); return Math.round(n * 100) / 100; },
  date: (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
    const t = String(v).trim(); let m;
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t))) return `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`; // day/month/year
    if ((m = /^(\d{1,2})[\s-]+([A-Za-z]+)[\s,-]+(\d{4})$/.exec(t)) && monthNo(m[2]) >= 0) return `${m[3]}-${pad2(monthNo(m[2]) + 1)}-${pad2(m[1])}`;
    throw new Error('should be a date like 19 Dec 2026');
  },
  month: (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return XL.date(v).slice(0, 7);
    const t = String(v).trim(); let m;
    if ((m = /^(\d{4})-(\d{1,2})/.exec(t))) return `${m[1]}-${pad2(m[2])}`;
    if ((m = /^([A-Za-z]+)[\s'-]+(\d{2}|\d{4})$/.exec(t)) && monthNo(m[1]) >= 0) return `${m[2].length === 2 ? '20' + m[2] : m[2]}-${pad2(monthNo(m[1]) + 1)}`;
    throw new Error('should be a month like Dec 2026');
  },
  yes: (v) => { if (v === true || v === false) return v; const t = String(v ?? '').trim().toLowerCase(); if (['yes', 'y', 'true', '1', 'done', '✓'].includes(t)) return true; if (['no', 'n', 'false', '0', ''].includes(t)) return false; throw new Error('should be Yes or No'); },
};
const oneOf = (list) => (v) => { if (v == null || v === '') return null; const f = list.find((x) => x.toLowerCase() === String(v).trim().toLowerCase()); if (!f) throw new Error(`should be one of: ${list.join(', ')}`); return f; };
// c(header, field, parse, width, extra): parse picks both how it's read back and how it's written
const xc = (h, field, p = 'text', w = 16, extra = {}) => ({ h, field, p: typeof p === 'function' ? p : XL[p], t: p === 'money' ? 'money' : p === 'date' ? 'date' : 'text', w, ...extra });
const ro = (h, get, t = 'text', w = 12) => ({ h, get, t, w, ro: true });
const yesCol = (h, field, w = 8) => xc(h, field, 'yes', w, { get: (o) => (o[field] ? 'Yes' : 'No') });
const lc = (v) => String(v ?? '').trim().toLowerCase();

function excelSheets(d) {
  const recs = [...d.records].sort((a, b) => (b.month || '').localeCompare(a.month || '') || (a.name || '').localeCompare(b.name || ''));
  const projects = recs.filter(isProject);
  const apps = [...d.apps].sort((a, b) => (a.client || '').localeCompare(b.client || '') || (a.app || '').localeCompare(b.app || ''));
  const findRec = (name) => d.records.find((r) => lc(r.name) === lc(name));
  const findApp = (name, client) => d.apps.find((a) => lc(a.app) === lc(name) && (!client || lc(a.client) === lc(client))) || d.apps.find((a) => lc(a.app) === lc(name));
  const lastNote = (r) => (r.notes || []).slice(-1)[0]?.text ?? null;
  const idCol = { h: ROW_ID, get: (o) => o.id, w: 14, id: true };
  return [
    { name: 'Leads', kind: 'records', key: ['name', 'month'],
      rows: () => recs.map((r) => ({ o: r, p: r })),
      cols: [xc('Month', 'month', 'month', 11, { get: (r) => (r.month ? monthLabel(r.month) : null) }), xc('Lead', 'name', 'text', 30, { need: true }), xc('Stage', 'stage', oneOf(STAGES), 13),
        xc('Progress (projects)', 'progress', oneOf(PROGRESS), 17, { keepEmpty: true }), xc('Phone', 'phone', 'text', 15), xc('Email', 'email', 'text', 28), xc('Requirement', 'requirement', 'text', 30),
        xc('Source', 'source', 'text', 16), xc('Deal', 'dealAmount', 'money', 12), xc('Next step', 'nextStep', 'text', 30), xc('Follow-up', 'followUp', 'date', 13),
        xc('Latest note', 'note', 'text', 40, { get: lastNote, noClear: true }), idCol],
      create: () => ({ id: uid(), name: null, phone: null, email: null, requirement: null, source: 'Manual', month: thisMonth(), date: today(), stage: 'New', nextStep: null, followUp: null,
        progress: null, dealAmount: null, payments: [], notes: [], credentials: [], history: [], createdAt: nowIso(), updatedAt: nowIso() }) },
    { name: 'Projects', ro: true, rows: () => projects.map((r) => ({ o: r })),
      cols: [ro('Month', (r) => monthLabel(r.month), 'text', 11), ro('Project', (r) => r.name, 'text', 30), ro('Progress', (r) => r.progress, 'text', 14), ro('Deal', (r) => r.dealAmount, 'money'),
        ro('Collected', paid, 'money'), ro('Outstanding', (r) => Math.max(0, (+r.dealAmount || 0) - paid(r)), 'money'), ro('Phone', (r) => r.phone, 'text', 15), ro('Email', (r) => r.email, 'text', 28)] },
    { name: 'Project payments', kind: 'records', key: ['date', 'amount', 'note'], list: 'payments',
      rows: () => projects.flatMap((r) => (r.payments || []).map((pay) => ({ o: pay, p: r }))),
      parent: (v) => (v.parentId && d.records.find((r) => r.id === v.parentId)) || findRec(v.parentName), parentWord: 'project',
      cols: [{ ...xc('Project', null, 'text', 30), get: (o, r) => r.name, parentName: true }, xc('Date', 'date', 'date', 13), xc('Amount', 'amount', 'money', 12, { need: true }), xc('Note', 'note', 'text', 40),
        idCol, { h: 'Project ID (leave as is)', get: (o, r) => r.id, w: 14, parentId: true }] },
    { name: 'Play Store apps', kind: 'apps', key: ['client', 'app'],
      rows: () => apps.map((a) => ({ o: a, p: a })),
      cols: [xc('Client', 'client', 'text', 24), xc('App', 'app', 'text', 28, { need: true }), xc('Status', 'status', oneOf(APP_STATUS), 12), xc('Live date', 'liveDate', 'date', 13),
        xc('Publish fee', 'publishFee', 'money', 12), xc('Weekly fee', 'weeklyFee', 'money', 12), xc('Weekly from', 'weeklyStart', 'date', 13), xc('Weekly stopped', 'weeklyEnd', 'date', 14),
        xc('Transfer fee', 'transferFee', 'money', 12), xc('Transferred on', 'transferDate', 'date', 14), ro('Received', (a) => appPaid(a), 'money'), ro('To collect', (a) => appDue(a).total, 'money'),
        xc('Notes', 'notes', 'text', 30), idCol],
      create: () => ({ id: uid(), app: null, client: null, status: 'Building', liveDate: null, publishFee: null, weeklyFee: null, weeklyStart: null, weeklyEnd: null, transferFee: null, transferDate: null, notes: null, payments: [], history: [] }) },
    { name: 'App payments', kind: 'apps', key: ['date', 'type', 'amount'], list: 'payments',
      rows: () => apps.flatMap((a) => (a.payments || []).map((pay) => ({ o: pay, p: a }))).sort((x, y) => (y.o.date || '').localeCompare(x.o.date || '')),
      parent: (v) => (v.parentId && d.apps.find((a) => a.id === v.parentId)) || findApp(v.parentName, v.parentClient), parentWord: 'app',
      cols: [{ ...xc('Client', null, 'text', 24), get: (o, a) => a.client, parentClient: true }, { ...xc('App', null, 'text', 28), get: (o, a) => a.app, parentName: true },
        xc('Date', 'date', 'date', 13), xc('Type', 'type', oneOf(PAY_TYPES), 11), xc('Amount', 'amount', 'money', 12, { need: true }), xc('Note', 'note', 'text', 30),
        idCol, { h: 'App ID (leave as is)', get: (o, a) => a.id, w: 14, parentId: true }] },
    { name: 'Retainers', kind: 'retainers', key: ['client', 'service'], rows: () => d.retainers.map((o) => ({ o, p: o })),
      cols: [xc('Client', 'client', 'text', 28, { need: true }), xc('Service', 'service', 'text', 32), xc('Per month', 'amount', 'money', 12), yesCol('Active', 'active'), idCol],
      create: () => ({ id: uid(), client: null, service: null, amount: null, active: true }) },
    { name: 'Marketing', kind: 'marketing', key: ['platform'], rows: () => d.marketing.map((o) => ({ o, p: o })),
      cols: [xc('Platform', 'platform', 'text', 22, { need: true }), xc('Status', 'status', 'text', 14), xc('Response', 'response', 'text', 16), xc('Notes', 'notes', 'text', 40), idCol],
      create: () => ({ id: uid(), platform: null, status: null, response: null, notes: null }) },
    { name: 'Expenses', kind: 'expenses', key: ['date', 'item', 'amount'], rows: () => [...d.expenses].sort((a, b) => (b.date || '').localeCompare(a.date || '')).map((o) => ({ o, p: o })),
      cols: [xc('Date', 'date', 'date', 13), xc('Item', 'item', 'text', 30, { need: true }), xc('Category', 'category', 'text', 16), xc('Amount', 'amount', 'money', 12), xc('Notes', 'notes', 'text', 34), idCol],
      create: () => ({ id: uid(), date: today(), item: null, category: null, amount: null, notes: null }) },
    { name: 'To-do', kind: 'todos', key: ['text'], rows: () => d.todos.map((o) => ({ o, p: o })),
      cols: [xc('Task', 'text', 'text', 40, { need: true }), xc('Budget', 'amount', 'money', 12), xc('Due', 'due', 'date', 13), yesCol('Done', 'done'), idCol],
      create: () => ({ id: uid(), text: null, amount: null, due: null, done: false }) },
    { name: 'Credentials', kind: 'accounts', key: ['label', 'login'], list: 'credentials', creds: true,
      rows: () => [...d.accounts.map((c) => ({ o: c, p: c, owner: 'Foundly (company)' })),
        ...recs.flatMap((r) => (r.credentials || []).map((c) => ({ o: c, p: r, owner: r.name })))],
      parent: (v) => (!v.parentName || /^foundly( \(company\))?$/i.test(v.parentName.trim()) ? 'company' : findRec(v.parentName)), parentWord: 'client',
      cols: [{ ...xc('Client', null, 'text', 28), get: (o, p, x) => x.owner, parentName: true }, xc('Service', 'label', 'text', 28, { need: true }), xc('Login ID', 'login', 'text', 30),
        ro('Password saved in tracker', (o) => (o.enc || o.hasPw ? 'Yes' : 'No'), 'text', 24), idCol],
      create: () => ({ id: uid(), label: null, login: null, vaultItem: '', status: 'Move to vault', priority: 'normal', note: null }) },
  ];
}
function readMeSheet(d, copyFrom) {
  const lines = [
    [`Downloaded from Foundly Tracker on ${when(nowIso())}${me ? ' by ' + firstName() : ''}.`],
    copyFrom ? [`The tracker could not be reached, so this is the last copy saved on this device (${when(copyFrom)}).`] : [''],
    [''], ['If the tracker stops working'],
    ['1. Keep working in this file: change any cell, or add new rows at the bottom of a sheet.'],
    [`2. Leave the "${ROW_ID}" column as it is. For new rows, leave it empty.`],
    ['3. When the tracker works again: sidebar → Import Excel → choose this file → check the list of changes → Update tracker.'],
    [''], ['Good to know'],
    ['• Rows you delete here are NOT deleted in the tracker. Delete them in the tracker itself.'],
    ['• "Projects" is a summary of won leads. Change deal, stage and progress in the "Leads" sheet.'],
    ['• Typing in "Latest note" adds it as a new note on that lead.'],
    ['• For a new project or app payment, type the project or app name exactly as in the tracker.'],
    ['• Passwords are never in this file. Add them on the tracker\'s Credentials page.'],
    [''], ['Allowed values'],
    [`Stage: ${STAGES.join(', ')}`], [`Progress: ${PROGRESS.join(', ')}`], [`App status: ${APP_STATUS.join(', ')}`], [`App payment type: ${PAY_TYPES.join(', ')}`],
  ];
  return { name: 'Read me', cols: [{ h: 'How to use this file', w: 110 }], rows: lines };
}
function trackerSheets(d = db, copyFrom = null) {
  return [...excelSheets(d).map((sh) => ({ name: sh.name, cols: sh.cols, rows: sh.rows().map((x) => sh.cols.map((c) => (c.get ? c.get(x.o, x.p, x) : x.o[c.field]))) })), readMeSheet(d, copyFrom)];
}

// A copy of the data kept on this device (passwords left out), so Excel can still be downloaded
// when the database can't be reached. Removed when you sign out.
const OFFLINE_KEY = 'tracker-offline-copy';
let offlineTimer = null;
const noPw = ({ enc, ...c }) => ({ ...c, hasPw: !!(enc || c.hasPw) });
function keepOfflineCopy() {
  clearTimeout(offlineTimer);
  offlineTimer = setTimeout(() => {
    if (!db) return;
    const copy = Object.fromEntries(KINDS.map((k) => [k, db[k].map((o) => (k === 'accounts' ? noPw(o) : k === 'records' && o.credentials?.length ? { ...o, credentials: o.credentials.map(noPw) } : o))]));
    try { localStorage.setItem(OFFLINE_KEY, JSON.stringify({ savedAt: nowIso(), by: me, db: copy })); } catch (e) {}
  }, 1500);
}
const offlineCopy = () => { try { const c = JSON.parse(localStorage.getItem(OFFLINE_KEY)); return c && c.db ? c : null; } catch (e) { return null; } };
const dropOfflineCopy = () => { clearTimeout(offlineTimer); try { localStorage.removeItem(OFFLINE_KEY); } catch (e) {} };

function downloadExcel() {
  let data = db, from = null;
  if (!data) {
    const copy = offlineCopy();
    if (!copy) return toast('No copy of the tracker is saved on this device yet.', true);
    data = Object.fromEntries(KINDS.map((k) => [k, copy.db[k] || []])); from = copy.savedAt;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(buildWorkbook(trackerSheets(data, from))); const day = from ? new Date(from) : new Date();
  a.download = `foundly-tracker-${day.getFullYear()}-${pad2(day.getMonth() + 1)}-${pad2(day.getDate())}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('Excel file downloaded — passwords are not included');
}

// ---------- reading an .xlsx back (unzip + XML, no library) ----------
async function readXlsx(file) {
  const buf = await file.arrayBuffer(), b = new Uint8Array(buf), v = new DataView(buf), dec = new TextDecoder();
  let e = b.length - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This is not an Excel (.xlsx) file.');
  const files = new Map();
  for (let i = 0, p = v.getUint32(e + 16, true), n = v.getUint16(e + 10, true); i < n; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('The Excel file looks damaged.');
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), off = v.getUint32(p + 42, true);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    files.set(name, { method, data: b.subarray(start, start + size) });
  }
  const text = async (name) => {
    const f = files.get(name); if (!f) return null;
    if (f.method === 0) return dec.decode(f.data);
    if (f.method !== 8) throw new Error('This Excel file uses a format the tracker can\'t read. Save it again as .xlsx.');
    return dec.decode(await new Response(new Blob([f.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  };
  const xml = async (name) => { const t = await text(name); return t ? new DOMParser().parseFromString(t, 'application/xml') : null; };
  const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];
  const wb = await xml('xl/workbook.xml'); if (!wb) throw new Error('This is not an Excel (.xlsx) file.');
  const relDoc = await xml('xl/_rels/workbook.xml.rels');
  const rels = Object.fromEntries(relDoc ? all(relDoc, 'Relationship').map((r) => [r.getAttribute('Id'), r.getAttribute('Target')]) : []);
  const ss = await xml('xl/sharedStrings.xml');
  const runText = (n) => all(n, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const shared = ss ? all(ss, 'si').map(runText) : [];
  const colOf = (ref) => { let n = 0; for (const ch of (ref.match(/^[A-Z]+/) || [''])[0]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const out = {};
  for (const sh of all(wb, 'sheet')) {
    const rid = [...sh.attributes].find((a) => a.localName === 'id' && a.prefix)?.value;
    let target = rels[rid]; if (!target) continue;
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const doc = await xml(target); if (!doc) continue;
    const rows = [];
    all(doc, 'row').forEach((row, ri) => {
      const cells = []; let next = 0;
      all(row, 'c').forEach((c) => {
        const ref = c.getAttribute('r'), col = ref ? colOf(ref) : next; next = col + 1;
        const t = c.getAttribute('t'), vEl = all(c, 'v')[0], raw = vEl ? vEl.textContent : null;
        cells[col] = t === 's' ? shared[+raw] ?? null : t === 'inlineStr' ? runText(c) : t === 'str' ? raw : t === 'b' ? raw === '1' : t === 'e' ? null : raw == null || raw === '' ? null : +raw;
      });
      rows[(+row.getAttribute('r') || ri + 1) - 1] = cells;
    });
    out[sh.getAttribute('name')] = rows;
  }
  return out;
}

// ---------- Import Excel: compare with the tracker, show the changes, then apply ----------
const same = (a, b) => (a == null || a === '' ? b == null || b === '' : b != null && String(a).trim() === String(b).trim());
function planImport(book) {
  const plan = { updates: [], adds: [], warn: [], sheets: 0 };
  const shown = (v, c) => (v == null || v === '' ? '(empty)' : c && c.t === 'money' ? money(v) : c && c.t === 'date' ? when(v) : String(v).length > 40 ? String(v).slice(0, 40) + '…' : String(v));
  const sameKey = (a, b) => lc(a) === lc(b) || same(a, b);
  const title = (sh, o, parent) => { const c = sh.cols.find((x) => x.need); const t = shown(o[c.field], c); const pn = parent && parent !== 'company' && parent !== o ? parent.name || parent.app : ''; return pn ? `${t} — ${pn}` : t; };
  for (const sh of excelSheets(db)) {
    if (sh.ro) continue;
    const name = Object.keys(book).find((n) => lc(n) === lc(sh.name)); if (!name) continue;
    const rows = book[name] || [], head = (rows[0] || []).map((h) => lc(h));
    const at = (c) => head.indexOf(lc(c.h));
    if (at({ h: ROW_ID }) < 0) { plan.oldFile = true; plan.warn.push(`${sh.name}: no "${ROW_ID}" column, so the sheet was skipped. Only files from Download Excel can be imported.`); continue; }
    plan.sheets++;
    const index = new Map(sh.rows().map((x) => [x.o.id, x]));
    const seen = new Set();
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]; if (!row || !row.some((x) => x != null && x !== '')) continue;
      const cell = (c) => (at(c) >= 0 ? row[at(c)] : undefined);
      const where = `${sh.name} row ${i + 1}`;
      const id = XL.text(cell(sh.cols.find((c) => c.id)));
      const v = {}; const bad = [];
      for (const c of sh.cols) {
        if (c.ro || c.id || !c.field || at(c) < 0) continue;
        try { v[c.field] = c.p(cell(c)); } catch (err) { bad.push(`${c.h} ${err.message}`); continue; }
        if (typeof v[c.field] === 'string' && looksSecret(v[c.field])) { delete v[c.field]; bad.push(`${c.h} looks like a password or key, so it was left out`); }
      }
      const pc = (k) => sh.cols.find((c) => c[k]);
      if (pc('parentName')) v.parentName = XL.text(cell(pc('parentName')));
      if (pc('parentClient')) v.parentClient = XL.text(cell(pc('parentClient')));
      if (pc('parentId')) v.parentId = XL.text(cell(pc('parentId')));
      bad.forEach((m) => plan.warn.push(`${where}: ${m}`));
      if (id) {
        if (seen.has(id)) { plan.warn.push(`${where}: the same Row ID appears twice — only the first was used.`); continue; }
        seen.add(id);
        const x = index.get(id);
        if (!x) { plan.warn.push(`${where}: not found in the tracker (deleted there?), so it was skipped. To add it again, clear its Row ID.`); continue; }
        const sets = [];
        for (const c of sh.cols) {
          if (!(c.field in v) || c.ro || c.id) continue;
          const now = c.noClear ? c.get(x.o) : x.o[c.field];
          if ((c.noClear || c.keepEmpty) && v[c.field] == null) continue;
          if (c.p === XL.yes ? !!now !== v[c.field] : !same(now, v[c.field])) {
            if (c.need && v[c.field] == null) { plan.warn.push(`${where}: ${c.h} can't be empty, so it was kept.`); continue; }
            sets.push({ c, from: now, to: v[c.field] });
          }
        }
        if (sets.length) plan.updates.push({ sh, x, sets, label: title(sh, x.o, x.p), lines: sets.map((s) => `${s.c.h}: ${shown(s.c.p === XL.yes ? (s.from ? 'Yes' : 'No') : s.from, s.c)} → ${shown(s.c.p === XL.yes ? (s.to ? 'Yes' : 'No') : s.to, s.c)}`) });
      } else {
        const needCol = sh.cols.find((c) => c.need);
        if (v[needCol.field] == null) { plan.warn.push(`${where}: new row without ${needCol.h}, so it was skipped.`); continue; }
        let parent = null;
        if (sh.parent) {
          parent = sh.parent(v);
          if (!parent) { plan.warn.push(`${where}: no ${sh.parentWord} called "${v.parentName || ''}" in the tracker, so the row was skipped.`); continue; }
        }
        const pool = sh.rows().filter((x) => !parent || (parent === 'company' ? x.p === x.o && x.owner : x.p === parent));
        if (pool.some((x) => sh.key.every((k) => sameKey(x.o[k], v[k])))) { plan.warn.push(`${where}: already in the tracker, so it wasn't added again.`); continue; }
        if (plan.adds.some((a) => a.sh === sh && a.parent === parent && sh.key.every((k) => sameKey(a.v[k], v[k])))) { plan.warn.push(`${where}: same as a row above, so it wasn't added twice.`); continue; }
        plan.adds.push({ sh, v, parent, label: title(sh, v, parent) });
      }
    }
  }
  return plan;
}
function applyImport(plan) {
  const by = meName(), at = nowIso();
  const put = (sh, o, top, field, value) => {
    if (sh.kind === 'records' && top === o) {
      if (field === 'note') { o.notes = o.notes || []; o.notes.push({ text: value, at, by }); log(o, 'imported', { note: 'Note added from Excel' }); return; }
      if (field === 'month') return moveMonth(o, value, 'Changed in Excel');
      setField(o, field, value); return;
    }
    if (sh.kind === 'apps' && top === o && field === 'status' && o.status !== value) (o.history = o.history || []).push({ at, by, type: 'status', from: o.status, to: value });
    o[field] = value;
  };
  for (const u of plan.updates) {
    const { o, p } = u.x;
    u.sets.forEach((s) => put(u.sh, o, p, s.c.field, s.to));
    if (p.history && u.sh.kind === 'records' && p !== o) log(p, 'imported', { note: `${u.sh.name}: changed in Excel` });
    capFields(kindOf.get(p) || u.sh.kind, p); if (p.updatedAt) p.updatedAt = at; save(p);
  }
  for (const a of plan.adds) {
    const fields = Object.fromEntries(Object.entries(a.v).filter(([k]) => !k.startsWith('parent')));
    if (a.sh.list) {
      const item = a.sh.create ? { ...a.sh.create(), ...fields } : { id: uid(), ...fields };
      if (a.parent === 'company') { addItem('accounts', item); continue; }
      (a.parent[a.sh.list] = a.parent[a.sh.list] || []).push(item);
      if (a.sh.name === 'Project payments') log(a.parent, 'payment', { amount: item.amount, note: 'Added from Excel' });
      if (a.parent.updatedAt) a.parent.updatedAt = at;
      save(a.parent);
    } else {
      const { note, ...rest } = fields;
      const o = { ...a.sh.create(), ...rest };
      if (a.sh.kind === 'records') { if (note) o.notes.push({ text: note, at, by }); log(o, 'created', { to: o.month, note: 'Added from Excel' }); if (o.stage === 'Won' && !o.progress) o.progress = 'Yet to begin'; }
      if (a.sh.kind === 'apps') o.history.push({ at, by, type: 'created', note: 'Added from Excel' });
      addItem(a.sh.kind, o);
    }
  }
}
async function importExcel(file) {
  let plan;
  try { plan = planImport(await readXlsx(file)); }
  catch (e) { return toast('Could not read that file: ' + e.message, true); }
  if (!plan.sheets) {
    openModal(plan.oldFile
      ? `<h2>This file is from an older version</h2>
        <p><b>${esc(file.name)}</b> was downloaded before Import Excel was added, so it has no “Row ID” column to match its rows with the tracker.</p>
        <p>Click <b>Download Excel</b> again and import the new file. Your browser may name repeat downloads like <span class="kw">foundly-tracker-${today()} (2).xlsx</span>, so pick the newest one.</p>`
      : `<h2>Not a tracker file</h2><p><b>${esc(file.name)}</b> has none of the tracker's sheets (Leads, Expenses, To-do…). Use a file made with <b>Download Excel</b>.</p>`, () => {}, 'OK');
    $('#mCancel').hidden = true;
    return;
  }
  const n = plan.updates.length + plan.adds.length;
  const group = (list, fmt) => { const m = new Map(); list.forEach((x) => { if (!m.has(x.sh.name)) m.set(x.sh.name, []); m.get(x.sh.name).push(x); }); return [...m].map(([k, xs]) => `<div class="imp-grp"><b>${esc(k)}</b> <span class="muted">${xs.length}</span><ul>${xs.slice(0, 40).map(fmt).join('')}${xs.length > 40 ? `<li class="muted">…and ${xs.length - 40} more</li>` : ''}</ul></div>`).join(''); };
  openModal(`<h2>Import from Excel</h2>
    <p class="muted">${esc(file.name)} · ${n ? `<b>${plan.adds.length}</b> new, <b>${plan.updates.length}</b> changed` : 'nothing to change — the tracker already matches this file'}</p>
    <div class="imp-list">
      ${plan.adds.length ? `<h3>New</h3>${group(plan.adds, (a) => `<li>${esc(a.label)}</li>`)}` : ''}
      ${plan.updates.length ? `<h3>Changed</h3>${group(plan.updates, (u) => `<li><b>${esc(u.label)}</b><br><span class="muted">${u.lines.map(esc).join('<br>')}</span></li>`)}` : ''}
      ${plan.warn.length ? `<h3>Skipped</h3><ul class="imp-warn">${plan.warn.slice(0, 60).map((w) => `<li>${esc(w)}</li>`).join('')}${plan.warn.length > 60 ? `<li>…and ${plan.warn.length - 60} more</li>` : ''}</ul>` : ''}
    </div>
    <p class="muted" style="margin-top:10px">Rows deleted in Excel are not deleted here.</p>`, () => {
    if (!n) return;
    applyImport(plan); toast(`Updated from Excel: ${plan.adds.length} new, ${plan.updates.length} changed`);
  }, n ? 'Update tracker' : 'Close');
  if (!n) $('#mCancel').hidden = true;
}
function pickExcel() {
  if (!db) return toast('The tracker is offline. Import the file once it is working again.', true);
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  inp.onchange = () => inp.files[0] && importExcel(inp.files[0]); inp.click();
}

async function importFile(file) {
  const src = JSON.parse(await file.text());
  const rows = KINDS.flatMap((k) => (src[k] || []).map((o) => ({ id: o.id, kind: k, data: o })));
  const bad = rows.find((r) => SECRET_PATTERNS.some((p) => p.test(JSON.stringify(r.data))));
  if (bad) throw new Error(`"${bad.data.name || bad.id}" contains something that looks like a password — remove it from the file first.`);
  for (let i = 0; i < rows.length; i += 200) {
    setSaveState(`Importing ${Math.min(i + 200, rows.length)} of ${rows.length}…`);
    const { error } = await sb.from('items').upsert(rows.slice(i, i + 200), { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw error;
  }
  await loadAll();
  return rows.length;
}

function log(r, type, extra = {}) {
  r.history = r.history || [];
  r.history.push({ at: nowIso(), type, by: meName(), ...extra });
}

// Central place every record edit goes through, so history is always kept.
function setField(r, key, value) {
  if (typeof value === 'string') { value = value.trim(); if (!guard(value)) return false; if (value === '') value = null; }
  if (key === 'name') value = capName(value);
  const old = r[key];
  if (old === value) return true;
  r[key] = value;
  if (key === 'stage') {
    log(r, 'stage', { from: old, to: value });
    if (value === 'Won' && old !== 'Won') {
      log(r, 'won', { note: 'Lead won — now tracked as a project' });
      if (!r.progress) r.progress = 'Yet to begin';
    }
  } else if (key === 'progress') {
    log(r, 'progress', { from: old, to: value });
  } else if (key === 'dealAmount') {
    log(r, 'edit', { field: 'Deal amount', from: old, to: value });
  }
  r.updatedAt = nowIso();
  save(r);
  return true;
}

function moveMonth(r, to, reason) {
  if (!to || to === r.month) return;
  log(r, 'month_moved', { from: r.month, to, note: reason || null });
  r.month = to;
  r.updatedAt = nowIso();
  save(r);
}

// Deleting a lead moves it to the Bin; nothing is lost until "Delete forever".
function binLeads(records, reason) {
  records.forEach((r) => {
    if (!db.records.includes(r)) return;
    log(r, 'deleted', { note: reason || null });
    r.deleted = { at: nowIso(), by: meName(), reason: reason || null };
    r.updatedAt = nowIso();
    db.records = db.records.filter((x) => x !== r); db.bin.push(r);
    ui.selected.delete(r.id);
    if (ui.openId === r.id) { ui.openId = null; $('#drawer').hidden = true; }
    save(r);
  });
}
function restoreLead(r) {
  if (!db.bin.includes(r)) return;
  delete r.deleted;
  log(r, 'restored', { note: `Restored to ${monthLabel(r.month)}` });
  r.updatedAt = nowIso();
  db.bin = db.bin.filter((x) => x !== r); db.records.push(r);
  save(r);
}
function deleteDialog(records) {
  records = records.filter(Boolean); if (!records.length) return;
  const one = records.length === 1, projects = records.filter(isProject).length;
  openModal(`<h2>Delete ${one ? esc(records[0].name) : records.length + ' leads'}?</h2>
    <p class="muted">${one ? 'It moves' : 'They move'} to the Bin (the last tab in Leads by month) with ${one ? 'its' : 'their'} notes and history. You can restore ${one ? 'it' : 'them'} from there any time.</p>
    ${projects ? `<p class="muted"><b>${one ? 'This is a won project' : (projects === 1 ? '1 of these is a won project' : projects + ' of these are won projects')}</b> — ${one ? 'it' : projects === 1 ? 'it' : 'they'} will also leave Projects, the dashboard totals and Credentials until restored.</p>` : ''}
    <div class="field" style="margin-top:10px"><label>Reason (optional)</label><input id="delWhy" placeholder="e.g. Duplicate, spam call, added by mistake" style="width:100%"></div>`, () => {
    const why = $('#delWhy').value.trim();
    if (!guard(why)) return false;
    binLeads(records, why);
    toast(`Moved ${one ? records[0].name : records.length + ' leads'} to the Bin`); return true;
  }, 'Move to Bin');
}

// ---------- routing ----------
function go(view) { ui.view = view; location.hash = view; render(); }
window.addEventListener('hashchange', () => { const v = location.hash.slice(1); if (v && v !== ui.view) { ui.view = v; render(); } });
$('#nav').addEventListener('click', (e) => { const a = e.target.closest('a[data-view]'); if (a) go(a.dataset.view); });
$('#mbar').addEventListener('click', (e) => { const a = e.target.closest('a[data-view]'); if (a) go(a.dataset.view); });
const toggleMenu = (open) => document.body.classList.toggle('menu-open', open);
$('#menuBtn').onclick = () => toggleMenu(true);
$('#mMore').onclick = () => toggleMenu(true);
$('#navBack').onclick = () => toggleMenu(false);

function render(skipDrawer = false) {
  if (!db) return;
  document.querySelectorAll('#nav a, #mbar a').forEach((a) => a.classList.toggle('active', a.dataset.view === ui.view));
  const navLink = document.querySelector(`#nav a[data-view="${ui.view}"]`);
  $('#mTitle').textContent = navLink ? navLink.textContent.trim().replace(/\s*\d+$/, '') : 'Dashboard';
  $('#mMore').classList.toggle('active', !['dashboard', 'leads', 'projects', 'todos'].includes(ui.view));
  document.body.classList.remove('menu-open');
  const open = allCreds().filter((c) => !c.enc).length;
  $('#credBadge').textContent = open || '';
  const views = { dashboard: renderDashboard, leads: renderLeads, projects: renderProjects, retainers: renderRetainers, marketing: renderMarketing, expenses: renderExpenses, todos: renderTodos, credentials: renderCredentials, apps: renderApps };
  const fresh = ui.lastView !== ui.view; ui.lastView = ui.view;
  $('#main').classList.toggle('no-anim', !fresh);
  (views[ui.view] || renderDashboard)();
  if (fresh) { countUp($('#main')); window.scrollTo(0, 0); }
  bindTips($('#main'));
  if (ui.openId && !skipDrawer) renderDrawer();
}

// ---------- dashboard ----------
function monthsInData() {
  const s = new Set(db.records.map((r) => r.month).filter(Boolean));
  s.add(thisMonth());
  (ui.extraMonths || []).forEach((m) => s.add(m)); // months just started, no leads yet
  return [...s].sort();
}

function renderDashboard() {
  const R = db.records;
  const open = R.filter((r) => OPEN_STAGES.includes(r.stage));
  const projects = R.filter(isProject);
  const active = projects.filter((r) => r.progress !== 'Done');
  const dealTotal = projects.reduce((s, r) => s + (+r.dealAmount || 0), 0);
  const collected = projects.reduce((s, r) => s + paid(r), 0);
  const due = R.filter((r) => r.followUp && r.followUp <= today() && OPEN_STAGES.includes(r.stage));
  const review = R.filter((r) => r.needsReview);
  const retainerTotal = db.retainers.filter((x) => x.active).reduce((s, x) => s + (+x.amount || 0), 0);

  const rows = monthsInData().reverse().map((m) => {
    const inM = R.filter((r) => r.month === m);
    const won = inM.filter(isProject);
    const movedOut = R.filter((r) => (r.history || []).some((h) => h.type === 'month_moved' && h.from === m)).length;
    const movedIn = inM.filter((r) => (r.history || []).some((h) => h.type === 'month_moved' && h.to === m)).length;
    return `<tr class="click" data-month="${m}"><td>${monthLabel(m)}</td><td class="num">${inM.length}</td>
      <td class="num">${inM.filter((r) => OPEN_STAGES.includes(r.stage)).length}</td><td class="num">${won.length}</td>
      <td class="num">${inM.filter((r) => r.stage === 'Lost').length}</td>
      <td class="num">${money(won.reduce((s, r) => s + (+r.dealAmount || 0), 0))}</td>
      <td class="num">${money(won.reduce((s, r) => s + paid(r), 0))}</td>
      <td class="num">${movedIn || ''}</td><td class="num">${movedOut || ''}</td></tr>`;
  }).join('');

  if (!R.length && !db.retainers.length) return renderEmpty();
  const hr = new Date().getHours(), greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const openVal = open.reduce((s, r) => s + (+r.dealAmount || 0), 0);
  const pct = dealTotal ? (collected / dealTotal) * 100 : 0;

  // Overall revenue = money actually received: project payments + Play Store payments, by the date received.
  // A project payment with no date (most imported ones) is counted in the project's own month.
  const projPays = R.filter(isProject).flatMap((r) => (r.payments || []).map((p) => ({ date: p.date || (r.month ? r.month + '-01' : null), undated: !p.date, amount: +p.amount || 0 })));
  const appPays = db.apps.flatMap((a) => (a.payments || []).map((p) => ({ date: p.date, amount: +p.amount || 0 })));
  const sumIn = (list, m) => list.filter((p) => (p.date || '').slice(0, 7) === m).reduce((s, p) => s + p.amount, 0);
  const mo = thisMonth();
  const revProjNow = sumIn(projPays, mo), revAppsNow = sumIn(appPays, mo);
  const appsReceived = appPays.reduce((s, p) => s + p.amount, 0);
  const appsMonthly = Math.round((db.apps.filter(chargingWeekly).reduce((s, a) => s + (+a.weeklyFee || 0), 0) * 52) / 12);
  const undated = projPays.filter((p) => p.undated).reduce((s, p) => s + p.amount, 0);
  const firstRev = [...projPays, ...appPays].map((p) => (p.date || '').slice(0, 7)).filter(Boolean).sort()[0] || mo;
  const revMonths = []; for (let m = mo; m >= firstRev && revMonths.length < 12; m = addMonths(m, -1)) revMonths.push(m);
  const revRows = revMonths.map((m) => ({ m, proj: sumIn(projPays, m), apps: sumIn(appPays, m) })).map((x) => ({ ...x, total: x.proj + x.apps }));
  const maxRev = Math.max(1, ...revRows.map((x) => x.total));
  const revTable = `<table id="revTable"><thead><tr><th>Month</th><th class="num">Projects</th><th class="num">Play Store</th><th class="num">Total revenue</th><th style="width:34%"></th></tr></thead><tbody>
    ${revRows.map((x) => `<tr><td><b>${x.m === mo ? 'This month' : monthLabel(x.m)}</b></td><td class="num ${x.proj ? '' : 'muted'}">${x.proj ? money(x.proj) : '—'}</td><td class="num ${x.apps ? '' : 'muted'}">${x.apps ? money(x.apps) : '—'}</td><td class="num"><b>${money(x.total)}</b></td>
      <td><div class="pbar" data-tip="<b>${monthLabel(x.m)}</b><br>Projects: ${money(x.proj)}<br>Play Store: ${money(x.apps)}<br>Total: ${money(x.total)}">${x.proj ? `<i style="width:${(x.proj / maxRev) * 100}%;background:var(--c-violet)"></i>` : ''}${x.apps ? `<i style="width:${(x.apps / maxRev) * 100}%;background:var(--c-green)"></i>` : ''}</div></td></tr>`).join('')}
    </tbody><tfoot><tr><td><b>Total</b></td><td class="num"><b>${money(revRows.reduce((s, x) => s + x.proj, 0))}</b></td><td class="num"><b>${money(revRows.reduce((s, x) => s + x.apps, 0))}</b></td><td class="num"><b>${money(revRows.reduce((s, x) => s + x.total, 0))}</b></td><td></td></tr></tfoot></table>
    <div class="legend"><span style="--c:var(--c-violet)">Projects</span><span style="--c:var(--c-green)">Play Store apps</span></div>
    ${undated ? `<p class="muted" style="font-size:12.5px;margin-top:6px">${money(undated)} of project payments have no date (mostly imported from the sheet), so each is counted in its project's month. Add the real date in the project's payments to move it to the right month.</p>` : ''}`;

  // pipeline: how many leads sit in each stage (all months)
  const stageN = STAGES.map((st) => ({ st, n: R.filter((r) => r.stage === st).length, v: R.filter((r) => r.stage === st).reduce((s, r) => s + (+r.dealAmount || 0), 0) }));
  const maxN = Math.max(1, ...stageN.map((x) => x.n));
  const funnel = stageN.map(({ st, n, v }) => `<div class="frow tone-${STAGE_TONE[st]}" data-stage="${st}" data-tip="<b>${st}</b><br>${n} lead${n === 1 ? '' : 's'}${v ? ' · ' + money(v) : ''}<br><i>Click to open the list</i>">
      <span class="fl">${st}</span><span class="track"><i data-w="${(n / maxN) * 100}"></i></span><span class="fv">${n}</span></div>`).join('');

  // leads per month, split into won / open / lost
  const ms = monthsInData().slice(-12);
  const per = ms.map((m) => { const inM = R.filter((r) => r.month === m); return { m, won: inM.filter(isProject).length, open: inM.filter((r) => OPEN_STAGES.includes(r.stage)).length, lost: inM.filter((r) => r.stage === 'Lost').length, n: inM.length }; });
  const maxM = Math.max(1, ...per.map((x) => x.n));
  const seg = (n, tone) => (n ? `<i style="flex:${n};background:var(--c-${tone})"></i>` : '');
  const cols = per.map((x) => `<div class="colw ${x.m === thisMonth() ? 'now' : ''}" data-month="${x.m}" data-tip="<b>${monthLabel(x.m)}</b><br>${x.n} leads · ${x.won} won · ${x.open} open · ${x.lost} lost<br><i>Click to open the month</i>">
      ${x.n ? `<span class="cv" style="bottom:${(x.n / maxM) * 100}%">${x.n}</span>` : ''}<div class="stack" data-h="${(x.n / maxM) * 100}">${seg(x.won, 'green')}${seg(x.open, 'blue')}${seg(x.lost, 'red')}</div></div>`).join('');

  $('#main').innerHTML = `
    <div class="hello">${greet}, ${esc(firstName())} 👋</div>
    <h1>Dashboard</h1><p class="sub">Everything at a glance. Click any card, bar or month to jump in.</p>
    ${review.length ? `<div class="callout clickable" id="reviewCallout"><b>${review.length} imported records need a quick check</b>
      Some rows in the spreadsheet had no date or a blank status, so the tracker made an assumption. They're marked with ⚠ in the lists.</div>` : ''}
    <div class="cards">
      ${stat('Open leads', open.length, money(openVal) + ' potential', { tone: 'blue', icon: 'leads', go: 'leads:open' })}
      ${stat('Active projects', active.length, `${projects.length} won · ${moneyShort(dealTotal)} value`, { tone: 'violet', icon: 'rocket', go: 'projects' })}
      ${stat('Revenue this month', revProjNow + revAppsNow, `Projects ${moneyShort(revProjNow)} · Play Store ${moneyShort(revAppsNow)}`, { tone: 'green', icon: 'trophy', fmt: 'money' })}
      ${stat('Total collected', collected + appsReceived, `Projects ${moneyShort(collected)} · Play Store ${moneyShort(appsReceived)}`, { tone: 'aqua', icon: 'chart', fmt: 'money' })}
      ${stat('Outstanding', dealTotal - collected, 'still to be paid on projects', { tone: 'orange', icon: 'wallet', fmt: 'money', go: 'projects' })}
      ${stat('Monthly recurring', retainerTotal + appsMonthly, `Retainers ${moneyShort(retainerTotal)} · Play Store ${moneyShort(appsMonthly)}`, { tone: 'pink', icon: 'repeat', fmt: 'money', go: 'retainers' })}
      ${stat('Follow-ups due', due.length, due.length ? 'see the list below' : 'all clear', { tone: 'yellow', icon: 'bell' })}
      ${stat('Logins without password', allCreds().filter((c) => !c.enc).length, 'see Credentials', { tone: 'red', icon: 'lock', go: 'credentials' })}
    </div>
    <div class="dash-grid">
      <div class="card"><div class="panel-title"><b>Pipeline</b><span>leads in each stage, all months</span></div><div class="funnel">${funnel}</div></div>
      <div class="card"><div class="panel-title"><b>Leads per month</b><span>last ${ms.length} months</span></div>
        <div class="cols">${cols}</div><div class="xlabels">${per.map((x) => `<span>${MONTHS[+x.m.slice(5, 7) - 1]}${x.m.slice(2, 4) !== thisMonth().slice(2, 4) ? " '" + x.m.slice(2, 4) : ''}</span>`).join('')}</div>
        <div class="legend"><span style="--c:var(--c-green)">Won</span><span style="--c:var(--c-blue)">Open</span><span style="--c:var(--c-red)">Lost</span></div></div>
    </div>
    <h2 style="--h:var(--c-green)">Revenue by month</h2>
    ${revTable}
    <h2 style="--h:var(--c-blue)">Leads by month</h2>
    <table><thead><tr><th>Month</th><th class="num">Leads</th><th class="num">Open</th><th class="num">Won</th><th class="num">Lost</th>
      <th class="num">Won value</th><th class="num">Collected</th><th class="num">Moved in</th><th class="num">Moved out</th></tr></thead><tbody>${rows}</tbody></table>
    <h2 style="--h:var(--c-yellow)">Follow-ups due</h2>
    ${due.length ? leadTable(due, { compact: true }) : '<div class="empty"><span class="big">🎯</span>Nothing due. Set a follow-up date on a lead to see it here.</div>'}`;
  $('#main').querySelectorAll('[data-month]').forEach((tr) => tr.addEventListener('click', () => { $('#tip').hidden = true; ui.month = tr.dataset.month; ui.stage = 'all'; go('leads'); }));
  $('#main').querySelectorAll('.frow').forEach((f) => f.addEventListener('click', () => { $('#tip').hidden = true; ui.month = 'all'; ui.stage = f.dataset.stage; go('leads'); }));
  if ($('#reviewCallout')) $('#reviewCallout').onclick = () => { ui.month = 'all'; ui.stage = 'all'; ui.search = ''; ui.reviewOnly = true; go('leads'); };
  bindStats($('#main'));
  requestAnimationFrame(() => requestAnimationFrame(() => {
    $('#main').querySelectorAll('.track i').forEach((i) => (i.style.width = i.dataset.w + '%'));
    $('#main').querySelectorAll('.stack').forEach((i) => (i.style.height = i.dataset.h + '%'));
  }));
  bindLeadTable();
}
function renderEmpty() {
  $('#main').innerHTML = `<h1>Welcome 👋</h1><p class="sub">The database is empty.</p>
    <div class="card" style="max-width:560px"><b>Bring in your existing data</b>
      <p class="muted">Choose <code>data/data.json</code> from the Project Management folder (made from your spreadsheet, without passwords), or a backup file you downloaded earlier. Only one of you needs to do this.</p>
      <input type="file" id="impFile" accept=".json,application/json"></div>
    <p class="muted" style="margin-top:16px">Or just start adding leads from “Leads by month”.</p>`;
  $('#impFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { const n = await importFile(f); setSaveState('All changes saved automatically'); toast(`Imported ${n} items`); render(); }
    catch (err) { toast('Import failed: ' + err.message, true); setSaveState('Import failed', true); }
  };
}
// stat(label, number, hint, { tone, icon, fmt:'money', go, ring })
const stat = (label, value, hint = '', o = {}) => {
  const isNum = typeof value === 'number';
  const shown = isNum ? (o.fmt === 'money' ? money(value) : value) : value;
  const lead = o.ring != null ? `<div class="ring" style="--p:${Math.max(0, Math.min(100, o.ring))}"><b>${Math.round(o.ring)}%</b></div>` : o.icon ? `<div class="ico">${ICON[o.icon]}</div>` : '';
  return `<div class="card stat tone-${o.tone || 'violet'}" ${o.go ? `data-go="${o.go}"` : ''}>${lead}<div class="body"><div class="label">${label}</div>
    <div class="value" ${isNum ? `data-n="${value}" data-fmt="${o.fmt || ''}"` : ''}>${shown}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div></div>`;
};
const bindStats = (root) => root.querySelectorAll('.stat[data-go]').forEach((c) => c.addEventListener('click', () => { const [v, st] = c.dataset.go.split(':'); if (st) { ui.month = 'all'; ui.stage = st; } go(v); }));

// ---------- leads ----------
function renderLeads() {
  const months = monthsInData();
  if (ui.month === 'bin') return renderBin(months);
  if (!ui.month || (ui.month !== 'all' && !months.includes(ui.month))) ui.month = months.includes(thisMonth()) ? thisMonth() : months[months.length - 1];
  const q = ui.search.toLowerCase();
  let list = db.records.filter((r) => ui.month === 'all' || r.month === ui.month);
  const counts = Object.fromEntries(STAGES.map((s) => [s, list.filter((r) => r.stage === s).length]));
  const openCount = list.filter((r) => OPEN_STAGES.includes(r.stage)).length;
  const allCount = list.length;
  const sumOf = (rs) => rs.reduce((t, r) => t + (+r.dealAmount || 0), 0);
  const val = Object.fromEntries(STAGES.map((s) => [s, sumOf(list.filter((r) => r.stage === s))]));
  const openVal = sumOf(list.filter((r) => OPEN_STAGES.includes(r.stage))), allVal = sumOf(list);
  const chip = (s, label, n, v, tone) => `<span class="chip tone-${tone} ${ui.stage === s ? 'on' : ''}" data-s="${s}" title="${esc(label)}: ${n} lead${n === 1 ? '' : 's'} · ${money(v)} deal value">${label} <small>${n}</small><em class="cv">${moneyShort(v)}</em></span>`;
  if (ui.reviewOnly) list = list.filter((r) => r.needsReview);
  if (ui.stage === 'open') list = list.filter((r) => OPEN_STAGES.includes(r.stage));
  else if (ui.stage !== 'all') list = list.filter((r) => r.stage === ui.stage);
  if (q) list = list.filter((r) => [r.name, r.phone, r.email, r.requirement, r.nextStep, ...(r.notes || []).map((n) => n.text)].join(' ').toLowerCase().includes(q));
  list.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || (b.date || '').localeCompare(a.date || ''));

  const movedOut = ui.month === 'all' ? [] : db.records.flatMap((r) => (r.history || []).filter((h) => h.type === 'month_moved' && h.from === ui.month).map((h) => ({ r, h })));
  ui.selected = new Set([...ui.selected].filter((id) => list.some((r) => r.id === id)));

  $('#main').innerHTML = `
    <div class="row"><div><h1>Leads by month</h1><p class="sub">Each lead belongs to one month. Moving it keeps a record of where it was.</p></div>
      <span class="spacer"></span><button class="primary" id="addLead">+ Add lead</button></div>
    ${monthTabs(months)}
    <div class="row" style="margin-bottom:12px">
      <div class="chips" id="stageChips">
        ${chip('all', 'All', allCount, allVal, 'gray')}${chip('open', 'Open', openCount, openVal, 'violet')}
        ${STAGES.map((st) => chip(st, st, counts[st], val[st], STAGE_TONE[st])).join('')}
        ${ui.reviewOnly ? `<span class="chip tone-orange on" id="reviewChip" title="Click to clear">⚠ Needs a check ✕</span>` : ''}
      </div>
    </div>
    <div class="row" style="margin-bottom:14px">
      <label class="search"><input id="search" placeholder="Search name, phone, notes…" value="${esc(ui.search)}"><kbd>/</kbd></label>
      <span class="spacer"></span>
      <span class="muted" id="selInfo"></span>
      <button id="bulkMove" disabled>Move selected…</button>
      <button id="bulkDelete" class="danger" disabled>Delete selected…</button>
    </div>
    ${list.length ? leadTable(list, { select: true }) : '<div class="empty"><span class="big">🔍</span>No leads here. Use “+ Add lead”, or pick another month or stage.</div>'}
    ${movedOut.length ? `<h2 style="--h:var(--c-blue)">Moved out of ${monthLabel(ui.month)}</h2>
      <table><thead><tr><th>Lead</th><th>Moved to</th><th>When</th><th>Reason</th></tr></thead><tbody>
      ${movedOut.map(({ r, h }) => `<tr class="click" data-id="${r.id}"><td>${esc(r.name)}</td><td>${monthLabel(h.to)}${r.month !== h.to ? ` <span class="cell-muted">(now ${monthLabel(r.month)})</span>` : ''}</td><td>${when(h.at)}</td><td>${esc(h.note || '')}</td></tr>`).join('')}
      </tbody></table>` : ''}`;

  bindMonthTabs(months);
  $('#stageChips').querySelectorAll('[data-s]').forEach((c) => c.addEventListener('click', () => { ui.stage = c.dataset.s; renderLeads(); }));
  if ($('#reviewChip')) $('#reviewChip').onclick = () => { ui.reviewOnly = false; renderLeads(); };
  $('#search').addEventListener('input', (e) => { ui.search = e.target.value; const pos = e.target.selectionStart; $('#main').classList.add('no-anim'); renderLeads(); const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos); });
  $('#addLead').addEventListener('click', () => addLead(ui.month === 'all' ? thisMonth() : ui.month));
  $('#bulkMove').addEventListener('click', () => moveDialog([...ui.selected].map(byId)));
  $('#bulkDelete').addEventListener('click', () => deleteDialog([...ui.selected].map(byId)));
  $('#main').querySelectorAll('tr[data-id]').forEach((tr) => !tr.closest('#leadTable') && tr.addEventListener('click', () => openDrawer(tr.dataset.id)));
  bindLeadTable();
  updateSel();
}

const TRASH = SVG('<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6"/>');
function monthTabs(months) {
  return `<div class="tabs">
      ${months.map((m) => `<span class="tab ${ui.month === m ? 'active' : ''}" data-m="${m}">${monthLabel(m)}<small>${db.records.filter((r) => r.month === m).length}</small></span>`).join('')}
      <span class="tab ${ui.month === 'all' ? 'active' : ''}" data-m="all">All months</span>
      <span class="tab add" data-m="+" title="Start a new month">+ Month</span>
      <span class="tab bin ${ui.month === 'bin' ? 'active' : ''}" data-m="bin" title="Deleted leads — restore them or delete them forever">${TRASH}Bin<small>${db.bin.length}</small></span>
    </div>`;
}
function bindMonthTabs(months) {
  $('#main').querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    if (t.dataset.m === '+') {
      const next = addMonths(months[months.length - 1] || thisMonth(), 1);
      openModal(`<h2>Start a new month</h2><div class="field"><label>Month</label><input type="month" id="newM" value="${next}"></div>
        <p class="muted">Then use “Move selected…” to carry open leads into it, or add new leads.</p>`, () => {
        const v = $('#newM').value; if (!v) return false;
        ui.month = v; ui.extraMonths = (ui.extraMonths || []).concat(v); return true;
      });
      return;
    }
    ui.month = t.dataset.m; ui.selected.clear(); $('#main').classList.add('no-anim'); renderLeads();
  }));
}

// The Bin: every deleted lead, newest first, with who deleted it, when and why.
function renderBin(months) {
  const list = [...db.bin].sort((a, b) => (b.deleted.at || '').localeCompare(a.deleted.at || ''));
  $('#main').innerHTML = `
    <div class="row"><div><h1>Leads by month</h1><p class="sub">Deleted leads wait here with their notes and history. Restore one to put it back in its month.</p></div></div>
    ${monthTabs(months)}
    ${list.length ? `<div class="hscroll"><table id="binTable"><thead><tr><th>Name</th><th>Contact</th><th>Was in</th><th>Stage</th><th class="num">Deal</th><th>Deleted</th><th>Reason</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr data-id="${r.id}">
        <td class="c-name"><div class="namecell">${avatar(r.name)}<div><b>${esc(r.name)}</b>${r.requirement ? `<div class="cell-muted">${esc(r.requirement)}</div>` : ''}</div></div></td>
        <td data-label="Contact">${esc(r.phone || '')}${r.email ? `<div class="cell-muted">${esc(r.email)}</div>` : ''}</td>
        <td data-label="Was in">${monthLabel(r.month)}</td>
        <td data-label="Stage"><span class="pill ${pillClass(r.stage)}">${esc(r.stage)}</span></td>
        <td class="num" data-label="Deal">${money(r.dealAmount)}</td>
        <td data-label="Deleted">${when(r.deleted.at)}${r.deleted.by ? `<div class="cell-muted">by ${esc(r.deleted.by)}</div>` : ''}</td>
        <td data-label="Reason"><span class="cell-muted">${esc(r.deleted.reason || '')}</span></td>
        <td class="c-act"><div><button class="restoreBtn">Restore</button><button class="ghost danger foreverBtn">Delete forever</button></div></td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty"><span class="big">🗑️</span>The Bin is empty. Leads you delete will show up here.</div>'}`;
  bindMonthTabs(months);
  $('#main').querySelectorAll('#binTable tbody tr').forEach((tr) => {
    const r = db.bin.find((x) => x.id === tr.dataset.id);
    tr.querySelector('.restoreBtn').onclick = () => { restoreLead(r); toast(`${r.name} is back in ${monthLabel(r.month)}`); render(); };
    tr.querySelector('.foreverBtn').onclick = () => { if (confirm(`Delete ${r.name} forever, with all its notes and history? This can't be undone.`)) { removeItem('records', r); render(); } };
  });
}

function leadTable(list, { select = false, compact = false } = {}) {
  return `<div class="hscroll"><table id="leadTable"><thead><tr>${select ? '<th style="width:28px"><input type="checkbox" id="selAll"></th>' : ''}
    <th>Name</th><th>Contact</th><th style="width:140px">Stage</th><th class="num">Deal</th><th>Next step</th>${compact ? '<th>Follow-up</th>' : '<th>Latest note</th>'}<th></th></tr></thead><tbody>
    ${list.map((r) => {
      const moves = (r.history || []).filter((h) => h.type === 'month_moved');
      const last = (r.notes || [])[r.notes.length - 1];
      return `<tr class="click" data-id="${r.id}">
        ${select ? `<td class="c-sel" data-stop><input type="checkbox" class="sel" ${ui.selected.has(r.id) ? 'checked' : ''}></td>` : ''}
        <td class="c-name"><div class="namecell">${avatar(r.name)}<div><b>${esc(r.name)}</b>${rateBadge(r)}${r.needsReview ? ' <span class="flag" title="' + esc(r.needsReview) + '">⚠</span>' : ''}
          ${moves.length ? `<span class="moved" title="${esc(moves.map((m) => monthLabel(m.from) + ' → ' + monthLabel(m.to)).join(', '))}">moved from ${monthLabel(moves[moves.length - 1].from)}</span>` : ''}
          ${r.requirement ? `<div class="cell-muted">${esc(r.requirement)}</div>` : ''}${compact ? `<div class="cell-muted">${monthLabel(r.month)}</div>` : ''}</div></div></td>
        <td class="c-contact">${r.phone ? `<a class="tel" href="tel:${esc(String(r.phone).replace(/[^\d+]/g, ''))}" data-stop>${esc(r.phone)}</a>` : ''}${r.email ? `<div class="cell-muted">${esc(r.email)}</div>` : ''}</td>
        <td class="c-stage" data-stop><select class="stageSel ${stageCls(r.stage)}">${STAGES.map((s) => `<option ${s === r.stage ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
        <td class="num c-deal" data-label="Deal">${money(r.dealAmount)}</td>
        <td class="c-next ${r.nextStep || (!compact && r.followUp) ? '' : 'blank'}">${esc(r.nextStep || '')}${!compact && r.followUp ? `<div class="cell-muted ${r.followUp <= today() ? 'flag' : ''}">Follow up ${when(r.followUp)}</div>` : ''}</td>
        <td class="c-note ${compact || last ? '' : 'blank'}">${compact ? `<span class="flag">${when(r.followUp)}</span>` : `<span class="cell-muted">${esc(last ? last.text : '')}</span>`}</td>
        <td class="c-move" data-stop><div><button class="ghost moveBtn" title="Move to another month">Move</button><button class="ghost danger delBtn" title="Delete (moves to the Bin)" aria-label="Delete ${esc(r.name)}">${TRASH}</button></div></td></tr>`;
    }).join('')}</tbody></table></div>`;
}

function bindLeadTable() {
  const t = $('#leadTable'); if (!t) return;
  t.querySelectorAll('tbody tr').forEach((tr) => {
    const r = byId(tr.dataset.id);
    tr.addEventListener('click', (e) => { if (!e.target.closest('[data-stop]')) openDrawer(r.id); });
    tr.querySelector('.stageSel').addEventListener('change', (e) => { setField(r, 'stage', e.target.value); if (e.target.value === 'Won') celebrate(r.name); render(); });
    tr.querySelector('.moveBtn').addEventListener('click', () => moveDialog([r]));
    tr.querySelector('.delBtn').addEventListener('click', () => deleteDialog([r]));
    const cb = tr.querySelector('.sel');
    if (cb) cb.addEventListener('change', () => { cb.checked ? ui.selected.add(r.id) : ui.selected.delete(r.id); updateSel(); });
  });
  const all = $('#selAll');
  if (all) all.addEventListener('change', () => { t.querySelectorAll('.sel').forEach((cb) => { cb.checked = all.checked; const id = cb.closest('tr').dataset.id; all.checked ? ui.selected.add(id) : ui.selected.delete(id); }); updateSel(); });
}
function updateSel() {
  const n = ui.selected.size, b = $('#bulkMove'); if (!b) return;
  b.disabled = !n; if ($('#bulkDelete')) $('#bulkDelete').disabled = !n; $('#selInfo').textContent = n ? `${n} selected` : '';
}

function addLead(month) {
  const r = { id: uid(), name: 'New Lead', phone: null, email: null, requirement: null, source: 'Manual', month, date: today(), stage: 'New',
    nextStep: null, followUp: null, progress: null, dealAmount: null, payments: [], notes: [], credentials: [], history: [], createdAt: nowIso(), updatedAt: nowIso() };
  log(r, 'created', { to: month, note: `Added to ${monthLabel(month)}` });
  addItem('records', r); openDrawer(r.id); render();
  setTimeout(() => { const f = $('#drawer [data-f="name"]'); if (f) { f.focus(); f.select(); } }, 50);
}

function moveDialog(records) {
  records = records.filter(Boolean); if (!records.length) return;
  const from = records[0].month || thisMonth();
  openModal(`<h2>Move ${records.length === 1 ? esc(records[0].name) : records.length + ' leads'}</h2>
    <p class="muted">Currently in ${[...new Set(records.map((r) => monthLabel(r.month)))].join(', ')}. The move is saved in each lead's history.</p>
    <div class="field"><label>Move to month</label><input type="month" id="mvTo" value="${addMonths(from, 1)}"></div>
    <div class="field" style="margin-top:10px"><label>Reason (optional)</label><input id="mvWhy" placeholder="e.g. Client asked to talk after Diwali" style="width:100%"></div>`, () => {
    const to = $('#mvTo').value, why = $('#mvWhy').value.trim();
    if (!to) return false;
    if (!guard(why)) return false;
    records.forEach((r) => moveMonth(r, to, why));
    ui.selected.clear(); toast(`Moved ${records.length} to ${monthLabel(to)}`); render(); return true;
  }, 'Move');
}

// ---------- projects ----------
function renderProjects() {
  const projects = db.records.filter(isProject);
  const months = [...new Set(projects.map((r) => r.month))].sort();
  const list = projects.filter((r) => ui.projMonth === 'all' || r.month === ui.projMonth);
  const deal = list.reduce((s, r) => s + (+r.dealAmount || 0), 0), got = list.reduce((s, r) => s + paid(r), 0);
  $('#main').innerHTML = `
    <h1>Projects</h1><p class="sub">Won leads, from kickoff to delivery. ${ui.projView === 'table' ? 'Click a column title to sort; change progress right in the table; click a row' : 'Drag a card to change its progress; click it'} for payments, notes and history.</p>
    <div class="row" style="margin-bottom:16px;align-items:flex-start"><div class="tabs" style="margin:0"><span class="tab ${ui.projMonth === 'all' ? 'active' : ''}" data-m="all">All<small>${projects.length}</small></span>
      ${months.map((m) => `<span class="tab ${ui.projMonth === m ? 'active' : ''}" data-m="${m}">${monthLabel(m)}<small>${projects.filter((r) => r.month === m).length}</small></span>`).join('')}</div>
      <span class="spacer"></span>
      <div class="seg" id="projView" role="group" aria-label="View"><button data-v="board" class="${ui.projView !== 'table' ? 'on' : ''}">${SVG('<rect x="3" y="3" width="5" height="18" rx="1.5"/><rect x="10" y="3" width="5" height="12" rx="1.5"/><rect x="17" y="3" width="4" height="8" rx="1.5"/>')}Board</button><button data-v="table" class="${ui.projView === 'table' ? 'on' : ''}">${SVG('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>')}Table</button></div></div>
    <div class="cards" style="margin-bottom:18px">${stat('Deal value', deal, list.length + ' projects', { tone: 'green', icon: 'trophy', fmt: 'money' })}${stat('Collected', got, 'of deal value', { tone: 'aqua', ring: deal ? (got / deal) * 100 : 0, fmt: 'money' })}${stat('Outstanding', deal - got, 'still to be paid', { tone: 'orange', icon: 'wallet', fmt: 'money' })}</div>
    ${ui.projView === 'table' ? projectTable(list) : `<div class="board">${PROGRESS.map((p) => {
      const cards = list.filter((r) => (r.progress || 'Yet to begin') === p);
      return `<div class="col tone-${PROG_TONE[p]}" data-p="${p}"><h4><span><span class="dot"></span>${p}</span><span class="count">${cards.length}</span></h4>${cards.length ? '' : '<div class="empty-col">Drop a project here</div>'}
        ${cards.map((r) => { const pd = paid(r), d = +r.dealAmount || 0; return `<div class="pcard" draggable="true" data-id="${r.id}">
          <div class="name">${avatar(r.name)}<span>${esc(r.name)}${r.needsReview ? ' <span class="flag">⚠</span>' : ''}</span></div>
          <div class="meta"><b>${money(d)}</b><span>${monthLabel(r.month)}</span></div>
          <div class="meta"><span>Paid ${money(pd)}</span><span class="${d - pd > 0 ? 'money-neg' : 'money-pos'}">${d - pd > 0 ? money(d - pd) + ' due' : 'Paid up'}</span></div>
          <div class="bar"><i style="width:${d ? Math.min(100, (pd / d) * 100) : 0}%"></i></div></div>`; }).join('')}</div>`;
    }).join('')}</div>`}`;
  $('#projView').querySelectorAll('[data-v]').forEach((b) => b.addEventListener('click', () => { ui.projView = b.dataset.v; try { localStorage.setItem('tracker-projview', ui.projView); } catch (e) {} $('#main').classList.add('no-anim'); renderProjects(); }));
  bindProjectTable();
  $('#main').querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { ui.projMonth = t.dataset.m; $('#main').classList.add('no-anim'); renderProjects(); }));
  $('#main').querySelectorAll('.pcard').forEach((c) => {
    c.addEventListener('click', () => openDrawer(c.dataset.id));
    c.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', c.dataset.id); c.classList.add('dragging'); });
    c.addEventListener('dragend', () => c.classList.remove('dragging'));
  });
  $('#main').querySelectorAll('.col').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', (e) => { e.preventDefault(); col.classList.remove('over'); const r = byId(e.dataTransfer.getData('text/plain')); if (r && r.progress !== col.dataset.p) { setField(r, 'progress', col.dataset.p); toast(`${r.name} → ${col.dataset.p}`); render(); } });
  });
}

// projects as a sortable table
const PROJ_COLS = [
  { key: 'name', label: 'Project', get: (r) => (r.name || '').toLowerCase() },
  { key: 'month', label: 'Month', get: (r) => r.month || '' },
  { key: 'progress', label: 'Progress', get: (r) => PROGRESS.indexOf(r.progress || 'Yet to begin') },
  { key: 'deal', label: 'Deal', num: true, get: (r) => +r.dealAmount || 0 },
  { key: 'paid', label: 'Paid', num: true, get: (r) => paid(r) },
  { key: 'due', label: 'Due', num: true, get: (r) => (+r.dealAmount || 0) - paid(r) },
  { key: 'pct', label: 'Collected', get: (r) => ((+r.dealAmount || 0) ? paid(r) / r.dealAmount : 0) },
  { key: 'next', label: 'Next step', get: (r) => (r.nextStep || '').toLowerCase() },
];
function projectTable(list) {
  if (!list.length) return '<div class="empty"><span class="big">🚀</span>No projects here yet. Set a lead\'s stage to “Won” to see it here.</div>';
  const sort = ui.projSort || { key: 'progress', dir: 1 };
  const col = PROJ_COLS.find((c) => c.key === sort.key) || PROJ_COLS[2];
  const rows = [...list].sort((a, b) => { const x = col.get(a), y = col.get(b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir || (a.name || '').localeCompare(b.name || ''); });
  const tot = (f) => money(list.reduce((s, r) => s + f(r), 0));
  return `<div class="hscroll"><table id="projTable"><thead><tr>${PROJ_COLS.map((c) => `<th class="sortable ${c.num ? 'num' : ''} ${c.key === col.key ? 'sorted' : ''}" data-sort="${c.key}">${c.label}<span class="arrow">${c.key === col.key ? (sort.dir > 0 ? '▲' : '▼') : '↕'}</span></th>`).join('')}</tr></thead><tbody>
    ${rows.map((r) => { const d = +r.dealAmount || 0, pd = paid(r), pr = r.progress || 'Yet to begin', pc = d ? Math.min(100, (pd / d) * 100) : 0;
      return `<tr class="click" data-id="${r.id}">
        <td class="c-name"><div class="namecell">${avatar(r.name)}<div><b>${esc(r.name)}</b>${rateBadge(r)}${r.needsReview ? ' <span class="flag" title="' + esc(r.needsReview) + '">⚠</span>' : ''}${r.requirement ? `<div class="cell-muted">${esc(r.requirement)}</div>` : ''}</div></div></td>
        <td class="c-month" style="white-space:nowrap">${monthLabel(r.month)}</td>
        <td class="c-stage" data-stop><select class="stageSel progSel tone-${PROG_TONE[pr]}">${PROGRESS.map((p) => `<option ${p === pr ? 'selected' : ''}>${p}</option>`).join('')}</select></td>
        <td class="num c-deal" data-label="Deal"><b>${money(d)}</b></td><td class="num money-pos c-paid" data-label="Paid">${money(pd)}</td>
        <td data-label="Due" class="num c-due ${d - pd > 0 ? 'money-neg' : 'money-pos'}">${d - pd > 0 ? money(d - pd) : 'Paid up'}</td>
        <td class="c-pct" style="min-width:110px"><div class="minibar"><div class="bar" style="margin:0;flex:1"><i style="width:${pc}%"></i></div><span>${Math.round(pc)}%</span></div></td>
        <td class="cell-muted c-next ${r.nextStep ? '' : 'blank'}" style="max-width:220px">${esc(r.nextStep || '')}</td></tr>`; }).join('')}</tbody>
    <tfoot><tr><td><b>${list.length} projects</b></td><td></td><td></td><td class="num"><b>${tot((r) => +r.dealAmount || 0)}</b></td><td class="num"><b>${tot(paid)}</b></td><td class="num"><b>${tot((r) => (+r.dealAmount || 0) - paid(r))}</b></td><td></td><td></td></tr></tfoot></table></div>`;
}
function bindProjectTable() {
  const t = $('#projTable'); if (!t) return;
  t.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    const s = ui.projSort || { key: 'progress', dir: 1 };
    ui.projSort = { key: th.dataset.sort, dir: s.key === th.dataset.sort ? -s.dir : 1 };
    $('#main').classList.add('no-anim'); renderProjects();
  }));
  t.querySelectorAll('tbody tr').forEach((tr) => {
    const r = byId(tr.dataset.id);
    tr.addEventListener('click', (e) => { if (!e.target.closest('[data-stop]')) openDrawer(r.id); });
    tr.querySelector('.progSel').addEventListener('change', (e) => { setField(r, 'progress', e.target.value); toast(`${r.name} → ${e.target.value}`); render(); });
  });
}

// ---------- record drawer ----------
function openDrawer(id) { ui.openId = id; renderDrawer(); }
function closeDrawer() { ui.openId = null; $('#drawer').hidden = true; render(); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('#modal').hidden) $('#modal').hidden = true; else if (ui.openId) closeDrawer(); } });

const HIST = {
  imported: (h) => h.note,
  created: (h) => h.note || 'Lead created',
  call_analysed: (h) => `📞 Call analysed: <b>${esc(h.note || '')}</b>`,
  whatsapp_sent: (h) => `💬 WhatsApp sent: <b>${esc(h.note || '')}</b>`,
  whatsapp_failed: (h) => `<span class="flag">⚠ ${esc(h.note || 'WhatsApp not sent')}</span>`,
  deleted: (h) => `<b>Deleted</b> — moved to the Bin${h.note ? ' — ' + esc(h.note) : ''}`,
  restored: (h) => `<b>Restored from the Bin</b>`,
  month_moved: (h) => `Moved <b>${monthLabel(h.from)} → ${monthLabel(h.to)}</b>${h.note ? ' — ' + esc(h.note) : ''}`,
  stage: (h) => `Stage: ${esc(h.from || '—')} → <b>${esc(h.to)}</b>`,
  won: (h) => `<b>${esc(h.note)}</b>`,
  progress: (h) => `Project progress: ${esc(h.from || '—')} → <b>${esc(h.to)}</b>`,
  payment: (h) => `Payment received: <b>${money(h.amount)}</b>${h.note ? ' — ' + esc(h.note) : ''}`,
  payment_removed: (h) => `Payment removed: ${money(h.amount)}`,
  edit: (h) => `${esc(h.field)}: ${esc(h.field === 'Deal amount' ? money(h.from) : h.from || '—')} → <b>${esc(h.field === 'Deal amount' ? money(h.to) : h.to || '—')}</b>`,
};

// ---------- call analysis (Claude, through /api/analyze-call) ----------
const RATE = { Hot: { icon: '🔥', tone: 'red' }, Warm: { icon: '☀️', tone: 'orange' }, Cold: { icon: '❄️', tone: 'blue' } };
const SERVICE_LABEL = { erp: 'ERP / CRM software', app: 'Mobile app', website: 'Website', marketing: 'Digital marketing', general: 'General enquiry' };
const rateBadge = (r) => (r.rating && RATE[r.rating.level] ? ` <span class="rate tone-${RATE[r.rating.level].tone}" title="${esc(r.rating.reason || '')}">${RATE[r.rating.level].icon} ${r.rating.level}</span>` : '');
async function analyseCall(r, transcript, callDate) {
  const { data } = await sb.auth.getSession();
  const token = data && data.session && data.session.access_token;
  let res;
  try {
    res = await fetch('/api/analyze-call', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ transcript, callDate, lead: { name: r.name, requirement: r.requirement, source: r.source, stage: r.stage } }) });
  } catch (e) { throw new Error('Could not reach the call analysis. Check your internet and try again.'); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.analysis) throw new Error(j.error || (res.status === 404 ? 'Call analysis is not on this site yet.' : `Call analysis failed (${res.status}).`));
  return j.analysis;
}
// Saves the call on the lead and fills in what the call settled. The stage is only suggested.
function applyCall(r, transcript, date, a) {
  (r.calls = r.calls || []).push({ id: uid(), at: nowIso(), date, by: meName(), transcript, ...a });
  r.rating = { level: a.rating, reason: a.ratingReason, at: nowIso() };
  log(r, 'call_analysed', { note: `${a.rating} — ${a.ratingReason}` });
  if (!r.requirement && a.requirement) setField(r, 'requirement', a.requirement);
  if (a.nextStep) setField(r, 'nextStep', a.nextStep);
  if (a.followUpDate) setField(r, 'followUp', a.followUpDate);
  if (!r.dealAmount && a.budgetAmount) setField(r, 'dealAmount', Math.round(a.budgetAmount));
  r.updatedAt = nowIso(); save(r);
}
function callCard(r, c, latest) {
  const rt = RATE[c.rating] || RATE.Warm;
  const facts = [SERVICE_LABEL[c.service] || c.service, c.budget && `Budget: ${c.budget}`, c.timeline && `When: ${c.timeline}`].filter(Boolean);
  const sug = latest && c.suggestedStage && c.suggestedStage !== r.stage && STAGES.includes(c.suggestedStage);
  return `<div class="call tone-${rt.tone}">
    <div class="when"><span class="rate tone-${rt.tone}">${rt.icon} ${esc(c.rating)}</span> <span>${when(c.date)}${c.by ? ' · ' + esc(c.by) : ''}</span></div>
    <div class="call-why">${esc(c.ratingReason || '')}</div>
    <div class="call-sum">${esc(c.summary || '')}</div>
    ${facts.length ? `<div class="cell-muted">${facts.map(esc).join(' · ')}</div>` : ''}
    ${(c.concerns || []).length ? `<div class="cell-muted">Concerns: ${c.concerns.map(esc).join('; ')}</div>` : ''}
    ${c.nextStep ? `<div><b>Next:</b> ${esc(c.nextStep)}${c.followUpDate ? ` <span class="cell-muted">(follow up ${when(c.followUpDate)})</span>` : ''}</div>` : ''}
    ${sug ? `<button class="ghost" data-sugstage="${esc(c.suggestedStage)}">Move stage to ${esc(c.suggestedStage)}</button>` : ''}
    <details><summary>Transcript</summary><div class="call-tx">${esc(c.transcript || '')}</div></details>
  </div>`;
}

function renderDrawer() {
  const r = byId(ui.openId); const d = $('#drawer');
  if (!r) { d.hidden = true; return; }
  const pd = paid(r), deal = +r.dealAmount || 0;
  const f = (key, label, type = 'text', opts = {}) => `<div class="field ${opts.full ? 'full' : ''}"><label>${label}</label>${
    type === 'select' ? `<select data-f="${key}">${opts.options.map((o) => `<option ${o === r[key] ? 'selected' : ''}>${o}</option>`).join('')}</select>`
    : type === 'textarea' ? `<textarea data-f="${key}" rows="2">${esc(r[key] || '')}</textarea>`
    : `<input data-f="${key}" type="${type}" value="${esc(r[key] ?? '')}" ${opts.ro ? 'readonly' : ''}>`}</div>`;

  const si = STAGES.indexOf(r.stage);
  const steps = (isProject(r) ? PROGRESS : STAGES).map((st, i) => {
    const cur = isProject(r) ? r.progress === st : r.stage === st;
    const cls = cur ? (st === 'Lost' ? 'lost' : 'cur') : (!isProject(r) && st !== 'Lost' && r.stage !== 'Lost' && i < si ? 'past' : '');
    return `<button class="${cls}" data-step="${st}" title="Set to ${st}">${st}</button>`;
  }).join('');
  d.innerHTML = `<div class="drawer-head tone-${isProject(r) ? PROG_TONE[r.progress || 'Yet to begin'] : STAGE_TONE[r.stage]}"><button class="ghost close" id="dClose">✕ Close</button>
    <h1 style="padding-right:80px">${avatar(r.name)}${esc(r.name)}</h1>
    <div class="row" style="margin-top:8px"><span class="pill ${stageCls(r.stage)}">${r.stage}</span>
      ${isProject(r) ? `<span class="pill ${progCls(r.progress)}">${r.progress || 'Yet to begin'}</span>` : ''}<span class="muted">${monthLabel(r.month)} · from ${esc(r.source || 'Manual')}</span>
      <span class="spacer"></span><button id="dMove">Move month…</button></div>
    <div class="stepper" id="dSteps" data-kind="${isProject(r) ? 'progress' : 'stage'}">${steps}</div></div>
    ${r.needsReview ? `<div class="callout"><b>Check this record</b>${esc(r.needsReview)}. <button class="ghost" id="dReviewed">Mark as checked</button></div>` : ''}
    <div class="grid2">
      ${f('name', 'Name / company')}${f('requirement', 'What they need')}
      ${f('phone', 'Phone')}${f('email', 'Email')}
      ${f('stage', 'Lead stage', 'select', { options: STAGES })}
      ${isProject(r) ? f('progress', 'Project progress', 'select', { options: PROGRESS }) : f('date', 'First contact', 'date')}
      ${f('dealAmount', 'Deal amount (₹)', 'number')}${f('followUp', 'Follow-up date', 'date')}
      ${f('nextStep', 'Next step / meeting', 'textarea', { full: true })}
    </div>

    <h3>Payments</h3>
    <div class="money-strip"><div><small>Deal</small><b>${money(deal)}</b></div><div><small>Paid</small><b class="money-pos">${money(pd)}</b></div><div><small>Balance</small><b class="${deal - pd > 0 ? 'money-neg' : ''}">${money(deal - pd)}</b></div></div>
    ${deal ? `<div class="bar" style="margin:0 0 12px"><i style="width:${Math.min(100, (pd / deal) * 100)}%"></i></div>` : ''}
    ${(r.payments || []).length ? `<table><tbody>${r.payments.map((p) => `<tr><td>${p.date ? when(p.date) : '<span class="muted">date not recorded</span>'}</td><td class="num">${money(p.amount)}</td><td class="cell-muted">${esc(p.note || '')}</td><td style="width:30px"><button class="ghost danger" data-delpay="${p.id}">✕</button></td></tr>`).join('')}</tbody></table>` : ''}
    <div class="row" style="margin-top:8px"><input type="date" id="pDate" value="${today()}"><input type="number" id="pAmt" placeholder="Amount ₹" style="width:120px"><input id="pNote" placeholder="Note (e.g. advance, UPI)" style="flex:1"><button id="pAdd">Add payment</button></div>

    <h3>Calls</h3>
    <div class="callbox">
      <textarea id="cTranscript" rows="3" placeholder="Paste a call transcript here — Hindi, English or mixed. Claude will summarise it and rate the lead."></textarea>
      <div class="row"><label class="muted" for="cDate">Call date</label><input type="date" id="cDate" value="${today()}"><span class="spacer"></span><button class="primary" id="cAnalyse">Analyse call</button></div>
    </div>
    ${[...(r.calls || [])].reverse().map((c, i) => callCard(r, c, i === 0)).join('')}

    <h3>Notes</h3>
    <div class="row"><textarea id="nText" placeholder="Call summary, decision, update…" rows="2" style="flex:1"></textarea><button id="nAdd">Add</button></div>
    <div style="margin-top:8px">${[...(r.notes || [])].reverse().map((n) => `<div class="note"><div class="when"><span>${when(n.at)}${n.by ? ' · ' + esc(n.by) : ''}${n.source ? ' · ' + esc(n.source) : ''}</span><button class="ghost danger" data-delnote="${n.id}">✕</button></div>${esc(n.text)}</div>`).join('') || '<p class="muted">No notes yet.</p>'}</div>

    <h3>Logins for this client</h3>
    <p class="muted" style="margin-top:0">Only <b>where</b> each login is kept — never the password. Store the secret in your password manager.</p>
    ${credTable(r.credentials || [], r)}
    <div class="row" style="margin-top:8px"><input id="cLabel" placeholder="Service (e.g. Supabase, client Gmail)" style="flex:1"><input id="cVault" placeholder="Vault item (e.g. Bitwarden › Clients › ${esc(r.name)})" style="flex:1.4"><button id="cAdd">Add</button></div>

    <h3>History</h3>
    <ul class="timeline">${[...(r.history || [])].reverse().map((h) => `<li class="${h.type}"><div>${(HIST[h.type] || ((x) => esc(x.note || x.type)))(h)}</div><div class="when">${when(h.at)}${h.by ? ' · ' + esc(h.by) : ''}</div></li>`).join('')}</ul>
    <details><summary>More</summary><button class="danger" id="dDelete">Delete this record (moves to the Bin)</button></details>`;
  d.hidden = false;

  $('#dClose').onclick = closeDrawer;
  d.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => {
    const k = $('#dSteps').dataset.kind, v = b.dataset.step; if (r[k] === v) return;
    setField(r, k, v); if (k === 'stage' && v === 'Won') celebrate(r.name); render();
  }));
  $('#dMove').onclick = () => moveDialog([r]);
  if ($('#dReviewed')) $('#dReviewed').onclick = () => { delete r.needsReview; save(r); render(); };
  d.querySelectorAll('[data-f]').forEach((el) => el.addEventListener('change', () => {
    let v = el.value; const k = el.dataset.f;
    if (k === 'dealAmount') v = v === '' ? null : Number(v);
    if (k === 'name' && !v.trim()) { el.value = r.name; return; }
    if (!setField(r, k, v)) { el.value = r[k] ?? ''; return; }
    if (k === 'stage' && v === 'Won') celebrate(r.name);
    // Only redraw the panel when the change shows up in it; otherwise the box you just clicked or
    // tabbed into would be replaced and lose the click.
    const shows = ['name', 'stage', 'dealAmount'].includes(k);
    render(true);
    if (shows) setTimeout(() => { // after the cursor has moved: redraw, then put it back where it went
      const a = document.activeElement, sel = a && d.contains(a) ? (a.dataset.f ? `[data-f="${a.dataset.f}"]` : a.id ? '#' + a.id : null) : null;
      if (ui.openId === r.id) renderDrawer();
      if (sel) d.querySelector(sel)?.focus();
    }, 0);
  }));
  $('#pAdd').onclick = () => {
    const amt = Number($('#pAmt').value), note = $('#pNote').value.trim();
    if (!amt) return toast('Enter an amount', true);
    if (!guard(note)) return;
    r.payments.push({ id: uid(), date: $('#pDate').value || null, amount: amt, note: note || null });
    log(r, 'payment', { amount: amt, note: note || null }); save(r); render();
  };
  d.querySelectorAll('[data-delpay]').forEach((b) => (b.onclick = () => {
    const p = r.payments.find((x) => x.id === b.dataset.delpay);
    if (!confirm(`Remove payment of ${money(p.amount)}?`)) return;
    r.payments = r.payments.filter((x) => x !== p); log(r, 'payment_removed', { amount: p.amount }); save(r); render();
  }));
  $('#cAnalyse').onclick = async () => {
    const t = $('#cTranscript').value.trim(), date = $('#cDate').value || today();
    if (t.length < 30) return toast('Paste the call transcript first', true);
    if (!guard(t)) return;
    const b = $('#cAnalyse'); b.disabled = true; b.textContent = 'Reading the call…';
    try {
      const a = await analyseCall(r, t, date);
      if (!byId(r.id)) return; // deleted meanwhile
      applyCall(r, t, date, a);
      toast(`${RATE[a.rating].icon} ${r.name}: ${a.rating} lead`);
      render();
    } catch (e) {
      toast(e.message, true);
      if (ui.openId === r.id && $('#cAnalyse')) { $('#cAnalyse').disabled = false; $('#cAnalyse').textContent = 'Analyse call'; }
    }
  };
  d.querySelectorAll('[data-sugstage]').forEach((b) => (b.onclick = () => { setField(r, 'stage', b.dataset.sugstage); if (b.dataset.sugstage === 'Won') celebrate(r.name); render(); }));
  $('#nAdd').onclick = () => {
    const t = $('#nText').value.trim(); if (!t || !guard(t)) return;
    r.notes.push({ id: uid(), at: nowIso(), text: t, by: meName() }); r.updatedAt = nowIso(); save(r); render();
  };
  d.querySelectorAll('[data-delnote]').forEach((b) => (b.onclick = () => { if (confirm('Delete this note?')) { r.notes = r.notes.filter((n) => n.id !== b.dataset.delnote); save(r); render(); } }));
  $('#cAdd').onclick = () => {
    const label = $('#cLabel').value.trim(), vault = $('#cVault').value.trim();
    if (!label || !guard(label) || !guard(vault)) return;
    (r.credentials = r.credentials || []).push({ id: uid(), label, vaultItem: vault, status: vault ? 'In vault & rotated' : 'Move to vault', rotate: false, priority: 'normal', note: null });
    save(r); render();
  };
  bindCredTable(d, r.credentials, r);
  $('#dDelete').onclick = () => deleteDialog([r]);
}

// ---------- credentials ----------
function allCreds() {
  return [...(db.accounts || []).map((c) => ({ ...c, owner: 'Foundly (company)', ref: c })),
    ...db.records.flatMap((r) => (r.credentials || []).map((c) => ({ ...c, owner: r.name, rid: r.id, ref: c })))];
}

// grouped = client logins: one heading per project, its logins listed underneath
function credTable(list, r, showOwner = false, grouped = false) {
  if (!list.length) return '<p class="muted">None recorded.</p>';
  const cols = (showOwner && !grouped ? 1 : 0) + 3;
  const head = (c, i) => {
    if (!grouped || (i > 0 && list[i - 1].rid === c.rid)) return '';
    const mine = list.filter((x) => x.rid === c.rid), saved = mine.filter((x) => x.enc).length;
    return `<tr class="cred-grp" data-grp="${c.rid}" data-q="${esc((c.owner + ' ' + mine.map((x) => x.label + ' ' + (x.login || '')).join(' ')).toLowerCase())}"><td colspan="${cols}"><div class="namecell">${avatar(c.owner)}<div><a href="#" data-open="${c.rid}"><b>${esc(c.owner)}</b></a>
      <div class="cell-muted">${mine.length} login${mine.length === 1 ? '' : 's'} · ${saved} password${saved === 1 ? '' : 's'} saved</div></div></div></td></tr>`;
  };
  return `<table class="credTable ${grouped ? 'grouped' : ''}"><thead><tr>${showOwner && !grouped ? '<th>Client</th>' : ''}<th>Service</th><th>ID &amp; password</th><th></th></tr></thead><tbody>
    ${list.map((c, i) => `${head(c, i)}<tr data-cid="${c.id}" ${grouped ? `data-grp="${c.rid}"` : ''}>${showOwner && !grouped ? `<td class="c-owner">${c.rid ? `<a href="#" data-open="${c.rid}">${esc(c.owner)}</a>` : esc(c.owner)}</td>` : ''}
      <td class="c-label">${esc(c.label)}${c.note ? `<div class="cell-muted">${esc(c.note)}</div>` : ''}</td>
      <td class="c-pw" data-label="ID & password">${c.enc || c.login
        ? `<div class="pw-id"><span class="pw-k">ID</span>${c.login ? `<span class="pw-login" title="${esc(c.login)}">${esc(c.login)}</span><button class="ghost icon idCopy" title="Copy ID">${COPY}</button>` : '<button class="linkish pwEdit">+ Add ID</button>'}</div>
           <div class="pw"><span class="pw-k">PW</span>${c.enc ? `<code class="pw-val">••••••••••</code>
            <button class="ghost icon pwEye" title="Show password">${EYE}</button><button class="ghost icon pwCopy" title="Copy password">${COPY}</button>` : '<button class="linkish pwEdit">+ Add password</button>'}<button class="ghost icon pwEdit" title="Edit ID or password">✎</button></div>`
        : `<button class="pwAdd">+ Add ID &amp; password</button>`}${c.vaultItem ? `<div class="cell-muted">Also in: ${esc(c.vaultItem)}</div>` : ''}</td>
      <td class="c-del"><button class="ghost danger cDel" title="Remove">✕</button></td></tr>`).join('')}</tbody></table>`;
}

function bindCredTable(root, _list, r) {
  root.querySelectorAll('.credTable tr[data-cid]').forEach((tr) => {
    const id = tr.dataset.cid;
    const find = () => allCreds().find((c) => c.id === id);
    const owner = (c) => (c.rid ? byId(c.rid) : c.ref);
    const pwVal = tr.querySelector('.pw-val'), eye = tr.querySelector('.pwEye');
    const reveal = (text) => {
      pwVal.textContent = text; pwVal.classList.add('shown'); eye.innerHTML = EYE_OFF; eye.title = 'Hide password';
      clearTimeout(tr.hideT); tr.hideT = setTimeout(() => hide(), 30000); // hides itself after 30 seconds
    };
    const hide = () => { if (!pwVal) return; pwVal.textContent = '••••••••••'; pwVal.classList.remove('shown'); eye.innerHTML = EYE; eye.title = 'Show password'; };
    const plain = async () => { const pass = await unlockVault(); if (!pass) return null; try { return await decryptSecret(find().ref.enc, pass); } catch (e) { toast('Could not open this password with the current vault passphrase.', true); return null; } };
    if (eye) eye.addEventListener('click', async () => { if (pwVal.classList.contains('shown')) return hide(); const p = await plain(); if (p != null) reveal(p); });
    tr.querySelector('.pwCopy')?.addEventListener('click', async () => { const p = await plain(); if (p == null) return; try { await navigator.clipboard.writeText(p); toast('Password copied'); } catch (e) { reveal(p); toast('Could not copy — the password is shown instead', true); } });
    tr.querySelectorAll('.pwEdit').forEach((b) => b.addEventListener('click', () => passwordDialog(find(), () => save(owner(find())))));
    tr.querySelector('.idCopy')?.addEventListener('click', async () => { try { await navigator.clipboard.writeText(find().ref.login); toast('ID copied'); } catch (e) { toast('Could not copy', true); } });
    tr.querySelector('.pwAdd')?.addEventListener('click', () => passwordDialog(find(), () => save(owner(find()))));
    tr.querySelector('.cDel').addEventListener('click', () => {
      const c = find(); if (!confirm(`Remove "${c.label}" from the checklist?`)) return;
      if (c.rid) { const rec = byId(c.rid); rec.credentials = rec.credentials.filter((x) => x.id !== id); save(rec); } else removeItem('accounts', c.ref);
      render();
    });
    const a = tr.querySelector('[data-open]'); if (a) a.addEventListener('click', (e) => { e.preventDefault(); openDrawer(a.dataset.open); });
  });
}

const EYE = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.9 17.9A10.4 10.4 0 0 1 12 19c-6.4 0-10-7-10-7a18.4 18.4 0 0 1 5.1-5.9M9.9 5.2A9.6 9.6 0 0 1 12 5c6.4 0 10 7 10 7a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2"/><path d="M2 2l20 20"/></svg>';
const COPY = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

// Ask for the vault passphrase once per session. The first time, you choose it (typed twice).
// After that, a passphrase is only accepted if it opens a password that is already saved,
// so the two of you can never end up with two different passphrases.
function unlockVault() {
  if (vaultPass) { touchVault(); return Promise.resolve(vaultPass); }
  const sample = allCreds().find((c) => c.enc);
  return new Promise((resolve) => {
    let done = false; const finish = (v) => { if (!done) { done = true; resolve(v); } };
    openModal(sample
      ? `<h2>Unlock passwords</h2><p class="muted" style="margin:0 0 12px">Enter the vault passphrase your team uses. It stays in this tab only and locks again after 15 minutes, on sign-out, or when you close the tab.</p>
         <div class="field"><label>Vault passphrase</label><input type="password" id="vpass" autocomplete="new-password"></div>`
      : `<h2>Create the vault passphrase</h2><p class="muted" style="margin:0 0 12px">This is not a login password. It's one master passphrase for the tracker. Passwords are encrypted with this passphrase before they are saved, so nobody can read them without it — not even someone with access to the database. <b>Share it with your partner in person or by phone, not in chat or email.</b> If it's lost, saved passwords can't be recovered.</p>
         <div class="field"><label>New vault passphrase (at least 10 characters)</label><input type="password" id="vpass" autocomplete="new-password"></div>
         <div class="field"><label>Type it again</label><input type="password" id="vpass2" autocomplete="new-password"></div>`,
    () => {
      const p = $('#vpass').value;
      if (!sample) {
        if (p.length < 10) { toast('Use at least 10 characters', true); return false; }
        if (p !== $('#vpass2').value) { toast("The two passphrases don't match", true); return false; }
        vaultPass = p; touchVault(); $('#modal').hidden = true; syncLockBtn(); finish(p); return false;
      }
      $('#mOk').disabled = true; $('#mOk').textContent = 'Checking…';
      decryptSecret(sample.enc, p).then(() => { vaultPass = p; touchVault(); $('#modal').hidden = true; syncLockBtn(); finish(p); })
        .catch(() => { $('#mOk').disabled = false; $('#mOk').textContent = 'Unlock'; toast('Wrong vault passphrase', true); $('#vpass').select(); });
      return false; // the modal closes itself once the passphrase checks out
    }, sample ? 'Unlock' : 'Create passphrase');
    $('#mCancel').addEventListener('click', () => finish(null));
    setTimeout(() => $('#vpass')?.focus(), 50);
  });
}

// One form: ID, password, and — only while the vault is locked — the team's vault passphrase underneath.
async function passwordDialog(c, onSaved) {
  const sample = allCreds().find((x) => x.enc), creating = !sample, locked = !vaultPass;
  let current = '';
  if (c.ref.enc && vaultPass) { try { current = await decryptSecret(c.ref.enc, vaultPass); } catch (e) {} }
  const keepNote = c.ref.enc && locked;
  const projects = c.isNew ? db.records.filter(isProject).sort((a, b) => a.name.localeCompare(b.name)) : [];
  openModal(`${c.isNew
      ? `<h2>Add credential</h2>
    <div class="grid2"><div class="field"><label>Client / project</label><select id="crOwner"><option value="">Choose…</option><option value="company">Foundly (company)</option>
      <optgroup label="Projects">${projects.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}</optgroup></select></div>
    <div class="field"><label>Service / what it's for</label><input id="crLabel" autocomplete="off" placeholder="e.g. Supabase, Gmail, Play Console"></div></div>`
      : `<h2>${c.ref.enc || c.ref.login ? 'Edit' : 'Add'} ID &amp; password</h2><p class="muted" style="margin:0 0 12px">${esc(c.owner)} · ${esc(c.label)}</p>`}
    <div class="field"><label>ID — username, email or phone you log in with</label><input id="pwLogin" name="cred-id" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="e.g. foundly.official@gmail.com" value="${esc(c.ref.login || '')}"></div>
    <div class="field"><label>Password for this ID</label><div class="pw-input"><input type="password" id="pwNew" autocomplete="new-password" value="${esc(current)}" placeholder="${keepNote ? 'Leave empty to keep the saved password' : 'Password, token or key'}"><button type="button" class="ghost icon" id="pwPeek" title="Show">${EYE}</button></div></div>
    ${locked ? `<div class="vault-box"><div class="vault-h">🔒 Team vault passphrase <span>${creating ? 'first time only' : 'needed to encrypt the password'}</span></div>
      <p>${creating
        ? 'This is <b>not</b> the password above. It is one master passphrase you choose now; it locks every saved password so nobody can read them from the database. You\u2019ll type it once per session. Share it with your partner in person or by phone. If it is lost, saved passwords can\u2019t be recovered.'
        : 'This is <b>not</b> the password above — it\u2019s the master passphrase your team chose for the tracker. You only enter it once per session.'}</p>
      <div class="grid2"><div class="field ${creating ? '' : 'full'}"><label>${creating ? 'Choose a passphrase (10+ characters)' : 'Vault passphrase'}</label><input type="password" id="vpass" autocomplete="new-password"></div>
      ${creating ? '<div class="field"><label>Type the passphrase again</label><input type="password" id="vpass2" autocomplete="new-password"></div>' : ''}</div></div>` : ''}
    <p class="muted" style="font-size:12.5px;margin:6px 0 0">The ID is shown on the page; only the password is encrypted.${c.ref.enc && !locked ? ' Clear both fields and save to remove them.' : ''}</p>`, () => {
    const login = $('#pwLogin').value.trim(), pw = $('#pwNew').value;
    let newOwner = null, newLabel = '';
    if (c.isNew) {
      newOwner = $('#crOwner').value; newLabel = capName($('#crLabel').value.trim());
      if (!newOwner) { toast('Choose the client or project', true); $('#crOwner').focus(); return false; }
      if (!newLabel) { toast('Say what the login is for, e.g. Supabase', true); $('#crLabel').focus(); return false; }
      if (!guard(newLabel)) return false;
    }
    const keep = !pw && c.ref.enc && !vaultPass; // locked + empty password = keep the saved one
    if (!login && (pw || keep)) { toast('Add the ID that goes with this password', true); $('#pwLogin').focus(); return false; }
    if (!guard(login)) return false;
    const finish = (enc) => {
      if (c.isNew) c.ref = { id: uid(), label: newLabel, vaultItem: '', status: enc ? CRED_DONE : 'Move to vault', priority: 'normal', note: null };
      c.ref.login = login || null;
      if (enc) c.ref.enc = enc; else if (!keep) delete c.ref.enc;
      if (enc && c.ref.status === 'Move to vault') c.ref.status = 'In vault – rotate';
      if (c.isNew) {
        if (newOwner === 'company') addItem('accounts', c.ref);
        else { const rec = byId(newOwner); (rec.credentials = rec.credentials || []).push(c.ref); save(rec); }
      } else onSaved();
      $('#modal').hidden = true; render();
      toast(c.isNew ? `${newLabel} added${enc ? ' (password encrypted)' : ''}` : enc ? 'ID and password saved (password encrypted)' : login ? 'ID saved' : 'Removed');
    };
    if (!pw) { finish(null); return false; }
    const go = (pass) => { $('#mOk').disabled = true; $('#mOk').textContent = 'Encrypting…'; encryptSecret(pw, pass).then(finish); };
    if (vaultPass) { touchVault(); go(vaultPass); return false; }
    const vp = $('#vpass').value;
    if (!vp) { toast('Enter the vault passphrase to save the password', true); $('#vpass').focus(); return false; }
    if (creating) {
      if (vp.length < 10) { toast('The vault passphrase needs at least 10 characters', true); return false; }
      if (vp !== $('#vpass2').value) { toast("The two vault passphrases don't match", true); return false; }
      if (vp === pw) { toast('Choose a vault passphrase that is different from this password', true); return false; }
      vaultPass = vp; touchVault(); go(vp); return false;
    }
    $('#mOk').disabled = true; $('#mOk').textContent = 'Checking…';
    decryptSecret(sample.enc, vp).then(() => { vaultPass = vp; touchVault(); go(vp); })
      .catch(() => { $('#mOk').disabled = false; $('#mOk').textContent = 'Save'; toast('Wrong vault passphrase', true); $('#vpass').select(); });
    return false;
  }, 'Save');
  $('#pwPeek').onclick = () => { const i = $('#pwNew'); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; $('#pwPeek').innerHTML = show ? EYE_OFF : EYE; };
  setTimeout(() => $(c.isNew ? '#crOwner' : c.ref.login ? '#pwNew' : '#pwLogin')?.focus(), 50);
}

function renderCredentials() {
  const all = allCreds();
  const todo = all.filter((c) => !c.enc);
  const sort = (a, b) => (a.priority === 'high' ? 0 : 1) - (b.priority === 'high' ? 0 : 1) || a.owner.localeCompare(b.owner);
  $('#main').innerHTML = `
    <div class="row"><div><h1>Credentials</h1><p class="sub">Every login the business holds. Passwords are saved encrypted. Click the eye to see one.</p></div><span class="spacer"></span>
      <button class="primary" id="addCred">+ Add credential</button></div>
    ${todo.length ? `<div class="callout"><b>${todo.length} of ${all.length} logins have no password saved yet</b>
      Click <span class="kw">+ Add ID &amp; password</span> on each one. Passwords that were typed into the Google Sheet are still visible there, so once they're saved here, delete them from the sheet and clear its version history.</div>` : ''}
    <div class="callout info"><div class="row" style="align-items:flex-start"><div style="flex:1"><b>Passwords are encrypted</b>
      Click <span class="kw">+ Add credential</span> for a new login, <span class="kw">+ Add ID &amp; password</span> to fill one in, and the <span class="kw">eye</span> to see it. Each password is encrypted in your browser with the team's vault passphrase before it is saved, so the database only ever holds scrambled text. Other fields still refuse anything that looks like a password.</div>
      <button id="lockVault" ${vaultPass ? '' : 'hidden'}>Lock passwords</button></div></div>
    <h2 style="--h:var(--c-violet)">Company accounts</h2>${credTable(all.filter((c) => !c.rid).sort(sort), null, true)}
    <div class="row" style="margin-top:28px;margin-bottom:12px;align-items:center"><h2 style="--h:var(--c-pink);margin:0">Client logins <span class="muted" style="font-size:13px;font-weight:500">· by project</span></h2><span class="spacer"></span>
      <label class="search"><input id="credSearch" type="search" name="cred-filter" role="searchbox" placeholder="Search client, service or ID…" value="${esc(ui.credSearch || '')}" autocomplete="off" data-lpignore="true" data-1p-ignore></label></div>
    <p class="muted" id="credNone" hidden style="padding:18px;text-align:center">No client matches “<span></span>”.</p>${credTable(all.filter((c) => c.rid).sort((a, b) => a.owner.localeCompare(b.owner) || (a.rid < b.rid ? -1 : a.rid > b.rid ? 1 : 0) || sort(a, b)), null, true, true)}`;
  bindCredTable($('#main'));
  $('#lockVault')?.addEventListener('click', () => { lockVault(); toast('Passwords locked'); });
  // filter in place (no re-render) so typing never loses focus
  const filterCreds = () => {
    const q = (ui.credSearch || '').trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
    let shown = 0;
    document.querySelectorAll('.credTable.grouped tr.cred-grp').forEach((g) => {
      const hit = words.every((w) => g.dataset.q.includes(w)); if (hit) shown++;
      document.querySelectorAll(`.credTable.grouped tr[data-grp="${g.dataset.grp}"]`).forEach((r) => (r.hidden = !hit));
    });
    const none = $('#credNone'); none.hidden = shown > 0; none.querySelector('span').textContent = ui.credSearch || '';
    const t = document.querySelector('.credTable.grouped'); if (t) t.hidden = shown === 0;
  };
  // Ignore text the browser fills in by itself (e.g. a saved email) — only typing, pasting or clearing counts.
  let typed = false;
  ['keydown', 'paste', 'cut', 'drop'].forEach((ev) => $('#credSearch').addEventListener(ev, () => (typed = true)));
  $('#credSearch').addEventListener('input', (e) => {
    if (!typed && e.target.value) { e.target.value = ui.credSearch || ''; return; }
    typed = false; ui.credSearch = e.target.value; filterCreds();
  });
  $('#credSearch').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ui.credSearch = ''; filterCreds(); } });
  filterCreds();
  document.querySelectorAll('.cred-grp [data-open]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); openDrawer(a.dataset.open); }));
  $('#addCred').addEventListener('click', () => passwordDialog({ isNew: true, ref: {}, owner: '', label: '' }));
}

// ---------- simple editable tables ----------
function editableTable({ title, sub, key, cols, blank, footer }) {
  const rows = db[key];
  $('#main').innerHTML = `<div class="row"><div><h1>${title}</h1><p class="sub">${sub}</p></div><span class="spacer"></span><button class="primary" id="addRow">+ Add row</button></div>
    <table id="et"><thead><tr>${cols.map((c) => `<th class="${c.type === 'number' ? 'num' : ''}" style="${c.w ? 'width:' + c.w : ''}">${c.label}</th>`).join('')}<th style="width:30px"></th></tr></thead><tbody>
    ${rows.map((row) => `<tr data-id="${row.id}" class="${row.done ? 'done' : ''}">${cols.map((c, ci) => `<td class="${ci === 0 ? 'c-first' : ''} ${c.type === 'checkbox' ? 'c-check' : ''}" data-label="${esc(c.label)}">${
      c.type === 'select' ? `<select data-k="${c.key}">${c.options.map((o) => `<option ${o === row[c.key] ? 'selected' : ''}>${o}</option>`).join('')}</select>`
      : c.type === 'checkbox' ? `<input type="checkbox" data-k="${c.key}" ${row[c.key] ? 'checked' : ''} style="width:auto">`
      : `<input data-k="${c.key}" type="${c.type || 'text'}" value="${esc(row[c.key] ?? '')}" ${c.type === 'number' ? 'style="text-align:right"' : ''}>`}</td>`).join('')}
      <td class="c-del"><button class="ghost danger" data-del title="Delete row">✕</button></td></tr>`).join('')}</tbody>
    ${footer ? `<tfoot><tr>${footer(rows)}</tr></tfoot>` : ''}</table>`;
  $('#addRow').onclick = () => { addItem(key, { id: uid(), ...blank }); render(); setTimeout(() => { const i = $('#et tbody tr:last-child input'); if (i) i.focus(); }, 30); };
  $('#et').querySelectorAll('tr[data-id]').forEach((tr) => {
    const row = rows.find((x) => x.id === tr.dataset.id);
    tr.querySelectorAll('[data-k]').forEach((el) => el.addEventListener('change', () => {
      const c = cols.find((x) => x.key === el.dataset.k);
      let v = c.type === 'checkbox' ? el.checked : c.type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value.trim() || null;
      if (typeof v === 'string' && !guard(v)) { el.value = row[c.key] ?? ''; return; }
      if (c.cap && typeof v === 'string') { v = capName(v); el.value = v; }
      row[c.key] = v; save(row); if (footer || c.type === 'checkbox') render();
    }));
    tr.querySelector('[data-del]').onclick = () => { if (confirm('Delete this row?')) { removeItem(key, row); render(); } };
  });
}
const sumFoot = (cols, field) => (rows) => cols.map((c) => `<td class="num"><b>${c.key === field ? money(rows.reduce((s, r) => s + (c.activeOnly && !r.active ? 0 : +r[field] || 0), 0)) : ''}</b></td>`).join('') + '<td></td>';

function renderRetainers() {
  const cols = [{ key: 'client', label: 'Client', cap: true }, { key: 'service', label: 'Service (reels, ads, video…)' }, { key: 'amount', label: 'Per month (₹)', type: 'number', w: '150px', activeOnly: true }, { key: 'active', label: 'Active', type: 'checkbox', w: '70px' }];
  editableTable({ title: 'Monthly retainers', sub: 'Recurring monthly work (from the “Monthly” sheet). Total counts active rows only.', key: 'retainers', cols, blank: { client: '', service: '', amount: null, active: true }, footer: sumFoot(cols, 'amount') });
}
function renderMarketing() {
  editableTable({ title: 'Marketing channels', sub: 'Where leads come from and how each channel is performing.', key: 'marketing',
    cols: [{ key: 'platform', label: 'Platform' }, { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive', 'Yet to create'], w: '160px' }, { key: 'response', label: 'Response', type: 'select', options: ['High Performing', 'Average', 'Below Average', 'NA'], w: '170px' }, { key: 'notes', label: 'Notes' }],
    blank: { platform: '', status: 'Yet to create', response: 'NA', notes: null } });
}
function renderExpenses() {
  const cols = [{ key: 'date', label: 'Date', type: 'date', w: '150px' }, { key: 'item', label: 'Item' }, { key: 'category', label: 'Category', type: 'select', options: ['Business setup', 'Marketing', 'Software', 'Salary', 'Office', 'Other'], w: '160px' }, { key: 'amount', label: 'Amount (₹)', type: 'number', w: '140px' }, { key: 'notes', label: 'Notes' }];
  editableTable({ title: 'Expenses', sub: 'Business costs.', key: 'expenses', cols, blank: { date: today(), item: '', category: 'Other', amount: null, notes: null }, footer: sumFoot(cols, 'amount') });
}
function renderTodos() {
  const cols = [{ key: 'done', label: '✓', type: 'checkbox', w: '40px' }, { key: 'text', label: 'Task' }, { key: 'amount', label: 'Budget (₹)', type: 'number', w: '140px' }, { key: 'due', label: 'Due', type: 'date', w: '150px' }];
  editableTable({ title: 'To-do', sub: 'Business tasks and planned spend (from the “To Do” sheet).', key: 'todos', cols, blank: { text: '', amount: null, done: false, due: null }, footer: sumFoot(cols, 'amount') });
}

// ---------- Play Store apps: publish fee, weekly charge while live, transfer fee ----------
const APP_STATUS = ['Building', 'In review', 'Live', 'Transferred', 'Stopped'];
const APP_TONE = { Building: 'gray', 'In review': 'yellow', Live: 'green', Transferred: 'blue', Stopped: 'red' };
const PAY_TYPES = ['Publish', 'Weekly', 'Transfer'];
const PAY_TONE = { Publish: 'violet', Weekly: 'green', Transfer: 'blue' };
const DAY = 86400000;
const dOf = (s) => new Date(s + 'T00:00:00');
const isoD = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const weekStartOf = (s) => { const d = dOf(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoD(d); }; // Monday
const appPaid = (a, type) => (a.payments || []).filter((p) => !type || p.type === type).reduce((s, p) => s + (+p.amount || 0), 0);
// Weekly charge runs from "weekly from" until it stops (transfer date, stop date, or today). Every started week counts.
function appWeeks(a) {
  if (!+a.weeklyFee || !a.weeklyStart) return 0;
  const end = a.weeklyEnd || (a.status === 'Transferred' && a.transferDate) || today();
  if (end < a.weeklyStart) return 0;
  return Math.floor((dOf(end) - dOf(a.weeklyStart)) / DAY / 7) + 1;
}
function appDue(a) {
  const publish = Math.max(0, (+a.publishFee || 0) - appPaid(a, 'Publish'));
  const weekly = Math.max(0, appWeeks(a) * (+a.weeklyFee || 0) - appPaid(a, 'Weekly'));
  const transfer = a.status === 'Transferred' ? Math.max(0, (+a.transferFee || 0) - appPaid(a, 'Transfer')) : 0;
  return { publish, weekly, transfer, total: publish + weekly + transfer };
}
const chargingWeekly = (a) => a.status === 'Live' && +a.weeklyFee > 0 && !a.weeklyEnd;

function renderApps() {
  const apps = db.apps;
  const pays = apps.flatMap((a) => (a.payments || []).map((p) => ({ ...p, app: a })));
  const live = apps.filter(chargingWeekly);
  const weeklyIncome = live.reduce((s, a) => s + (+a.weeklyFee || 0), 0);
  const wk = weekStartOf(today()), mo = thisMonth();
  const inWeek = pays.filter((p) => p.date && weekStartOf(p.date) === wk).reduce((s, p) => s + (+p.amount || 0), 0);
  const inMonth = pays.filter((p) => (p.date || '').slice(0, 7) === mo).reduce((s, p) => s + (+p.amount || 0), 0);
  const due = apps.reduce((s, a) => s + appDue(a).total, 0);
  const transferPending = apps.filter((a) => a.status !== 'Transferred' && a.status !== 'Stopped').reduce((s, a) => s + Math.max(0, (+a.transferFee || 0) - appPaid(a, 'Transfer')), 0);

  // received per week / per month, split by charge type
  const per = ui.appsPer || 'week';
  let buckets;
  if (per === 'week') { buckets = []; for (let i = 7; i >= 0; i--) { const d = dOf(wk); d.setDate(d.getDate() - i * 7); buckets.push(isoD(d)); } }
  else { buckets = []; for (let i = 11; i >= 0; i--) buckets.push(addMonths(mo, -i)); const first = pays.map((p) => (p.date || '').slice(0, 7)).filter(Boolean).sort()[0]; if (first) buckets = buckets.filter((m) => m >= first || m >= addMonths(mo, -2)); }
  const keyOf = (p) => (per === 'week' ? weekStartOf(p.date) : p.date.slice(0, 7));
  const rows = buckets.map((b) => { const ps = pays.filter((p) => p.date && keyOf(p) === b); const by = Object.fromEntries(PAY_TYPES.map((t) => [t, ps.filter((p) => p.type === t).reduce((s, p) => s + (+p.amount || 0), 0)])); return { b, by, total: PAY_TYPES.reduce((s, t) => s + by[t], 0) }; });
  const maxT = Math.max(1, ...rows.map((r) => r.total));
  const label = (b) => (per === 'week' ? (b === wk ? 'This week' : `Week of ${new Date(b).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`) : b === mo ? 'This month' : monthLabel(b));

  $('#main').innerHTML = `
    <div class="row"><div><h1>Play Store apps</h1><p class="sub">Apps you publish for clients: the one-time publish fee, the weekly charge while the app is live, and the transfer fee.</p></div>
      <span class="spacer"></span><button class="primary" id="addApp">+ Add app</button></div>
    <div class="cards">
      ${stat('Live apps (weekly)', live.length, apps.length + ' apps in total', { tone: 'green', icon: 'rocket' })}
      ${stat('Weekly income', weeklyIncome, 'from live apps, every week', { tone: 'aqua', icon: 'repeat', fmt: 'money' })}
      ${stat('Monthly estimate', Math.round((weeklyIncome * 52) / 12), 'weekly × 4.3 weeks', { tone: 'violet', icon: 'chart', fmt: 'money' })}
      ${stat('Received this week', inWeek, 'Mon to Sun', { tone: 'blue', icon: 'wallet', fmt: 'money' })}
      ${stat('Received this month', inMonth, monthLabel(mo), { tone: 'pink', icon: 'wallet', fmt: 'money' })}
      ${stat('To collect now', due, 'publish, weekly and transfer dues', { tone: 'orange', icon: 'bell', fmt: 'money' })}
      ${stat('Transfer fees ahead', transferPending, 'when apps are transferred', { tone: 'yellow', icon: 'trophy', fmt: 'money' })}
    </div>
    <div class="row" style="margin:28px 0 12px"><h2 style="--h:var(--c-green);margin:0">Money received</h2><span class="spacer"></span>
      <div class="seg" id="appsPer"><button data-p="week" class="${per === 'week' ? 'on' : ''}">Weekly</button><button data-p="month" class="${per === 'month' ? 'on' : ''}">Monthly</button></div></div>
    <table id="appsPeriods"><thead><tr><th>${per === 'week' ? 'Week' : 'Month'}</th>${PAY_TYPES.map((t) => `<th class="num">${t}</th>`).join('')}<th class="num">Total</th><th style="width:30%"></th></tr></thead><tbody>
      ${rows.slice().reverse().map((r) => `<tr><td><b>${label(r.b)}</b></td>${PAY_TYPES.map((t) => `<td class="num ${r.by[t] ? '' : 'muted'}">${r.by[t] ? money(r.by[t]) : '—'}</td>`).join('')}<td class="num"><b>${money(r.total)}</b></td>
        <td><div class="pbar" data-tip="<b>${label(r.b)}</b><br>${PAY_TYPES.map((t) => `${t}: ${money(r.by[t])}`).join('<br>')}">${PAY_TYPES.map((t) => (r.by[t] ? `<i style="width:${(r.by[t] / maxT) * 100}%;background:var(--c-${PAY_TONE[t]})"></i>` : '')).join('')}</div></td></tr>`).join('')}</tbody></table>
    <div class="legend">${PAY_TYPES.map((t) => `<span style="--c:var(--c-${PAY_TONE[t]})">${t}</span>`).join('')}</div>
    <h2 style="--h:var(--c-violet)">Apps</h2>
    ${apps.length ? appTable(apps) : '<div class="empty"><span class="big">📱</span>No apps yet. Use “+ Add app” for each app you publish on the Play Store.</div>'}`;

  $('#addApp').onclick = () => appDialog();
  $('#appsPer').querySelectorAll('[data-p]').forEach((b) => (b.onclick = () => { ui.appsPer = b.dataset.p; $('#main').classList.add('no-anim'); renderApps(); bindTips($('#main')); }));
  const t = $('#appTable'); if (!t) return;
  t.querySelectorAll('tbody tr').forEach((tr) => {
    const a = db.apps.find((x) => x.id === tr.dataset.id);
    tr.addEventListener('click', (e) => { if (!e.target.closest('[data-stop]')) appDialog(a); });
    tr.querySelector('.appStatus').addEventListener('change', (e) => setAppStatus(a, e.target.value));
    tr.querySelector('.payBtn').onclick = () => payDialog(a);
    const w = tr.querySelector('.weekBtn'); if (w) w.onclick = () => { addAppPayment(a, { type: 'Weekly', amount: +a.weeklyFee, date: today(), note: null }); toast(`${a.app}: ${money(a.weeklyFee)} weekly payment recorded`); };
  });
}

function appTable(apps) {
  const order = (a) => ['Live', 'In review', 'Building', 'Transferred', 'Stopped'].indexOf(a.status);
  // grouped by client (A→Z, apps without a client last); inside a client: live first, then by app name
  const ck = (a) => (a.client || '').trim().toLowerCase() || '\uffff';
  const list = [...apps].sort((a, b) => ck(a).localeCompare(ck(b)) || order(a) - order(b) || (a.app || '').localeCompare(b.app || ''));
  const count = {}; list.forEach((a) => (count[ck(a)] = (count[ck(a)] || 0) + 1));
  return `<div class="hscroll"><table id="appTable"><thead><tr><th>Client</th><th>App</th><th style="width:140px">Status</th><th class="num">Publish fee</th><th class="num">Weekly</th><th class="num">Transfer fee</th><th class="num">Received</th><th class="num">To collect</th><th></th></tr></thead><tbody>
    ${list.map((a, i) => { const d = appDue(a), wks = appWeeks(a), first = i === 0 || ck(list[i - 1]) !== ck(a), n = count[ck(a)];
      const feeCell = (fee, dueAmt, label, pending) => (+fee ? `<b>${money(fee)}</b><div class="cell-muted ${dueAmt ? 'money-neg' : pending ? '' : 'money-pos'}">${dueAmt ? money(dueAmt) + ' due' : pending ? 'on transfer' : '✓ paid'}</div>` : '<span class="muted">—</span>');
      return `<tr class="click ${first ? 'grp-start' : 'grp-cont'}" data-id="${a.id}">
        <td class="c-client"><div class="namecell">${a.client ? avatar(a.client) : '<span class="avatar" style="background:var(--c-gray)">?</span>'}<div><b>${esc(a.client || 'No client')}</b><div class="cell-muted">${n} app${n === 1 ? '' : 's'}</div></div></div></td>
        <td class="c-name"><b>${esc(a.app)}</b>${a.liveDate ? `<div class="cell-muted">live ${when(a.liveDate)}</div>` : ''}</td>
        <td class="c-stage" data-stop><select class="stageSel appStatus tone-${APP_TONE[a.status] || 'gray'}">${APP_STATUS.map((s) => `<option ${s === a.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
        <td class="num c-pub" data-label="Publish">${feeCell(a.publishFee, d.publish, 'Publish')}</td>
        <td class="num c-week" data-label="Weekly">${+a.weeklyFee ? `<b>${money(a.weeklyFee)}</b>/wk<div class="cell-muted ${d.weekly ? 'money-neg' : ''}">${wks} wk${wks === 1 ? '' : 's'}${d.weekly ? ' · ' + money(d.weekly) + ' due' : wks ? ' · paid up' : ''}</div>` : '<span class="muted">—</span>'}</td>
        <td class="num c-tr" data-label="Transfer">${feeCell(a.transferFee, d.transfer, 'Transfer', a.status !== 'Transferred')}</td>
        <td class="num money-pos c-rec" data-label="Received"><b>${money(appPaid(a))}</b></td>
        <td class="num c-due" data-label="To collect"><b class="${d.total ? 'money-neg' : 'money-pos'}">${d.total ? money(d.total) : 'Nothing'}</b></td>
        <td class="c-move" data-stop style="white-space:nowrap"><div><button class="primary payBtn">+ Payment</button>${chargingWeekly(a) ? `<button class="weekBtn" title="Record this week's ${money(a.weeklyFee)}">+ Week</button>` : ''}</div></td></tr>`; }).join('')}
    </tbody></table></div>`;
}

function setAppStatus(a, s) {
  const prev = a.status; a.status = s;
  if (s === 'Live' && !a.liveDate) a.liveDate = today();
  if (s === 'Live' && !a.weeklyStart) a.weeklyStart = a.liveDate || today();
  if (s === 'Transferred' && !a.transferDate) a.transferDate = today();
  if (s === 'Stopped' && !a.weeklyEnd) a.weeklyEnd = today();
  (a.history = a.history || []).push({ at: nowIso(), by: meName(), type: 'status', from: prev, to: s });
  save(a); toast(`${a.app} → ${s}`); render();
}
function addAppPayment(a, p) {
  (a.payments = a.payments || []).push({ id: uid(), ...p });
  (a.history = a.history || []).push({ at: nowIso(), by: meName(), type: 'payment', amount: p.amount, note: p.type });
  save(a); render();
}

function payDialog(a) {
  const d = appDue(a);
  const guess = d.publish ? 'Publish' : d.transfer ? 'Transfer' : 'Weekly';
  const amt = { Publish: d.publish || a.publishFee, Weekly: a.weeklyFee, Transfer: d.transfer || a.transferFee };
  openModal(`<h2>Payment for ${esc(a.app)}</h2>
    <div class="chips" id="payType" style="margin-bottom:12px">${PAY_TYPES.map((t) => `<span class="chip tone-${PAY_TONE[t]} ${t === guess ? 'on' : ''}" data-t="${t}">${t}</span>`).join('')}</div>
    <div class="grid2"><div class="field"><label>Amount (₹)</label><input type="number" id="payAmt" value="${+amt[guess] || ''}"></div>
    <div class="field"><label>Date received</label><input type="date" id="payDate" value="${today()}"></div>
    <div class="field full"><label>Note (optional)</label><input id="payNote" placeholder="e.g. UPI, week 3"></div></div>`, () => {
    const type = $('#payType .chip.on').dataset.t, amount = Number($('#payAmt').value), note = $('#payNote').value.trim();
    if (!amount) { toast('Enter an amount', true); return false; }
    if (!guard(note)) return false;
    addAppPayment(a, { type, amount, date: $('#payDate').value || today(), note: note || null });
    toast(`${money(amount)} ${type.toLowerCase()} payment recorded`);
  }, 'Save payment');
  $('#payType').querySelectorAll('.chip').forEach((c) => (c.onclick = () => { $('#payType').querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c)); $('#payAmt').value = +amt[c.dataset.t] || ''; }));
}

// Client names to pick from: clients that already have apps first, then project and retainer clients.
function clientOptions() {
  const map = new Map();
  const add = (name, hint) => { const n = (name || '').trim(); if (!n) return; const k = n.toLowerCase(); if (!map.has(k)) map.set(k, { name: n, apps: 0, hint }); return map.get(k); };
  db.apps.forEach((a) => { const o = add(a.client, ''); if (o) o.apps++; });
  db.records.filter(isProject).forEach((r) => add(r.name, 'project'));
  db.retainers.forEach((r) => add(r.client, 'retainer'));
  return [...map.values()].sort((x, y) => (y.apps > 0) - (x.apps > 0) || y.apps - x.apps || x.name.localeCompare(y.name));
}
// A text box with a dropdown of clients. The first row is always "+ Add a new client"; below it, existing clients.
// Type to filter; arrows + Enter or a click to pick. Typing a name that doesn't exist offers "+ Add “Name” as a new client".
function clientCombo(input, list) {
  let hi = -1, rows = [];
  const basePh = input.placeholder;
  const draw = () => {
    const raw = input.value.trim(), q = raw.toLowerCase();
    const matches = clientOptions().filter((c) => !q || c.name.toLowerCase().includes(q));
    const exact = matches.some((c) => c.name.toLowerCase() === q);
    rows = [...(!exact ? [{ add: true, name: q ? capName(raw) : '' }] : []), ...matches];
    list.innerHTML = rows.map((c, i) => (c.add
      ? `<div class="combo-opt combo-add ${i === hi ? 'hi' : ''}" data-i="${i}"><span class="plus">+</span><span>${c.name ? `Add “<b>${esc(c.name)}</b>” as a new client` : 'Add a new client'}</span></div>`
      : `<div class="combo-opt ${i === hi ? 'hi' : ''}" data-i="${i}">${avatar(c.name)}<span>${esc(c.name)}</span><small>${c.apps ? c.apps + ' app' + (c.apps === 1 ? '' : 's') : c.hint}</small></div>`)).join('')
      + (matches.length || q ? '' : '<div class="combo-new">No clients yet</div>');
    if (rows[0] && rows[0].add && rows.length > 1) list.children[0].insertAdjacentHTML('afterend', '<div class="combo-label">Existing clients</div>');
    list.hidden = false;
  };
  const pick = (i) => {
    const c = rows[i]; if (!c) return;
    if (c.add && !c.name) { // start typing a brand-new client
      input.value = ''; input.placeholder = 'Type the new client’s name'; list.hidden = true; hi = -1; input.focus(); return;
    }
    input.value = c.name; input.placeholder = basePh; list.hidden = true; hi = -1;
    if (c.add) toast(`${c.name} will be added as a new client when you save`);
  };
  input.addEventListener('focus', () => { if (input.placeholder !== basePh && !input.value) return; hi = -1; draw(); });
  // while typing: highlight the exact match, else the first close match, else the "add new" row
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase(); hi = -1; draw();
    if (q) { const ex = rows.findIndex((c) => !c.add && c.name.toLowerCase() === q), first = rows.findIndex((c) => !c.add); hi = ex >= 0 ? ex : first >= 0 ? first : 0; draw(); }
  });
  input.addEventListener('blur', () => setTimeout(() => (list.hidden = true), 120));
  input.nextElementSibling.addEventListener('mousedown', (e) => { e.preventDefault(); if (list.hidden) { input.placeholder = basePh; input.focus(); hi = -1; draw(); } else list.hidden = true; });
  list.addEventListener('mousedown', (e) => { const o = e.target.closest('[data-i]'); if (o) { e.preventDefault(); pick(+o.dataset.i); } });
  // capture on the dialog so Enter picks a client instead of submitting the form
  input.closest('.modal').addEventListener('keydown', (e) => {
    if (e.target !== input || list.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); hi = Math.max(0, Math.min(rows.length - 1, hi + (e.key === 'ArrowDown' ? 1 : -1))); draw(); list.querySelector('.hi')?.scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter' && hi >= 0 && rows[hi]) { e.preventDefault(); e.stopImmediatePropagation(); pick(hi); }
    else if (e.key === 'Escape') { e.stopImmediatePropagation(); list.hidden = true; }
  }, true);
}

function appDialog(a) {
  const isNew = !a;
  const v = a || { status: 'Building', publishFee: null, weeklyFee: null, transferFee: null };
  const f = (k, label, type = 'text', extra = '') => `<div class="field ${extra}"><label>${label}</label><input id="ap_${k}" type="${type}" value="${esc(v[k] ?? '')}"></div>`;
  openModal(`<h2>${isNew ? 'Add a Play Store app' : esc(a.app)}</h2>
    <div class="grid2">${f('app', 'App name')}
      <div class="field combo"><label>Client</label><input id="ap_client" value="${esc(v.client ?? '')}" autocomplete="off" placeholder="Pick a client or type a new one"><button type="button" class="combo-btn" tabindex="-1" aria-label="Show clients"></button><div class="combo-list" id="ap_clientList" hidden></div></div>
      <div class="field"><label>Status</label><select id="ap_status">${APP_STATUS.map((s) => `<option ${s === v.status ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
      ${f('liveDate', 'Went live on', 'date')}
      ${f('publishFee', 'Publish fee (₹, one time)', 'number')}${f('weeklyFee', 'Weekly charge (₹ per week)', 'number')}
      ${f('weeklyStart', 'Weekly charge from', 'date')}${f('weeklyEnd', 'Weekly charge stopped on', 'date')}
      ${f('transferFee', 'Transfer fee (₹)', 'number')}${f('transferDate', 'Transferred on', 'date')}
      <div class="field full"><label>Notes</label><textarea id="ap_notes" rows="2">${esc(v.notes || '')}</textarea></div></div>
    ${!isNew && (a.payments || []).length ? `<h3>Payments</h3><div class="paylist">${[...a.payments].sort((x, y) => (y.date || '').localeCompare(x.date || '')).map((p) => `<div class="payrow"><span class="pill tone-${PAY_TONE[p.type]}">${p.type}</span><span>${p.date ? when(p.date) : ''}</span><span class="cell-muted">${esc(p.note || '')}</span><b>${money(p.amount)}</b><button class="ghost danger" data-delpay="${p.id}" title="Remove payment">✕</button></div>`).join('')}</div>` : ''}
    ${!isNew ? `<details><summary>More</summary><button class="danger" id="ap_delete">Delete this app</button></details>` : ''}`, () => {
    const val = (k) => $('#ap_' + k).value.trim();
    const num = (k) => (val(k) === '' ? null : Number(val(k)));
    if (!val('app')) { toast('Enter the app name', true); return false; }
    if (![val('app'), val('client'), val('notes')].every(guard)) return false;
    const o = a || { id: uid(), payments: [], history: [], createdAt: nowIso() };
    const prev = o.status;
    const typed = capName(val('client')), known = clientOptions().find((c) => c.name.toLowerCase() === (typed || '').toLowerCase());
    Object.assign(o, { app: capName(val('app')), client: (known ? known.name : typed) || null, status: $('#ap_status').value, liveDate: val('liveDate') || null,
      publishFee: num('publishFee'), weeklyFee: num('weeklyFee'), weeklyStart: val('weeklyStart') || null, weeklyEnd: val('weeklyEnd') || null,
      transferFee: num('transferFee'), transferDate: val('transferDate') || null, notes: val('notes') || null });
    if (o.status === 'Live' && !o.liveDate) o.liveDate = today();
    if (o.weeklyFee && !o.weeklyStart && o.liveDate) o.weeklyStart = o.liveDate;
    if (o.status === 'Transferred' && !o.transferDate) o.transferDate = today();
    if (isNew) { o.history.push({ at: nowIso(), by: meName(), type: 'created', note: 'App added' }); addItem('apps', o); toast(`${o.app} added`); }
    else { if (prev !== o.status) o.history.push({ at: nowIso(), by: meName(), type: 'status', from: prev, to: o.status }); save(o); }
  }, isNew ? 'Add app' : 'Save');
  const m = $('#modal');
  m.querySelector('.modal').classList.add('wide');
  clientCombo($('#ap_client'), $('#ap_clientList'));
  m.querySelectorAll('[data-delpay]').forEach((b) => (b.onclick = () => {
    const p = a.payments.find((x) => x.id === b.dataset.delpay);
    if (!confirm(`Remove the ${money(p.amount)} ${p.type.toLowerCase()} payment?`)) return;
    a.payments = a.payments.filter((x) => x !== p); save(a); render(); appDialog(a);
  }));
  if ($('#ap_delete')) $('#ap_delete').onclick = () => { if (confirm(`Delete ${a.app} and all its payments? This can't be undone — consider “Download backup” first.`)) { removeItem('apps', a); m.hidden = true; render(); } };
}

// ---------- modal ----------
function openModal(html, onOk, okLabel = 'OK') {
  const m = $('#modal');
  // Each pop-up is its own <form>, so Chrome's password manager only looks inside it. Pop-ups with a
  // password box get a hidden "username" so Chrome never pairs it with the page's search box.
  const trap = html.includes('type="password"') ? '<input class="ac-trap" type="text" name="username" autocomplete="username" value="Foundly tracker vault" tabindex="-1" aria-hidden="true">' : '';
  m.innerHTML = `<form class="modal" autocomplete="off">${trap}${html}<div class="row" style="margin-top:16px;justify-content:flex-end"><button type="button" id="mCancel">Cancel</button><button type="button" class="primary" id="mOk">${okLabel}</button></div></form>`;
  m.querySelector('form').addEventListener('submit', (e) => e.preventDefault());
  m.hidden = false;
  const first = m.querySelector('input:not(.ac-trap)'); if (first) first.focus();
  $('#mCancel').onclick = () => (m.hidden = true);
  m.onclick = (e) => { if (e.target === m) m.hidden = true; };
  $('#mOk').onclick = () => { if (onOk() !== false) { m.hidden = true; render(); } };
  m.querySelectorAll('input').forEach((i) => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#mOk').click(); }));
}

// Shown when the database can't be reached: Excel from the copy saved on this device.
function offlineHelp(copy) {
  return `${copy ? `<p>The last copy saved on this device is from <b>${esc(when(copy.savedAt))}</b>. Passwords are not in it.</p>
      <button class="primary" id="offXl">Download Excel</button>` : '<p>No copy of the tracker is saved on this device yet, so there is nothing to download here.</p>'}
    <ol class="offline-steps"><li>Keep working in the Excel file: change cells or add rows at the bottom.</li>
      <li>Leave the “Row ID” column as it is (empty for new rows).</li>
      <li>When the tracker works again, click <b>Import Excel</b> in the sidebar and choose the file.</li></ol>`;
}
function showOffline(e) {
  setSaveState('Offline — not connected', true);
  $('#main').innerHTML = `<div class="page offline"><h1>The tracker can't reach its database</h1>
    <div class="callout"><b>Nothing can be loaded or saved right now</b>${esc(e && e.message ? e.message : 'Connection failed')}</div>
    <div class="card" style="margin-top:14px">${offlineHelp(offlineCopy())}<button id="offRetry" style="margin-top:10px">Try again</button></div></div>`;
  if ($('#offXl')) $('#offXl').onclick = downloadExcel;
  $('#offRetry').onclick = () => location.reload();
}

// ---------- sign-in & start ----------
function showLogin(msg = '', offline = false) {
  $('#app').hidden = true; $('#login').hidden = false;
  $('#login').innerHTML = `<div class="login-card">
    <div class="brand dark"><img src="/Images/logo-wordmark.png" alt="Foundly" class="logo"><span>Tracker</span></div>
    ${!sb ? `<div class="callout"><b>Setup needed</b>Put your Supabase Project URL and anon key in <code>public/config.js</code> (see SETUP.md).</div>` : `
    <p class="muted">Sign in to see leads and projects.</p>
    ${msg ? `<div class="callout">${msg}</div>` : ''}
    <div class="field"><label>Email</label><input id="lEmail" type="email" autocomplete="username"></div>
    <div class="field" style="margin-top:10px"><label>Password</label><input id="lPass" type="password" autocomplete="current-password"></div>
    <button class="primary" id="lGo" style="width:100%;margin-top:14px">Sign in</button>
    <button class="ghost" id="lLink" style="width:100%;margin-top:6px">Forgot password? Email me a sign-in link</button>
    ${offline && offlineCopy() ? `<div class="offline-login"><b>Tracker not reachable?</b>${offlineHelp(offlineCopy())}</div>` : ''}`}
  </div>`;
  if ($('#offXl')) $('#offXl').onclick = downloadExcel;
  if (!sb) return;
  const go = async () => {
    const email = $('#lEmail').value.trim();
    const { error } = await sb.auth.signInWithPassword({ email, password: $('#lPass').value });
    if (error) { showLogin(esc(error.message), error.status === 0 || /fetch|network|timed? ?out|load failed/i.test(error.message)); $('#lEmail').value = email; $('#lPass').focus(); }
  };
  $('#lGo').onclick = go;
  $('#lPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  $('#lLink').onclick = async () => {
    const email = $('#lEmail').value.trim(); if (!email) return showLogin('Type your email first, then click the link button.');
    const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: location.origin } });
    showLogin(error ? esc(error.message) : `Check ${esc(email)} for a sign-in link. After signing in, set a new password from the sidebar.`);
  };
}

let started = false, channel = null, loginNotice = '';
async function start(session) {
  if (!session) { started = false; db = null; if (channel) { sb.removeChannel(channel); channel = null; } const n = loginNotice; loginNotice = ''; return showLogin(n); }
  if (started) return;
  started = true;
  me = session.user.email;
  const { data: allowed, error } = await sb.rpc('am_i_allowed');
  if (error || !allowed) { loginNotice = `${esc(me)} is not on the team list. Ask the owner to add it in Supabase (allowed_users).`; started = false; await sb.auth.signOut(); return; }
  $('#login').hidden = true; $('#app').hidden = false;
  loadFirstName().then(() => { if (ui.view === 'dashboard') render(); });
  $('#who').textContent = me; $('#who').title = me; $('#mAvatar').innerHTML = avatar(meName()); $('#meAvatar').outerHTML = avatar(meName()).replace('class="avatar"', 'class="avatar" id="meAvatar"');
  setSaveState('Loading…');
  try {
    await loadAll();
  } catch (e) {
    showOffline(e); return;
  }
  keepOfflineCopy();
  setSaveState('All changes saved automatically');
  channel = sb.channel('items').on('postgres_changes', { event: '*', schema: 'public', table: 'items' }, applyRemote).subscribe();
  ui.view = location.hash.slice(1) || 'dashboard';
  render();
}

$('#signOut').onclick = async () => { lockVault(); if (dirty.size) await flush(); dropOfflineCopy(); await sb.auth.signOut(); };
$('#backup').onclick = downloadBackup;
$('#excelBtn').onclick = downloadExcel;
$('#importXl').onclick = pickExcel;
$('#themeBtn').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || !db) return;
  e.preventDefault(); if (ui.view !== 'leads') go('leads'); setTimeout(() => $('#search') && $('#search').focus(), 30);
});
$('#changePw').onclick = () => openModal(`<h2>Set a new password</h2><div class="field"><label>New password (at least 10 characters)</label><input id="newPw" type="password" autocomplete="new-password"></div>
  <p class="muted">Save it in your password manager.</p>`, () => {
  const pw = $('#newPw').value; if (pw.length < 10) { toast('Use at least 10 characters', true); return false; }
  sb.auth.updateUser({ password: pw }).then(({ error }) => toast(error ? error.message : 'Password changed', !!error));
}, 'Save');
window.addEventListener('beforeunload', (e) => { if (dirty.size || saving) { e.preventDefault(); e.returnValue = ''; } });

if (!sb) showLogin();
else {
  sb.auth.onAuthStateChange((_event, session) => setTimeout(() => start(session), 0));
  sb.auth.getSession().then(({ data }) => start(data.session));
}
