'use strict';
// DPayments adapter — placeholder.
// Implement the four methods below against the DPayments hosted-checkout API,
// then set PAYMENT_PROVIDER=dpayments in .env. Nothing else in the app needs to change.

const notReady = () => { throw new Error('DPayments adapter not implemented yet — see lib/payments/dpayments.js'); };

module.exports = {
  name: 'dpayments',
  configured: () => !!process.env.DPAYMENTS_API_KEY,

  // Create a hosted payment page for the order. Return { redirectUrl, providerRef }.
  // order: { ref, access_key, total (minor units), currency, buyer_email, buyer_name, expires_at }
  // Success URL to send the buyer back to: `${baseUrl}/order/${order.ref}?k=${order.access_key}`
  async createCheckout(/* { order, event, lines, baseUrl } */) { notReady(); },

  // Look up the payment by order.provider_ref. Return { status: 'paid'|'pending'|'expired', paymentRef }.
  async checkStatus(/* order */) { return { status: 'pending' }; },

  // Verify the webhook signature, return { type: 'paid'|'expired'|'ignored', orderRef, paymentRef }.
  parseWebhook(/* rawBody, headers */) { notReady(); },

  async refund(/* order */) { notReady(); },
};
