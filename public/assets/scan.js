/* Door scanner: camera QR scanning (BarcodeDetector, falling back to jsQR) + manual code entry */
let detector = null, jsQRfn = null, stream = null, busy = false, lastCode = '', lastAt = 0;
const video = $('#video');
const JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';

const eventId = () => $('#event').value;
const setCounts = (c) => { if (c) $('#counter').innerHTML = `<b>${c.checkedIn}</b> of ${c.issued} checked in`; };

function beep(ok) {
  try {
    const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = ok ? 880 : 220; o.type = ok ? 'sine' : 'square';
    g.gain.setValueAtTime(0.15, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (ok ? 0.18 : 0.5));
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.2 : 0.5));
  } catch { /* audio not available */ }
  if (navigator.vibrate) navigator.vibrate(ok ? 80 : [200, 80, 200]);
}

function showResult(r, code) {
  const icons = { admitted: '✓', valid: '🎫', already_used: '!', not_found: '✕', wrong_event: '✕', cancelled: '✕' };
  const titles = { admitted: 'ADMIT', valid: 'VALID TICKET', already_used: 'ALREADY USED', not_found: 'NOT FOUND', wrong_event: 'WRONG EVENT', cancelled: 'CANCELLED' };
  const t = r.ticket;
  const el = $('#result');
  el.className = `result ${r.result}`;
  el.innerHTML = `
    <div class="icon">${icons[r.result] || '?'}</div>
    <div class="big">${titles[r.result] || esc(r.result)}</div>
    ${t ? `<div class="who">${esc(t.holder)}</div><div class="sub">${esc(t.type)} · ${esc(t.code)}</div>` : `<div class="sub">${esc(r.message)}</div>`}
    ${r.result === 'already_used' && t?.checkedInAt ? `<div class="sub">First scanned ${esc(fmtDate(t.checkedInAt, { hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' }))}${t.checkedInBy ? ' by ' + esc(t.checkedInBy) : ''}</div>` : ''}
    ${r.result === 'wrong_event' ? `<div class="sub">${esc(r.message)}</div>` : ''}
    ${r.result === 'valid' ? `<button class="btn" id="admit" style="background:#fff;color:#1d4ed8;border:0">Admit</button><button class="btn" id="dismiss" style="background:transparent;color:#fff;border-color:#fff;margin-top:10px">Don't admit</button>`
      : `<button class="btn" id="dismiss" style="background:#fff;color:#111;border:0">Scan next</button>`}`;
  beep(r.result === 'admitted' || r.result === 'valid');
  const close = () => { el.classList.add('hidden'); busy = false; $('#code').value = ''; };
  $('#dismiss').onclick = close;
  if ($('#admit')) $('#admit').onclick = () => check(code, true);
  if (r.result === 'admitted') setTimeout(() => { if (!el.classList.contains('hidden') && el.classList.contains('admitted')) close(); }, 1800);
}

async function check(code, forceAdmit = false) {
  if (!eventId()) { alert('Choose an event first'); return; }
  busy = true;
  try {
    const admit = forceAdmit || !$('#confirmMode').checked;
    const r = await api('/api/scan', { method: 'POST', body: { eventId: Number(eventId()), code, admit } });
    setCounts(r.counts);
    showResult(r, code);
  } catch (e) {
    if (e.status === 401) { location.href = url('/login?next=/scan'); return; }
    showResult({ result: 'not_found', message: e.message === 'Failed to fetch' ? 'No connection — check Wi-Fi/data and try again' : e.message });
  }
}

async function frameLoop() {
  if (!stream) return;
  if (!busy && video.readyState >= 2) {
    try {
      let value = null;
      if (detector) {
        const codes = await detector.detect(video);
        value = codes[0]?.rawValue;
      } else if (jsQRfn) {
        const c = $('#canvas'), w = video.videoWidth, h = video.videoHeight;
        const size = Math.min(w, h), sx = (w - size) / 2, sy = (h - size) / 2, out = Math.min(size, 640);
        c.width = out; c.height = out;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, sx, sy, size, size, 0, 0, out, out);
        const img = ctx.getImageData(0, 0, out, out);
        value = jsQRfn(img.data, out, out, { inversionAttempts: 'dontInvert' })?.data;
      }
      if (value && !(value === lastCode && Date.now() - lastAt < 4000)) {
        lastCode = value; lastAt = Date.now();
        await check(value);
      }
    } catch { /* ignore frame errors */ }
  }
  requestAnimationFrame(frameLoop);
}

function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load QR library')); document.head.append(s); });
}

async function startCamera() {
  const msg = $('#camMsg');
  if (!navigator.mediaDevices?.getUserMedia) { msg.textContent = 'Camera not available. The site must be opened over https:// — or use manual code entry.'; return; }
  try {
    if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
      detector = new BarcodeDetector({ formats: ['qr_code'] });
    } else {
      msg.textContent = 'Loading scanner…';
      await loadScript(JSQR_URL);
      jsQRfn = window.jsQR;
    }
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false });
    video.srcObject = stream;
    await video.play();
    $('#videoBox').classList.remove('hidden');
    $('#startCam').textContent = '■ Stop camera';
    msg.textContent = 'Point the camera at the ticket QR code';
    requestAnimationFrame(frameLoop);
  } catch (e) {
    msg.textContent = e.name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access in your browser settings.' : `Camera error: ${e.message}`;
  }
}
function stopCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $('#videoBox').classList.add('hidden');
  $('#startCam').textContent = '📷 Start camera scanning';
  $('#camMsg').textContent = '';
}

$('#startCam').onclick = () => (stream ? stopCamera() : startCamera());
$('#manual').onsubmit = (ev) => { ev.preventDefault(); const v = $('#code').value.trim(); if (v) check(v); };
$('#confirmMode').onchange = () => { try { localStorage.setItem('scanConfirm', $('#confirmMode').checked ? '1' : ''); } catch {} };
$('#logout').onclick = async () => { await api('/api/logout', { method: 'POST', body: {} }); location.href = url('/login?next=/scan'); };

(async () => {
  await loadBrand();
  let me;
  try { me = await api('/api/me'); } catch { location.href = url('/login?next=' + encodeURIComponent(PATH + location.search)); return; }
  if (me.role === 'admin') $('#adminLink').classList.remove('hidden');
  applyBrand(me.brand);
  try { $('#confirmMode').checked = localStorage.getItem('scanConfirm') === '1'; } catch {}
  const events = await api('/api/scan/events');
  const want = new URLSearchParams(location.search).get('event');
  let saved = null; try { saved = localStorage.getItem('scanEvent'); } catch {}
  $('#event').innerHTML = events.length ? events.map((e) => `<option value="${e.id}" data-issued="${e.issued}" data-in="${e.checkedIn}">${esc(e.title)} — ${esc(fmtDate(e.startsAt, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</option>`).join('') : '<option value="">No upcoming events</option>';
  const pick = events.find((e) => String(e.id) === want) || events.find((e) => String(e.id) === saved);
  if (pick) $('#event').value = pick.id;
  const showCounts = () => { const o = $('#event').selectedOptions[0]; if (o?.dataset.issued) setCounts({ issued: o.dataset.issued, checkedIn: o.dataset.in }); };
  $('#event').onchange = () => { try { localStorage.setItem('scanEvent', eventId()); } catch {} showCounts(); };
  showCounts();
})();
