// Shared helpers for all pages
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYM = { GBP: '£', EUR: '€', USD: '$', LKR: 'Rs ', INR: '₹', AUD: 'A$' };
const money = (minor, cur = 'GBP') => (minor === 0 ? 'Free' : (SYM[cur] ?? cur + ' ') + (minor / 100).toFixed(2));
const amount = (minor, cur = 'GBP') => (SYM[cur] ?? cur + ' ') + (minor / 100).toFixed(2);
const fmtDate = (iso, opts) => (iso ? new Date(iso).toLocaleString('en-GB', opts || { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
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
async function loadBrand() {
  CONFIG = await api('/api/config');
  document.documentElement.style.setProperty('--brand', CONFIG.color);
  $$('[data-brand]').forEach((el) => { el.textContent = CONFIG.brand; });
  $$('[data-logo]').forEach((el) => {
    el.innerHTML = CONFIG.logo ? `<img src="${esc(CONFIG.logo)}" alt="">` : '<span class="dot"></span>';
  });
  if (!document.title.includes(CONFIG.brand)) document.title = document.title ? `${document.title} · ${CONFIG.brand}` : CONFIG.brand;
  return CONFIG;
}
