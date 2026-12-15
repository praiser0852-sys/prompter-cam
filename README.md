# PrompterCam

A teleprompter that runs in the browser. The script scrolls over the live selfie camera so you can read naturally and record in one take. 10 languages, installable as an app (PWA), hosted on Cloudflare.

셀카 화면 위로 대본이 흐르는 웹 텔레프롬프터입니다. 설치 없이 브라우저에서 읽고 바로 녹화합니다.

## Free vs Pro

| | Free | Pro |
|---|---|---|
| Scrolling prompter over the camera, speed, reading guide, countdown | ✓ | ✓ |
| Voice follow: the script moves only while you speak (mic button in the speed bar; sound level only, processed on the device) | ✓ | ✓ |
| Open / save TXT scripts | ✓ | ✓ |
| Recording without watermark, save / share | ✓ | ✓ |
| Recording resolution | up to 1080p | up to 4K |
| Frame rate | 24 / 30 fps | up to 60 fps |
| Quality | Standard, High | + Max |
| Exact-size recording (aspect ratio, burned-in text, mirrored output) | — | ✓ |
| Word follow: speech recognition finds the line you are reading (not while recording; audio goes to the browser's speech service) | — | ✓ |
| Saved scripts | 3 | Unlimited |
| Text colors | 7 presets | Any color |
| Mirror text (beam-splitter rigs) | — | ✓ |
| Phone remote, script sync | — | planned |

Pricing: $4.99/month · $19.99/year · $49.99 lifetime; in Korea ₩5,900 · ₩19,900 · ₩49,900 (Paddle country price overrides for KR, which also unlock KakaoPay, Naver Pay, Samsung Pay and Korean local cards). Paddle localizes the rest at checkout.

Checkout opens as Paddle's one-page overlay (email and payment on one screen, wallets such as Apple Pay and Google Pay at the top when enabled). Plan prices come from one `Paddle.PricePreview` call (tax-inclusive, in the visitor's currency by IP; a shimmer shows while it loads). If the preview fails, USD prices are shown with a note that checkout may use local currency.

- Tier limits live in `src/app.html` (`FREE`, `needsPro`, `PRICE`).
- Purchases are verified on the server (`worker/index.js`, see below). The app keeps the result for 7 days offline.
- Owner preview: `?pro=preview` unlocks Pro in that tab, `?pro=off` turns it off. Dev build only (`python3 build.py --dev`); the release build that gets deployed does not contain it.

## Payments (Paddle Billing + Cloudflare D1)

Paddle is the Merchant of Record: it charges the customer, handles sales tax/VAT, receipts and refunds. The Worker only records who has Pro.

| Route | What it does |
|---|---|
| `GET /api/config` | Public settings for the app (client token, price IDs, whether payments are ready) |
| `POST /api/paddle/webhook` | Paddle events (signature-checked, idempotent) → updates entitlements |
| `POST /api/claim` | After checkout: confirms the transaction with Paddle, returns a sign-in token + license key |
| `GET /api/me` | Current entitlement for the signed-in device |
| `POST /api/restore` | Restore Pro on another device with the license key |
| `POST /api/restore/start` | Email-code restore, step 1: `{email, lang}` → always `{ok:true}`; if the email bought Pro, a 6-digit code (10 min) is mailed |
| `POST /api/restore/verify` | Email-code restore, step 2: `{email, code}` → signs this device in (same response as `/api/restore`) |
| `POST /api/portal` | Link to Paddle's customer portal (cancel, change card, invoices) |
| `POST /api/logout` | Sign this device out |

Setup:

1. `wrangler.jsonc` → fill `PADDLE_CLIENT_TOKEN`, `PRICE_MONTHLY`, `PRICE_YEARLY`, `PRICE_LIFETIME`. Keep `PADDLE_ENV` as `sandbox` until the live account is approved.
2. Worker → Settings → Variables and Secrets → add **secrets** `PADDLE_API_KEY` and `PADDLE_WEBHOOK_SECRET` (never commit them).
3. Paddle → Developer tools → Notifications → destination `https://<site>/api/paddle/webhook`, events `transaction.*`, `subscription.*`, `adjustment.*`.
4. The D1 database `promptercam` is created on first deploy; tables are created on first request.

`GET /api/config` returns only public settings (client token, price IDs, and whether payments are ready). Names of missing secrets are written to the Worker logs, not to the response.

### Email-code restore

In the Pro sheet, "Restore purchase" offers the license key **or** the purchase email: the user enters the email, gets a 6-digit code by mail and enters it. Codes are valid 10 minutes, allow 5 wrong tries, are single-use, and are stored only as keyed hashes (the email is stored hashed too). Limits: one new code per minute and 5 per hour per email; per IP 20 code requests and 40 code checks per hour. After checkout the Pro sheet opens showing the license key and notes that the purchase email can restore Pro too.

The popup hint under the buy button ("finish paying in the new pop-up window…") is shown whenever checkout is available.

Sending mail needs a sender on **your own domain** (`EMAIL_FROM`), plus one of:

- **Cloudflare Email Service**: add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`; the domain must use Cloudflare DNS and be onboarded to Email Sending. Sending to any recipient needs the Workers Paid plan (the Free plan only sends to verified destination addresses).
- **Resend**: add the secret `RESEND_API_KEY` in the dashboard; verify the sending domain in Resend.

`EMAIL_PROVIDER` (`cloudflare` / `resend`) optionally picks one. Until one is configured, both endpoints still answer normally and the Worker only logs that mail is off; license-key restore keeps working. `workers.dev` alone cannot send mail.

## Offline and install

`site/sw.js` (generated by `build.py`, versioned per build) caches the app shell and the pages you open, so the app installs as a PWA and opens without internet. Pages are network-first; `/api/*` and other sites are never cached.

## Free Pro codes

Single-use codes (`PROMO-XXXX-XXXX-XXXX`) that give lifetime Pro without payment, for testers, reviewers or giveaways.

- Issue: `node scripts/new-pro-codes.mjs 3 "note"` prints the codes and one SQL line; run that line on the production D1 (`npx wrangler d1 execute promptercam --remote --command "…"`). Only SHA-256 hashes are stored; the codes themselves are kept nowhere, so save them when you issue them.
- Use: in the app, Pro → "Restore purchase · Pro code" box. `POST /api/redeem` checks the code, creates an account with a license key and lifetime Pro, and marks the code used in one transaction. 20 attempts per IP per hour.
- Logs: each attempt writes `{"evt":"pro_code_redeem","ok":…,"reason":…}` to Workers Logs (no code in it).
- Check usage: `SELECT note, created_at, redeemed_at FROM pro_codes;`

## Legal pages

`/legal/terms/`, `/legal/privacy/`, `/legal/refund/` (Korean + English, built from `src/legal/`).

Seller details live in `src/legal/seller.json`. Currently an individual seller with an email contact only. The seller line (“HB Koo · Individual seller · Contact: email”) and the Paddle Merchant of Record line appear on all three pages, in their footers and in the app footer (10 languages). Optional fields (`representative`, `bizRegNo`, `mailOrderNo`, `address`, `phone`) are hidden while empty; after business registration, set `sellerType` to `business`, fill them in and rebuild, and they show up everywhere automatically.

## Project layout

```
src/app.html      app template (UI, styles, logic)
src/legal/        terms, privacy, refund (ko + en) and seller.json
worker/index.js   payment API (Cloudflare Worker + D1 + Paddle)
src/i18n.json     all text in 10 languages: en, zh, es, ar (RTL), id, pt, fr, ja, ru, ko
src/security-headers.json  CSP and other security headers (used by _headers and the Worker)
build.py          release build → site/      python3 build.py https://prompter-cam.praiser0852.workers.dev/
                  dev build     → build-dev/ python3 build.py https://prompter-cam.praiser0852.workers.dev/ --dev
site/             deployable output (committed, release build)
  index.html        auto-detects the visitor's language
  en/ zh/ es/ ar/ id/ pt/ fr/ ja/ ru/ ko/   one page per language (SEO, hreflang)
  legal/terms/ legal/privacy/ legal/refund/
  app.<hash>.js      the app script, shared by every page (cached for a year; new name on every change)
  manifest.webmanifest, icon-*.png, og.png, robots.txt, sitemap.xml, _headers, sw.js
```

`build.py` needs Python 3 and Pillow; the release build also needs Node and esbuild (`npm i -g esbuild`, or set `ESBUILD_PATH`).

## Release build and checks

- **Release** (default, into `site/`): JS, CSS and HTML minified, local names shortened, `console` calls, comments and dev-only code (owner preview) removed, no source maps.
- **Dev** (`--dev`, into `build-dev/`, not committed): readable code with console output and the owner preview.

Every build ends with checks and fails (exit code 1) if any is not true:

- the app script calls `Paddle.PricePreview`, and the `priceLocal` text is present for all 10 languages
- `PADDLE_CLIENT_TOKEN` (test_/live_ matching `PADDLE_ENV`) and the three `pri_…` price IDs are set in `wrangler.jsonc`, exposed by `/api/config`, and passed to `Paddle.Initialize` and the checkout
- no Paddle API key, webhook secret or private key anywhere in the output or the source, and only public vars in `wrangler.jsonc`
- no inline scripts or inline event handlers (CSP), no source maps, the copyright line on every page
- release only: no `console` calls, no dev-only code, no HTML comments

## Security

All requests go through the Worker first (`run_worker_first: true`):

- **Host lock**: requests for any host not in `ALLOWED_HOSTS` (in `wrangler.jsonc`, comma-separated; `*.example.com` and `*-prefix` patterns allowed) get 403. Add your own domain there when you connect it. Production `ALLOWED_HOSTS` stays limited to `prompter-cam.praiser0852.workers.dev`. Preview URLs (`<id>-prompter-cam.praiser0852.workers.dev`) are allowed only in the `previews` block, so `npx wrangler preview` and Workers Builds preview URLs can be opened without unlocking production.
- **Payment API**: `/api/claim`, `/api/restore`, `/api/restore/start`, `/api/restore/verify`, `/api/portal`, `/api/logout` require an `Origin` from an allowed host; GET calls are refused when the browser marks them cross-site. The Paddle webhook is verified by its HMAC signature instead. `/api/config` no longer lists missing settings; those names go to the Worker logs only.
- **Headers** on every response (from `src/security-headers.json`, also written to `site/_headers`): `Content-Security-Policy` (self, Paddle checkout/API/CDN, font CDNs; `frame-ancestors 'none'`), `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin-allow-popups` (Paddle opens pop-ups for Apple Pay on unverified domains and for PayPal), `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`.
- Public by design: the Paddle client token and price IDs. Secrets (`PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`) live only in the Cloudflare dashboard.

## Deploy on Cloudflare (Workers static assets)

`wrangler.jsonc` serves the `site/` folder as static assets through `worker/index.js`, which also runs the payment API under `/api/*`.

1. Cloudflare dashboard → **Workers & Pages** → **Create application** → **Import a repository** → `praiser0852-sys/prompter-cam`.
2. Project name `prompter-cam` (must match `name` in `wrangler.jsonc`), build command empty, deploy command `npx wrangler deploy`.
3. **Deploy** → `https://prompter-cam.praiser0852.workers.dev`.

Every push to `main` redeploys automatically. If the site moves to another address (e.g. a custom domain), rebuild with it (`python3 build.py <url>`) so canonical links and the sitemap point there, and add the domain to `ALLOWED_HOSTS`.

The camera only works over **https**, which Cloudflare provides.
