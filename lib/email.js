'use strict';
// Ticket emails. Transport chosen by env:
//   RESEND_API_KEY        -> Resend API
//   SMTP_HOST (+USER/PASS) -> any SMTP mailbox (e.g. Hostinger email, port 465 or 587)
//   neither               -> saved to data/outbox/*.html (development)
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const qr = require('./qr');
const { escapeHtml, formatMoney, formatDate, ensureDir } = require('./util');
const { DATA_DIR } = require('./db');

// Sender address is the platform mailbox (EMAIL_FROM); the display name, colour and reply-to are the brand's.
function brandInfo(b) {
  const fromEnv = process.env.EMAIL_FROM || 'DBS Tickets <tickets@dbsgroup.io>';
  const address = (fromEnv.match(/<([^>]+)>/) || [null, fromEnv])[1].trim();
  const name = b?.name || process.env.BRAND_NAME || 'DBS Tickets';
  return {
    name,
    color: b?.color || process.env.BRAND_COLOR || '#4f46e5',
    from: `${name.replace(/["<>\r\n]/g, '')} <${address}>`,
    replyTo: b?.contact_email || process.env.EMAIL_REPLY_TO || '',
    notify: b?.notify_email || (b?.is_default || !b ? process.env.ORDER_NOTIFY_EMAIL : '') || '',
  };
}

function ticketEmailHtml({ order, event, b, tickets, baseUrl, imgSrc }) {
  const rows = tickets.map((t) => `
    <tr><td style="padding:16px 0;border-top:1px solid #e5e7eb">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td width="180" valign="top"><img src="${imgSrc(t)}" width="170" height="170" alt="QR code ${escapeHtml(t.code)}" style="display:block;border:1px solid #e5e7eb;border-radius:8px"></td>
        <td valign="top" style="padding-left:16px;font-family:Arial,sans-serif;color:#111827">
          <div style="font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em">${escapeHtml(t.type_name)}</div>
          <div style="font-size:18px;font-weight:bold;margin:4px 0">${escapeHtml(t.holder_name || order.buyer_name)}</div>
          <div style="font-size:14px;color:#374151">Ticket code: <b style="font-family:monospace;font-size:16px">${escapeHtml(t.code)}</b></div>
          <div style="margin-top:12px"><a href="${baseUrl}/t/${t.token}" style="background:${b.color};color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;font-size:14px;display:inline-block">View, download or print</a></div>
        </td></tr></table>
    </td></tr>`).join('');

  return `<!doctype html><html><body style="margin:0;background:#f3f4f6">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 0"><tr><td align="center">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:12px;overflow:hidden">
    <tr><td style="background:${b.color};padding:20px 24px;color:#fff;font-family:Arial,sans-serif;font-size:20px;font-weight:bold">${escapeHtml(b.name)}</td></tr>
    <tr><td style="padding:24px;font-family:Arial,sans-serif;color:#111827">
      <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(order.buyer_name)},</p>
      <p style="margin:0 0 16px;font-size:15px;color:#374151">You're booked! Show the QR code below at the entrance — on your phone or printed.</p>
      <div style="background:#f9fafb;border-radius:8px;padding:16px;margin-bottom:8px">
        <div style="font-size:20px;font-weight:bold">${escapeHtml(event.title)}</div>
        <div style="font-size:14px;color:#374151;margin-top:6px">📅 ${escapeHtml(formatDate(event.starts_at))}</div>
        ${event.venue ? `<div style="font-size:14px;color:#374151;margin-top:4px">📍 ${escapeHtml(event.venue)}${event.address ? ', ' + escapeHtml(event.address) : ''}</div>` : ''}
        <div style="font-size:13px;color:#6b7280;margin-top:8px">Order ${escapeHtml(order.ref)} · ${tickets.length} ticket${tickets.length > 1 ? 's' : ''} · ${escapeHtml(order.is_comp ? 'Complimentary' : formatMoney(order.total, order.currency))}</div>
      </div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
      <p style="font-size:13px;color:#6b7280;margin-top:16px">Each QR code admits one person and can be scanned once. Please don't share it. Your QR codes are also attached to this email as images.</p>
      <p style="font-size:13px;margin-top:8px"><a href="${baseUrl}/order/${order.ref}?k=${order.access_key}" style="color:${b.color}">View all tickets in this order</a></p>
    </td></tr>
    <tr><td style="padding:16px 24px;background:#f9fafb;font-family:Arial,sans-serif;font-size:12px;color:#9ca3af;text-align:center">Powered by dbsgroup.io</td></tr>
  </table></td></tr></table></body></html>`;
}

function ticketEmailText({ order, event, tickets, baseUrl }) {
  return [`Hi ${order.buyer_name},`, '', `Your tickets for ${event.title} — ${formatDate(event.starts_at)}`,
    event.venue ? `Venue: ${event.venue} ${event.address}` : '', `Order: ${order.ref}`, '',
    ...tickets.map((t) => `${t.type_name} — code ${t.code}: ${baseUrl}/t/${t.token}`), '',
    'Show the QR code at the entrance (phone or printed).'].join('\n');
}

// ---------- transports ----------
async function sendResend(msg) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: msg.from, to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text,
      reply_to: msg.replyTo || undefined,
      attachments: msg.attachments.map((a) => ({ filename: a.filename, content: a.content.toString('base64') })),
    }),
  });
  if (!res.ok) throw new Error(`Resend error ${res.status}: ${await res.text()}`);
}

function buildMime(msg) {
  const enc = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
  const wrap = (b64) => b64.replace(/.{1,76}/g, '$&\r\n');
  const mixed = 'mix_' + crypto.randomBytes(8).toString('hex');
  const rel = 'rel_' + crypto.randomBytes(8).toString('hex');
  const alt = 'alt_' + crypto.randomBytes(8).toString('hex');
  const domain = (msg.from.match(/@([^>\s]+)/) || [])[1] || 'localhost';
  const lines = [
    `From: ${msg.from}`, `To: ${msg.to}`, `Subject: ${enc(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    msg.replyTo ? `Reply-To: ${msg.replyTo}` : null, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixed}"`, '',
    `--${mixed}`, `Content-Type: multipart/related; boundary="${rel}"`, '',
    `--${rel}`, `Content-Type: multipart/alternative; boundary="${alt}"`, '',
    `--${alt}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(Buffer.from(msg.text).toString('base64')),
    `--${alt}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(Buffer.from(msg.html).toString('base64')),
    `--${alt}--`,
    ...msg.inline.flatMap((a) => [`--${rel}`, `Content-Type: image/png; name="${a.filename}"`, 'Content-Transfer-Encoding: base64',
      `Content-ID: <${a.cid}>`, `Content-Disposition: inline; filename="${a.filename}"`, '', wrap(a.content.toString('base64'))]),
    `--${rel}--`,
    ...msg.attachments.flatMap((a) => [`--${mixed}`, `Content-Type: image/png; name="${a.filename}"`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${a.filename}"`, '', wrap(a.content.toString('base64'))]),
    `--${mixed}--`, '',
  ].filter((l) => l !== null);
  return lines.join('\r\n');
}

function sendSmtp(msg) {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  const envelopeFrom = (msg.from.match(/<([^>]+)>/) || [null, msg.from])[1];
  return new Promise((resolve, reject) => {
    let socket = port === 465 ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buf = '';
    let waiter = null;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SMTP timeout')); }, 30000);
    const onData = (d) => {
      buf += d.toString();
      // a complete reply ends with "NNN text\r\n" (space after code, not dash)
      const m = buf.match(/(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/);
      if (m && waiter) { const w = waiter; waiter = null; const reply = buf; buf = ''; w(Number(m[1]), reply); }
    };
    const expect = (codes) => new Promise((res, rej) => {
      waiter = (code, reply) => (codes.includes(code) ? res(reply) : rej(new Error(`SMTP ${code}: ${reply.trim()}`)));
    });
    const cmd = (line, codes) => { const p = expect(codes); socket.write(line + '\r\n'); return p; };
    const attach = (s) => { s.on('data', onData); s.on('error', (e) => { clearTimeout(timer); reject(e); }); };
    attach(socket);
    (async () => {
      await expect([220]);
      let ehlo = await cmd('EHLO tickets', [250]);
      if (port !== 465 && /STARTTLS/i.test(ehlo)) {
        await cmd('STARTTLS', [220]);
        socket.removeAllListeners('data');
        socket = tls.connect({ socket, servername: host });
        attach(socket);
        await new Promise((r) => socket.once('secureConnect', r));
        ehlo = await cmd('EHLO tickets', [250]);
      }
      if (user) {
        await cmd('AUTH LOGIN', [334]);
        await cmd(Buffer.from(user).toString('base64'), [334]);
        await cmd(Buffer.from(pass || '').toString('base64'), [235]);
      }
      await cmd(`MAIL FROM:<${envelopeFrom}>`, [250]);
      await cmd(`RCPT TO:<${msg.to}>`, [250, 251]);
      await cmd('DATA', [354]);
      const body = buildMime(msg).replace(/\r\n\./g, '\r\n..');
      await cmd(body + '\r\n.', [250]);
      await cmd('QUIT', [221]).catch(() => {});
      clearTimeout(timer);
      socket.end();
      resolve();
    })().catch((e) => { clearTimeout(timer); socket.destroy(); reject(e); });
  });
}

async function sendTickets({ order, event, brand, tickets, baseUrl }) {
  const b = brandInfo(brand);
  const pngs = tickets.map((t) => ({ t, png: qr.toPNG(`${baseUrl}/t/${t.token}`, { scale: 10 }) }));
  const attachments = pngs.map(({ t, png }) => ({ filename: `ticket-${t.code}.png`, content: png }));
  const subject = `Your tickets for ${event.title} (${order.ref})`;
  const text = ticketEmailText({ order, event, tickets, baseUrl });
  const base = { from: b.from, to: order.buyer_email, replyTo: b.replyTo, subject, text, attachments };

  if (process.env.RESEND_API_KEY) {
    const html = ticketEmailHtml({ order, event, b, tickets, baseUrl, imgSrc: (t) => `${baseUrl}/t/${t.token}/qr.png` });
    await sendResend({ ...base, html });
    return 'resend';
  }
  if (process.env.SMTP_HOST) {
    const inline = pngs.map(({ t, png }) => ({ filename: `qr-${t.code}.png`, cid: `qr-${t.code}@tickets`, content: png }));
    const html = ticketEmailHtml({ order, event, b, tickets, baseUrl, imgSrc: (t) => `cid:qr-${t.code}@tickets` });
    await sendSmtp({ ...base, html, inline });
    return 'smtp';
  }
  const dir = ensureDir(path.join(DATA_DIR, 'outbox'));
  const html = ticketEmailHtml({ order, event, b, tickets, baseUrl, imgSrc: (t) => `${baseUrl}/t/${t.token}/qr.png` });
  fs.writeFileSync(path.join(dir, `${order.ref}.html`), `<!-- To: ${order.buyer_email} | Subject: ${subject} -->\n${html}`);
  console.log(`[email] No email provider configured — saved data/outbox/${order.ref}.html (to ${order.buyer_email})`);
  return 'outbox';
}

// Short "new booking" notice to the organiser (ORDER_NOTIFY_EMAIL)
async function sendOrderNotice({ order, event, brand, tickets, baseUrl }) {
  const b = brandInfo(brand);
  const to = b.notify;
  if (!to) return null;
  const counts = {};
  for (const t of tickets) counts[t.type_name] = (counts[t.type_name] || 0) + 1;
  const lines = Object.entries(counts).map(([n, c]) => `${c} × ${n}`);
  const amount = order.is_comp ? 'Complimentary (guest list)' : formatMoney(order.total, order.currency);
  const subject = `New booking ${order.ref}: ${tickets.length} ticket${tickets.length > 1 ? 's' : ''} for ${event.title}`;
  const rows = [['Event', `${event.title} — ${formatDate(event.starts_at)}`], ['Order', order.ref], ['Name', order.buyer_name], ['Email', order.buyer_email],
    ['Phone', order.buyer_phone || '—'], ['Tickets', lines.join(', ')], ['Total', amount]];
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111827;background:#f3f4f6;padding:24px">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden">
    <div style="background:${b.color};color:#fff;padding:16px 20px;font-weight:bold">New booking · ${escapeHtml(b.name)}</div>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:10px 20px;color:#6b7280;width:110px;border-bottom:1px solid #f3f4f6">${k}</td><td style="padding:10px 20px;border-bottom:1px solid #f3f4f6"><b>${escapeHtml(v)}</b></td></tr>`).join('')}</table>
    <div style="padding:16px 20px"><a href="${baseUrl}/admin" style="color:${b.color}">Open admin</a></div></div></body></html>`;
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\n${baseUrl}/admin`;
  return deliver({ from: b.from, to, replyTo: order.buyer_email, subject, text, html, attachments: [], inline: [] }, `notice-${order.ref}`);
}

async function deliver(msg, outboxName) {
  if (process.env.RESEND_API_KEY) { await sendResend(msg); return 'resend'; }
  if (process.env.SMTP_HOST) { await sendSmtp(msg); return 'smtp'; }
  const dir = ensureDir(path.join(DATA_DIR, 'outbox'));
  fs.writeFileSync(path.join(dir, `${outboxName}.html`), `<!-- To: ${msg.to} | Subject: ${msg.subject} -->\n${msg.html}`);
  return 'outbox';
}

// New enquiry from the promotion page -> platform inbox
async function sendLead(lead) {
  const to = process.env.LEADS_EMAIL || process.env.ORDER_NOTIFY_EMAIL;
  if (!to) return null;
  const b = brandInfo(null);
  const rows = [['Name', lead.name], ['Organisation', lead.organisation || '—'], ['Email', lead.email], ['Phone', lead.phone || '—'], ['Events per year', lead.events_per_year || '—'], ['Message', lead.message || '—']];
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111827;background:#f3f4f6;padding:24px"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden">
    <div style="background:#4f46e5;color:#fff;padding:16px 20px;font-weight:bold">New organiser enquiry · DBS Tickets</div>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:10px 20px;color:#6b7280;width:130px;vertical-align:top;border-bottom:1px solid #f3f4f6">${k}</td><td style="padding:10px 20px;border-bottom:1px solid #f3f4f6;white-space:pre-wrap"><b>${escapeHtml(v)}</b></td></tr>`).join('')}</table></div></body></html>`;
  return deliver({ from: b.from, to, replyTo: lead.email, subject: `New organiser enquiry: ${lead.organisation || lead.name}`, text: rows.map(([k, v]) => `${k}: ${v}`).join('\n'), html, attachments: [], inline: [] }, `lead-${Date.now()}`);
}

module.exports = { sendTickets, sendOrderNotice, sendLead, buildMime };
