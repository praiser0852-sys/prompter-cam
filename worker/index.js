// PrompterCam payment server — Cloudflare Worker + D1 + Paddle Billing.
// Every request passes through this code first (assets.run_worker_first in wrangler.jsonc):
// unknown hosts are refused, static files come from the ASSETS binding, /api/* is handled here,
// and security headers are added to every response.
//
// Config (wrangler.jsonc vars): ALLOWED_HOSTS, PADDLE_ENV ("sandbox" | "production"), PADDLE_CLIENT_TOKEN,
//   PRICE_MONTHLY, PRICE_YEARLY, PRICE_LIFETIME
// Secrets (dashboard → Settings → Variables and Secrets): PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET
// Binding: DB (D1), ASSETS (static files)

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
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!hostAllowed(url.host, env)) {
      return secure(new Response('Forbidden host', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }), url);
    }
    if (!url.pathname.startsWith('/api/')) {
      return secure(env.ASSETS ? await env.ASSETS.fetch(request) : new Response('Not found', { status: 404 }), url);
    }
    let res;
    try {
      res = await route(request, env, url);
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

async function route(request, env, url) {
  const p = url.pathname, m = request.method;
  if (p === '/api/paddle/webhook' && m === 'POST') return webhook(request, env);  // Paddle signature check
  checkOrigin(request, env);                                                        // everything else is called by our pages
  if (p === '/api/config' && m === 'GET') { logMissing(env); return json(publicConfig(env)); }
  if (p === '/api/claim' && m === 'POST') return claim(request, env);
  if (p === '/api/me' && m === 'GET') return me(request, env);
  if (p === '/api/restore' && m === 'POST') return restore(request, env);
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

let schemaReady = null;
function db(env) {
  if (!env.DB) throw new HttpError(503, 'not_configured');
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady.then(() => env.DB);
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

// exported for tests
// For unit tests only. Not reachable over HTTP: only the default export's fetch() is served.
export const _test = { verifySignature, normalizeKey, newLicenseKey, isActive, summary, publicConfig, hostAllowed, logMissing };
