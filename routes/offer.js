/** /offer/<token> - the dealer's private offer page. No login. */
const express = require('express');
const Proposal = require('../models/Proposal');
const svc = require('../services/proposals');

const router = express.Router();

router.use((req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  next();
});

router.param('token', async (req, res, next, token) => {
  try {
    const p = /^[a-f0-9]{48}$/.test(token) ? await Proposal.findOne({ token }) : null;
    if (!p || p.status === 'canceled' || svc.expired(p)) {
      return res.status(p ? 410 : 404).render('proposal/closed', { reason: p ? 'closed' : 'missing' });
    }
    req.offer = p;
    next();
  } catch (err) { next(err); }
});

const show = (res, p, error) => res.status(error ? 502 : 200).render('proposal/offer', { svc, p, error: error || null });

router.get('/:token', async (req, res, next) => {
  try {
    let p = req.offer;
    if (!req.session.user && p.status === 'sent') {
      await Proposal.updateOne({ _id: p._id, status: 'sent' }, { $set: { status: 'opened', openedAt: new Date() } });
    }
    if (p.stripeSessionId) { try { p = (await svc.refreshPaid(p)).p; } catch (e) { console.error('Offer payment check:', e.message); } }
    return show(res, p);
  } catch (err) { return next(err); }
});

router.post('/:token/card', async (req, res, next) => {
  const p = req.offer;
  if (p.status === 'paid') return res.redirect(303, svc.termsUrl(p));
  if (!svc.cardEnabled()) return res.redirect(303, `/offer/${p.token}`);
  try {
    return res.redirect(303, await svc.checkoutUrl(p));
  } catch (err) {
    console.error('Offer checkout failed:', err.message);
    try { return show(res, p, 'We could not open the card page. Please try again in a minute, or choose to pay by check.'); } catch (e) { return next(e); }
  }
});

router.post('/:token/check', async (req, res, next) => {
  try {
    const p = req.offer;
    const won = await Proposal.findOneAndUpdate(
      { _id: p._id, status: { $in: ['sent', 'opened'] } }, { $set: { status: 'check', checkChosenAt: new Date() } }, { new: true });
    if (won) await svc.notifyAccepted(won, 'check');
    return res.redirect(303, svc.termsUrl(p));
  } catch (err) { return next(err); }
});

// Stripe sends the dealer back here; the payment is confirmed with Stripe, not trusted from the URL
router.get('/:token/paid', async (req, res) => {
  let p = req.offer, session = null;
  try { ({ p, session } = await svc.refreshPaid(p)); } catch (err) { console.error('Offer payment check:', err.message); }
  if (p.status === 'paid' || (session && session.status === 'complete')) return res.redirect(303, svc.termsUrl(p));
  return show(res, p, 'We could not confirm the payment yet. If you already paid, refresh this page in a minute. You will not be charged twice.');
});

module.exports = router;
