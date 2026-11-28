// Shared helpers for all pages
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYM = { GBP: '£', EUR: '€', USD: '$', LKR: 'Rs ', INR: '₹', AUD: 'A$' };
const money = (minor, cur = 'GBP') => (minor === 0 ? 'Free' : (SYM[cur] ?? cur + ' ') + (minor / 100).toFixed(2));
const amount = (minor, cur = 'GBP') => (SYM[cur] ?? cur + ' ') + (minor / 100).toFixed(2);
const fmtDate = (iso, opts) => (iso ? new Date(iso).toLocaleString('en-GB', opts || { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

// Brand sites can live under /b/<slug>; every link and API call keeps that prefix.
const BASE = (location.pathname.match(/^\/b\/[a-z0-9-]+/) || [''])[0];
const url = (p) => BASE + p;
const PATH = location.pathname.slice(BASE.length) || '/';
// Rewrite static links marked data-href="/..." to include the prefix
document.addEventListener('DOMContentLoaded', () => $$('a[data-href]').forEach((a) => { a.href = url(a.dataset.href); }));

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(url(path), {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) { const e = new Error(data?.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}

let CONFIG = null;
function applyBrand(b) {
  document.documentElement.style.setProperty('--brand', b.color);
  $$('[data-brand]').forEach((el) => { el.textContent = b.name; });
  $$('[data-logo]').forEach((el) => {
    el.innerHTML = b.logo ? `<img src="${esc(b.logo)}" alt="">` : '<span class="dot"></span>';
  });
  const home = b.isDefault && !BASE ? '/events' : '/';
  $$('a[data-href]').forEach((a) => { a.href = url(a.dataset.href === '/' ? home : a.dataset.href); });
}
async function loadBrand() {
  CONFIG = await api('/api/config');
  applyBrand(CONFIG);
  if (!document.title.includes(CONFIG.brand)) document.title = document.title ? `${document.title} · ${CONFIG.brand}` : CONFIG.brand;
  return CONFIG;
}
