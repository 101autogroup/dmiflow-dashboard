/** /proposal - sales reps send custom-price offers and see what happened to them. */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Proposal = require('../models/Proposal');
const User = require('../models/User');
const svc = require('../services/proposals');
const { issueSetupLink } = require('../services/setupLinks');
const { requireAdmin } = require('../middleware/admin');

const router = express.Router();
const REP_LOGIN = 'reps@emilytix.com'; // shared team login; a username, no mailbox needed
const MAX_PER_DAY = 100;

const canSell = u => !!u && ['rep', 'admin'].includes(u.role) && !(u.demo && u.demo.isDemo);

router.use((req, res, next) => {
  // Cookies are SameSite=None in production, so refuse posts from other sites
  if (req.method === 'POST') {
    let host = '';
    try { host = new URL(req.headers.origin || req.headers.referer || '').host; } catch (e) { /* none */ }
    if (host !== req.headers.host) return res.status(403).send('Please send this from the proposal page.');
  }
  next();
});

// The sales team has its own sign-in. Client and demo logins are refused here.
const loginPage = (res, status, error) => res.status(status).render('auth/login', { title: 'Sales team login', error, sales: true });

router.get('/login', (req, res) => loginPage(res, 200, null));

router.post('/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = email && password ? await User.findOne({ email }) : null;
    if (!user || !(await user.comparePassword(password))) return loginPage(res, 401, 'Invalid email or password');
    if (!canSell(user)) return loginPage(res, 403, 'This page is for the Emilytix sales team only. Client logins do not work here.');
    user.lastLogin = new Date();
    await user.save();
    return req.session.regenerate(err => {
      if (err) return next(err);
      req.session.user = user.toSafeObject();
      return res.redirect('/proposal');
    });
  } catch (err) { return next(err); }
});

// Everything below needs a sales or admin account. The role is read fresh each time,
// so taking it away works at once, not when the session ends.
router.use(async (req, res, next) => {
  try {
    const s = req.session.user;
    const u = s ? await User.findById(s.id).select('role demo.isDemo').lean() : null;
    if (!canSell(u)) return res.redirect('/proposal/login');
    s.role = u.role;
    return next();
  } catch (err) { return next(err); }
});

async function page(req, res, status, opts) {
  let list = await Proposal.find({ clearedAt: null }).sort({ createdAt: -1 }).limit(200);
  // Catch dealers who paid but closed the tab before coming back to us
  const waiting = list.filter(p => p.stripeSessionId && svc.isOpen(p)).slice(0, 15);
  await Promise.all(waiting.map(async p => {
    try { const r = await svc.refreshPaid(p); list = list.map(x => String(x._id) === String(p._id) ? r.p : x); } catch (e) { console.error('Offer payment check:', e.message); }
  }));
  const flash = req.session.proposalFlash || null;
  delete req.session.proposalFlash;
  const repUser = req.session.user.role === 'admin' ? await User.findOne({ email: REP_LOGIN }).select('lastLogin role').lean() : null;
  return res.status(status).render('proposal/index', {
    svc, list, flash, error: null, values: { repName: req.session.repName || '' }, isAdmin: req.session.user.role === 'admin',
    repUser, repLogin: REP_LOGIN, repLink: null, ...opts
  });
}

router.get('/', (req, res, next) => page(req, res, 200, {}).catch(next));

router.post('/', async (req, res, next) => {
  try {
    const { error, data } = svc.parse(req.body);
    if (error) return await page(req, res, 400, { error, values: req.body });
    const since = new Date(Date.now() - 86400000);
    if (await Proposal.countDocuments({ createdAt: { $gt: since } }) >= MAX_PER_DAY) return await page(req, res, 429, { error: `The team has sent ${MAX_PER_DAY} offers in 24 hours. Try again tomorrow or ask Christian.`, values: req.body });
    const twin = await Proposal.findOne({ email: data.email, setupCents: data.setupCents, monthlyCents: data.monthlyCents, createdAt: { $gt: new Date(Date.now() - 60000) } });
    if (twin) return res.redirect('/proposal'); // double click
    const p = await svc.create(data, req.session.user.email);
    req.session.repName = data.repName;
    try {
      await svc.sendOffer(p);
      req.session.proposalFlash = { ok: true, text: `Offer sent to ${p.email}.`, url: svc.offerUrl(p) };
    } catch (e) {
      console.error('Offer email failed:', e.message);
      req.session.proposalFlash = { ok: false, text: `The offer for ${p.dealership} is saved, but the email did not go out. Copy the link and send it yourself, or press Resend.`, url: svc.offerUrl(p) };
    }
    return res.redirect('/proposal');
  } catch (err) { return next(err); }
});

async function load(req, res) {
  const p = mongoose.isValidObjectId(req.params.id) ? await Proposal.findById(req.params.id) : null;
  if (!p) res.redirect('/proposal');
  return p;
}

// Hides canceled and expired offers from the list. Nothing is deleted; open and paid offers stay.
router.post('/clear', requireAdmin, async (req, res, next) => {
  try {
    const now = new Date();
    const r = await Proposal.updateMany(
      { clearedAt: null, $or: [{ status: 'canceled' }, { status: { $in: ['sent', 'opened'] }, expiresAt: { $lt: now } }] },
      { $set: { clearedAt: now } });
    req.session.proposalFlash = { ok: true, text: `Cleared ${r.modifiedCount} canceled or expired offer${r.modifiedCount === 1 ? '' : 's'}.` };
    return res.redirect('/proposal');
  } catch (err) { return next(err); }
});

router.post('/:id/resend', async (req, res, next) => {
  try {
    const p = await load(req, res); if (!p) return;
    if (svc.isOpen(p)) {
      if (p.emailedAt && Date.now() - p.emailedAt < 60000) req.session.proposalFlash = { ok: false, text: 'That offer was just sent. Wait a minute before sending it again.' };
      else {
        p.expiresAt = new Date(Date.now() + svc.EXPIRES_DAYS * 86400000);
        await p.save();
        try { await svc.sendOffer(p, true); req.session.proposalFlash = { ok: true, text: `Offer sent again to ${p.email}.`, url: svc.offerUrl(p) }; }
        catch (e) { req.session.proposalFlash = { ok: false, text: 'The email did not go out. Copy the link and send it yourself.', url: svc.offerUrl(p) }; }
      }
    }
    return res.redirect('/proposal');
  } catch (err) { return next(err); }
});

router.post('/:id/cancel', async (req, res, next) => {
  try {
    const p = await load(req, res); if (!p) return;
    try { await svc.cancel(p); } catch (e) {
      console.error('Offer cancel failed:', e.message);
      req.session.proposalFlash = { ok: false, text: 'Stripe did not answer, so the offer was not canceled. Try again in a minute.' };
    }
    return res.redirect('/proposal');
  } catch (err) { return next(err); }
});

// Christian marks a check as received
router.post('/:id/check-received', requireAdmin, async (req, res, next) => {
  try {
    const p = await load(req, res); if (!p) return;
    const won = await Proposal.findOneAndUpdate({ _id: p._id, status: 'check' }, { $set: { status: 'paid', paidBy: 'check', paidAt: new Date() } }, { new: true });
    if (won) await svc.notifyAccepted(won, 'received');
    return res.redirect('/proposal');
  } catch (err) { return next(err); }
});

// Creates the shared rep login if needed and shows a one-time "choose the password" link
router.post('/rep-login', requireAdmin, async (req, res, next) => {
  try {
    let u = await User.findOne({ email: REP_LOGIN });
    if (!u) u = new User({ name: 'Sales Team', email: REP_LOGIN, role: 'rep', passwordHash: crypto.randomBytes(24).toString('base64url'), provisionedBy: 'proposal' });
    const repLink = issueSetupLink(u);
    await u.save();
    return await page(req, res, 200, { repLink });
  } catch (err) { return next(err); }
});

module.exports = router;
