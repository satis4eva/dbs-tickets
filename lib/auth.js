'use strict';
const crypto = require('node:crypto');
const { q } = require('./db');

const SESSION_DAYS = 14;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [, saltHex, hashHex] = String(stored).split('$');
  if (!saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

function createUser({ email, name, password, role, brandId = null, isMaster = false }) {
  if (!password || password.length < 8) throw new Error('Password must be at least 8 characters');
  if (!['admin', 'scanner'].includes(role)) throw new Error('Role must be admin or scanner');
  if (!brandId) brandId = q.get('SELECT id FROM brands WHERE is_default = 1')?.id ?? null;
  return q.run('INSERT INTO users (email, name, password_hash, role, brand_id, is_master) VALUES (?,?,?,?,?,?)',
    email.trim(), name || '', hashPassword(password), role, brandId, isMaster ? 1 : 0).lastInsertRowid;
}

function createSession(userId) {
  const id = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  q.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)', id, userId, expires);
  return { id, expires };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getUser(req) {
  const sid = parseCookies(req.headers.cookie).sid;
  if (!sid) return null;
  const row = q.get(`SELECT u.id, u.email, u.name, u.role, u.brand_id, u.is_master, s.expires_at, s.acting_brand_id
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`, sid);
  if (!row) return null;
  if (row.expires_at < new Date().toISOString()) { q.run('DELETE FROM sessions WHERE id = ?', sid); return null; }
  const isMaster = !!row.is_master;
  // The brand this session works on: masters can switch ("act as") any brand; everyone else is fixed to their own.
  const brandId = isMaster ? (row.acting_brand_id || row.brand_id) : row.brand_id;
  const brand = brandId ? q.get('SELECT * FROM brands WHERE id = ?', brandId) : null;
  // A suspended brand locks out its own staff (masters can still get in to fix things)
  if (!isMaster && (!brand || brand.status !== 'active')) return null;
  return { id: row.id, email: row.email, name: row.name, role: isMaster ? 'admin' : row.role, isMaster, brandId, brand, sid };
}

function sessionCookie(id, expires, secure) {
  return `sid=${id}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(expires).toUTCString()}${secure ? '; Secure' : ''}`;
}

// Simple in-memory login throttle: 10 attempts / 15 min per IP
const attempts = new Map();
function throttle(ip) {
  const now = Date.now();
  const a = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60e3);
  a.push(now);
  attempts.set(ip, a);
  return a.length > 10;
}

function bootstrapAdmin() {
  const count = q.get('SELECT COUNT(*) n FROM users').n;
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (count === 0 && ADMIN_EMAIL && ADMIN_PASSWORD) {
    createUser({ email: ADMIN_EMAIL, name: 'Admin', password: ADMIN_PASSWORD, role: 'admin', isMaster: true });
    console.log(`Created master admin ${ADMIN_EMAIL}`);
  } else if (ADMIN_EMAIL && ADMIN_PASSWORD && process.env.ADMIN_RESET_PASSWORD === '1') {
    // Recovery: set ADMIN_RESET_PASSWORD=1 to (re)create this admin with ADMIN_PASSWORD, then remove the flag
    const existing = q.get('SELECT id FROM users WHERE email = ?', ADMIN_EMAIL);
    if (existing) q.run(`UPDATE users SET password_hash = ?, role = 'admin', is_master = 1 WHERE id = ?`, hashPassword(ADMIN_PASSWORD), existing.id);
    else createUser({ email: ADMIN_EMAIL, name: 'Admin', password: ADMIN_PASSWORD, role: 'admin', isMaster: true });
    console.log(`Admin password reset for ${ADMIN_EMAIL} — remove ADMIN_RESET_PASSWORD now`);
  } else if (count === 0) {
    console.warn('No users yet. Set ADMIN_EMAIL and ADMIN_PASSWORD in .env, or run: node scripts/create-user.js <email> <password> admin');
  }
}

module.exports = { hashPassword, verifyPassword, createUser, createSession, getUser, sessionCookie, throttle, bootstrapAdmin, parseCookies };
