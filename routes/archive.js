/** Radar archive (admin only): search, filter and export every saved shopper. */
const express = require('express');
const { once } = require('events');
const router = express.Router();
const { requireAdmin } = require('../middleware/admin');
const store = require('../services/archiveStore');

const PAGE_SIZE = 50;
const EXPORT_MAX = 100000;

const esc = s => (s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const fmtDay = d => (d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '');
function fmtPhone(p) {
  const n = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return n.length === 10 ? `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}` : String(p || '');
}
// quoted, and never read as a formula by a spreadsheet
const cell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

router.use(requireAdmin, (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

function queryString(f) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v && !(k === 'dateBy' && v === 'last') && !(k === 'sort' && v === 'last')) p.set(k, v);
  return p.toString();
}

router.get('/', async (req, res) => {
  try {
    const filters = store.parseFilters(req.query);
    const page = Math.min(100000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const [info, found, days] = await Promise.all([store.overview(), store.search(filters, page, PAGE_SIZE), store.dailyLog()]);
    res.render('admin/archive', {
      title: 'Radar Archive', esc, fmtDay, fmtPhone, info, days, filters, rows: found.rows, total: found.total,
      page, totalPages: Math.ceil(found.total / PAGE_SIZE), qs: queryString(filters), exportMax: EXPORT_MAX
    });
  } catch (err) {
    console.error('Archive page error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load the archive.' });
  }
});

router.get('/export.csv', async (req, res) => {
  const cur = store.cursor(store.parseFilters(req.query), EXPORT_MAX);
  try {
    const head = ['First Name', 'Last Name', 'Email', 'Phone', 'Address', 'City', 'State', 'ZIP', 'First Seen', 'Last Seen', 'Days Seen', 'Intent', 'Audiences', 'Dealership Matched', 'Customer Matched', 'Matched On'];
    let out = '\ufeff' + head.map(cell).join(',') + '\n', n = 0, started = false;
    const send = async () => {
      if (!started) {
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="radar-archive-${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })}.csv"` });
        started = true;
      }
      const chunk = out; out = '';
      if (!res.write(chunk)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
    };
    for await (const s of cur) {
      if (res.destroyed) break;
      const c = s.c || [];
      out += [s.fn, s.ln, s.em, fmtPhone(s.ph), s.ad, s.ci, s.st, s.z, s.f, s.l, s.n, s.hi ? 'High' : 'Medium', (s.t || []).join('; '),
        (s.d || []).join('; '), c.map(x => x.n).join('; '), c.map(x => x.on).join('; ')].map(cell).join(',') + '\n';
      if (++n % 1000 === 0) await send();
    }
    await send();
    res.end();
    console.log(`Archive export: ${n} rows by user ${req.session.user.id}`);
  } catch (err) {
    console.error('Archive export error:', err);
    // Once rows are sent, cut the download off so a partial file is not mistaken for a full one
    if (res.headersSent) res.destroy(err); else res.status(500).send('Export failed');
  } finally { cur.close().catch(() => {}); }
});

module.exports = router;
