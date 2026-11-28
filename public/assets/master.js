/* Master portal: manage brands on the ticketing platform */
const view = () => $('#view');
const flash = (msg, kind = 'ok') => { const el = document.createElement('div'); el.className = `alert ${kind}`; el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99;max-width:380px'; el.textContent = msg; document.body.append(el); setTimeout(() => el.remove(), 4000); };
const formData = (form) => Object.fromEntries(new FormData(form).entries());
const badge = (s) => `<span class="badge ${{ active: 'ok', suspended: 'bad', published: 'ok', draft: '', closed: 'warn' }[s] ?? ''}">${esc(s)}</span>`;
const genPassword = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; const r = crypto.getRandomValues(new Uint8Array(14)); return [...r].map((x) => a[x % a.length]).join(''); };
const feeLabel = (b) => [b.feePercent ? `${b.feePercent}%` : '', b.feeFixed ? `${amount(b.feeFixed, b.currency)}/ticket` : ''].filter(Boolean).join(' + ') || 'No fee';
const brandLogo = (b) => (b.logoUrl ? `<img class="brand-logo" src="${esc(b.logoUrl)}" alt="">` : `<span class="brand-logo" style="display:inline-block;background:${esc(b.color)}"></span>`);

function modal(html, onMount) {
  $('#modal').innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
  const bg = $('#modal .modal-bg');
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) closeModal(); });
  onMount?.($('#modal .modal'));
}
const closeModal = () => { $('#modal').innerHTML = ''; };

async function guard(fn) {
  try { await fn(); } catch (e) {
    if (e.status === 401) { location.href = '/login?next=/master'; return; }
    if (e.status === 403) { view().innerHTML = '<div class="card"><h2>Not allowed</h2><p class="muted">The master portal is only for the platform owner.</p></div>'; return; }
    flash(e.message, 'error');
  }
}

async function uploadImage(path, file) {
  const { blob } = await resizeImage(file, 600);
  const res = await fetch(path, { method: 'POST', body: blob, headers: { 'Content-Type': 'image/png' }, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return data;
}
async function resizeImage(file, maxW) {
  const u = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Please choose a JPG, PNG or WebP image')); i.src = u; });
    const scale = Math.min(1, maxW / img.naturalWidth);
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/png')); // PNG keeps logo transparency
    return { blob };
  } finally { URL.revokeObjectURL(u); }
}

// ---------- Brands overview ----------
async function homeView() {
  const d = await api('/api/master/overview');
  const curr = Object.keys(d.totals);
  view().innerHTML = `
    <div class="flex"><h1 style="margin:0">Brands</h1><span class="spacer"></span><button class="btn primary" id="newBrand">+ Add brand</button></div>
    <p class="muted">Each brand has its own ticket site, admins, events and door scanners. Brands never see each other.</p>
    <div class="stats">
      <div class="stat"><div class="v">${d.activeBrands}<span class="muted" style="font-size:1rem"> / ${d.brands.length}</span></div><div class="l">Active brands</div></div>
      ${curr.map((c) => `
      <div class="stat"><div class="v">${amount(d.totals[c].revenue, c)}</div><div class="l">Ticket sales (${c}) · ${d.totals[c].orders} orders</div></div>
      <div class="stat"><div class="v" style="color:var(--ok)">${amount(d.totals[c].fees, c)}</div><div class="l">Platform fees earned (${c})</div></div>`).join('')}
      <div class="stat"><div class="v">${d.brands.reduce((a, b) => a + b.stats.tickets, 0)}</div><div class="l">Tickets issued (all brands)</div></div>
    </div>
    <div class="table-wrap"><table class="data"><thead><tr><th>Brand</th><th>Status</th><th>Events</th><th>Tickets</th><th>Sales</th><th>Fee</th><th>Fees earned</th><th></th></tr></thead><tbody>
    ${d.brands.map((b) => `<tr>
      <td><div class="brand-cell">${brandLogo(b)}<div><a href="#/brand/${b.id}" style="font-weight:700;color:var(--ink);text-decoration:none">${esc(b.name)}</a>${b.isDefault ? ' <span class="badge">main</span>' : ''}
        <div class="muted" style="font-size:.8rem"><a href="${esc(b.url)}" target="_blank" style="color:var(--muted)">${esc(b.url.replace(/^https?:\/\//, ''))}</a></div></div></div></td>
      <td>${badge(b.status)}</td><td>${b.stats.events}${b.stats.liveEvents ? ` <span class="muted">(${b.stats.liveEvents} live)</span>` : ''}</td><td>${b.stats.tickets}</td>
      <td>${amount(b.stats.revenue, b.currency)}</td><td style="font-size:.85rem">${esc(feeLabel(b))}</td><td><b>${amount(b.stats.fees, b.currency)}</b></td>
      <td style="white-space:nowrap"><button class="btn small" data-act="${b.id}">Open admin</button> <a class="btn small" href="#/brand/${b.id}">Manage</a></td></tr>`).join('')}
    </tbody></table></div>`;
  $('#newBrand').onclick = () => brandForm();
  $$('[data-act]').forEach((btn) => { btn.onclick = () => openAdmin(btn.dataset.act); });
}

async function openAdmin(id) {
  await guard(async () => { const r = await api(`/api/master/brands/${id}/act`, { method: 'POST', body: {} }); location.href = r.redirect; });
}

function brandFields(b = {}, isNew = false) {
  return `
    <div class="row2"><div><label>Brand name</label><input name="name" value="${esc(b.name)}" required placeholder="e.g. Evergreen Events"></div>
      <div><label>Short name (used in URL)</label><input name="slug" value="${esc(b.slug)}" placeholder="auto from name" pattern="[a-z0-9-]*">
      <div class="hint" id="slugHint">${b.slug ? `/b/${esc(b.slug)}` : ''}</div></div></div>
    <div class="row3"><div><label>Brand colour</label><input name="color" type="color" value="${esc(b.color || '#4f46e5')}" style="height:46px;padding:4px"></div>
      <div><label>Currency</label><select name="currency">${['GBP', 'EUR', 'USD', 'LKR', 'INR', 'AUD'].map((c) => `<option ${c === (b.currency || 'GBP') ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
      <div><label>Status</label><select name="status">${['active', 'suspended'].map((s) => `<option ${s === (b.status || 'active') ? 'selected' : ''}>${s}</option>`).join('')}</select></div></div>
    <div class="row2"><div><label>Contact email (customer replies go here)</label><input name="contactEmail" type="email" value="${esc(b.contactEmail)}" placeholder="hello@brand.com"></div>
      <div><label>New-booking alerts to</label><input name="notifyEmail" type="email" value="${esc(b.notifyEmail)}" placeholder="optional"></div></div>
    <div class="row2"><div><label>Platform fee %</label><input name="feePercent" type="number" step="0.01" min="0" max="50" value="${b.feePercent ?? 0}"></div>
      <div><label>Plus fixed fee per paid ticket</label><input name="feeFixed" type="number" step="0.01" min="0" value="${((b.feeFixed || 0) / 100).toFixed(2)}"></div></div>
    <div class="hint">Fees apply to paid tickets only and are recorded on each order.</div>
    <label>Own domain (optional)</label><input name="domain" value="${esc(b.domain)}" placeholder="tickets.brand.com">
    <div class="hint">Leave empty to use the free address. A domain also has to be pointed at this platform — see the brand's page after saving.</div>
    ${isNew ? `<hr style="border:0;border-top:1px solid var(--line);margin:18px 0 4px">
      <h3 style="margin:10px 0 0">First brand admin <span class="muted" style="font-weight:400;font-size:.85rem">(optional — can add later)</span></h3>
      <div class="row2"><div><label>Name</label><input name="adminName"></div><div><label>Email (their login)</label><input name="adminEmail" type="email"></div></div>
      <label>Starting password</label><div class="flex"><input name="adminPassword" id="adminPw" style="flex:1;font-family:monospace"><button type="button" class="btn small" id="genPw">Generate</button></div>
      <div class="hint">Send this to the brand admin securely; they can change it under Staff.</div>` : ''}`;
}
function wireSlug(m) {
  const name = $('[name=name]', m), slug = $('[name=slug]', m), hint = $('#slugHint', m);
  const sl = (s) => s.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_-]+/g, '-').slice(0, 40);
  const upd = () => { const v = slug.value || sl(name.value); hint.textContent = v ? `Ticket site: ${location.origin}/b/${v}` : ''; };
  name.addEventListener('input', upd); slug.addEventListener('input', upd); upd();
}
function brandBody(d) {
  return { ...d, feePercent: Number(d.feePercent || 0), feeFixed: Number(d.feeFixed || 0) };
}

function brandForm() {
  modal(`<h2>Add brand</h2><form id="bf">${brandFields({}, true)}
    <div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Create brand</button></div></form>`, (m) => {
    wireSlug(m);
    $('#genPw', m).onclick = () => { $('#adminPw', m).value = genPassword(); };
    $('#bf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
      const d = brandBody(formData(ev.target));
      if (!d.slug) delete d.slug;
      const r = await api('/api/master/brands', { method: 'POST', body: d });
      closeModal(); flash(`${r.brand.name} created`); location.hash = `#/brand/${r.id}`;
    }); };
  });
}

// ---------- One brand ----------
async function brandView(id) {
  const d = await api(`/api/master/brands/${id}`);
  const b = d.brand, s = d.stats;
  const host = location.host;
  view().innerHTML = `
    <a href="#/" class="muted" style="text-decoration:none">← All brands</a>
    <div class="flex" style="margin-top:8px"><div class="brand-cell">${brandLogo(b)}<h1 style="margin:0">${esc(b.name)}</h1></div>${badge(b.status)}${b.isDefault ? '<span class="badge">main</span>' : ''}<span class="spacer"></span>
      <a class="btn small" href="${esc(b.url)}" target="_blank">View ticket site ↗</a><button class="btn small primary" id="openAdmin">Open admin</button></div>
    <div class="stats" style="margin-top:16px">
      <div class="stat"><div class="v">${s.events}</div><div class="l">Events (${s.liveEvents} live)</div></div>
      <div class="stat"><div class="v">${s.tickets}</div><div class="l">Tickets issued</div></div>
      <div class="stat"><div class="v">${amount(s.revenue, b.currency)}</div><div class="l">Ticket sales · ${s.orders} orders</div></div>
      <div class="stat"><div class="v" style="color:var(--ok)">${amount(s.fees, b.currency)}</div><div class="l">Platform fees (${esc(feeLabel(b))})</div></div>
    </div>
    <div class="row2" style="align-items:start">
      <div>
        <form class="card" id="ef"><h3>Brand settings</h3>${brandFields(b)}
          <div class="flex" style="margin-top:18px">${b.isDefault ? '' : '<button type="button" class="btn danger" id="delBrand">Delete brand</button>'}<span class="spacer"></span><button class="btn primary">Save</button></div></form>
      </div>
      <div>
        <div class="card" style="margin-bottom:16px"><h3>Logo</h3>
          <div class="flex">${b.logoUrl ? `<img src="${esc(b.logoUrl)}" style="height:56px;max-width:200px;object-fit:contain;border:1px solid var(--line);border-radius:8px;padding:4px">` : '<span class="muted">No logo — the brand colour is shown instead.</span>'}</div>
          <div class="flex" style="margin-top:10px"><label class="btn small" style="margin:0;cursor:pointer">${b.logoUrl ? 'Replace logo' : 'Upload logo'}<input type="file" accept="image/png,image/jpeg,image/webp" hidden id="logoFile"></label>
          ${b.logoUrl ? '<button class="btn small danger" id="rmLogo">Remove</button>' : ''}<span class="hint">PNG with transparent background works best.</span></div></div>
        <div class="card" style="margin-bottom:16px"><h3>Addresses</h3>
          <dl class="kv"><dt>Ticket site</dt><dd><a href="${esc(b.pathUrl)}" target="_blank">${esc(b.pathUrl)}</a></dd>
          <dt>Admin login</dt><dd><a href="${esc(b.url)}/login" target="_blank">${esc(b.url)}/login</a></dd>
          <dt>Door scanner</dt><dd>${esc(b.url)}/scan</dd>
          ${b.domain ? `<dt>Own domain</dt><dd>${esc(b.domain)}</dd>` : ''}</dl>
</div>
        <div class="card" style="margin-bottom:16px" id="domainCard"><h3>Own domain</h3><p class="muted">Loading…</p></div>
        <div class="card"><div class="flex"><h3 style="margin:0">Brand staff</h3><span class="spacer"></span><button class="btn small primary" id="addStaff">+ Add</button></div>
          ${d.staff.length ? `<table class="data" style="margin-top:10px"><tbody>${d.staff.map((u) => `<tr><td><b>${esc(u.name || '—')}</b><div class="muted" style="font-size:.85rem">${esc(u.email)}</div></td><td>${badge(u.role)}</td>
            <td style="white-space:nowrap;text-align:right"><button class="btn small" data-pw="${u.id}" data-email="${esc(u.email)}">Reset password</button> <button class="btn small danger" data-rmuser="${u.id}">Remove</button></td></tr>`).join('')}</tbody></table>`
            : '<p class="muted">No staff yet. Add a brand admin so the brand can manage its own events.</p>'}</div>
      </div>
    </div>
    <div class="card" style="margin-top:16px"><h3>Events</h3>
      ${d.events.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Event</th><th>Date</th><th>Status</th><th>Tickets</th><th>Sales</th><th>Fees</th></tr></thead><tbody>
      ${d.events.map((e) => `<tr><td>${esc(e.title)}</td><td>${esc(fmtDate(e.startsAt))}</td><td>${badge(e.status)}</td><td>${e.tickets}</td><td>${amount(e.revenue, b.currency)}</td><td>${amount(e.fees, b.currency)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No events yet.</p>'}</div>`;

  wireSlug(view());
  $('#openAdmin').onclick = () => openAdmin(b.id);
  domainPanel(b);
  $('#ef').onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
    await api(`/api/master/brands/${b.id}`, { method: 'PUT', body: brandBody(formData(ev.target)) });
    flash('Saved'); brandView(b.id);
  }); };
  if ($('#delBrand')) $('#delBrand').onclick = () => guard(async () => {
    if (!confirm(`Delete ${b.name}? This also removes its staff accounts.`)) return;
    await api(`/api/master/brands/${b.id}`, { method: 'DELETE' }); flash('Brand deleted'); location.hash = '#/';
  });
  $('#logoFile').onchange = (ev) => guard(async () => { const f = ev.target.files[0]; if (!f) return; await uploadImage(`/api/master/brands/${b.id}/logo`, f); flash('Logo updated'); brandView(b.id); });
  if ($('#rmLogo')) $('#rmLogo').onclick = () => guard(async () => { await api(`/api/master/brands/${b.id}/logo`, { method: 'DELETE' }); brandView(b.id); });
  $('#addStaff').onclick = () => modal(`<h2>Add staff to ${esc(b.name)}</h2><form id="sf"><div class="row2"><div><label>Name</label><input name="name"></div><div><label>Email (login)</label><input name="email" type="email" required></div></div>
    <label>Role</label><select name="role"><option value="admin">Brand admin (manages events, orders, staff)</option><option value="scanner">Door scanner only</option></select>
    <label>Starting password</label><div class="flex"><input name="password" id="spw" required minlength="8" style="flex:1;font-family:monospace"><button type="button" class="btn small" id="sgen">Generate</button></div>
    <div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Add</button></div></form>`, (m) => {
    $('#sgen', m).onclick = () => { $('#spw', m).value = genPassword(); };
    $('#sf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => { await api(`/api/master/brands/${b.id}/users`, { method: 'POST', body: formData(ev.target) }); closeModal(); flash('Staff added'); brandView(b.id); }); };
  });
  $$('[data-pw]').forEach((btn) => { btn.onclick = () => modal(`<h2>Reset password</h2><p class="muted">${esc(btn.dataset.email)}</p><form id="pf"><label>New password</label>
    <div class="flex"><input name="password" id="npw" required minlength="8" style="flex:1;font-family:monospace"><button type="button" class="btn small" id="ngen">Generate</button></div>
    <div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Set password</button></div></form>`, (m) => {
    $('#ngen', m).onclick = () => { $('#npw', m).value = genPassword(); };
    $('#pf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => { await api(`/api/master/users/${btn.dataset.pw}/password`, { method: 'POST', body: formData(ev.target) }); closeModal(); flash('Password changed — they have been logged out'); }); };
  }); });
  $$('[data-rmuser]').forEach((btn) => { btn.onclick = () => guard(async () => { if (!confirm('Remove this staff account?')) return; await api(`/api/master/users/${btn.dataset.rmuser}`, { method: 'DELETE' }); brandView(b.id); }); });
}

// ---------- Own-domain setup ----------
async function domainPanel(b, check = false) {
  const el = $('#domainCard');
  if (!el) return;
  const d = await api(`/api/master/brands/${b.id}/domain${check ? '?check=1' : ''}`);
  if (!d.domain) {
    el.innerHTML = `<h3>Own domain</h3><p class="muted" style="margin:0">Optional. To give ${esc(b.name)} its own address (e.g. <code>tickets.${esc(b.slug)}.com</code>), enter it in <b>Own domain</b> under Brand settings and save — setup steps will appear here.</p>`;
    return;
  }
  const r = d.dnsRecord;
  const ok = (v) => (v ? '<span class="badge ok">✓ Done</span>' : '<span class="badge warn">Waiting</span>');
  const dnsOk = d.dns?.pointsHere, siteOk = d.site?.brandOk && d.site?.https;
  el.innerHTML = `
    <div class="flex"><h3 style="margin:0">Own domain: ${esc(d.domain)}</h3><span class="spacer"></span>${check ? (siteOk ? '<span class="badge ok">Live</span>' : '<span class="badge warn">Not live yet</span>') : ''}</div>
    <ol style="padding-left:18px;margin:12px 0 0;display:grid;gap:14px">
      <li><b>Point the domain here</b> ${check ? ok(dnsOk) : ''}<div class="hint">At the domain's DNS provider (where ${esc(r.root)} is managed), add this record — remove any other A/CNAME record for the same name:</div>
        <table class="data" style="margin-top:6px;font-size:.88rem"><tr><th>Type</th><th>Name / Host</th><th>Value / Points to</th><th>TTL</th></tr>
        <tr><td>A</td><td><code>${esc(r.host)}</code></td><td><code>${esc(r.value || 'server IP not set')}</code></td><td>300</td></tr></table>
        ${check && d.dns && !dnsOk ? `<div class="hint" style="color:var(--warn)">${esc(d.dns.error || 'Not pointing here yet')} — DNS changes can take a few minutes to a few hours.</div>` : ''}</li>
      <li><b>Connect it to the hosting</b> ${check && d.automation ? ok(d.connected) : ''}
        ${d.automation ? `<div class="hint">Adds ${esc(d.domain)} to the ${esc(d.website)} website on Hostinger. Works once step 1 shows Done.</div>
          <div class="flex" style="margin-top:6px"><button class="btn small primary" id="dConnect">Connect domain</button>${d.connected ? '<button class="btn small" id="dDisconnect">Disconnect</button>' : ''}</div>
          ${d.connectError ? `<div class="hint" style="color:var(--bad)">${esc(d.connectError)}</div>` : ''}`
        : `<div class="hint">One-click connect isn't switched on yet. Ask your developer to add <b>${esc(d.domain)}</b> as a parked domain of <b>${esc(d.website)}</b> in Hostinger.</div>`}</li>
      <li><b>Secure site live</b> ${check ? ok(siteOk) : ''}<div class="hint">Once connected, https://${esc(d.domain)} shows this brand's ticket site. The SSL certificate is issued automatically and can take up to an hour.</div>
        ${check && d.site && !siteOk ? `<div class="hint" style="color:var(--warn)">${esc(d.site.error || (d.site.reachable && !d.site.https ? 'Works on http — waiting for the SSL certificate' : d.site.reachable && !d.site.brandOk ? `Reaches the platform but shows ${d.site.servedBrand || 'another site'} — is the domain saved on this brand?` : 'Not reachable yet'))}</div>` : ''}</li>
    </ol>
    <div class="flex" style="margin-top:14px"><button class="btn small" id="dCheck">${check ? 'Check again' : 'Check status'}</button><span class="hint">Until it's live, the brand keeps working at its free address.</span></div>`;
  $('#dCheck').onclick = (ev) => { ev.target.disabled = true; ev.target.textContent = 'Checking…'; guard(() => domainPanel(b, true)); };
  if ($('#dConnect')) $('#dConnect').onclick = (ev) => guard(async () => { ev.target.disabled = true; ev.target.textContent = 'Connecting…'; try { await api(`/api/master/brands/${b.id}/domain/connect`, { method: 'POST', body: {} }); flash('Domain connected — SSL will follow shortly'); } finally { await domainPanel(b, true); } });
  if ($('#dDisconnect')) $('#dDisconnect').onclick = () => guard(async () => { if (!confirm(`Disconnect ${d.domain} from the hosting?`)) return; await api(`/api/master/brands/${b.id}/domain/disconnect`, { method: 'POST', body: {} }); flash('Disconnected'); domainPanel(b, true); });
}

// ---------- Router ----------
async function leadsView() {
  const leads = await api('/api/master/leads');
  const statuses = [['new', 'New'], ['contacted', 'Contacted'], ['signed-up', 'Signed up'], ['not-interested', 'Not interested']];
  view().innerHTML = `<h1>Enquiries</h1><p class="muted">From the “Get started” form on ${esc(location.host)}. Turn one into a brand with <b>Add brand</b>.</p>
    ${leads.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Received</th><th>Name</th><th>Contact</th><th>Events / yr</th><th>Message</th><th>Status</th></tr></thead><tbody>
    ${leads.map((l) => `<tr><td style="white-space:nowrap;font-size:.85rem">${esc(fmtDate(l.created_at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</td>
      <td><b>${esc(l.name)}</b><div class="muted" style="font-size:.85rem">${esc(l.organisation)}</div></td>
      <td><a href="mailto:${esc(l.email)}">${esc(l.email)}</a><div class="muted" style="font-size:.85rem">${esc(l.phone)}</div></td>
      <td>${esc(l.events_per_year)}</td><td style="max-width:320px;font-size:.9rem;white-space:pre-wrap">${esc(l.message)}</td>
      <td><select data-lead="${l.id}" style="padding:6px 8px">${statuses.map(([v, t]) => `<option value="${v}" ${v === l.status ? 'selected' : ''}>${t}</option>`).join('')}</select></td></tr>`).join('')}
    </tbody></table></div>` : '<div class="card"><p class="muted" style="margin:0">No enquiries yet.</p></div>'}`;
  $$('[data-lead]').forEach((s) => { s.onchange = () => guard(async () => { await api(`/api/master/leads/${s.dataset.lead}`, { method: 'PUT', body: { status: s.value } }); flash('Saved'); }); });
}

function route() {
  const [, section, id] = (location.hash || '#/').split('/');
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (section === 'leads' ? 'leads' : 'home')));
  guard(async () => (section === 'brand' && id ? brandView(id) : section === 'leads' ? leadsView() : homeView()));
}
window.addEventListener('hashchange', route);
$('#logout').onclick = async (ev) => { ev.preventDefault(); await api('/api/logout', { method: 'POST', body: {} }); location.href = '/login'; };
route();
