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
const crypto = require('node:crypto');
const { q, tx, DATA_DIR } = require('./lib/db');
const auth = require('./lib/auth');
const brands = require('./lib/brands');
const domains = require('./lib/domains');
const payments = require('./lib/payments');
const orders = require('./lib/orders');
const qr = require('./lib/qr');
const { escapeHtml, formatMoney, formatDate, slugify, isEmail, csvRow } = require('./lib/util');
const { UserError } = orders;

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const IS_PROD = process.env.NODE_ENV === 'production';

if (IS_PROD && payments.active().name === 'none') {
  console.warn('No payment provider configured. Paid checkout is disabled; free tickets still work.');
}
auth.bootstrapAdmin();

// ---------- tiny router ----------
const routes = [];
const route = (method, pattern, ...handlers) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handlers });
};

const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const isHttps = (req) => brands.mainUrl(req).startsWith('https') || req.headers['x-forwarded-proto'] === 'https';
// Public address of the brand that owns an event (QR codes, emails, payment return links)
const urlForBrandId = (brandId, req) => brands.publicUrl(brands.byId(brandId) || brands.getDefault(), req);
const urlForEvent = (eventId, req) => urlForBrandId(q.get('SELECT brand_id FROM events WHERE id = ?', eventId)?.brand_id, req);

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
  if (!u.brandId) throw new UserError('No brand selected', 403);
  req.user = u;
};
const admin = requireUser('admin');
const staff = requireUser('admin', 'scanner');
const master = (req) => {
  const u = auth.getUser(req);
  if (!u) throw new UserError('Please log in', 401);
  if (!u.isMaster) throw new UserError('Not allowed', 403);
  req.user = u;
};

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
const publicType = (t) => ({ id: t.id, name: t.name, description: t.description, price: t.price, maxPerOrder: Math.min(t.max_per_order, t.remaining), remaining: t.remaining, state: t.state });

function getOrderByKey(ref, key) {
  const o = q.get('SELECT * FROM orders WHERE ref = ?', ref);
  if (!o || !key || o.access_key !== key) throw new UserError('Order not found', 404);
  return o;
}
// Records that belong to the logged-in user's brand (anything else is "not found")
function ownEvent(req, id) {
  const e = q.get('SELECT * FROM events WHERE id = ? AND brand_id = ?', id, req.user.brandId);
  if (!e) throw new UserError('Not found', 404);
  return e;
}
function ownTicketType(req, id) {
  const t = q.get('SELECT tt.* FROM ticket_types tt JOIN events e ON e.id = tt.event_id WHERE tt.id = ? AND e.brand_id = ?', id, req.user.brandId);
  if (!t) throw new UserError('Not found', 404);
  return t;
}
function ownOrder(req, id) {
  const o = q.get('SELECT o.* FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = ? AND e.brand_id = ?', id, req.user.brandId);
  if (!o) throw new UserError('Not found', 404);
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

// ================= PAGES =================
// Main platform address shows the promotion page; brand sites show their events
route('GET', '/', (req, res) => page(req.brand.is_default && !req.base && !req.viaDomain ? 'landing.html' : 'index.html')(req, res));
route('GET', '/events', page('index.html'));
route('GET', '/e/:slug', page('event.html'));
route('GET', '/order/:ref', page('order.html'));
route('GET', '/login', page('login.html'));
route('GET', '/admin', page('admin.html'));
route('GET', '/scan', page('scan.html'));
route('GET', '/master', page('master.html'));
route('GET', '/favicon.ico', (req, res) => { res.writeHead(204); res.end(); });
route('GET', '/healthz', (req, res) => json(res, 200, { ok: true }));

// ---- Uploaded images (event banners, brand logos) ----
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
async function saveUpload(req, prefix) {
  const buf = await readRaw(req, 8 * 1024 * 1024);
  const type = sniffImage(buf);
  if (!type) throw new UserError('Please upload a JPG, PNG or WebP image');
  const name = `${prefix}-${crypto.randomBytes(8).toString('hex')}.${IMAGE_TYPES[type]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return `/uploads/${name}`;
}
function removeUpload(url) {
  const m = String(url || '').match(/^\/uploads\/([a-zA-Z0-9_-]+\.(?:jpg|png|webp))$/);
  if (m) fs.rm(path.join(UPLOAD_DIR, m[1]), () => {});
}
route('GET', '/uploads/:file', (req, res, { file }) => {
  if (!/^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(file)) return send(res, 404, 'Not found');
  serveFile(res, path.join(UPLOAD_DIR, file), { 'Cache-Control': 'public, max-age=31536000, immutable' });
});

// ================= PUBLIC API (scoped to the brand of the URL) =================
route('GET', '/api/config', (req, res) => json(res, 200, {
  ...brands.publicBrand(req.brand), brand: req.brand.name, base: req.base, isDefault: !!req.brand.is_default && !req.viaDomain,
  provider: payments.active().name, holdMinutes: orders.HOLD_MINUTES,
}));

route('GET', '/api/events', (req, res) => {
  const rows = q.all(`SELECT * FROM events WHERE brand_id = ? AND status = 'published' AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at`, req.brand.id, new Date(Date.now() - 864e5).toISOString());
  json(res, 200, rows.map((e) => {
    const types = orders.ticketTypesWithAvailability(e.id);
    const prices = types.map((t) => t.price);
    return { ...publicEvent(e), fromPrice: prices.length ? Math.min(...prices) : null, soldOut: types.length > 0 && types.every((t) => t.state === 'sold_out') };
  }));
});

route('GET', '/api/events/:slug', (req, res, { slug }) => {
  const e = q.get(`SELECT * FROM events WHERE slug = ? AND brand_id = ? AND status IN ('published','closed')`, slug, req.brand.id);
  if (!e) throw new UserError('Event not found', 404);
  orders.expireStale();
  const types = e.status === 'closed' ? [] : orders.ticketTypesWithAvailability(e.id).map(publicType);
  json(res, 200, { event: publicEvent(e), ticketTypes: types });
});

route('POST', '/api/orders', async (req, res) => {
  const b = await readJson(req);
  const e = q.get(`SELECT * FROM events WHERE slug = ? AND brand_id = ? AND status = 'published'`, String(b.eventSlug || ''), req.brand.id);
  if (!e) throw new UserError('This event is not on sale', 404);
  const name = String(b.name || '').trim().slice(0, 120);
  const emailAddr = String(b.email || '').trim().toLowerCase();
  if (!name) throw new UserError('Please enter your name');
  if (!isEmail(emailAddr)) throw new UserError('Please enter a valid email address');
  const provider = payments.active();
  const { order, lines, isFree } = orders.createOrder({ event: e, items: Array.isArray(b.items) ? b.items : [], buyer: { name, email: emailAddr, phone: String(b.phone || '').slice(0, 40) }, provider: provider.name });
  const base = brands.publicUrl(req.brand, req);
  if (!isFree && provider.name === 'none') {
    q.run(`UPDATE orders SET status='cancelled' WHERE id = ?`, order.id);
    throw new UserError('Online payment is not available for this event yet. Please try again later.', 503);
  }
  if (isFree) {
    await orders.fulfil(order.ref, { baseUrl: base });
    return json(res, 200, { redirectUrl: `${req.base}/order/${order.ref}?k=${order.access_key}` });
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
        if (st.status === 'paid') await orders.fulfil(o.ref, { paymentRef: st.paymentRef, baseUrl: urlForEvent(o.event_id, req) });
        else if (st.status === 'expired') orders.markExpired(o.ref);
      } catch (err) { console.error('[payments] status check:', err.message); }
      o = q.get('SELECT * FROM orders WHERE id = ?', o.id);
    }
  }
  const e = q.get('SELECT * FROM events WHERE id = ?', o.event_id);
  const b = brands.byId(e.brand_id);
  const tickets = o.status === 'paid' ? orders.orderTickets(o.id).map((t) => ({ token: t.token, code: t.code, type: t.type_name, holder: t.holder_name, status: t.status, checkedIn: !!t.checked_in_at })) : [];
  json(res, 200, { ref: o.ref, status: o.status, buyerName: o.buyer_name, buyerEmail: o.buyer_email, total: o.total, currency: o.currency, event: publicEvent(e), brand: brands.publicBrand(b), brandUrl: brands.publicUrl(b, req), tickets });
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
  const o = evt.orderRef ? q.get('SELECT event_id FROM orders WHERE ref = ?', evt.orderRef) : null;
  if (evt.type === 'paid' && o) await orders.fulfil(evt.orderRef, { paymentRef: evt.paymentRef, baseUrl: urlForEvent(o.event_id, req) });
  if (evt.type === 'expired' && o) orders.markExpired(evt.orderRef);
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
  <form method="post" action="${escapeHtml(req.base)}/pay/test/${escapeHtml(o.ref)}?k=${escapeHtml(o.access_key)}"><button class="btn primary block" id="pay">Pay now (test)</button></form>
  </div></main>`);
});
route('POST', '/pay/test/:ref', async (req, res, { ref }, url) => {
  if (payments.active().name !== 'test') throw new UserError('Not found', 404);
  const o = getOrderByKey(ref, url.searchParams.get('k'));
  await orders.fulfil(o.ref, { paymentRef: 'test_payment', baseUrl: urlForEvent(o.event_id, req) });
  res.writeHead(303, { Location: `${req.base}/order/${o.ref}?k=${o.access_key}`, 'Cache-Control': 'no-store' });
  res.end();
});

// ---- Ticket page (view / download / print) — branded by the ticket's own brand ----
function ticketByToken(token) {
  const t = q.get(`SELECT t.*, tt.name type_name, o.buyer_name, o.ref order_ref, o.status order_status, e.title, e.starts_at, e.venue, e.address, e.brand_id
    FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id JOIN events e ON e.id = t.event_id WHERE t.token = ?`, token);
  if (!t) throw new UserError('Ticket not found', 404);
  return t;
}
route('GET', '/t/:token/qr.png', (req, res, { token }) => {
  const t = ticketByToken(token);
  const png = qr.toPNG(`${urlForBrandId(t.brand_id, req)}/t/${token}`, { scale: 12 });
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': `inline; filename="ticket-qr.png"` });
  res.end(png);
});
route('GET', '/t/:token', (req, res, { token }) => {
  const t = ticketByToken(token);
  const b = brands.byId(t.brand_id) || brands.getDefault();
  const svg = qr.toSVG(`${brands.publicUrl(b, req)}/t/${token}`);
  const color = /^#[0-9a-f]{3,8}$/i.test(b.color) ? b.color : '#4f46e5';
  const status = t.status !== 'valid' ? '<div class="badge bad">CANCELLED</div>' : t.checked_in_at ? `<div class="badge ok">Checked in ${escapeHtml(formatDate(t.checked_in_at))}</div>` : '';
  send(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ticket ${escapeHtml(t.code)} — ${escapeHtml(t.title)}</title><link rel="stylesheet" href="/assets/style.css"><style>:root{--brand:${color}}</style></head>
<body class="ticket-page"><main class="container narrow">
<div class="ticket">
  <div class="ticket-head">${b.logo_url ? `<img src="${escapeHtml(b.logo_url)}" alt="" style="height:26px;vertical-align:middle;margin-right:8px;background:#fff;border-radius:4px;padding:2px">` : ''}${escapeHtml(b.name)}</div>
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
  <a class="btn primary" href="${escapeHtml(req.base)}/t/${escapeHtml(token)}/qr.png" download="ticket-${escapeHtml(t.code)}.png">Download QR code</a>
  <button class="btn" onclick="window.print()">Print ticket</button>
</div>
<p class="footer no-print">Powered by <a href="https://dbsgroup.io">dbsgroup.io</a></p>
</main></body></html>`, { 'Cache-Control': 'private, no-store' });
});

// ---- Enquiries from the promotion page ----
const leadHits = new Map();
route('POST', '/api/leads', async (req, res) => {
  const ip = clientIp(req), now = Date.now();
  const hits = (leadHits.get(ip) || []).filter((t) => now - t < 3600e3);
  if (hits.length >= 5) throw new UserError('Too many enquiries from this connection. Please email us instead.', 429);
  hits.push(now); leadHits.set(ip, hits);
  const b = await readJson(req);
  if (b.website) return json(res, 200, { ok: true }); // spam trap
  const lead = {
    name: String(b.name || '').trim().slice(0, 120), email: String(b.email || '').trim().toLowerCase().slice(0, 200),
    phone: String(b.phone || '').trim().slice(0, 40), organisation: String(b.organisation || '').trim().slice(0, 160),
    events_per_year: String(b.eventsPerYear || '').slice(0, 40), message: String(b.message || '').trim().slice(0, 3000),
  };
  if (!lead.name || !isEmail(lead.email)) throw new UserError('Please add your name and a valid email address.');
  q.run('INSERT INTO leads (name, email, phone, organisation, events_per_year, message) VALUES (?,?,?,?,?,?)', lead.name, lead.email, lead.phone, lead.organisation, lead.events_per_year, lead.message);
  require('./lib/email').sendLead(lead).catch((e) => console.error('[email] lead notice failed:', e.message));
  json(res, 201, { ok: true });
});

// ================= AUTH =================
route('POST', '/api/login', async (req, res) => {
  if (auth.throttle(clientIp(req))) throw new UserError('Too many attempts. Try again in 15 minutes.', 429);
  const b = await readJson(req);
  const u = q.get('SELECT * FROM users WHERE email = ?', String(b.email || '').trim());
  const pw = String(b.password || '');
  const ok = u && (auth.verifyPassword(pw, u.password_hash) || (pw.trim() !== pw && auth.verifyPassword(pw.trim(), u.password_hash)));
  if (!ok) throw new UserError('Wrong email or password', 401);
  const ub = brands.byId(u.brand_id);
  if (!u.is_master && (!ub || ub.status !== 'active')) throw new UserError('This account is not active. Please contact support.', 403);
  const s = auth.createSession(u.id);
  // Where to go after login: masters to the portal; brand staff to their own brand's admin/scanner
  let home;
  if (u.is_master) home = '/master';
  else {
    const prefix = ub.id === req.brand.id ? req.base : (ub.is_default ? '' : `/b/${ub.slug}`);
    home = prefix + (u.role === 'admin' ? '/admin' : '/scan');
  }
  send(res, 200, { ok: true, role: u.role, isMaster: !!u.is_master, home }, { 'Set-Cookie': auth.sessionCookie(s.id, s.expires, isHttps(req)) });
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
route('GET', '/api/me', staff, (req, res) => json(res, 200, {
  id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role, isMaster: req.user.isMaster,
  brand: brands.publicBrand(req.user.brand), brandUrl: brands.publicUrl(req.user.brand, req),
}));

// ================= BRAND ADMIN (always limited to the user's own brand) =================
route('GET', '/api/admin/events', admin, (req, res) => {
  const rows = q.all('SELECT * FROM events WHERE brand_id = ? ORDER BY starts_at DESC', req.user.brandId);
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
  const id = q.run(`INSERT INTO events (brand_id, slug, title, description, venue, address, starts_at, ends_at, image_url, currency, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    req.user.brandId, slug, f.title, f.description || '', f.venue || '', f.address || '', f.starts_at, f.ends_at || null, f.image_url || '', f.currency || req.user.brand.currency || 'GBP', f.status || 'draft').lastInsertRowid;
  json(res, 201, { id, slug });
});
route('GET', '/api/admin/events/:id', admin, (req, res, { id }) => {
  const e = ownEvent(req, id);
  json(res, 200, { event: publicEvent(e), ticketTypes: orders.ticketTypesWithAvailability(e.id, { includeInactive: true }) });
});
route('PUT', '/api/admin/events/:id', admin, async (req, res, { id }) => {
  const b = await readJson(req);
  ownEvent(req, id);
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
  const e = ownEvent(req, id);
  if (q.get('SELECT 1 FROM orders WHERE event_id = ? LIMIT 1', id)) throw new UserError('This event has orders — close it instead of deleting');
  removeUpload(e.image_url);
  q.run('DELETE FROM events WHERE id = ?', id);
  json(res, 200, { ok: true });
});
route('POST', '/api/admin/events/:id/banner', admin, async (req, res, { id }) => {
  const e = ownEvent(req, id);
  const url = await saveUpload(req, `banner-${e.id}`);
  q.run('UPDATE events SET image_url = ? WHERE id = ?', url, e.id);
  removeUpload(e.image_url);
  json(res, 200, { imageUrl: url });
});
route('DELETE', '/api/admin/events/:id/banner', admin, (req, res, { id }) => {
  const e = ownEvent(req, id);
  q.run(`UPDATE events SET image_url = '' WHERE id = ?`, e.id);
  removeUpload(e.image_url);
  json(res, 200, { ok: true });
});
route('POST', '/api/admin/events/:id/ticket-types', admin, async (req, res, { id }) => {
  ownEvent(req, id);
  const f = validateTypeInput(await readJson(req));
  const newId = q.run(`INSERT INTO ticket_types (event_id, name, description, price, capacity, max_per_order, sales_start, sales_end, sort, active) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, f.name, f.description, f.price, f.capacity, f.max_per_order, f.sales_start, f.sales_end, f.sort, f.active).lastInsertRowid;
  json(res, 201, { id: newId });
});
route('PUT', '/api/admin/ticket-types/:id', admin, async (req, res, { id }) => {
  ownTicketType(req, id);
  update('ticket_types', id, validateTypeInput(await readJson(req)));
  json(res, 200, { ok: true });
});
route('DELETE', '/api/admin/ticket-types/:id', admin, (req, res, { id }) => {
  ownTicketType(req, id);
  if (q.get('SELECT 1 FROM order_items WHERE ticket_type_id = ? LIMIT 1', id)) {
    q.run('UPDATE ticket_types SET active = 0 WHERE id = ?', id);
    return json(res, 200, { ok: true, deactivated: true });
  }
  q.run('DELETE FROM ticket_types WHERE id = ?', id);
  json(res, 200, { ok: true });
});
route('GET', '/api/admin/events/:id/orders', admin, (req, res, { id }, url) => {
  ownEvent(req, id);
  const search = `%${(url.searchParams.get('q') || '').trim()}%`;
  const rows = q.all(`SELECT o.*, (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id) tickets,
      (SELECT COUNT(*) FROM tickets t WHERE t.order_id = o.id AND t.checked_in_at IS NOT NULL) checked
    FROM orders o WHERE o.event_id = ? AND o.status NOT IN ('expired') AND (o.ref LIKE ? OR o.buyer_name LIKE ? OR o.buyer_email LIKE ?)
    ORDER BY o.id DESC LIMIT 500`, id, search, search, search);
  json(res, 200, rows.map((o) => ({ id: o.id, ref: o.ref, name: o.buyer_name, email: o.buyer_email, phone: o.buyer_phone, total: o.total, currency: o.currency, status: o.status, provider: o.provider, isComp: !!o.is_comp, tickets: o.tickets, checkedIn: o.checked, createdAt: o.created_at, emailSentAt: o.email_sent_at, accessKey: o.access_key })));
});
route('GET', '/api/admin/events/:id/stats', admin, (req, res, { id }) => {
  ownEvent(req, id);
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
  const e = ownEvent(req, id);
  const rows = q.all(`SELECT t.code, tt.name type, t.holder_name, o.buyer_email, o.buyer_phone, o.ref, o.total, o.currency, t.status, t.checked_in_at
    FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id WHERE t.event_id = ? ORDER BY o.id, t.id`, id);
  const csv = [csvRow(['Ticket code', 'Ticket type', 'Name', 'Email', 'Phone', 'Order', 'Order total', 'Currency', 'Status', 'Checked in at']),
    ...rows.map((r) => csvRow([r.code, r.type, r.holder_name, r.buyer_email, r.buyer_phone, r.ref, (r.total / 100).toFixed(2), r.currency, r.status, r.checked_in_at || '']))].join('\r\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="attendees-${e.slug}.csv"`, 'Cache-Control': 'no-store' });
  res.end('﻿' + csv);
});
route('POST', '/api/admin/events/:id/comp', admin, async (req, res, { id }) => {
  const e = ownEvent(req, id);
  const b = await readJson(req);
  const name = String(b.name || '').trim();
  const emailAddr = String(b.email || '').trim().toLowerCase();
  if (!name || !isEmail(emailAddr)) throw new UserError('Name and valid email required');
  ownTicketType(req, b.ticketTypeId);
  const { order } = orders.createOrder({ event: e, items: [{ ticketTypeId: b.ticketTypeId, qty: b.qty || 1 }], buyer: { name, email: emailAddr }, provider: 'comp', comp: true });
  await orders.fulfil(order.ref, { baseUrl: brands.publicUrl(req.user.brand, req) });
  json(res, 201, { ref: order.ref });
});
route('POST', '/api/admin/orders/:id/resend', admin, async (req, res, { id }) => {
  const o = ownOrder(req, id);
  if (o.status !== 'paid') throw new UserError('Only paid orders can be re-sent');
  const b = await readJson(req);
  if (b.email) {
    if (!isEmail(b.email)) throw new UserError('Invalid email');
    q.run('UPDATE orders SET buyer_email = ? WHERE id = ?', b.email.trim().toLowerCase(), id);
  }
  const via = await orders.sendOrderEmail(o.id, brands.publicUrl(req.user.brand, req));
  json(res, 200, { ok: true, via });
});
route('POST', '/api/admin/orders/:id/cancel', admin, async (req, res, { id }) => {
  const o = ownOrder(req, id);
  if (!['paid', 'pending'].includes(o.status)) throw new UserError('Order cannot be cancelled');
  const b = await readJson(req);
  let refunded = false;
  if (b.refund && o.status === 'paid' && o.total > 0) {
    const p = payments.byName(o.provider);
    if (!p) throw new UserError('Refund not supported for this order');
    await p.refund(o);
    refunded = true;
  }
  tx(() => {
    q.run(`UPDATE orders SET status = ?, platform_fee = 0 WHERE id = ?`, refunded ? 'refunded' : 'cancelled', id);
    q.run(`UPDATE tickets SET status = 'cancelled' WHERE order_id = ?`, id);
  });
  json(res, 200, { ok: true, refunded });
});
route('POST', '/api/admin/tickets/:id/undo-checkin', admin, (req, res, { id }) => {
  q.run('UPDATE tickets SET checked_in_at = NULL, checked_in_by = NULL WHERE id = ? AND event_id IN (SELECT id FROM events WHERE brand_id = ?)', id, req.user.brandId);
  json(res, 200, { ok: true });
});
// Staff of this brand (platform masters are never listed to brand admins)
route('GET', '/api/admin/users', admin, (req, res) => json(res, 200,
  q.all('SELECT id, email, name, role, created_at createdAt FROM users WHERE brand_id = ? AND is_master = 0 ORDER BY id', req.user.brandId)
    .map((u) => ({ ...u, isMe: u.id === req.user.id }))));
route('POST', '/api/admin/users', admin, async (req, res) => {
  const b = await readJson(req);
  if (!isEmail(b.email)) throw new UserError('Valid email required');
  if (!['admin', 'scanner'].includes(b.role)) throw new UserError('Role must be admin or scanner');
  if (q.get('SELECT 1 FROM users WHERE email = ?', b.email.trim())) throw new UserError('A user with that email already exists');
  try { auth.createUser({ email: b.email, name: b.name, password: String(b.password || ''), role: b.role, brandId: req.user.brandId }); } catch (e) { throw new UserError(e.message); }
  json(res, 201, { ok: true });
});
route('DELETE', '/api/admin/users/:id', admin, (req, res, { id }) => {
  if (Number(id) === req.user.id) throw new UserError("You can't delete yourself");
  const r = q.run('DELETE FROM users WHERE id = ? AND brand_id = ? AND is_master = 0', id, req.user.brandId);
  if (!r.changes) throw new UserError('Not found', 404);
  json(res, 200, { ok: true });
});

// ================= SCANNER =================
route('GET', '/api/scan/events', staff, (req, res) => {
  const rows = q.all(`SELECT * FROM events WHERE brand_id = ? AND status != 'draft' AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at LIMIT 50`, req.user.brandId, new Date(Date.now() - 2 * 864e5).toISOString());
  json(res, 200, rows.map((e) => {
    const s = q.get(`SELECT COUNT(*) issued, SUM(checked_in_at IS NOT NULL) checked FROM tickets WHERE event_id = ? AND status='valid'`, e.id);
    return { id: e.id, title: e.title, startsAt: e.starts_at, venue: e.venue, issued: s.issued, checkedIn: s.checked || 0 };
  }));
});
route('POST', '/api/scan', staff, async (req, res) => {
  const b = await readJson(req);
  if (!b.eventId || !b.code) throw new UserError('eventId and code required');
  ownEvent(req, b.eventId);
  const r = orders.scan({ eventId: Number(b.eventId), input: b.code, user: req.user, commit: b.admit !== false });
  const s = q.get(`SELECT COUNT(*) issued, SUM(checked_in_at IS NOT NULL) checked FROM tickets WHERE event_id = ? AND status='valid'`, b.eventId);
  json(res, 200, { ...r, counts: { issued: s.issued, checkedIn: s.checked || 0 } });
});

// ================= MASTER PORTAL (platform owner only) =================
function brandStats(id) {
  const s = q.get(`SELECT
      (SELECT COUNT(*) FROM events WHERE brand_id = ?1) events,
      (SELECT COUNT(*) FROM events WHERE brand_id = ?1 AND status = 'published' AND COALESCE(ends_at, starts_at) >= ?2) live_events,
      (SELECT COUNT(*) FROM tickets t JOIN events e ON e.id = t.event_id WHERE e.brand_id = ?1 AND t.status = 'valid') tickets,
      (SELECT COALESCE(SUM(o.total),0) FROM orders o JOIN events e ON e.id = o.event_id WHERE e.brand_id = ?1 AND o.status = 'paid') revenue,
      (SELECT COALESCE(SUM(o.platform_fee),0) FROM orders o JOIN events e ON e.id = o.event_id WHERE e.brand_id = ?1 AND o.status = 'paid') fees,
      (SELECT COUNT(*) FROM orders o JOIN events e ON e.id = o.event_id WHERE e.brand_id = ?1 AND o.status = 'paid') orders,
      (SELECT MAX(o.paid_at) FROM orders o JOIN events e ON e.id = o.event_id WHERE e.brand_id = ?1 AND o.status = 'paid') last_order,
      (SELECT COUNT(*) FROM users WHERE brand_id = ?1 AND is_master = 0) staff`, id, new Date(Date.now() - 864e5).toISOString());
  return { events: s.events, liveEvents: s.live_events, tickets: s.tickets, revenue: s.revenue, fees: s.fees, orders: s.orders, lastOrder: s.last_order, staff: s.staff };
}
const masterBrand = (b, req) => ({
  id: b.id, slug: b.slug, name: b.name, color: b.color, logoUrl: b.logo_url, domain: b.domain || '', contactEmail: b.contact_email,
  notifyEmail: b.notify_email, currency: b.currency, feePercent: b.fee_percent, feeFixed: b.fee_fixed, status: b.status,
  isDefault: !!b.is_default, createdAt: b.created_at, url: brands.publicUrl(b, req), pathUrl: b.is_default ? brands.mainUrl(req) : `${brands.mainUrl(req)}/b/${b.slug}`,
});
function validateBrandInput(b, existing) {
  const out = {};
  if (!existing || b.name !== undefined) { if (!String(b.name || '').trim()) throw new UserError('Brand name is required'); out.name = String(b.name).trim().slice(0, 100); }
  if (!existing || b.slug !== undefined) {
    const slug = slugify(b.slug || b.name || '').slice(0, 40);
    if (!slug || ['master', 'admin', 'api', 'assets', 'uploads'].includes(slug)) throw new UserError('Please choose a different short name (URL)');
    if (q.get('SELECT 1 FROM brands WHERE slug = ? AND id != ?', slug, existing?.id ?? 0)) throw new UserError('That short name (URL) is already used by another brand');
    out.slug = slug;
  }
  if (b.color !== undefined) { if (!/^#[0-9a-f]{6}$/i.test(b.color)) throw new UserError('Colour must look like #4f46e5'); out.color = b.color; }
  if (b.domain !== undefined) {
    let d = String(b.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (d && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new UserError('Domain should look like tickets.example.com');
    if (d && q.get('SELECT 1 FROM brands WHERE domain = ? AND id != ?', d, existing?.id ?? 0)) throw new UserError('That domain is already used by another brand');
    const main = new URL(process.env.BASE_URL || 'http://localhost').hostname;
    if (d && d === main) throw new UserError('That is the main platform domain');
    out.domain = d || null;
  }
  for (const [k, col] of [['contactEmail', 'contact_email'], ['notifyEmail', 'notify_email']]) {
    if (b[k] !== undefined) { const v = String(b[k] || '').trim().toLowerCase(); if (v && !isEmail(v)) throw new UserError('Please enter valid email addresses'); out[col] = v; }
  }
  if (b.currency !== undefined) { if (!/^[A-Z]{3}$/.test(b.currency)) throw new UserError('Currency must be a 3-letter code'); out.currency = b.currency; }
  if (b.feePercent !== undefined) { const v = Number(b.feePercent); if (!(v >= 0 && v <= 50)) throw new UserError('Fee % must be between 0 and 50'); out.fee_percent = Math.round(v * 100) / 100; }
  if (b.feeFixed !== undefined) { const v = Math.round(Number(b.feeFixed) * 100); if (!(v >= 0)) throw new UserError('Fixed fee must be 0 or more'); out.fee_fixed = v; }
  if (b.status !== undefined) { if (!['active', 'suspended'].includes(b.status)) throw new UserError('Bad status'); out.status = b.status; }
  return out;
}

route('GET', '/api/master/overview', master, (req, res) => {
  const all = q.all('SELECT * FROM brands ORDER BY is_default DESC, name COLLATE NOCASE');
  const list = all.map((b) => ({ ...masterBrand(b, req), stats: brandStats(b.id) }));
  const totals = {};
  for (const b of list) {
    const t = (totals[b.currency] ||= { revenue: 0, fees: 0, tickets: 0, orders: 0 });
    t.revenue += b.stats.revenue; t.fees += b.stats.fees; t.tickets += b.stats.tickets; t.orders += b.stats.orders;
  }
  json(res, 200, { me: { email: req.user.email, actingBrandId: req.user.brandId }, brands: list, totals, activeBrands: list.filter((b) => b.status === 'active').length });
});
route('POST', '/api/master/brands', master, async (req, res) => {
  const b = await readJson(req);
  const f = validateBrandInput(b, null);
  const adminEmail = String(b.adminEmail || '').trim().toLowerCase();
  if (adminEmail) {
    if (!isEmail(adminEmail)) throw new UserError('Brand admin email is not valid');
    if (q.get('SELECT 1 FROM users WHERE email = ?', adminEmail)) throw new UserError('A user with that admin email already exists');
    if (String(b.adminPassword || '').length < 8) throw new UserError('Brand admin password must be at least 8 characters');
  }
  const id = tx(() => {
    const newId = q.run(`INSERT INTO brands (slug, name, color, domain, contact_email, notify_email, currency, fee_percent, fee_fixed, status) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      f.slug, f.name, f.color || '#4f46e5', f.domain ?? null, f.contact_email || '', f.notify_email || '', f.currency || 'GBP', f.fee_percent || 0, f.fee_fixed || 0, f.status || 'active').lastInsertRowid;
    if (adminEmail) auth.createUser({ email: adminEmail, name: String(b.adminName || '').trim(), password: String(b.adminPassword), role: 'admin', brandId: newId });
    return newId;
  });
  json(res, 201, { id, brand: masterBrand(brands.byId(id), req) });
});
route('GET', '/api/master/brands/:id', master, (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b) throw new UserError('Not found', 404);
  const staffList = q.all('SELECT id, email, name, role, created_at createdAt FROM users WHERE brand_id = ? AND is_master = 0 ORDER BY id', id);
  const events = q.all(`SELECT e.id, e.title, e.starts_at startsAt, e.status,
      (SELECT COUNT(*) FROM tickets t WHERE t.event_id = e.id AND t.status='valid') tickets,
      (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.event_id = e.id AND o.status='paid') revenue,
      (SELECT COALESCE(SUM(platform_fee),0) FROM orders o WHERE o.event_id = e.id AND o.status='paid') fees
    FROM events e WHERE e.brand_id = ? ORDER BY e.starts_at DESC LIMIT 200`, id);
  json(res, 200, { brand: masterBrand(b, req), stats: brandStats(b.id), staff: staffList, events });
});
route('PUT', '/api/master/brands/:id', master, async (req, res, { id }) => {
  const existing = brands.byId(id);
  if (!existing) throw new UserError('Not found', 404);
  const f = validateBrandInput(await readJson(req), existing);
  if (existing.is_default && f.status === 'suspended') throw new UserError("The main brand can't be suspended");
  update('brands', id, f);
  json(res, 200, { brand: masterBrand(brands.byId(id), req) });
});
route('DELETE', '/api/master/brands/:id', master, (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b) throw new UserError('Not found', 404);
  if (b.is_default) throw new UserError("The main brand can't be deleted");
  if (q.get('SELECT 1 FROM events WHERE brand_id = ? LIMIT 1', id)) throw new UserError('This brand has events — suspend it instead of deleting');
  tx(() => {
    q.run('DELETE FROM users WHERE brand_id = ? AND is_master = 0', id);
    q.run('UPDATE sessions SET acting_brand_id = NULL WHERE acting_brand_id = ?', id);
    q.run('DELETE FROM brands WHERE id = ?', id);
  });
  removeUpload(b.logo_url);
  json(res, 200, { ok: true });
});
route('POST', '/api/master/brands/:id/logo', master, async (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b) throw new UserError('Not found', 404);
  const url = await saveUpload(req, `logo-${b.id}`);
  q.run('UPDATE brands SET logo_url = ? WHERE id = ?', url, b.id);
  removeUpload(b.logo_url);
  json(res, 200, { logoUrl: url });
});
route('DELETE', '/api/master/brands/:id/logo', master, (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b) throw new UserError('Not found', 404);
  q.run(`UPDATE brands SET logo_url = '' WHERE id = ?`, b.id);
  removeUpload(b.logo_url);
  json(res, 200, { ok: true });
});
route('POST', '/api/master/brands/:id/users', master, async (req, res, { id }) => {
  if (!brands.byId(id)) throw new UserError('Not found', 404);
  const b = await readJson(req);
  if (!isEmail(b.email)) throw new UserError('Valid email required');
  if (q.get('SELECT 1 FROM users WHERE email = ?', b.email.trim())) throw new UserError('A user with that email already exists');
  try { auth.createUser({ email: b.email, name: b.name, password: String(b.password || ''), role: b.role === 'scanner' ? 'scanner' : 'admin', brandId: Number(id) }); } catch (e) { throw new UserError(e.message); }
  json(res, 201, { ok: true });
});
route('POST', '/api/master/users/:id/password', master, async (req, res, { id }) => {
  const b = await readJson(req);
  if (String(b.password || '').length < 8) throw new UserError('Password must be at least 8 characters');
  const r = q.run('UPDATE users SET password_hash = ? WHERE id = ? AND is_master = 0', auth.hashPassword(String(b.password)), id);
  if (!r.changes) throw new UserError('Not found', 404);
  q.run('DELETE FROM sessions WHERE user_id = ?', id);
  json(res, 200, { ok: true });
});
route('DELETE', '/api/master/users/:id', master, (req, res, { id }) => {
  const r = q.run('DELETE FROM users WHERE id = ? AND is_master = 0', id);
  if (!r.changes) throw new UserError('Not found', 404);
  json(res, 200, { ok: true });
});
route('GET', '/api/master/leads', master, (req, res) => json(res, 200, q.all('SELECT * FROM leads ORDER BY id DESC LIMIT 500')));
route('PUT', '/api/master/leads/:id', master, async (req, res, { id }) => {
  const b = await readJson(req);
  if (!['new', 'contacted', 'signed-up', 'not-interested'].includes(b.status)) throw new UserError('Bad status');
  q.run('UPDATE leads SET status = ? WHERE id = ?', b.status, id);
  json(res, 200, { ok: true });
});

// ---- Custom domain setup for a brand ----
route('GET', '/api/master/brands/:id/domain', master, async (req, res, { id }, url) => {
  const b = brands.byId(id);
  if (!b) throw new UserError('Not found', 404);
  const out = { domain: b.domain || '', hostingIp: domains.cfg().ip, website: domains.cfg().website, automation: domains.automationReady() };
  if (!b.domain) return json(res, 200, out);
  out.dnsRecord = domains.dnsInstructions(b.domain);
  if (url.searchParams.get('check') === '1') {
    const [dnsR, site] = await Promise.all([domains.checkDns(b.domain), domains.checkSite(b.domain, b.slug)]);
    out.dns = dnsR; out.site = site;
    if (out.automation) {
      try { out.connected = (await domains.listParked()).includes(b.domain); } catch (e) { out.connectError = e.message; }
    }
  }
  json(res, 200, out);
});
route('POST', '/api/master/brands/:id/domain/connect', master, async (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b || !b.domain) throw new UserError('Set a domain on the brand first');
  if (!domains.automationReady()) throw new UserError('One-click connect is not set up yet (needs a Hostinger API token). Ask your developer to add the domain in Hostinger.');
  const d = await domains.checkDns(b.domain);
  if (!d.pointsHere) throw new UserError(`DNS isn't pointing here yet: ${d.error || 'no A record'}. Hostinger needs the A record in place before the domain can be connected.`);
  try { await domains.park(b.domain); } catch (e) {
    if (!/already|exists|taken/i.test(e.message)) throw new UserError(e.message, 502);
  }
  json(res, 200, { ok: true });
});
route('POST', '/api/master/brands/:id/domain/disconnect', master, async (req, res, { id }) => {
  const b = brands.byId(id);
  if (!b || !b.domain) throw new UserError('This brand has no domain');
  if (!domains.automationReady()) throw new UserError('One-click connect is not set up (needs a Hostinger API token)');
  try { await domains.unpark(b.domain); } catch (e) { if (e.status !== 404) throw new UserError(e.message, 502); }
  json(res, 200, { ok: true });
});

// "Open admin": the master's session now works on this brand
route('POST', '/api/master/brands/:id/act', master, (req, res, { id }) => {
  if (!brands.byId(id)) throw new UserError('Not found', 404);
  q.run('UPDATE sessions SET acting_brand_id = ? WHERE id = ?', id, req.user.sid);
  json(res, 200, { ok: true, redirect: '/admin' });
});

// ================= SERVER =================
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    // Which brand is this request for? (custom domain, /b/<slug>, or the main brand)
    const r = brands.resolve(req, url.pathname);
    if (!r) return send(res, 404, url.pathname.includes('/api/') ? { error: 'Not found' } : '<h1>Not found</h1>');
    req.brand = r.brand; req.base = r.base; req.viaDomain = !!r.viaDomain;
    const pathname = r.pathname;

    if (req.method === 'GET' && pathname.startsWith('/assets/')) {
      const file = path.normalize(path.join(PUBLIC, pathname));
      if (!file.startsWith(path.join(PUBLIC, 'assets'))) return send(res, 404, 'Not found');
      return serveFile(res, file);
    }
    // The master portal only lives on the main platform address
    if ((pathname === '/master' || pathname.startsWith('/api/master/')) && (r.viaDomain || r.base)) return send(res, 404, '<h1>Not found</h1>');
    // Suspended brands: public pages are closed (staff/master endpoints still answer and enforce their own rules)
    const isPublic = !/^\/(api\/(admin|master|scan|me|login|logout)|login|admin|scan|master|assets|uploads)/.test(pathname);
    if (req.brand.status !== 'active' && isPublic && !pathname.startsWith('/api/webhooks/')) {
      return pathname.startsWith('/api/') ? json(res, 404, { error: 'This site is not available' })
        : send(res, 404, `<!doctype html><link rel=stylesheet href="/assets/style.css"><main class="container narrow"><div class="card" style="margin-top:40px"><h1>Not available</h1><p>This ticket site is currently unavailable.</p></div></main>`);
    }
    for (const rt of routes) {
      if (rt.method !== req.method) continue;
      const m = pathname.match(rt.re);
      if (!m) continue;
      const params = Object.fromEntries(rt.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      for (const h of rt.handlers) {
        await h(req, res, params, url);
        if (res.writableEnded || res.headersSent) break;
      }
      return;
    }
    send(res, 404, pathname.startsWith('/api/') ? { error: 'Not found' } : '<h1>Not found</h1>');
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.end();
    if (url.pathname.includes('/api/')) json(res, status, { error: status === 500 ? 'Something went wrong' : err.message });
    else send(res, status, `<!doctype html><link rel=stylesheet href="/assets/style.css"><main class="container narrow"><div class="card" style="margin-top:40px"><h1>${status === 404 ? 'Not found' : 'Error'}</h1><p>${escapeHtml(status === 500 ? 'Something went wrong' : err.message)}</p><a class="btn" href="${escapeHtml(req.base || '')}/">Home</a></div></main>`);
  }
});

if (!process.env.DBS_NO_LISTEN) {
  server.listen(PORT, () => console.log(`DBS Tickets running on http://localhost:${PORT} (payments: ${payments.active().name})`));
  setInterval(() => { try { orders.expireStale(); q.run('DELETE FROM sessions WHERE expires_at < ?', new Date().toISOString()); } catch (e) { console.error(e); } }, 5 * 60e3).unref();
}
module.exports = server;
