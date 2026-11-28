'use strict';
// Brand lookup and URLs. A request belongs to a brand by:
//   1. its Host matching a brand's custom domain, or
//   2. a /b/<slug> path prefix, or
//   3. the default brand (the main site).
const { q } = require('./db');

const getDefault = () => q.get('SELECT * FROM brands WHERE is_default = 1');
const byId = (id) => (id ? q.get('SELECT * FROM brands WHERE id = ?', id) : null);
const bySlug = (slug) => q.get('SELECT * FROM brands WHERE slug = ?', slug);
const byDomain = (host) => (host ? q.get('SELECT * FROM brands WHERE domain = ?', host) : null);

function mainUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req?.headers['x-forwarded-proto'] || (req?.socket?.encrypted ? 'https' : 'http');
  return `${proto}://${req?.headers['x-forwarded-host'] || req?.headers.host || 'localhost'}`;
}

// Public address of a brand's site (used in QR codes, emails and payment return links)
function publicUrl(brand, req) {
  if (brand.domain) return `https://${brand.domain}`;
  if (brand.is_default) return mainUrl(req);
  return `${mainUrl(req)}/b/${brand.slug}`;
}

// Resolve the brand for a request and strip any /b/<slug> prefix from the path.
// Returns { brand, base, pathname } or null when /b/<slug> doesn't exist.
function resolve(req, pathname) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
  const byHost = byDomain(host);
  if (byHost) return { brand: byHost, base: '', pathname, viaDomain: true };
  const m = pathname.match(/^\/b\/([a-z0-9-]+)(\/.*)?$/);
  if (m) {
    const b = bySlug(m[1]);
    if (!b) return null;
    return { brand: b, base: `/b/${b.slug}`, pathname: m[2] || '/' };
  }
  return { brand: getDefault(), base: '', pathname };
}

function publicBrand(b) {
  return { id: b.id, slug: b.slug, name: b.name, color: b.color, logo: b.logo_url, currency: b.currency, contactEmail: b.contact_email };
}

module.exports = { getDefault, byId, bySlug, byDomain, publicUrl, mainUrl, resolve, publicBrand };
