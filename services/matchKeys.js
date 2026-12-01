/**
 * Identity keys used to recognise the same person across GoHighLevel contacts,
 * AudienceLab enrichment results, pixel visitors and audience snapshots.
 *
 *   e:<email>              lower-cased email
 *   h:<sha256>             sha256 of the lower-cased email (AudienceLab's HEM)
 *   p:<10 digits>          US phone number
 *   n:<first>|<last>|<zip5> name + ZIP, for people without email/phone overlap
 *
 * Field names differ by source and plan, so `keysFromRecord` scans any flat or
 * nested object by key pattern instead of relying on exact column names.
 */
const crypto = require('crypto');

const EMAIL_RX = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

function normEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  return EMAIL_RX.test(s) ? s : '';
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
}

function normName(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
}

function zip5(z) {
  const d = String(z || '').replace(/\D/g, '');
  return d.length >= 5 ? d.slice(0, 5) : '';
}

function splitList(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.flatMap(splitList);
  if (typeof v === 'object') return [];
  return String(v).split(/[,;|]/).map(x => x.trim()).filter(Boolean);
}

function isHash(s) {
  return /^[a-f0-9]{64}$/i.test(String(s || '').trim());
}

/** Build the key set from already-separated identity parts. */
function buildKeys({ emails = [], hashes = [], phones = [], firstName = '', lastName = '', zips = [] }) {
  const keys = new Set();
  for (const e of emails) {
    const n = normEmail(e);
    if (n) { keys.add('e:' + n); keys.add('h:' + sha256(n)); }
  }
  for (const h of hashes) if (isHash(h)) keys.add('h:' + String(h).trim().toLowerCase());
  for (const p of phones) { const n = normPhone(p); if (n) keys.add('p:' + n); }
  const f = normName(firstName), l = normName(lastName);
  if (f && l) for (const z of zips) { const n = zip5(z); if (n) keys.add('n:' + f + '|' + l + '|' + n); }
  return keys;
}

function flattenLower(obj, out = {}, prefix = '') {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = (prefix ? prefix + '.' : '') + String(k).toLowerCase();
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenLower(v, out, key);
    else out[key] = v;
  }
  return out;
}

/** Pull identity parts out of any record (AudienceLab row, pixel profile, enrichment result). */
function partsFromRecord(rec) {
  const flat = flattenLower(rec);
  const parts = { emails: [], hashes: [], phones: [], firstName: '', lastName: '', zips: [] };
  for (const [k, v] of Object.entries(flat)) {
    const leaf = k.split('.').pop();
    if (/sha256|hem/.test(leaf)) { parts.hashes.push(...splitList(v)); continue; }
    if (/email/.test(leaf) && !/domain|valid|status|score|date|hash/.test(leaf)) { parts.emails.push(...splitList(v)); continue; }
    if (/(phone|mobile|direct_number|cell|wireless|landline)/.test(leaf) && !/dnc|type|valid|status|score|carrier|date/.test(leaf)) { parts.phones.push(...splitList(v)); continue; }
    if (/(^|_)zip(code)?$|postal_?code/.test(leaf)) { parts.zips.push(...splitList(v)); continue; }
    if (/^(first_?name|firstname)$/.test(leaf) && !parts.firstName) parts.firstName = String(v || '');
    if (/^(last_?name|lastname)$/.test(leaf) && !parts.lastName) parts.lastName = String(v || '');
  }
  return parts;
}

function keysFromRecord(rec) {
  return buildKeys(partsFromRecord(rec));
}

/** Which kind of key matched, in plain words, for the UI. */
function describeKey(k) {
  if (!k) return '';
  if (k.startsWith('e:')) return 'email';
  if (k.startsWith('h:')) return 'email (hashed)';
  if (k.startsWith('p:')) return 'phone';
  if (k.startsWith('n:')) return 'name + ZIP';
  return k;
}

module.exports = {
  normEmail, normPhone, normName, zip5, sha256, splitList,
  buildKeys, partsFromRecord, keysFromRecord, describeKey
};
