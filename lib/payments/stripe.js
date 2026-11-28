'use strict';
// Stripe Checkout via the REST API (no SDK needed).
const crypto = require('node:crypto');

const API = 'https://api.stripe.com/v1';

function form(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out.join('&');
}

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
    },
    body: body ? form(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Stripe: ${json.error?.message || res.status}`);
  return json;
}

module.exports = {
  name: 'stripe',
  configured: () => !!process.env.STRIPE_SECRET_KEY,

  async createCheckout({ order, event, lines, baseUrl }) {
    const items = {};
    lines.forEach((l, i) => {
      items[i] = {
        quantity: l.qty,
        price_data: {
          currency: order.currency.toLowerCase(),
          unit_amount: l.unit_price,
          product_data: { name: `${event.title} — ${l.name}` },
        },
      };
    });
    const session = await call('POST', '/checkout/sessions', {
      mode: 'payment',
      customer_email: order.buyer_email,
      client_reference_id: order.ref,
      success_url: `${baseUrl}/order/${order.ref}?k=${order.access_key}`,
      cancel_url: `${baseUrl}/e/${event.slug}?cancelled=1`,
      // Stripe requires >= 30 min; matches our seat hold
      expires_at: Math.floor(new Date(order.expires_at).getTime() / 1000),
      metadata: { order_ref: order.ref },
      payment_intent_data: { metadata: { order_ref: order.ref }, description: `Tickets ${order.ref}` },
      line_items: items,
    });
    return { redirectUrl: session.url, providerRef: session.id };
  },

  // Called when the buyer lands on the order page, in case the webhook is late.
  async checkStatus(order) {
    if (!order.provider_ref) return { status: 'pending' };
    const s = await call('GET', `/checkout/sessions/${encodeURIComponent(order.provider_ref)}`);
    if (s.payment_status === 'paid' || s.payment_status === 'no_payment_required') return { status: 'paid', paymentRef: s.payment_intent };
    if (s.status === 'expired') return { status: 'expired' };
    return { status: 'pending' };
  },

  // Verify signature and translate into { type, orderRef, paymentRef }
  parseWebhook(rawBody, headers) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET not set');
    const sig = String(headers['stripe-signature'] || '');
    const parts = Object.fromEntries(sig.split(',').map((p) => p.split('=')).filter((p) => p.length === 2 && p[0] === 't'));
    const v1s = sig.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
    const t = parts.t;
    if (!t || !v1s.length) throw new Error('Bad signature header');
    if (Math.abs(Date.now() / 1000 - Number(t)) > 300) throw new Error('Signature timestamp too old');
    const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
    const ok = v1s.some((v) => v.length === expected.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(expected)));
    if (!ok) throw new Error('Signature mismatch');
    const evt = JSON.parse(rawBody);
    const obj = evt.data?.object || {};
    const orderRef = obj.metadata?.order_ref || obj.client_reference_id;
    if (evt.type === 'checkout.session.completed' || evt.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status === 'paid' || obj.payment_status === 'no_payment_required') return { type: 'paid', orderRef, paymentRef: obj.payment_intent };
      return { type: 'ignored' };
    }
    if (evt.type === 'checkout.session.expired' || evt.type === 'checkout.session.async_payment_failed') return { type: 'expired', orderRef };
    return { type: 'ignored' };
  },

  async refund(order) {
    if (!order.payment_ref) throw new Error('No payment reference stored for this order');
    await call('POST', '/refunds', { payment_intent: order.payment_ref, metadata: { order_ref: order.ref } });
  },
};
