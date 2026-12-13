// PrompterCam payment server — Cloudflare Worker + D1 + Paddle Billing.
// Every request passes through this code first (assets.run_worker_first in wrangler.jsonc):
// unknown hosts are refused, static files come from the ASSETS binding, /api/* is handled here,
// and security headers are added to every response.
//
// Config (wrangler.jsonc vars): ALLOWED_HOSTS, PADDLE_ENV ("sandbox" | "production"), PADDLE_CLIENT_TOKEN,
//   PRICE_MONTHLY, PRICE_YEARLY, PRICE_LIFETIME
// Secrets (dashboard → Settings → Variables and Secrets): PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET,
//   RESEND_API_KEY (optional, for email-code restore)
// Email-code restore (optional): EMAIL_FROM (sender, e.g. "PrompterCam <no-reply@example.com>"), EMAIL_PROVIDER
//   ("cloudflare" | "resend"), RESTORE_CODE_SECRET (optional pepper for code hashes)
// Binding: DB (D1), ASSETS (static files), EMAIL (optional, Cloudflare Email Service send_email binding)

import SECURITY from '../src/security-headers.json' with { type: 'json' };

const DAY = 86400000;
const RENEWAL_GRACE = 3 * DAY;   // renewal webhooks can arrive a little late
const PAST_DUE_GRACE = 7 * DAY;  // keep Pro for a week while Paddle retries a failed card
const SIG_TOLERANCE_S = 300;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS customers (
     id TEXT PRIMARY KEY,                 -- Paddle customer id (ctm_...)
     email TEXT,
     license_key TEXT UNIQUE NOT NULL,
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS entitlements (
     id TEXT PRIMARY KEY,                 -- sub_... for subscriptions, txn_... for lifetime
     customer_id TEXT NOT NULL,
     plan TEXT NOT NULL,                  -- monthly | yearly | lifetime
     status TEXT NOT NULL,                -- active | trialing | past_due | paused | canceled | refunded
     period_end INTEGER,                  -- ms; null for lifetime
     updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS entitlements_customer ON entitlements(customer_id)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     customer_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_seen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS webhook_events (
     event_id TEXT PRIMARY KEY,
     type TEXT NOT NULL,
     received_at INTEGER NOT NULL)`,
  // email-code restore: one pending 6-digit code per email, stored as a keyed hash of the email
  // (no address in this table). resend_at = earliest next send, sends = sends in the current hour.
  `CREATE TABLE IF NOT EXISTS login_codes (
     email_hash TEXT PRIMARY KEY,
     code_hash TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     tries INTEGER NOT NULL DEFAULT 0,
     sent_at INTEGER NOT NULL,
     sends INTEGER NOT NULL DEFAULT 1,
     window_start INTEGER NOT NULL,
     resend_at INTEGER NOT NULL)`,
  // per-IP counters for the email-code endpoints (hashed IP, hour window)
  `CREATE TABLE IF NOT EXISTS restore_limits (
     k TEXT PRIMARY KEY,
     n INTEGER NOT NULL,
     window_start INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS customers_email ON customers(email)`,
  // Pro codes the owner hands out (free lifetime Pro, single use). Only a SHA-256 hash of the
  // normalized code (PROMO-XXXX-XXXX-XXXX) is stored, never the code itself.
  `CREATE TABLE IF NOT EXISTS pro_codes (
     code_hash TEXT PRIMARY KEY,
     plan TEXT NOT NULL DEFAULT 'lifetime',
     note TEXT,
     created_at INTEGER NOT NULL,
     redeemed_at INTEGER,
     customer_id TEXT)`,
];

class HttpError extends Error {
  constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra; }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/* ---------------- host lock, origin check, security headers ---------------- */

// ALLOWED_HOSTS: comma-separated host names. An entry may start with "*." (any subdomain) or "*-"
// (any prefix, e.g. Workers preview URLs). Empty or missing means nothing is allowed.
function allowedHosts(env) {
  return String(env.ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
}
function hostAllowed(host, env) {
  host = String(host || '').toLowerCase().replace(/:\d+$/, '');
  return allowedHosts(env).some(p => p === host || ((p.startsWith('*.') || p.startsWith('*-')) && host.endsWith(p.slice(1)) && host.length > p.length - 1));
}
const isLocal = host => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
// Browser calls to the payment API must come from one of our own pages.
// POST needs a matching Origin; GET is checked only when the browser sends one.
// The Paddle webhook is server-to-server and is verified by its signature instead.
function checkOrigin(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(403, 'bad_origin');
    if ((request.headers.get('sec-fetch-site') || '') === 'cross-site') throw new HttpError(403, 'bad_origin');
    return;
  }
  let u;
  try { u = new URL(origin); } catch (_) { throw new HttpError(403, 'bad_origin'); }
  const okScheme = u.protocol === 'https:' || (u.protocol === 'http:' && isLocal(u.host));
  if (!okScheme || !hostAllowed(u.host, env)) throw new HttpError(403, 'bad_origin');
}

const PAGE_CSP = SECURITY.pageCsp.join('; ');
const HASHED_ASSET = /^\/app\.[0-9a-f]{10}\.js$/;
function secure(res, url) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY.common)) h.set(k, v);
  h.set('Content-Security-Policy', url.pathname.startsWith('/api/') ? SECURITY.apiCsp : PAGE_CSP);
  if (res.status === 200 && HASHED_ASSET.test(url.pathname)) h.set('Cache-Control', SECURITY.hashedAssetCache);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!hostAllowed(url.host, env)) {
      return secure(new Response('Forbidden host', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }), url);
    }
    if (!url.pathname.startsWith('/api/')) {
      return secure(env.ASSETS ? await env.ASSETS.fetch(request) : new Response('Not found', { status: 404 }), url);
    }
    let res;
    try {
      res = await route(request, env, url, ctx);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.code, ...(e.extra || {}) }, e.status);
      else {
        console.error('api error', e && e.stack || e);
        res = json({ error: 'server_error' }, 500);
      }
    }
    return secure(res, url);
  },
};

async function route(request, env, url, ctx) {
  const p = url.pathname, m = request.method;
  if (p === '/api/paddle/webhook' && m === 'POST') return webhook(request, env);  // Paddle signature check
  checkOrigin(request, env);                                                        // everything else is called by our pages
  if (p === '/api/config' && m === 'GET') { logMissing(env); return json(publicConfig(env)); }
  if (p === '/api/claim' && m === 'POST') return claim(request, env);
  if (p === '/api/me' && m === 'GET') return me(request, env);
  if (p === '/api/restore' && m === 'POST') return restore(request, env);
  if (p === '/api/redeem' && m === 'POST') return redeem(request, env);
  if (p === '/api/restore/start' && m === 'POST') return restoreStart(request, env, ctx);
  if (p === '/api/restore/verify' && m === 'POST') return restoreVerify(request, env);
  if (p === '/api/portal' && m === 'POST') return portal(request, env);
  if (p === '/api/logout' && m === 'POST') return logout(request, env);
  throw new HttpError(404, 'not_found');
}

/* ---------------- config ---------------- */

function prices(env) {
  return { monthly: env.PRICE_MONTHLY || '', yearly: env.PRICE_YEARLY || '', lifetime: env.PRICE_LIFETIME || '' };
}

function publicConfig(env) {
  const pr = prices(env);
  const ready = !!(env.DB && env.PADDLE_CLIENT_TOKEN && env.PADDLE_API_KEY && env.PADDLE_WEBHOOK_SECRET && pr.monthly && pr.yearly && pr.lifetime);
  return {
    ready,
    env: env.PADDLE_ENV === 'production' ? 'production' : 'sandbox',
    clientToken: env.PADDLE_CLIENT_TOKEN || '',
    prices: pr,
  };
}

// Setup gaps are written to the Worker logs only (names, never values), not to the public response.
let loggedMissing = '';
function logMissing(env) {
  const pr = prices(env);
  const missing = [
    !env.DB && 'DB', !env.PADDLE_CLIENT_TOKEN && 'PADDLE_CLIENT_TOKEN', !env.PADDLE_API_KEY && 'PADDLE_API_KEY',
    !env.PADDLE_WEBHOOK_SECRET && 'PADDLE_WEBHOOK_SECRET', !pr.monthly && 'PRICE_MONTHLY', !pr.yearly && 'PRICE_YEARLY', !pr.lifetime && 'PRICE_LIFETIME',
    !String(env.ALLOWED_HOSTS || '').trim() && 'ALLOWED_HOSTS',
  ].filter(Boolean).join(',');
  if (missing && missing !== loggedMissing) { loggedMissing = missing; console.warn('payments not ready, missing:', missing); }
  return missing;
}

function planForPrice(env, priceId) {
  const pr = prices(env);
  if (priceId && priceId === pr.monthly) return 'monthly';
  if (priceId && priceId === pr.yearly) return 'yearly';
  if (priceId && priceId === pr.lifetime) return 'lifetime';
  return null;
}

function planOfItems(env, items) {
  for (const it of items || []) {
    const plan = planForPrice(env, it && it.price && it.price.id);
    if (plan) return plan;
  }
  return null;
}

/* ---------------- database ---------------- */

const schemaReady = new WeakMap(); // per D1 binding
function db(env) {
  if (!env.DB) throw new HttpError(503, 'not_configured');
  if (!schemaReady.has(env.DB)) schemaReady.set(env.DB, env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady.delete(env.DB); throw e; }));
  return schemaReady.get(env.DB).then(() => env.DB);
}

/* ---------------- Paddle API ---------------- */

async function paddle(env, path, init = {}) {
  if (!env.PADDLE_API_KEY) throw new HttpError(503, 'not_configured');
  const base = env.PADDLE_ENV === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com';
  const res = await fetch(base + path, {
    ...init,
    headers: { authorization: `Bearer ${env.PADDLE_API_KEY}`, 'content-type': 'application/json', 'paddle-version': '1', ...(init.headers || {}) },
  });
  if (res.status === 404) throw new HttpError(404, 'paddle_not_found');
  if (!res.ok) {
    console.error('paddle api', path, res.status, await res.text().catch(() => ''));
    throw new HttpError(502, 'paddle_error');
  }
  return (await res.json()).data;
}

/* ---------------- helpers ---------------- */

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const ms = (iso) => (iso ? Date.parse(iso) : null);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function sha256Hex(s) { return toHex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32 (no I L O U)
function newLicenseKey() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const x of b) s += KEY_ALPHABET[x & 31];
  return 'PCAM-' + s.match(/.{4}/g).join('-');
}
// Pro codes: PROMO- + 12 Crockford base32 characters (60 random bits). Case, spaces and dashes are
// ignored, and O/I/L read as 0/1, like license keys.
function normalizeProCode(c) {
  const s = String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^PROMO/, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{12}$/.test(s) ? 'PROMO-' + s.match(/.{4}/g).join('-') : null;
}
function normalizeKey(k) {
  const s = String(k || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^PCAM/, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === 16 ? 'PCAM-' + s.match(/.{4}/g).join('-') : null;
}

async function readJson(request) {
  try { return await request.json(); } catch { throw new HttpError(400, 'bad_json'); }
}

/* ---------------- entitlement logic ---------------- */

function isActive(row, now) {
  if (!row || row.status === 'refunded') return false;
  if (row.plan === 'lifetime') return row.status === 'active';
  const end = row.period_end || 0;
  switch (row.status) {
    case 'active': case 'trialing': return !end || end + RENEWAL_GRACE > now;
    case 'past_due': return end + PAST_DUE_GRACE > now;
    case 'canceled': return end > now;
    default: return false; // paused
  }
}

const PLAN_RANK = { lifetime: 3, yearly: 2, monthly: 1 };

async function summary(env, customerId) {
  const d = await db(env);
  const { results } = await d.prepare('SELECT * FROM entitlements WHERE customer_id = ?').bind(customerId).all();
  const now = Date.now();
  let best = null;
  for (const r of results || []) {
    if (!isActive(r, now)) continue;
    if (!best || PLAN_RANK[r.plan] > PLAN_RANK[best.plan] || (r.plan === best.plan && (r.period_end || 0) > (best.period_end || 0))) best = r;
  }
  if (!best) return { active: false, plan: null, until: null, status: null, renews: false };
  return {
    active: true,
    plan: best.plan,
    status: best.status,
    until: best.plan === 'lifetime' ? null : best.period_end,
    renews: best.plan !== 'lifetime' && (best.status === 'active' || best.status === 'trialing'),
  };
}

async function ensureCustomer(env, customerId, email) {
  const d = await db(env);
  const row = await d.prepare('SELECT * FROM customers WHERE id = ?').bind(customerId).first();
  if (row) {
    if (email && !row.email) await d.prepare('UPDATE customers SET email = ? WHERE id = ?').bind(email, customerId).run();
    return row.email ? row : { ...row, email: email || row.email };
  }
  if (!email) {
    try { email = (await paddle(env, `/customers/${encodeURIComponent(customerId)}`)).email || null; } catch { email = null; }
  }
  for (let i = 0; i < 3; i++) {
    const key = newLicenseKey();
    try {
      await d.prepare('INSERT INTO customers (id, email, license_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
        .bind(customerId, email, key, Date.now()).run();
      return await d.prepare('SELECT * FROM customers WHERE id = ?').bind(customerId).first();
    } catch (e) {
      if (!/UNIQUE/i.test(String(e && e.message))) throw e; // license key collision: try another
    }
  }
  throw new HttpError(500, 'license_key_failed');
}

async function upsertEntitlement(env, { id, customerId, plan, status, periodEnd, at }) {
  const d = await db(env);
  await d.prepare(
    `INSERT INTO entitlements (id, customer_id, plan, status, period_end, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       period_end = COALESCE(excluded.period_end, entitlements.period_end),
       updated_at = excluded.updated_at
     WHERE excluded.updated_at >= entitlements.updated_at AND entitlements.status != 'refunded'`,
  ).bind(id, customerId, plan, status, periodEnd ?? null, at).run();
}

async function applySubscription(env, sub, at) {
  const plan = planOfItems(env, sub.items);
  if (!plan || plan === 'lifetime' || !sub.customer_id) return false;
  await ensureCustomer(env, sub.customer_id);
  await upsertEntitlement(env, {
    id: sub.id, customerId: sub.customer_id, plan, status: sub.status,
    periodEnd: ms(sub.current_billing_period && sub.current_billing_period.ends_at), at,
  });
  return true;
}

async function applyTransaction(env, txn, at) {
  if (!txn.customer_id) return false;
  if (planOfItems(env, txn.items) === 'lifetime' && (txn.status === 'completed' || txn.status === 'paid')) {
    await ensureCustomer(env, txn.customer_id);
    await upsertEntitlement(env, { id: txn.id, customerId: txn.customer_id, plan: 'lifetime', status: 'active', periodEnd: null, at });
    return true;
  }
  return false;
}

async function markRefunded(env, ids, at) {
  const d = await db(env);
  for (const id of ids.filter(Boolean)) {
    await d.prepare("UPDATE entitlements SET status = 'refunded', updated_at = ? WHERE id = ?").bind(at, id).run();
  }
}

/* ---------------- sessions ---------------- */

async function newSession(env, customerId) {
  const d = await db(env);
  const token = randomToken(), now = Date.now();
  await d.prepare('INSERT INTO sessions (token_hash, customer_id, created_at, last_seen) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), customerId, now, now).run();
  return token;
}

async function auth(request, env) {
  const d = await db(env);
  const h = request.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token || token.length > 200) throw new HttpError(401, 'unauthorized');
  const hash = await sha256Hex(token);
  const s = await d.prepare('SELECT * FROM sessions WHERE token_hash = ?').bind(hash).first();
  if (!s) throw new HttpError(401, 'unauthorized');
  if (Date.now() - s.last_seen > 3600000) await d.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').bind(Date.now(), hash).run();
  const c = await d.prepare('SELECT * FROM customers WHERE id = ?').bind(s.customer_id).first();
  if (!c) throw new HttpError(401, 'unauthorized');
  return { customer: c, tokenHash: hash };
}

function maskEmail(e) {
  if (!e) return null;
  const [u, dom] = String(e).split('@');
  return dom ? (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '***') + '@' + dom : null;
}

async function account(env, customer, token) {
  return { token, licenseKey: customer.license_key, email: maskEmail(customer.email), entitlement: await summary(env, customer.id) };
}

/* ---------------- handlers ---------------- */

async function verifySignature(header, raw, secret) {
  if (!header || !secret) return false;
  let ts = null; const h1 = [];
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 'ts') ts = v; else if (k === 'h1') h1.push(v);
  }
  if (!ts || !h1.length || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > SIG_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = toHex(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}:${raw}`)));
  return h1.some((h) => safeEqual(h.toLowerCase(), mac));
}

async function webhook(request, env) {
  const raw = await request.text();
  if (!(await verifySignature(request.headers.get('paddle-signature'), raw, env.PADDLE_WEBHOOK_SECRET))) {
    return json({ error: 'bad_signature' }, 401);
  }
  let evt;
  try { evt = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }
  const d = await db(env);
  const first = await d.prepare('INSERT INTO webhook_events (event_id, type, received_at) VALUES (?, ?, ?) ON CONFLICT(event_id) DO NOTHING')
    .bind(String(evt.event_id || ''), String(evt.event_type || ''), Date.now()).run();
  if (first.meta && first.meta.changes === 0) return json({ ok: true, duplicate: true });

  const at = ms(evt.occurred_at) || Date.now();
  const data = evt.data || {};
  try {
    switch (evt.event_type) {
      case 'transaction.completed':
      case 'transaction.paid':
        await applyTransaction(env, data, at);
        break;
      case 'subscription.created': case 'subscription.updated': case 'subscription.activated':
      case 'subscription.canceled': case 'subscription.past_due': case 'subscription.paused':
      case 'subscription.resumed': case 'subscription.trialing':
        await applySubscription(env, data, at);
        break;
      case 'adjustment.created': case 'adjustment.updated': {
        const full = data.type ? data.type === 'full' : true;
        if (data.status === 'approved' && ((data.action === 'refund' && full) || data.action === 'chargeback')) {
          await markRefunded(env, [data.transaction_id, data.subscription_id], at);
        }
        break;
      }
      default: break;
    }
  } catch (e) {
    // let Paddle retry: forget the event id so the retry is processed
    await d.prepare('DELETE FROM webhook_events WHERE event_id = ?').bind(String(evt.event_id || '')).run();
    throw e;
  }
  return json({ ok: true });
}

async function claim(request, env) {
  const body = await readJson(request);
  const txnId = String(body.transactionId || '');
  if (!/^txn_[a-z0-9]{10,40}$/i.test(txnId)) throw new HttpError(400, 'bad_transaction');
  const txn = await paddle(env, `/transactions/${txnId}`);
  if (txn.status !== 'completed' && txn.status !== 'paid') throw new HttpError(409, 'not_paid_yet', { retry: true });
  if (!txn.customer_id) throw new HttpError(409, 'no_customer', { retry: true });
  const now = Date.now();
  await applyTransaction(env, txn, now);
  if (txn.subscription_id) {
    const sub = await paddle(env, `/subscriptions/${txn.subscription_id}`);
    await applySubscription(env, sub, now);
  }
  const customer = await ensureCustomer(env, txn.customer_id);
  const token = await newSession(env, customer.id);
  return json(await account(env, customer, token));
}

async function me(request, env) {
  const { customer } = await auth(request, env);
  return json(await account(env, customer));
}

async function restore(request, env) {
  const body = await readJson(request);
  const key = normalizeKey(body.licenseKey);
  if (!key) throw new HttpError(400, 'bad_key');
  const d = await db(env);
  const customer = await d.prepare('SELECT * FROM customers WHERE license_key = ?').bind(key).first();
  if (!customer) throw new HttpError(404, 'unknown_key');
  const token = await newSession(env, customer.id);
  return json(await account(env, customer, token));
}

// Redeem a single-use Pro code: creates a customer with a license key and a lifetime entitlement,
// signs this device in, and marks the code used — all in one D1 transaction, so a code can only
// ever be used once even if two people try at the same moment.
const IP_REDEEM_PER_HOUR = 20;
// One log line per attempt (Workers Logs), so used / failed redemptions can be counted. No code or key in it.
const logRedeem = (ok, reason) => console.log(JSON.stringify({ evt: 'pro_code_redeem', ok, reason }));
async function redeem(request, env) {
  try {
    const res = await redeemCode(request, env);
    logRedeem(true, 'redeemed');
    return res;
  } catch (e) {
    logRedeem(false, e instanceof HttpError ? e.code : 'server_error');
    throw e;
  }
}
async function redeemCode(request, env) {
  const body = await readJson(request);
  const code = normalizeProCode(body.code);
  if (!code) throw new HttpError(400, 'bad_code');
  if (await ipLimited(env, request, 'redeem', IP_REDEEM_PER_HOUR)) throw new HttpError(429, 'too_many');
  const d = await db(env), hash = await sha256Hex(code), now = Date.now();
  const row = await d.prepare('SELECT plan, redeemed_at FROM pro_codes WHERE code_hash = ?').bind(hash).first();
  if (!row) throw new HttpError(404, 'unknown_code');
  if (row.redeemed_at) throw new HttpError(409, 'code_used');
  const id = 'code_' + hash.slice(0, 24), key = newLicenseKey();
  const claimed = 'EXISTS (SELECT 1 FROM pro_codes WHERE code_hash = ? AND customer_id = ? AND redeemed_at = ?)';
  const res = await d.batch([
    d.prepare('UPDATE pro_codes SET redeemed_at = ?, customer_id = ? WHERE code_hash = ? AND redeemed_at IS NULL').bind(now, id, hash),
    d.prepare(`INSERT INTO customers (id, email, license_key, created_at) SELECT ?, NULL, ?, ? WHERE ${claimed}`).bind(id, key, now, hash, id, now),
    d.prepare(`INSERT INTO entitlements (id, customer_id, plan, status, period_end, updated_at) SELECT ?, ?, 'lifetime', 'active', NULL, ? WHERE ${claimed}`)
      .bind(id, id, now, hash, id, now),
  ]);
  if (!res[0].meta || res[0].meta.changes !== 1) throw new HttpError(409, 'code_used');
  const token = await newSession(env, id);
  return json(await account(env, { id, email: null, license_key: key }, token));
}

async function portal(request, env) {
  const { customer } = await auth(request, env);
  const d = await db(env);
  const { results } = await d.prepare("SELECT id FROM entitlements WHERE customer_id = ? AND id LIKE 'sub_%'").bind(customer.id).all();
  const subIds = (results || []).map((r) => r.id).slice(0, 25);
  const data = await paddle(env, `/customers/${encodeURIComponent(customer.id)}/portal-sessions`, {
    method: 'POST', body: JSON.stringify(subIds.length ? { subscription_ids: subIds } : {}),
  });
  const url = data && data.urls && data.urls.general && data.urls.general.overview;
  if (!url) throw new HttpError(502, 'no_portal_url');
  return json({ url });
}

async function logout(request, env) {
  const { tokenHash } = await auth(request, env);
  const d = await db(env);
  await d.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  return json({ ok: true });
}

/* ---------------- email-code restore ---------------- */
// POST /api/restore/start {email, lang}  → always the same answer; if the email bought Pro, a 6-digit code is mailed
// POST /api/restore/verify {email, code} → checks the code and signs this device in (same response as /api/restore)
//
// Codes: 6 digits, valid 10 minutes, 5 wrong tries, at most one new code per minute and 5 per hour per email.
// Only keyed hashes are stored (HMAC with RESTORE_CODE_SECRET, else PADDLE_WEBHOOK_SECRET), never the code or the
// email itself in login_codes. Mail goes out through the Cloudflare Email Service binding (EMAIL) or Resend
// (RESEND_API_KEY); with neither configured the endpoints still answer normally and only log that mail is off.

const CODE_TTL = 10 * 60 * 1000;
const CODE_MAX_TRIES = 5;
const CODE_RESEND_GAP = 60 * 1000;
const CODE_MAX_SENDS_HOUR = 5;
const HOUR = 3600000;
const IP_START_PER_HOUR = 20;
const IP_VERIFY_PER_HOUR = 40;

function normalizeEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  if (s.length < 6 || s.length > 254) return null;
  return /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(s) ? s : null;
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
const codePepper = (env) => String(env.RESTORE_CODE_SECRET || env.PADDLE_WEBHOOK_SECRET || 'promptercam-restore');
const emailHash = (env, email) => hmacHex(codePepper(env), 'email:' + email);
const codeHash = (env, email, code) => hmacHex(codePepper(env), 'code:' + email + ':' + code);

function sixDigits() {
  // rejection sampling: uniform over 000000–999999
  const b = new Uint32Array(1);
  do { crypto.getRandomValues(b); } while (b[0] >= 4294000000);
  return String(b[0] % 1000000).padStart(6, '0');
}

// returns true when the caller is over the limit
async function ipLimited(env, request, bucket, max) {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const k = bucket + ':' + (await hmacHex(codePepper(env), 'ip:' + ip));
  const d = await db(env), now = Date.now();
  const row = await d.prepare(
    `INSERT INTO restore_limits (k, n, window_start) VALUES (?, 1, ?)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN ? - restore_limits.window_start >= ? THEN 1 ELSE restore_limits.n + 1 END,
       window_start = CASE WHEN ? - restore_limits.window_start >= ? THEN ? ELSE restore_limits.window_start END
     RETURNING n`,
  ).bind(k, now, now, HOUR, now, HOUR, now).first();
  return !!row && row.n > max;
}

async function customersByEmail(env, email) {
  const d = await db(env);
  const { results } = await d.prepare('SELECT * FROM customers WHERE lower(trim(email)) = ? ORDER BY created_at DESC LIMIT 10').bind(email).all();
  return results || [];
}

// the customer with an active Pro plan; otherwise the newest one (it then shows "no active plan" like a key restore)
async function bestCustomer(env, list) {
  for (const c of list) if ((await summary(env, c.id)).active) return c;
  return list[0] || null;
}

function mailProvider(env) {
  const want = String(env.EMAIL_PROVIDER || '').trim().toLowerCase();
  const cf = !!(env.EMAIL && typeof env.EMAIL.send === 'function');
  const rs = !!env.RESEND_API_KEY;
  if (!String(env.EMAIL_FROM || '').trim()) return null;
  if (want === 'cloudflare') return cf ? 'cloudflare' : null;
  if (want === 'resend') return rs ? 'resend' : null;
  return cf ? 'cloudflare' : rs ? 'resend' : null;
}

const MAIL_TEXT = {
  ko: { subject: (c) => `[PrompterCam] Pro 복원 인증 코드 ${c}`, body: (c) => `PrompterCam Pro 복원 인증 코드: ${c}\n\n앱의 "구매 복원"에서 이 코드를 입력해 주세요. 코드는 10분 동안 유효해요.\n\n요청하지 않으셨다면 이 메일은 무시하셔도 돼요.` },
  en: { subject: (c) => `[PrompterCam] Your Pro restore code: ${c}`, body: (c) => `Your PrompterCam Pro restore code: ${c}\n\nEnter this code under "Restore purchase" in the app. It is valid for 10 minutes.\n\nIf you didn't ask for this, you can ignore this email.` },
  zh: { subject: (c) => `[PrompterCam] Pro 恢复验证码 ${c}`, body: (c) => `您的 PrompterCam Pro 恢复验证码：${c}\n\n请在应用的"恢复购买"中输入此验证码。验证码 10 分钟内有效。\n\n如果这不是您本人的操作，请忽略此邮件。` },
  es: { subject: (c) => `[PrompterCam] Tu código para restaurar Pro: ${c}`, body: (c) => `Tu código para restaurar PrompterCam Pro: ${c}\n\nEscríbelo en "Restaurar compra" dentro de la app. Es válido durante 10 minutos.\n\nSi no lo pediste, puedes ignorar este correo.` },
  ar: { subject: (c) => `[PrompterCam] رمز استعادة Pro: ${c}`, body: (c) => `رمز استعادة PrompterCam Pro الخاص بك: ${c}\n\nأدخل هذا الرمز في "استعادة الشراء" داخل التطبيق. الرمز صالح لمدة 10 دقائق.\n\nإذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.` },
  id: { subject: (c) => `[PrompterCam] Kode pemulihan Pro: ${c}`, body: (c) => `Kode pemulihan PrompterCam Pro Anda: ${c}\n\nMasukkan kode ini di "Pulihkan pembelian" pada aplikasi. Kode berlaku selama 10 menit.\n\nJika Anda tidak memintanya, abaikan email ini.` },
  pt: { subject: (c) => `[PrompterCam] Seu código para restaurar o Pro: ${c}`, body: (c) => `Seu código para restaurar o PrompterCam Pro: ${c}\n\nDigite este código em "Restaurar compra" no app. Ele vale por 10 minutos.\n\nSe você não pediu isso, pode ignorar este e-mail.` },
  fr: { subject: (c) => `[PrompterCam] Votre code de restauration Pro : ${c}`, body: (c) => `Votre code de restauration PrompterCam Pro : ${c}\n\nSaisissez ce code dans « Restaurer un achat » dans l'application. Il est valable 10 minutes.\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.` },
  ja: { subject: (c) => `[PrompterCam] Pro 復元用の認証コード ${c}`, body: (c) => `PrompterCam Pro 復元用の認証コード：${c}\n\nアプリの「購入を復元」でこのコードを入力してください。コードの有効期限は 10 分です。\n\n心当たりがない場合は、このメールを無視してください。` },
  ru: { subject: (c) => `[PrompterCam] Код для восстановления Pro: ${c}`, body: (c) => `Ваш код для восстановления PrompterCam Pro: ${c}\n\nВведите этот код в разделе «Восстановить покупку» в приложении. Код действует 10 минут.\n\nЕсли вы не запрашивали код, просто проигнорируйте это письмо.` },
};

function mailContent(lang, code) {
  const m = MAIL_TEXT[lang] || MAIL_TEXT.en;
  const text = m.body(code);
  const escHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const html = `<div dir="${lang === 'ar' ? 'rtl' : 'ltr'}" style="font-family:sans-serif;font-size:16px;line-height:1.6">` +
    escHtml(text).replace(/\n/g, '<br>') .replace(code, `<b style="font-size:28px;letter-spacing:.15em">${code}</b>`) + '</div>';
  return { subject: m.subject(code), text, html };
}

async function sendMail(env, to, msg) {
  const provider = mailProvider(env);
  const from = String(env.EMAIL_FROM || '').trim();
  if (!provider) { console.warn('restore code email not sent: no mail provider configured (EMAIL binding / RESEND_API_KEY, EMAIL_FROM)'); return false; }
  if (provider === 'cloudflare') {
    await env.EMAIL.send({ to, from: parseFrom(from), subject: msg.subject, text: msg.text, html: msg.html });
    return true;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: msg.subject, text: msg.text, html: msg.html }),
  });
  if (!res.ok) throw new Error('resend_http_' + res.status);
  return true;
}
function parseFrom(from) {
  const m = from.match(/^(.*?)\s*<([^>]+)>$/);
  return m ? { name: m[1].replace(/^"|"$/g, ''), email: m[2] } : from;
}

async function restoreStart(request, env, ctx) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  if (!email) throw new HttpError(400, 'bad_email');
  const lang = typeof body.lang === 'string' && MAIL_TEXT[body.lang] ? body.lang : 'en';
  if (await ipLimited(env, request, 'start', IP_START_PER_HOUR)) throw new HttpError(429, 'too_many');

  const d = await db(env), now = Date.now();
  const eh = await emailHash(env, email);
  const code = sixDigits();
  const ch = await codeHash(env, email, code);
  // one statement decides whether a new code may be issued (none pending in the last minute, < 5 in the hour)
  const row = await d.prepare(
    `INSERT INTO login_codes (email_hash, code_hash, expires_at, tries, sent_at, sends, window_start, resend_at)
     VALUES (?, ?, ?, 0, ?, 1, ?, ?)
     ON CONFLICT(email_hash) DO UPDATE SET
       code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0, sent_at = excluded.sent_at,
       sends = CASE WHEN ? - login_codes.window_start >= ? THEN 1 ELSE login_codes.sends + 1 END,
       window_start = CASE WHEN ? - login_codes.window_start >= ? THEN ? ELSE login_codes.window_start END,
       resend_at = excluded.resend_at
     WHERE login_codes.resend_at <= ?
       AND (? - login_codes.window_start >= ? OR login_codes.sends < ?)
     RETURNING email_hash`,
  ).bind(eh, ch, now + CODE_TTL, now, now, now + CODE_RESEND_GAP,
    now, HOUR, now, HOUR, now,
    now, now, HOUR, CODE_MAX_SENDS_HOUR).first();

  if (row) {
    const work = (async () => {
      try {
        const buyers = await customersByEmail(env, email);
        if (!buyers.length) return;                  // unknown email: same answer, no mail
        await sendMail(env, email, mailContent(lang, code));
      } catch (e) {
        console.error('restore code email failed', e && (e.code || e.message) || e);
      }
    })();
    // send after answering, so known and unknown emails take the same time
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work); else await work;
  }
  return json({ ok: true });
}

async function restoreVerify(request, env) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const code = String(body.code || '').replace(/[\s-]/g, '');
  if (!email) throw new HttpError(400, 'bad_email');
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'bad_code');
  if (await ipLimited(env, request, 'verify', IP_VERIFY_PER_HOUR)) throw new HttpError(429, 'too_many');

  const d = await db(env), now = Date.now();
  const eh = await emailHash(env, email);
  // count this try first (atomic), so parallel guesses can't exceed the limit
  const row = await d.prepare('UPDATE login_codes SET tries = tries + 1 WHERE email_hash = ? RETURNING code_hash, expires_at, tries')
    .bind(eh).first();
  const given = await codeHash(env, email, code);
  const ok = !!row && row.expires_at > now && row.tries <= CODE_MAX_TRIES && safeEqual(row.code_hash, given);
  if (!ok) {
    if (row && (row.tries >= CODE_MAX_TRIES || row.expires_at <= now)) await d.prepare('DELETE FROM login_codes WHERE email_hash = ?').bind(eh).run();
    throw new HttpError(400, 'bad_code');
  }
  // single use
  const used = await d.prepare('DELETE FROM login_codes WHERE email_hash = ? AND code_hash = ?').bind(eh, row.code_hash).run();
  if (used.meta && used.meta.changes === 0) throw new HttpError(400, 'bad_code');
  const customer = await bestCustomer(env, await customersByEmail(env, email));
  if (!customer) throw new HttpError(400, 'bad_code');
  const token = await newSession(env, customer.id);
  return json(await account(env, customer, token));
}

// exported for tests
// For unit tests only. Not reachable over HTTP: only the default export's fetch() is served.
export const _test = { verifySignature, normalizeKey, normalizeProCode, newLicenseKey, isActive, summary, publicConfig, hostAllowed, logMissing, normalizeEmail, mailProvider, mailContent };
