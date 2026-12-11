/**
 * Owners in Market - watches an account's sold clients for signs they are
 * shopping again.
 *
 * One run walks these phases, and is resumable: each call to runStep() works
 * until its deadline, saves where it stopped in user.ownersSync, and the next
 * call continues. The admin "Sync now" button calls it repeatedly; the daily
 * Vercel cron calls it once per account.
 *
 *   import    pull every opportunity in the GHL "Sold Clients" pipeline
 *   contacts  fetch each contact's full record (address, ZIP)
 *   enrich    AudienceLab /enrich: current emails, phones, hashed emails, address
 *   website   match owners against the account's pixel visitors
 *   audience  page through the in-market audience snapshot and match owners
 *   finish    roll up signals into reactivatedAt / lastActiveAt / flags
 *   push      (if on) each newly re-active client into GHL, once: tag, note,
 *             opportunity in the "Re-Active Clients" pipeline
 *   digest    (if a digest email is set) one email listing this run's pushes
 */
const Owner = require('../models/Owner');
const PixelVisitor = require('../models/PixelVisitor');
const ghl = require('./ghl');
const al = require('./audiencelabApi');
const mk = require('./matchKeys');

const DAY = 86400000;
// Signals right after a purchase are not "shopping again" (insurance, accessories,
// lagging in-market data). Default for both; each account sets saleBlackoutDays.
const SALE_BLACKOUT_DAYS = 90;
const WEBSITE_GRACE_DAYS = SALE_BLACKOUT_DAYS;
const IN_MARKET_GRACE_DAYS = SALE_BLACKOUT_DAYS;
const ENRICH_REFRESH_DAYS = 90;
const CONTACT_REFRESH_DAYS = 7;
const MAX_PUSH_TRIES = 3;
// Only clients whose first buying signal is this recent are pushed to GHL
const PUSH_WINDOW_DAYS = 3;
const APP_URL = process.env.APP_URL || 'https://my.emilytix.com';

/** The account's contact-frequency rules, with defaults. */
function rules(user) {
  const c = (user && user.owners) || {};
  const n = (v, d, min, max) => { const x = Number(v); return Number.isFinite(x) && v !== null && v !== '' ? Math.min(max, Math.max(min, Math.round(x))) : d; };
  return {
    blackoutDays: n(c.saleBlackoutDays, SALE_BLACKOUT_DAYS, 0, 730),
    cooldownDays: n(c.pushCooldownDays, 90, 1, 730),
    maxPerYear: n(c.maxPushesPerYear, 2, 1, 12),
    contactedDays: n(c.skipIfContactedDays, 30, 0, 365)
  };
}

/** Newest purchase date (ms) on one sale record, including earlier purchases merged into it. */
function saleTime(o) {
  return Math.max(0, ...[o.soldAt, ...((o.purchases || []).map(p => p.soldAt))].filter(Boolean).map(d => new Date(d).getTime()));
}

/** Keys that tie a person's sale records together: GHL contact, email, phone. */
function personKeys(o) {
  const keys = [];
  if (o.contactId) keys.push('c:' + o.contactId);
  if (o.email) keys.push('e:' + String(o.email).toLowerCase());
  const digits = String(o.phone || '').replace(/\D/g, '').slice(-10);
  if (digits.length === 10) keys.push('p:' + digits);
  return keys;
}

/** ownerId -> newest purchase (ms) by the same person across all their sale records. */
async function latestSaleIndex(user) {
  const owners = await Owner.find({ accountId: user._id }).select('_id contactId email phone soldAt purchases').lean();
  const byKey = new Map();
  for (const o of owners) { const t = saleTime(o); for (const k of personKeys(o)) byKey.set(k, Math.max(byKey.get(k) || 0, t)); }
  const out = new Map();
  for (const o of owners) out.set(String(o._id), Math.max(saleTime(o), ...personKeys(o).map(k => byKey.get(k) || 0)));
  return out;
}

function ownerKeys(o) {
  const en = o.enriched || {};
  return [...mk.buildKeys({
    emails: [o.email, ...(o.otherEmails || []), ...(en.emails || [])],
    hashes: en.hashes || [],
    phones: [o.phone, ...(o.otherPhones || []), ...(en.phones || [])],
    firstName: o.firstName,
    lastName: o.lastName,
    zips: [o.zip, en.zip],
    // household: anyone else at the sold client's home address
    addresses: [{ street: o.address, zip: o.zip }, { street: en.address, zip: en.zip || o.zip }]
  })];
}

function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/);
  return { firstName: parts[0] || '', lastName: parts.length > 1 ? parts.slice(1).join(' ') : '' };
}

// ---------------------------------------------------------------- import

async function importFromGhl(user) {
  const cfg = user.owners || {};
  if (!ghl.configured()) throw new Error('GHL_API_TOKEN is not set in Vercel');
  if (!cfg.ghlLocationId) throw new Error('No GHL location ID in Owners settings');
  const pipe = await ghl.findPipeline(cfg.ghlLocationId, cfg.pipelineName || 'Sold Clients');
  if (!pipe) throw new Error(`Pipeline "${cfg.pipelineName}" not found in GHL location ${cfg.ghlLocationId}`);
  const stageName = {};
  for (const s of pipe.stages || []) stageName[s.id] = s.name;

  const opps = await ghl.listOpportunities(cfg.ghlLocationId, pipe.id);
  let created = 0;
  for (const o of opps) {
    const c = o.contact || {};
    const nm = splitName(c.name || o.name);
    const set = {
      source: 'ghl',
      contactId: o.contactId || c.id || '',
      deal: o.name || '',
      stage: stageName[o.pipelineStageId] || '',
      status: o.status || '',
      value: Number(o.monetaryValue) || 0,
      soldAt: o.createdAt ? new Date(o.createdAt) : null
    };
    // A sale imported from a spreadsheet becomes this GHL opportunity instead of a duplicate
    if (!(await Owner.exists({ accountId: user._id, externalId: String(o.id) }))) {
      const keys = [...mk.buildKeys({ emails: [c.email], phones: [c.phone] })];
      if (keys.length) {
        const imp = await Owner.findOne({ accountId: user._id, source: 'import', matchKeys: { $in: keys } }).select('_id').lean();
        if (imp) await Owner.updateOne({ _id: imp._id }, { $set: { externalId: String(o.id), source: 'ghl' } });
      }
    }
    const r = await Owner.updateOne(
      { accountId: user._id, externalId: String(o.id) },
      {
        $set: set,
        $setOnInsert: {
          firstName: nm.firstName, lastName: nm.lastName,
          email: (c.email || '').toLowerCase(), phone: c.phone || ''
        }
      },
      { upsert: true }
    );
    if (r.upsertedCount) created++;
  }
  let note = `${opps.length} sold clients in "${pipe.name}" (${created} new)`;
  if (cfg.soldStagePipeline && cfg.soldStageName) note += ' · ' + await importSoldStage(user);
  return note;
}

/**
 * New sales: opportunities that reached the "Sold" stage of the leads pipeline.
 * Sale date = when the opportunity moved to that stage. A person already on
 * file (same GHL contact) is not added twice.
 */
async function importSoldStage(user) {
  const cfg = user.owners;
  const pipe = await ghl.findPipeline(cfg.ghlLocationId, cfg.soldStagePipeline);
  if (!pipe) return `pipeline "${cfg.soldStagePipeline}" not found - sold-stage import skipped`;
  const want = String(cfg.soldStageName).trim().toLowerCase();
  const stage = (pipe.stages || []).find(st => String(st.name || '').trim().toLowerCase() === want);
  if (!stage) return `stage "${cfg.soldStageName}" not found in "${pipe.name}" - sold-stage import skipped`;
  const opps = await ghl.listOpportunities(cfg.ghlLocationId, pipe.id, stage.id);
  let created = 0;
  for (const o of opps) {
    const c = o.contact || {};
    const contactId = o.contactId || c.id || '';
    const externalId = String(o.id);
    if (!(await Owner.exists({ accountId: user._id, externalId }))) {
      if (contactId && await Owner.exists({ accountId: user._id, contactId })) continue;
      const keys = [...mk.buildKeys({ emails: [c.email], phones: [c.phone] })];
      if (keys.length && await Owner.exists({ accountId: user._id, matchKeys: { $in: keys } })) continue;
    }
    const nm = splitName(c.name || o.name);
    const soldAt = o.lastStageChangeAt || o.lastStatusChangeAt || o.updatedAt || o.createdAt;
    const r = await Owner.updateOne(
      { accountId: user._id, externalId },
      {
        $set: { source: 'ghl', contactId, deal: o.name || '', stage: stage.name, status: o.status || '', value: Number(o.monetaryValue) || 0 },
        $setOnInsert: {
          soldAt: soldAt ? new Date(soldAt) : new Date(),
          firstName: nm.firstName, lastName: nm.lastName,
          email: (c.email || '').toLowerCase(), phone: c.phone || ''
        }
      },
      { upsert: true }
    );
    if (r.upsertedCount) created++;
  }
  return `${opps.length} in "${pipe.name}" > ${stage.name} (${created} new)`;
}

async function refreshKeys(id) {
  const o = await Owner.findById(id).lean();
  if (o) await Owner.updateOne({ _id: id }, { $set: { matchKeys: ownerKeys(o) } });
}

async function nextContact(user) {
  const o = await Owner.findOne({
    accountId: user._id, contactId: { $nin: [null, ''] }, kind: { $ne: 'shopper' },
    $or: [{ contactFetchedAt: null }, { contactFetchedAt: { $lt: new Date(Date.now() - CONTACT_REFRESH_DAYS * DAY) } }]
  }).select('_id contactId').lean();
  if (!o) return false;
  try {
    const c = await ghl.getContact(o.contactId);
    const set = { contactFetchedAt: new Date() };
    if (c) {
      if (c.firstName) set.firstName = c.firstName;
      if (c.lastName) set.lastName = c.lastName;
      if (c.email) set.email = String(c.email).toLowerCase();
      if (c.phone) set.phone = c.phone;
      if (c.address1) set.address = c.address1;
      if (c.city) set.city = c.city;
      if (c.state) set.state = c.state;
      if (c.postalCode) set.zip = c.postalCode;
    }
    await Owner.updateOne({ _id: o._id }, { $set: set });
  } catch (e) {
    // Skip this contact for now rather than blocking the run
    console.error('GHL contact fetch failed:', o.contactId, e.message);
    await Owner.updateOne({ _id: o._id }, { $set: { contactFetchedAt: new Date() } });
  }
  await refreshKeys(o._id);
  return true;
}

// ---------------------------------------------------------------- enrich

function sameLastName(result, owner) {
  if (!owner.lastName) return true;
  const p = mk.partsFromRecord(result);
  return !p.lastName || mk.normName(p.lastName) === mk.normName(owner.lastName);
}

function pickAddr(rec) {
  const flat = {};
  for (const [k, v] of Object.entries(rec || {})) flat[String(k).toLowerCase()] = v;
  const g = (...ks) => { for (const k of ks) if (flat[k]) return String(Array.isArray(flat[k]) ? flat[k][0] : flat[k]); return ''; };
  return {
    address: g('personal_address', 'address', 'street'),
    city: g('personal_city', 'city'),
    state: g('personal_state', 'state'),
    zip: g('personal_zip', 'zip', 'postal_code')
  };
}

async function nextEnrich(user) {
  const o = await Owner.findOne({
    accountId: user._id, kind: { $ne: 'shopper' },
    $or: [{ enrichStatus: 'pending' }, { enrichedAt: { $lt: new Date(Date.now() - ENRICH_REFRESH_DAYS * DAY) } }]
  }).lean();
  if (!o) return false;

  const first = o.firstName, last = o.lastName;
  const attempts = [];
  if (mk.normEmail(o.email)) attempts.push({ email: mk.normEmail(o.email) });
  if (first && last && mk.normPhone(o.phone)) attempts.push({ first_name: first, last_name: last, phone: mk.normPhone(o.phone) });
  if (first && last && mk.zip5(o.zip)) attempts.push({ first_name: first, last_name: last, personal_zip: mk.zip5(o.zip) });

  try {
    let results = [];
    for (const filter of attempts) {
      results = (await al.enrich(filter)).filter(r => sameLastName(r, o)).slice(0, 3);
      if (results.length) break;
    }
    if (!results.length) {
      await Owner.updateOne({ _id: o._id }, { $set: { enrichStatus: 'not_found', enrichedAt: new Date(), enrichError: '' } });
      return true;
    }
    const emails = new Set(), phones = new Set(), hashes = new Set();
    for (const r of results) {
      const p = mk.partsFromRecord(r);
      p.emails.map(mk.normEmail).filter(Boolean).forEach(e => emails.add(e));
      p.phones.map(mk.normPhone).filter(Boolean).forEach(x => phones.add(x));
      p.hashes.filter(h => /^[a-f0-9]{64}$/i.test(h)).forEach(h => hashes.add(h.toLowerCase()));
    }
    const addr = pickAddr(results[0]);
    await Owner.updateOne({ _id: o._id }, {
      $set: {
        enrichStatus: 'found', enrichedAt: new Date(), enrichError: '',
        enriched: { emails: [...emails], phones: [...phones], hashes: [...hashes], ...addr }
      }
    });
  } catch (e) {
    console.error('Enrich failed:', String(o._id), e.message);
    await Owner.updateOne({ _id: o._id }, { $set: { enrichStatus: 'error', enrichedAt: new Date(), enrichError: e.message.slice(0, 200) } });
  }
  await refreshKeys(o._id);
  return true;
}

// ---------------------------------------------------------------- matching

async function keyIndex(user) {
  // Keys are rebuilt here so owners saved before a new key type existed still match
  const owners = await Owner.find({ accountId: user._id })
    .select('_id soldAt purchases contactId firstName lastName email phone address zip otherEmails otherPhones enriched').lean();
  // grace period runs from the person's newest purchase, on any of their sale records
  const sales = await latestSaleIndex(user);
  for (const o of owners) o.latestSale = sales.get(String(o._id)) || saleTime(o);
  const idx = new Map();
  for (const o of owners) for (const k of ownerKeys(o)) {
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(o);
  }
  return idx;
}

function lookup(idx, keys) {
  const hits = new Map(); // ownerId -> { owner, key }
  for (const k of keys) for (const o of idx.get(k) || []) {
    const id = String(o._id);
    // keep the strongest key type for display: email/hash, phone, name+zip, household
    if (!hits.has(id) || mk.keyRank(k) < mk.keyRank(hits.get(id).key)) hits.set(id, { owner: o, key: k });
  }
  return [...hits.values()];
}

function visitorKeys(v) {
  const keys = mk.keysFromRecord(v.profile || {});
  mk.buildKeys({ emails: [v.email], hashes: [v.hemSha256], phones: [v.phone], firstName: v.firstName, lastName: v.lastName, zips: [v.zip] })
    .forEach(k => keys.add(k));
  return keys;
}

async function matchWebsite(user) {
  if (!user.assignedPixelId) return 'no pixel assigned - website matching skipped';
  const idx = await keyIndex(user);
  if (!idx.size) return 'no owners to match';
  const found = new Map(); // ownerId -> [signals]
  const cursor = PixelVisitor.find({ pixelId: user.assignedPixelId })
    .select('firstName lastName email phone zip hemSha256 profile pages firstSeen lastSeen visitCount').lean().cursor();
  let visitors = 0;
  for await (const v of cursor) {
    visitors++;
    for (const { owner, key } of lookup(idx, visitorKeys(v))) {
      const cutoff = owner.latestSale ? owner.latestSale + rules(user).blackoutDays * DAY : 0;
      const pages = (v.pages || []).filter(p => p.at && new Date(p.at).getTime() > cutoff)
        .sort((a, b) => new Date(a.at) - new Date(b.at));
      let firstAt = pages.length ? pages[0].at : null;
      if (!firstAt && v.firstSeen && new Date(v.firstSeen).getTime() > cutoff) firstAt = v.firstSeen;
      if (!firstAt && v.lastSeen && new Date(v.lastSeen).getTime() > cutoff) firstAt = v.lastSeen;
      if (!firstAt) continue;
      const id = String(owner._id);
      if (!found.has(id)) found.set(id, []);
      found.get(id).push({
        type: 'website', source: 'pixel:' + String(v._id), firstAt, lastAt: v.lastSeen || firstAt, active: true,
        visits: pages.length || 1, lastPage: pages.length ? pages[pages.length - 1].url : '', matchedOn: mk.describeKey(key),
        strong: mk.keyRank(key) <= 1
      });
    }
  }
  for (const [id, sigs] of found) {
    const o = await Owner.findById(id).select('signals').lean();
    const prev = new Map((o.signals || []).filter(s => s.type === 'website').map(s => [s.source, s]));
    const merged = sigs.map(s => {
      const p = prev.get(s.source);
      return p && p.firstAt && new Date(p.firstAt) < new Date(s.firstAt) ? { ...s, firstAt: p.firstAt } : s;
    });
    const keep = (o.signals || []).filter(s => s.type !== 'website' || !sigs.some(n => n.source === s.source));
    await Owner.updateOne({ _id: id }, { $set: { signals: keep.concat(merged) } });
  }
  return `${visitors} website visitors checked, ${found.size} sold clients found on the site`;
}

/** Intent audiences for this account: the configured list, or the legacy single audience. */
function audienceList(user) {
  const c = user.owners || {};
  const list = (c.audiences || []).filter(x => x && x.id).map(x => ({ id: x.id, name: x.name || '', topic: x.topic || 'Car shopping', tier: x.tier === 'medium' ? 'medium' : 'high' }));
  if (list.length) return list;
  return c.audienceId ? [{ id: c.audienceId, name: c.audienceName || '', topic: 'Car shopping', tier: 'high' }] : [];
}

/**
 * One-time switch of the NCS account from the old keyword audience to the
 * "NCS Radar - ..." intent audiences, found by name through the API (so the
 * API's ids are used). Runs only while the account has no audiences list.
 */
const RADAR_AUDIENCES = [
  { name: 'NCS Radar - New Car Shoppers (High)', topic: 'New cars', tier: 'high' },
  { name: 'NCS Radar - Lease Shoppers (High)', topic: 'Leases', tier: 'high' },
  { name: 'NCS Radar - Used Car Shoppers (High)', topic: 'Used cars', tier: 'high' },
  { name: 'NCS Radar - Trade-in and Financing (High)', topic: 'Trade-in & financing', tier: 'high' },
  { name: 'NCS Radar - Car Shopping Sites (High)', topic: 'Edmunds / Cars.com', tier: 'high' },
  { name: 'NCS Radar - All Car Shoppers (Medium)', topic: 'Car shopping', tier: 'medium' }
];
async function autoConfigureRadar(user) {
  const c = user.owners || {};
  if ((c.audiences || []).length || !al.configured()) return '';
  const isNcs = /NCS Owners in Market/i.test(c.audienceName || '') || c.audienceId === '096fcc46-66ad-4143-a163-32f0e368f1b0';
  if (!isNcs) return '';
  const all = await al.listAudiences();
  const byName = new Map(all.map(a => [String(a.name || '').trim(), a]));
  const list = RADAR_AUDIENCES.map(r => { const a = byName.get(r.name); return a ? { id: String(a.id || a.audience_id || a._id), name: r.name, topic: r.topic, tier: r.tier } : null; }).filter(Boolean);
  if (list.length < RADAR_AUDIENCES.length) return `intent audiences not all found yet (${list.length}/${RADAR_AUDIENCES.length})`;
  user.owners.audiences = list;
  user.markModified('owners');
  await user.save();
  return `switched to ${list.length} intent audiences`;
}

/** One page of the current audience. Returns true once every audience has been read. */
async function audienceStep(user) {
  const s = user.ownersSync;
  const list = audienceList(user);
  const idx = s.audienceIdx || 0;
  if (idx >= list.length) return true;
  const aud = list[idx];
  const runs = s.audienceRuns || {};
  const run = runs[aud.id] || { records: 0, hits: {} };
  const page = (s.audiencePage || 0) + 1;
  const r = await al.audiencePage(aud.id, page);
  s.audienceTotalPages = r.totalPages;
  run.records = r.total;
  // Feed the shared demo cache from the NCS Radar audiences (no extra AudienceLab reads)
  const demoCache = require('./demoCache');
  if (demoCache.isRadarSource(list)) {
    try { await demoCache.storeRecords(r.records, aud, { total: r.total, done: !r.records.length || !r.totalPages || page >= r.totalPages }); } catch (e) { console.error('demo radar keys:', e.message); }
  }
  const idxKeys = await keyIndex(user);
  for (const rec of r.records) {
    for (const { owner, key } of lookup(idxKeys, mk.keysFromRecord(rec))) {
      const graceEnd = owner.latestSale ? owner.latestSale + rules(user).blackoutDays * DAY : 0;
      if (Date.now() <= graceEnd) continue;
      const id = String(owner._id);
      if (!run.hits[id] || mk.keyRank(key) < mk.keyRank(run.hits[id])) run.hits[id] = key;
    }
  }
  runs[aud.id] = run;
  s.audienceRuns = runs;
  s.audiencePage = page;
  user.markModified('ownersSync');
  if (!r.records.length || !r.totalPages || page >= r.totalPages) {
    s.audienceIdx = idx + 1;
    s.audiencePage = 0;
    s.audienceTotalPages = 0;
  }
  return s.audienceIdx >= list.length;
}

/** Turn this run's audience hits into in_market signals (one per audience). */
async function finalizeAudience(user) {
  const s = user.ownersSync;
  const list = audienceList(user);
  const runs = s.audienceRuns || {};
  const current = new Set(list.map(a => 'aud:' + a.id));
  const now = new Date();
  const owners = await Owner.find({ accountId: user._id }).select('_id signals').lean();
  const notes = [];
  let newly = 0;
  for (const o of owners) {
    const id = String(o._id);
    let sigs = (o.signals || []).slice();
    let changed = false;
    for (const aud of list) {
      const run = runs[aud.id];
      if (!run || !run.records) continue; // empty snapshot: leave this audience's signals as they were
      const source = 'aud:' + aud.id;
      const i = sigs.findIndex(x => x.type === 'in_market' && x.source === source);
      const key = run.hits[id];
      if (key) {
        const sig = { type: 'in_market', source, firstAt: i >= 0 ? sigs[i].firstAt : (s.runStartedAt || now), lastAt: now, active: true,
          matchedOn: mk.describeKey(key), topic: aud.topic, tier: aud.tier, strong: mk.keyRank(key) <= 1 };
        if (i >= 0) sigs[i] = sig; else { sigs.push(sig); newly++; }
        changed = true;
      } else if (i >= 0 && sigs[i].active) {
        sigs[i] = { ...sigs[i], active: false };
        changed = true;
      }
    }
    // audiences no longer configured stop counting
    // audiences no longer configured (e.g. the old keyword audience) stop counting, now and in history
    sigs = sigs.map(x => (x.type === 'in_market' && !x.retired && String(x.source).startsWith('aud:') && !current.has(x.source)) ? (changed = true, { ...x, active: false, retired: true }) : x);
    if (changed) await Owner.updateOne({ _id: o._id }, { $set: { signals: sigs } });
  }
  for (const aud of list) {
    const run = runs[aud.id] || { records: 0, hits: {} };
    notes.push(`${aud.topic} (${aud.tier}): ${Number(run.records || 0).toLocaleString()} shoppers, ${Object.keys(run.hits || {}).length} sold clients`);
  }
  return notes.join(' · ') + ` (${newly} new signals)`;
}

// ---------------------------------------------------------------- scoring

const VDP_RX = /\/(vehicle|vehicles|inventory|vdp|new-|used-|certified|detail|cars-for-sale)|vin=|[a-hj-npr-z0-9]{17}/i;

/** Email/phone match, as opposed to name + ZIP or household address. */
function isStrong(x) {
  if (typeof x.strong === 'boolean') return x.strong;
  return /^(email|phone)/i.test(String(x.matchedOn || ''));
}

function tierOf(x) { return x.tier === 'medium' ? 'medium' : 'high'; }

/** Whether this account also pushes medium-intent (email/phone matched) shoppers. */
function pushesMedium(user) { return !!(user && user.owners && user.owners.pushMedium); }

/** Signals that may make a client "Shopping now" and be pushed to the CRM.
 *  medium=true: strong medium-intent in-market signals count too (account setting). */
function qualifies(x, now, medium = false) {
  if (x.retired || !isStrong(x)) return false;
  if (x.type === 'website') return true;
  return x.type === 'in_market' && (tierOf(x) === 'high' || (medium && tierOf(x) === 'medium'));
}

/** True when a client only qualifies through medium-intent data (no strong high-intent or website signal). */
function mediumOnly(o) {
  const sigs = o.signals || [];
  const strongHigh = sigs.some(x => (x.type === 'in_market' && x.active && qualifies(x)) || (x.type === 'website' && qualifies(x) && x.lastAt && Date.now() - new Date(x.lastAt) < 30 * DAY));
  return !strongHigh && sigs.some(x => x.type === 'in_market' && x.active && qualifies(x, 0, true));
}

/**
 * 0-100 buyer score:
 *   high-intent in-market (email/phone match)  50, plus 10 per extra topic (max 20)
 *   medium-intent or weak match only           20
 *   own website visit in 30 days (strong)      30, +10 if a vehicle page, +5 if 3+ visits
 *   last signal within 3 days                  +10
 */
function scoreOf(sigs, now) {
  const recent = x => x.lastAt && now - new Date(x.lastAt).getTime() < 30 * DAY;
  const market = sigs.filter(x => x.type === 'in_market' && x.active && !x.retired);
  const site = sigs.filter(x => x.type === 'website' && recent(x));
  let score = 0;
  const strongHigh = market.filter(x => isStrong(x) && tierOf(x) === 'high');
  if (strongHigh.length) score += 50 + Math.min(20, 10 * (new Set(strongHigh.map(x => x.topic || '')).size - 1));
  else if (market.length) score += 20;
  const strongSite = site.filter(isStrong);
  if (strongSite.length) {
    score += 30;
    if (strongSite.some(x => VDP_RX.test(x.lastPage || ''))) score += 10;
    if (strongSite.reduce((n, x) => n + (x.visits || 0), 0) >= 3) score += 5;
  } else if (site.length) score += 10;
  const last = Math.max(0, ...market.concat(site).map(x => new Date(x.lastAt || 0).getTime()));
  if (score && now - last < 3 * DAY) score += 10;
  return Math.min(100, score);
}

async function rollup(user) {
  const now = Date.now();
  // owners with no signals and nothing flagged would roll up to all-empty: skip them (17K+ previous shoppers)
  const owners = await Owner.find({ accountId: user._id, $or: [
    { 'signals.0': { $exists: true } }, { inMarketNow: true }, { onWebsite30d: true }, { possibleNow: true },
    { reactivatedAt: { $ne: null } }, { lastActiveAt: { $ne: null } }, { score: { $gt: 0 } }
  ] }).select('_id signals').lean();
  const sales = await latestSaleIndex(user);
  const blackout = rules(user).blackoutDays * DAY;
  const medium = pushesMedium(user);
  for (const o of owners) {
    // nothing seen before the blackout after the person's newest purchase counts
    const sale = sales.get(String(o._id)) || 0;
    const cutoff = sale ? sale + blackout : 0;
    const sigs = (o.signals || []).filter(x => !cutoff || new Date(x.lastAt || x.firstAt || 0).getTime() > cutoff)
      .map(x => (cutoff && x.firstAt && new Date(x.firstAt).getTime() <= cutoff) ? { ...x, firstAt: new Date(cutoff) } : x);
    // Only strong, high-intent signals count as re-activated (dates, flags, CRM push)
    const good = sigs.filter(x => qualifies(x, now, medium));
    const firsts = good.map(x => x.firstAt && new Date(x.firstAt).getTime()).filter(Boolean);
    const lasts = good.map(x => x.lastAt && new Date(x.lastAt).getTime()).filter(Boolean);
    const inMarketNow = good.some(x => x.type === 'in_market' && x.active);
    const onWebsite30d = good.some(x => x.type === 'website' && x.lastAt && new Date(x.lastAt).getTime() > now - 30 * DAY);
    const weak = sigs.filter(x => !qualifies(x, now, medium) && ((x.type === 'in_market' && x.active) || (x.type === 'website' && x.lastAt && new Date(x.lastAt).getTime() > now - 30 * DAY)));
    const possibleNow = !inMarketNow && !onWebsite30d && weak.length > 0;
    const topics = [...new Set(sigs.filter(x => x.type === 'in_market' && x.active && x.topic).map(x => x.topic))];
    await Owner.updateOne({ _id: o._id }, {
      $set: {
        reactivatedAt: firsts.length ? new Date(Math.min(...firsts)) : null,
        lastActiveAt: lasts.length ? new Date(Math.max(...lasts)) : null,
        inMarketNow, onWebsite30d, possibleNow,
        possibleLastAt: weak.length ? new Date(Math.max(...weak.map(x => new Date(x.lastAt || x.firstAt || 0).getTime()))) : null,
        topics,
        score: scoreOf(sigs, now)
      }
    });
  }
}

// ---------------------------------------------------------------- previous shoppers

/**
 * One page of the account's GHL contacts as previous shoppers: every contact
 * that is not a sold client, not DND and has an email or phone. Matched on
 * email/phone only (no enrichment). Returns false when all pages are done.
 */
async function nextShopperPage(user) {
  const s = user.ownersSync, c = user.owners;
  const st = s.shopperStats || (s.shopperStats = {});
  if (st.done) return false;
  const page = await ghl.listContactsPage(c.ghlLocationId, s.shopperNext);
  const ids = page.contacts.map(x => x.id).filter(Boolean);
  const sold = new Set((await Owner.find({ accountId: user._id, kind: { $ne: 'shopper' }, contactId: { $in: ids } }).select('contactId').lean()).map(x => x.contactId));
  const ops = [];
  for (const x of page.contacts) {
    st.seen = (st.seen || 0) + 1;
    if (!x.id || sold.has(x.id)) { st.sold = (st.sold || 0) + 1; continue; }
    if (x.dnd) { st.dnd = (st.dnd || 0) + 1; continue; }
    const o = {
      firstName: x.firstName || '', lastName: x.lastName || '',
      email: String(x.email || '').toLowerCase(), phone: x.phone || '',
      address: x.address1 || '', city: x.city || '', state: x.state || '', zip: x.postalCode || ''
    };
    if (!o.email && !o.phone) { st.noContact = (st.noContact || 0) + 1; continue; }
    st.kept = (st.kept || 0) + 1;
    ops.push({ updateOne: {
      filter: { accountId: user._id, kind: 'shopper', contactId: x.id },
      update: {
        $set: { ...o, matchKeys: ownerKeys(o), source: 'ghl-contact', leadAt: x.dateAdded ? new Date(x.dateAdded) : null, contactFetchedAt: new Date() },
        $setOnInsert: { externalId: 'contact:' + x.id, enrichStatus: 'not_found' }
      },
      upsert: true
    } });
  }
  if (ops.length) {
    const r = await Owner.bulkWrite(ops, { ordered: false });
    st.created = (st.created || 0) + (r.upsertedCount || 0);
  }
  s.shopperNext = page.next;
  if (!page.next) st.done = true;
  user.markModified('ownersSync');
  s.lastStepAt = new Date();
  await user.save();
  return true;
}

/** A previous shopper who has since bought is a sold client now: drop the shopper copy. */
async function finishShoppers(user) {
  const st = user.ownersSync.shopperStats || {};
  const soldIds = await Owner.distinct('contactId', { accountId: user._id, kind: { $ne: 'shopper' }, contactId: { $nin: [null, ''] } });
  const r = await Owner.deleteMany({ accountId: user._id, kind: 'shopper', contactId: { $in: soldIds } });
  const total = await Owner.countDocuments({ accountId: user._id, kind: 'shopper' });
  return `previous shoppers: ${(st.seen || 0).toLocaleString()} GHL contacts checked, ${total.toLocaleString()} watched (${st.created || 0} new; skipped ${st.sold || 0} sold, ${st.dnd || 0} DND, ${st.noContact || 0} no email/phone)` + (r.deletedCount ? `, ${r.deletedCount} moved to sold` : '');
}

// ---------------------------------------------------------------- push to GHL

function canPush(user) {
  const c = user.owners || {};
  return !!(c.ghlPush && c.ghlLocationId && ghl.configured());
}

function fmtDay(d) {
  return d ? new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric' }) : '';
}

function fullName(o) { return [o.firstName, o.lastName].filter(Boolean).join(' ') || 'Unknown'; }

/** Short label for the client's signals, strongest first. */
function signalLabel(o) {
  const sigs = o.signals || [];
  const site = sigs.some(x => x.type === 'website' && qualifies(x) && x.lastAt && Date.now() - new Date(x.lastAt) < 30 * DAY);
  const market = sigs.some(x => x.type === 'in_market' && x.active && qualifies(x));
  if (site && market) return 'Shopping now + on your website';
  if (market) return 'Shopping now (in-market data)';
  if (site) return 'On your website';
  if (mediumOnly(o)) return 'Possibly shopping (medium-intent data)';
  return 'Was active';
}

function noteBody(o, n = 1) {
  const sigs = (o.signals || []).slice().sort((a, b) => new Date(b.lastAt || b.firstAt) - new Date(a.lastAt || a.firstAt));
  const lines = [`${o.kind === 'shopper' ? 'PREVIOUS SHOPPER (requested a quote, did not buy)' : 'RE-ACTIVE CLIENT'} - ${signalLabel(o)}, first signal ${fmtDay(o.reactivatedAt)}` + (o.score ? ` · buyer score ${o.score}/100` : '')];
  if (n > 1) lines.push(`Shopping again - Buyer Radar push #${n} for this customer (earlier pushes are in the notes above).`);
  if ((o.topics || []).length) lines.push('Researching: ' + o.topics.join(', '));
  const bought = [o.deal || 'vehicle', o.soldAt ? 'sold ' + fmtDay(o.soldAt) : '', o.salesperson ? 'salesperson ' + o.salesperson : '', o.dealership || '']
    .filter(Boolean).join(' · ');
  if (o.kind === 'shopper') lines.push('Original lead: ' + (o.leadAt ? fmtDay(o.leadAt) : 'date unknown'));
  else lines.push('Bought: ' + bought);
  for (const x of sigs.slice(0, 3)) {
    if (x.type === 'website') {
      lines.push(`Website: ${x.visits || 1} visit(s), last ${fmtDay(x.lastAt)}${x.lastPage ? ' - ' + x.lastPage : ''}${x.matchedOn ? ' (matched on ' + x.matchedOn + ')' : ''}`);
    } else {
      lines.push(`In-market${x.topic ? ' - ' + x.topic : ''}${x.tier ? ' (' + x.tier + ' intent)' : ''}: first seen ${fmtDay(x.firstAt)}${x.active ? ', still in market' : ''}${x.matchedOn ? ' (matched on ' + x.matchedOn + ')' : ''}`);
    }
  }
  if (o.doNotContact) lines.push('NOTE: marked DO NOT CONTACT in the sold-client list.');
  lines.push(`Details: ${APP_URL}/owners/person/${o._id}`);
  lines.push('Contact only through channels this customer agreed to.');
  return lines.join('\n');
}

async function resolvePushTarget(user) {
  const s = user.ownersSync, c = user.owners;
  if (!c.pushSince) { c.pushSince = new Date(); user.markModified('owners'); }
  const name = c.reactivePipelineName || 'Re-Active Clients';
  const pipes = await ghl.getPipelines(c.ghlLocationId);
  const byName = n => pipes.find(p => String(p.name || '').trim().toLowerCase() === String(n || '').trim().toLowerCase()) || null;
  const pipe = byName(name);
  if (!pipe) throw new Error(`Pipeline "${name}" not found in GHL - create it in Opportunities > Pipelines`);
  const stage = (pipe.stages || []).slice().sort((a, b) => (a.position || 0) - (b.position || 0))[0];
  if (!stage) throw new Error(`Pipeline "${name}" has no stages`);
  s.pushPipelineId = pipe.id;
  s.pushStageId = stage.id;
  // Open opportunities here don't mean a salesperson is working the client:
  // the sold-client pipeline, the sold stage of the other pipeline, and the re-active pipeline itself
  const sold = byName(c.pipelineName || 'Sold Clients');
  s.pushOwnPipelines = [pipe.id, sold && sold.id].filter(Boolean);
  const other = c.soldStagePipeline && byName(c.soldStagePipeline);
  const soldStage = other && (other.stages || []).find(x => String(x.name || '').trim().toLowerCase() === String(c.soldStageName || '').trim().toLowerCase());
  s.pushSoldStage = soldStage ? soldStage.id : '';
}

/**
 * Which re-active clients may be pushed (the contact rules in nextPush then
 * decide per person):
 *  - first push: first signal within the last PUSH_WINDOW_DAYS, after push was
 *    switched on (the old backlog is never pushed) and after the client was
 *    added to the list (a newly imported sale starts as baseline)
 *  - push again: last push at least the cooldown ago and still shopping now,
 *    with a signal in the last PUSH_WINDOW_DAYS
 * Never: marked do not contact, out of tries, or already checked this run.
 */
function pushQuery(user) {
  const now = Date.now();
  const r = rules(user);
  const recent = new Date(now - PUSH_WINDOW_DAYS * DAY);
  const since = Math.max(recent.getTime(), new Date(user.owners.pushSince || now).getTime());
  const runStart = (user.ownersSync && user.ownersSync.runStartedAt) || new Date(now);
  return {
    accountId: user._id,
    doNotContact: { $ne: true },
    ghlPushTries: { $not: { $gte: MAX_PUSH_TRIES } },
    $and: [
      { $or: [{ pushCheckedAt: null }, { pushCheckedAt: { $lt: runStart } }] },
      {
        $or: [
          // a newly imported sale that was already in market/on the site when added is not "new"
          { ghlPushedAt: null, reactivatedAt: { $gte: new Date(since) }, $expr: { $lt: ['$createdAt', '$reactivatedAt'] } },
          { ghlPushedAt: { $lte: new Date(now - r.cooldownDays * DAY) }, lastActiveAt: { $gte: recent }, $or: [{ inMarketNow: true }, { onWebsite30d: true }] }
        ]
      }
    ]
  };
}

function isAuthError(e) { return / (401|403):/.test(String(e && e.message)); }

/** All sale records of the same person (same GHL contact, email or phone). */
async function personRecords(user, o) {
  const or = personKeys(o).map(k => k.startsWith('c:') ? { contactId: k.slice(2) } : k.startsWith('e:') ? { email: k.slice(2) } : null).filter(Boolean);
  const digits = String(o.phone || '').replace(/\D/g, '').slice(-10);
  if (digits.length === 10) or.push({ phone: new RegExp(digits.split('').join('\\D*') + '$') });
  const list = or.length ? await Owner.find({ accountId: user._id, $or: or }).lean() : [];
  if (!list.some(x => String(x._id) === String(o._id))) list.push(o);
  return list;
}

/** Every real push to this person (ms), newest first. */
function pushTimes(records) {
  const t = new Set();
  for (const x of records) {
    for (const d of x.ghlPushes || []) t.add(new Date(d).getTime());
    // pushed before push history was kept (a "same contact" copy is not a push of its own)
    if (!(x.ghlPushes || []).length && x.ghlPushedAt && !x.ghlPushError) t.add(new Date(x.ghlPushedAt).getTime());
  }
  return [...t].sort((a, b) => b - a);
}

/** Short reason a client may not be contacted now, or '' when they may. Checks GHL last. */
async function holdReason(user, o, records, contactId) {
  const s = user.ownersSync, c = user.owners, r = rules(user), now = Date.now();
  if (records.some(x => x.doNotContact)) return 'marked do not contact';
  const sale = Math.max(0, ...records.map(saleTime));
  if (sale && now - sale < r.blackoutDays * DAY) return `bought within the last ${r.blackoutDays} days`;
  if (o.kind === 'shopper' && o.leadAt && now - new Date(o.leadAt).getTime() < r.blackoutDays * DAY) return `lead came in within the last ${r.blackoutDays} days`;
  const pushes = pushTimes(records);
  if (pushes.length && now - pushes[0] < r.cooldownDays * DAY) return `pushed within the last ${r.cooldownDays} days`;
  if (pushes.filter(t => now - t < 365 * DAY).length >= r.maxPerYear) return `already pushed ${r.maxPerYear}x in 12 months`;
  if (!contactId) return '';
  const contact = await ghl.getContact(contactId);
  if (ghl.isDnd(contact)) return 'DND in GHL';
  const own = new Set(s.pushOwnPipelines || []);
  const open = (await ghl.openOpportunitiesForContact(c.ghlLocationId, contactId))
    .filter(x => !own.has(x.pipelineId) && !(s.pushSoldStage && x.pipelineStageId === s.pushSoldStage));
  if (open.length) return 'open opportunity in GHL (being worked)';
  if (r.contactedDays && !s.convCheckOff) {
    try {
      const last = await ghl.lastMessageAt(c.ghlLocationId, contactId);
      if (last && now - last < r.contactedDays * DAY) return `messaged in GHL within ${r.contactedDays} days`;
    } catch (e) {
      if (!isAuthError(e)) throw e;
      s.convCheckOff = true; // token lacks conversations.readonly: carry on without this check
    }
  }
  return '';
}

async function holdBack(user, o, reason) {
  const s = user.ownersSync;
  await Owner.updateOne({ _id: o._id }, { $set: { pushCheckedAt: new Date(), pushSkipReason: reason } });
  const k = reason.replace(/[.$]/g, '');
  s.pushSkipped = { ...(s.pushSkipped || {}), [k]: ((s.pushSkipped || {})[k] || 0) + 1 };
  return true;
}

/** Push the next re-active client that may be pushed. Returns false when none are left. */
async function nextPush(user) {
  const s = user.ownersSync, c = user.owners;
  const o = await Owner.findOne(pushQuery(user)).sort({ reactivatedAt: 1 }).lean();
  if (!o) return false;
  const records = await personRecords(user, o);
  // rules that need no GHL call first
  let reason = await holdReason(user, o, records, null);
  if (reason) return holdBack(user, o, reason);
  try {
    let contactId = o.contactId || (records.find(x => x.contactId) || {}).contactId;
    if (!contactId) {
      // spreadsheet import: use the contact only if it already exists in GHL.
      // Never create one - a new contact fires "Contact Created" new-lead workflows.
      const en = o.enriched || {};
      let contact = null;
      for (const email of [o.email, ...(o.otherEmails || []), ...(en.emails || [])].filter(Boolean).slice(0, 4)) {
        contact = await ghl.findContact(c.ghlLocationId, { email });
        if (contact) break;
      }
      if (!contact) {
        for (const phone of [o.phone, ...(o.otherPhones || []), ...(en.phones || [])].filter(Boolean).slice(0, 3)) {
          contact = await ghl.findContact(c.ghlLocationId, { phone });
          if (contact) break;
        }
      }
      if (!contact) {
        await Owner.updateOne({ _id: o._id }, { $set: { ghlPushError: 'Not in GHL - left on the dashboard only (no contact is created)', pushCheckedAt: new Date() }, $inc: { ghlPushTries: MAX_PUSH_TRIES } });
        s.notInGhl = (s.notInGhl || 0) + 1;
        return true;
      }
      contactId = contact.id;
      await Owner.updateOne({ _id: o._id }, { $set: { contactId } });
      // the GHL contact may tie this record to other sales of the same person
      for (const x of await Owner.find({ accountId: user._id, contactId }).lean()) if (!records.some(y => String(y._id) === String(x._id))) records.push(x);
    }
    reason = await holdReason(user, o, records, contactId);
    if (reason) return holdBack(user, o, reason);
    const n = pushTimes(records).length + 1;
    const med = mediumOnly(o);
    const shopper = o.kind === 'shopper';
    await ghl.addTags(contactId, [shopper ? 'PREVIOUS SHOPPER' : (c.reactiveTag || 'RE-ACTIVE CLIENT')].concat(med ? [shopper ? 'PREVIOUS SHOPPER MEDIUM' : 'RE-ACTIVE MEDIUM'] : []));
    await ghl.addNote(contactId, noteBody(o, n));
    const opp = await ghl.upsertOpportunity({
      locationId: c.ghlLocationId, pipelineId: s.pushPipelineId, pipelineStageId: s.pushStageId,
      contactId, status: 'open', name: `${shopper ? 'PREVIOUS SHOPPER' : 'RE-ACTIVE'}${med ? ' (MEDIUM)' : ''}: ${fullName(o)}${o.deal ? ' - ' + o.deal : ''}`
    });
    // the push counts for every sale record of this person (cooldown and yearly cap are per person)
    const at = new Date();
    await Owner.updateMany({ _id: { $in: records.map(x => x._id) } }, {
      $set: { ghlPushedAt: at, ghlPushError: '', ghlPushTries: 0, pushCheckedAt: at, pushSkipReason: '' },
      $push: { ghlPushes: at }
    });
    await Owner.updateOne({ _id: o._id }, { $set: { ghlOppId: (opp && opp.id) || '' } });
    s.pushed++;
  } catch (e) {
    // a missing scope or bad token affects every client: stop this phase, don't burn tries
    if (isAuthError(e)) throw new Error('GHL refused the push (check the token has contacts.write + opportunities.write): ' + e.message.slice(0, 150));
    console.error('GHL push failed:', String(o._id), e.message);
    await Owner.updateOne({ _id: o._id }, { $set: { ghlPushError: e.message.slice(0, 200), pushCheckedAt: new Date() }, $inc: { ghlPushTries: 1 } });
    s.pushFailed++;
  }
  return true;
}

function digestHtml(user, list) {
  const esc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = list.map(o => `<tr>
    <td style="padding:6px 10px;border-bottom:1px solid #eee"><b>${esc(fullName(o))}</b><br><span style="color:#666">${esc(o.email || '')} ${esc(o.phone || '')}</span></td>
    <td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(signalLabel(o))}${o.score ? '<br><span style="color:#666">Score ' + o.score + '/100' + ((o.topics || []).length ? ' · ' + esc(o.topics.join(', ')) : '') + '</span>' : ''}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(o.deal || '')}<br><span style="color:#666">sold ${esc(fmtDay(o.soldAt))}</span></td>
    <td style="padding:6px 10px;border-bottom:1px solid #eee"><a href="${APP_URL}/owners/person/${o._id}">View</a>${o.doNotContact ? '<br><b style="color:#b00">Do not contact</b>' : ''}</td>
  </tr>`).join('');
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
  <p><b>${list.length} past customer${list.length === 1 ? ' is' : 's are'} shopping again</b> (Re-Active Sold Clients, ${esc(fmtDay(new Date()))}).</p>
  <p>Each one is tagged <b>${esc(user.owners.reactiveTag || 'RE-ACTIVE CLIENT')}</b> in GHL with a note and an opportunity in the "${esc(user.owners.reactivePipelineName || 'Re-Active Clients')}" pipeline.</p>
  <table style="border-collapse:collapse;width:100%">${rows}</table>
  <p style="color:#666;font-size:12px">Reach out only through channels each customer agreed to. Full list: <a href="${APP_URL}/owners">${APP_URL}/owners</a></p>
</div>`;
}

async function sendDigest(user) {
  const s = user.ownersSync, c = user.owners;
  const pushedNote = `${s.pushed} re-active client${s.pushed === 1 ? '' : 's'} pushed to GHL` + (s.pushFailed ? ` (${s.pushFailed} failed)` : '') +
    (s.notInGhl ? ` · ${s.notInGhl} not in GHL, left on the dashboard` : '') +
    (Object.keys(s.pushSkipped || {}).length ? ' · held back: ' + Object.entries(s.pushSkipped).map(([k, v]) => `${v} ${k}`).join(', ') : '') +
    (s.convCheckOff ? ' · recent-message check skipped (token needs conversations.readonly)' : '');
  if (!c.digestEmail || !s.pushed) return pushedNote;
  try {
    const list = await Owner.find({ accountId: user._id, ghlPushedAt: { $gte: s.runStartedAt }, ghlPushError: '' }).sort({ lastActiveAt: -1 }).limit(200).lean();
    if (!list.length) return pushedNote;
    const rcpt = await ghl.findContact(c.ghlLocationId, { email: c.digestEmail });
    if (!rcpt || !rcpt.id) throw new Error(`${c.digestEmail} is not a contact in GHL - add it there to receive the digest`);
    await ghl.sendEmail(rcpt.id, `${list.length} past customer${list.length === 1 ? '' : 's'} shopping again - RE-ACTIVE CLIENTS`, digestHtml(user, list));
    return pushedNote + ` · digest emailed to ${c.digestEmail}`;
  } catch (e) {
    console.error('Digest email failed:', e.message);
    return pushedNote + ` · digest email failed: ${e.message.slice(0, 120)}` + (isAuthError(e) ? ' (token needs conversations/message.write)' : '');
  }
}

// ---------------------------------------------------------------- driver

/**
 * Work on the account's run until `deadline` (ms timestamp). Returns
 * { phase, done, message }. Safe to call repeatedly.
 */
/**
 * Audience phase from the saved shopper history instead of paging AudienceLab.
 * Used by the radar worker after it has downloaded every audience for today:
 * a client's owners are looked up by hashed key, a hit counts for an audience
 * when that key was seen in it since `since` (the start of today's download).
 */
async function historyAudienceStep(user, since, totals) {
  const demoCache = require('./demoCache');
  const s = user.ownersSync;
  const list = audienceList(user);
  const idx = await keyIndex(user);
  const byHash = new Map([...idx.keys()].map(k => [demoCache.hashKey(k), k]));
  const hashes = [...byHash.keys()];
  const runs = {};
  for (const aud of list) runs[aud.id] = { records: (totals && totals[aud.id]) || 0, hits: {} };
  const sinceMs = new Date(since).getTime();
  for (let i = 0; i < hashes.length; i += 2000) {
    const docs = await demoCache.RadarKey.find({ _id: { $in: hashes.slice(i, i + 2000) }, d: { $gte: new Date(since) } }).select('_id la').lean();
    for (const doc of docs) {
      const key = byHash.get(doc._id);
      for (const aud of list) {
        const at = doc.la && doc.la[aud.id];
        if (!at || new Date(at).getTime() < sinceMs) continue;
        for (const o of idx.get(key) || []) {
          const graceEnd = o.soldAt ? new Date(o.soldAt).getTime() + IN_MARKET_GRACE_DAYS * DAY : 0;
          if (Date.now() <= graceEnd) continue;
          const id = String(o._id), hits = runs[aud.id].hits;
          if (!hits[id] || mk.keyRank(key) < mk.keyRank(hits[id])) hits[id] = key;
        }
      }
    }
  }
  // Safety: an empty result while clients are in market means the history is
  // broken, not that everyone stopped shopping - never clear signals on that
  const hitCount = Object.values(runs).reduce((n, r) => n + Object.keys(r.hits).length, 0);
  if (!hitCount) {
    const inMarket = await Owner.countDocuments({ accountId: user._id, inMarketNow: true });
    if (inMarket >= 5) throw new Error(`0 matches from the shopper history while ${inMarket} clients are in market - signals left unchanged`);
  }
  s.audienceRuns = runs;
  s.audienceIdx = list.length;
  s.audiencePage = 0;
  s.audienceTotalPages = 0;
  user.markModified('ownersSync');
}

// opts.historySince: match against the saved shopper history (radar worker)
// instead of paging AudienceLab; opts.totals: { audienceId: records downloaded }
async function runStep(user, deadline, opts = {}) {
  const s = user.ownersSync;
  const notes = [];
  const save = async () => { s.lastStepAt = new Date(); user.markModified('ownersSync'); await user.save(); };

  if (!s.phase || s.phase === 'idle') {
    try { const n = await autoConfigureRadar(user); if (n) notes.push(n); } catch (e) { notes.push('intent audience setup: ' + e.message.slice(0, 120)); }
    s.phase = 'import';
    s.runStartedAt = new Date();
    s.audiencePage = 0;
    s.audienceTotalPages = 0;
    s.audienceRecords = 0;
    s.audienceSeen = [];
    s.audienceHow = {};
    s.audienceIdx = 0;
    s.audienceRuns = {};
    s.lastError = '';
    s.summary = '';
    s.pushPipelineId = '';
    s.pushStageId = '';
    s.pushed = 0;
    s.pushFailed = 0;
    s.notInGhl = 0;
    s.pushSkipped = {};
    s.pushOwnPipelines = [];
    s.pushSoldStage = '';
    s.convCheckOff = false;
    s.shopperNext = null;
    s.shopperStats = {};
  }

  try {
    while (Date.now() < deadline) {
      if (s.phase === 'import') {
        // Without a GHL token, still work the owners already on file (spreadsheet imports)
        const useGhl = ghl.configured() && !!(user.owners && user.owners.ghlLocationId);
        if (!ghl.configured()) notes.push('GHL not connected yet (GHL_API_TOKEN missing) - skipped GHL import');
        else if (!useGhl) notes.push('No GHL location for this account - working uploaded customers only');
        else { notes.push(await importFromGhl(user)); s.lastImportAt = new Date(); }
        s.phase = useGhl ? (user.owners.importShoppers ? 'shoppers' : 'contacts') : (al.configured() ? 'enrich' : 'website');
      } else if (s.phase === 'shoppers') {
        if (!(await nextShopperPage(user))) { notes.push(await finishShoppers(user)); s.phase = 'contacts'; }
        else continue; // saved per page below
      } else if (s.phase === 'contacts') {
        if (!(await nextContact(user))) s.phase = al.configured() ? 'enrich' : 'website';
        else continue; // no save per contact
      } else if (s.phase === 'enrich') {
        if (!(await nextEnrich(user))) s.phase = 'website';
        else continue;
      } else if (s.phase === 'website') {
        notes.push(await matchWebsite(user));
        s.phase = audienceList(user).length && al.configured() ? 'audience' : 'finish';
      } else if (s.phase === 'audience') {
        let finished;
        if (opts.historySince) { await historyAudienceStep(user, opts.historySince, opts.totals); finished = true; }
        else finished = await audienceStep(user);
        if (finished) { notes.push(await finalizeAudience(user)); s.phase = 'finish'; }
      } else if (s.phase === 'finish') {
        await rollup(user);
        s.phase = canPush(user) ? 'push' : 'done';
      } else if (s.phase === 'push') {
        if (!s.pushPipelineId) await resolvePushTarget(user);
        if (!(await nextPush(user))) s.phase = 'digest';
        else continue; // no save per client
      } else if (s.phase === 'digest') {
        notes.push(await sendDigest(user));
        s.phase = 'done';
      } else if (s.phase === 'done') {
        s.phase = 'idle';
        s.lastCompletedAt = new Date();
        s.summary = [s.summary, ...notes].filter(Boolean).join(' · ');
        await save();
        return { phase: 'idle', done: true, message: s.summary };
      } else {
        s.phase = 'idle';
      }
      s.summary = [s.summary, ...notes.splice(0)].filter(Boolean).join(' · ');
      await save();
    }
    s.summary = [s.summary, ...notes].filter(Boolean).join(' · ');
    await save();
    return { phase: s.phase, done: false, message: s.summary };
  } catch (e) {
    console.error('Owners run error:', e.message);
    s.lastError = e.message.slice(0, 300);
    // an import failure ends the run; later phases retry on the next call.
    // A GHL push failure (missing pipeline, missing scope) still lets the run complete.
    if (s.phase === 'import') s.phase = 'idle';
    else if (s.phase === 'push' || s.phase === 'digest') {
      user.markModified('ownersSync');
      s.phase = 'idle';
      s.lastCompletedAt = new Date();
      s.summary = [s.summary, ...notes, `${s.pushed} pushed to GHL before it stopped`].filter(Boolean).join(' · ');
    }
    await save();
    return { phase: s.phase, done: true, error: s.lastError, message: s.summary };
  }
}

async function progress(user) {
  const [total, contactsLeft, enrichLeft, pushLeft] = await Promise.all([
    Owner.countDocuments({ accountId: user._id }),
    Owner.countDocuments({ accountId: user._id, contactId: { $nin: [null, ''] }, contactFetchedAt: null }),
    Owner.countDocuments({ accountId: user._id, enrichStatus: 'pending' }),
    canPush(user) && user.owners.pushSince ? Owner.countDocuments(pushQuery(user)) : 0
  ]);
  return { total, contactsLeft, enrichLeft, pushLeft };
}

module.exports = { personRecords, runStep, progress, rollup, rules, pushQuery, holdReason, pushesMedium, mediumOnly, nextShopperPage, noteBody, pushTimes, saleTime, audienceList, autoConfigureRadar, qualifies, scoreOf, isStrong, ownerKeys, lookup, visitorKeys, WEBSITE_GRACE_DAYS, IN_MARKET_GRACE_DAYS };
