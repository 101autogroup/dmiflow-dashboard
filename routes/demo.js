const express = require('express');
const router = express.Router();
const User = require('../models/User');
const demo = require('../services/demo');
const owners = require('../services/owners');
const ownerImport = require('../services/ownerImport');
const demoCache = require('../services/demoCache');
const { requireAdmin } = require('../middleware/admin');

function render(res, status, opts) {
  return res.status(status).render('demo/signup', {
    title: 'Try Buyer Radar free', error: null, values: {}, expired: false, maxUpload: demo.MAX_UPLOAD, days: demo.DEMO_DAYS, ...opts
  });
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

// Demo-only API: the logged-in user must be a live demo account
async function requireDemo(req, res, next) {
  if (!req.session.user) return res.status(401).json({ ok: false, error: 'Please sign in again.' });
  const u = await User.findById(req.session.user.id);
  if (!demo.isDemo(u)) return res.status(403).json({ ok: false, error: 'Not a demo account.' });
  req.demoUser = u;
  next();
}

// GET /demo - sign-up form (signed-in users go straight to their Radar)
router.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/owners');
  return render(res, 200, { expired: req.query.expired === '1' });
});

// POST /demo - create the demo account and sign in
router.post('/', async (req, res) => {
  if (req.session.user) return res.redirect('/owners');
  const values = {
    name: req.body.name || '', email: req.body.email || '', dealership: req.body.dealership || '',
    dealershipType: req.body.dealershipType || '', phone: req.body.phone || ''
  };
  try {
    if (req.body.website) return res.redirect('/demo'); // honeypot
    if (req.body.agree !== 'on') return render(res, 400, { values, error: 'Please confirm the demo terms.' });
    const r = await demo.createDemo({ ...values, password: req.body.password, ip: clientIp(req) });
    if (r.error) return render(res, 400, { values, error: r.error });
    r.user.lastLogin = new Date();
    await r.user.save();
    req.session.user = r.user.toSafeObject();
    return res.redirect('/owners?welcome=1');
  } catch (err) {
    console.error('Demo signup error:', err);
    return render(res, 500, { values, error: 'Something went wrong. Please try again.' });
  }
});

// POST /demo/upload - up to MAX_UPLOAD of the dealer's own sold customers
router.post('/upload', express.json({ limit: '2mb' }), requireDemo, async (req, res) => {
  try {
    const u = req.demoUser;
    const room = demo.MAX_UPLOAD - await demo.uploadedCount(u._id);
    if (room <= 0) return res.status(400).json({ ok: false, error: `You've reached ${demo.MAX_UPLOAD} customers. Delete your customers to try a different list.` });
    let left = room, rowsIn = 0, trimmed = false;
    const sheets = (Array.isArray(req.body.sheets) ? req.body.sheets : []).map(sh => {
      const rows = (Array.isArray(sh.rows) ? sh.rows : []).filter(r => r && typeof r === 'object');
      rowsIn += rows.length;
      const keep = rows.slice(0, Math.max(0, left));
      left -= keep.length;
      if (keep.length < rows.length) trimmed = true;
      return { name: String(sh.name || ''), rows: keep };
    });
    if (!rowsIn) return res.status(400).json({ ok: false, error: 'No rows found in the file.' });
    const result = await ownerImport.importSheets(u, sheets);
    if (!result.people) return res.status(400).json({ ok: false, error: 'No customer names found. The file needs a name column (Name, or First Name + Last Name).' });
    u.demo.uploadedAt = new Date();
    u.demo.lastResult = null;
    u.markModified('demo');
    // start a fresh matching run for the new list
    if (u.ownersSync) u.ownersSync.phase = 'idle';
    u.markModified('ownersSync');
    await u.save();
    res.json({ ok: true, created: result.created, people: result.people, trimmed, max: demo.MAX_UPLOAD });
  } catch (err) {
    console.error('Demo upload error:', err);
    res.status(500).json({ ok: false, error: 'Upload failed. Please try a CSV file.' });
  }
});

// POST /demo/sync-step - one slice of the matching run for the dealer's own account
router.post('/sync-step', express.json(), requireDemo, async (req, res) => {
  try {
    const u = req.demoUser;
    const r = await owners.runStep(u, Date.now() + 20000);
    let cache = null, result = null;
    if (r.done && !r.error) {
      // the normal run has refreshed contact details; now the shared in-market check
      cache = await demoCache.matchOwners(u);
      await owners.rollup(u);
      if (cache.ready) result = await demo.finishScan(u, cache);
    }
    const p = await owners.progress(u);
    const total = await demo.uploadedCount(u._id);
    const s = u.ownersSync || {};
    res.json({
      ok: !r.error, done: r.done, phase: r.phase,
      enrichLeft: p.enrichLeft, total,
      result, cacheReady: cache ? cache.ready : null,
      audience: s.audienceTotalPages ? { page: s.audiencePage, pages: s.audienceTotalPages } : null,
      inMarket: cache ? cache.inMarket : null,
      error: r.error ? 'Matching stopped. Try again in a minute.' : ''
    });
  } catch (err) {
    console.error('Demo sync error:', err);
    res.status(500).json({ ok: false, error: 'Matching stopped. Try again in a minute.' });
  }
});

// POST /demo/clear - delete the dealer's uploaded customers (the sample batch stays)
router.post('/clear', requireDemo, async (req, res) => {
  try {
    await demo.deleteUploads(req.demoUser._id);
    res.redirect('/owners?cleared=1');
  } catch (err) {
    console.error('Demo clear error:', err);
    res.redirect('/owners');
  }
});

// Admin: fill or refresh the shared demo cache now (the daily cron also does this)
router.get('/cache', requireAdmin, async (req, res) => {
  const s = await demoCache.state();
  res.type('html').send(`<!doctype html><title>Demo cache</title><body style="font-family:system-ui;background:#0A0D12;color:#EEF2F7;padding:40px">
<h2>Buyer Radar demo cache</h2>
<p>Audience: ${demoCache.audienceId() || '<b style="color:#f66">DEMO_AUDIENCE_ID not set</b>'}</p>
<p id="st">${s ? (s.completedAt ? 'Last full refresh ' + new Date(s.completedAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ', ' + (s.records || 0).toLocaleString() + ' shoppers' : 'Never completed') + (s.lastError ? ' &middot; last error: ' + s.lastError.replace(/</g, '&lt;') : '') : 'Never run'}</p>
<button id="go" style="padding:12px 20px;font-size:16px">Refresh now</button><pre id="log"></pre>
<script>
document.getElementById('go').onclick=function(){var b=this;b.disabled=true;(function loop(){fetch('/demo/cache-step',{method:'POST',credentials:'same-origin'}).then(function(r){return r.json()}).then(function(r){document.getElementById('log').textContent=r.message;if(r.done){b.textContent='Done';}else loop();}).catch(function(e){document.getElementById('log').textContent='Stopped: '+e.message;b.disabled=false;});})();};
</script></body>`);
});

router.post('/cache-step', requireAdmin, async (req, res) => {
  try {
    const message = await demoCache.refresh(Date.now() + 25000);
    res.json({ ok: true, message, done: !/^demo cache page/.test(message) });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message, done: true });
  }
});

module.exports = router;
