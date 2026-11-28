'use strict';
// Custom domains for brands: DNS check, Hostinger "parked domain" connection, and live-site check.
// Env: HOSTING_IP (server IP domains must point to), HOSTINGER_API_TOKEN (optional, enables one-click connect),
//      HOSTINGER_USERNAME (hosting account, e.g. u594118951), HOSTINGER_WEBSITE (e.g. tickets.dbsgroup.io)
const dns = require('node:dns').promises;

const cfg = () => ({
  ip: process.env.HOSTING_IP || '',
  token: process.env.HOSTINGER_API_TOKEN || '',
  username: process.env.HOSTINGER_USERNAME || '',
  website: process.env.HOSTINGER_WEBSITE || (process.env.BASE_URL ? new URL(process.env.BASE_URL).hostname : ''),
});
const automationReady = () => { const c = cfg(); return !!(c.token && c.username && c.website); };

// What the brand's DNS provider needs: an A record for the domain (and www if it's a bare domain)
function dnsInstructions(domain) {
  const c = cfg();
  const parts = domain.split('.');
  // registrable part: example.com, or example.co.uk / example.com.au style
  const twoLevelTld = parts.length >= 3 && /^(co|com|org|net|ac|gov|ltd|plc)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2;
  const rootLen = twoLevelTld ? 3 : 2;
  const host = parts.slice(0, Math.max(0, parts.length - rootLen)).join('.');
  return { type: 'A', host: host || '@', value: c.ip, root: parts.slice(-rootLen).join('.'), isApex: !host };
}

async function checkDns(domain) {
  const r = new dns.Resolver({ timeout: 4000, tries: 2 });
  r.setServers(['1.1.1.1', '8.8.8.8']);
  const out = { a: [], cname: [], pointsHere: false, error: null };
  try { out.cname = await r.resolveCname(domain); } catch { /* no CNAME is normal */ }
  try { out.a = await r.resolve4(domain); } catch (e) { out.error = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'No A record found yet' : `DNS lookup failed (${e.code || e.message})`; }
  const ip = cfg().ip;
  out.pointsHere = !!ip && out.a.includes(ip);
  if (!out.error && out.a.length && !out.pointsHere) out.error = `Points to ${out.a.join(', ')} instead of ${ip}`;
  return out;
}

async function hostinger(method, path, body) {
  const c = cfg();
  const res = await fetch(`https://developers.hostinger.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${c.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!res.ok) {
    const msg = data?.message || data?.error || (data?.errors && JSON.stringify(data.errors)) || `HTTP ${res.status}`;
    throw Object.assign(new Error(`Hostinger: ${msg}`), { status: res.status });
  }
  return data;
}
const parkedPath = () => { const c = cfg(); return `/api/hosting/v1/accounts/${encodeURIComponent(c.username)}/websites/${encodeURIComponent(c.website)}/parked-domains`; };

async function listParked() {
  const data = await hostinger('GET', parkedPath());
  const items = Array.isArray(data) ? data : data.data || data.parked_domains || [];
  return items.map((d) => String(d.domain || d.parked_domain || d.name || d).toLowerCase());
}
const park = (domain) => hostinger('POST', parkedPath(), { parked_domain: domain });
const unpark = (domain) => hostinger('DELETE', `${parkedPath()}/${encodeURIComponent(domain)}`);

// Does https://<domain> reach this platform and show the right brand?
async function checkSite(domain, slug) {
  for (const proto of ['https', 'http']) {
    try {
      const res = await fetch(`${proto}://${domain}/api/config?check=${Date.now()}`, { signal: AbortSignal.timeout(8000), redirect: 'follow' });
      const data = await res.json().catch(() => null);
      if (data && data.slug) return { reachable: true, https: proto === 'https', brandOk: data.slug === slug, servedBrand: data.slug };
      if (proto === 'http') return { reachable: true, https: false, brandOk: false, error: `Responded with HTTP ${res.status} but not from this platform` };
    } catch (e) {
      if (proto === 'http') return { reachable: false, https: false, brandOk: false, error: e.name === 'TimeoutError' ? 'No response (timed out)' : 'Not reachable yet' };
    }
  }
  return { reachable: false, https: false, brandOk: false };
}

module.exports = { cfg, automationReady, dnsInstructions, checkDns, listParked, park, unpark, checkSite };
