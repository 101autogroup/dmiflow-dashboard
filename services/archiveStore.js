/**
 * Searchable copy of the Radar archive in MongoDB (radar_shoppers), one compact
 * record per person, for the admin archive page. The worker server keeps the full
 * downloads (services/radarArchive.js); the dashboard cannot read that disk.
 *
 * Holds readable contact details: only ever expose behind requireAdmin.
 */
const zlib = require('zlib');
const mongoose = require('mongoose');

const col = () => mongoose.connection.collection('radar_shoppers');
// one person's full record as downloaded (gzipped JSON) plus the days they were seen
const details = () => mongoose.connection.collection('radar_shopper_details');
// Kept in the server's raw files only: using these to pick who gets an offer or
// credit is a fair-lending problem, so they never reach the dashboard
const WITHHELD = /ethnic|religion|credit_rating/i;
const DAY_RX = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86400000;
const str = v => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
const escRx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dayPT = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

let indexed = null;
function ensureIndexes() {
  if (!indexed) {
    indexed = Promise.all([{ l: -1, _id: 1 }, { f: -1, _id: 1 }, { n: -1, _id: 1 }, { q: 1 }, { d: 1, l: -1 }, { z: 1 }].map(i => col().createIndex(i)))
      .catch(e => { indexed = null; throw e; });
  }
  return indexed;
}

/** Lower-cased words a person can be found by (matched from the start of each). */
function searchTerms(s) {
  const fn = String(s.fn || '').toLowerCase(), ln = String(s.ln || '').toLowerCase();
  return [...new Set([fn, ln, fn && ln ? fn + ' ' + ln : '', String(s.em || '').toLowerCase(), String(s.ph || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')].filter(Boolean))];
}

async function saveDetails(list) {
  if (!list.length) return;
  await details().bulkWrite(list.map(({ _id, data, days }) => ({
    replaceOne: { filter: { _id }, upsert: true, replacement: { days, z: zlib.gzipSync(JSON.stringify(Object.fromEntries(Object.entries(data).filter(([k]) => !WITHHELD.test(k))))) } }
  })), { ordered: false });
}

async function person(id) {
  const [s, d] = await Promise.all([col().findOne({ _id: id }), details().findOne({ _id: id })]);
  if (!s) return null;
  return { ...s, days: (d && d.days) || [], data: d ? JSON.parse(zlib.gunzipSync(d.z.buffer)) : null };
}

async function save(list) {
  if (!list.length) return;
  await col().bulkWrite(list.map(({ _id, ...s }) => ({ replaceOne: { filter: { _id }, replacement: { ...s, q: searchTerms(s) }, upsert: true } })), { ordered: false });
}

/** Clean filters from the query string (every value is a plain string from a known set). */
function parseFilters(q = {}) {
  const pick = (v, list) => (list.includes(v) ? v : '');
  return {
    search: str(q.search),
    topic: str(q.topic),
    dealer: str(q.dealer),
    intent: pick(q.intent, ['high', 'medium']),
    zip: str(q.zip).replace(/\D/g, '').slice(0, 5),
    dateBy: pick(q.dateBy, ['first']) || 'last',
    range: pick(q.range, ['1', '7', '30', '90', 'custom']),
    from: DAY_RX.test(q.from) ? q.from : '',
    to: DAY_RX.test(q.to) ? q.to : '',
    sort: pick(q.sort, ['first', 'days']) || 'last'
  };
}

function buildFilter(f) {
  const w = {};
  if (f.search) {
    let s = f.search.toLowerCase().replace(/\s+/g, ' ');
    const digits = s.replace(/\D/g, '');
    if (digits.length >= 3 && /^[\d\s()+.-]+$/.test(s)) s = digits.replace(/^1(?=\d{10}$)/, '');
    w.q = { $regex: '^' + escRx(s) };
  }
  if (f.topic) w.t = f.topic;
  if (f.dealer === 'any') w['d.0'] = { $exists: true };
  else if (f.dealer === 'none') w['d.0'] = { $exists: false };
  else if (f.dealer) w.d = f.dealer;
  if (f.intent) w.hi = f.intent === 'high';
  if (f.zip) w.z = f.zip.length === 5 ? f.zip : { $regex: '^' + f.zip };
  const field = f.dateBy === 'first' ? 'f' : 'l';
  if (f.range === 'custom') {
    if (f.from || f.to) w[field] = { ...(f.from && { $gte: f.from }), ...(f.to && { $lte: f.to }) };
  } else if (f.range) w[field] = { $gte: dayPT(new Date(Date.now() - (Number(f.range) - 1) * DAY)) };
  return w;
}

const SORTS = { last: { l: -1, _id: 1 }, first: { f: -1, _id: 1 }, days: { n: -1, _id: 1 } };

async function search(f, page, size) {
  const w = buildFilter(f);
  const [total, rows] = await Promise.all([
    Object.keys(w).length ? col().countDocuments(w) : col().estimatedDocumentCount(),
    col().find(w).sort(SORTS[f.sort]).skip((page - 1) * size).limit(size).toArray()
  ]);
  return { total, rows };
}

const cursor = (f, limit) => col().find(buildFilter(f)).sort(SORTS[f.sort]).limit(limit).batchSize(1000);

async function overview() {
  const last = await col().find().sort({ l: -1, _id: 1 }).limit(1).project({ l: 1 }).next();
  if (!last) return { total: 0 };
  const [total, today, fresh, matched, topics, dealers, run] = await Promise.all([
    col().estimatedDocumentCount(), col().countDocuments({ l: last.l }), col().countDocuments({ f: last.l }),
    col().countDocuments({ 'd.0': { $exists: true } }), col().distinct('t'), col().distinct('d'),
    mongoose.connection.collection('radar_worker').find({ archive: { $exists: true } }).sort({ day: -1 }).limit(1).next()
  ]);
  return { total, lastDay: last.l, today, fresh, matched, topics: topics.filter(Boolean).sort(), dealers: dealers.filter(Boolean).sort(), archive: (run && run.archive) || null };
}

/** What each daily run recorded, newest first (kept since Dec 2026, before the archive existed). */
async function dailyLog(limit = 60) {
  const runs = await mongoose.connection.collection('radar_worker').find({ _id: { $regex: '^run:' } }).sort({ day: -1 }).limit(limit)
    .project({ day: 1, phase: 1, download: 1, results: 1, 'archive.shoppers': 1 }).toArray();
  return runs.map(r => {
    const auds = Object.values(r.download || {});
    const sum = Object.values(r.results || {}).map(x => x.summary || '').join(' ');
    const pushed = sum.match(/([\d,]+) re-active clients? pushed/);
    return {
      day: r.day, done: r.phase === 'done', records: auds.reduce((n, a) => n + (a.total || 0), 0),
      newKeys: auds.some(a => a.newKeys != null) ? auds.reduce((n, a) => n + (a.newKeys || 0), 0) : null,
      pushed: pushed ? Number(pushed[1].replace(/,/g, '')) : null, archived: !!r.archive,
      audiences: auds.map(a => ({ name: String(a.name || '').replace(/^NCS Radar - /, ''), total: a.total || 0 }))
    };
  });
}

module.exports = { saveDetails, person, dailyLog, save, ensureIndexes, parseFilters, buildFilter, search, cursor, overview };
