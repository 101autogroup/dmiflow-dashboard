/**
 * Import sold clients from a spreadsheet (past sales that are not in GHL).
 *
 * Accepts one or more sheets of rows keyed by header. Columns are found by
 * header name, so different logs work without a mapping step:
 *   name        "Client Name" / "Name" / "Customer", or First + Last Name
 *   sold date   "Sold Date" / "Date Sold" / "Delivery Date" / "Date"
 *   vehicle     "Vehicle" / "Car" / "Model"
 *   phones      every column with "phone" in its header
 *   emails      every column with "email" in its header
 *   salesperson, dealership, notes ("Notes" / "Current Car/Notes"), lease expiration
 *
 * The same sale can appear on several sheets (e.g. a "Needs Phone" tab); rows
 * with the same name + sold date + vehicle are merged. Then sales are grouped
 * into people (shared phone or email, else same full name), so a repeat buyer
 * is one owner with a purchase history. People who already exist as owners
 * (same phone/email) get the extra info merged instead of a duplicate.
 */
const crypto = require('crypto');
const Owner = require('../models/Owner');
const mk = require('./matchKeys');
const { ownerKeys } = require('./owners');

// "do not call yet" means not yet (lease not up), so it is not a do-not-contact flag
const DNC_RX = /\b(dnc|dnd|do not (contact|text|email)|(do not|don'?t) call(?! yet)|stop (texting|calling)|remove me|opt(ed)? ?out)\b/i;

// Headers from Excel/CSV often carry a BOM, quotes, stray spaces or a trailing colon
function cleanHeader(h) {
  return String(h || '').replace(/^\uFEFF/, '').replace(/["':*]/g, '').replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function findCol(headers, patterns, exclude) {
  for (const p of patterns) {
    const h = headers.find(x => p.test(cleanHeader(x)) && !(exclude && exclude.test(cleanHeader(x))));
    if (h) return h;
  }
  return null;
}

const NAME_HEADERS = [/^client name$/i, /^customer( full)?( name)?$/i, /^name$/i, /^full ?name$/i,
  /^(buyer|client|contact|purchaser|owner|guest)( full)?( name)?$/i, /^(customer|buyer|client) ?1( name)?$/i];
const FIRST_HEADERS = [/^first ?name$/i, /^first$/i, /^f ?name$/i, /^given ?name$/i, /^(customer|buyer|client|contact) first( name)?$/i];
const LAST_HEADERS = [/^last ?name$/i, /^last$/i, /^l ?name$/i, /^surname$/i, /^family ?name$/i, /^(customer|buyer|client|contact) last( name)?$/i];
// last resort: any header with "name" that is not some other kind of name
const NAME_LOOSE = /name/i;
const NOT_PERSON = /(first|last|sales|dealer|store|user|file|company|business|vehicle|model|make|street|city|account|lender|bank|f ?& ?i|finance|manager|rep)/i;

function parseDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(Date.UTC(y, Number(m[1]) - 1, Number(m[2]), 12));
    return isNaN(d) ? null : d;
  }
  const d = new Date(s);
  return s && !isNaN(d) ? d : null;
}

function mapRow(row) {
  const headers = Object.keys(row);
  const col = (pats, ex) => { const h = findCol(headers, pats, ex); return h ? String(row[h] || '').trim() : ''; };
  let name = col(NAME_HEADERS);
  if (!name) name = [col(FIRST_HEADERS), col(LAST_HEADERS)].filter(Boolean).join(' ');
  if (!name) name = col([NAME_LOOSE], NOT_PERSON);
  // "Last, First" in a single name column
  const lf = name.match(/^([A-Za-z'-]+),\s*([A-Za-z'-]+(?: [A-Za-z'-]+)?)$/);
  if (lf) name = lf[2] + ' ' + lf[1];
  const zip = (col([/^(zip|zip ?code|zipcode|postal|postal ?code|postcode)$/i, /zip/i]).match(/\d{5}/) || [''])[0];
  const phones = headers.filter(h => /(phone|cell|mobile|^tel|telephone)/i.test(cleanHeader(h))).flatMap(h => mk.splitList(row[h])).map(mk.normPhone).filter(Boolean);
  const emails = headers.filter(h => /e-?mail/i.test(cleanHeader(h))).flatMap(h => mk.splitList(row[h])).map(mk.normEmail).filter(Boolean);
  const notes = col([/notes?/i, /comment/i]);
  const leaseExp = col([/lease exp/i, /maturity/i]);
  return {
    name,
    soldAt: parseDate(col([/^sold date$/i, /date sold/i, /delivery date/i, /^(sale|deal|purchase|contract) date$/i, /^sold$/i, /^date$/i])),
    vehicle: col([/^vehicle$/i, /^car$/i, /^model$/i, /^(year make model|ymm|unit|vehicle sold|vehicle purchased)$/i, /vehicle/i]),
    zip,
    salesperson: col([/sales ?person/i, /^rep$/i, /^sales ?rep/i]),
    dealership: col([/dealership/i, /^dealer$/i, /^store$/i]),
    phones, emails, notes, leaseExp
  };
}

function saleKey(r) {
  return [mk.normName(r.name), r.soldAt ? r.soldAt.toISOString().slice(0, 10) : '', String(r.vehicle || '').toLowerCase().trim()].join('|');
}

function uniq(a) { return [...new Set(a.filter(Boolean))]; }

/** Merge rows of every sheet into sales, then sales into people. */
function buildPeople(sheets) {
  const sales = new Map();
  for (const sh of sheets || []) {
    for (const raw of sh.rows || []) {
      if (!raw || typeof raw !== 'object') continue;
      const r = mapRow(raw);
      if (!r.name || !/[a-z]/i.test(r.name)) continue;
      const k = saleKey(r);
      const prev = sales.get(k);
      if (!prev) { sales.set(k, r); continue; }
      prev.phones = uniq(prev.phones.concat(r.phones));
      prev.emails = uniq(prev.emails.concat(r.emails));
      for (const f of ['vehicle', 'salesperson', 'dealership', 'leaseExp', 'zip']) if (!prev[f] && r[f]) prev[f] = r[f];
      prev.notes = uniq([prev.notes, r.notes]).join(' | ');
    }
  }

  // union-find on shared phone/email, else identical full name
  const list = [...sales.values()];
  const parent = list.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map();
  list.forEach((s, i) => {
    const keys = [...s.phones.map(p => 'p:' + p), ...s.emails.map(e => 'e:' + e)];
    if (!keys.length) keys.push('n:' + mk.normName(s.name));
    for (const k of keys) {
      if (owner.has(k)) parent[find(i)] = find(owner.get(k));
      else owner.set(k, i);
    }
  });
  const groups = new Map();
  list.forEach((s, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(s); });

  return [...groups.values()].map(g => {
    g.sort((a, b) => (b.soldAt || 0) - (a.soldAt || 0));
    const latest = g[0];
    const parts = String(latest.name).trim().split(/\s+/);
    const notes = uniq(g.map(s => s.notes)).join(' | ');
    return {
      firstName: parts[0] || '',
      lastName: parts.slice(1).join(' '),
      phones: uniq(g.flatMap(s => s.phones)),
      emails: uniq(g.flatMap(s => s.emails)),
      soldAt: latest.soldAt,
      zip: (g.find(s => s.zip) || {}).zip || '',
      deal: latest.vehicle,
      salesperson: latest.salesperson,
      dealership: latest.dealership,
      leaseExp: uniq(g.map(s => s.leaseExp)).join(' | '),
      notes,
      doNotContact: DNC_RX.test(notes),
      purchases: g.map(s => ({ soldAt: s.soldAt, deal: s.vehicle, dealership: s.dealership })),
      id: 'imp:' + crypto.createHash('sha1').update(mk.normName(latest.name) + '|' + saleKey(g[g.length - 1])).digest('hex').slice(0, 20)
    };
  });
}

async function importSheets(user, sheets) {
  const people = buildPeople(sheets);

  // Everything already on file for this account, in memory: one query, then batched writes
  // the demo's locked sample batch is never merged with real customers
  const existing = await Owner.find({ accountId: user._id, sample: { $ne: true } }).lean();
  const byId = new Map(existing.map(o => [o.externalId, o]));
  const byKey = new Map();
  for (const o of existing) for (const k of o.matchKeys || []) if (!byKey.has(k)) byKey.set(k, o);

  const ops = [];
  let created = 0, updated = 0, mergedIntoExisting = 0;
  for (const p of people) {
    const keys = [...mk.buildKeys({ emails: p.emails, phones: p.phones })];
    const fields = {
      deal: p.deal, salesperson: p.salesperson, dealership: p.dealership, notes: p.notes,
      leaseExp: p.leaseExp, doNotContact: p.doNotContact, purchases: p.purchases
    };
    const same = byId.get(p.id);
    const ex = same || keys.map(k => byKey.get(k)).find(Boolean);
    if (ex) {
      const allE = uniq([ex.email, ...(ex.otherEmails || []), ...p.emails]);
      const allP = uniq([mk.normPhone(ex.phone), ...(ex.otherPhones || []), ...p.phones]);
      const next = { ...ex };
      next.email = ex.email || p.emails[0] || '';
      next.phone = ex.phone || p.phones[0] || '';
      next.otherEmails = allE.filter(e => e !== next.email);
      next.otherPhones = allP.filter(x => x !== mk.normPhone(next.phone));
      for (const [k, v] of Object.entries(fields)) {
        if (ex.source === 'ghl' && k === 'deal') continue; // keep GHL's deal name
        if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) next[k] = v;
      }
      if (!next.soldAt && p.soldAt) next.soldAt = p.soldAt;
      if (!next.zip && p.zip) next.zip = p.zip;
      next.matchKeys = ownerKeys(next);
      const set = {};
      for (const k of ['email', 'phone', 'otherEmails', 'otherPhones', 'soldAt', 'zip', 'matchKeys', ...Object.keys(fields)]) set[k] = next[k];
      ops.push({ updateOne: { filter: { _id: ex._id }, update: { $set: set } } });
      for (const k of next.matchKeys) if (!byKey.has(k)) byKey.set(k, next);
      if (same) updated++; else mergedIntoExisting++;
      continue;
    }
    const doc = {
      accountId: user._id, source: 'import', externalId: p.id,
      firstName: p.firstName, lastName: p.lastName,
      email: p.emails[0] || '', phone: p.phones[0] || '',
      otherEmails: p.emails.slice(1), otherPhones: p.phones.slice(1),
      soldAt: p.soldAt, zip: p.zip || '', stage: 'Imported sale', status: 'won',
      enrichStatus: 'pending', signals: [], inMarketNow: false, onWebsite30d: false,
      ...fields
    };
    doc.matchKeys = ownerKeys(doc);
    ops.push({ insertOne: { document: doc } });
    byId.set(p.id, doc);
    for (const k of doc.matchKeys) if (!byKey.has(k)) byKey.set(k, doc);
    created++;
  }
  for (let i = 0; i < ops.length; i += 500) await Owner.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  const sales = people.reduce((n, p) => n + p.purchases.length, 0);
  return { sales, people: people.length, created, updated, mergedIntoExisting, doNotContact: people.filter(p => p.doNotContact).length };
}

module.exports = { importSheets, buildPeople, mapRow };
