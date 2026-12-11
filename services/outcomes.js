/**
 * Buyer Radar outcome log: matched -> pushed (or held back) -> contacted -> sold.
 *
 * One "episode" per person per match: opened the first day a past customer
 * shows a buying signal, closed when they buy again (sold) or after
 * NO_SALE_DAYS without a signal or a sale (no_sale). Every change is kept in
 * the episode's event list, so the full history can be analysed later.
 *
 * Repeat sales by past customers who were never matched are logged too
 * (matched: false). That baseline is what proves lift: matched buyers vs all.
 *
 * Runs once a day from the radar worker, after the client sync.
 */
const mongoose = require('mongoose');
const Owner = require('../models/Owner');
const ghl = require('./ghl');
const owners = require('./owners');

const DAY = 86400000;
const NO_SALE_DAYS = Number(process.env.OUTCOME_NO_SALE_DAYS) || 180; // close an episode this long after the last signal
const GHL_CHECKS_PER_RUN = 300;

const eventSchema = new mongoose.Schema({ at: Date, type: String, detail: String }, { _id: false });
const outcomeSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, index: true },
  person: { type: String, index: true },       // c:<GHL contact> / e:<email> / o:<owner id>
  contactId: String,
  ownerIds: [mongoose.Schema.Types.ObjectId],
  name: String,
  lastSaleAt: Date,                             // sale before this episode
  lastDeal: String,

  matched: { type: Boolean, default: true },    // false = repeat sale with no match (baseline)
  firstMatchedAt: Date,
  lastMatchedAt: Date,
  matchDays: { type: Number, default: 0 },      // days a signal was active
  lastCountedDay: String,
  strong: { type: Boolean, default: false },    // high intent at some point
  possibleOnly: { type: Boolean, default: true },
  onWebsite: { type: Boolean, default: false },
  topics: [String],
  bestScore: { type: Number, default: 0 },

  pushedAt: Date,
  ghlOppId: String,
  heldBack: String,                             // why it was not pushed (natural control group)

  stage: String,
  oppStatus: String,
  contactedAt: Date,                            // first GHL conversation activity after the push
  lastConversationAt: Date,

  soldAt: Date,
  soldDeal: String,
  soldValue: Number,
  daysToSale: Number,                           // from first match

  outcome: { type: String, enum: ['watching', 'sold', 'no_sale', 'sold_unmatched'], default: 'watching', index: true },
  closedAt: Date,
  events: { type: [eventSchema], default: [] }
}, { timestamps: true, versionKey: false });
outcomeSchema.index({ accountId: 1, person: 1, outcome: 1 });
const Outcome = mongoose.models.RadarOutcome || mongoose.model('RadarOutcome', outcomeSchema, 'radar_outcomes');

const day = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const ev = (type, detail, at = new Date()) => ({ at, type, detail: String(detail || '').slice(0, 300) });
const name = o => [o.firstName, o.lastName].filter(Boolean).join(' ') || o.email || '';

async function personOf(user, o) {
  const records = await owners.personRecords(user, o);
  const contactId = o.contactId || (records.find(x => x.contactId) || {}).contactId || '';
  const person = contactId ? 'c:' + contactId : (o.email ? 'e:' + String(o.email).toLowerCase() : 'o:' + o._id);
  return { records, contactId, person };
}

/** Daily update for one client account. Returns a short summary. */
async function track(user, { now = new Date() } = {}) {
  const acc = user._id;
  const today = day(now);
  const stats = { opened: 0, pushed: 0, held: 0, contacted: 0, stageChanges: 0, sold: 0, noSale: 0, unmatchedSales: 0, ghlChecks: 0 };
  const seen = new Set();

  // ---------------------------------------------------------------- 1. matches active today
  const active = await Owner.find({ accountId: acc, sample: { $ne: true }, kind: { $ne: 'shopper' }, $or: [{ inMarketNow: true }, { possibleNow: true }, { onWebsite30d: true }] }).lean();
  for (const o of active) {
    const { records, contactId, person } = await personOf(user, o);
    if (seen.has(person)) continue;
    seen.add(person);
    let ep = await Outcome.findOne({ accountId: acc, person, outcome: 'watching' });
    if (!ep) {
      const prior = records.filter(x => x.soldAt).sort((a, b) => new Date(b.soldAt) - new Date(a.soldAt))[0] || {};
      // start of this match: earliest still-active signal (covers matches from before logging began)
      const starts = records.flatMap(x => (x.signals || []).filter(g => g.active && !g.retired && g.firstAt).map(g => new Date(g.firstAt).getTime()));
      const first = starts.length ? new Date(Math.min(now.getTime(), ...starts)) : now;
      ep = new Outcome({
        accountId: acc, person, contactId, name: name(o), firstMatchedAt: first,
        lastSaleAt: prior.soldAt, lastDeal: prior.deal || '',
        events: [ev('matched', [o.inMarketNow ? 'in market' : o.possibleNow ? 'possible' : '', o.onWebsite30d ? 'on website' : '', (o.topics || []).join(', ')].filter(Boolean).join(' · '), first)]
      });
      stats.opened++;
    }
    ep.ownerIds = [...new Set([...(ep.ownerIds || []).map(String), ...records.map(x => String(x._id))])];
    ep.contactId = ep.contactId || contactId;
    ep.lastMatchedAt = now;
    if (ep.lastCountedDay !== today) { ep.matchDays = (ep.matchDays || 0) + 1; ep.lastCountedDay = today; }
    const strongNow = records.some(x => x.inMarketNow);
    if (strongNow && !ep.strong) ep.events.push(ev('high_intent', (o.topics || []).join(', '), now));
    ep.strong = ep.strong || strongNow;
    ep.possibleOnly = ep.possibleOnly && !strongNow;
    ep.onWebsite = ep.onWebsite || records.some(x => x.onWebsite30d);
    ep.topics = [...new Set([...(ep.topics || []), ...records.flatMap(x => x.topics || [])])];
    ep.bestScore = Math.max(ep.bestScore || 0, ...records.map(x => x.score || 0));

    // pushed, or held back by the contact rules
    const pushed = Math.max(0, ...records.map(x => x.ghlPushedAt && !x.ghlPushError ? new Date(x.ghlPushedAt).getTime() : 0));
    if (pushed && pushed >= new Date(ep.firstMatchedAt).getTime() - DAY && !ep.pushedAt) {
      ep.pushedAt = new Date(pushed);
      ep.ghlOppId = (records.find(x => x.ghlOppId) || {}).ghlOppId || '';
      ep.events.push(ev('pushed', 'GHL opportunity ' + (ep.ghlOppId || ''), ep.pushedAt));
      stats.pushed++;
    }
    const reason = (records.find(x => x.pushSkipReason) || {}).pushSkipReason || '';
    if (!ep.pushedAt && reason && reason !== ep.heldBack) {
      ep.heldBack = reason;
      ep.events.push(ev('held_back', reason, now));
      stats.held++;
    }
    await ep.save();
  }

  // ---------------------------------------------------------------- 1b. every GHL push ever made, even if
  // the person is no longer matching (pushes from before the log started, or signals that ended)
  const pushedOwners = await Owner.find({ accountId: acc, sample: { $ne: true }, kind: { $ne: 'shopper' }, ghlPushedAt: { $ne: null }, ghlPushError: { $in: [null, ''] } }).lean();
  for (const o of pushedOwners) {
    const { records, contactId, person } = await personOf(user, o);
    if (seen.has(person)) continue;
    seen.add(person);
    const pushes = owners.pushTimes(records);
    if (!pushes.length) continue;
    const lastPush = new Date(pushes[0]);
    if (await Outcome.exists({ accountId: acc, person, pushedAt: { $gte: new Date(lastPush.getTime() - DAY) } })) continue;
    if (await Outcome.exists({ accountId: acc, person, outcome: 'watching' })) continue;
    const prior = records.filter(x => x.soldAt && new Date(x.soldAt) < lastPush).sort((a, b) => new Date(b.soldAt) - new Date(a.soldAt))[0] || {};
    const first = new Date(Math.min(lastPush.getTime(), ...records.map(x => x.reactivatedAt ? new Date(x.reactivatedAt).getTime() : Infinity)));
    const lastSig = Math.max(0, ...records.map(x => x.lastActiveAt ? new Date(x.lastActiveAt).getTime() : 0));
    await Outcome.create({
      accountId: acc, person, contactId, name: name(o), ownerIds: records.map(x => x._id),
      lastSaleAt: prior.soldAt, lastDeal: prior.deal || '',
      firstMatchedAt: first, lastMatchedAt: new Date(Math.max(lastSig, lastPush.getTime())),
      strong: true, possibleOnly: false, onWebsite: records.some(x => x.onWebsite30d),
      topics: [...new Set(records.flatMap(x => x.topics || []))], bestScore: Math.max(0, ...records.map(x => x.score || 0)),
      pushedAt: lastPush, ghlOppId: (records.find(x => x.ghlOppId) || {}).ghlOppId || '',
      events: [ev('matched', 'logged from an earlier GHL push (before outcome tracking, or signal since ended)', first), ev('pushed', 'GHL opportunity', lastPush)]
    });
    stats.backfilled = (stats.backfilled || 0) + 1;
  }

  // ---------------------------------------------------------------- 2. sales after a match
  const open = await Outcome.find({ accountId: acc, outcome: 'watching' });
  for (const ep of open) {
    const or = [{ _id: { $in: ep.ownerIds || [] } }];
    if (ep.contactId) or.push({ contactId: ep.contactId });
    const sale = await Owner.findOne({ accountId: acc, $or: or, soldAt: { $gt: new Date(new Date(ep.firstMatchedAt).getTime() - DAY) } }).sort({ soldAt: 1 }).lean();
    if (sale && (!ep.lastSaleAt || new Date(sale.soldAt) > new Date(ep.lastSaleAt))) {
      ep.outcome = 'sold';
      ep.soldAt = sale.soldAt;
      ep.soldDeal = sale.deal || '';
      ep.soldValue = sale.value || 0;
      ep.daysToSale = Math.max(0, Math.round((new Date(sale.soldAt) - new Date(ep.firstMatchedAt)) / DAY));
      ep.closedAt = now;
      ep.events.push(ev('sold', `${sale.deal || ''}${sale.value ? ' · $' + sale.value : ''} · ${ep.daysToSale} days after first match`, sale.soldAt));
      stats.sold++;
      await ep.save();
      continue;
    }
    if (now - new Date(ep.lastMatchedAt) > NO_SALE_DAYS * DAY) {
      ep.outcome = 'no_sale';
      ep.closedAt = now;
      ep.events.push(ev('closed', `no sale within ${NO_SALE_DAYS} days of the last signal`, now));
      stats.noSale++;
      await ep.save();
    }
  }

  // ---------------------------------------------------------------- 3. GHL: stage and conversations for pushed episodes
  const c = user.owners || {};
  if (ghl.configured && ghl.configured() && c.ghlLocationId) {
    let stageNames = {};
    try {
      for (const p of await ghl.getPipelines(c.ghlLocationId)) for (const st of p.stages || []) stageNames[st.id] = `${p.name} / ${st.name}`;
    } catch (e) { stageNames = {}; }
    let convOff = false;
    const toCheck = await Outcome.find({ accountId: acc, pushedAt: { $ne: null }, outcome: 'watching' }).sort({ updatedAt: 1 }).limit(GHL_CHECKS_PER_RUN);
    for (const ep of toCheck) {
      let changed = false;
      try {
        if (ep.ghlOppId) {
          const opp = await ghl.getOpportunity(ep.ghlOppId);
          stats.ghlChecks++;
          if (opp) {
            const stage = stageNames[opp.pipelineStageId] || opp.pipelineStageId || '';
            if (stage && stage !== ep.stage) { ep.events.push(ev('stage', stage, now)); ep.stage = stage; stats.stageChanges++; changed = true; }
            if (opp.status && opp.status !== ep.oppStatus) { ep.events.push(ev('status', opp.status, now)); ep.oppStatus = opp.status; changed = true; }
          }
        }
        if (ep.contactId && !convOff) {
          const last = await ghl.lastMessageAt(c.ghlLocationId, ep.contactId);
          if (last && (!ep.lastConversationAt || last > new Date(ep.lastConversationAt).getTime())) {
            ep.lastConversationAt = new Date(last);
            if (!ep.contactedAt && last >= new Date(ep.pushedAt).getTime()) {
              ep.contactedAt = new Date(last);
              ep.events.push(ev('contacted', 'conversation activity in GHL', ep.contactedAt));
              stats.contacted++;
            }
            changed = true;
          }
        }
      } catch (e) {
        if (/401|403|scope|not authorized/i.test(e.message)) convOff = true;
        else ep.events.push(ev('ghl_error', e.message, now));
        changed = true;
      }
      if (changed) await ep.save();
      else await Outcome.updateOne({ _id: ep._id }, { $set: { updatedAt: now } });
    }
    if (convOff) stats.note = 'GHL token cannot read conversations/opportunities - contacted step not tracked';
  }

  // ---------------------------------------------------------------- 4. baseline: repeat sales with no match
  const recent = await Owner.find({ accountId: acc, sample: { $ne: true }, kind: { $ne: 'shopper' }, soldAt: { $gte: new Date(now - 14 * DAY) } }).lean();
  for (const o of recent) {
    const { records, contactId, person } = await personOf(user, o);
    const earlier = records.filter(x => x.soldAt && new Date(x.soldAt) < new Date(new Date(o.soldAt).getTime() - 30 * DAY));
    if (!earlier.length) continue; // first purchase: not a past customer coming back
    const exists = await Outcome.exists({ accountId: acc, person, $or: [{ soldAt: o.soldAt }, { outcome: 'watching' }] });
    if (exists) continue;
    await Outcome.create({
      accountId: acc, person, contactId, name: name(o), matched: false, outcome: 'sold_unmatched',
      ownerIds: records.map(x => x._id), lastSaleAt: earlier.sort((a, b) => new Date(b.soldAt) - new Date(a.soldAt))[0].soldAt,
      soldAt: o.soldAt, soldDeal: o.deal || '', soldValue: o.value || 0, closedAt: now,
      events: [ev('sold', 'repeat sale with no Radar match before it', o.soldAt)]
    });
    stats.unmatchedSales++;
  }

  return stats;
}

/** Funnel numbers for an account (all time, or since a date). */
async function funnel(accountId, since) {
  const q = { accountId: new mongoose.Types.ObjectId(String(accountId)) };
  if (since) q.createdAt = { $gte: since };
  const all = await Outcome.find(q).select('matched strong pushedAt heldBack contactedAt outcome daysToSale soldValue').lean();
  const m = all.filter(x => x.matched);
  const n = f => m.filter(f).length;
  const sold = m.filter(x => x.outcome === 'sold');
  return {
    matched: m.length,
    highIntent: n(x => x.strong),
    pushed: n(x => x.pushedAt),
    heldBack: n(x => !x.pushedAt && x.heldBack),
    contacted: n(x => x.contactedAt),
    sold: sold.length,
    soldPushed: sold.filter(x => x.pushedAt).length,
    soldHeldBack: sold.filter(x => !x.pushedAt).length,
    noSale: n(x => x.outcome === 'no_sale'),
    watching: n(x => x.outcome === 'watching'),
    repeatSalesUnmatched: all.filter(x => x.outcome === 'sold_unmatched').length,
    avgDaysToSale: sold.length ? Math.round(sold.reduce((a, x) => a + (x.daysToSale || 0), 0) / sold.length) : null,
    soldValue: sold.reduce((a, x) => a + (x.soldValue || 0), 0)
  };
}

module.exports = { track, funnel, Outcome, NO_SALE_DAYS };
