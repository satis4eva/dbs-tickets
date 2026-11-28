/* Admin dashboard (hash-routed SPA) */
const view = () => $('#view');
const toLocal = (iso) => { if (!iso) return ''; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fromLocal = (v) => (v ? new Date(v).toISOString() : null);
const flash = (msg, kind = 'ok') => { const el = document.createElement('div'); el.className = `alert ${kind}`; el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99;max-width:360px'; el.textContent = msg; document.body.append(el); setTimeout(() => el.remove(), 3500); };
const statusBadge = (s) => `<span class="badge ${{ published: 'ok', paid: 'ok', draft: '', closed: 'warn', pending: 'warn', cancelled: 'bad', refunded: 'bad', expired: '' }[s] ?? ''}">${esc(s)}</span>`;

function modal(html, onMount) {
  $('#modal').innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
  const bg = $('#modal .modal-bg');
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) closeModal(); });
  onMount?.($('#modal .modal'));
}
const closeModal = () => { $('#modal').innerHTML = ''; };

async function guard(fn) {
  try { await fn(); } catch (e) {
    if (e.status === 401) { location.href = url('/login?next=/admin'); return; }
    if (e.status === 403) { location.href = url('/scan'); return; }
    flash(e.message, 'error');
  }
}


// ---------- Banner image helpers ----------
// Resize in the browser (max 2000px wide, JPEG) so big phone photos upload fast.
async function prepareImage(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) && !/\.(jpe?g|png|webp|heic)$/i.test(file.name)) throw new Error('Please choose a JPG, PNG or WebP image');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('This image format could not be read — please use JPG or PNG')); i.src = url; });
    const scale = Math.min(1, 2000 / img.naturalWidth);
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.86));
    if (!blob) throw new Error('Could not process this image');
    return { blob, width: img.naturalWidth, height: img.naturalHeight };
  } finally { URL.revokeObjectURL(url); }
}
async function uploadBanner(eventId, file) {
  const { blob } = await prepareImage(file);
  const res = await fetch(url(`/api/admin/events/${eventId}/banner`), { method: 'POST', body: blob, headers: { 'Content-Type': 'image/jpeg' }, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Upload failed (${res.status})`); e.status = res.status; throw e; }
  return data.imageUrl;
}
const bannerPreview = (url) => `<div class="banner-preview" style="${url ? `background-image:url('${esc(url)}')` : ''}">${url ? '' : '<span>No banner yet — the event shows a colour gradient</span>'}</div>`;
function bannerPicker(id, current) {
  return `<label>Event banner</label>
    <div id="${id}">
      ${bannerPreview(current)}
      <div class="flex" style="margin-top:10px">
        <label class="btn small" style="margin:0;cursor:pointer">${current ? 'Replace image' : 'Upload image'}<input type="file" accept="image/jpeg,image/png,image/webp,image/heic" hidden data-banner-file></label>
        ${current ? '<button type="button" class="btn small danger" data-banner-remove>Remove</button>' : ''}
        <span class="muted" style="font-size:.82rem">Wide image, e.g. 1600 × 700 px. The centre is kept when cropped.</span>
      </div>
    </div>`;
}

// ---------- Events list ----------
async function eventsView() {
  const events = await api('/api/admin/events');
  view().innerHTML = `
    <div class="flex"><h1>Events</h1><span class="spacer"></span><button class="btn primary" id="new">+ New event</button></div>
    ${events.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Event</th><th>Date</th><th>Status</th><th>Tickets</th><th>Checked in</th><th>Revenue</th></tr></thead><tbody>
      ${events.map((e) => `<tr style="cursor:pointer" data-open="${e.id}"><td><b>${esc(e.title)}</b><div class="muted" style="font-size:.85rem">${esc(e.venue)}</div></td>
        <td>${esc(fmtDate(e.startsAt))}</td><td>${statusBadge(e.status)}</td><td>${e.ticketsIssued}</td><td>${e.checkedIn}</td><td>${amount(e.revenue, e.currency)}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="card"><h3>No events yet</h3><p class="muted">Create your first event, add ticket types, then publish it.</p></div>'}`;
  $('#new').onclick = () => eventForm();
  $$('[data-open]').forEach((tr) => { tr.onclick = () => { location.hash = `#/events/${tr.dataset.open}`; }; });
}

function eventFormHtml(e = {}) {
  return `
    <label>Title</label><input name="title" value="${esc(e.title)}" required>
    <div class="row2"><div><label>Starts</label><input name="startsAt" type="datetime-local" value="${toLocal(e.startsAt)}" required></div>
    <div><label>Ends (optional)</label><input name="endsAt" type="datetime-local" value="${toLocal(e.endsAt)}"></div></div>
    <div class="row2"><div><label>Venue</label><input name="venue" value="${esc(e.venue)}"></div><div><label>Address</label><input name="address" value="${esc(e.address)}"></div></div>
    <label>Description</label><textarea name="description">${esc(e.description)}</textarea>
    <div class="row3"><div><label>Currency</label><select name="currency">${['GBP', 'EUR', 'USD', 'LKR', 'INR', 'AUD'].map((c) => `<option ${c === (e.currency || 'GBP') ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
    <div><label>Status</label><select name="status">${['draft', 'published', 'closed'].map((s) => `<option ${s === (e.status || 'draft') ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
    <div><label>URL slug</label><input name="slug" value="${esc(e.slug)}" placeholder="auto"></div></div>`;
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());

function eventForm() {
  let chosen = null;
  modal(`<h2>New event</h2><form id="ef">${eventFormHtml()}${bannerPicker('newBanner', '')}<div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Create</button></div></form>`, (m) => {
    $('[data-banner-file]', m).onchange = async (ev) => {
      const f = ev.target.files[0]; if (!f) return;
      try { await prepareImage(f); chosen = f; $('#newBanner .banner-preview', m).outerHTML = bannerPreview(URL.createObjectURL(f)); } catch (err) { flash(err.message, 'error'); }
    };
    $('#ef', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
      const d = formData(ev.target);
      const r = await api('/api/admin/events', { method: 'POST', body: { ...d, startsAt: fromLocal(d.startsAt), endsAt: fromLocal(d.endsAt) } });
      if (chosen) { try { await uploadBanner(r.id, chosen); } catch (err) { flash('Event created, but the banner upload failed: ' + err.message, 'error'); } }
      closeModal(); location.hash = `#/events/${r.id}/tickets`; flash('Event created — now add ticket types');
    }); };
  });
}

// ---------- Event detail ----------
async function eventView(id, tab = 'overview') {
  const { event: e, ticketTypes } = await api(`/api/admin/events/${id}`);
  const tabs = [['overview', 'Overview'], ['tickets', 'Ticket types'], ['orders', 'Orders'], ['comp', 'Guest list / comps'], ['details', 'Event details']];
  view().innerHTML = `
    <a href="#/events" class="muted" style="text-decoration:none">← All events</a>
    <div class="flex" style="margin-top:8px"><h1 style="margin:0">${esc(e.title)}</h1>${statusBadge(e.status)}<span class="spacer"></span>
      ${e.status === 'published' ? `<a class="btn small" href="${esc(ME.brandUrl)}/e/${encodeURIComponent(e.slug)}" target="_blank">View public page ↗</a>` : `<button class="btn small primary" id="publish">Publish</button>`}
      <a class="btn small" href="${url('/scan?event=' + e.id)}">Open scanner</a></div>
    <div class="muted">${esc(fmtDate(e.startsAt))} · ${esc(e.venue)}</div>
    <div class="tabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${k === tab ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div id="tab"></div>`;
  $$('[data-tab]').forEach((b) => { b.onclick = () => { location.hash = `#/events/${id}/${b.dataset.tab}`; }; });
  if ($('#publish')) $('#publish').onclick = () => guard(async () => {
    if (!ticketTypes.length) throw new Error('Add at least one ticket type before publishing');
    await api(`/api/admin/events/${id}`, { method: 'PUT', body: { status: 'published' } }); flash('Event is live'); route();
  });
  const t = $('#tab');
  if (tab === 'overview') await overviewTab(t, e);
  if (tab === 'tickets') ticketsTab(t, e, ticketTypes);
  if (tab === 'orders') await ordersTab(t, e);
  if (tab === 'comp') compTab(t, e, ticketTypes);
  if (tab === 'details') detailsTab(t, e);
}

async function overviewTab(el, e) {
  const s = await api(`/api/admin/events/${e.id}/stats`);
  const issued = s.byType.reduce((a, t) => a + t.issued, 0);
  const checked = s.byType.reduce((a, t) => a + t.checked, 0);
  const cap = s.byType.reduce((a, t) => a + t.capacity, 0);
  const resultLabel = { admitted: '✅ Admitted', already_used: '⚠️ Already used', not_found: '❌ Not found', wrong_event: '❌ Wrong event', cancelled: '❌ Cancelled' };
  el.innerHTML = `
    <div class="stats">
      <div class="stat"><div class="v">${issued}<span class="muted" style="font-size:1rem"> / ${cap}</span></div><div class="l">Tickets issued</div><div class="bar"><i style="width:${cap ? Math.min(100, issued / cap * 100) : 0}%"></i></div></div>
      <div class="stat"><div class="v">${checked}</div><div class="l">Checked in</div><div class="bar"><i style="width:${issued ? checked / issued * 100 : 0}%;background:var(--ok)"></i></div></div>
      <div class="stat"><div class="v">${amount(s.revenue, e.currency)}</div><div class="l">Revenue (${s.orders} paid orders)</div></div>
    </div>
    <div class="row2">
      <div class="card"><h3>By ticket type</h3>${s.byType.map((t) => `<div style="margin:10px 0"><div class="flex"><b>${esc(t.name)}</b><span class="spacer"></span><span class="muted">${t.issued}/${t.capacity} sold · ${t.checked} in</span></div><div class="bar"><i style="width:${t.capacity ? Math.min(100, t.issued / t.capacity * 100) : 0}%"></i></div></div>`).join('') || '<p class="muted">No ticket types yet.</p>'}
        <a class="btn small" style="margin-top:10px" href="${url(`/api/admin/events/${e.id}/attendees.csv`)}">⬇ Download attendee list (CSV)</a></div>
      <div class="card"><h3>Recent scans</h3>${s.recentScans.length ? s.recentScans.map((r) => `<div style="padding:6px 0;border-bottom:1px solid var(--line);font-size:.9rem"><b>${resultLabel[r.result] || esc(r.result)}</b> ${esc(r.code || '')} ${esc(r.holder || '')}<div class="muted" style="font-size:.8rem">${esc(fmtDate(r.at, { hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' }))} · ${esc(r.scanner || r.scanner_email || '')}</div></div>`).join('') : '<p class="muted">No scans yet.</p>'}</div>
    </div>`;
}

function typeFormHtml(t = {}) {
  return `
    <label>Name</label><input name="name" value="${esc(t.name)}" placeholder="e.g. General Admission" required>
    <label>Description (optional)</label><input name="description" value="${esc(t.description)}">
    <div class="row3"><div><label>Price</label><input name="price" type="number" min="0" step="0.01" value="${t.price !== undefined ? (t.price / 100).toFixed(2) : ''}" placeholder="0 = free" required></div>
    <div><label>Capacity</label><input name="capacity" type="number" min="0" value="${t.capacity ?? 100}" required></div>
    <div><label>Max per order</label><input name="maxPerOrder" type="number" min="1" max="50" value="${t.max_per_order ?? 10}"></div></div>
    <div class="row2"><div><label>Sales start (optional)</label><input name="salesStart" type="datetime-local" value="${toLocal(t.sales_start)}"></div>
    <div><label>Sales end (optional)</label><input name="salesEnd" type="datetime-local" value="${toLocal(t.sales_end)}"></div></div>
    <div class="row2"><div><label>Sort order</label><input name="sort" type="number" value="${t.sort ?? 0}"></div>
    <div><label>Visible</label><select name="active"><option value="1" ${t.active !== 0 ? 'selected' : ''}>Yes</option><option value="0" ${t.active === 0 ? 'selected' : ''}>Hidden</option></select></div></div>`;
}
function ticketsTab(el, e, types) {
  el.innerHTML = `
    <div class="flex" style="margin-bottom:12px"><span class="spacer"></span><button class="btn primary" id="addType">+ Add ticket type</button></div>
    ${types.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Name</th><th>Price</th><th>Sold / held</th><th>Capacity</th><th>Status</th><th></th></tr></thead><tbody>
      ${types.map((t) => `<tr><td><b>${esc(t.name)}</b>${t.active ? '' : ' <span class="badge">hidden</span>'}<div class="muted" style="font-size:.85rem">${esc(t.description)}</div></td><td>${money(t.price, e.currency)}</td><td>${t.sold}</td><td>${t.capacity}</td><td>${esc(t.state.replace('_', ' '))}</td>
      <td style="white-space:nowrap"><button class="btn small" data-edit="${t.id}">Edit</button> <button class="btn small danger" data-del="${t.id}">Delete</button></td></tr>`).join('')}
    </tbody></table></div>` : '<div class="card"><p class="muted">No ticket types yet. Add one, e.g. "General Admission" or "VIP".</p></div>'}`;
  const save = (t) => modal(`<h2>${t ? 'Edit' : 'Add'} ticket type</h2><form id="tf">${typeFormHtml(t)}<div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`, (m) => {
    $('#tf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
      const d = formData(ev.target);
      const body = { ...d, salesStart: fromLocal(d.salesStart), salesEnd: fromLocal(d.salesEnd), active: d.active === '1' };
      if (t) await api(`/api/admin/ticket-types/${t.id}`, { method: 'PUT', body });
      else await api(`/api/admin/events/${e.id}/ticket-types`, { method: 'POST', body });
      closeModal(); flash('Saved'); route();
    }); };
  });
  $('#addType').onclick = () => save();
  $$('[data-edit]').forEach((b) => { b.onclick = () => save(types.find((t) => t.id === Number(b.dataset.edit))); });
  $$('[data-del]').forEach((b) => { b.onclick = () => guard(async () => {
    if (!confirm('Delete this ticket type? If tickets were sold it will be hidden instead.')) return;
    const r = await api(`/api/admin/ticket-types/${b.dataset.del}`, { method: 'DELETE' });
    flash(r.deactivated ? 'Tickets already sold — type hidden instead' : 'Deleted'); route();
  }); });
}

async function ordersTab(el, e, query = '') {
  const rows = await api(`/api/admin/events/${e.id}/orders?q=${encodeURIComponent(query)}`);
  el.innerHTML = `
    <div class="flex" style="margin-bottom:12px"><input id="q" placeholder="Search name, email or order ref" value="${esc(query)}" style="max-width:340px"><button class="btn" id="go">Search</button><span class="spacer"></span><a class="btn small" href="${url(`/api/admin/events/${e.id}/attendees.csv`)}">⬇ CSV</a></div>
    ${rows.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Order</th><th>Buyer</th><th>Tickets</th><th>Total</th><th>Status</th><th>Placed</th><th></th></tr></thead><tbody>
    ${rows.map((o) => `<tr><td><b>${esc(o.ref)}</b>${o.isComp ? ' <span class="badge">comp</span>' : ''}</td><td>${esc(o.name)}<div class="muted" style="font-size:.85rem">${esc(o.email)}</div></td>
      <td>${o.tickets}${o.checkedIn ? ` <span class="muted">(${o.checkedIn} in)</span>` : ''}</td><td>${money(o.total, o.currency)}</td><td>${statusBadge(o.status)}</td><td style="font-size:.85rem">${esc(fmtDate(o.createdAt, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</td>
      <td style="white-space:nowrap">${o.status === 'paid' ? `<a class="btn small" href="${url(`/order/${o.ref}?k=${o.accessKey}`)}" target="_blank">Tickets</a> <button class="btn small" data-resend="${o.id}" data-email="${esc(o.email)}">Resend</button> <button class="btn small danger" data-cancel="${o.id}" data-total="${o.total}">Cancel</button>` : ''}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="card"><p class="muted">No orders yet.</p></div>'}`;
  const search = () => ordersTab(el, e, $('#q').value);
  $('#go').onclick = () => guard(search);
  $('#q').onkeydown = (ev) => { if (ev.key === 'Enter') guard(search); };
  $$('[data-resend]').forEach((b) => { b.onclick = () => guard(async () => {
    const to = prompt('Send tickets to this email:', b.dataset.email);
    if (!to) return;
    const r = await api(`/api/admin/orders/${b.dataset.resend}/resend`, { method: 'POST', body: { email: to } });
    flash(`Tickets sent (${r.via})`); ordersTab(el, e, query);
  }); });
  $$('[data-cancel]').forEach((b) => { b.onclick = () => {
    const paidAmount = Number(b.dataset.total) > 0;
    modal(`<h2>Cancel order</h2><p>All tickets in this order will stop working at the door.</p>
      ${paidAmount ? '<label class="switch"><input type="checkbox" id="refund" checked> Also refund the payment to the buyer</label>' : ''}
      <div class="flex" style="margin-top:18px"><span class="spacer"></span><button class="btn" data-close>Keep order</button><button class="btn danger" id="doCancel">Cancel order</button></div>`, (m) => {
      $('#doCancel', m).onclick = () => guard(async () => {
        const r = await api(`/api/admin/orders/${b.dataset.cancel}/cancel`, { method: 'POST', body: { refund: !!$('#refund', m)?.checked } });
        closeModal(); flash(r.refunded ? 'Order cancelled and refunded' : 'Order cancelled'); ordersTab(el, e, query);
      });
    });
  }; });
}

function compTab(el, e, types) {
  el.innerHTML = `<div class="card" style="max-width:560px"><h3>Issue free tickets</h3><p class="muted">For guests, sponsors, staff or press. Tickets are emailed straight away and count towards capacity.</p>
    <form id="cf"><div class="row2"><div><label>Name</label><input name="name" required></div><div><label>Email</label><input name="email" type="email" required></div></div>
    <div class="row2"><div><label>Ticket type</label><select name="ticketTypeId">${types.map((t) => `<option value="${t.id}">${esc(t.name)} (${t.remaining} left)</option>`).join('')}</select></div>
    <div><label>Quantity</label><input name="qty" type="number" min="1" max="50" value="1"></div></div>
    <button class="btn primary" style="margin-top:16px" ${types.length ? '' : 'disabled'}>Issue & email tickets</button></form></div>`;
  $('#cf').onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
    const d = formData(ev.target);
    const r = await api(`/api/admin/events/${e.id}/comp`, { method: 'POST', body: { ...d, ticketTypeId: Number(d.ticketTypeId), qty: Number(d.qty) } });
    flash(`Issued — order ${r.ref}`); ev.target.reset();
  }); };
}

function detailsTab(el, e) {
  el.innerHTML = `<div class="card" style="max-width:720px;margin-bottom:16px">${bannerPicker('banner', e.imageUrl)}</div>
    <form class="card" id="df" style="max-width:720px">${eventFormHtml(e)}
    <div class="flex" style="margin-top:18px"><button type="button" class="btn danger" id="delEvent">Delete event</button><span class="spacer"></span><button class="btn primary">Save changes</button></div></form>`;
  $('#df').onsubmit = (ev) => { ev.preventDefault(); guard(async () => {
    const d = formData(ev.target);
    await api(`/api/admin/events/${e.id}`, { method: 'PUT', body: { ...d, startsAt: fromLocal(d.startsAt), endsAt: fromLocal(d.endsAt) } });
    flash('Saved'); route();
  }); };
  $('#banner [data-banner-file]').onchange = (ev) => guard(async () => {
    const f = ev.target.files[0]; if (!f) return;
    $('#banner .banner-preview').innerHTML = '<span>Uploading…</span>';
    await uploadBanner(e.id, f);
    flash('Banner updated'); route();
  });
  if ($('#banner [data-banner-remove]')) $('#banner [data-banner-remove]').onclick = () => guard(async () => {
    if (!confirm('Remove the banner image?')) return;
    await api(`/api/admin/events/${e.id}/banner`, { method: 'DELETE' });
    flash('Banner removed'); route();
  });
  $('#delEvent').onclick = () => guard(async () => {
    if (!confirm('Delete this event permanently?')) return;
    await api(`/api/admin/events/${e.id}`, { method: 'DELETE' });
    location.hash = '#/events';
  });
}

// ---------- Staff ----------
async function usersView() {
  const users = await api('/api/admin/users');
  view().innerHTML = `
    <div class="flex"><h1>Staff</h1><span class="spacer"></span><button class="btn" id="myPw">Change my password</button><button class="btn primary" id="addUser">+ Add staff</button></div>
    <p class="muted"><b>Scanner</b> accounts can only use the door scanner. <b>Admin</b> accounts can manage everything.</p>
    <div class="table-wrap"><table class="data"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${statusBadge(u.role)}</td><td><button class="btn small danger" data-deluser="${u.id}">Remove</button></td></tr>`).join('')}
    </tbody></table></div>`;
  $('#myPw').onclick = () => modal(`<h2>Change my password</h2><form id="pf"><label>Current password</label><input name="current" type="password" autocomplete="current-password" required>
    <label>New password (8+ characters)</label><input name="password" type="password" minlength="8" autocomplete="new-password" required>
    <div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`, (m) => {
    $('#pf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => { await api('/api/me/password', { method: 'POST', body: formData(ev.target) }); closeModal(); flash('Password changed'); }); };
  });
  $('#addUser').onclick = () => modal(`<h2>Add staff</h2><form id="uf"><label>Name</label><input name="name" required><label>Email</label><input name="email" type="email" required>
    <label>Temporary password (8+ characters)</label><input name="password" minlength="8" required><label>Role</label><select name="role"><option value="scanner">Scanner (door staff)</option><option value="admin">Admin</option></select>
    <div class="flex" style="margin-top:18px"><span class="spacer"></span><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Add</button></div></form>`, (m) => {
    $('#uf', m).onsubmit = (ev) => { ev.preventDefault(); guard(async () => { await api('/api/admin/users', { method: 'POST', body: formData(ev.target) }); closeModal(); flash('Staff added'); route(); }); };
  });
  $$('[data-deluser]').forEach((b) => { b.onclick = () => guard(async () => { if (!confirm('Remove this staff account?')) return; await api(`/api/admin/users/${b.dataset.deluser}`, { method: 'DELETE' }); route(); }); });
}

// ---------- Router ----------
function route() {
  const [, section, id, tab] = (location.hash || '#/events').split('/');
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === section));
  guard(async () => {
    if (section === 'users') return usersView();
    if (section === 'events' && id) return eventView(id, tab || 'overview');
    return eventsView();
  });
}
window.addEventListener('hashchange', route);
$('#logout').onclick = async (ev) => { ev.preventDefault(); await api('/api/logout', { method: 'POST', body: {} }); location.href = url('/login'); };
let ME = null;
(async () => {
  await loadBrand();
  await guard(async () => {
    ME = await api('/api/me');
    if (ME.role !== 'admin') { location.href = url('/scan'); return; }
    applyBrand(ME.brand); // the brand you're managing (masters may be working on any brand)
    if (ME.isMaster) {
      $('#masterLink').classList.remove('hidden');
      const bar = document.createElement('div');
      bar.className = 'alert info'; bar.style.cssText = 'margin:0;border-radius:0;text-align:center';
      bar.innerHTML = `Master view — managing <b>${esc(ME.brand.name)}</b> · <a href="/master">Back to master portal</a>`;
      document.body.prepend(bar);
    }
  });
  if (ME) route();
})();
