'use strict';
const { q, tx } = require('./db');
const { randomCode, randomToken } = require('./util');
const email = require('./email');

const HOLD_MINUTES = Number(process.env.HOLD_MINUTES || 31); // Stripe needs >= 30

const nowIso = () => new Date().toISOString();

function expireStale() {
  q.run(`UPDATE orders SET status='expired' WHERE status='pending' AND expires_at <= ?`, nowIso());
}

// Tickets sold or currently held, per ticket type
function soldCount(ticketTypeId) {
  return q.get(`SELECT COALESCE(SUM(oi.qty),0) n FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE oi.ticket_type_id = ? AND (o.status = 'paid' OR (o.status = 'pending' AND o.expires_at > ?))`, ticketTypeId, nowIso()).n;
}

function ticketTypesWithAvailability(eventId, { includeInactive = false } = {}) {
  const rows = q.all(`SELECT * FROM ticket_types WHERE event_id = ? ${includeInactive ? '' : 'AND active = 1'} ORDER BY sort, id`, eventId);
  const now = nowIso();
  return rows.map((t) => {
    const sold = soldCount(t.id);
    const remaining = Math.max(0, t.capacity - sold);
    let state = 'on_sale';
    if (t.sales_start && now < t.sales_start) state = 'not_started';
    else if (t.sales_end && now > t.sales_end) state = 'ended';
    else if (remaining === 0) state = 'sold_out';
    return { ...t, sold, remaining, state };
  });
}

function uniqueRef() {
  for (;;) {
    const ref = 'T' + randomCode(7);
    if (!q.get('SELECT 1 FROM orders WHERE ref = ?', ref)) return ref;
  }
}
function uniqueTicketCode() {
  for (;;) {
    const code = randomCode(8);
    if (!q.get('SELECT 1 FROM tickets WHERE code = ?', code)) return code;
  }
}

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

// Reserve tickets and create a pending order (atomic; prevents overselling)
function createOrder({ event, items, buyer, provider, comp = false }) {
  expireStale();
  return tx(() => {
    const types = ticketTypesWithAvailability(event.id, { includeInactive: comp });
    const lines = [];
    let total = 0, count = 0;
    for (const it of items) {
      const qty = Math.floor(Number(it.qty));
      if (!qty || qty < 1) continue;
      const tt = types.find((t) => t.id === Number(it.ticketTypeId));
      if (!tt) throw new UserError('Ticket type not found');
      if (!comp) {
        if (tt.state === 'not_started') throw new UserError(`${tt.name} is not on sale yet`);
        if (tt.state === 'ended') throw new UserError(`${tt.name} sales have ended`);
        if (qty > tt.max_per_order) throw new UserError(`Maximum ${tt.max_per_order} × ${tt.name} per order`);
      }
      if (qty > tt.remaining) throw new UserError(tt.remaining ? `Only ${tt.remaining} × ${tt.name} left` : `${tt.name} is sold out`, 409);
      const unit = comp ? 0 : tt.price;
      lines.push({ ticket_type_id: tt.id, name: tt.name, qty, unit_price: unit });
      total += unit * qty; count += qty;
    }
    if (!count) throw new UserError('Please choose at least one ticket');
    if (count > 50) throw new UserError('Too many tickets in one order');
    const ref = uniqueRef();
    const accessKey = randomToken(12);
    const expires = new Date(Date.now() + HOLD_MINUTES * 60e3).toISOString();
    const isFree = total === 0;
    const id = q.run(`INSERT INTO orders (ref, access_key, event_id, buyer_name, buyer_email, buyer_phone, total, currency, status, provider, is_comp, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, ref, accessKey, event.id, buyer.name, buyer.email, buyer.phone || '', total, event.currency,
      'pending', isFree ? (comp ? 'comp' : 'free') : provider, comp ? 1 : 0, expires).lastInsertRowid;
    for (const l of lines) q.run('INSERT INTO order_items (order_id, ticket_type_id, qty, unit_price) VALUES (?,?,?,?)', id, l.ticket_type_id, l.qty, l.unit_price);
    return { order: q.get('SELECT * FROM orders WHERE id = ?', id), lines, isFree };
  });
}

function orderTickets(orderId) {
  return q.all(`SELECT t.*, tt.name type_name FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id WHERE t.order_id = ? ORDER BY t.id`, orderId);
}

// Mark paid and issue tickets (idempotent). Sends email after commit.
async function fulfil(orderRef, { paymentRef = null, baseUrl } = {}) {
  const issued = tx(() => {
    const order = q.get('SELECT * FROM orders WHERE ref = ?', orderRef);
    if (!order) throw new Error(`Order ${orderRef} not found`);
    if (order.status === 'paid') return null;
    if (order.status === 'cancelled' || order.status === 'refunded') return null;
    // 'pending' or 'expired' (payment arrived just after the hold lapsed — honour it)
    const items = q.all('SELECT * FROM order_items WHERE order_id = ?', order.id);
    // Platform fee for the brand: % of the order total + fixed amount per paid ticket
    const brand = q.get('SELECT b.* FROM brands b JOIN events e ON e.brand_id = b.id WHERE e.id = ?', order.event_id);
    let fee = 0;
    if (brand && order.total > 0) {
      const paidTickets = items.filter((it) => it.unit_price > 0).reduce((a, it) => a + it.qty, 0);
      fee = Math.min(order.total, Math.round(order.total * (brand.fee_percent || 0) / 100) + (brand.fee_fixed || 0) * paidTickets);
    }
    q.run(`UPDATE orders SET status='paid', paid_at=?, payment_ref=COALESCE(?, payment_ref), platform_fee=? WHERE id=?`, nowIso(), paymentRef, fee, order.id);
    for (const it of items) {
      for (let i = 0; i < it.qty; i++) {
        q.run(`INSERT INTO tickets (order_id, event_id, ticket_type_id, token, code, holder_name) VALUES (?,?,?,?,?,?)`,
          order.id, order.event_id, it.ticket_type_id, randomToken(18), uniqueTicketCode(), order.buyer_name);
      }
    }
    return order.id;
  });
  if (issued) {
    await sendOrderEmail(issued, baseUrl).catch((e) => console.error('[email] ticket email failed:', e.message));
    await sendOrderNotice(issued, baseUrl).catch((e) => console.error('[email] organiser notice failed:', e.message));
  }
  return issued;
}

async function sendOrderEmail(orderId, baseUrl) {
  const order = q.get('SELECT * FROM orders WHERE id = ?', orderId);
  const event = q.get('SELECT * FROM events WHERE id = ?', order.event_id);
  const brand = q.get('SELECT * FROM brands WHERE id = ?', event.brand_id);
  const tickets = orderTickets(orderId).filter((t) => t.status === 'valid');
  if (!tickets.length) throw new UserError('No valid tickets on this order');
  const via = await email.sendTickets({ order, event, brand, tickets, baseUrl });
  q.run('UPDATE orders SET email_sent_at = ? WHERE id = ?', nowIso(), orderId);
  return via;
}

function sendOrderNotice(orderId, baseUrl) {
  const order = q.get('SELECT * FROM orders WHERE id = ?', orderId);
  const event = q.get('SELECT * FROM events WHERE id = ?', order.event_id);
  const brand = q.get('SELECT * FROM brands WHERE id = ?', event.brand_id);
  const tickets = orderTickets(orderId);
  return email.sendOrderNotice({ order, event, brand, tickets, baseUrl });
}

function markExpired(orderRef) {
  q.run(`UPDATE orders SET status='expired' WHERE ref = ? AND status = 'pending'`, orderRef);
}

// ---------- check-in ----------
// Accepts a full ticket URL, the raw token, or the 8-char printed code.
function findTicket(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const m = s.match(/\/t\/([A-Za-z0-9_-]{10,})/);
  const token = m ? m[1] : s;
  return q.get(`SELECT t.*, tt.name type_name, o.buyer_name, o.buyer_email, o.ref order_ref, u.name checked_in_by_name, u.email checked_in_by_email
      FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id
      LEFT JOIN users u ON u.id = t.checked_in_by
      WHERE t.token = ? OR t.code = ?`, token, s.toUpperCase().replace(/[\s-]/g, ''));
}

function describe(t) {
  return t && {
    id: t.id, code: t.code, type: t.type_name, holder: t.holder_name || t.buyer_name, email: t.buyer_email,
    order: t.order_ref, checkedInAt: t.checked_in_at, checkedInBy: t.checked_in_by_name || t.checked_in_by_email || null,
  };
}

function scan({ eventId, input, user, commit }) {
  const log = (result, ticketId = null) =>
    q.run('INSERT INTO scan_log (event_id, ticket_id, user_id, input, result) VALUES (?,?,?,?,?)', eventId, ticketId, user.id, String(input).slice(0, 200), result);
  return tx(() => {
    const t = findTicket(input);
    if (!t) { log('not_found'); return { result: 'not_found', message: 'Ticket not found' }; }
    if (t.event_id !== Number(eventId)) {
      const ev = q.get('SELECT title, brand_id FROM events WHERE id = ?', t.event_id);
      if (ev.brand_id !== user.brandId) { log('not_found'); return { result: 'not_found', message: 'Ticket not found' }; }
      log('wrong_event', t.id);
      return { result: 'wrong_event', message: `This ticket is for a different event: ${ev?.title || ''}`, ticket: describe(t) };
    }
    if (t.status !== 'valid') { log('cancelled', t.id); return { result: 'cancelled', message: 'This ticket has been cancelled', ticket: describe(t) }; }
    if (t.checked_in_at) { log('already_used', t.id); return { result: 'already_used', message: 'Already checked in', ticket: describe(t) }; }
    if (!commit) return { result: 'valid', message: 'Valid ticket — not yet admitted', ticket: describe(t) };
    const r = q.run('UPDATE tickets SET checked_in_at = ?, checked_in_by = ? WHERE id = ? AND checked_in_at IS NULL', nowIso(), user.id, t.id);
    if (!r.changes) { log('already_used', t.id); return { result: 'already_used', message: 'Already checked in', ticket: describe(findTicket(t.token)) }; }
    log('admitted', t.id);
    return { result: 'admitted', message: 'Admitted', ticket: describe(findTicket(t.token)) };
  });
}

module.exports = { createOrder, fulfil, sendOrderEmail, markExpired, ticketTypesWithAvailability, orderTickets, expireStale, scan, findTicket, UserError, HOLD_MINUTES };
