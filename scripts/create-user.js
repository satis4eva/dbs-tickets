'use strict';
// Usage: node scripts/create-user.js <email> <password> [admin|scanner] [name]
const path = require('node:path');
require('../lib/util').loadEnv(path.join(__dirname, '..', '.env'));
const { createUser } = require('../lib/auth');
const [email, password, role = 'admin', name = ''] = process.argv.slice(2);
if (!email || !password) { console.log('Usage: node scripts/create-user.js <email> <password> [admin|scanner] [name]'); process.exit(1); }
try { createUser({ email, password, role, name }); console.log(`Created ${role} ${email}`); }
catch (e) { console.error('Error:', e.message); process.exit(1); }
