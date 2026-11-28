# DBS Tickets

Event ticketing for DBS Group: people book online and pay by card, get their QR e-tickets by email, and door staff scan the tickets on their phones.

**No dependencies.** It runs on plain Node.js 22+ (built-in SQLite, crypto and QR generation), so there is no `npm install` step and no packages to keep updated.

## Features

- **Public site:** list of events, event pages with several ticket types (price, capacity, max per order, sales start and end), and checkout.
- **Payments:** Stripe Checkout, with a pluggable payment layer (`lib/payments/`). Add DPayments by finishing `dpayments.js`. Free tickets skip payment.
- **No overselling:** seats are held for 31 minutes while the buyer pays, and expired holds are released automatically.
- **E-tickets:** one QR code per person, sent by email as inline images plus PNG attachments, with a personal ticket page to view, download or print.
- **Door scanner** (`/scan`): phone camera scanning with green, orange and red full-screen results, a beep and a vibration. Codes can also be typed in manually. An optional "confirm before admit" mode is available. A ticket only works once, so a second scan shows when it was first scanned and by whom.
- **Admin** (`/admin`):
  - events, ticket types and orders
  - live check-in stats and recent scans
  - attendee CSV export
  - resend tickets, or cancel an order with a Stripe refund
  - free guest-list (comp) tickets
  - staff accounts (admin or scanner-only)
- **White-label:** set the brand name, colour and logo in `.env` and run one copy of the app per client.

## Brands (master portal)

One system runs many brands. The platform owner manages them at **`/master`**:

- **Brand setup:** create a brand with its name, short name, colour, logo, currency, contact and alert emails, and first admin.
- **Platform fee:** set per brand as a % plus a fixed amount per paid ticket. The fee is recorded on every paid order.
- **Brand access:** suspend a brand to close its site and lock out its staff, or delete a brand that has no events.
- **Open admin:** work inside any brand's admin.
- **Reporting:** sales and fees across all brands.

Each brand's site lives at `https://tickets.dbsgroup.io/b/<short-name>`, and optionally on its own domain. To add a domain, set it on the brand, add it in Hostinger as a parked/alias domain of the tickets website, and point its DNS there.

Brand admins log in at their brand's `/login`. They only ever see their own events, orders, staff and scanners. Ticket emails are sent from the platform mailbox under the brand's name, and replies go to the brand's contact email.

## Try it locally

```bash
cp .env.example .env      # then set NODE_ENV=development, PAYMENT_PROVIDER=test, BASE_URL=http://localhost:3000
npm start                 # http://localhost:3000  — admin at /admin, scanner at /scan
```

In test mode, payments are simulated and emails are saved to `data/outbox/` so you can open them.

## Deploy on the Hostinger VPS

1. **Upload the code:** push it to GitHub (for example `satis4eva/dbs-tickets`), then `git clone` it on the VPS. Check `node -v` is 22.5 or newer; if it isn't, install it with `nvm install 22`.
2. **Configure:** `cp .env.example .env` and fill it in. Set `BASE_URL` to the public https address, because it's what the QR codes contain.
3. **Run it:** `pm2 start npm --name dbs-tickets -- start && pm2 save`. Use a different `PORT` from Lifetone and InvoiceFlow.
4. **Nginx and HTTPS:** proxy a subdomain such as `tickets.dbsgroup.io` to the port, and add `proxy_set_header X-Forwarded-Proto $scheme;`. Then run `certbot --nginx -d tickets.dbsgroup.io`. **HTTPS is required**, because phone browsers only allow camera access on https.
5. **Stripe:**
   - In Dashboard → Developers → API keys, copy the secret key into `STRIPE_SECRET_KEY`.
   - In Webhooks, add an endpoint `https://tickets.dbsgroup.io/api/webhooks/stripe` with these events: `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed`.
   - Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.
6. **Email:** choose one of these:
   - **Resend:** set `RESEND_API_KEY` and verify the sending domain in Resend.
   - **Hostinger mailbox:** set `SMTP_HOST=smtp.hostinger.com`, `SMTP_PORT=465`, and set `SMTP_USER`/`SMTP_PASS` to that mailbox. `EMAIL_FROM` must use that mailbox address.
7. **First login:** the admin account in `ADMIN_EMAIL`/`ADMIN_PASSWORD` is created on first start. Log in at `/admin`, change the password by creating a new admin, and add your door staff under **Staff**.
8. **Backups:** all data lives in `data/tickets.db`. Back it up nightly, for example with `sqlite3 data/tickets.db ".backup /backups/tickets-$(date +%F).db"`.

## Running an event

1. Go to Admin → **New event** → add ticket types → **Publish**, then share the link `/e/<slug>`.
2. On the day, door staff log in on their phones at `/scan`, pick the event and tap **Start camera scanning**.
   - Several staff can scan at once, and a ticket can never be admitted twice.
   - If someone's phone screen is cracked or dim, type the 8-character code printed under their QR.
3. Watch arrivals live on the event's **Overview** tab.

## Adding DPayments

Implement the four functions in `lib/payments/dpayments.js`: `createCheckout`, `checkStatus`, `parseWebhook` and `refund`. Then set `PAYMENT_PROVIDER=dpayments`. Its webhook URL is `/api/webhooks/dpayments`. Nothing else needs to change.

## Code layout

```
server.js               routes (public, admin, scanner, webhooks)
lib/db.js               SQLite schema
lib/orders.js           holds, fulfilment, ticket issue, check-in logic
lib/qr.js               QR code generator (PNG + SVG)
lib/email.js            ticket email (Resend / SMTP / outbox)
lib/payments/*.js       stripe, dpayments (stub), test
public/                 pages + assets (no build step)
scripts/create-user.js  add a user from the command line
```
