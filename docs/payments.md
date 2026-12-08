# PrompterCam 결제 설계 (v1 · 2026-12-07)

한국 개인 개발자가 전 세계(10개 언어권)에 Pro 구독·평생 이용권을 파는 경우를 기준으로 했습니다.
세금·법률 항목은 일반 정보이며, 실제 신고 방식은 세무사와 확인해야 합니다.

> **구현 현황 (2026-12-07)** — 결제 서버(`worker/index.js`), 앱 결제·복원 화면, 약관 3종(`/legal/terms/`, `/legal/privacy/`, `/legal/refund/`)까지 만들었습니다.
> 설계와 달라진 점(2026-12-07): 구매 복원은 처음에 **라이선스 키**(`PCAM-XXXX-XXXX-XXXX-XXXX`)로만 했습니다.
>
> **업데이트 (2026-12-08)** — 설계대로 **이메일 인증 코드 복원**(`POST /api/restore/start`, `POST /api/restore/verify`)을 추가했습니다. 라이선스 키 복원도 그대로 쓸 수 있습니다. 결제 직후 감사 화면에는 라이선스 키를 보여 주고, 결제 이메일로도 복원할 수 있다고 안내합니다. 메일 발송은 아직 설정되지 않았습니다(아래 "이메일 인증 코드 복원" 참고).
> 판매자 정보는 `src/legal/seller.json`에 있습니다(현재 개인 판매자, 연락처는 이메일만 공개). 사업자등록 후 `sellerType`을 `business`로 바꾸고 사업자등록번호·주소·전화 등을 채워 `python3 build.py <주소>`로 다시 빌드하면 약관·푸터·앱에 자동으로 표시됩니다.

## 1. 결론

| 구분 | 선택 |
|---|---|
| 웹 결제 (1순위) | **Paddle Billing** — 판매 대행(Merchant of Record) |
| 대안 | Polar — Paddle 심사에서 거절될 때 |
| 제외 | Lemon Squeezy (2027-03-31 서비스 종료), Stripe / Stripe Managed Payments (한국 사업자 대상 아님), 국내 PG 단독 (해외 세금을 직접 처리해야 함) |
| 앱 결제 | 안드로이드 앱(TWA)을 낼 때 Google Play 결제를 따로 추가 |

판매 대행(MoR)을 쓰는 이유: 고객 입장에서 판매자가 Paddle이 되어, 나라마다 다른 부가세·판매세를 Paddle이 계산·징수·신고합니다. 10개 언어로 전 세계에 파는 1인 개발자가 직접 할 수 없는 일입니다.

## 2. 비교

| 항목 | Paddle | Polar | Lemon Squeezy | Stripe Managed Payments | 토스페이먼츠 (국내 PG) |
|---|---|---|---|---|---|
| 수수료 | 5% + 50¢ (10달러 미만 거래는 10%) | 무료 플랜 5% + 50¢, 해외 카드 +1.5% | 5% + 50¢ | 처리 수수료 + MoR 수수료 | 국내 PG 수수료 |
| 한국 판매자 가입 | 가능 (제재국 제외 전 세계) | 가능 (Stripe Connect로 한국 정산) | 신규 비권장 | 37개국만, 한국 미포함 | 가능 (사업자 필요) |
| 해외 세금 처리 | Paddle이 처리 | Polar가 처리 | 처리 | 처리 | 직접 처리 |
| 국내 결제수단 | 국내 카드·카카오페이·네이버페이·페이코·삼성페이 | 카드 위주 | – | – | 전부 |
| 라이선스 키 | 없음 (자체 서버로 구현) | 내장 | 내장 | 없음 | 없음 |
| 상태 | 운영 중 | 운영 중 | 2027-03-31 종료 | 운영 중 | 운영 중 |
| 비고 | 심사 1~6주, 웹사이트·약관·개인정보 방침 필요 | 2026년 5월 수수료 인상 | Stripe가 종료 결정 | – | 통신판매업 신고증 요구가 많음 |

> Paddle은 러시아·벨라루스 등 제재 지역 구매자를 자동 차단합니다. 러시아어 사용자는 무료 버전만 쓰고, Pro 결제는 다른 나라(카자흐스탄 등) 사용자만 가능합니다.

## 3. 상품과 가격

| 상품 | USD | KRW 권장 (Paddle 가격 재정의) | Paddle 수수료 (USD 기준) | 실수령 (대략) |
|---|---|---|---|---|
| Pro 월간 구독 | $4.99 | ₩5,900 | 10% ≈ $0.50 | $4.49 |
| Pro 연간 구독 | $19.99 | ₩19,900 | 5% + 50¢ ≈ $1.50 | $18.49 |
| Pro 평생 이용권 | $49.99 (1회) | ₩49,900 | 5% + 50¢ ≈ $3.00 | $46.99 |

- 월간은 수수료 비중이 커서, 결제창에서 **연간을 기본 선택**으로 두고 "월 $1.67 꼴, 67% 할인"(한국은 "월 ₩1,658 꼴, 72% 할인")으로 보여 줍니다.
- 무료 버전이 체험판 역할을 하므로 처음엔 무료 체험 기간을 두지 않습니다. 전환율을 보고 연간 상품에 7일 체험을 추가합니다.
- 일본·유럽 등은 Paddle 자동 환율 대신 보기 좋은 현지 가격(€5.99, ¥900 등)을 따로 지정합니다.

## 4. 시스템 구조 (Cloudflare Worker 하나)

```
[브라우저 앱]
   │ ① Pro 시작하기 → Paddle.js 결제창 (오버레이)
   ▼
[Paddle] ──② 웹훅 (transaction.completed, subscription.*) ──▶ [Worker /api/paddle/webhook]
   │                                                              │ 서명 검증 → D1 저장
   │ ③ checkout.completed (transaction_id)                        ▼
[브라우저] ── POST /api/claim ─────────────────────────────▶ [Worker] → Paddle API로 거래 확인
   ◀──────────── 세션 토큰 발급 ───────────────────────────────┘
   │ ④ 앱 시작 시 하루 1회 GET /api/me → Pro 상태 갱신 (오프라인이면 마지막 확인 뒤 7일 유지)
```

- 지금 정적 사이트를 서비스하는 `prompter-cam` Worker에 API를 같이 붙입니다. `wrangler.jsonc`에 `main`(API 코드)과 `assets.run_worker_first: ["/api/*"]`를 추가하면, 화면은 지금처럼 정적 파일(무료·무제한)로, `/api/*`만 Worker 코드로 처리됩니다.
- 데이터는 Cloudflare D1(SQLite)에 저장합니다.
- 비밀값은 `wrangler secret`으로 넣습니다: `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `SESSION_SECRET`.

### 4-1. 데이터 모델 (D1)

```sql
CREATE TABLE customers (
  id TEXT PRIMARY KEY,               -- 내부 ID
  email TEXT UNIQUE NOT NULL,
  paddle_customer_id TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE entitlements (
  customer_id TEXT PRIMARY KEY REFERENCES customers(id),
  plan TEXT NOT NULL,                -- monthly | yearly | lifetime
  status TEXT NOT NULL,              -- active | past_due | canceled | refunded
  current_period_end INTEGER,        -- 구독 만료 시각 (평생은 NULL)
  paddle_subscription_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,       -- 토큰 원문은 저장하지 않음
  customer_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE TABLE webhook_events (
  event_id TEXT PRIMARY KEY,         -- 같은 웹훅이 두 번 와도 한 번만 처리
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
-- 구현: 이메일 원문 대신 이메일 해시(HMAC)를 키로 씁니다. 재발송 간격·시간당 발송 수를 위해 열이 더 있습니다.
CREATE TABLE login_codes (
  email_hash TEXT PRIMARY KEY,     -- HMAC(이메일을 소문자·공백 정리한 값)
  code_hash TEXT NOT NULL,         -- HMAC(이메일 + 6자리 코드)
  expires_at INTEGER NOT NULL,     -- 발송 후 10분
  tries INTEGER NOT NULL DEFAULT 0,-- 틀린 횟수, 5회면 코드 폐기
  sent_at INTEGER NOT NULL,
  sends INTEGER NOT NULL DEFAULT 1,-- 현재 1시간 동안 보낸 코드 수 (최대 5)
  window_start INTEGER NOT NULL,
  resend_at INTEGER NOT NULL       -- 다음 발송 가능 시각 (1분 간격)
);
CREATE TABLE restore_limits (      -- IP별 요청 수 (IP도 해시로 저장)
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
```

### 4-2. API

| 메서드·경로 | 하는 일 |
|---|---|
| `POST /api/paddle/webhook` | Paddle 서명(`Paddle-Signature`) 검증 → 이벤트 ID 중복 확인 → 고객·이용권 저장/갱신 |
| `POST /api/claim` `{transaction_id}` | Paddle API로 결제 완료 확인 → 세션 토큰 발급 (결제 직후 바로 Pro 열기) |
| `GET /api/me` | 토큰 확인 → `{plan, status, until}` 반환 |
| `POST /api/restore/start` `{email}` | 구매 이력이 있으면 6자리 코드 메일 발송 (10분 유효, 5회 제한) |
| `POST /api/restore/verify` `{email, code}` | 코드 확인 → 세션 토큰 발급 (다른 기기 복원) |
| `POST /api/portal` | Paddle 고객 포털 링크 생성 (해지·카드 변경·영수증) |

### 4-3. 처리해야 할 Paddle 이벤트

| 이벤트 | 처리 |
|---|---|
| `transaction.completed` | 평생 이용권: `lifetime / active` 저장. 구독 첫 결제: 아래 구독 이벤트와 함께 처리 |
| `subscription.created` / `subscription.updated` | 상태와 `current_period_end` 갱신 |
| `subscription.past_due` | 결제 실패: 7일 유예 후 Pro 해제 |
| `subscription.canceled` | 남은 기간까지 유지 후 해제 |
| `adjustment.created` (환불) | `refunded`로 바꾸고 바로 해제 |

### 4-4. 앱 쪽 변경

- `isPro()`를 서버 토큰 기준으로 바꾸고, 지금의 미리보기(`?pro=preview`)는 지웁니다.
- `CHECKOUT_URL` 대신 Paddle.js를 불러와 결제창을 엽니다. 화면 언어를 결제창 언어(`locale`)로 넘깁니다.
- Pro 안내 화면 가격을 `Paddle.PricePreview`로 그 나라 통화·세금 포함 금액으로 보여 줍니다.
- 설정에 "구매 복원"과 "구독 관리(포털)" 버튼을 추가합니다.

### 4-5. 보안

- 브라우저 안의 잠금은 누구나 풀 수 있으므로, 서버가 발급한 토큰이 있어야 Pro로 봅니다. 앞으로 추가할 클라우드 동기화 같은 기능은 서버에서만 동작하므로 자연스럽게 보호됩니다.
- 웹훅은 서명 검증과 이벤트 ID 중복 확인을 반드시 거칩니다.
- 로그인 토큰은 해시만 저장합니다. 라이선스 키는 20자리 무작위 값이라 추측하기 어렵습니다.

## 5. 결제 열기 전 준비물 (체크리스트)

1. **도메인 연결** — Paddle은 판매 사이트를 심사합니다. `workers.dev` 같은 공용 주소보다 내 도메인이 안전합니다.
2. **사이트 문서** — 이용약관, 개인정보처리방침, 환불정책, 가격 페이지, 연락처. 약관에 "주문은 판매 대행사 Paddle.com이 처리하며 Paddle이 판매자(Merchant of Record)" 문구를 넣습니다.
3. **사업자등록** — 개인사업자(간이과세 검토). Paddle 정산금의 종합소득세·부가세 처리 방법은 세무사와 확인합니다.
4. **통신판매업 신고** — 간이과세자이거나 직전 연도 통신판매 50회 미만이면 신고 면제. 면제여도 사업자 정보 표시 의무는 남습니다.
5. **회사 겸업 규정** — 직장에 다니면 사업자 등록 전에 확인합니다.
6. **Paddle 샌드박스**로 개발·테스트 → 실계정 심사 신청 (1~6주 예상).
7. **정산 계좌** 등록.

## 6. 구현 순서

1. D1 생성, 테이블 만들기, Worker API 뼈대 (`/api/me`, 웹훅 서명 검증)
2. Paddle 샌드박스 상품 3개(월·연·평생) 만들기 → 가격 ID 연결
3. 결제창 → 웹훅 → `/api/claim` 흐름을 샌드박스 카드로 끝까지 테스트
4. 구매 복원(라이선스 키) + 고객 포털
5. 실계정 승인 후 키 교체 → 출시

## 7. 나중 단계

- **안드로이드 앱(TWA)**: 앱 안에서 디지털 상품을 팔면 Google Play 결제를 붙여야 합니다. 같은 이용권 서버에 Play 구매 확인을 추가해, 웹·앱 어디서 사도 Pro가 되게 합니다.
- **iOS**: 한국 개인 개발자는 유료 앱 계약에 사업자등록번호가 필요합니다.

## 참고한 자료 (2026-12 확인)

- Paddle 요금: https://www.paddle.com/pricing · 소액 거래 10%: https://www.paddle.com/stripe-vs-paddle
- Paddle 지원 국가·제재 지역: https://www.paddle.com/help/legal/sanctions/which-countries-are-supported-by-paddle
- Paddle 한국 결제수단: https://developer.paddle.com/concepts/payment-methods/korean-cards , https://developer.paddle.com/concepts/payment-methods/korean/kakaopay
- Lemon Squeezy 종료: https://techstartups.com/?p=140481
- Stripe Managed Payments 판매자 국가(37개국): https://docs.unity.com/ko-kr/iap/payment-providers/availability
- Polar 수수료·정산 국가: https://checkoutpage.com/blog/polar-sh-pricing , https://polar.sh/docs/merchant-of-record/supported-countries
- 통신판매업 신고 면제: https://www.watax.kr/37b6b0d2-2682-81c9-b8a0-e137fe279e46
- Google Play에 PWA 올리기: https://developers.google.com/codelabs/pwa-in-play
- 한국 개인 개발자 Apple 유료 계약: https://developer.apple.com/forums/thread/829386

## 8. 이메일 인증 코드 복원 (2026-12-08 구현)

다른 기기나 브라우저에서 라이선스 키 없이 Pro를 되살리는 방법입니다. 앱의 Pro 화면 → "구매 복원"에서 라이선스 키 입력 아래에 "또는" 구분선과 이메일 입력이 있습니다.

1. 사용자가 결제할 때 쓴 이메일을 넣고 "인증 코드 받기"를 누릅니다 → `POST /api/restore/start {email, lang}`.
2. 서버는 이메일을 소문자로 정리하고, 구매 이력이 있으면 6자리 코드를 만들어 메일로 보냅니다. **구매 이력이 있든 없든 응답은 똑같이 `{ok:true}`** 이고, 메일 발송은 응답을 보낸 뒤(`waitUntil`) 처리해서 응답 시간으로도 구분되지 않습니다.
3. 사용자가 코드를 넣습니다 → `POST /api/restore/verify {email, code}`. 맞으면 `/api/restore`와 같은 응답(세션 토큰 + 라이선스 키 + Pro 상태)을 돌려주고, 이 기기가 Pro로 열립니다.

보안 규칙
- 코드는 10분 유효, 틀리면 5회까지, 한 번 쓰면 폐기합니다. 시도 횟수는 확인 전에 원자적으로 올립니다.
- 같은 이메일로는 1분에 한 번, 1시간에 5번까지 새 코드를 보냅니다. IP별로는 1시간에 코드 요청 20번, 코드 확인 40번까지입니다(넘으면 429).
- 코드와 이메일은 원문으로 저장하지 않고 HMAC 해시만 저장합니다(키: `RESTORE_CODE_SECRET`, 없으면 `PADDLE_WEBHOOK_SECRET`). 비교는 상수 시간 비교입니다.
- 두 경로 모두 기존 `/api/restore`처럼 우리 페이지의 `Origin`이 있어야 합니다.

메일 발송 (설정 필요)
- 발신 주소 `EMAIL_FROM`(예: `PrompterCam <no-reply@내도메인>`)이 있어야 하고, 발송 방법은 둘 중 하나입니다.
  - **Cloudflare Email Service**: `wrangler.jsonc`에 `"send_email": [{ "name": "EMAIL" }]` 바인딩을 추가합니다. 도메인이 Cloudflare DNS에 있어야 하고 Email Sending에 등록해야 합니다. 아무 수신자에게나 보내려면 Workers 유료 플랜(월 $5, 월 3,000통 포함)이 필요합니다. 무료 플랜은 계정에 인증된 주소로만 보낼 수 있습니다.
  - **Resend**: 비밀값 `RESEND_API_KEY`를 대시보드에 넣습니다. Resend에서도 보내는 도메인을 인증해야 합니다(인증 전에는 가입한 본인 주소로만 보낼 수 있음).
- `EMAIL_PROVIDER`(`cloudflare` | `resend`)로 고를 수 있고, 없으면 바인딩이 있으면 Cloudflare, 아니면 Resend를 씁니다.
- `workers.dev` 주소만으로는 메일을 보낼 수 없습니다. **내 도메인이 필요합니다.**
- 설정이 없으면 두 API는 그대로 응답하고, Worker 로그에만 "no mail provider configured"를 남깁니다. 라이선스 키 복원은 영향이 없습니다.
