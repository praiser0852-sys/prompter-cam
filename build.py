#!/usr/bin/env python3
"""Build the static PrompterCam site.

Usage: python3 build.py [BASE_URL] [--dev]
  BASE_URL  e.g. https://prompter-cam.praiser0852.workers.dev/  (canonical, hreflang, sitemap, og:image)
  (default) release build into ./site — what gets deployed: JS/CSS/HTML minified, local names
            shortened, console calls and dev-only code removed, no source maps
  --dev     dev build into ./build-dev (not committed): readable code, console kept, owner preview
            (?pro=preview) available

Release minification uses esbuild (found via ESBUILD_PATH, `npm root -g`, or /opt/npm-tools).
The build ends with checks and exits with an error if any of them fail.
"""
import hashlib, html, json, os, re, shutil, subprocess, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ARGS = sys.argv[1:]
DEV = '--dev' in ARGS
_pos = [a for a in ARGS if not a.startswith('--')]
SRC, OUT = os.path.join(HERE, 'src'), os.path.join(HERE, 'build-dev' if DEV else 'site')
BASE = (_pos[0] if _pos else '').strip()
if BASE and not BASE.endswith('/'):
    BASE += '/'
SECURITY = json.load(open(os.path.join(SRC, 'security-headers.json'), encoding='utf-8'))
COPYRIGHT = '© 2026 Hamicho Koo. All rights reserved.'

I18N = json.load(open(os.path.join(SRC, 'i18n.json'), encoding='utf-8'))
TPL = open(os.path.join(SRC, 'app.html'), encoding='utf-8').read()
# The app script is served as its own file (app.<hash>.js) so the CSP needs no inline scripts.
_m = re.search(r'\n<script>\n(.*?)\n</script>\n', TPL, re.S)
assert _m, 'app script block not found in src/app.html'
TPL_JS, TPL = _m.group(1), TPL[:_m.start()] + '\n%%APPJS%%\n' + TPL[_m.end():]
APP_JS = None  # file name, set by build_app_js()
LANGS = ['en', 'zh', 'es', 'ar', 'id', 'pt', 'fr', 'ja', 'ru', 'ko']
HTML_LANG = {'ko': 'ko', 'en': 'en', 'zh': 'zh-CN', 'es': 'es', 'ar': 'ar', 'id': 'id', 'pt': 'pt-BR', 'fr': 'fr', 'ja': 'ja', 'ru': 'ru'}
HREFLANG = {'ko': 'ko', 'en': 'en', 'zh': 'zh-Hans', 'es': 'es', 'ar': 'ar', 'id': 'id', 'pt': 'pt', 'fr': 'fr', 'ja': 'ja', 'ru': 'ru'}
OG_LOCALE = {'ko': 'ko_KR', 'en': 'en_US', 'zh': 'zh_CN', 'es': 'es_ES', 'ar': 'ar_AR', 'id': 'id_ID', 'pt': 'pt_BR', 'fr': 'fr_FR', 'ja': 'ja_JP', 'ru': 'ru_RU'}
A = lambda s: html.escape(s, quote=True)


def find_esbuild():
    cands = [os.environ.get('ESBUILD_PATH', '')]
    try:
        cands.append(os.path.join(subprocess.run(['npm', 'root', '-g'], capture_output=True, text=True).stdout.strip(), 'esbuild'))
    except Exception:
        pass
    cands += ['/opt/npm-tools/node_modules/esbuild', os.path.join(HERE, 'node_modules', 'esbuild')]
    for c in cands:
        if c and os.path.exists(os.path.join(c, 'package.json')):
            return c
    raise SystemExit('release build needs esbuild: npm i -g esbuild, or set ESBUILD_PATH to its folder (or build with --dev)')


_ESBUILD = None


def esbuild(code, loader):
    """Minify JS or CSS. JS: shorter local names, console/debugger removed, comments removed, no source map."""
    global _ESBUILD
    _ESBUILD = _ESBUILD or find_esbuild()
    opts = {'loader': loader, 'minify': True, 'charset': 'utf8', 'legalComments': 'none', 'sourcemap': False}
    if loader == 'js':
        opts['drop'] = ['console', 'debugger']
    runner = ("const e=require(process.argv[1]);let s='';process.stdin.setEncoding('utf8');"
              "process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(e.transformSync(s,JSON.parse(process.argv[2])).code)}"
              "catch(x){console.error(x.message);process.exit(1)}})")
    r = subprocess.run(['node', '-e', runner, _ESBUILD, json.dumps(opts)], input=code.encode('utf-8'), capture_output=True)
    if r.returncode:
        raise SystemExit(f'esbuild ({loader}) failed: ' + r.stderr.decode('utf-8', 'replace')[:2000])
    return r.stdout.decode('utf-8').strip()


def minify_css_blocks(s):
    return re.sub(r'<style>(.*?)</style>', lambda m: '<style>' + esbuild(m.group(1), 'css') + '</style>', s, flags=re.S)


def minify_html(s):
    """Light HTML minify: comments, indentation and blank lines removed; text in textarea/pre kept as is."""
    keep = []
    s = re.sub(r'<(textarea|pre)\b.*?</\1>', lambda m: keep.append(m.group(0)) or f'\x00{len(keep) - 1}\x00', s, flags=re.S)
    s = re.sub(r'<!--(?!\[if).*?-->', '', s, flags=re.S)
    s = '\n'.join(ln.strip() for ln in s.split('\n') if ln.strip())
    return re.sub(r'\x00(\d+)\x00', lambda m: keep[int(m.group(1))], s) + '\n'


def release_html(s):
    return s if DEV else minify_html(minify_css_blocks(s))


def build_app_js():
    """Write app.<hash>.js (shared by every language page) and return its name."""
    js = (TPL_JS.replace('%%I18N%%', json.dumps(I18N, ensure_ascii=False, separators=(',', ':')))
          .replace('%%SELLER%%', json.dumps(public_seller(load_seller()), ensure_ascii=False)))
    js = re.sub(r'\b__DEV__\b', 'true' if DEV else 'false', js)
    if not DEV:
        js = esbuild(js, 'js')
    left = re.findall(r'%%[A-Za-z0-9_:]+%%', js)
    assert not left, left
    name = f"app.{hashlib.sha256(js.encode('utf-8')).hexdigest()[:10]}.js"
    open(os.path.join(OUT, name), 'w', encoding='utf-8').write(js + '\n')
    return name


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
    need = set(re.findall(r'%%t:(\w+)%%', s)) - set(L)
    if need:
        raise SystemExit(f'BUILD FAILED — src/i18n.json [{lang}] is missing: ' + ', '.join(sorted(need)))
    s = re.sub(r'%%t:(\w+)%%', lambda m: A(L[m.group(1)]), s)
    s = (s.replace('%%LANG%%', HTML_LANG[lang]).replace('%%DIR%%', 'rtl' if lang == 'ar' else 'ltr')
          .replace('%%PRESET%%', preset).replace('%%ROOT%%', root)
          .replace('%%TITLE%%', A(L['metaTitle'])).replace('%%DESC%%', A(L['metaDesc']))
          .replace('%%HEAD_SEO%%', seo(lang, path))
          .replace('%%APPJS%%', f'<script src="{root}{APP_JS}"></script>'))
    left = re.findall(r'%%[A-Za-z0-9_:]+%%', s)
    assert not left, left
    return release_html(s)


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


# ---------- 약관 · 개인정보처리방침 · 환불정책 ----------
LEGAL_DOCS = ['terms', 'privacy', 'refund']
LEGAL_TITLE = {'terms': ('이용약관', 'Terms of Service'), 'privacy': ('개인정보처리방침', 'Privacy Policy'),
               'refund': ('환불정책', 'Refund Policy')}
# Optional seller fields: hidden while empty, shown automatically once filled in seller.json.
SELLER_OPTIONAL = [('representative', '대표자', 'Representative'),
                   ('bizRegNo', '사업자등록번호', 'Business registration no.'),
                   ('mailOrderNo', '통신판매업 신고번호', 'Mail-order business registration no.'),
                   ('address', '주소', 'Address'), ('phone', '전화', 'Phone')]
SELLER_KIND = {'individual': ('개인 판매자', 'Individual seller'), 'business': ('사업자', 'Registered business')}
MOR = ('결제·청구·환불은 Paddle(Paddle.com Market Ltd)이 판매 대행(Merchant of Record)으로 처리합니다.',
       'Payments, billing and refunds are handled by Paddle (Paddle.com Market Ltd) as our Merchant of Record.')

# Fields that must be present: the seller name and a contact address (Paddle review requirement).
REQUIRED_SELLER = [('operator', '판매자명', 'Seller name'), ('email', '이메일', 'Email')]


def sv(seller, k):
    return (seller.get(k) or '').strip()


def seller_kind(seller, lang):
    ko, en = SELLER_KIND.get(sv(seller, 'sellerType') or 'individual', SELLER_KIND['individual'])
    return ko if lang == 'ko' else en


def seller_line(seller, lang):
    """'HB Koo · 개인 판매자 · 문의: email' — plus any optional business fields that are filled in."""
    from html import escape
    email = sv(seller, 'email')
    parts = [f'<b>{escape(sv(seller, "operator"))}</b>', seller_kind(seller, lang)]
    parts += [f'{ko if lang == "ko" else en} {escape(sv(seller, k))}' for k, ko, en in SELLER_OPTIONAL if sv(seller, k)]
    parts.append(('문의: ' if lang == 'ko' else 'Contact: ') + f'<a href="mailto:{escape(email)}">{escape(email)}</a>')
    return ' · '.join(parts)


def seller_block(seller, lang):
    return (f'<div class="seller"><p class="sline">{seller_line(seller, lang)}</p>'
            f'<p class="mor">{MOR[0] if lang == "ko" else MOR[1]}</p></div>')


def public_seller(seller):
    """Only what the app footer shows; empty optional fields are left out entirely."""
    out = {'type': sv(seller, 'sellerType') or 'individual', 'operator': sv(seller, 'operator'), 'email': sv(seller, 'email')}
    out.update({k: sv(seller, k) for k, _, _ in SELLER_OPTIONAL if sv(seller, k)})
    return out


def load_seller():
    seller = json.load(open(os.path.join(SRC, 'legal', 'seller.json'), encoding='utf-8'))
    if BASE and not sv(seller, 'siteUrl'):
        seller['siteUrl'] = BASE.rstrip('/')
    return seller


def legal_html(doc, lang, seller):
    from html import escape
    seller = dict(seller)
    if not sv(seller, 'privacyOfficer'):
        seller['privacyOfficer'] = sv(seller, 'operator')

    def val(k):
        v = sv(seller, k)
        if k == 'email':
            return f'<a href="mailto:{escape(v)}">{escape(v)}</a>'
        if k == 'siteUrl':
            return f'<a href="{escape(v)}">{escape(v)}</a>'
        return escape(v)
    body = open(os.path.join(SRC, 'legal', f'{doc}.{lang}.html'), encoding='utf-8').read()
    body = body.replace('{{seller}}', seller_block(seller, lang))
    for k in ['operator', 'email', 'privacyOfficer', 'siteUrl', 'effectiveDate']:
        body = body.replace('{{' + k + '}}', val(k))
    assert '{{' not in body, (doc, lang, body[body.index('{{'):][:40])
    return body


LEGAL_CSS = """:root{color-scheme:dark;--bg:#0b0b0d;--fg:#ececf0;--mute:#9a9aa6;--line:#2a2a31;--acc:#FFD23F}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.7 system-ui,-apple-system,'Segoe UI',Roboto,'Apple SD Gothic Neo','Noto Sans KR','Malgun Gothic',sans-serif}
main{max-width:760px;margin:0 auto;padding:20px 20px 64px}
nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:6px 0 18px;border-bottom:1px solid var(--line)}
nav .home{color:var(--fg);text-decoration:none;font-weight:700;margin-inline-end:auto;display:flex;align-items:center;gap:8px}
nav .home img{width:26px;height:26px;border-radius:7px}
nav .docs{display:flex;gap:16px;flex-wrap:wrap;width:100%;padding-top:6px}nav a.doc{color:var(--mute);text-decoration:none;font-size:14px}nav a.doc[aria-current]{color:var(--fg);font-weight:600}
.lang{display:flex;gap:4px;margin-inline-start:6px}
.lang button{background:#1b1b20;color:var(--mute);border:1px solid var(--line);border-radius:8px;padding:4px 10px;font:inherit;font-size:13px;cursor:pointer}
.lang button[aria-pressed=true]{color:#141414;background:var(--acc);border-color:var(--acc);font-weight:700}
h1{font-size:28px;line-height:1.3;margin:28px 0 4px}h2{font-size:18px;margin:30px 0 6px}
.meta{color:var(--mute);margin:0 0 18px;font-size:14px}
p,li{word-break:keep-all;overflow-wrap:anywhere}ul,ol{padding-inline-start:22px}
a{color:#8fc8ff}mark{background:rgba(255,210,63,.18);color:var(--acc);border-radius:4px;padding:0 4px}
table{width:100%;border-collapse:collapse;margin:10px 0;font-size:14px;line-height:1.55}
th,td{border:1px solid var(--line);padding:8px 10px;text-align:start;vertical-align:top;word-break:keep-all;overflow-wrap:anywhere}
th{background:#16161a;font-weight:600}
.seller{margin:10px 0;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:#121216}
.seller p{margin:0}.seller .mor{margin-top:6px;color:var(--mute);font-size:14px}
.js [data-l]{display:none}.js[data-show=ko] section[data-l=ko],.js[data-show=en] section[data-l=en]{display:block}
.js[data-show=ko] span[data-l=ko],.js[data-show=en] span[data-l=en]{display:inline}
html:not(.js) section[data-l=en]{border-top:1px solid var(--line);margin-top:40px}
footer{margin-top:44px;padding-top:16px;border-top:1px solid var(--line);color:var(--mute);font-size:14px;line-height:1.6}
footer p{margin:0 0 6px}footer a{color:inherit}
.copyline{margin-top:10px}"""


def legal_page(doc, seller):
    from html import escape
    ko_t, en_t = LEGAL_TITLE[doc]
    canon = f'<link rel="canonical" href="{BASE}legal/{doc}/">' if BASE else ''
    navdocs = ''.join(
        f'<a class="doc" href="../{d}/"{" aria-current=page" if d == doc else ""}><span data-l="ko">{LEGAL_TITLE[d][0]}</span><span data-l="en">{LEGAL_TITLE[d][1]}</span></a>'
        for d in LEGAL_DOCS)
    return f"""<!DOCTYPE html>
<html lang="en" data-show="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{en_t} · {ko_t} — PrompterCam</title>
<meta name="description" content="PrompterCam {en_t} / {ko_t}">
<meta name="theme-color" content="#000000">
{canon}
<link rel="icon" type="image/png" sizes="32x32" href="../../favicon-32.png">
<script src="../legal.js"></script>
<style>{LEGAL_CSS}</style>
</head>
<body>
<main>
<nav>
<a class="home" id="home" href="../../"><img src="../../icon-192.png" alt="">PrompterCam</a>
<div class="lang" role="group" aria-label="Language"><button type="button" data-set="ko">한국어</button><button type="button" data-set="en">English</button></div>
<div class="docs">{navdocs}</div>
</nav>
<section data-l="ko" lang="ko">
{legal_html(doc, 'ko', seller)}
</section>
<section data-l="en" lang="en">
{legal_html(doc, 'en', seller)}
</section>
<footer>
<p><span data-l="ko">PrompterCam · {seller_line(seller, 'ko')}</span><span data-l="en">PrompterCam · {seller_line(seller, 'en')}</span></p>
<p><span data-l="ko">{MOR[0]}</span><span data-l="en">{MOR[1]}</span></p>
<p><span data-l="ko">한국어와 영어 내용이 다를 때는 이용자에게 더 유리한 쪽을 따릅니다.</span><span data-l="en">If the Korean and English versions differ, the one more favourable to you applies.</span></p>
<p class="copyline">{COPYRIGHT}</p>
</footer>
</main>
</body>
</html>
"""


LEGAL_JS = """(function(){var d=document.documentElement;d.classList.add('js');
var q=new URLSearchParams(location.search).get('lang');
var l=q||(function(){try{return localStorage.getItem('pc.lang')}catch(e){return null}})()||(navigator.language||'en').slice(0,2);
d.dataset.app=%%LANGS%%.indexOf(q)>=0?q:'';d.dataset.show=l==='ko'?'ko':'en';d.lang=d.dataset.show;
function show(v){d.dataset.show=v;d.lang=v;document.querySelectorAll('.lang button').forEach(function(b){b.setAttribute('aria-pressed',b.dataset.set===v)})}
document.addEventListener('DOMContentLoaded',function(){
show(d.dataset.show);
document.querySelectorAll('.lang button').forEach(function(b){b.addEventListener('click',function(){show(b.dataset.set)})});
var a=d.dataset.app;if(a){document.getElementById('home').href='../../'+a+'/';document.querySelectorAll('a.doc').forEach(function(x){x.href+='?lang='+a})}
});})();
"""


def build_legal():
    seller = load_seller()
    missing_required = [ko for k, ko, en in REQUIRED_SELLER if not sv(seller, k)]
    if not sv(seller, 'effectiveDate'):
        missing_required.append('시행일')
    if missing_required:
        raise SystemExit('legal: required seller fields are blank -> ' + ', '.join(missing_required))
    if (sv(seller, 'sellerType') or 'individual') not in SELLER_KIND:
        raise SystemExit('legal: sellerType must be individual or business')
    for doc in LEGAL_DOCS:
        os.makedirs(os.path.join(OUT, 'legal', doc))
        open(os.path.join(OUT, 'legal', doc, 'index.html'), 'w', encoding='utf-8').write(release_html(legal_page(doc, seller)))
    js = LEGAL_JS.replace('%%LANGS%%', json.dumps(LANGS))
    open(os.path.join(OUT, 'legal', 'legal.js'), 'w', encoding='utf-8').write((js if DEV else esbuild(js, 'js')) + '\n')
    shown = [k for k, _, _ in SELLER_OPTIONAL if sv(seller, k)]
    print('legal: seller =', sv(seller, 'sellerType') or 'individual', '| optional fields shown:', ', '.join(shown) or 'none')


SW_JS = """// PrompterCam service worker — lets the app open offline and be installed.
// Pages: network first (always fresh online), cached copy offline. Icons etc.: cache first.
// Never touches /api/* or other sites (payments, fonts).
const VER = '%%VER%%', CACHE = 'pc-' + VER;
const SCOPE = new URL(self.registration.scope).pathname;
const SHELL = ['', '%%APPJS%%', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32.png'].map(p => SCOPE + p);

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    // also keep the page that installed us (e.g. /ko/) so it opens offline
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const pages = [...new Set(wins.map(w => new URL(w.url)).filter(u => u.origin === location.origin && u.pathname.startsWith(SCOPE)).map(u => u.pathname))];
    await Promise.all(pages.map(p => c.add(p).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('pc-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  const isPage = r.mode === 'navigate' || (r.headers.get('accept') || '').includes('text/html');
  e.respondWith(isPage ? page(r, u) : asset(r));
});

async function page(r, u) {
  const c = await caches.open(CACHE);
  try {
    const res = await fetch(r);
    if (res.ok) c.put(u.pathname, res.clone());
    return res;
  } catch (err) {
    return (await c.match(u.pathname)) || (await c.match(SCOPE)) ||
      new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="background:#000;color:#fff;font:16px system-ui;padding:40px;text-align:center">Offline · 오프라인</body>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
}

async function asset(r) {
  const c = await caches.open(CACHE), hit = await c.match(r, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(r);
  if (res.ok && res.type === 'basic') c.put(r, res.clone());
  return res;
}
"""


def write_sw():
    import hashlib
    h = hashlib.sha256()
    for dp, _, fs in sorted(os.walk(OUT)):
        for f in sorted(fs):
            if f != 'sw.js':
                h.update(f.encode()); h.update(open(os.path.join(dp, f), 'rb').read())
    sw = SW_JS.replace('%%VER%%', h.hexdigest()[:12]).replace('%%APPJS%%', APP_JS)
    open(os.path.join(OUT, 'sw.js'), 'w', encoding='utf-8').write(sw if DEV else esbuild(sw, 'js') + '\n')


def main():
    global APP_JS
    if os.path.exists(OUT):
        shutil.rmtree(OUT)
    os.makedirs(OUT)
    APP_JS = build_app_js()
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
    build_legal()
    manifest = {
        "name": "PrompterCam — Selfie Teleprompter", "short_name": "PrompterCam",
        "description": I18N['en']['metaDesc'], "id": "./", "start_url": "./", "scope": "./", "display": "standalone",
        "orientation": "any", "background_color": "#000000", "theme_color": "#000000", "lang": "en", "dir": "auto",
        "categories": ["photo", "productivity", "utilities"],
        "icons": [{"src": "icon-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "icon-512.png", "sizes": "512x512", "type": "image/png"},
                  {"src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}]}
    json.dump(manifest, open(os.path.join(OUT, 'manifest.webmanifest'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    robots = 'User-agent: *\nAllow: /\n' + (f'Sitemap: {BASE}sitemap.xml\n' if BASE else '')
    open(os.path.join(OUT, 'robots.txt'), 'w').write(robots)
    # Static-file headers (the Worker also sets the security headers on every response; both come from
    # src/security-headers.json so they cannot drift apart)
    sec = ''.join(f"  {k}: {v}\n" for k, v in SECURITY['common'].items())
    open(os.path.join(OUT, '_headers'), 'w').write(
        "/*\n  Content-Security-Policy: " + '; '.join(SECURITY['pageCsp']) + "\n" + sec +
        "/app.*.js\n  Cache-Control: " + SECURITY['hashedAssetCache'] + "\n"
        "/*.png\n  Cache-Control: public, max-age=604800\n"
        "/sw.js\n  Cache-Control: no-cache\n  Service-Worker-Allowed: /\n")
    if BASE:
        alts = ''.join(f'<xhtml:link rel="alternate" hreflang="{HREFLANG[l]}" href="{BASE}{l}/"/>' for l in LANGS) + f'<xhtml:link rel="alternate" hreflang="x-default" href="{BASE}"/>'
        urls = ''.join(f'<url><loc>{BASE}{p}</loc>{alts}</url>' for p in [''] + [l + '/' for l in LANGS])
        urls += ''.join(f'<url><loc>{BASE}legal/{d}/</loc></url>' for d in LEGAL_DOCS)
        open(os.path.join(OUT, 'sitemap.xml'), 'w', encoding='utf-8').write(
            '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' + urls + '</urlset>\n')
        from urllib.parse import urlparse
        rp = urlparse(BASE).path or '/'
        open(os.path.join(OUT, '404.html'), 'w', encoding='utf-8').write(
            f'<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>PrompterCam</title><meta http-equiv="refresh" content="0;url={rp}"><a href="{rp}">PrompterCam</a><footer><small class="copyline">{COPYRIGHT}</small></footer></html>\n')
    write_sw()
    print('built', OUT, '(dev)' if DEV else '(release)', 'BASE=' + (BASE or '(none)'), '| app script:', APP_JS)
    verify_build()


# ---------- checks: the build fails if any of these is not true ----------
SECRET_PATTERNS = [
    (r'pdl_(live|sdbx)_apikey_[A-Za-z0-9_]+', 'Paddle API key'),
    (r'pdl_ntfset_[A-Za-z0-9_]+', 'Paddle webhook (notification) secret'),
    (r'\bntfset_[A-Za-z0-9]{10,}', 'Paddle webhook secret'),
    (r'-----BEGIN [A-Z ]*PRIVATE KEY-----', 'private key'),
    (r'\b(sk_live|whsec)_[A-Za-z0-9]{8,}', 'payment secret'),
]
PUBLIC_VARS = {'ALLOWED_HOSTS', 'PADDLE_ENV', 'PADDLE_CLIENT_TOKEN', 'PRICE_MONTHLY', 'PRICE_YEARLY', 'PRICE_LIFETIME'}


def wrangler_vars():
    txt = open(os.path.join(HERE, 'wrangler.jsonc'), encoding='utf-8').read()
    txt = re.sub(r'(?m)^\s*//.*$', '', txt)
    txt = re.sub(r'(?<![:"\w])//[^\n"]*$', '', txt, flags=re.M)
    return json.loads(txt).get('vars', {})


def verify_build():
    fails = []
    bad = fails.append
    files = []
    for dp, _, fs in os.walk(OUT):
        files += [os.path.join(dp, f) for f in fs]
    text = {f: open(f, encoding='utf-8', errors='replace').read() for f in files if f.endswith(('.html', '.js', '.css', '.json', '.webmanifest', '.txt', '.xml', '_headers'))}
    app = text.get(os.path.join(OUT, APP_JS), '')
    pages = {f: t for f, t in text.items() if f.endswith('.html')}
    app_pages = [os.path.join(OUT, 'index.html')] + [os.path.join(OUT, l, 'index.html') for l in LANGS]

    # 1. local-currency prices: one Paddle.PricePreview call, and the fallback note in all 10 languages
    if not re.search(r'\.PricePreview\(', app):
        bad('Paddle.PricePreview call is missing from the app script')
    for l in LANGS:
        v = (I18N.get(l) or {}).get('priceLocal', '')
        if not v:
            bad(f'priceLocal text is missing in src/i18n.json for {l}')
        elif v not in app and json.dumps(v)[1:-1] not in app:
            bad(f'priceLocal text for {l} is missing from the built app script')
    for f in app_pages:
        if 'id="priceLocal"' not in pages.get(f, ''):
            bad(f'#priceLocal element missing in {os.path.relpath(f, OUT)}')

    # 2. client token and price IDs wired end to end: wrangler vars -> worker /api/config -> app
    v = wrangler_vars()
    tok = v.get('PADDLE_CLIENT_TOKEN', '')
    if not re.fullmatch(r'(test|live)_[A-Za-z0-9]+', tok):
        bad('PADDLE_CLIENT_TOKEN in wrangler.jsonc is missing or malformed')
    elif (tok.startswith('live_')) != (v.get('PADDLE_ENV') == 'production'):
        bad('PADDLE_CLIENT_TOKEN (test_/live_) does not match PADDLE_ENV')
    for k in ('PRICE_MONTHLY', 'PRICE_YEARLY', 'PRICE_LIFETIME'):
        if not re.fullmatch(r'pri_[a-z0-9]{26}', v.get(k, '')):
            bad(f'{k} in wrangler.jsonc is missing or not a Paddle price ID')
    for k in v:
        if k not in PUBLIC_VARS:
            bad(f'wrangler.jsonc var {k} is not on the public list; secrets belong in the dashboard')
    if not str(v.get('ALLOWED_HOSTS', '')).strip():
        bad('ALLOWED_HOSTS is empty in wrangler.jsonc')
    worker = open(os.path.join(HERE, 'worker', 'index.js'), encoding='utf-8').read()
    for needle in ('env.PADDLE_CLIENT_TOKEN', 'env.PRICE_MONTHLY', 'env.PRICE_YEARLY', 'env.PRICE_LIFETIME', 'clientToken:', 'prices: pr'):
        if needle not in worker:
            bad(f'worker/index.js no longer exposes {needle} in /api/config')
    if '/api/' not in app or not re.search(r'\(["\']config["\']\)', app):
        bad('app no longer loads /api/config')
    if not re.search(r'Initialize\(\{token:[\w$.]+\.clientToken', app):
        bad('app no longer passes the client token to Paddle.Initialize')
    if not re.search(r'priceId:[\w$.]+\.prices\[', app):
        bad('app no longer passes the price IDs to Paddle')

    # 3. no server secrets anywhere in the output or the source
    src_files = [os.path.join(HERE, p) for p in ('build.py', 'wrangler.jsonc', 'README.md')]
    for dp, _, fs in os.walk(SRC):
        src_files += [os.path.join(dp, f) for f in fs]
    for dp, _, fs in os.walk(os.path.join(HERE, 'worker')):
        src_files += [os.path.join(dp, f) for f in fs]
    for dp, _, fs in os.walk(os.path.join(HERE, 'docs')):
        src_files += [os.path.join(dp, f) for f in fs]
    scan = dict(text)
    for f in src_files:
        scan.setdefault(f, open(f, encoding='utf-8', errors='replace').read())
    for f, t in scan.items():
        for pat, what in SECRET_PATTERNS:
            if re.search(pat, t):
                bad(f'{what} found in {os.path.relpath(f, HERE)}')
    for name in ('PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET'):
        if any(name in t for f, t in text.items() if f.endswith(('.js', '.html'))):
            bad(f'{name} is referenced in client code')

    # 4. CSP-ready pages: no inline scripts or inline event handlers; no source maps
    for f, t in pages.items():
        for m in re.finditer(r'<script\b([^>]*)>', t):
            if 'src=' not in m.group(1) and 'application/ld+json' not in m.group(1):
                bad(f'inline <script> in {os.path.relpath(f, OUT)}')
        if re.search(r'<[a-z][^>]*\son[a-z]+\s*=', t):
            bad(f'inline event handler in {os.path.relpath(f, OUT)}')
        if COPYRIGHT not in t:
            bad(f'copyright line missing in {os.path.relpath(f, OUT)}')
    if any(f.endswith('.map') for f in files) or any('sourceMappingURL' in t for t in text.values()):
        bad('source maps must not be shipped')
    hdr = text.get(os.path.join(OUT, '_headers'), '')
    for k in ['Content-Security-Policy'] + list(SECURITY['common']):
        if k + ':' not in hdr:
            bad(f'_headers is missing {k}')

    # 5. release only: no console calls, no dev-only flags, no comments
    if not DEV:
        for f, t in text.items():
            if f.endswith('.js') and re.search(r'\bconsole\.(log|debug|info|warn|trace|dir)\b', t):
                bad(f'console call left in {os.path.relpath(f, OUT)}')
        if '__DEV__' in app or 'pc.proPreview' in app:
            bad('dev-only owner preview code is still in the release app script')
        if any('<!--' in t for t in pages.values()):
            bad('HTML comments left in release pages')
    elif '__DEV__' in app:
        bad('DEV flag was not replaced in the dev build')

    if fails:
        print('\nBUILD FAILED — ' + str(len(fails)) + ' check(s):')
        for x in fails:
            print('  ✗ ' + x)
        sys.exit(1)
    print('checks passed: PricePreview call, priceLocal ×' + str(len(LANGS)) + ', client token + price IDs wired, '
          'no secrets, no inline scripts, no source maps, copyright on every page' + ('' if DEV else ', release stripped'))


if __name__ == '__main__':
    main()
