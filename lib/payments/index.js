'use strict';
const providers = {
  stripe: require('./stripe'),
  dpayments: require('./dpayments'),
  test: require('./test'),
};

function active() {
  const name = (process.env.PAYMENT_PROVIDER || (process.env.STRIPE_SECRET_KEY ? 'stripe' : 'test')).toLowerCase();
  const p = providers[name];
  if (!p) throw new Error(`Unknown PAYMENT_PROVIDER "${name}"`);
  return p;
}
const byName = (name) => providers[name];

module.exports = { active, byName };
