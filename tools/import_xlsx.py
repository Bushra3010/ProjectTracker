"""One-time import of the Foundly Google Sheet export (.xlsx) into data/data.json.

Usage:  python3 tools/import_xlsx.py /path/to/Foundly.xlsx      (needs: pip install openpyxl)

Passwords are NOT imported. Each "Passwords" cell is read only to work out WHICH
services a client has logins for (Gmail, Supabase, Razorpay...). The tracker gets a
checklist entry per service ("move to password manager, then rotate"), never the value.
The "Credentials" sheet is handled the same way.
"""
import json, re, sys, uuid, datetime as dt
from pathlib import Path
import openpyxl

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'data' / 'data.json'
NOW = dt.datetime.now().isoformat(timespec='seconds')

STAGES = ['New', 'Contacted', 'Meeting', 'Proposal', 'Almost Done', 'Won', 'Lost']
PROGRESS = ['Yet to begin', 'In progress', 'Testing', 'Done', 'On hold']

# Fixed vocabulary for credential labels so no secret text can leak into a label.
SERVICE_RULES = [
    (r'live api key|key secret|razorpay|rzp_', 'Razorpay live API keys', 'high'),
    (r'vercel', 'Vercel token', 'high'),
    (r'supabase token', 'Supabase access token', 'high'),
    (r'supabase', 'Supabase database', 'high'),
    (r'shiprocket', 'Shiprocket login', 'normal'),
    (r'seed_admin', 'App admin (seed) login', 'normal'),
    (r'seed_checker', 'App checker (seed) login', 'normal'),
    (r'crm', 'CRM admin login', 'normal'),
    (r'erp', 'ERP admin login', 'normal'),
    (r'admin', 'Admin panel login', 'normal'),
    (r'gmail|e-?mail|@', 'Client email account', 'normal'),
    (r'https?://', None, None),  # a site URL, not a credential
]

def uid(): return uuid.uuid4().hex[:10]

def clean(v):
    if v is None: return None
    if isinstance(v, float) and v.is_integer(): v = int(v)
    s = str(v).strip()
    return s or None

def num(v):
    if isinstance(v, (int, float)): return float(v)
    return None

def iso(v):
    return v.date().isoformat() if isinstance(v, dt.datetime) else None

def norm(name):
    return re.sub(r'[^a-z0-9]', '', (name or '').lower())

def services_in(cell_values):
    """Return [(label, priority)] for the services named in password cells. Values are discarded."""
    found = []
    for cell in cell_values:
        if not cell: continue
        for line in str(cell).split('\n'):
            low = line.lower()
            if not low.strip(): continue
            for pat, label, prio in SERVICE_RULES:
                if re.search(pat, low):
                    if label and label not in [f[0] for f in found]: found.append((label, prio))
                    break
    return found

def cred_entries(cells, sheet):
    out = []
    for label, prio in services_in(cells):
        out.append({'id': uid(), 'label': label, 'vaultItem': '', 'status': 'Move to vault',
                    'rotate': True, 'priority': prio,
                    'note': f'Was stored in plain text in the "{sheet}" sheet. Move to the password manager, then change it.'})
    return out

def phone_email(contact):
    if not contact: return None, None
    parts = re.split(r'\s*\n\s*', contact)
    email = next((p for p in parts if '@' in p), None)
    phone = ' / '.join(p for p in parts if '@' not in p) or None
    return phone, email

def new_record(**kw):
    r = {'id': uid(), 'name': '', 'phone': None, 'email': None, 'requirement': None, 'source': '',
         'month': None, 'date': None, 'stage': 'New', 'nextStep': None, 'followUp': None,
         'progress': None, 'dealAmount': None, 'payments': [], 'notes': [], 'credentials': [],
         'history': [], 'createdAt': NOW, 'updatedAt': NOW}
    r.update(kw)
    return r

def add_note(r, text, src):
    if text: r['notes'].append({'id': uid(), 'at': NOW, 'text': text, 'source': src})

def run(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    records, by_name, skipped = [], {}, []

    # ---- Potential Leads ----
    ws = wb['Potential Leads']
    last_month = '2026-11'
    for i, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
        row = list(row) + [None] * 30
        name, contact, date, progress, meeting, status, deal, comment = row[:8]
        if all(clean(v) is None for v in row[:10]):
            if any(v is not None for v in row): skipped.append(f'Potential Leads row {i}: only scratch numbers in far columns')
            continue
        contact = clean(contact)
        phone, email = phone_email(contact)
        month = iso(date)[:7] if iso(date) else last_month
        if iso(date): last_month = month
        r = new_record(name=clean(name) or f'Unnamed lead ({phone or "no number"})', phone=phone, email=email,
                       source='Potential Leads', date=iso(date), month=month,
                       stage=clean(status) if clean(status) in STAGES else 'New')
        # In a few rows the deal amount was typed into the Meeting Status column.
        if num(meeting) and not num(deal):
            deal, meeting = meeting, None
        r['dealAmount'] = num(deal)
        r['nextStep'] = clean(meeting)
        if clean(progress) in PROGRESS and r['stage'] == 'Won': r['progress'] = clean(progress)
        for c in [comment, row[8], row[9]]:
            c = c.date().isoformat() if isinstance(c, dt.datetime) else clean(c)
            add_note(r, c, 'Comments column')
        r['history'].append({'at': NOW, 'type': 'imported', 'to': month,
                             'note': f'Imported from "Potential Leads" row {i}' + ('' if iso(date) else ' (no date in sheet; month assumed)')})
        if not iso(date): r['needsReview'] = 'Month assumed — no date in the sheet'
        records.append(r)
        by_name.setdefault(norm(name), []).append(r)

    # ---- Leads Confirmed (nov / dec) ----
    for sheet, default_month in [('Leads Confirmed nov', '2026-11'), ('Leads Confirmed dec', '2026-12')]:
        ws = wb[sheet]
        for i, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
            row = list(row) + [None] * 30
            name, deal, date, contact, progress, status1, status2, paid = row[:8]
            pw_cells = row[8:12]
            if not clean(name):
                if num(deal): skipped.append(f'{sheet} row {i}: total row ({deal:,.0f})')
                continue
            name = clean(name)
            # Match to an existing lead: same name, or "Name" → "Name - Project".
            key = norm(name)
            match = next((r for r in records if r['source'] == 'Potential Leads' and not r.get('_merged')
                          and (norm(r['name']) == key or name.lower().startswith(r['name'].lower() + ' -'))), None)
            if match:
                r = match; r['_merged'] = True
                r['history'].append({'at': NOW, 'type': 'imported', 'note': f'Merged with "{sheet}" row {i} (confirmed deal)'})
                if name != r['name']: r['name'] = name
            else:
                r = new_record(name=name, source='Leads Confirmed',
                               month=iso(date)[:7] if iso(date) else default_month, date=iso(date))
                r['history'].append({'at': NOW, 'type': 'imported', 'to': r['month'], 'note': f'Imported from "{sheet}" row {i}'})
                records.append(r)
            phone, email = phone_email(clean(contact))
            r['phone'] = r['phone'] or phone
            r['email'] = r['email'] or email
            r['stage'] = 'Won'
            r['progress'] = clean(progress) if clean(progress) in PROGRESS else (r['progress'] or 'Yet to begin')
            r['dealAmount'] = num(deal) if num(deal) is not None else r['dealAmount']
            if not r['date'] and iso(date): r['date'] = iso(date)
            add_note(r, clean(status1), f'{sheet} status column')
            if num(paid):
                r['payments'].append({'id': uid(), 'date': None, 'amount': num(paid), 'note': f'Amount Paid from "{sheet}" (date not recorded)'})
            r['credentials'] += cred_entries(pw_cells, sheet)
            if not clean(status2): r['needsReview'] = 'Status was blank in the sheet — set to Won because it is in Leads Confirmed'

    # ---- Bulk Leads ----
    ws = wb['Bulk Leads']
    for i, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
        row = list(row) + [None] * 30
        name, date, deal, contact, progress, status, meeting = row[:7]
        if not clean(name):
            if num(deal): skipped.append(f'Bulk Leads row {i}: total row ({deal:,.0f})')
            continue
        phone, email = phone_email(clean(contact))
        r = new_record(name=clean(name), phone=phone, email=email, source='Bulk Leads', date=iso(date),
                       month=iso(date)[:7] if iso(date) else '2026-11', stage='Won',
                       progress=clean(progress) if clean(progress) in PROGRESS else 'Yet to begin',
                       dealAmount=num(deal), nextStep=clean(meeting))
        r['tags'] = ['Bulk']
        r['credentials'] = cred_entries(row[7:10], 'Bulk Leads')
        r['history'].append({'at': NOW, 'type': 'imported', 'to': r['month'], 'note': f'Imported from "Bulk Leads" row {i}'})
        records.append(r)

    for r in records:
        r.pop('_merged', None)
        if r['stage'] == 'Won' and not r['progress']: r['progress'] = 'Yet to begin'

    # ---- Monthly (recurring work) ----
    retainers = []
    for i, row in enumerate(wb['Monthly'].iter_rows(min_row=2, values_only=True), start=2):
        if clean(row[0]):
            retainers.append({'id': uid(), 'client': clean(row[0]), 'amount': num(row[1]), 'service': clean(row[2]), 'active': clean(row[2]) != 'Potential'})
        elif any(num(v) for v in row): skipped.append(f'Monthly row {i}: total/scratch numbers')

    # ---- Marketing ----
    marketing = [{'id': uid(), 'platform': clean(r[0]), 'status': clean(r[1]), 'response': clean(r[2]), 'notes': None}
                 for r in wb['Marketing'].iter_rows(min_row=2, values_only=True) if clean(r[0])]

    # ---- Expense ----
    expenses = []
    for r in wb['Expense'].iter_rows(min_row=2, values_only=True):
        if clean(r[0]):
            amt = r[1] if isinstance(r[1], (int, float)) else float(re.sub(r'[^\d.]', '', str(r[1]) or '0') or 0)
            expenses.append({'id': uid(), 'item': clean(r[0]), 'amount': amt, 'date': None, 'category': 'Business setup' if r[0] != 'Ads' else 'Marketing', 'notes': None})
    skipped.append('Expense sheet columns C–E (meta ads 3500, sell 270000) — summary figures, not expenses')

    # ---- To Do ----
    todos = []
    ws = wb['To Do']
    for r in ws.iter_rows(min_row=1, values_only=True):
        if clean(r[0]):
            todos.append({'id': uid(), 'text': clean(r[0]).rstrip(':'), 'amount': num(r[1]), 'done': False, 'due': None})
        if clean(r[3]) and num(r[4]):
            todos.append({'id': uid(), 'text': clean(r[3]), 'amount': num(r[4]), 'done': False, 'due': None})
    skipped.append('To Do sheet columns G–J (software 104000, 61414, 80243, 184243) — running totals')

    # ---- Credentials sheet: names only ----
    accounts = []
    for r in wb['Credentials'].iter_rows(values_only=True):
        if clean(r[0]) and not clean(r[1]) and clean(r[0]).lower() not in ('id', 'password'):
            accounts.append({'id': uid(), 'label': clean(r[0]), 'vaultItem': '', 'status': 'Move to vault', 'rotate': True,
                             'priority': 'high', 'note': 'Was stored in plain text in the "Credentials" sheet.'})

    data = {'version': 1, 'importedAt': NOW, 'importedFrom': Path(path).name,
            'records': records, 'retainers': retainers, 'marketing': marketing,
            'expenses': expenses, 'todos': todos, 'accounts': accounts, 'importSkipped': skipped}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, indent=2, ensure_ascii=False))
    print(f'Wrote {OUT}: {len(records)} leads/projects, {len(retainers)} retainers, {len(marketing)} channels, '
          f'{len(expenses)} expenses, {len(todos)} to-dos, {len(accounts)} company accounts')
    print(f'Credential checklist items: {sum(len(r["credentials"]) for r in records) + len(accounts)} (no values imported)')
    for s in skipped: print('  skipped:', s)

if __name__ == '__main__':
    run(sys.argv[1])
