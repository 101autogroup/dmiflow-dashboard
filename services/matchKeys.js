/**
 * Identity keys used to recognise the same person across GoHighLevel contacts,
 * AudienceLab enrichment results, pixel visitors and audience snapshots.
 *
 *   e:<email>              lower-cased email
 *   h:<sha256>             sha256 of the lower-cased email (AudienceLab's HEM)
 *   p:<10 digits>          US phone number
 *   n:<first>|<last>|<zip5> name + ZIP, for people without email/phone overlap
 *   a:<street line>|<zip5> household - anyone at the same street address
 *                          (spouse, family member), unit number included so
 *                          apartments in one building stay separate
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

const STREET_WORDS = {
  street: 'st', avenue: 'ave', av: 'ave', boulevard: 'blvd', drive: 'dr', road: 'rd', lane: 'ln',
  court: 'ct', place: 'pl', circle: 'cir', terrace: 'ter', parkway: 'pkwy', highway: 'hwy',
  way: 'way', trail: 'trl', square: 'sq', north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
  apartment: 'unit', apt: 'unit', suite: 'unit', ste: 'unit', unit: 'unit', no: 'unit'
};

/**
 * Normalise a street line so "123 N. Main Street, Apt 4" and "123 n main st #4"
 * agree. Returns '' unless it starts with a house number (PO boxes and
 * city-only values are not a household).
 */
function normStreet(s) {
  const words = String(s || '').toLowerCase().normalize('NFKD')
    .replace(/#\s*/g, ' unit ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/).filter(Boolean)
    .map(w => STREET_WORDS[w] || w);
  if (!words.length || !/^\d+[a-z]?$/.test(words[0])) return '';
  // "unit unit 4" -> "unit 4"
  return words.filter((w, i) => !(w === 'unit' && words[i - 1] === 'unit')).join(' ');
}

/** Build the key set from already-separated identity parts. */
function buildKeys({ emails = [], hashes = [], phones = [], firstName = '', lastName = '', zips = [], addresses = [] }) {
  const keys = new Set();
  for (const e of emails) {
    const n = normEmail(e);
    if (n) { keys.add('e:' + n); keys.add('h:' + sha256(n)); }
  }
  for (const h of hashes) if (isHash(h)) keys.add('h:' + String(h).trim().toLowerCase());
  for (const p of phones) { const n = normPhone(p); if (n) keys.add('p:' + n); }
  const f = normName(firstName), l = normName(lastName);
  if (f && l) for (const z of zips) { const n = zip5(z); if (n) keys.add('n:' + f + '|' + l + '|' + n); }
  // addresses: [{ street, zip }]
  for (const a of addresses) {
    const st = normStreet(a && a.street), z = zip5(a && a.zip);
    if (st && z) keys.add('a:' + st + '|' + z);
  }
  return keys;
}

/** Strength of a key for picking how a match is shown: lower is stronger. */
function keyRank(k) {
  if (k.startsWith('e:') || k.startsWith('h:')) return 0;
  if (k.startsWith('p:')) return 1;
  if (k.startsWith('n:')) return 2;
  return 3; // a: household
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
  const parts = { emails: [], hashes: [], phones: [], firstName: '', lastName: '', zips: [], addresses: [] };
  // street lines grouped by prefix (personal_, business_, ...) so each pairs with its own ZIP
  const streets = {}, zipsBy = {};
  for (const [k, v] of Object.entries(flat)) {
    const leaf = k.split('.').pop();
    const pre = k.slice(0, k.length - leaf.length) + leaf.replace(/(address(_?line)?_?1?|street(_?address)?|address1|zip(code)?|postal_?code)$/, '');
    if (/(^|_)(address(_?line)?_?1?|street(_?address)?|address1)$/.test(leaf) && !/email|ip|mac|web/.test(leaf)) {
      const val = splitList(v)[0];
      if (val && !streets[pre]) streets[pre] = val;
    }
    if (/(^|_)zip(code)?$|postal_?code/.test(leaf)) { const z = splitList(v)[0]; if (z && !zipsBy[pre]) zipsBy[pre] = z; }
    if (/sha256|hem/.test(leaf)) { parts.hashes.push(...splitList(v)); continue; }
    if (/email/.test(leaf) && !/domain|valid|status|score|date|hash/.test(leaf)) { parts.emails.push(...splitList(v)); continue; }
    // an employer's main line is shared by everyone who works there: never an identity
    if (/^(company|business|employer|work|office|corporate)_.*(phone|number|landline)/.test(leaf)) continue;
    if (/(phone|mobile|direct_number|cell|wireless|landline)/.test(leaf) && !/dnc|type|valid|status|score|carrier|date/.test(leaf)) { parts.phones.push(...splitList(v)); continue; }
    if (/(^|_)zip(code)?$|postal_?code/.test(leaf)) { parts.zips.push(...splitList(v)); continue; }
    if (/^(first_?name|firstname)$/.test(leaf) && !parts.firstName) parts.firstName = String(v || '');
    if (/^(last_?name|lastname)$/.test(leaf) && !parts.lastName) parts.lastName = String(v || '');
  }
  const anyZip = parts.zips[0] || '';
  for (const [pre, street] of Object.entries(streets)) {
    // skip business addresses: a shared office is not a household
    if (/business|company|employer|work/.test(pre)) continue;
    parts.addresses.push({ street, zip: zipsBy[pre] || anyZip });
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
  if (k.startsWith('a:')) return 'household (same address)';
  return k;
}

module.exports = {
  normEmail, normPhone, normName, zip5, sha256, splitList, normStreet,
  buildKeys, partsFromRecord, keysFromRecord, describeKey, keyRank
};
