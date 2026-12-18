// Local preview server for Foundly Tracker (the real site runs on Cloudflare Pages).
//   npm start          → serves public/ at http://127.0.0.1:4545 using your Supabase project (public/config.js)
//   MOCK=1 npm start   → uses a fake in-browser database for testing (dev/mock-supabase.js)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 4545;
const MOCK = process.env.MOCK === '1';
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let file;
  if (MOCK && url.pathname.startsWith('/vendor/supabase')) file = path.join(__dirname, 'dev', 'mock-supabase.js');
  else if (MOCK && url.pathname === '/config.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end("window.TRACKER_CONFIG = { SUPABASE_URL: 'https://mock.local', SUPABASE_ANON_KEY: 'mock' };");
  } else if (MOCK && url.pathname === '/dev/data.json') file = path.join(__dirname, 'data', 'data.json');
  else file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!MOCK && !file.startsWith(PUBLIC)) file = '';
  if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': (TYPES[path.extname(file)] || 'text/plain') + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(file));
}).listen(PORT, '127.0.0.1', () => console.log(`Foundly Tracker preview: http://127.0.0.1:${PORT}${MOCK ? '  (MOCK database)' : ''}`));
