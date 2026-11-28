'use strict';
// Test provider: simulates a payment page so the full flow can be tried without real keys.
// Never enable in production (the server refuses when NODE_ENV=production).
module.exports = {
  name: 'test',
  configured: () => process.env.NODE_ENV !== 'production',
  async createCheckout({ order, baseUrl }) {
    return { redirectUrl: `${baseUrl}/pay/test/${order.ref}?k=${order.access_key}`, providerRef: 'test_' + order.ref };
  },
  async checkStatus() { return { status: 'pending' }; },
  parseWebhook() { return { type: 'ignored' }; },
  async refund() { /* nothing to do */ },
};
