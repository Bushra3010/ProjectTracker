// DEV ONLY — a tiny in-browser stand-in for supabase-js, used by `MOCK=1 npm start`
// to test the tracker without a real Supabase project. Never deployed.
// Data is kept in localStorage and changes are broadcast between tabs, so two tabs = two people.
(function () {
  const ALLOWED = ['owner@foundly.test', 'teammate@foundly.test'];
  const PASSWORD = 'test-password-123';
  const SECRET = [/(pass(word)?|pswrd|pswd|pwd|secret|token|api[ _-]?key)\s*[:=–-]\s*[^\s"]/i, /(rzp|sk|pk|rk)_(live|test)_[A-Za-z0-9]{6,}/, /ghp_[A-Za-z0-9]{20,}/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
  const load = () => JSON.parse(localStorage.getItem('mockdb') || '{}');
  const store = (d) => localStorage.setItem('mockdb', JSON.stringify(d));
  const bc = new BroadcastChannel('mock-realtime');
  const sessKey = 'mocksession-' + (sessionStorage.tabId ||= Math.random().toString(36).slice(2));
  let session = JSON.parse(sessionStorage.getItem(sessKey) || 'null');
  const listeners = [];
  const emit = () => listeners.forEach((cb) => cb(session ? 'SIGNED_IN' : 'SIGNED_OUT', session));
  const delay = (v) => new Promise((r) => setTimeout(() => r(v), 30));

  function check(row) {
    if (SECRET.some((p) => p.test(JSON.stringify(row.data)))) throw { message: 'Refused: this looks like a password or API key. Keep it in your password manager.' };
  }
  function builder() {
    const q = { op: 'select', filters: [], single: false, maybe: false, range: null };
    const b = {
      select() { if (q.op === 'select') q.op = 'select'; q.returning = true; return b; },
      insert(row) { q.op = 'insert'; q.rows = [].concat(row); return b; },
      upsert(rows, opts) { q.op = 'upsert'; q.rows = [].concat(rows); q.opts = opts; return b; },
      update(patch) { q.op = 'update'; q.patch = patch; return b; },
      delete() { q.op = 'delete'; return b; },
      eq(col, val) { q.filters.push([col, val]); return b; },
      order() { return b; },
      range(a, z) { q.range = [a, z]; return b; },
      single() { q.single = true; return b; },
      maybeSingle() { q.maybe = true; return b; },
      then(res, rej) { return delay().then(run).then(res, rej); },
    };
    function run() {
      if (!session || !ALLOWED.includes(session.user.email)) return { data: [], error: null };
      const d = load(); const by = session.user.email; let out = [];
      const match = (r) => q.filters.every(([c, v]) => r[c] === v);
      try {
        if (q.op === 'select') out = Object.values(d).filter(match).sort((a, z) => a.id.localeCompare(z.id));
        if (q.op === 'insert' || q.op === 'upsert') for (const r of q.rows) {
          if (d[r.id]) { if (q.op === 'insert') throw { message: 'duplicate key' }; continue; }
          check(r); d[r.id] = { ...r, version: 1, updated_by: by }; out.push(d[r.id]); bc.postMessage({ eventType: 'INSERT', new: d[r.id] });
        }
        if (q.op === 'update') for (const r of Object.values(d).filter(match)) {
          const n = { ...r, ...q.patch, version: r.version + 1, updated_by: by }; check(n); d[r.id] = n; out.push(n); bc.postMessage({ eventType: 'UPDATE', new: n });
        }
        if (q.op === 'delete') for (const r of Object.values(d).filter(match)) { delete d[r.id]; bc.postMessage({ eventType: 'DELETE', old: { id: r.id }, new: {} }); }
      } catch (e) { return { data: null, error: e }; }
      store(d);
      if (q.range) out = out.slice(q.range[0], q.range[1] + 1);
      if (q.single) return out[0] ? { data: out[0], error: null } : { data: null, error: { message: 'no rows' } };
      if (q.maybe) return { data: out[0] || null, error: null };
      return { data: out, error: null };
    }
    return b;
  }
  window.supabase = {
    createClient() {
      return {
        auth: {
          getSession: () => delay({ data: { session } }),
          onAuthStateChange(cb) { listeners.push(cb); return { data: { subscription: { unsubscribe() {} } } }; },
          async signInWithPassword({ email, password }) {
            await delay();
            if (password !== PASSWORD) return { error: { message: 'Invalid login credentials' } };
            session = { user: { email } }; sessionStorage.setItem(sessKey, JSON.stringify(session)); emit(); return { error: null };
          },
          signInWithOtp: () => delay({ error: null }),
          async signOut() { session = null; sessionStorage.removeItem(sessKey); emit(); return { error: null }; },
          updateUser: () => delay({ error: null }),
        },
        rpc: (fn) => delay({ data: !!session && ALLOWED.includes(session.user.email), error: null }),
        from: () => builder(),
        channel() { const ch = { on(_t, _f, cb) { ch.cb = cb; return ch; }, subscribe() { bc.onmessage = (e) => ch.cb(e.data); return ch; } }; return ch; },
        removeChannel() { bc.onmessage = null; },
      };
    },
  };
})();
