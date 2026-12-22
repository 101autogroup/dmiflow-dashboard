const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/admin');
const User = require('../models/User');
const Owner = require('../models/Owner');
const owners = require('../services/owners');
const al = require('../services/audiencelabApi');
const ghl = require('../services/ghl');
const ownerImport = require('../services/ownerImport');
const demo = require('../services/demo');
const demoCache = require('../services/demoCache');

const PAGE_SIZE = 50;
const DAY = 86400000;

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;').replace(/\$/g, '&#36;');
}

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function fmtDate(d, withTime) {
  if (!d) return '';
  const o = { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric' };
  if (withTime) Object.assign(o, { hour: 'numeric', minute: '2-digit' });
  return new Date(d).toLocaleString('en-US', o);
}

function fmtPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  const n = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  return n.length === 10 ? '(' + n.slice(0, 3) + ') ' + n.slice(3, 6) + '-' + n.slice(6) : String(p || '');
}

function ago(d) {
  if (!d) return '';
  const days = Math.floor((Date.now() - new Date(d)) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return days + ' days ago';
  const m = Math.round(days / 30);
  return m < 12 ? m + ' mo ago' : Math.round(days / 365) + ' yr ago';
}

/**
 * Which account's owners this request sees. Clients: their own. Admins: any
 * account with Re-Active Sold Clients enabled, via ?account=.
 */
async function resolveAccount(req) {
  const me = await User.findById(req.session.user.id);
  if (!me) return { me: null, account: null, accounts: [] };
  if (me.role !== 'admin') return { me, account: me.owners && me.owners.enabled ? me : null, accounts: [] };
  const accounts = await User.find({ 'owners.enabled': true }).select('name pixelLabel').sort({ name: 1 }).lean();
  const wanted = req.query.account || req.body?.account || (accounts[0] && String(accounts[0]._id));
  const account = wanted ? await User.findById(wanted) : null;
  return { me, account: account && account.owners && account.owners.enabled ? account : null, accounts };
}

function statusOf(o) {
  if (o.inMarketNow && o.onWebsite30d) return { key: 'hot', label: 'In market + on your site' };
  if (o.inMarketNow) return { key: 'market', label: 'Shopping now' };
  if (o.onWebsite30d) return { key: 'site', label: 'On your website' };
  if (o.possibleNow) return { key: 'possible', label: 'Possible' };
  if (o.reactivatedAt) return { key: 'past', label: 'Was active' };
  return { key: 'quiet', label: 'Quiet' };
}

function toRow(o) {
  const en = o.enriched || {};
  const website = (o.signals || []).filter(s => s.type === 'website');
  const lastWeb = website.sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt))[0];
  const emails = [o.email, ...(o.otherEmails || []), ...(en.emails || [])].filter(Boolean).map(e => e.toLowerCase());
  const phones = [o.phone, ...(o.otherPhones || []), ...(en.phones || [])].filter(Boolean).map(fmtPhone);
  return {
    id: String(o._id),
    name: [o.firstName, o.lastName].filter(Boolean).join(' ') || 'Unknown',
    initials: ((o.firstName || '?')[0] + ((o.lastName || '')[0] || '')).toUpperCase(),
    deal: o.deal || '',
    stage: o.stage || '',
    soldAt: fmtDate(o.soldAt),
    email: [...new Set(emails)][0] || '',
    moreEmails: Math.max(0, new Set(emails).size - 1),
    phone: [...new Set(phones)][0] || '',
    location: [en.city || o.city, en.state || o.state].filter(Boolean).join(', '),
    enrichStatus: o.enrichStatus,
    status: statusOf(o),
    reactivatedAt: fmtDate(o.reactivatedAt),
    lastActive: o.lastActiveAt ? ago(o.lastActiveAt) : '',
    lastActiveTs: o.lastActiveAt ? new Date(o.lastActiveAt).getTime() : 0,
    lastPage: lastWeb ? lastWeb.lastPage || '' : '',
    websiteVisits: website.reduce((n, s) => n + (s.visits || 0), 0),
    doNotContact: !!o.doNotContact,
    score: o.score || 0,
    topics: o.topics || [],
    intent: (o.signals || []).some(x => x.type === 'in_market' && x.active && x.tier !== 'medium' && owners.isStrong(x)) ? 'High' : (o.signals || []).some(x => x.type === 'in_market' && x.active) ? 'Medium' : '',
    purchases: (o.purchases || []).length,
    imported: o.source === 'import'
  };
}

// Demo accounts see who is shopping, not refreshed contact details
function maskRow(r) {
  return { ...r, phone: '', email: '', moreEmails: 0, masked: true };
}

// Date filter + sort. Dates are Pacific days (YYYY-MM-DD), inclusive.
const DATE_FIELDS = { last: 'lastActiveAt', first: 'reactivatedAt', sold: 'soldAt' };
const DATE_LABELS = { last: 'Last active', first: 'First signal', sold: 'Sold date' };
const RANGES = ['today', '7', '30', '90', 'custom'];
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function pacificMidnight(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 8); // midnight PST
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date(guess)));
  return new Date(guess - hour * 3600000); // shifts to midnight PDT in summer
}
function pacificToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
}

function parseDateFilters(q) {
  const dateBy = DATE_FIELDS[q.dateBy] ? q.dateBy : 'last';
  const range = RANGES.includes(q.range) ? q.range : '';
  const from = YMD.test(q.from || '') ? q.from : '';
  const to = YMD.test(q.to || '') ? q.to : '';
  const sort = ['new', 'old'].includes(q.sort) ? q.sort : '';
  return { dateBy, range, from, to, sort };
}

function dateRange(df) {
  if (!df.range) return null;
  const r = {};
  if (df.range === 'today') r.$gte = pacificMidnight(pacificToday());
  else if (df.range === 'custom') {
    if (df.from) r.$gte = pacificMidnight(df.from);
    if (df.to) { // up to the end of that Pacific day
      const [y, m, d] = df.to.split('-').map(Number);
      r.$lt = pacificMidnight(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10));
    }
  } else r.$gte = new Date(Date.now() - Number(df.range) * DAY);
  return Object.keys(r).length ? r : null;
}

function buildSort(q) {
  const df = parseDateFilters(q);
  if (!df.sort) return { score: -1, lastActiveAt: -1, possibleLastAt: -1, soldAt: -1 };
  return { [DATE_FIELDS[df.dateBy]]: df.sort === 'new' ? -1 : 1, score: -1 };
}

function buildFilter(accountId, q) {
  const f = { accountId, kind: q.list === 'shoppers' ? 'shopper' : { $ne: 'shopper' } };
  const df = parseDateFilters(q);
  const field = DATE_FIELDS[df.dateBy];
  const range = dateRange(df);
  // Sorting or filtering by a date only lists people who have that date
  const dateCond = range ? range : (df.sort ? { $ne: null } : null);
  if (dateCond) f.$and = [{ [field]: dateCond }];
  if (q.show === 'market') f.inMarketNow = true;
  else if (q.show === 'site') f.onWebsite30d = true;
  else if (q.show === 'active') f.reactivatedAt = { $ne: null };
  else if (q.show === 'quiet') { f.reactivatedAt = null; f.possibleNow = { $ne: true }; }
  else if (q.show === 'possible') f.possibleNow = true;
  if (q.search) {
    const rx = new RegExp(escapeRegex(String(q.search).trim()), 'i');
    f.$or = [{ firstName: rx }, { lastName: rx }, { email: rx }, { phone: rx }, { deal: rx }, { salesperson: rx }, { dealership: rx }, { otherEmails: rx }, { 'enriched.emails': rx }];
  }
  return f;
}

function syncInfo(account) {
  const s = account.ownersSync || {};
  return {
    phase: s.phase || 'idle',
    running: s.phase && s.phase !== 'idle',
    lastCompleted: s.lastCompletedAt ? fmtDate(s.lastCompletedAt, true) : '',
    summary: s.summary || '',
    error: s.lastError || '',
    audienceProgress: s.audienceTotalPages ? `${s.audiencePage}/${s.audienceTotalPages}` : ''
  };
}

// List
router.get('/', requireAuth, async (req, res) => {
  try {
    const { me, account, accounts } = await resolveAccount(req);
    const isAdmin = me && me.role === 'admin';
    const filters = { list: req.query.list === 'shoppers' ? 'shoppers' : '', search: req.query.search || '', show: ['market', 'site', 'active', 'quiet', 'possible'].includes(req.query.show) ? req.query.show : '', ...parseDateFilters(req.query) };
    if (!account) {
      return res.render('owners/index', { title: 'Buyer Radar', esc, notSetUp: true, isAdmin, accounts: [], filters, isDemo: false, demoInfo: null });
    }
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const base = { accountId: account._id, kind: filters.list === 'shoppers' ? 'shopper' : { $ne: 'shopper' } };
    const monthAgo = new Date(Date.now() - 30 * DAY);
    const [total, matching, inMarket, onSite, newThisMonth, enrichedFound, list, recent, possible] = await Promise.all([
      Owner.countDocuments(base),
      Owner.countDocuments(buildFilter(account._id, filters)),
      Owner.countDocuments({ ...base, inMarketNow: true }),
      Owner.countDocuments({ ...base, onWebsite30d: true }),
      Owner.countDocuments({ ...base, reactivatedAt: { $gte: monthAgo } }),
      Owner.countDocuments({ ...base, enrichStatus: 'found' }),
      Owner.find(buildFilter(account._id, filters))
        .sort(buildSort(filters)).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
      Owner.find({ ...base, $or: [{ inMarketNow: true }, { onWebsite30d: true }] }).sort({ score: -1, lastActiveAt: -1 }).limit(6).lean(),
      Owner.countDocuments({ ...base, possibleNow: true })
    ]);

    const isDemo = demo.isDemo(account) && !isAdmin;
    const demoInfo = isDemo ? {
      uploaded: await demo.uploadedCount(account._id),
      max: demo.MAX_UPLOAD,
      expires: fmtDate(account.demo.expiresAt),
      running: !!(account.ownersSync && account.ownersSync.phase && account.ownersSync.phase !== 'idle'),
      lastRun: account.ownersSync && account.ownersSync.lastCompletedAt ? fmtDate(account.ownersSync.lastCompletedAt, true) : '',
      hasAudience: await demoCache.ready(),
      result: account.demo.lastResult && account.demo.lastResult.at ? account.demo.lastResult : null,
      justDone: req.query.done === '1',
      welcome: req.query.welcome === '1',
      cleared: req.query.cleared === '1'
    } : null;
    const rowFn = isDemo ? o => maskRow(toRow(o)) : toRow;
    const acctQs = isAdmin ? 'account=' + encodeURIComponent(String(account._id)) : '';
    const qs = new URLSearchParams();
    if (filters.list) qs.set('list', filters.list);
    if (filters.search) qs.set('search', filters.search);
    if (filters.show) qs.set('show', filters.show);
    if (filters.range) qs.set('range', filters.range);
    if (filters.range && filters.dateBy !== 'last') qs.set('dateBy', filters.dateBy);
    if (filters.range === 'custom' && filters.from) qs.set('from', filters.from);
    if (filters.range === 'custom' && filters.to) qs.set('to', filters.to);
    if (filters.sort) { qs.set('sort', filters.sort); if (filters.dateBy !== 'last') qs.set('dateBy', filters.dateBy); }
    if (isAdmin) qs.set('account', String(account._id));
    // Clickable column headers: newest first, click again for oldest first
    const sortLinks = {};
    for (const key of Object.keys(DATE_FIELDS)) {
      const h = new URLSearchParams(qs);
      const active = filters.sort && filters.dateBy === key;
      h.set('dateBy', key);
      h.set('sort', active && filters.sort === 'new' ? 'old' : 'new');
      sortLinks[key] = { href: '/owners?' + h.toString(), arrow: active ? (filters.sort === 'new' ? ' ↓' : ' ↑') : '' };
    }
    const dateLabel = DATE_LABELS[filters.dateBy];

    res.render('owners/index', {
      title: 'Buyer Radar', esc, notSetUp: false, isAdmin,
      blackoutDays: owners.rules(account).blackoutDays,
      accounts: accounts.map(a => ({ id: String(a._id), name: a.name, label: a.pixelLabel || '' })),
      accountId: String(account._id),
      accountName: account.name,
      filters, acctQs, qs: qs.toString(), sortLinks, dateLabel,
      owners: list.map(rowFn),
      recent: recent.map(rowFn),
      isDemo, demoInfo,
      stats: { total, inMarket, onSite, newThisMonth, enrichedFound, possible },
      sync: syncInfo(account),
      hasAudience: !!(account.owners && account.owners.audienceId),
      hasPixel: !!account.assignedPixelId,
      pagination: { page, totalPages: Math.max(1, Math.ceil(matching / PAGE_SIZE)), total: matching }
    });
  } catch (err) {
    console.error('Owners page error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load Re-Active Sold Clients.' });
  }
});

// One owner
router.get('/person/:id', requireAuth, async (req, res) => {
  try {
    const { me, account } = await resolveAccount(req);
    if (!account) return res.redirect('/owners');
    const o = await Owner.findOne({ _id: req.params.id, accountId: account._id }).lean();
    if (!o) return res.status(404).render('error', { title: 'Not found', message: 'That customer was not found.' });
    const signals = (o.signals || []).slice().sort((a, b) => new Date(b.lastAt || b.firstAt) - new Date(a.lastAt || a.firstAt))
      .map(s => ({
        type: s.type,
        title: s.type === 'in_market' ? 'In the market for a vehicle' : 'Visited your website',
        firstAt: fmtDate(s.firstAt, s.type === 'website'),
        lastAt: fmtDate(s.lastAt, s.type === 'website'),
        active: s.active,
        visits: s.visits || 0,
        lastPage: s.lastPage || '',
        matchedOn: s.matchedOn || '',
        topic: s.topic || '',
        tier: s.type === 'in_market' ? (s.tier === 'medium' ? 'Medium intent' : 'High intent') : '',
        strong: owners.isStrong(s),
        counts: owners.qualifies(s)
      }));
    if (demo.isDemo(account) && me.role !== 'admin') {
      for (const k of ['email', 'phone', 'address', 'city', 'state', 'zip']) o[k] = '';
      o.otherEmails = []; o.otherPhones = [];
      o.enriched = {};
      o.demoMasked = true;
    }
    res.render('owners/detail', {
      title: 'Owner', esc, fmtPhone,
      isAdmin: me.role === 'admin',
      acctQs: me.role === 'admin' ? 'account=' + encodeURIComponent(String(account._id)) : '',
      o, row: toRow(o), signals,
      soldAt: fmtDate(o.soldAt), enrichedAt: fmtDate(o.enrichedAt),
      reactivatedAt: fmtDate(o.reactivatedAt)
    });
  } catch (err) {
    console.error('Owner detail error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load this customer.' });
  }
});

// CSV export
router.get('/export.csv', requireAuth, async (req, res) => {
  try {
    const { me, account } = await resolveAccount(req);
    if (!account) return res.redirect('/owners');
    if (demo.isDemo(account) && me.role !== 'admin') return res.redirect('/owners');
    const list = await Owner.find(buildFilter(account._id, req.query)).sort(buildSort(req.query)).limit(20000).lean();
    const cols = ['First Name', 'Last Name', 'Deal', 'Stage', 'Sold Date', 'Status', 'Buyer Score', 'Intent', 'Researching', 'Reactivated', 'Last Active', 'Email', 'Other Emails', 'Phone', 'Other Phones', 'Address', 'City', 'State', 'ZIP', 'Website Visits', 'Last Page', 'Salesperson', 'Dealership', 'Purchases', 'Do Not Contact', 'Notes', 'Source'];
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [cols.map(q).join(',')];
    for (const o of list) {
      const r = toRow(o), en = o.enriched || {};
      lines.push([o.firstName, o.lastName, o.deal, o.stage, r.soldAt, r.status.label, r.score, r.intent, r.topics.join('; '), r.reactivatedAt, o.lastActiveAt ? fmtDate(o.lastActiveAt) : '',
        o.email, [...(o.otherEmails || []), ...(en.emails || [])].filter((e, i, a) => e !== (o.email || '').toLowerCase() && a.indexOf(e) === i).join('; '), fmtPhone(o.phone),
        [...(o.otherPhones || []), ...(en.phones || [])].map(fmtPhone).filter((p, i, a) => p !== fmtPhone(o.phone) && a.indexOf(p) === i).join('; '),
        en.address || o.address, en.city || o.city, en.state || o.state, en.zip || o.zip, r.websiteVisits, r.lastPage,
        o.salesperson, o.dealership, (o.purchases || []).length || 1, o.doNotContact ? 'YES' : '', o.notes, o.source === 'import' ? 'Spreadsheet' : 'GHL'].map(q).join(','));
    }
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', `attachment; filename="reactive-sold-clients-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(lines.join('\n'));
  } catch (err) {
    console.error('Owners export error:', err);
    res.status(500).send('Export failed');
  }
});

// ---------------------------------------------------------------- admin

router.get('/settings', requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}).select('name email pixelLabel assignedPixelId owners').sort({ name: 1 }).lean();
    const selected = users.find(u => String(u._id) === String(req.query.account)) || users.find(u => u.owners && u.owners.enabled) || null;
    let audiences = [], audienceError = '';
    if (al.configured()) {
      try { audiences = await al.listAudiences(); } catch (e) { audienceError = e.message; }
    }
    res.render('owners/settings', {
      title: 'Re-Active Sold Clients settings', esc, users: users.map(u => ({ id: String(u._id), name: u.name, email: u.email, pixel: u.assignedPixelId || '', label: u.pixelLabel || '' })),
      selected: selected ? { id: String(selected._id), name: selected.name, pixel: selected.assignedPixelId || '', ...(selected.owners || {}) } : null,
      audiences, audienceError,
      env: { ghl: ghl.configured(), al: al.configured(), cron: !!process.env.CRON_SECRET },
      saved: req.query.saved === '1'
    });
  } catch (err) {
    console.error('Owners settings error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load settings.' });
  }
});

function intIn(v, d, min, max) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
}

router.post('/settings', requireAdmin, async (req, res) => {
  try {
    const u = await User.findById(req.body.account);
    if (!u) return res.redirect('/owners/settings');
    const prev = u.owners || {};
    const pushOn = req.body.ghlPush === 'on';
    u.owners = {
      // turning push on starts from now; leaving it on keeps the original start
      pushSince: pushOn ? (prev.ghlPush && prev.pushSince ? prev.pushSince : new Date()) : null,
      enabled: req.body.enabled === 'on',
      ghlLocationId: String(req.body.ghlLocationId || '').trim(),
      pipelineName: String(req.body.pipelineName || 'Sold Clients').trim(),
      soldStagePipeline: String(req.body.soldStagePipeline || '').trim(),
      soldStageName: String(req.body.soldStageName || '').trim(),
      audienceId: String(req.body.audienceId || '').trim(),
      audienceName: String(req.body.audienceName || '').trim(),
      audiences: [].concat(req.body.audId || []).map((id, i) => ({
        id: String(id || '').trim(),
        name: String([].concat(req.body.audName || [])[i] || '').trim(),
        topic: String([].concat(req.body.audTopic || [])[i] || '').trim() || 'Car shopping',
        tier: [].concat(req.body.audTier || [])[i] === 'medium' ? 'medium' : 'high'
      })).filter(a => a.id),
      ghlPush: pushOn,
      pushMedium: req.body.pushMedium === 'on',
      importShoppers: req.body.importShoppers === 'on',
      reactivePipelineName: String(req.body.reactivePipelineName || 'Re-Active Clients').trim(),
      reactiveTag: String(req.body.reactiveTag || 'RE-ACTIVE CLIENT').trim(),
      digestEmail: String(req.body.digestEmail || '').trim().toLowerCase(),
      saleBlackoutDays: intIn(req.body.saleBlackoutDays, 90, 0, 730),
      pushCooldownDays: intIn(req.body.pushCooldownDays, 90, 1, 730),
      maxPushesPerYear: intIn(req.body.maxPushesPerYear, 2, 1, 12),
      skipIfContactedDays: intIn(req.body.skipIfContactedDays, 30, 0, 365)
    };
    // a different audience means old in-market progress no longer applies
    if (u.ownersSync && u.ownersSync.phase === 'audience') u.ownersSync.phase = 'finish';
    await u.save();
    res.redirect('/owners/settings?saved=1&account=' + encodeURIComponent(String(u._id)));
  } catch (err) {
    console.error('Owners settings save error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to save settings.' });
  }
});

// Spreadsheet import of past sales (sheets parsed in the browser, rows keyed by header)
router.post('/import', requireAdmin, express.json({ limit: '8mb' }), async (req, res) => {
  try {
    const u = await User.findById(req.body.account);
    if (!u || !u.owners || !u.owners.enabled) return res.status(400).json({ ok: false, error: 'Re-Active Sold Clients is not enabled for this account' });
    const sheets = Array.isArray(req.body.sheets) ? req.body.sheets : [];
    if (!sheets.length) return res.status(400).json({ ok: false, error: 'No rows found in the file' });
    const result = await ownerImport.importSheets(u, sheets);
    console.log('Owners import:', u.name, JSON.stringify(result));
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Owners import error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// One slice of work, called repeatedly by the "Sync now" button
router.post('/sync-step', requireAdmin, express.json(), async (req, res) => {
  try {
    const u = await User.findById(req.body.account);
    if (!u || !u.owners || !u.owners.enabled) return res.status(400).json({ ok: false, error: 'Re-Active Sold Clients is not enabled for this account' });
    const result = await owners.runStep(u, Date.now() + 20000);
    const prog = await owners.progress(u);
    res.json({ ok: !result.error, ...result, progress: prog, audience: syncInfo(u).audienceProgress });
  } catch (err) {
    console.error('Owners sync-step error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Daily Vercel cron. Vercel sends "Authorization: Bearer <CRON_SECRET>".
function cronAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(String(req.headers.authorization || ''));
  const want = Buffer.from('Bearer ' + secret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Where the cron re-calls itself to keep going. Must be a custom domain:
// the *.vercel.app deployment URLs sit behind Vercel SSO protection.
const CRON_SELF_URL = process.env.CRON_SELF_URL || 'https://my.emilytix.com/owners/cron';

// Start the next cron call without waiting for it to finish. Vercel caps one
// function call at 300s, so a long run continues in a fresh call instead.
async function chainCron(hop) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  try {
    await fetch(CRON_SELF_URL + '?hop=' + hop, {
      headers: { authorization: 'Bearer ' + process.env.CRON_SECRET },
      signal: ctrl.signal
    });
  } catch (_) { /* aborting after the request is sent is expected */ }
  clearTimeout(t);
}

// Radar worker status for the watchdog (no customer data: phase, times, counts)
router.get('/worker-status', async (req, res) => {
  try {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const st = await require('mongoose').connection.collection('radar_worker').findOne({ _id: 'run:' + day });
    const dl = (st && st.download) || {};
    const res_ = (st && st.results) || {};
    res.json({
      day,
      ok: !!(st && st.phase === 'done' && !(st.errors || []).length),
      phase: (st && st.phase) || 'not started',
      startedAt: st && st.startedAt, downloadedAt: st && st.downloadedAt, finishedAt: st && st.finishedAt,
      audiences: Object.keys(dl).length,
      records: Object.values(dl).reduce((n, a) => n + (a.total || 0), 0),
      clientsDone: Object.values(res_).filter(r => r.done).length,
      error: (st && (st.error || st.lastError || (st.errors || []).join('; '))) || '',
      outcomes: await (async () => {
        try {
          const acc = await User.findOne({ 'owners.enabled': true, 'demo.isDemo': { $ne: true } }).select('_id name').lean();
          return acc ? { account: acc.name, ...(await require('../services/outcomes').funnel(acc._id)) } : null;
        } catch (_) { return null; }
      })(),
      archive: (st && st.archive) || null,
      detail: {
        download: Object.values(dl).map(a => ({ name: a.name || '', page: a.page || 0, totalPages: a.totalPages || 0, total: a.total || 0, done: !!a.done })),
        clients: Object.values(res_).map(r => ({ name: r.name || '', done: !!r.done, error: r.error || '', summary: r.summary || '' }))
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Radar worker status page (admin): progress bars, refreshes every 10s
router.get('/worker', requireAdmin, (req, res) => {
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Radar worker - Emilytix</title><style>
body{margin:0;background:#0f1115;color:#e8e8ea;font:15px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;padding:20px;max-width:760px;margin:auto}
h1{font-size:20px;margin:0 0 4px}.muted{color:#8b8f98;font-size:13px}
.card{background:#171a21;border:1px solid #262a33;border-radius:12px;padding:16px;margin:14px 0}
.steps{display:flex;gap:6px;margin-top:10px}.step{flex:1;text-align:center;padding:8px 4px;border-radius:8px;background:#232731;color:#8b8f98;font-size:13px}
.step.done{background:#1f3b2a;color:#7ee2a0}.step.now{background:#f59e0b;color:#111;font-weight:600}.step.bad{background:#4a1d1d;color:#ff9b9b}
.row{margin:12px 0}.row .top{display:flex;justify-content:space-between;font-size:14px}
.bar{height:10px;background:#262a33;border-radius:6px;overflow:hidden;margin-top:6px}.fill{height:100%;background:#f59e0b;transition:width .4s}.fill.ok{background:#22c55e}
.big{font-size:28px;font-weight:700}.err{color:#ff9b9b;white-space:pre-wrap}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
</style></head><body>
<h1>Buyer Radar - daily worker</h1><div class="muted" id="sub">Loading...</div>
<div class="card"><div class="steps" id="steps"></div><div class="row"><div class="top"><span>Overall download</span><span id="pct"></span></div><div class="bar"><div class="fill" id="all" style="width:0"></div></div></div></div>
<div class="card grid"><div><div class="muted">Shoppers downloaded</div><div class="big" id="recs">-</div></div><div><div class="muted">Audiences</div><div class="big" id="auds">-</div></div><div><div class="muted">Clients updated</div><div class="big" id="cl">-</div></div></div>
<div class="card"><b>Audiences</b><div id="list"></div></div>
<div class="card"><b>Clients</b><div id="clients" class="muted">Waiting for download</div></div>
<div class="card"><b>Outcomes (all time)</b> <span class="muted" id="oacc"></span><div class="grid" id="funnel" style="margin-top:10px"></div><div class="muted" id="ofoot" style="margin-top:8px"></div></div>
<div class="card"><b>Permanent archive</b><div class="muted" id="arch" style="margin-top:8px">Starts with the next daily run</div></div>
<div class="card err" id="err" style="display:none"></div>
<script>
const t=d=>d?new Date(d).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}):'';
async function load(){try{
const s=await (await fetch('/owners/worker-status',{cache:'no-store'})).json();
const order=['download','update','done'];const failed=s.phase==='failed';const i=order.indexOf(s.phase);
document.getElementById('steps').innerHTML=['Download','Check','Update clients','Done'].map((n,k)=>{
 const pos=s.phase==='done'?4:s.phase==='update'?2:s.phase==='download'?0:-1;
 let c=k<pos?'done':k===pos?'now':'';if(failed&&k===1)c='bad';if(s.phase==='done')c='done';return '<div class="step '+c+'">'+n+'</div>'}).join('');
const dl=(s.detail&&s.detail.download)||[];let pg=0,tp=0;
document.getElementById('list').innerHTML=dl.map(a=>{const p=a.totalPages?Math.min(100,Math.round(a.page/a.totalPages*100)):0;pg+=a.page;tp+=a.totalPages||0;
 return '<div class="row"><div class="top"><span>'+a.name.replace('NCS Radar - ','')+'</span><span class="muted">'+(a.done?'done':'page '+a.page+'/'+(a.totalPages||'?'))+' - '+a.total.toLocaleString()+'</span></div><div class="bar"><div class="fill '+(a.done?'ok':'')+'" style="width:'+(a.done?100:p)+'%"></div></div></div>'}).join('')||'<div class="muted">Not started yet</div>';
const all=s.phase==='done'||s.phase==='update'?100:(tp?Math.round(pg/tp*100):0);
document.getElementById('all').style.width=all+'%';document.getElementById('all').className='fill'+(all===100?' ok':'');
document.getElementById('pct').textContent=all+'%'+(s.phase==='download'?' (more audiences may follow)':'');
document.getElementById('recs').textContent=(s.records||0).toLocaleString();document.getElementById('auds').textContent=s.audiences||0;document.getElementById('cl').textContent=s.clientsDone||0;
const cl=(s.detail&&s.detail.clients)||[];if(cl.length)document.getElementById('clients').innerHTML=cl.map(c=>'<div class="row"><b>'+c.name+'</b> - '+(c.error?'<span class="err">'+c.error+'</span>':(c.done?'done':'running'))+'<div class="muted">'+(c.summary||'')+'</div></div>').join('');
document.getElementById('sub').textContent=s.day+' - '+(s.phase==='not started'?'not started yet (runs 3-9am Pacific)':'started '+t(s.startedAt)+(s.finishedAt?' - finished '+t(s.finishedAt):''))+' - refreshes every 10s';
const f=s.outcomes;if(f){document.getElementById('oacc').textContent=f.account||'';
document.getElementById('funnel').innerHTML=[['Matched',f.matched],['High intent',f.highIntent],['Pushed to GHL',f.pushed],['Held back',f.heldBack],['Contacted',f.contacted],['Sold',f.sold]].map(x=>'<div><div class="muted">'+x[0]+'</div><div class="big">'+(x[1]||0)+'</div></div>').join('');
document.getElementById('ofoot').textContent='Still watching '+(f.watching||0)+' - no sale '+(f.noSale||0)+' - repeat buyers never matched '+(f.repeatSalesUnmatched||0)+(f.avgDaysToSale!=null?' - avg '+f.avgDaysToSale+' days match to sale':'');}
const r=s.archive;if(r)document.getElementById('arch').textContent=r.days+' day(s) saved since '+r.since+' - '+r.shoppers.toLocaleString()+' shoppers - '+r.matchedToday+' customers matched today, '+r.clientMatches+' all time - daily files '+r.rawMb+' MB, database '+r.dbMb+' MB - '+r.freeGb+' GB free on the server';
const e=document.getElementById('err');e.style.display=s.error?'block':'none';e.textContent=s.error||'';
}catch(x){document.getElementById('sub').textContent='Could not load status: '+x.message}}
load();setInterval(load,10000);
</script></body></html>`);
});

router.get('/cron', async (req, res) => {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false });
  const hop = parseInt(req.query.hop, 10) || 0;
  const deadline = Date.now() + 240000;
  const results = [];
  let clientsPending = false;
  try {
    // 1) Client accounts FIRST, so demo work can never starve them.
    // Demo accounts run from the dealer's browser, not the daily cron (data cost)
    // The radar worker (Emily droplet, scripts/radar-worker.js) owns the daily client
    // sync since Dec 8 2026; set RADAR_WORKER=0 on Vercel to run it from this cron again
    const workerOn = process.env.RADAR_WORKER !== '0';
    const accounts = workerOn ? [] : await User.find({ 'owners.enabled': true, 'demo.isDemo': { $ne: true } });
    if (workerOn) results.push({ account: 'clients', skipped: 'radar worker runs the client sync' });
    for (const u of accounts) {
      const st = u.ownersSync || {};
      // Several cron calls a day continue one run; once today's run is done, the rest skip
      if ((!st.phase || st.phase === 'idle') && st.lastCompletedAt && Date.now() - new Date(st.lastCompletedAt) < 12 * 3600000) {
        results.push({ account: u.name, phase: 'idle', done: true, skipped: 'already synced today' });
        continue;
      }
      if (Date.now() > deadline) { clientsPending = true; results.push({ account: u.name, done: false, waiting: 'next call' }); continue; }
      let r = { done: false };
      while (!r.done && !r.error && Date.now() < deadline) r = await owners.runStep(u, Math.min(deadline, Date.now() + 60000));
      // Keep going in the next call unless this account hit a hard error
      if (!r.done && !r.error) clientsPending = true;
      results.push({ account: u.name, phase: r.phase, done: r.done, error: r.error || '' });
    }

    // 2) Demo housekeeping with whatever time is left
    const purged = await demo.purgeExpired();
    if (purged) results.push({ account: 'expired demos', deleted: purged });
    if (Date.now() < deadline - 30000) {
      // Shared in-market cache for demos: at most 2 minutes per cron call
      results.push({ account: 'demo cache', status: await demoCache.refresh(Math.min(deadline, Date.now() + 120000)) });
    } else {
      results.push({ account: 'demo cache', status: 'skipped this call (client sync used the time)' });
    }
    // Demo scans the dealer left before they finished (or that waited for the cache)
    const pendingDemos = await User.find({ 'demo.isDemo': true, 'demo.uploadedAt': { $ne: null }, 'demo.lastResult.at': null });
    for (const u of pendingDemos) {
      if (Date.now() > deadline - 30000) break;
      let r = { done: false };
      while (!r.done && Date.now() < deadline - 30000) r = await owners.runStep(u, Math.min(deadline - 30000, Date.now() + 60000));
      if (r.done && !r.error) {
        const m = await demoCache.matchOwners(u);
        await owners.rollup(u);
        if (m.ready) await demo.finishScan(u, m);
      }
      results.push({ account: 'demo ' + u.email, done: r.done });
    }

    // 3) No time limit on the daily client run: if any client isn't finished,
    // start the next call right away instead of waiting for tomorrow.
    if (clientsPending) {
      results.push({ chained: hop + 1 });
      await chainCron(hop + 1);
    }
    console.log('Owners cron:', JSON.stringify(results));
    res.json({ ok: true, results });
  } catch (err) {
    console.error('Owners cron error:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
