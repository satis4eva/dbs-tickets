'use strict';
// Node 22.5-22.12 needs --experimental-sqlite; relaunch with it if the built-in SQLite isn't available.
try { require('node:sqlite'); } catch (e) {
  if (!process.execArgv.includes('--experimental-sqlite')) {
    const child = require('node:child_process').spawn(process.execPath, ['--experimental-sqlite', ...process.execArgv, __filename, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
    child.on('exit', (code) => process.exit(code ?? 1));
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
    return;
  }
  throw new Error('DBS Tickets needs Node.js 22.5 or newer (built-in SQLite). ' + e.message);
}
const path = require('node:path');
const { loadEnv } = require('./lib/util');
loadEnv(path.join(__dirname, '.env'));

const http = require('node:http');
const fs = require('node:fs');
const { q, tx } = require('./lib/db');
const auth = require('./lib/auth');
const payments = require('./lib/payments');
const orders = require('./lib/orders');
const qr = require('./lib/qr');
const { escapeHtml, formatMoney, formatDate, slugify, isEmail, csvRow } = require('./lib/util');
const { UserError } = orders;

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const IS_PROD = process.env.NODE_ENV === 'production';

if (IS_PROD && payments.active().name === 'none') {
  console.warn('No payment provider configured (set STRIPE_SECRET_KEY). Paid checkout is disabled; free tickets still work.');
}
auth.bootstrapAdmin();

// ---------- tiny router ----------
const routes = [];
const route = (method, pattern, ...handlers) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handlers });
};

function baseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const isStr = typeof body === 'string';
  const payload = isBuf || isStr ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf || isStr ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'private, no-store, max-age=0',
    'CDN-Cache-Control': 'no-store',
    Vary: 'Cookie',
    ...headers,
  });
  res.end(payload);
}
const json = (res, status, obj) => send(res, status, obj);

async function readBody(req, limit = 1e6) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new UserError('Request too large', 413);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  if (!String(req.headers['content-type'] || '').includes('application/json')) throw new UserError('Expected JSON', 415);
  const raw = await readBody(req);
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new UserError('Invalid JSON'); }
}

const requireUser = (...roles) => (req) => {
  const u = auth.getUser(req);
  if (!u) throw new UserError('Please log in', 401);
  if (roles.length && !roles.includes(u.role)) throw new UserError('Not allowed', 403);
  req.user = u;
};
const admin = requireUser('admin');
const staff = requireUser('admin', 'scanner');

function serveFile(res, file, extraHeaders = {}) {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', ...extraHeaders });
    res.end(data);
  });
}
const page = (name) => (req, res) => serveFile(res, path.join(PUBLIC, name), { 'Cache-Control': 'private, no-store, max-age=0', 'CDN-Cache-Control': 'no-store' });

// ---------- helpers ----------
const publicEvent = (e) => ({ id: e.id, slug: e.slug, title: e.title, description: e.description, venue: e.venue, address: e.address, startsAt: e.starts_at, endsAt: e.ends_at, imageUrl: e.image_url, currency: e.currency, status: e.status });
const publicType = (t) => ({ id: t.id, name: t.name, description: t.description, price: t.price, priceLabel: null, maxPerOrder: Math.min(t.max_per_order, t.remaining), remaining: t.remaining, state: t.state });

function getOrderByKey(ref, key) {
  const o = q.get('SELECT * FROM orders WHERE ref = ?', ref);
  if (!o || !key || o.access_key !== key) throw new UserError('Order not found', 404);
  return o;
}

function validateEventInput(b, partial = false) {
  const out = {};
  if (!partial || b.title !== undefined) { if (!String(b.title || '').trim()) throw new UserError('Title is required'); out.title = String(b.title).trim().slice(0, 200); }
  if (!partial || b.startsAt !== undefined) { if (!b.startsAt || isNaN(Date.parse(b.startsAt))) throw new UserError('Valid start date/time is required'); out.starts_at = new Date(b.startsAt).toISOString(); }
  if (b.endsAt !== undefined) out.ends_at = b.endsAt ? new Date(b.endsAt).toISOString() : null;
  for (const [k, col, max] of [['description', 'description', 10000], ['venue', 'venue', 200], ['address', 'address', 300], ['imageUrl', 'image_url', 500]])
    if (b[k] !== undefined) out[col] = String(b[k] || '').slice(0, max);
  if (out.image_url && !/^(https?:\/\/|\/uploads\/)/.test(out.image_url)) throw new UserError('Image URL must start with http(s)://');
  if (b.currency !== undefined) { if (!/^[A-Z]{3}$/.test(b.currency)) throw new UserError('Currency must be a 3-letter code'); out.currency = b.currency; }
  if (b.status !== undefined) { if (!['draft', 'published', 'closed'].includes(b.status)) throw new UserError('Bad status'); out.status = b.status; }
  return out;
}
function validateTypeInput(b) {
  const name = String(b.name || '').trim();
  if (!name) throw new UserError('Ticket name is required');
  const price = Math.round(Number(b.price) * 100);
  if (!(price >= 0)) throw new UserError('Price must be 0 or more');
  const capacity = Math.floor(Number(b.capacity));
  if (!(capacity >= 0)) throw new UserError('Capacity must be 0 or more');
  const maxPer = Math.floor(Number(b.maxPerOrder || 10));
  const d = (v) => (v ? new Date(v).toISOString() : null);
  return { name: name.slice(0, 120), description: String(b.description || '').slice(0, 500), price, capacity, max_per_order: Math.max(1, Math.min(maxPer, 50)), sales_start: d(b.salesStart), sales_end: d(b.salesEnd), sort: Number(b.sort) || 0, active: b.active === false ? 0 : 1 };
}
function update(table, id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  q.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k]), id);
}

// ================= PUBLIC PAGES =================
route('GET', '/', page('index.html'));
route('GET', '/e/:slug', page('event.html'));
route('GET', '/order/:ref', page('order.html'));
route('GET', '/login', page('login.html'));
route('GET', '/admin', page('admin.html'));
route('GET', '/scan', page('scan.html'));

// ---- Uploaded images (event banners) ----
const { DATA_DIR } = require('./lib/db');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
function sniffImage(buf) {
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
async function readRaw(req, limit) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new UserError('Image is too large (max 8 MB)', 413); chunks.push(c); }
  return Buffer.concat(chunks);
}
function removeUpload(url) {
  const m = String(url || '').match(/^\/uploads\/([a-zA-Z0-9_-]+\.(?:jpg|png|webp))$/);
  if (m) fs.rm(path.join(UPLOAD_DIR, m[1]), () => {});
}
route('GET', '/uploads/:file', (req, res, { file }) => {
  if (!/^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(file)) return send(res, 404, 'Not found');
  // file names are random and never reused, so they can be cached for a long time
  serveFile(res, path.join(UPLOAD_DIR, file), { 'Cache-Control': 'public, max-age=31536000, immutable' });
});
route('POST', '/api/admin/events/:id/banner', admin, async (req, res, { id }) => {
  const e = q.get('SELECT * FROM events WHERE id = ?', id);
  if (!e) throw new UserError('Not found', 404);
  const buf = await readRaw(req, 8 * 1024 * 1024);
  const type = sniffImage(buf);
  if (!type) throw new UserError('Please upload a JPG, PNG or WebP image');
  const name = `banner-${e.id}-${require('node:crypto').randomBytes(8).toString('hex')}.${IMAGE_TYPES[type]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  q.run('UPDATE events SET image_url = ? WHERE id = ?', `/uploads/${name}`, e.id);
  removeUpload(e.image_url);
  json(res, 200, { imageUrl: `/uploads/${name}` });
});
route('DELETE', '/api/admin/events/:id/banner', admin, (req, res, { id }) => {
  const e = q.get('SELECT * FROM events WHERE id = ?', id);
  if (!e) throw new UserError('Not found', 404);
  q.run(`UPDATE events SET image_url = '' WHERE id = ?`, e.id);
  removeUpload(e.image_url);
  json(res, 200, { ok: true });
});

route('GET', '/favicon.ico', (req, res) => { res.writeHead(204); res.end(); });
route('GET', '/healthz', (req, res) => json(res, 200, { ok: true }));

route('GET', '/api/config',(req, res) => json(res, 200, {
  brand: process.env.BRAND_NAME || 'DBS Tickets', color: process.env.BRAND_COLOR || '#4f46e5',
  logo: process.env.BRAND_LOGO_URL || '', provider: payments.active().name, holdMinutes: orders.HOLD_MINUTES,
}));

route('GET', '/api/events', (req, res) => {
  const rows = q.all(`SELECT * FROM events WHERE status = 'published' AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at`, new Date(Date.now() - 864e5).toISOString());
  json(res, 200, rows.map((e) => {
    const types = orders.ticketTypesWithAvailability(e.id);
    const prices = types.map((t) => t.price);
    return { ...publicEvent(e), fromPrice: prices.length ? Math.min(...prices) : null, soldOut: types.length > 0 && types.every((t) => t.state === 'sold_out') };
  }));
});

route('GET', '/api/events/:slug', (req, res, { slug }) => {
  const e = q.get(`SELECT * FROM events WHERE slug = ? AND status IN ('published','closed')`, slug);
  if (!e) throw new UserError('Event not found', 404);
  orders.expireStale();
  const types = e.status === 'closed' ? [] : orders.ticketTypesWithAvailability(e.id).map(publicType);
  json(res, 200, { event: publicEvent(e), ticketTypes: types });
});

route('POST', '/api/orders', async (req, res) => {
  const b = await readJson(req);
  const e = q.get(`SELECT * FROM events WHERE slug = ? AND status = 'published'`, String(b.eventSlug || ''));
  if (!e) throw new UserError('This event is not on sale', 404);
  const name = String(b.name || '').trim().slice(0, 120);
  const emailAddr = String(b.email || '').trim().toLowerCase();
  if (!name) throw new UserError('Please enter your name');
  if (!isEmail(emailAddr)) throw new UserError('Please enter a valid email address');
  const provider = payments.active();
  const { order, lines, isFree } = orders.createOrder({ event: e, items: Array.isArray(b.items) ? b.items : [], buyer: { name, email: emailAddr, phone: String(b.phone || '').slice(0, 40) }, provider: provider.name });
  const base = baseUrl(req);
  if (!isFree && provider.name === 'none') {
    q.run(`UPDATE orders SET status='cancelled' WHERE id = ?`, order.id);
    throw new UserError('Online payment is not available for this event yet. Please try again later.', 503);
  }
  if (isFree) {
    await orders.fulfil(order.ref, { baseUrl: base });
    return json(res, 200, { redirectUrl: `${base}/order/${order.ref}?k=${order.access_key}` });
  }
  try {
    const { redirectUrl, providerRef } = await provider.createCheckout({ order, event: e, lines, baseUrl: base });
    q.run('UPDATE orders SET provider_ref = ? WHERE id = ?', providerRef, order.id);
    json(res, 200, { redirectUrl });
  } catch (err) {
    q.run(`UPDATE orders SET status='cancelled' WHERE id = ?`, order.id); // release the hold
    console.error('[payments]', err.message);
    throw new UserError('Payment could not be started. Please try again.', 502);
  }
});

route('GET', '/api/orders/:ref', async (req, res, { ref }, url) => {
  let o = getOrderByKey(ref, url.searchParams.get('k'));
  if (o.status === 'pending' || o.status === 'expired') {
    const p = payments.byName(o.provider);
    if (p && o.provider_ref) {
      try {
        const st = await p.checkStatus(o);
        if (st.status === 'paid') await orders.fulfil(o.ref, { paymentRef: st.paymentRef, baseUrl: baseUrl(req) });
        else if (st.status === 'expired') orders.markExpired(o.ref);
      } catch (err) { console.error('[payments] status check:', err.message); }
      o = q.get('SELECT * FROM orders WHERE id = ?', o.id);
    }
  }
  const e = q.get('SELECT * FROM events WHERE id = ?', o.event_id);
  const tickets = o.status === 'paid' ? orders.orderTickets(o.id).map((t) => ({ token: t.token, code: t.code, type: t.type_name, holder: t.holder_name, status: t.status, checkedIn: !!t.checked_in_at })) : [];
  json(res, 200, { ref: o.ref, status: o.status, buyerName: o.buyer_name, buyerEmail: o.buyer_email, total: o.total, currency: o.currency, event: publicEvent(e), tickets });
});

// ---- Webhooks ----
route('POST', '/api/webhooks/:provider', async (req, res, { provider }) => {
  const p = payments.byName(provider);
  if (!p) throw new UserError('Unknown provider', 404);
  const raw = await readBody(req);
  let evt;
  try { evt = p.parseWebhook(raw, req.headers); } catch (err) {
    console.warn(`[webhook:${provider}] rejected: ${err.message}`);
    return json(res, 400, { error: 'invalid signature' });
  }
  if (evt.type === 'paid' && evt.orderRef) await orders.fulfil(evt.orderRef, { paymentRef: evt.paymentRef, baseUrl: baseUrl(req) });
  if (evt.type === 'expired' && evt.orderRef) orders.markExpired(evt.orderRef);
  json(res, 200, { received: true });
});

// ---- Test payment page (dev only) ----
route('GET', '/pay/test/:ref', (req, res, { ref }, url) => {
  if (payments.active().name !== 'test') throw new UserError('Not found', 404);
  const o = getOrderByKey(ref, url.searchParams.get('k'));
  const e = q.get('SELECT title FROM events WHERE id = ?', o.event_id);
  send(res, 200, `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><link rel=stylesheet href="/assets/style.css">
  <main class="container narrow"><div class="card" style="margin-top:40px">
  <div class="badge warn">TEST MODE — no real payment</div>
  <h1>Pay ${escapeHtml(formatMoney(o.total, o.currency))}</h1><p>${escapeHtml(e.title)} · Order ${escapeHtml(o.ref)}</p>
  <form method="post" action="/pay/test/${escapeHtml(o.ref)}?k=${escapeHtml(o.access_key)}"><button class="btn primary block" id="pay">Pay now (test)</button></form>
  </div></main>`);
});
route('POST', '/pay/test/:ref', async (req, res, { ref }, url) => {
  if (payments.active().name !== 'test') throw new UserError('Not found', 404);
  const o = getOrderByKey(ref, url.searchParams.get('k'));
  await orders.fulfil(o.ref, { paymentRef: 'test_payment', baseUrl: baseUrl(req) });
  res.writeHead(303, { Location: `/order/${o.ref}?k=${o.access_key}`, 'Cache-Control': 'no-store' });
  res.end();
});

// ---- Ticket page (view / download / print) ----
function ticketByToken(token) {
  const t = q.get(`SELECT t.*, tt.name type_name, o.buyer_name, o.ref order_ref, o.status order_status, e.title, e.starts_at, e.venue, e.address
    FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id JOIN events e ON e.id = t.event_id WHERE t.token = ?`, token);
  if (!t) throw new UserError('Ticket not found', 404);
  return t;
}
route('GET', '/t/:token/qr.png', (req, res, { token }) => {
  ticketByToken(token);
  const png = qr.toPNG(`${baseUrl(req)}/t/${token}`, { scale: 12 });
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': `inline; filename="ticket-qr.png"` });
  res.end(png);
});
route('GET', '/t/:token', (req, res, { token }) => {
  const t = ticketByToken(token);
  const svg = qr.toSVG(`${baseUrl(req)}/t/${token}`);
  const brandName = escapeHtml(process.env.BRAND_NAME || 'DBS Tickets');
  const color = escapeHtml(process.env.BRAND_COLOR || '#4f46e5');
  const status = t.status !== 'valid' ? '<div class="badge bad">CANCELLED</div>' : t.checked_in_at ? `<div class="badge ok">Checked in ${escapeHtml(formatDate(t.checked_in_at))}</div>` : '';
  send(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket ${escapeHtml(t.code)} — ${escapeHtml(t.title)}</title><link rel="stylesheet" href="/assets/style.css"><style>:root{--brand:${color}}</style></head>
<body class="ticket-page"><main class="container narrow">
<div class="ticket">
  <div class="ticket-head">${brandName}</div>
  <div class="ticket-body">
    <h1>${escapeHtml(t.title)}</h1>
    <p class="muted">📅 ${escapeHtml(formatDate(t.starts_at))}${t.venue ? `<br>📍 ${escapeHtml(t.venue)}${t.address ? ', ' + escapeHtml(t.address) : ''}` : ''}</p>
    ${status}
    <div class="qr">${svg}</div>
    <div class="code">${escapeHtml(t.code)}</div>
    <div class="row"><div><small>Ticket</small><b>${escapeHtml(t.type_name)}</b></div><div><small>Name</small><b>${escapeHtml(t.holder_name || t.buyer_name)}</b></div><div><small>Order</small><b>${escapeHtml(t.order_ref)}</b></div></div>
    <p class="fine">One entry per QR code. Show this on your phone or printed at the door.</p>
  </div>
</div>
<div class="actions no-print">
  <a class="btn primary" href="/t/${escapeHtml(token)}/qr.png" download="ticket-${escapeHtml(t.code)}.png">Download QR code</a>
  <button class="btn" onclick="window.print()">Print ticket</button>
</div>
</main></body></html>`, { 'Cache-Control': 'private, no-store' });
});

// ================= AUTH =================
route('POST', '/api/login', async (req, res) => {
  if (auth.throttle(clientIp(req))) throw new UserError('Too many attempts. Try again in 15 minutes.', 429);
  const b = await readJson(req);
  const u = q.get('SELECT * FROM users WHERE email = ?', String(b.email || '').trim());
  const pw = String(b.password || '');
  // accept a password pasted with stray spaces at either end
  const ok = u && (auth.verifyPassword(pw, u.password_hash) || (pw.trim() !== pw && auth.verifyPassword(pw.trim(), u.password_hash)));
  if (!ok) throw new UserError('Wrong email or password', 401);
  const s = auth.createSession(u.id);
  send(res, 200, { ok: true, role: u.role }, { 'Set-Cookie': auth.sessionCookie(s.id, s.expires, baseUrl(req).startsWith('https')) });
});
route('POST', '/api/logout', (req, res) => {
  const u = auth.getUser(req);
  if (u) q.run('DELETE FROM sessions WHERE id = ?', u.sid);
  send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' });
});
route('POST', '/api/me/password', staff, async (req, res) => {
  const b = await readJson(req);
  const u = q.get('SELECT * FROM users WHERE id = ?', req.user.id);
  if (!auth.verifyPassword(String(b.current || ''), u.password_hash)) throw new UserError('Current password is wrong');
  if (String(b.password || '').length < 8) throw new UserError('New password must be at least 8 characters');
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', auth.hashPassword(String(b.password)), u.id);
  q.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', u.id, req.user.sid);
  json(res, 200, { ok: true });
});
route('GET', '/api/me', staff, (req, res) => json(res, 200, { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role }));

// ================= ADMIN =================
route('GET', '/api/admin/events', admin, (req, res) => {
  const rows = q.all('SELECT * FROM events ORDER BY starts_at DESC');
  json(res, 200, rows.map((e) => {
    const s = q.get(`SELECT COUNT(*) issued, SUM(checked_in_at IS NOT NULL) checked FROM tickets WHERE event_id = ? AND status='valid'`, e.id);
    const rev = q.get(`SELECT COALESCE(SUM(total),0) r FROM orders WHERE event_id = ? AND status='paid'`, e.id).r;
    return { ...publicEvent(e), ticketsIssued: s.issued, checkedIn: s.checked || 0, revenue: rev };
  }));
});
route('POST', '/api/admin/events', admin, async (req, res) => {
  const b = await readJson(req);
  const f = validateEventInput(b);
  let slug = slugify(b.slug || f.title);
  for (let i = 2; q.get('SELECT 1 FROM events WHERE slug = ?', slug); i++) slug = `${slugify(b.slug || f.title)}-${i}`;
  const id = q.run(`INSERT INTO events (slug, title, description, venue, address, starts_at, ends_at, image_url, currency, status) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    slug, f.title, f.description || '', f.venue || '', f.address || '', f.starts_at, f.ends_at || null, f.image_url || '', f.currency || process.env.CURRENCY || 'GBP', f.status || 'draft').lastInsertRowid;
  json(res, 201, { id, slug });
});
route('GET', '/api/admin/events/:id', admin, (req, res, { id }) => {
  const e = q.get('SELECT * FROM events WHERE id = ?', id);
  if (!e) throw new UserError('Not found', 404);
  json(res, 200, { event: publicEvent(e), ticketTypes: orders.ticketTypesWithAvailability(e.id, { includeInactive: true }) });
});
route('PUT', '/api/admin/events/:id', admin, async (req, res, { id }) => {
  const b = await readJson(req);
  if (!q.get('SELECT 1 FROM events WHERE id = ?', id)) throw new UserError('Not found', 404);
  const f = validateEventInput(b, true);
  if (b.slug) {
    const s = slugify(b.slug);
    if (q.get('SELECT 1 FROM events WHERE slug = ? AND id != ?', s, id)) throw new UserError('That URL is already used by another event');
    f.slug = s;
  }
  update('events', id, f);
  json(res, 200, { ok: true });
});
route('DELETE', '/api/admin/events/:id', admin, (req, res, { id }) => {
  if (q.get('SELECT 1 FROM orders WHERE event_id = ? LIMIT 1', id)) throw new UserError('This event has orders — close it instead of deleting');
  removeUpload(q.get('SELECT image_url FROM events WHERE id = ?', id)?.image_url);
  q.run('DELETE FROM events WHERE id = ?', id);
  json(res, 200, { ok: true });
});
route('POST', '/api/admin/events/:id/ticket-types', admin, async (req, res, { id }) => {
  if (!q.get('SELECT 1 FROM events WHERE id = ?', id)) throw new UserError('Not found', 404);
  const f = validateTypeInput(await readJson(req));
  const newId = q.run(`INSERT INTO ticket_types (event_id, name, description, price, capacity, max_per_order, sales_start, sales_end, sort, active) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, f.name, f.description, f.price, f.capacity, f.max_per_order, f.sales_start, f.sales_end, f.sort, f.active).lastInsertRowid;
  json(res, 201, { id: newId });
});
route('PUT', '/api/admin/ticket-types/:id', admin, async (req, res, { id }) => {
  if (!q.get('SELECT 1 FROM ticket_types WHERE id = ?', id)) throw new UserError('Not found', 404);
  update('ticket_types', id, validateTypeInput(await readJson(req)));
  json(res, 200, { ok: true });
});
route('DELETE', '/api/admin/ticket-types/:id', admin, (req, res, { id }) => {
  if (q.get('SELECT 1 FROM order_items WHERE ticket_type_id = ? LIMIT 1', id)) {
    q.run('UPDATE ticket_types SET active = 0 WHERE id = ?', id);
    return json(res, 200, { ok: true, deactivated: true });
  }
  q.run('DELETE FROM ticket_types WHERE id = ?', id);
  json(res, 200, { ok: true });
});
route('GET', '/api/admin/events/:id/orders', admin, (req, res, { id }, url) => {
  const search = `%${(url.searchParams.get('q') || '').trim()}%`;
  const rows = q.all(`SELECT o.*, (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id) tickets,
      (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id AND t.checked_in_at IS NOT NULL) checked
    FROM orders o WHERE o.event_id = ? AND o.status NOT IN ('expired') AND (o.ref LIKE ? OR o.buyer_name LIKE ? OR o.buyer_email LIKE ?)
    ORDER BY o.id DESC LIMIT 500`, id, search, search, search);
  json(res, 200, rows.map((o) => ({ id: o.id, ref: o.ref, name: o.buyer_name, email: o.buyer_email, phone: o.buyer_phone, total: o.total, currency: o.currency, status: o.status, provider: o.provider, isComp: !!o.is_comp, tickets: o.tickets, checkedIn: o.checked, createdAt: o.created_at, emailSentAt: o.email_sent_at, accessKey: o.access_key })));
});
route('GET', '/api/admin/events/:id/stats', admin, (req, res, { id }) => {
  const byType = q.all(`SELECT tt.id, tt.name, tt.capacity, tt.price,
      (SELECT COUNT(*) FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status='valid') issued,
      (SELECT COUNT(*) FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status='valid' AND t.checked_in_at IS NOT NULL) checked
    FROM ticket_types tt WHERE tt.event_id = ? ORDER BY tt.sort, tt.id`, id);
  const rev = q.get(`SELECT COALESCE(SUM(total),0) revenue, COUNT(*) orders FROM orders WHERE event_id = ? AND status='paid'`, id);
  const recent = q.all(`SELECT s.at, s.result, t.code, tt.name type, COALESCE(t.holder_name,'') holder, u.name scanner, u.email scanner_email FROM scan_log s
      LEFT JOIN tickets t ON t.id = s.ticket_id LEFT JOIN ticket_types tt ON tt.id = t.ticket_type_id LEFT JOIN users u ON u.id = s.user_id
      WHERE s.event_id = ? ORDER BY s.id DESC LIMIT 20`, id);
  json(res, 200, { byType, revenue: rev.revenue, orders: rev.orders, recentScans: recent });
});
route('GET', '/api/admin/events/:id/attendees.csv', admin, (req, res, { id }) => {
  const e = q.get('SELECT * FROM events WHERE id = ?', id);
  if (!e) throw new UserError('Not found', 404);
  const rows = q.all(`SELECT t.code, tt.name type, t.holder_name, o.buyer_email, o.buyer_phone, o.ref, o.total, o.currency, t.status, t.checked_in_at
    FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id WHERE t.event_id = ? ORDER BY o.id, t.id`, id);
  const csv = [csvRow(['Ticket code', 'Ticket type', 'Name', 'Email', 'Phone', 'Order', 'Order total', 'Currency', 'Status', 'Checked in at']),
    ...rows.map((r) => csvRow([r.code, r.type, r.holder_name, r.buyer_email, r.buyer_phone, r.ref, (r.total / 100).toFixed(2), r.currency, r.status, r.checked_in_at || '']))].join('\r\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="attendees-${e.slug}.csv"` });
  res.end('﻿' + csv);
});
route('POST', '/api/admin/events/:id/comp', admin, async (req, res, { id }) => {
  const e = q.get('SELECT * FROM events WHERE id = ?', id);
  if (!e) throw new UserError('Not found', 404);
  const b = await readJson(req);
  const name = String(b.name || '').trim();
  const emailAddr = String(b.email || '').trim().toLowerCase();
  if (!name || !isEmail(emailAddr)) throw new UserError('Name and valid email required');
  const { order } = orders.createOrder({ event: e, items: [{ ticketTypeId: b.ticketTypeId, qty: b.qty || 1 }], buyer: { name, email: emailAddr }, provider: 'comp', comp: true });
  await orders.fulfil(order.ref, { baseUrl: baseUrl(req) });
  json(res, 201, { ref: order.ref });
});
route('POST', '/api/admin/orders/:id/resend', admin, async (req, res, { id }) => {
  const o = q.get(`SELECT * FROM orders WHERE id = ? AND status = 'paid'`, id);
  if (!o) throw new UserError('Only paid orders can be re-sent');
  const b = await readJson(req);
  if (b.email) {
    if (!isEmail(b.email)) throw new UserError('Invalid email');
    q.run('UPDATE orders SET buyer_email = ? WHERE id = ?', b.email.trim().toLowerCase(), id);
  }
  const via = await orders.sendOrderEmail(o.id, baseUrl(req));
  json(res, 200, { ok: true, via });
});
route('POST', '/api/admin/orders/:id/cancel', admin, async (req, res, { id }) => {
  const o = q.get('SELECT * FROM orders WHERE id = ?', id);
  if (!o || !['paid', 'pending'].includes(o.status)) throw new UserError('Order cannot be cancelled');
  const b = await readJson(req);
  let refunded = false;
  if (b.refund && o.status === 'paid' && o.total > 0) {
    const p = payments.byName(o.provider);
    if (!p) throw new UserError('Refund not supported for this order');
    await p.refund(o);
    refunded = true;
  }
  tx(() => {
    q.run(`UPDATE orders SET status = ? WHERE id = ?`, refunded ? 'refunded' : 'cancelled', id);
    q.run(`UPDATE tickets SET status = 'cancelled' WHERE order_id = ?`, id);
  });
  json(res, 200, { ok: true, refunded });
});
route('POST', '/api/admin/tickets/:id/undo-checkin', admin, (req, res, { id }) => {
  q.run('UPDATE tickets SET checked_in_at = NULL, checked_in_by = NULL WHERE id = ?', id);
  json(res, 200, { ok: true });
});
route('GET', '/api/admin/users', admin, (req, res) => json(res, 200, q.all('SELECT id, email, name, role, created_at createdAt FROM users ORDER BY id')));
route('POST', '/api/admin/users', admin, async (req, res) => {
  const b = await readJson(req);
  if (!isEmail(b.email)) throw new UserError('Valid email required');
  if (!['admin', 'scanner'].includes(b.role)) throw new UserError('Role must be admin or scanner');
  if (q.get('SELECT 1 FROM users WHERE email = ?', b.email.trim())) throw new UserError('A user with that email already exists');
  try { auth.createUser({ email: b.email, name: b.name, password: String(b.password || ''), role: b.role }); } catch (e) { throw new UserError(e.message); }
  json(res, 201, { ok: true });
});
route('DELETE', '/api/admin/users/:id', admin, (req, res, { id }) => {
  if (Number(id) === req.user.id) throw new UserError("You can't delete yourself");
  q.run('DELETE FROM users WHERE id = ?', id);
  json(res, 200, { ok: true });
});

// ================= SCANNER =================
route('GET', '/api/scan/events', staff, (req, res) => {
  const rows = q.all(`SELECT * FROM events WHERE status != 'draft' AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at LIMIT 50`, new Date(Date.now() - 2 * 864e5).toISOString());
  json(res, 200, rows.map((e) => {
    const s = q.get(`SELECT COUNT(*) issued, SUM(checked_in_at IS NOT NULL) checked FROM tickets WHERE event_id = ? AND status='valid'`, e.id);
    return { id: e.id, title: e.title, startsAt: e.starts_at, venue: e.venue, issued: s.issued, checkedIn: s.checked || 0 };
  }));
});
route('POST', '/api/scan', staff, async (req, res) => {
  const b = await readJson(req);
  if (!b.eventId || !b.code) throw new UserError('eventId and code required');
  const r = orders.scan({ eventId: Number(b.eventId), input: b.code, user: req.user, commit: b.admit !== false });
  const s = q.get(`SELECT COUNT(*) issued, SUM(checked_in_at IS NOT NULL) checked FROM tickets WHERE event_id = ? AND status='valid'`, b.eventId);
  json(res, 200, { ...r, counts: { issued: s.issued, checkedIn: s.checked || 0 } });
});

// ================= SERVER =================
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const file = path.normalize(path.join(PUBLIC, url.pathname));
      if (!file.startsWith(path.join(PUBLIC, 'assets'))) return send(res, 404, 'Not found');
      return serveFile(res, file);
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      for (const h of r.handlers) {
        await h(req, res, params, url);
        if (res.writableEnded || res.headersSent) break;
      }
      return;
    }
    send(res, 404, url.pathname.startsWith('/api/') ? { error: 'Not found' } : '<h1>Not found</h1>');
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.end();
    if (url.pathname.startsWith('/api/')) json(res, status, { error: status === 500 ? 'Something went wrong' : err.message });
    else send(res, status, `<!doctype html><link rel=stylesheet href="/assets/style.css"><main class="container narrow"><div class="card" style="margin-top:40px"><h1>${status === 404 ? 'Not found' : 'Error'}</h1><p>${escapeHtml(status === 500 ? 'Something went wrong' : err.message)}</p><a class="btn" href="/">Home</a></div></main>`);
  }
});

if (!process.env.DBS_NO_LISTEN) {
  server.listen(PORT, () => console.log(`DBS Tickets running on http://localhost:${PORT} (payments: ${payments.active().name})`));
  setInterval(() => { try { orders.expireStale(); q.run('DELETE FROM sessions WHERE expires_at < ?', new Date().toISOString()); } catch (e) { console.error(e); } }, 5 * 60e3).unref();
}
module.exports = server;
