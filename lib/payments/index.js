'use strict';
const providers = {
  stripe: require('./stripe'),
  dpayments: require('./dpayments'),
  test: require('./test'),
};

// Used in production when no real provider is configured yet: free tickets still work,
// paid checkout is refused with a clear message.
const none = {
  name: 'none',
  configured: () => false,
  async createCheckout() { throw Object.assign(new Error('Online payments are not switched on yet'), { notConfigured: true }); },
  async checkStatus() { return { status: 'pending' }; },
  parseWebhook() { return { type: 'ignored' }; },
  async refund() { throw new Error('No payment provider configured'); },
};

function active() {
  const name = (process.env.PAYMENT_PROVIDER || (process.env.STRIPE_SECRET_KEY ? 'stripe' : 'test')).toLowerCase();
  const p = providers[name];
  if (!p) throw new Error(`Unknown PAYMENT_PROVIDER "${name}"`);
  if (process.env.NODE_ENV === 'production' && (p.name === 'test' || !p.configured())) return none;
  return p;
}
const byName = (name) => providers[name];

module.exports = { active, byName };
