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
 */
const Owner = require('../models/Owner');
const PixelVisitor = require('../models/PixelVisitor');
const ghl = require('./ghl');
const al = require('./audiencelabApi');
const mk = require('./matchKeys');

const DAY = 86400000;
// A visit right after delivery is not "shopping again"
const WEBSITE_GRACE_DAYS = 14;
// In-market data lags; ignore it for recent buyers whose intent predates the sale
const IN_MARKET_GRACE_DAYS = 60;
const ENRICH_REFRESH_DAYS = 90;
const CONTACT_REFRESH_DAYS = 7;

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
  return `${opps.length} sold clients in "${pipe.name}" (${created} new)`;
}

async function refreshKeys(id) {
  const o = await Owner.findById(id).lean();
  if (o) await Owner.updateOne({ _id: id }, { $set: { matchKeys: ownerKeys(o) } });
}

async function nextContact(user) {
  const o = await Owner.findOne({
    accountId: user._id, contactId: { $nin: [null, ''] },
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
    accountId: user._id,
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
    .select('_id soldAt firstName lastName email phone address zip otherEmails otherPhones enriched').lean();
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
      const cutoff = owner.soldAt ? new Date(owner.soldAt).getTime() + WEBSITE_GRACE_DAYS * DAY : 0;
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
        visits: pages.length || 1, lastPage: pages.length ? pages[pages.length - 1].url : '', matchedOn: mk.describeKey(key)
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

async function audienceStep(user) {
  const s = user.ownersSync;
  const audienceId = user.owners.audienceId;
  const page = (s.audiencePage || 0) + 1;
  const r = await al.audiencePage(audienceId, page);
  s.audienceTotalPages = r.totalPages;
  s.audienceRecords = r.total;
  const idx = await keyIndex(user);
  const seen = new Set((s.audienceSeen || []).map(String));
  const how = { ...(s.audienceHow || {}) }; // ownerId -> strongest key seen
  for (const rec of r.records) {
    for (const { owner, key } of lookup(idx, mk.keysFromRecord(rec))) {
      const graceEnd = owner.soldAt ? new Date(owner.soldAt).getTime() + IN_MARKET_GRACE_DAYS * DAY : 0;
      if (Date.now() <= graceEnd) continue;
      const id = String(owner._id);
      seen.add(id);
      if (!how[id] || mk.keyRank(key) < mk.keyRank(how[id])) how[id] = key;
    }
  }
  s.audienceSeen = [...seen];
  s.audienceHow = how;
  s.audiencePage = page;
  return !r.records.length || !r.totalPages || page >= r.totalPages;
}

async function finalizeAudience(user) {
  const s = user.ownersSync;
  const source = 'aud:' + user.owners.audienceId;
  if (!s.audienceRecords) return 'audience snapshot was empty - in-market status left unchanged';
  const seen = new Set((s.audienceSeen || []).map(String));
  const now = new Date();
  const owners = await Owner.find({ accountId: user._id }).select('_id signals').lean();
  let newly = 0;
  for (const o of owners) {
    const id = String(o._id);
    const sigs = (o.signals || []).slice();
    const i = sigs.findIndex(x => x.type === 'in_market' && x.source === source);
    if (seen.has(id)) {
      const matchedOn = mk.describeKey((s.audienceHow || {})[id]) || 'audience';
      if (i >= 0) sigs[i] = { ...sigs[i], lastAt: now, active: true, matchedOn };
      else { sigs.push({ type: 'in_market', source, firstAt: s.runStartedAt || now, lastAt: now, active: true, matchedOn }); newly++; }
    } else if (i >= 0 && sigs[i].active) {
      sigs[i] = { ...sigs[i], active: false };
    } else continue;
    await Owner.updateOne({ _id: o._id }, { $set: { signals: sigs } });
  }
  return `${s.audienceRecords.toLocaleString()} in-market shoppers checked, ${seen.size} sold clients in market (${newly} new)`;
}

async function rollup(user) {
  const now = Date.now();
  const owners = await Owner.find({ accountId: user._id }).select('_id signals').lean();
  for (const o of owners) {
    const sigs = o.signals || [];
    const firsts = sigs.map(x => x.firstAt && new Date(x.firstAt).getTime()).filter(Boolean);
    const lasts = sigs.map(x => x.lastAt && new Date(x.lastAt).getTime()).filter(Boolean);
    await Owner.updateOne({ _id: o._id }, {
      $set: {
        reactivatedAt: firsts.length ? new Date(Math.min(...firsts)) : null,
        lastActiveAt: lasts.length ? new Date(Math.max(...lasts)) : null,
        inMarketNow: sigs.some(x => x.type === 'in_market' && x.active),
        onWebsite30d: sigs.some(x => x.type === 'website' && x.lastAt && new Date(x.lastAt).getTime() > now - 30 * DAY)
      }
    });
  }
}

// ---------------------------------------------------------------- driver

/**
 * Work on the account's run until `deadline` (ms timestamp). Returns
 * { phase, done, message }. Safe to call repeatedly.
 */
async function runStep(user, deadline) {
  const s = user.ownersSync;
  const notes = [];
  const save = async () => { s.lastStepAt = new Date(); user.markModified('ownersSync'); await user.save(); };

  if (!s.phase || s.phase === 'idle') {
    s.phase = 'import';
    s.runStartedAt = new Date();
    s.audiencePage = 0;
    s.audienceTotalPages = 0;
    s.audienceRecords = 0;
    s.audienceSeen = [];
    s.audienceHow = {};
    s.lastError = '';
    s.summary = '';
  }

  try {
    while (Date.now() < deadline) {
      if (s.phase === 'import') {
        // Without a GHL token, still work the owners already on file (spreadsheet imports)
        if (!ghl.configured()) notes.push('GHL not connected yet (GHL_API_TOKEN missing) - skipped GHL import');
        else { notes.push(await importFromGhl(user)); s.lastImportAt = new Date(); }
        s.phase = ghl.configured() ? 'contacts' : (al.configured() ? 'enrich' : 'website');
      } else if (s.phase === 'contacts') {
        if (!(await nextContact(user))) s.phase = al.configured() ? 'enrich' : 'website';
        else continue; // no save per contact
      } else if (s.phase === 'enrich') {
        if (!(await nextEnrich(user))) s.phase = 'website';
        else continue;
      } else if (s.phase === 'website') {
        notes.push(await matchWebsite(user));
        s.phase = user.owners.audienceId && al.configured() ? 'audience' : 'finish';
      } else if (s.phase === 'audience') {
        const finished = await audienceStep(user);
        if (finished) { notes.push(await finalizeAudience(user)); s.phase = 'finish'; }
      } else if (s.phase === 'finish') {
        await rollup(user);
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
    // an import failure ends the run; later phases retry on the next call
    if (s.phase === 'import') s.phase = 'idle';
    await save();
    return { phase: s.phase, done: true, error: s.lastError, message: s.summary };
  }
}

async function progress(user) {
  const [total, contactsLeft, enrichLeft] = await Promise.all([
    Owner.countDocuments({ accountId: user._id }),
    Owner.countDocuments({ accountId: user._id, contactId: { $nin: [null, ''] }, contactFetchedAt: null }),
    Owner.countDocuments({ accountId: user._id, enrichStatus: 'pending' })
  ]);
  return { total, contactsLeft, enrichLeft };
}

module.exports = { runStep, progress, ownerKeys, lookup, visitorKeys, WEBSITE_GRACE_DAYS, IN_MARKET_GRACE_DAYS };
