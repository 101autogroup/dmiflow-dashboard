/**
 * Shared in-market cache for demo accounts.
 *
 * Instead of every demo paging through the whole in-market audience (slow, and
 * each read counts against AudienceLab's monthly contact limit), the daily cron
 * reads DEMO_AUDIENCE_ID once and stores only its match keys here. A demo's
 * customers are then checked against this collection instantly.
 *
 * Keys are the same ones the normal Buyer Radar run uses (services/matchKeys.js),
 * so a demo match means the same thing as a client match.
 */
const mongoose = require('mongoose');
const crypto = require('crypto');
const al = require('./audiencelabApi');
const mk = require('./matchKeys');
const Owner = require('../models/Owner');

const DAY = 86400000;
const IN_MARKET_GRACE_DAYS = 60; // same rule as services/owners.js
const SOURCE = 'demo-cache';

// Only a one-way hash of each match key is stored, never a readable email or phone
const h = k => crypto.createHash('sha256').update('emx|' + k).digest('base64').slice(0, 22);

const keySchema = new mongoose.Schema({ k: { type: String, index: true }, r: String }, { versionKey: false });
const AudienceKey = mongoose.models.DemoAudienceKey || mongoose.model('DemoAudienceKey', keySchema, 'demo_audience_keys');

const stateSchema = new mongoose.Schema({
  _id: String,
  audienceId: String,
  runId: String,
  page: { type: Number, default: 0 },
  totalPages: { type: Number, default: 0 },
  records: { type: Number, default: 0 },
  startedAt: Date,
  completedAt: Date,      // last full pass
  completedRunId: String, // keys of this run are the live cache
  lastError: String
}, { versionKey: false });
const CacheState = mongoose.models.DemoCacheState || mongoose.model('DemoCacheState', stateSchema, 'demo_cache_state');

// "Emilytix Demo - SoCal Car Shoppers (LA + Ventura)" in AudienceLab (NCS workspace), refreshed daily.
// Override with DEMO_AUDIENCE_ID in Vercel.
const DEFAULT_AUDIENCE_ID = '9d8d8ce2-da90-4212-b279-1093b494d023';
function audienceId() { return process.env.DEMO_AUDIENCE_ID || DEFAULT_AUDIENCE_ID; }

// ---------------------------------------------------------------- NCS Radar keys (7-day window)
//
// While the NCS account's daily run pages its "NCS Radar - ..." intent
// audiences (about 92k shoppers), every record's match keys are also stored
// here (hashed). Demos match against anyone seen in the last WINDOW_DAYS, at
// no extra AudienceLab cost. hi = seen in a high-intent audience at least once.
const WINDOW_DAYS = Number(process.env.DEMO_WINDOW_DAYS) || 7;
// hi: seen in a high-intent audience · d: last seen · f: first seen · t: audience topics (New cars, Leases...)
// Shopper history: every key downloaded is kept this long (hashed only, no
// readable contact info), then deleted. Demos still only match the last WINDOW_DAYS.
const RETAIN_DAYS = Number(process.env.SHOPPER_HISTORY_DAYS) || 90;
// ds: days seen (YYYY-MM-DD, Pacific) - z: ZIP5 of the shopper, when the record has one
const radarSchema = new mongoose.Schema({ _id: String, hi: Boolean, d: Date, f: Date, t: [String], ds: [String], z: String, la: mongoose.Schema.Types.Mixed }, { versionKey: false });
radarSchema.index({ d: 1 });
const RadarKey = mongoose.models.DemoRadarKey || mongoose.model('DemoRadarKey', radarSchema, 'demo_radar_keys');
const windowStart = () => new Date(Date.now() - WINDOW_DAYS * DAY);

/** True when this account's audiences are the NCS Radar audiences (the demo's source). */
function isRadarSource(audiences) {
  return (audiences || []).some(a => /^NCS Radar/i.test(a.name || ''));
}

/** Called from the NCS run for every audience page it reads. */
async function storeRecords(records, aud, totals) {
  const now = new Date();
  const hi = aud.tier !== 'medium';
  const day = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); // YYYY-MM-DD
  const ops = [];
  const seen = new Set();
  for (const rec of records || []) {
    const parts = mk.partsFromRecord(rec);
    const z = mk.zip5(parts.zips[0] || (parts.addresses[0] && parts.addresses[0].zip));
    for (const k of mk.buildKeys(parts)) {
      const id = h(k);
      if (seen.has(id)) continue;
      seen.add(id);
      // la.<audienceId>: last time seen in that audience (lets clients match the history per audience)
      const update = { $max: { d: now, hi, ['la.' + aud.id]: now }, $min: { f: now }, $addToSet: { t: aud.topic || 'Car shopping', ds: day } };
      if (z) update.$set = { z };
      ops.push({ updateOne: { filter: { _id: id }, update, upsert: true } });
    }
  }
  let newKeys = 0; // shoppers never seen before in the history window
  for (let i = 0; i < ops.length; i += 2000) {
    const r = await RadarKey.bulkWrite(ops.slice(i, i + 2000), { ordered: false });
    newKeys += (r && (r.upsertedCount != null ? r.upsertedCount : (r.nUpserted || 0))) || 0;
  }
  if (totals) {
    const p = 'aud.' + aud.id + '.';
    const set = { [p + 'name']: aud.name, [p + 'tier']: aud.tier, [p + 'total']: totals.total, [p + 'at']: now };
    if (totals.done) set[p + 'doneAt'] = now; // fully read at least once; never unset mid-reload
    await CacheState.collection.updateOne({ _id: 'radar' }, { $set: set }, { upsert: true });
  }
  return { newKeys };
}

/** Ready once every Radar audience has been read in full within the window. */
async function radarReady() {
  const doc = await CacheState.collection.findOne({ _id: 'radar' });
  const auds = Object.values((doc && doc.aud) || {}).filter(a => a && a.at && Date.now() - new Date(a.at) < WINDOW_DAYS * DAY);
  if (!auds.length || auds.some(a => !a.doneAt || Date.now() - new Date(a.doneAt) > WINDOW_DAYS * DAY)) return false;
  return !!(await RadarKey.exists({ d: { $gte: windowStart() } }));
}

/**
 * Load the NCS Radar audiences straight into the demo cache (found by name,
 * same audiences the NCS account uses). For a first fill or a manual refresh;
 * after that the NCS daily run keeps the keys fresh. Resumable until `deadline`.
 */
const RADAR_NAMES = [
  { name: 'NCS Radar - New Car Shoppers (High)', topic: 'New cars', tier: 'high' },
  { name: 'NCS Radar - Lease Shoppers (High)', topic: 'Leases', tier: 'high' },
  { name: 'NCS Radar - Used Car Shoppers (High)', topic: 'Used cars', tier: 'high' },
  { name: 'NCS Radar - Trade-in and Financing (High)', topic: 'Trade-in & financing', tier: 'high' },
  { name: 'NCS Radar - Car Shopping Sites (High)', topic: 'Edmunds / Cars.com', tier: 'high' },
  { name: 'NCS Radar - All Car Shoppers (Medium)', topic: 'Car shopping', tier: 'medium' }
];
async function loadRadar(deadline) {
  if (!al.configured()) return 'radar load skipped (no AudienceLab key)';
  let st = await CacheState.collection.findOne({ _id: 'radarload' });
  if (!st || st.finishedAt) {
    const all = await al.listAudiences();
    const byName = new Map(all.map(a => [String(a.name || '').trim(), a]));
    const list = RADAR_NAMES.map(r => { const a = byName.get(r.name); return a ? { id: String(a.id || a.audience_id || a._id), ...r } : null; }).filter(Boolean);
    if (!list.length) return 'radar load: NCS Radar audiences not found in AudienceLab';
    st = { _id: 'radarload', list, idx: 0, page: 0, startedAt: new Date(), finishedAt: null };
    await CacheState.collection.replaceOne({ _id: 'radarload' }, st, { upsert: true });
  }
  while (Date.now() < deadline) {
    const aud = st.list[st.idx];
    if (!aud) {
      await CacheState.collection.updateOne({ _id: 'radarload' }, { $set: { finishedAt: new Date() } });
      const info = await radarInfo();
      return `radar loaded: ${st.list.length} NCS Radar audiences, ${info.shoppers.toLocaleString()} shoppers`;
    }
    const r = await al.audiencePage(aud.id, st.page + 1);
    const done = !r.records.length || !r.totalPages || st.page + 1 >= r.totalPages;
    await storeRecords(r.records, aud, { total: r.total, done });
    if (done) { st.idx += 1; st.page = 0; } else st.page += 1;
    await CacheState.collection.updateOne({ _id: 'radarload' }, { $set: { idx: st.idx, page: st.page } });
  }
  const aud = st.list[st.idx];
  return `demo cache page radar ${st.idx + 1}/${st.list.length}${aud ? ' (' + aud.topic + ', page ' + st.page + ')' : ''}`;
}

/** Shoppers in the Radar audiences (sum of each audience's latest size; people can be in several). */
async function radarInfo() {
  const doc = await CacheState.collection.findOne({ _id: 'radar' });
  const auds = Object.values((doc && doc.aud) || {}).filter(a => a && a.at && Date.now() - new Date(a.at) < WINDOW_DAYS * DAY);
  return { audiences: auds.length, shoppers: auds.reduce((n, a) => n + (a.total || 0), 0), windowDays: WINDOW_DAYS };
}

async function state() {
  return (await CacheState.findById('demo').lean()) || null;
}

/** True once at least one full pass of the demo audience is stored. */
async function ready() {
  if (await radarReady()) return true;
  const s = await state();
  return !!(s && s.completedRunId && s.audienceId === audienceId());
}

/**
 * Read the demo audience into the cache until `deadline`. Resumable across
 * calls; one full pass per day. Returns a short status string.
 */
async function refresh(deadline) {
  // Shopper history keeps RETAIN_DAYS; only keys not seen in that long are deleted
  const pruned = await RadarKey.deleteMany({ d: { $lt: new Date(Date.now() - RETAIN_DAYS * DAY) } });
  const load = await CacheState.collection.findOne({ _id: 'radarload' });
  if (await radarReady() && !(load && !load.finishedAt)) {
    const info = await radarInfo();
    const kept = await RadarKey.estimatedDocumentCount();
    return `demo uses NCS Radar keys (${info.shoppers.toLocaleString()} shoppers, last ${WINDOW_DAYS} days); history ${kept.toLocaleString()} keys over ${RETAIN_DAYS} days, ${pruned.deletedCount || 0} expired removed`;
  }
  return loadRadar(deadline);
}

/** Old single-audience demo cache (SoCal shoppers), no longer used once Radar keys exist. */
async function refreshLegacy(deadline) {
  const id = audienceId();
  if (!id || !al.configured()) return 'demo cache skipped (no DEMO_AUDIENCE_ID or AudienceLab key)';
  let s = await state();
  const fresh = s && s.audienceId === id && s.completedAt && Date.now() - new Date(s.completedAt) < 20 * 3600000 && (!s.runId || s.runId === s.completedRunId);
  if (fresh) return 'demo cache already fresh';
  if (!s || s.audienceId !== id || !s.runId || s.runId === s.completedRunId) {
    s = { _id: 'demo', audienceId: id, runId: 'r' + Date.now(), page: 0, totalPages: 0, records: 0, startedAt: new Date(), completedAt: s && s.audienceId === id ? s.completedAt : null, completedRunId: s && s.audienceId === id ? s.completedRunId : null, lastError: '' };
    await CacheState.replaceOne({ _id: 'demo' }, s, { upsert: true });
  }
  try {
    while (Date.now() < deadline) {
      const r = await al.audiencePage(id, s.page + 1);
      const docs = [];
      for (const rec of r.records) for (const k of mk.keysFromRecord(rec)) docs.push({ k: h(k), r: s.runId });
      if (docs.length) await AudienceKey.insertMany(docs, { ordered: false });
      s.page += 1; s.totalPages = r.totalPages; s.records = r.total;
      const finished = !r.records.length || !r.totalPages || s.page >= r.totalPages;
      if (finished) {
        await AudienceKey.deleteMany({ r: { $ne: s.runId } });
        await CacheState.updateOne({ _id: 'demo' }, { $set: { page: s.page, totalPages: s.totalPages, records: s.records, completedAt: new Date(), completedRunId: s.runId, lastError: '' } });
        return `demo cache refreshed: ${s.records.toLocaleString()} in-market shoppers`;
      }
      await CacheState.updateOne({ _id: 'demo' }, { $set: { page: s.page, totalPages: s.totalPages, records: s.records } });
    }
    return `demo cache page ${s.page}/${s.totalPages}`;
  } catch (e) {
    await CacheState.updateOne({ _id: 'demo' }, { $set: { lastError: e.message.slice(0, 300) } });
    return 'demo cache error: ' + e.message.slice(0, 120);
  }
}

/**
 * Check a demo account's uploaded customers against the cache and record
 * in-market signals. The caller runs the normal rollup afterwards.
 */
async function matchOwners(user) {
  if (await radarReady()) return matchRadar(user);
  const s = await state();
  if (!s || !s.completedRunId) return { checked: 0, inMarket: 0, ready: false };
  const { ownerKeys } = require('./owners');
  const owners = await Owner.find({ accountId: user._id, sample: { $ne: true } })
    .select('_id soldAt firstName lastName email phone address zip otherEmails otherPhones enriched signals').lean();
  const keysOf = new Map(owners.map(o => [String(o._id), ownerKeys(o)]));
  const all = [...new Set([].concat(...keysOf.values()))];
  const byHash = new Map(all.map(k => [h(k), k]));
  const hashes = [...byHash.keys()];
  const hit = new Set();
  for (let i = 0; i < hashes.length; i += 2000) {
    (await AudienceKey.find({ r: s.completedRunId, k: { $in: hashes.slice(i, i + 2000) } }).select('k').lean()).forEach(d => hit.add(byHash.get(d.k)));
  }
  const now = new Date();
  let inMarket = 0, possible = 0;
  for (const o of owners) {
    const keys = keysOf.get(String(o._id)).filter(k => hit.has(k));
    const graceEnd = o.soldAt ? new Date(o.soldAt).getTime() + IN_MARKET_GRACE_DAYS * DAY : 0;
    const matched = keys.length > 0 && Date.now() > graceEnd;
    const sigs = (o.signals || []).slice();
    const i = sigs.findIndex(x => x.type === 'in_market' && x.source === SOURCE);
    if (matched) {
      const best = keys.sort((a, b) => mk.keyRank(a) - mk.keyRank(b))[0];
      // only email/phone matches count as shopping now; name + ZIP / household is "Possible"
      if (mk.keyRank(best) <= 1) inMarket++; else possible++;
      const sig = { type: 'in_market', source: SOURCE, firstAt: i >= 0 ? sigs[i].firstAt : now, lastAt: now, active: true, matchedOn: mk.describeKey(best) || 'audience',
        topic: 'Car shopping (high intent)', tier: 'high', strong: mk.keyRank(best) <= 1 };
      if (i >= 0) sigs[i] = sig; else sigs.push(sig);
    } else if (i >= 0 && sigs[i].active) {
      sigs[i] = { ...sigs[i], active: false };
    } else continue;
    await Owner.updateOne({ _id: o._id }, { $set: { signals: sigs } });
  }
  return { checked: owners.length, inMarket, possible, ready: true };
}

/**
 * Same as matchOwners, against the NCS Radar keys seen in the last WINDOW_DAYS.
 * One in_market signal per audience topic (New cars, Leases, Used cars, ...),
 * with first/last seen and what it matched on, like a live Buyer Radar account.
 */
const RADAR = 'demo-radar:';
const MEDIUM_TOPICS = new Set(['Car shopping']);
async function matchRadar(user) {
  const { ownerKeys } = require('./owners');
  const owners = await Owner.find({ accountId: user._id, sample: { $ne: true } })
    .select('_id soldAt firstName lastName email phone address zip otherEmails otherPhones enriched signals').lean();
  const keysOf = new Map(owners.map(o => [String(o._id), ownerKeys(o)]));
  const all = [...new Set([].concat(...keysOf.values()))];
  const byHash = new Map(all.map(k => [h(k), k]));
  const hashes = [...byHash.keys()];
  const hit = new Map(); // key -> { hi, d, f, t }
  const since = windowStart();
  for (let i = 0; i < hashes.length; i += 2000) {
    (await RadarKey.find({ _id: { $in: hashes.slice(i, i + 2000) }, d: { $gte: since } }).lean()).forEach(doc => hit.set(byHash.get(doc._id), doc));
  }
  const now = new Date();
  let inMarket = 0, possible = 0;
  for (const o of owners) {
    const keys = keysOf.get(String(o._id)).filter(k => hit.has(k));
    const graceEnd = o.soldAt ? new Date(o.soldAt).getTime() + IN_MARKET_GRACE_DAYS * DAY : 0;
    const matched = keys.length > 0 && Date.now() > graceEnd;
    // topic -> best evidence
    const topics = new Map();
    if (matched) {
      for (const k of keys) {
        const doc = hit.get(k);
        const list = doc.t && doc.t.length ? doc.t : [doc.hi ? 'Car shopping (high intent)' : 'Car shopping'];
        for (const topic of list) {
          const tier = MEDIUM_TOPICS.has(topic) ? 'medium' : 'high';
          const prev = topics.get(topic);
          const f = doc.f || doc.d, d = doc.d;
          if (!prev) topics.set(topic, { key: k, tier, f, d });
          else {
            if (mk.keyRank(k) < mk.keyRank(prev.key)) prev.key = k;
            if (f && (!prev.f || f < prev.f)) prev.f = f;
            if (d && (!prev.d || d > prev.d)) prev.d = d;
          }
        }
      }
    }
    const old = o.signals || [];
    const keep = old.filter(x => !(x.type === 'in_market' && (x.source === SOURCE || String(x.source || '').startsWith(RADAR))));
    const sigs = keep.slice();
    const current = new Set();
    let shop = false;
    for (const [topic, ev] of topics) {
      const source = RADAR + topic;
      current.add(source);
      const prev = old.find(x => x.type === 'in_market' && x.source === source);
      const strong = mk.keyRank(ev.key) <= 1;
      if (strong && ev.tier === 'high') shop = true;
      sigs.push({ type: 'in_market', source, firstAt: prev && prev.firstAt && (!ev.f || new Date(prev.firstAt) < new Date(ev.f)) ? prev.firstAt : (ev.f || now),
        lastAt: ev.d || now, active: true, matchedOn: mk.describeKey(ev.key) || 'audience', topic, tier: ev.tier, strong });
    }
    // earlier demo signals that are no longer seen: keep as ended history
    for (const x of old) {
      if (x.type === 'in_market' && (x.source === SOURCE || String(x.source || '').startsWith(RADAR)) && !current.has(x.source)) sigs.push({ ...x, active: false });
    }
    if (topics.size) { if (shop) inMarket++; else possible++; }
    if (!topics.size && !old.some(x => x.type === 'in_market' && x.active && (x.source === SOURCE || String(x.source || '').startsWith(RADAR)))) continue;
    await Owner.updateOne({ _id: o._id }, { $set: { signals: sigs } });
  }
  return { checked: owners.length, inMarket, possible, ready: true };
}

module.exports = { hashKey: h, RadarKey, CacheState, refresh, refreshLegacy, loadRadar, ready, matchOwners, state, audienceId, storeRecords, isRadarSource, radarInfo, radarReady, WINDOW_DAYS, RETAIN_DAYS };
