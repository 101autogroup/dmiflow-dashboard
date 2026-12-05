/**
 * Automatic client account creation, called machine-to-machine when a dealer
 * finishes onboarding (GHL workflow -> Make -> here).
 *
 *   POST /provision/<PROVISION_SECRET>
 *   JSON { email, name, company, contactId }
 *
 * Creates a "user" account with a random password the client never sees, and
 * returns a one-time link where they choose their own password:
 *   { ok, created, existing, setupUrl }
 *
 * If the account already exists and has never been logged into, a new link is
 * issued (so a resent email still works). If the client has already logged in,
 * nothing changes and setupUrl is empty: they use the normal login.
 */
const express = require('express');
const crypto = require('crypto');
const User = require('../models/User');
const { issueSetupLink } = require('../services/setupLinks');

const router = express.Router();

function secretOk(given) {
  const want = process.env.PROVISION_SECRET;
  if (!want || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post('/:secret', express.json({ limit: '64kb' }), async (req, res) => {
  if (!secretOk(req.params.secret)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const company = String(body.company || '').trim().slice(0, 200);
  const name = (String(body.name || '').trim() || company || email.split('@')[0]).slice(0, 200);
  const contactId = String(body.contactId || '').trim().slice(0, 100);

  if (!EMAIL_RX.test(email)) return res.status(400).json({ ok: false, error: 'a valid email is required' });

  try {
    let user = await User.findOne({ email });

    if (user) {
      if (user.role === 'admin') return res.json({ ok: true, created: false, existing: true, setupUrl: '' });
      if (user.lastLogin) return res.json({ ok: true, created: false, existing: true, setupUrl: '' });
      const setupUrl = issueSetupLink(user);
      if (company && !user.company) user.company = company;
      if (contactId && !user.ghlContactId) user.ghlContactId = contactId;
      await user.save();
      return res.json({ ok: true, created: false, existing: true, setupUrl });
    }

    user = new User({
      name,
      email,
      // The pre-save hook hashes this. Nobody knows it; the client sets their own via the link.
      passwordHash: crypto.randomBytes(24).toString('base64url'),
      role: 'user',
      company,
      ghlContactId: contactId,
      provisionedBy: 'onboarding'
    });
    const setupUrl = issueSetupLink(user);
    await user.save();
    console.log('Provisioned account:', email, company);
    return res.json({ ok: true, created: true, existing: false, setupUrl });
  } catch (err) {
    const duplicate = err && (err.code === 11000 || err.code === '11000');
    if (duplicate) return res.status(409).json({ ok: false, error: 'account already exists, retry' });
    console.error('Provision error:', err);
    return res.status(500).json({ ok: false, error: 'failed to create the account' });
  }
});

module.exports = router;
