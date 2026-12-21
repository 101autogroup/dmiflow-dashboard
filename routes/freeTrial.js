/**
 * Hidden "free 30 days of Buyer Radar" sign-up, for dealers Christian signs up
 * himself. Not linked anywhere and not indexed.
 *
 *   GET/POST /start/<FREE_TRIAL_KEY>
 *
 * Creates a client account with the password the dealer picks, sends the dealer
 * to GHL (FREE_TRIAL_WEBHOOK -> Make -> contact tagged "free-30", which starts the
 * same onboarding as a paid client: pipeline, welcome email/SMS, reminders, and the
 * day-27 payment-link email + alert), then sends them to the same terms /
 * onboarding page a paying dealer lands on after checkout.
 *
 * Without FREE_TRIAL_KEY set, every /start URL is a 404.
 */
const express = require('express');
const crypto = require('crypto');
const User = require('../models/User');

const router = express.Router();

const TRIAL_DAYS = 30;
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NEXT_URL = () => process.env.FREE_TRIAL_NEXT_URL || 'https://join.emilytix.com/terms-sand-conditions';

function keyOk(given) {
  const want = process.env.FREE_TRIAL_KEY;
  if (!want || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function notFound(res) {
  return res.status(404).render('error', { title: 'Page not found', message: 'Page not found', error: {} });
}

function render(res, status, key, opts) {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  return res.status(status).render('freeTrial/signup', {
    title: 'Start Buyer Radar', error: null, values: {}, key, days: TRIAL_DAYS, ...opts
  });
}

async function sendToGhl(data) {
  const url = process.env.FREE_TRIAL_WEBHOOK;
  if (!url) { console.error('FREE_TRIAL_WEBHOOK is not set; GHL onboarding not started for', data.email); return false; }
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(8000)
    });
    return r.ok;
  } catch (e) {
    console.error('Free trial webhook failed:', e.message);
    return false;
  }
}

router.get('/:key', (req, res) => {
  if (!keyOk(req.params.key)) return notFound(res);
  return render(res, 200, req.params.key, { done: req.query.done === '1' });
});

router.post('/:key', async (req, res) => {
  const key = req.params.key;
  if (!keyOk(key)) return notFound(res);

  const clip = (v, n = 200) => String(v == null ? '' : v).trim().slice(0, n);
  const values = {
    name: clip(req.body.name), phone: clip(req.body.phone, 40), dealership: clip(req.body.dealership),
    title: clip(req.body.title, 100), email: clip(req.body.email).toLowerCase()
  };
  const password = String(req.body.password || '');

  if (!values.name || !values.phone || !values.dealership || !values.title || !values.email) {
    return render(res, 400, key, { values, error: 'Please fill in every field.' });
  }
  if (!EMAIL_RX.test(values.email)) return render(res, 400, key, { values, error: 'Please enter a valid email.' });
  if (password.length < 8) return render(res, 400, key, { values, error: 'Password must be at least 8 characters.' });

  try {
    if (await User.findOne({ email: values.email })) {
      return render(res, 400, key, { values, error: 'That email already has an Emilytix account. Use a different email, or sign in at my.emilytix.com.' });
    }

    const endsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 3600 * 1000);
    const user = new User({
      name: values.name,
      email: values.email,
      passwordHash: password, // hashed by the pre-save hook
      role: 'user',
      company: values.dealership,
      provisionedBy: 'free-30',
      trial: { isTrial: true, startedAt: new Date(), endsAt, title: values.title, phone: values.phone, product: 'Buyer Radar' }
    });
    await user.save();
    console.log('Free 30-day Buyer Radar account:', values.email, values.dealership);

    await sendToGhl({ ...values, trialEndsAt: endsAt.toISOString(), source: 'free-30' });

    return res.redirect(303, NEXT_URL());
  } catch (err) {
    const duplicate = err && (err.code === 11000 || err.code === '11000');
    if (duplicate) return render(res, 400, key, { values, error: 'That email already has an Emilytix account.' });
    console.error('Free trial signup error:', err);
    return render(res, 500, key, { values, error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
