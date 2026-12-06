const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Owner = require('../models/Owner');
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

// POST /demo/quick - Quick Check: add typed/pasted customers and match them instantly
// against the shared in-market cache (no contact refresh, so it answers in seconds).
// Body: { customers: [{ name, phones: [], emails: [], zip, vehicle, soldAt }] }
const STATUS_ORDER = { shopping: 0, site: 1, possible: 2, recent: 3, nokeys: 4, quiet: 5 };
router.post('/quick', express.json({ limit: '1mb' }), requireDemo, async (req, res) => {
  try {
    const u = req.demoUser;
    const list = (Array.isArray(req.body.customers) ? req.body.customers : [])
      .filter(c => c && typeof c === 'object' && /[a-z]/i.test(String(c.name || '')));
    const room = demo.MAX_UPLOAD - await demo.uploadedCount(u._id);
    let trimmed = false, created = 0;
    const before = new Set(list.length ? (await Owner.find({ accountId: u._id, sample: { $ne: true } }).select('_id').lean()).map(o => String(o._id)) : []);
    if (list.length) {
      if (room <= 0) return res.status(400).json({ ok: false, error: `You've reached ${demo.MAX_UPLOAD} customers. Press "Delete my customers" to try a different list.` });
      const keep = list.slice(0, room);
      trimmed = keep.length < list.length;
      const str = v => String(v == null ? '' : v).slice(0, 200);
      const arr = v => (Array.isArray(v) ? v : [v]).map(str).filter(Boolean).slice(0, 5).join('; ');
      const rows = keep.map(c => ({
        Name: str(c.name), Phone: arr(c.phones), Email: arr(c.emails), Zip: str(c.zip), Vehicle: str(c.vehicle), 'Sold Date': str(c.soldAt)
      }));
      const r = await ownerImport.importSheets(u, [{ name: 'Quick Check', rows }]);
      created = r.created;
      if (!u.demo.uploadedAt) u.demo.uploadedAt = new Date();
      u.markModified('demo');
      await u.save();
    }
    const cacheOk = await demoCache.ready();
    let cache = { checked: 0, inMarket: 0, possible: 0 };
    if (cacheOk) {
      cache = await demoCache.matchOwners(u);
      await owners.rollup(u);
    }
    const mine = await Owner.find({ accountId: u._id, sample: { $ne: true } })
      .select('_id firstName lastName deal soldAt email phone otherEmails otherPhones zip address enriched inMarketNow onWebsite30d possibleNow signals score topics reactivatedAt lastActiveAt').lean();
    const DAY = 86400000;
    const results = mine.map(o => {
      const keys = owners.ownerKeys(o);
      const strong = keys.some(k => /^[ehp]:/.test(k));
      let status = 'quiet';
      if (o.inMarketNow) status = 'shopping';
      else if (o.onWebsite30d) status = 'site';
      else if (o.possibleNow) status = 'possible';
      else if (!keys.length) status = 'nokeys';
      else if (o.soldAt && Date.now() - new Date(o.soldAt) < owners.IN_MARKET_GRACE_DAYS * DAY) status = 'recent';
      const on = [];
      if (keys.some(k => /^[eh]:/.test(k))) on.push('email');
      if (keys.some(k => /^p:/.test(k))) on.push('phone');
      if (keys.some(k => /^n:/.test(k))) on.push('name + ZIP');
      if (keys.some(k => /^a:/.test(k))) on.push('home address');
      return {
        name: [o.firstName, o.lastName].filter(Boolean).join(' '),
        vehicle: o.deal || '', status, strong, checkedOn: on,
        id: String(o._id),
        soldAt: o.soldAt || null,
        score: o.score || 0,
        details: (o.signals || []).filter(x => x.active && (x.type === 'in_market' || (x.type === 'website' && x.lastAt && Date.now() - new Date(x.lastAt) < 30 * DAY)))
          .sort((a, b) => ((b.tier !== 'medium') - (a.tier !== 'medium')) || (new Date(b.lastAt) - new Date(a.lastAt)))
          .map(x => ({ type: x.type, topic: x.topic || '', tier: x.tier || '', matchedOn: x.matchedOn || '', strong: !!x.strong, firstAt: x.firstAt || null, lastAt: x.lastAt || null, lastPage: x.lastPage || '', visits: x.visits || 0 })),
        isNew: list.length > 0 && !before.has(String(o._id))
      };
    }).sort((a, b) => (b.isNew - a.isNew) || (STATUS_ORDER[a.status] - STATUS_ORDER[b.status]));
    const count = s => results.filter(x => x.status === s).length;
    const summary = { checked: results.length, inMarket: count('shopping'), onSite: count('site'), possible: count('possible'), nokeys: count('nokeys'), recent: count('recent') };
    if (cacheOk && results.length) {
      // first meaningful check emails the dealer + alerts sales (once per demo); later checks just save
      if (!u.demo.notifiedAt && results.length >= 10) await demo.finishScan(u, { checked: results.length, inMarket: summary.inMarket });
      else {
        u.demo.lastResult = { checked: results.length, inMarket: summary.inMarket, onSite: summary.onSite, at: new Date() };
        u.markModified('demo');
        await u.save();
      }
    }
    const radar = cacheOk && await demoCache.radarReady() ? await demoCache.radarInfo() : null;
    res.json({ ok: true, ready: cacheOk, radar, created, trimmed, max: demo.MAX_UPLOAD, summary, results });
  } catch (err) {
    console.error('Demo quick check error:', err);
    res.status(500).json({ ok: false, error: 'Check failed. Please try again.' });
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
<p>Source: the 6 NCS Radar audiences (same as the NCS account), matched over the last ${demoCache.WINDOW_DAYS} days. ${await demoCache.radarReady() ? 'Loaded: ' + (await demoCache.radarInfo()).shoppers.toLocaleString() + ' shoppers.' : '<b style="color:#FFB16A">Not loaded yet. Press Refresh now (about 3&ndash;6 minutes).</b>'}</p>
<p id="st">${s ? (s.completedAt ? 'Last full refresh ' + new Date(s.completedAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ', ' + (s.records || 0).toLocaleString() + ' shoppers' : 'Never completed') + (s.lastError ? ' &middot; last error: ' + s.lastError.replace(/</g, '&lt;') : '') : 'Never run'}</p>
<button id="go" style="padding:12px 20px;font-size:16px">Refresh now</button><pre id="log"></pre>
<script>
document.getElementById('go').onclick=function(){var b=this;b.disabled=true;(function loop(){fetch('/demo/cache-step',{method:'POST',credentials:'same-origin'}).then(function(r){return r.json()}).then(function(r){document.getElementById('log').textContent=r.message;if(r.done){b.textContent='Done';}else loop();}).catch(function(e){document.getElementById('log').textContent='Stopped: '+e.message;b.disabled=false;});})();};
</script></body>`);
});

router.post('/cache-step', requireAdmin, async (req, res) => {
  try {
    const message = await demoCache.loadRadar(Date.now() + 25000);
    res.json({ ok: true, message, done: !/^demo cache page/.test(message) });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message, done: true });
  }
});

module.exports = router;
