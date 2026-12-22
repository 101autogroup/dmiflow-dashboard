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

// ---------------------------------------------------------------- one person
const GROUPS = [
  ['Emails', /^(personal|business)_(verified_)?emails?$/],
  ['Home and household', /^(personal_(address|city|state|zip4?)|skiptrace_(address|city|state|zip|name|exact_age|language_code)|age_range|gender|married|children|homeowner|income_range|net_worth|country_code)$/],
  ['Work', /^(company_|job_title|department|seniority|headline|inferred_years|linkedin)/],
  ['Education, interests and social', /^(education|interests|skills|social|facebook|twitter)/]
];
const LABELS = { zip: 'ZIP', zip4: 'ZIP+4', url: 'link', linkedin: 'LinkedIn', naics: 'NAICS', sic: 'SIC', uuid: 'AudienceLab ID', ip: 'IP address', sha256: 'SHA-256', dnc: 'DNC' };
const label = k => { const s = k.toLowerCase().split('_').map(w => LABELS[w] || w).join(' ').replace(/^skiptrace /, 'public records '); return s[0].toUpperCase() + s.slice(1); };

/** Any value as short lines of text. */
function lines(v) {
  if (v == null || v === '') return [];
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^[[{]/.test(t)) { try { return lines(JSON.parse(t)); } catch (_) { /* plain text */ } }
    return t ? [t] : [];
  }
  if (Array.isArray(v)) return v.flatMap(lines);
  if (typeof v === 'object') {
    const parts = Object.entries(v).map(([k, x]) => [k, lines(x).join(', ')]).filter(([, x]) => x);
    return parts.length ? [parts.map(([k, x]) => label(k) + ': ' + x).join(' \u00b7 ')] : [];
  }
  return [v === true ? 'Yes' : v === false ? 'No' : String(v)];
}

const split = v => lines(v).flatMap(s => s.split(/[,;|]/)).map(s => s.trim()).filter(Boolean);
const digits = p => String(p).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

/** Every number once, with what kind it is and whether it is on a Do Not Call list. */
function phones(low) {
  const out = new Map();
  for (const [k, kind] of [['mobile_phone', 'Mobile'], ['personal_phone', 'Personal'], ['skiptrace_wireless_numbers', 'Mobile (public records)'], ['skiptrace_landline_numbers', 'Landline'], ['direct_number', 'Direct'], ['valid_phones', 'Verified'], ['company_phone', 'Employer main line']]) {
    const nums = split(low[k]), flags = split(low[k.startsWith('skiptrace') ? 'skiptrace_dnc' : k + '_dnc']);
    nums.forEach((n, i) => {
      const id = digits(n);
      if (!id) return;
      const row = out.get(id) || { number: fmtPhone(n), kinds: [], dnc: null };
      if (!row.kinds.includes(kind)) row.kinds.push(kind);
      // one flag for several numbers covers them all; any Yes wins over a No
      const f = flags.length === nums.length ? flags[i] : flags.some(x => /^(y|yes|true|1)$/i.test(x)) ? 'y' : flags[0];
      if (f != null) row.dnc = row.dnc === true || /^(y|yes|true|1)$/i.test(f) ? true : /^(n|no|false|0)$/i.test(f) ? false : row.dnc;
      out.set(id, row);
    });
  }
  return [...out.values()];
}

router.get('/person/:id', async (req, res) => {
  try {
    const s = await store.person(String(req.params.id).slice(0, 300));
    if (!s) return res.status(404).render('error', { title: 'Not found', message: 'This shopper is not in the archive.' });
    const low = Object.fromEntries(Object.entries(s.data || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const used = new Set(['first_name', 'last_name']);
    for (const k of Object.keys(low)) if (/(_dnc|phone|phones|direct_number|_numbers)$/.test(k)) used.add(k);
    const rows = keys => keys.filter(k => !used.has(k)).map(k => { used.add(k); return { label: label(k), values: /emails?$/.test(k) && !/sha/.test(k) ? split(low[k]) : lines(low[k]) }; }).filter(r => r.values.length);
    const groups = GROUPS.map(([title, rx]) => ({ title, rows: rows(Object.keys(low).filter(k => rx.test(k))) }));
    groups.push({ title: 'Other', rows: rows(Object.keys(low)) });
    const p = new URLSearchParams(typeof req.query.back === 'string' ? req.query.back : '');
    const page = parseInt(p.get('page'), 10) > 1 ? 'page=' + parseInt(p.get('page'), 10) : '';
    const back = [queryString(store.parseFilters(Object.fromEntries(p))), page].filter(Boolean).join('&');
    res.render('admin/archive-person', { title: [s.fn, s.ln].filter(Boolean).join(' ') || 'Shopper', esc, fmtDay, s, phones: phones(low), groups: groups.filter(g => g.rows.length), back });
  } catch (err) {
    console.error('Archive person error:', err.message);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load this shopper.' });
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
