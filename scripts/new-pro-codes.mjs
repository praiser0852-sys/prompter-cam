#!/usr/bin/env node
// Issue free lifetime Pro codes (single use).
//
//   node scripts/new-pro-codes.mjs 3 "note for these codes"
//
// Prints the codes (give them out; they are not saved anywhere) and one SQL statement that stores
// only their SHA-256 hashes. Run that statement against the production D1 database, e.g.
//   npx wrangler d1 execute promptercam --remote --command "<the SQL line>"
// The Worker redeems them at POST /api/redeem; each code works once and gives lifetime Pro.
import { createHash, randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32, same as license keys
const count = Math.max(1, Math.min(500, parseInt(process.argv[2] || '1', 10) || 1));
const note = String(process.argv[3] || '').replace(/'/g, "''").slice(0, 100);

const codes = [];
while (codes.length < count) {
  let s = '';
  for (let i = 0; i < 12; i++) s += ALPHABET[randomInt(32)];
  const code = 'PROMO-' + s.match(/.{4}/g).join('-');
  if (!codes.includes(code)) codes.push(code);
}
const now = Date.now();
const rows = codes.map(c => `('${createHash('sha256').update(c).digest('hex')}', 'lifetime', '${note}', ${now})`);

console.log('Codes (give these out; they are not stored anywhere):');
for (const c of codes) console.log('  ' + c);
console.log('\nSQL for D1 (stores only hashes):');
console.log(`CREATE TABLE IF NOT EXISTS pro_codes (code_hash TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'lifetime', note TEXT, created_at INTEGER NOT NULL, redeemed_at INTEGER, customer_id TEXT); INSERT INTO pro_codes (code_hash, plan, note, created_at) VALUES ${rows.join(', ')};`);
