# PrompterCam

A teleprompter that runs in the browser. The script scrolls over the live selfie camera so you can read naturally and record in one take. 10 languages, installable as an app (PWA), hosted on Cloudflare.

셀카 화면 위로 대본이 흐르는 웹 텔레프롬프터입니다. 설치 없이 브라우저에서 읽고 바로 녹화합니다.

## Free vs Pro

| | Free | Pro |
|---|---|---|
| Scrolling prompter over the camera, speed, reading guide, countdown | ✓ | ✓ |
| Open / save TXT scripts | ✓ | ✓ |
| Recording without watermark, save / share | ✓ | ✓ |
| Recording resolution | up to 1080p | up to 4K |
| Frame rate | 24 / 30 fps | up to 60 fps |
| Quality | Standard, High | + Max |
| Exact-size recording (aspect ratio, burned-in text, mirrored output) | — | ✓ |
| Saved scripts | 3 | Unlimited |
| Text colors | 7 presets | Any color |
| Mirror text (beam-splitter rigs) | — | ✓ |
| Voice-follow scrolling, phone remote, script sync | — | planned |

Pricing: $5.99/month · $24.99/year · $69.99 lifetime (localized by Paddle at checkout).

- Tier limits live in `src/app.html` (`FREE`, `needsPro`, `PRICE`).
- Purchases are verified on the server (`worker/index.js`, see below). The app keeps the result for 7 days offline.
- Owner preview: `?pro=preview` unlocks Pro in that tab, `?pro=off` turns it off. Disabled when `PADDLE_ENV` is `production`.

## Payments (Paddle Billing + Cloudflare D1)

Paddle is the Merchant of Record: it charges the customer, handles sales tax/VAT, receipts and refunds. The Worker only records who has Pro.

| Route | What it does |
|---|---|
| `GET /api/config` | Public settings for the app (client token, price IDs, whether payments are ready) |
| `POST /api/paddle/webhook` | Paddle events (signature-checked, idempotent) → updates entitlements |
| `POST /api/claim` | After checkout: confirms the transaction with Paddle, returns a sign-in token + license key |
| `GET /api/me` | Current entitlement for the signed-in device |
| `POST /api/restore` | Restore Pro on another device with the license key |
| `POST /api/portal` | Link to Paddle's customer portal (cancel, change card, invoices) |
| `POST /api/logout` | Sign this device out |

Setup:

1. `wrangler.jsonc` → fill `PADDLE_CLIENT_TOKEN`, `PRICE_MONTHLY`, `PRICE_YEARLY`, `PRICE_LIFETIME`. Keep `PADDLE_ENV` as `sandbox` until the live account is approved.
2. Worker → Settings → Variables and Secrets → add **secrets** `PADDLE_API_KEY` and `PADDLE_WEBHOOK_SECRET` (never commit them).
3. Paddle → Developer tools → Notifications → destination `https://<site>/api/paddle/webhook`, events `transaction.*`, `subscription.*`, `adjustment.*`.
4. The D1 database `promptercam` is created on first deploy; tables are created on first request.

`GET /api/config` lists anything still missing in `missing`.

## Legal pages

`/legal/terms/`, `/legal/privacy/`, `/legal/refund/` (Korean + English, built from `src/legal/`). Fill in the business details in `src/legal/seller.json` and rebuild — blank fields show as “[to be provided]”.

## Project layout

```
src/app.html      app template (UI, styles, logic)
src/legal/        terms, privacy, refund (ko + en) and seller.json
worker/index.js   payment API (Cloudflare Worker + D1 + Paddle)
src/i18n.json     all text in 10 languages: en, zh, es, ar (RTL), id, pt, fr, ja, ru, ko
build.py          builds site/  →  python3 build.py https://prompter-cam.praiser0852.workers.dev/
site/             deployable output (committed)
  index.html        auto-detects the visitor's language
  en/ zh/ es/ ar/ id/ pt/ fr/ ja/ ru/ ko/   one page per language (SEO, hreflang)
  legal/terms/ legal/privacy/ legal/refund/
  manifest.webmanifest, icon-*.png, og.png, robots.txt, sitemap.xml, _headers
```

Each page is one self-contained HTML file. `build.py` needs Python 3 and Pillow.

## Deploy on Cloudflare (Workers static assets)

`wrangler.jsonc` serves the `site/` folder as static assets and runs `worker/index.js` for `/api/*`.

1. Cloudflare dashboard → **Workers & Pages** → **Create application** → **Import a repository** → `praiser0852-sys/prompter-cam`.
2. Project name `prompter-cam` (must match `name` in `wrangler.jsonc`), build command empty, deploy command `npx wrangler deploy`.
3. **Deploy** → `https://prompter-cam.praiser0852.workers.dev`.

Every push to `main` redeploys automatically. If the site moves to another address (e.g. a custom domain), rebuild with it (`python3 build.py <url>`) so canonical links and the sitemap point there.

The camera only works over **https**, which Cloudflare provides.
