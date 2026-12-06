#!/usr/bin/env python3
"""Build the static PrompterCam site into ./site

Usage: python3 build.py [BASE_URL]
  BASE_URL  e.g. https://promptercam.pages.dev/  (enables canonical, hreflang, sitemap, og:image)
"""
import html, json, os, re, shutil, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
SRC, OUT = os.path.join(HERE, 'src'), os.path.join(HERE, 'site')
BASE = (sys.argv[1] if len(sys.argv) > 1 else '').strip()
if BASE and not BASE.endswith('/'):
    BASE += '/'

I18N = json.load(open(os.path.join(SRC, 'i18n.json'), encoding='utf-8'))
TPL = open(os.path.join(SRC, 'app.html'), encoding='utf-8').read()
LANGS = ['en', 'zh', 'es', 'ar', 'id', 'pt', 'fr', 'ja', 'ru', 'ko']
HTML_LANG = {'ko': 'ko', 'en': 'en', 'zh': 'zh-CN', 'es': 'es', 'ar': 'ar', 'id': 'id', 'pt': 'pt-BR', 'fr': 'fr', 'ja': 'ja', 'ru': 'ru'}
HREFLANG = {'ko': 'ko', 'en': 'en', 'zh': 'zh-Hans', 'es': 'es', 'ar': 'ar', 'id': 'id', 'pt': 'pt', 'fr': 'fr', 'ja': 'ja', 'ru': 'ru'}
OG_LOCALE = {'ko': 'ko_KR', 'en': 'en_US', 'zh': 'zh_CN', 'es': 'es_ES', 'ar': 'ar_AR', 'id': 'id_ID', 'pt': 'pt_BR', 'fr': 'fr_FR', 'ja': 'ja_JP', 'ru': 'ru_RU'}
A = lambda s: html.escape(s, quote=True)


def seo(lang, path):
    L = I18N[lang]
    out = [
        '<meta property="og:type" content="website">',
        '<meta property="og:site_name" content="PrompterCam">',
        f'<meta property="og:title" content="{A(L["metaTitle"])}">',
        f'<meta property="og:description" content="{A(L["metaDesc"])}">',
        f'<meta property="og:locale" content="{OG_LOCALE[lang]}">',
        '<meta name="twitter:card" content="summary_large_image">',
    ]
    ld = {"@context": "https://schema.org", "@type": "WebApplication", "name": "PrompterCam",
          "applicationCategory": "MultimediaApplication", "operatingSystem": "Any", "browserRequirements": "Requires a camera and a modern browser",
          "description": L["metaDesc"], "inLanguage": HREFLANG[lang], "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"}}
    if BASE:
        url = BASE + path
        out.append(f'<link rel="canonical" href="{url}">')
        for l in LANGS:
            out.append(f'<link rel="alternate" hreflang="{HREFLANG[l]}" href="{BASE}{l}/">')
        out.append(f'<link rel="alternate" hreflang="x-default" href="{BASE}">')
        out += [f'<meta property="og:url" content="{url}">',
                f'<meta property="og:image" content="{BASE}og.png">',
                '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">',
                f'<meta name="twitter:image" content="{BASE}og.png">']
        ld["url"] = url
    out.append('<script type="application/ld+json">' + json.dumps(ld, ensure_ascii=False).replace('</', '<\\/') + '</script>')
    return '\n'.join(out)


def page(lang, preset, root, path):
    L = I18N[lang]
    s = TPL
    s = re.sub(r'%%t:(\w+)%%', lambda m: A(L[m.group(1)]), s)
    s = (s.replace('%%LANG%%', HTML_LANG[lang]).replace('%%DIR%%', 'rtl' if lang == 'ar' else 'ltr')
          .replace('%%PRESET%%', preset).replace('%%ROOT%%', root)
          .replace('%%TITLE%%', A(L['metaTitle'])).replace('%%DESC%%', A(L['metaDesc']))
          .replace('%%HEAD_SEO%%', seo(lang, path))
          .replace('%%I18N%%', json.dumps(I18N, ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/')))
    left = re.findall(r'%%[A-Za-z_:]+%%', s)
    assert not left, left
    return s


def font(size, weight='Bold'):
    for p in [f'/usr/share/fonts/opentype/inter/Inter-{weight}.otf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf']:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def draw_mark(d, x0, y0, s):
    """Prompter mark inside a square of size s at (x0,y0)."""
    u = s / 512
    r = lambda a, b, c, e: (x0 + a * u, y0 + b * u, x0 + c * u, y0 + e * u)
    d.ellipse(r(242, 60, 270, 88), fill=(10, 10, 10), outline=(70, 70, 76), width=max(1, int(4 * u)))
    for (y, w, a) in [(128, 300, 120), (176, 250, 150)]:
        d.rounded_rectangle(r(256 - w / 2, y, 256 + w / 2, y + 26), radius=13 * u, fill=(255, 255, 255, a))
    d.rounded_rectangle(r(70, 218, 442, 294), radius=18 * u, fill=(255, 210, 63, 255))
    d.rounded_rectangle(r(120, 243, 392, 269), radius=13 * u, fill=(20, 20, 22, 255))
    for (y, w, a) in [(330, 280, 150), (378, 210, 110)]:
        d.rounded_rectangle(r(256 - w / 2, y, 256 + w / 2, y + 26), radius=13 * u, fill=(255, 255, 255, a))
    d.ellipse(r(226, 420, 286, 480), fill=(255, 59, 48, 255), outline=(255, 255, 255, 255), width=max(1, int(6 * u)))


def icon(size, maskable=False, rounded=True):
    im = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(im, 'RGBA')
    if maskable or not rounded:
        d.rectangle((0, 0, size, size), fill=(20, 20, 22, 255))
    else:
        d.rounded_rectangle((0, 0, size - 1, size - 1), radius=size * .22, fill=(20, 20, 22, 255))
    if maskable:
        pad = size * .14
        draw_mark(d, pad, pad, size - 2 * pad)
    else:
        draw_mark(d, 0, 0, size)
    return im


def og_image(path):
    W, H = 1200, 630
    im = Image.new('RGB', (W, H), (11, 11, 13))
    glow = Image.new('RGB', (W, H), (11, 11, 13))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((520, -380, 1500, 520), fill=(52, 46, 32))
    im = Image.blend(im, glow.filter(ImageFilter.GaussianBlur(120)), 1.0)
    d = ImageDraw.Draw(im, 'RGBA')
    d.text((80, 170), 'PrompterCam', font=font(96, 'Bold'), fill=(255, 255, 255))
    d.text((84, 292), 'Free selfie teleprompter & recorder', font=font(40, 'Medium'), fill=(235, 235, 235))
    d.text((84, 350), 'Runs in your browser · no install · 10 languages', font=font(30, 'Regular'), fill=(255, 210, 63))
    # phone
    px, py, pw, ph = 840, 70, 280, 500
    scr = Image.new('RGB', (pw, ph), (36, 34, 31))
    sd = ImageDraw.Draw(scr)
    sd.ellipse((70, 250, 210, 390), fill=(58, 56, 52))
    sd.pieslice((20, 380, 260, 620), 180, 360, fill=(58, 56, 52))
    mask = Image.new('L', (pw, ph), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, pw - 1, ph - 1), radius=46, fill=255)
    im.paste(scr, (px, py), mask)
    d = ImageDraw.Draw(im, 'RGBA')
    d.rounded_rectangle((px, py, px + pw, py + ph), radius=46, outline=(90, 88, 84), width=4)
    d.ellipse((px + pw / 2 - 9, py + 18, px + pw / 2 + 9, py + 36), fill=(8, 8, 8))
    for i, w in enumerate([200, 160, 220]):
        d.rounded_rectangle((px + pw / 2 - w / 2, py + 70 + i * 26, px + pw / 2 + w / 2, py + 84 + i * 26), radius=7, fill=(255, 255, 255, 120))
    d.rectangle((px + 4, py + 150, px + pw - 4, py + 186), fill=(255, 210, 63, 60))
    d.line((px + 4, py + 150, px + pw - 4, py + 150), fill=(255, 210, 63), width=2)
    d.line((px + 4, py + 186, px + pw - 4, py + 186), fill=(255, 210, 63), width=2)
    d.rounded_rectangle((px + 40, py + 161, px + pw - 40, py + 175), radius=7, fill=(255, 255, 255, 240))
    for i, w in enumerate([210, 170]):
        d.rounded_rectangle((px + pw / 2 - w / 2, py + 204 + i * 26, px + pw / 2 + w / 2, py + 218 + i * 26), radius=7, fill=(255, 255, 255, 150))
    d.ellipse((px + pw / 2 - 26, py + ph - 70, px + pw / 2 + 26, py + ph - 18), fill=(255, 59, 48), outline=(255, 255, 255), width=4)
    im.save(path, optimize=True)


def main():
    if os.path.exists(OUT):
        shutil.rmtree(OUT)
    os.makedirs(OUT)
    open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8').write(page('en', '', '', ''))
    for l in LANGS:
        os.makedirs(os.path.join(OUT, l))
        open(os.path.join(OUT, l, 'index.html'), 'w', encoding='utf-8').write(page(l, l, '../', l + '/'))
    icon(512).save(os.path.join(OUT, 'icon-512.png'), optimize=True)
    icon(192).save(os.path.join(OUT, 'icon-192.png'), optimize=True)
    icon(512, maskable=True).save(os.path.join(OUT, 'icon-maskable-512.png'), optimize=True)
    icon(180, rounded=False).convert('RGB').save(os.path.join(OUT, 'apple-touch-icon.png'), optimize=True)
    icon(32).save(os.path.join(OUT, 'favicon-32.png'), optimize=True)
    og_image(os.path.join(OUT, 'og.png'))
    manifest = {
        "name": "PrompterCam — Selfie Teleprompter", "short_name": "PrompterCam",
        "description": I18N['en']['metaDesc'], "start_url": "./", "scope": "./", "display": "standalone",
        "orientation": "any", "background_color": "#000000", "theme_color": "#000000", "lang": "en", "dir": "auto",
        "categories": ["photo", "productivity", "utilities"],
        "icons": [{"src": "icon-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "icon-512.png", "sizes": "512x512", "type": "image/png"},
                  {"src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}]}
    json.dump(manifest, open(os.path.join(OUT, 'manifest.webmanifest'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    robots = 'User-agent: *\nAllow: /\n' + (f'Sitemap: {BASE}sitemap.xml\n' if BASE else '')
    open(os.path.join(OUT, 'robots.txt'), 'w').write(robots)
    # Cloudflare Pages headers
    open(os.path.join(OUT, '_headers'), 'w').write(
        "/*\n  Permissions-Policy: camera=(self), microphone=(self), display-capture=()\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n"
        "/*.png\n  Cache-Control: public, max-age=604800\n")
    if BASE:
        alts = ''.join(f'<xhtml:link rel="alternate" hreflang="{HREFLANG[l]}" href="{BASE}{l}/"/>' for l in LANGS) + f'<xhtml:link rel="alternate" hreflang="x-default" href="{BASE}"/>'
        urls = ''.join(f'<url><loc>{BASE}{p}</loc>{alts}</url>' for p in [''] + [l + '/' for l in LANGS])
        open(os.path.join(OUT, 'sitemap.xml'), 'w', encoding='utf-8').write(
            '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' + urls + '</urlset>\n')
        from urllib.parse import urlparse
        rp = urlparse(BASE).path or '/'
        open(os.path.join(OUT, '404.html'), 'w', encoding='utf-8').write(
            f'<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>PrompterCam</title><meta http-equiv="refresh" content="0;url={rp}"><a href="{rp}">PrompterCam</a></html>\n')
    print('built', OUT, 'BASE=' + (BASE or '(none)'))


if __name__ == '__main__':
    main()
