# PrompterCam

A teleprompter that runs in the browser. The script scrolls over the live selfie camera so you can read naturally and record in one take. 8 languages, installable as an app (PWA), hosted on Cloudflare Pages.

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

Planned pricing: $3.99/month · $24.99/year · $39.99 lifetime.

- Tier limits live in `src/app.html` (`FREE`, `needsPro`, `PRICE`).
- Paste a checkout link (e.g. Paddle) into `CHECKOUT_URL` to enable the "Get Pro" button.
- Pro is currently checked on the device only (`localStorage` key `pc.pro`). Before charging money, verify purchases on a server (e.g. Cloudflare Workers + KV) — anything in the browser can be bypassed.
- Owner preview: open the site with `?pro=preview` to unlock Pro in that tab, `?pro=off` to turn it off.

## Project layout

```
src/app.html      app template (UI, styles, logic)
src/i18n.json     all text in 8 languages: en, zh, es, ar (RTL), id, pt, fr, ko
build.py          builds site/  →  python3 build.py https://promptercam.pages.dev/
site/             deployable output (committed)
  index.html        auto-detects the visitor's language
  en/ zh/ es/ ar/ id/ pt/ fr/ ko/   one page per language (SEO, hreflang)
  manifest.webmanifest, icon-*.png, og.png, robots.txt, sitemap.xml, _headers
```

Each page is one self-contained HTML file. `build.py` needs Python 3 and Pillow.

## Deploy on Cloudflare Pages

1. Cloudflare dashboard → **Workers & Pages** → **Create application** → **Pages** → **Connect to Git**.
2. Pick `praiser0852-sys/prompter-cam`.
3. Project name `promptercam`, production branch `main`.
4. Framework preset **None**, build command **empty** (or `exit 0`), build output directory **`site`**.
5. **Save and Deploy** → `https://promptercam.pages.dev`.

Every push to `main` redeploys automatically. If the project gets a different address, rebuild with that address (`python3 build.py <url>`) so canonical links and the sitemap point to it.

The camera only works over **https**, which Cloudflare provides.
