// 배포 전 화면 검사: 390×844·1440×900 스크린샷 + 콘솔 오류 수집
// 쓰는 법: node verify-shots.mjs <주소> [저장폴더]
//   예) node .claude/skills/verify-release/verify-shots.mjs http://127.0.0.1:8080/ shots
// 필요: playwright (npm i -D playwright && npx playwright install chromium)
// 결과: 저장폴더/<크기>.png, 콘솔 오류가 1개라도 있으면 종료 코드 1
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [url, outDir = 'shots'] = process.argv.slice(2);
if (!url) { console.error('주소를 넣어 주세요: node verify-shots.mjs <주소> [저장폴더]'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });

const SIZES = [
  { name: '390x844', width: 390, height: 844, mobile: true },
  { name: '1440x900', width: 1440, height: 900, mobile: false },
];
const IGNORE = [/favicon\.ico/i]; // 무시할 오류(필요하면 추가)

const browser = await chromium.launch();
let errors = 0;
for (const s of SIZES) {
  const ctx = await browser.newContext({
    viewport: { width: s.width, height: s.height },
    deviceScaleFactor: s.mobile ? 2 : 1, isMobile: s.mobile, hasTouch: s.mobile,
  });
  const page = await ctx.newPage();
  const found = [];
  page.on('console', m => { if (m.type() === 'error' && !IGNORE.some(r => r.test(m.text()))) found.push('console: ' + m.text()); });
  page.on('pageerror', e => found.push('pageerror: ' + e.message));
  page.on('requestfailed', r => { if (!IGNORE.some(x => x.test(r.url()))) found.push('requestfailed: ' + r.url() + ' ' + (r.failure()?.errorText || '')); });
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  const loadMs = Date.now() - t0;
  await page.waitForTimeout(1500); // 첫 애니메이션·지연 오류 대기
  const file = path.join(outDir, s.name + '.png');
  await page.screenshot({ path: file });
  // 가로 넘침(가로 스크롤) 검사: UI 깨짐의 흔한 신호
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 1) found.push(`layout: 가로로 ${overflow}px 넘침`);
  console.log(`[${s.name}] 로드 ${loadMs}ms · 문제 ${found.length}개 · ${file}`);
  for (const f of found) console.log('   - ' + f);
  errors += found.length;
  await ctx.close();
}
await browser.close();
console.log(errors ? `실패: 문제 ${errors}개` : '통과: 콘솔 오류·가로 넘침 0');
process.exit(errors ? 1 : 0);
