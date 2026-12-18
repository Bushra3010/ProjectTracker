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

let db = null;
const ui = { view: 'dashboard', month: null, stage: 'all', search: '', projMonth: 'all', openId: null, selected: new Set() };

// ---------- helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 12);
const nowIso = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
const money = (n) => (n == null || n === '' || isNaN(n) ? '—' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 }));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => (m ? `${MONTHS[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}` : '—');
const addMonths = (m, n) => { const d = new Date(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const when = (iso) => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) + (iso.length > 10 ? ' ' + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : ''); };
const paid = (r) => (r.payments || []).reduce((s, p) => s + (+p.amount || 0), 0);
const isProject = (r) => r.stage === 'Won';
const byId = (id) => db.records.find((r) => r.id === id);
const pillClass = (s) => String(s).replace(/\s/g, '');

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
const KINDS = ['records', 'retainers', 'marketing', 'expenses', 'todos', 'accounts'];
const cfg = window.TRACKER_CONFIG || {};
const sb = window.supabase && cfg.SUPABASE_URL && !cfg.SUPABASE_URL.includes('YOUR-PROJECT') ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;
let me = null; // signed-in user's email
const meName = () => (me || '').split('@')[0];
const kindOf = new WeakMap(); // object -> kind
const versionOf = new WeakMap(); // object -> db version it was loaded/saved at
const dirty = new Set();
let saveTimer = null, saving = false;

function setSaveState(text, err = false) { const el = $('#saveState'); el.textContent = text; el.className = 'savestate' + (err ? ' err' : ''); }

function track(kind, obj, version) { kindOf.set(obj, kind); if (version != null) versionOf.set(obj, version); return obj; }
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
    if (!kind || !db[kind].includes(obj)) continue; // deleted meanwhile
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
  else if (!failed) setSaveState('Saved ' + new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }));
}

// Someone else saved this item since we loaded it: show their version, ask to redo.
async function resolveConflict(obj, kind) {
  const fresh = await reloadItem(obj, kind);
  const name = fresh ? fresh.name || fresh.client || fresh.platform || fresh.item || fresh.text || fresh.label : 'This item';
  toast(`${name || 'This item'} was changed by your teammate at the same moment. Their version is shown now — please make your change again.`, true);
}
async function reloadItem(obj, kind) {
  const { data: row } = await sb.from('items').select('*').eq('id', obj.id).maybeSingle();
  const list = db[kind], i = list.indexOf(obj);
  if (!row) { if (i >= 0) list.splice(i, 1); render(); return null; }
  const fresh = track(kind, row.data, row.version);
  if (i >= 0) list[i] = fresh; else list.push(fresh);
  render();
  return fresh;
}

async function removeItem(kind, obj) {
  db[kind] = db[kind].filter((x) => x !== obj); dirty.delete(obj);
  if (!versionOf.has(obj)) return;
  const { error } = await sb.from('items').delete().eq('id', obj.id);
  if (error) { toast('Delete failed: ' + error.message, true); await reloadItem(obj, kind); }
}

async function loadAll() {
  const fresh = Object.fromEntries(KINDS.map((k) => [k, []]));
  for (let from = 0; ; from += 1000) {
    const { data: rows, error } = await sb.from('items').select('id,kind,data,version').order('id').range(from, from + 999);
    if (error) throw error;
    rows.forEach((row) => fresh[row.kind] && fresh[row.kind].push(track(row.kind, row.data, row.version)));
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
    KINDS.forEach((k) => (db[k] = db[k].filter((x) => x.id !== id)));
    if (ui.openId === id) ui.openId = null;
    return renderSoon();
  }
  if (!row || !db[row.kind]) return;
  const list = db[row.kind], i = list.findIndex((x) => x.id === row.id);
  if (i >= 0) {
    const local = list[i];
    if ((versionOf.get(local) || 0) >= row.version || dirty.has(local)) return; // ours, or we have unsaved edits (conflict check handles it)
    list[i] = track(row.kind, row.data, row.version);
  } else list.push(track(row.kind, row.data, row.version));
  renderSoon();
}

function downloadBackup() {
  const blob = new Blob([JSON.stringify({ exportedAt: nowIso(), exportedBy: me, ...db }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `foundly-tracker-backup-${today()}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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

// ---------- routing ----------
function go(view) { ui.view = view; location.hash = view; render(); }
window.addEventListener('hashchange', () => { const v = location.hash.slice(1); if (v && v !== ui.view) { ui.view = v; render(); } });
$('#nav').addEventListener('click', (e) => { const a = e.target.closest('a[data-view]'); if (a) go(a.dataset.view); });

function render() {
  if (!db) return;
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === ui.view));
  const open = allCreds().filter((c) => c.status !== CRED_DONE).length;
  $('#credBadge').textContent = open || '';
  const views = { dashboard: renderDashboard, leads: renderLeads, projects: renderProjects, retainers: renderRetainers, marketing: renderMarketing, expenses: renderExpenses, todos: renderTodos, credentials: renderCredentials };
  (views[ui.view] || renderDashboard)();
  if (ui.openId) renderDrawer();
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
  $('#main').innerHTML = `
    <h1>Dashboard</h1><p class="sub">Everything at a glance. Click a month to open its leads.</p>
    ${review.length ? `<div class="callout"><b>${review.length} imported records need a quick check</b>
      Some rows in the spreadsheet had no date or a blank status, so the tracker made an assumption. They're marked with ⚠ in the lists.</div>` : ''}
    <div class="cards">
      ${stat('Open leads', open.length, money(open.reduce((s, r) => s + (+r.dealAmount || 0), 0)) + ' potential')}
      ${stat('Active projects', active.length, projects.length + ' won in total')}
      ${stat('Won deal value', money(dealTotal))}
      ${stat('Collected', money(collected), Math.round((collected / (dealTotal || 1)) * 100) + '% of won value')}
      ${stat('Outstanding', money(dealTotal - collected), 'still to be paid')}
      ${stat('Monthly retainers', money(retainerTotal), 'active per month')}
      ${stat('Follow-ups due', due.length)}
      ${stat('Logins to secure', allCreds().filter((c) => c.status !== CRED_DONE).length, 'see Credentials')}
    </div>
    <h2>By month</h2>
    <table><thead><tr><th>Month</th><th class="num">Leads</th><th class="num">Open</th><th class="num">Won</th><th class="num">Lost</th>
      <th class="num">Won value</th><th class="num">Collected</th><th class="num">Moved in</th><th class="num">Moved out</th></tr></thead><tbody>${rows}</tbody></table>
    <h2>Follow-ups due</h2>
    ${due.length ? leadTable(due, { compact: true }) : '<div class="empty">Nothing due. Set a follow-up date on a lead to see it here.</div>'}`;
  $('#main').querySelectorAll('tr[data-month]').forEach((tr) => tr.addEventListener('click', () => { ui.month = tr.dataset.month; ui.stage = 'all'; go('leads'); }));
  bindLeadTable();
}
function renderEmpty() {
  $('#main').innerHTML = `<h1>Welcome</h1><p class="sub">The database is empty.</p>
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
const stat = (label, value, hint = '') => `<div class="card stat"><div class="label">${label}</div><div class="value">${value}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;

// ---------- leads ----------
function renderLeads() {
  const months = monthsInData();
  if (!ui.month || (ui.month !== 'all' && !months.includes(ui.month))) ui.month = months.includes(thisMonth()) ? thisMonth() : months[months.length - 1];
  const q = ui.search.toLowerCase();
  let list = db.records.filter((r) => ui.month === 'all' || r.month === ui.month);
  const counts = Object.fromEntries(STAGES.map((s) => [s, list.filter((r) => r.stage === s).length]));
  const openCount = list.filter((r) => OPEN_STAGES.includes(r.stage)).length;
  if (ui.stage === 'open') list = list.filter((r) => OPEN_STAGES.includes(r.stage));
  else if (ui.stage !== 'all') list = list.filter((r) => r.stage === ui.stage);
  if (q) list = list.filter((r) => [r.name, r.phone, r.email, r.requirement, r.nextStep, ...(r.notes || []).map((n) => n.text)].join(' ').toLowerCase().includes(q));
  list.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || (b.date || '').localeCompare(a.date || ''));

  const movedOut = ui.month === 'all' ? [] : db.records.flatMap((r) => (r.history || []).filter((h) => h.type === 'month_moved' && h.from === ui.month).map((h) => ({ r, h })));
  ui.selected = new Set([...ui.selected].filter((id) => list.some((r) => r.id === id)));

  $('#main').innerHTML = `
    <div class="row"><div><h1>Leads by month</h1><p class="sub">Each lead belongs to one month. Moving it keeps a record of where it was.</p></div>
      <span class="spacer"></span><button class="primary" id="addLead">+ Add lead</button></div>
    <div class="tabs">
      ${months.map((m) => `<span class="tab ${ui.month === m ? 'active' : ''}" data-m="${m}">${monthLabel(m)}<small>${db.records.filter((r) => r.month === m).length}</small></span>`).join('')}
      <span class="tab ${ui.month === 'all' ? 'active' : ''}" data-m="all">All months</span>
      <span class="tab" data-m="+" title="Start a new month">+ Month</span>
    </div>
    <div class="row" style="margin-bottom:12px">
      <select id="stageFilter">
        <option value="open" ${ui.stage === 'open' ? 'selected' : ''}>Open leads (${openCount})</option>
        <option value="all" ${ui.stage === 'all' ? 'selected' : ''}>All stages (${Object.values(counts).reduce((a, b) => a + b, 0)})</option>
        ${STAGES.map((s) => `<option value="${s}" ${ui.stage === s ? 'selected' : ''}>${s} (${counts[s]})</option>`).join('')}
      </select>
      <input id="search" placeholder="Search name, phone, notes…" value="${esc(ui.search)}" style="width:260px">
      <span class="spacer"></span>
      <span class="muted" id="selInfo"></span>
      <button id="bulkMove" disabled>Move selected…</button>
    </div>
    ${list.length ? leadTable(list, { select: true }) : '<div class="empty">No leads here. Use “+ Add lead”, or pick another month or stage.</div>'}
    ${movedOut.length ? `<h2>Moved out of ${monthLabel(ui.month)}</h2>
      <table><thead><tr><th>Lead</th><th>Moved to</th><th>When</th><th>Reason</th></tr></thead><tbody>
      ${movedOut.map(({ r, h }) => `<tr class="click" data-id="${r.id}"><td>${esc(r.name)}</td><td>${monthLabel(h.to)}${r.month !== h.to ? ` <span class="cell-muted">(now ${monthLabel(r.month)})</span>` : ''}</td><td>${when(h.at)}</td><td>${esc(h.note || '')}</td></tr>`).join('')}
      </tbody></table>` : ''}`;

  $('#main').querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    if (t.dataset.m === '+') {
      const next = addMonths(months[months.length - 1], 1);
      openModal(`<h2>Start a new month</h2><div class="field"><label>Month</label><input type="month" id="newM" value="${next}"></div>
        <p class="muted">Then use “Move selected…” to carry open leads into it, or add new leads.</p>`, () => {
        const v = $('#newM').value; if (!v) return false;
        ui.month = v; ui.extraMonths = (ui.extraMonths || []).concat(v); return true;
      });
      return;
    }
    ui.month = t.dataset.m; ui.selected.clear(); renderLeads();
  }));
  $('#stageFilter').addEventListener('change', (e) => { ui.stage = e.target.value; renderLeads(); });
  $('#search').addEventListener('input', (e) => { ui.search = e.target.value; const pos = e.target.selectionStart; renderLeads(); const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos); });
  $('#addLead').addEventListener('click', () => addLead(ui.month === 'all' ? thisMonth() : ui.month));
  $('#bulkMove').addEventListener('click', () => moveDialog([...ui.selected].map(byId)));
  $('#main').querySelectorAll('tr[data-id]').forEach((tr) => !tr.closest('#leadTable') && tr.addEventListener('click', () => openDrawer(tr.dataset.id)));
  bindLeadTable();
  updateSel();
}

function leadTable(list, { select = false, compact = false } = {}) {
  return `<table id="leadTable"><thead><tr>${select ? '<th style="width:28px"><input type="checkbox" id="selAll"></th>' : ''}
    <th>Name</th><th>Contact</th><th style="width:140px">Stage</th><th class="num">Deal</th><th>Next step</th>${compact ? '<th>Follow-up</th>' : '<th>Latest note</th>'}<th></th></tr></thead><tbody>
    ${list.map((r) => {
      const moves = (r.history || []).filter((h) => h.type === 'month_moved');
      const last = (r.notes || [])[r.notes.length - 1];
      return `<tr class="click" data-id="${r.id}">
        ${select ? `<td data-stop><input type="checkbox" class="sel" ${ui.selected.has(r.id) ? 'checked' : ''}></td>` : ''}
        <td><b>${esc(r.name)}</b>${r.needsReview ? ' <span class="flag" title="' + esc(r.needsReview) + '">⚠</span>' : ''}
          ${moves.length ? `<span class="moved" title="${esc(moves.map((m) => monthLabel(m.from) + ' → ' + monthLabel(m.to)).join(', '))}">moved from ${monthLabel(moves[moves.length - 1].from)}</span>` : ''}
          ${r.requirement ? `<div class="cell-muted">${esc(r.requirement)}</div>` : ''}${compact ? `<div class="cell-muted">${monthLabel(r.month)}</div>` : ''}</td>
        <td>${esc(r.phone || '')}${r.email ? `<div class="cell-muted">${esc(r.email)}</div>` : ''}</td>
        <td data-stop><select class="stageSel">${STAGES.map((s) => `<option ${s === r.stage ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
        <td class="num">${money(r.dealAmount)}</td>
        <td>${esc(r.nextStep || '')}${!compact && r.followUp ? `<div class="cell-muted ${r.followUp <= today() ? 'flag' : ''}">Follow up ${when(r.followUp)}</div>` : ''}</td>
        <td>${compact ? `<span class="flag">${when(r.followUp)}</span>` : `<span class="cell-muted">${esc(last ? last.text : '')}</span>`}</td>
        <td data-stop><button class="ghost moveBtn" title="Move to another month">Move</button></td></tr>`;
    }).join('')}</tbody></table>`;
}

function bindLeadTable() {
  const t = $('#leadTable'); if (!t) return;
  t.querySelectorAll('tbody tr').forEach((tr) => {
    const r = byId(tr.dataset.id);
    tr.addEventListener('click', (e) => { if (!e.target.closest('[data-stop]')) openDrawer(r.id); });
    tr.querySelector('.stageSel').addEventListener('change', (e) => { setField(r, 'stage', e.target.value); if (e.target.value === 'Won') toast(`${r.name} is now a project`); render(); });
    tr.querySelector('.moveBtn').addEventListener('click', () => moveDialog([r]));
    const cb = tr.querySelector('.sel');
    if (cb) cb.addEventListener('change', () => { cb.checked ? ui.selected.add(r.id) : ui.selected.delete(r.id); updateSel(); });
  });
  const all = $('#selAll');
  if (all) all.addEventListener('change', () => { t.querySelectorAll('.sel').forEach((cb) => { cb.checked = all.checked; const id = cb.closest('tr').dataset.id; all.checked ? ui.selected.add(id) : ui.selected.delete(id); }); updateSel(); });
}
function updateSel() {
  const n = ui.selected.size, b = $('#bulkMove'); if (!b) return;
  b.disabled = !n; $('#selInfo').textContent = n ? `${n} selected` : '';
}

function addLead(month) {
  const r = { id: uid(), name: 'New lead', phone: null, email: null, requirement: null, source: 'Manual', month, date: today(), stage: 'New',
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
    <h1>Projects</h1><p class="sub">Won leads, from kickoff to delivery. Drag a card to change its progress; click it for payments, notes and history.</p>
    <div class="tabs"><span class="tab ${ui.projMonth === 'all' ? 'active' : ''}" data-m="all">All<small>${projects.length}</small></span>
      ${months.map((m) => `<span class="tab ${ui.projMonth === m ? 'active' : ''}" data-m="${m}">${monthLabel(m)}<small>${projects.filter((r) => r.month === m).length}</small></span>`).join('')}</div>
    <div class="cards" style="margin-bottom:16px">${stat('Deal value', money(deal))}${stat('Collected', money(got))}${stat('Outstanding', money(deal - got))}</div>
    <div class="board">${PROGRESS.map((p) => {
      const cards = list.filter((r) => (r.progress || 'Yet to begin') === p);
      return `<div class="col" data-p="${p}"><h4>${p}<span class="muted">${cards.length}</span></h4>
        ${cards.map((r) => { const pd = paid(r), d = +r.dealAmount || 0; return `<div class="pcard" draggable="true" data-id="${r.id}">
          <div class="name">${esc(r.name)}${r.needsReview ? ' <span class="flag">⚠</span>' : ''}</div>
          <div class="meta"><span>${money(d)}</span><span>${monthLabel(r.month)}</span></div>
          <div class="meta"><span>Paid ${money(pd)}</span><span class="${d - pd > 0 ? 'money-neg' : 'money-pos'}">${d - pd > 0 ? money(d - pd) + ' due' : 'Paid up'}</span></div>
          <div class="bar"><i style="width:${d ? Math.min(100, (pd / d) * 100) : 0}%"></i></div></div>`; }).join('')}</div>`;
    }).join('')}</div>`;
  $('#main').querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { ui.projMonth = t.dataset.m; renderProjects(); }));
  $('#main').querySelectorAll('.pcard').forEach((c) => {
    c.addEventListener('click', () => openDrawer(c.dataset.id));
    c.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', c.dataset.id));
  });
  $('#main').querySelectorAll('.col').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', (e) => { e.preventDefault(); col.classList.remove('over'); const r = byId(e.dataTransfer.getData('text/plain')); if (r) { setField(r, 'progress', col.dataset.p); render(); } });
  });
}

// ---------- record drawer ----------
function openDrawer(id) { ui.openId = id; renderDrawer(); }
function closeDrawer() { ui.openId = null; $('#drawer').hidden = true; render(); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (!$('#modal').hidden) $('#modal').hidden = true; else if (ui.openId) closeDrawer(); } });

const HIST = {
  imported: (h) => h.note,
  created: (h) => h.note || 'Lead created',
  month_moved: (h) => `Moved <b>${monthLabel(h.from)} → ${monthLabel(h.to)}</b>${h.note ? ' — ' + esc(h.note) : ''}`,
  stage: (h) => `Stage: ${esc(h.from || '—')} → <b>${esc(h.to)}</b>`,
  won: (h) => `<b>${esc(h.note)}</b>`,
  progress: (h) => `Project progress: ${esc(h.from || '—')} → <b>${esc(h.to)}</b>`,
  payment: (h) => `Payment received: <b>${money(h.amount)}</b>${h.note ? ' — ' + esc(h.note) : ''}`,
  payment_removed: (h) => `Payment removed: ${money(h.amount)}`,
  edit: (h) => `${esc(h.field)}: ${esc(h.field === 'Deal amount' ? money(h.from) : h.from || '—')} → <b>${esc(h.field === 'Deal amount' ? money(h.to) : h.to || '—')}</b>`,
};

function renderDrawer() {
  const r = byId(ui.openId); const d = $('#drawer');
  if (!r) { d.hidden = true; return; }
  const pd = paid(r), deal = +r.dealAmount || 0;
  const f = (key, label, type = 'text', opts = {}) => `<div class="field ${opts.full ? 'full' : ''}"><label>${label}</label>${
    type === 'select' ? `<select data-f="${key}">${opts.options.map((o) => `<option ${o === r[key] ? 'selected' : ''}>${o}</option>`).join('')}</select>`
    : type === 'textarea' ? `<textarea data-f="${key}" rows="2">${esc(r[key] || '')}</textarea>`
    : `<input data-f="${key}" type="${type}" value="${esc(r[key] ?? '')}" ${opts.ro ? 'readonly' : ''}>`}</div>`;

  d.innerHTML = `<button class="ghost close" id="dClose">✕ Close</button>
    <h1 style="padding-right:80px">${esc(r.name)}</h1>
    <div class="row" style="margin:6px 0 14px"><span class="pill ${pillClass(r.stage)}">${r.stage}</span>
      ${isProject(r) ? `<span class="pill">${r.progress}</span>` : ''}<span class="muted">${monthLabel(r.month)} · from ${esc(r.source || 'Manual')}</span>
      <span class="spacer"></span><button id="dMove">Move month…</button></div>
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
    <div class="row" style="margin-bottom:8px"><span>Deal ${money(deal)}</span>·<span class="money-pos">Paid ${money(pd)}</span>·<span class="${deal - pd > 0 ? 'money-neg' : ''}">Balance ${money(deal - pd)}</span></div>
    ${(r.payments || []).length ? `<table><tbody>${r.payments.map((p) => `<tr><td>${p.date ? when(p.date) : '<span class="muted">date not recorded</span>'}</td><td class="num">${money(p.amount)}</td><td class="cell-muted">${esc(p.note || '')}</td><td style="width:30px"><button class="ghost danger" data-delpay="${p.id}">✕</button></td></tr>`).join('')}</tbody></table>` : ''}
    <div class="row" style="margin-top:8px"><input type="date" id="pDate" value="${today()}"><input type="number" id="pAmt" placeholder="Amount ₹" style="width:120px"><input id="pNote" placeholder="Note (e.g. advance, UPI)" style="flex:1"><button id="pAdd">Add payment</button></div>

    <h3>Notes</h3>
    <div class="row"><textarea id="nText" placeholder="Call summary, decision, update…" rows="2" style="flex:1"></textarea><button id="nAdd">Add</button></div>
    <div style="margin-top:8px">${[...(r.notes || [])].reverse().map((n) => `<div class="note"><div class="when"><span>${when(n.at)}${n.by ? ' · ' + esc(n.by) : ''}${n.source ? ' · ' + esc(n.source) : ''}</span><button class="ghost danger" data-delnote="${n.id}">✕</button></div>${esc(n.text)}</div>`).join('') || '<p class="muted">No notes yet.</p>'}</div>

    <h3>Logins for this client</h3>
    <p class="muted" style="margin-top:0">Only <b>where</b> each login is kept — never the password. Store the secret in your password manager.</p>
    ${credTable(r.credentials || [], r)}
    <div class="row" style="margin-top:8px"><input id="cLabel" placeholder="Service (e.g. Supabase, client Gmail)" style="flex:1"><input id="cVault" placeholder="Vault item (e.g. Bitwarden › Clients › ${esc(r.name)})" style="flex:1.4"><button id="cAdd">Add</button></div>

    <h3>History</h3>
    <ul class="timeline">${[...(r.history || [])].reverse().map((h) => `<li class="${h.type}"><div>${(HIST[h.type] || ((x) => esc(x.note || x.type)))(h)}</div><div class="when">${when(h.at)}${h.by ? ' · ' + esc(h.by) : ''}</div></li>`).join('')}</ul>
    <details><summary>More</summary><button class="danger" id="dDelete">Delete this record</button></details>`;
  d.hidden = false;

  $('#dClose').onclick = closeDrawer;
  $('#dMove').onclick = () => moveDialog([r]);
  if ($('#dReviewed')) $('#dReviewed').onclick = () => { delete r.needsReview; save(r); render(); };
  d.querySelectorAll('[data-f]').forEach((el) => el.addEventListener('change', () => {
    let v = el.value; const k = el.dataset.f;
    if (k === 'dealAmount') v = v === '' ? null : Number(v);
    if (k === 'name' && !v.trim()) { el.value = r.name; return; }
    if (!setField(r, k, v)) { el.value = r[k] ?? ''; return; }
    if (k === 'stage' && v === 'Won') toast(`${r.name} is now a project`);
    render();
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
  $('#dDelete').onclick = () => { if (confirm(`Delete ${r.name} and its whole history? This can't be undone — consider “Download backup” first.`)) { removeItem('records', r); closeDrawer(); } };
}

// ---------- credentials ----------
function allCreds() {
  return [...(db.accounts || []).map((c) => ({ ...c, owner: 'Foundly (company)', ref: c })),
    ...db.records.flatMap((r) => (r.credentials || []).map((c) => ({ ...c, owner: r.name, rid: r.id, ref: c })))];
}

function credTable(list, r, showOwner = false) {
  if (!list.length) return '<p class="muted">None recorded.</p>';
  return `<table class="credTable"><thead><tr>${showOwner ? '<th>Client</th>' : ''}<th>Service</th><th>Where it is stored (vault item)</th><th style="width:170px">Status</th><th></th></tr></thead><tbody>
    ${list.map((c) => `<tr data-cid="${c.id}">${showOwner ? `<td>${c.rid ? `<a href="#" data-open="${c.rid}">${esc(c.owner)}</a>` : esc(c.owner)}</td>` : ''}
      <td>${esc(c.label)}${c.priority === 'high' && c.status !== CRED_DONE ? ' <span class="pill AlmostDone">rotate first</span>' : ''}${c.note ? `<div class="cell-muted">${esc(c.note)}</div>` : ''}</td>
      <td><input class="cVault" value="${esc(c.vaultItem || '')}" placeholder="e.g. Bitwarden › Clients › ${esc(c.owner || r?.name || '')}"></td>
      <td><select class="cStatus">${CRED_STATUS.map((s) => `<option ${s === c.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
      <td><button class="ghost danger cDel" title="Remove">✕</button></td></tr>`).join('')}</tbody></table>`;
}

function bindCredTable(root, _list, r) {
  root.querySelectorAll('.credTable tr[data-cid]').forEach((tr) => {
    const id = tr.dataset.cid;
    const find = () => allCreds().find((c) => c.id === id);
    const owner = (c) => (c.rid ? byId(c.rid) : c.ref);
    tr.querySelector('.cVault').addEventListener('change', (e) => { const c = find().ref; if (!guard(e.target.value)) { e.target.value = c.vaultItem || ''; return; } c.vaultItem = e.target.value.trim(); if (c.vaultItem && c.status === 'Move to vault') c.status = 'In vault – rotate'; save(owner(find())); render(); });
    tr.querySelector('.cStatus').addEventListener('change', (e) => { const c = find(); c.ref.status = e.target.value; save(owner(c)); render(); });
    tr.querySelector('.cDel').addEventListener('click', () => {
      const c = find(); if (!confirm(`Remove "${c.label}" from the checklist?`)) return;
      if (c.rid) { const rec = byId(c.rid); rec.credentials = rec.credentials.filter((x) => x.id !== id); save(rec); } else removeItem('accounts', c.ref);
      render();
    });
    const a = tr.querySelector('[data-open]'); if (a) a.addEventListener('click', (e) => { e.preventDefault(); openDrawer(a.dataset.open); });
  });
}

function renderCredentials() {
  const all = allCreds();
  const todo = all.filter((c) => c.status !== CRED_DONE);
  const sort = (a, b) => (a.priority === 'high' ? 0 : 1) - (b.priority === 'high' ? 0 : 1) || a.owner.localeCompare(b.owner);
  $('#main').innerHTML = `
    <h1>Credentials</h1><p class="sub">A checklist of every login the business holds — <b>where</b> each one lives, never the password itself.</p>
    <div class="callout"><b>${todo.length} of ${all.length} logins still need securing</b>
      These were typed in plain text into the Google Sheet (client Gmail, Supabase, admin panels, Razorpay <i>live</i> keys, Vercel and Supabase tokens, and Foundly's own mail and Instagram).
      Anyone with access to that sheet, its version history, or a downloaded copy can see them. For each row: save it in your password manager → change the password / regenerate the key → mark “In vault & rotated”. Then delete the Passwords columns and the Credentials tab from the sheet and clear its version history (or make a fresh copy without them).</div>
    <div class="callout info"><b>Why the tracker won't store passwords</b>
      If you type something that looks like a password, token or API key into any field, it is refused and you are asked to put it in your password manager. Record the vault item's name instead, e.g. <i>Bitwarden › Clients › Client name › Supabase</i>.</div>
    <h2>Company accounts</h2>${credTable(all.filter((c) => !c.rid).sort(sort), null, true)}
    <h2>Client logins</h2>${credTable(all.filter((c) => c.rid).sort(sort), null, true)}`;
  bindCredTable($('#main'));
}

// ---------- simple editable tables ----------
function editableTable({ title, sub, key, cols, blank, footer }) {
  const rows = db[key];
  $('#main').innerHTML = `<div class="row"><div><h1>${title}</h1><p class="sub">${sub}</p></div><span class="spacer"></span><button class="primary" id="addRow">+ Add row</button></div>
    <table id="et"><thead><tr>${cols.map((c) => `<th class="${c.type === 'number' ? 'num' : ''}" style="${c.w ? 'width:' + c.w : ''}">${c.label}</th>`).join('')}<th style="width:30px"></th></tr></thead><tbody>
    ${rows.map((row) => `<tr data-id="${row.id}">${cols.map((c) => `<td>${
      c.type === 'select' ? `<select data-k="${c.key}">${c.options.map((o) => `<option ${o === row[c.key] ? 'selected' : ''}>${o}</option>`).join('')}</select>`
      : c.type === 'checkbox' ? `<input type="checkbox" data-k="${c.key}" ${row[c.key] ? 'checked' : ''} style="width:auto">`
      : `<input data-k="${c.key}" type="${c.type || 'text'}" value="${esc(row[c.key] ?? '')}" ${c.type === 'number' ? 'style="text-align:right"' : ''}>`}</td>`).join('')}
      <td><button class="ghost danger" data-del>✕</button></td></tr>`).join('')}</tbody>
    ${footer ? `<tfoot><tr>${footer(rows)}</tr></tfoot>` : ''}</table>`;
  $('#addRow').onclick = () => { addItem(key, { id: uid(), ...blank }); render(); setTimeout(() => { const i = $('#et tbody tr:last-child input'); if (i) i.focus(); }, 30); };
  $('#et').querySelectorAll('tr[data-id]').forEach((tr) => {
    const row = rows.find((x) => x.id === tr.dataset.id);
    tr.querySelectorAll('[data-k]').forEach((el) => el.addEventListener('change', () => {
      const c = cols.find((x) => x.key === el.dataset.k);
      let v = c.type === 'checkbox' ? el.checked : c.type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value.trim() || null;
      if (typeof v === 'string' && !guard(v)) { el.value = row[c.key] ?? ''; return; }
      row[c.key] = v; save(row); if (footer || c.type === 'checkbox') render();
    }));
    tr.querySelector('[data-del]').onclick = () => { if (confirm('Delete this row?')) { removeItem(key, row); render(); } };
  });
}
const sumFoot = (cols, field) => (rows) => cols.map((c) => `<td class="num"><b>${c.key === field ? money(rows.reduce((s, r) => s + (c.activeOnly && !r.active ? 0 : +r[field] || 0), 0)) : ''}</b></td>`).join('') + '<td></td>';

function renderRetainers() {
  const cols = [{ key: 'client', label: 'Client' }, { key: 'service', label: 'Service (reels, ads, video…)' }, { key: 'amount', label: 'Per month (₹)', type: 'number', w: '150px', activeOnly: true }, { key: 'active', label: 'Active', type: 'checkbox', w: '70px' }];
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

// ---------- modal ----------
function openModal(html, onOk, okLabel = 'OK') {
  const m = $('#modal');
  m.innerHTML = `<div class="modal">${html}<div class="row" style="margin-top:16px;justify-content:flex-end"><button id="mCancel">Cancel</button><button class="primary" id="mOk">${okLabel}</button></div></div>`;
  m.hidden = false;
  const first = m.querySelector('input'); if (first) first.focus();
  $('#mCancel').onclick = () => (m.hidden = true);
  m.onclick = (e) => { if (e.target === m) m.hidden = true; };
  $('#mOk').onclick = () => { if (onOk() !== false) { m.hidden = true; render(); } };
  m.querySelectorAll('input').forEach((i) => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#mOk').click(); }));
}

// ---------- sign-in & start ----------
function showLogin(msg = '') {
  $('#app').hidden = true; $('#login').hidden = false;
  $('#login').innerHTML = `<div class="login-card">
    <div class="brand dark"><img src="/Images/logo-wordmark.png" alt="Foundly" class="logo"><span>Tracker</span></div>
    ${!sb ? `<div class="callout"><b>Setup needed</b>Put your Supabase Project URL and anon key in <code>public/config.js</code> (see SETUP.md).</div>` : `
    <p class="muted">Sign in to see leads and projects.</p>
    ${msg ? `<div class="callout">${msg}</div>` : ''}
    <div class="field"><label>Email</label><input id="lEmail" type="email" autocomplete="username"></div>
    <div class="field" style="margin-top:10px"><label>Password</label><input id="lPass" type="password" autocomplete="current-password"></div>
    <button class="primary" id="lGo" style="width:100%;margin-top:14px">Sign in</button>
    <button class="ghost" id="lLink" style="width:100%;margin-top:6px">Forgot password? Email me a sign-in link</button>`}
  </div>`;
  if (!sb) return;
  const go = async () => {
    const { error } = await sb.auth.signInWithPassword({ email: $('#lEmail').value.trim(), password: $('#lPass').value });
    if (error) showLogin(esc(error.message));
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
  $('#who').textContent = me;
  setSaveState('Loading…');
  try {
    await loadAll();
  } catch (e) {
    $('#main').innerHTML = `<div class="callout"><b>Couldn't load data</b>${esc(e.message)}</div>`; return;
  }
  setSaveState('All changes saved automatically');
  channel = sb.channel('items').on('postgres_changes', { event: '*', schema: 'public', table: 'items' }, applyRemote).subscribe();
  ui.view = location.hash.slice(1) || 'dashboard';
  render();
}

$('#signOut').onclick = async () => { if (dirty.size) await flush(); await sb.auth.signOut(); };
$('#backup').onclick = downloadBackup;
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
