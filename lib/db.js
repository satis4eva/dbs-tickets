'use strict';
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { ensureDir } = require('./util');

const DATA_DIR = ensureDir(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const db = new DatabaseSync(path.join(DATA_DIR, 'tickets.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','scanner')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  venue TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  image_url TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'GBP',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','closed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS ticket_types (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0,
  capacity INTEGER NOT NULL DEFAULT 100,
  max_per_order INTEGER NOT NULL DEFAULT 10,
  sales_start TEXT,
  sales_end TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  access_key TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES events(id),
  buyer_name TEXT NOT NULL,
  buyer_email TEXT NOT NULL,
  buyer_phone TEXT NOT NULL DEFAULT '',
  total INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','cancelled','refunded','expired')),
  provider TEXT NOT NULL,
  provider_ref TEXT,
  payment_ref TEXT,
  is_comp INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  paid_at TEXT,
  email_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_event ON orders(event_id, status);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id),
  qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_tt ON order_items(ticket_type_id);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id),
  ticket_type_id INTEGER NOT NULL REFERENCES ticket_types(id),
  token TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL UNIQUE,
  holder_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','cancelled')),
  checked_in_at TEXT,
  checked_in_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id);
CREATE TABLE IF NOT EXISTS scan_log (
  id INTEGER PRIMARY KEY,
  event_id INTEGER,
  ticket_id INTEGER,
  user_id INTEGER,
  input TEXT,
  result TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

// ---------- Multi-brand migration (safe to run on every start) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#4f46e5',
  logo_url TEXT NOT NULL DEFAULT '',
  domain TEXT UNIQUE COLLATE NOCASE,
  contact_email TEXT NOT NULL DEFAULT '',
  notify_email TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'GBP',
  fee_percent REAL NOT NULL DEFAULT 0,
  fee_fixed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);
const hasCol = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
const addCol = (table, col, def) => { if (!hasCol(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
addCol('events', 'brand_id', 'INTEGER REFERENCES brands(id)');
addCol('users', 'brand_id', 'INTEGER REFERENCES brands(id)');
addCol('users', 'is_master', 'INTEGER NOT NULL DEFAULT 0');
addCol('sessions', 'acting_brand_id', 'INTEGER');
addCol('orders', 'platform_fee', 'INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_brand ON events(brand_id)');

// Default brand = whatever this site was before (env branding); existing data moves into it.
if (!db.prepare('SELECT 1 FROM brands WHERE is_default = 1').get()) {
  const id = db.prepare(`INSERT INTO brands (slug, name, color, logo_url, contact_email, notify_email, currency, is_default) VALUES (?,?,?,?,?,?,?,1)`).run(
    process.env.DEFAULT_BRAND_SLUG || 'dbs', process.env.BRAND_NAME || 'DBS Tickets', process.env.BRAND_COLOR || '#4f46e5',
    process.env.BRAND_LOGO_URL || '', process.env.EMAIL_REPLY_TO || '', process.env.ORDER_NOTIFY_EMAIL || '', process.env.CURRENCY || 'GBP').lastInsertRowid;
  db.prepare('UPDATE events SET brand_id = ? WHERE brand_id IS NULL').run(id);
  db.prepare('UPDATE users SET brand_id = ? WHERE brand_id IS NULL').run(id);
  // Existing admins of the original single-brand site become platform masters
  db.prepare(`UPDATE users SET is_master = 1 WHERE role = 'admin'`).run();
}

// Enquiries from the promotion page
db.exec(`CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', organisation TEXT NOT NULL DEFAULT '',
  events_per_year TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);

// Run fn inside a write transaction (BEGIN IMMEDIATE avoids overselling under concurrency)
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const q = {
  get: (sql, ...p) => db.prepare(sql).get(...p),
  all: (sql, ...p) => db.prepare(sql).all(...p),
  run: (sql, ...p) => db.prepare(sql).run(...p),
};

module.exports = { db, q, tx, DATA_DIR };
