/**
 * Buyer Radar demo: Quick Check.
 *
 * Dealers paste rows (from Excel, their DMS, or typed), add customers one at a
 * time, or upload a CSV/Excel file. Everything is parsed here into
 * { name, phones, emails, zip, vehicle, soldAt } and sent to /demo/quick, which
 * matches against the shared in-market data and answers in seconds.
 *
 * Parsing works with or without a header row: known headers map columns,
 * otherwise each cell is recognised by its content (@ = email, 10 digits =
 * phone, 5 digits = ZIP, year + text = vehicle, date = sold date, letters = name).
 */
(function () {
  'use strict';

  var root = document.getElementById('quickCheck');
  if (!root) return;

  // ------------------------------------------------------------ parsing

  var MAKES = /\b(acura|alfa|audi|bmw|buick|cadillac|chevy|chevrolet|chrysler|dodge|fiat|ford|genesis|gmc|honda|hyundai|infiniti|jaguar|jeep|kia|land rover|lexus|lincoln|lucid|mazda|mercedes|benz|mini|mitsubishi|nissan|polestar|porsche|ram|rivian|subaru|tesla|toyota|volkswagen|vw|volvo|camry|corolla|rav4|tacoma|tundra|highlander|4runner|civic|accord|cr-v|f-150|f150|silverado|model [3sxy])\b/i;
  var EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;
  var DATE = /^(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{4}-\d{2}-\d{2}(T.*)?)$/;

  function digits(s) { return String(s || '').replace(/\D/g, ''); }
  function phoneOf(s) {
    var d = digits(s);
    if (d.length === 11 && d[0] === '1') d = d.slice(1);
    // a phone, not a ZIP/year/date: 10 digits and the text is mostly digits and phone punctuation
    return d.length === 10 && /^[\d\s()+.\-]+$/.test(String(s).trim()) ? d : '';
  }
  function fmtPhone(d) { return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6); }

  function kindOfCell(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (EMAIL.test(s)) return 'email';
    if (phoneOf(s)) return 'phone';
    if (/^\d{5}(-\d{4})?$/.test(s)) return 'zip';
    if (DATE.test(s)) return 'date';
    if (/^(19|20)\d{2}\s+[a-z]/i.test(s) || MAKES.test(s)) return 'vehicle';
    if (/[a-z]/i.test(s) && !/\d/.test(s) && s.length <= 60) return 'name';
    return '';
  }

  // Header text -> column kind
  function headerKind(h) {
    var s = String(h || '').replace(/^\uFEFF/, '').replace(/["':*]/g, '').replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!s) return '';
    if (/^(first|first ?name|f ?name|given ?name|(customer|buyer|client|contact) first( name)?)$/.test(s)) return 'first';
    if (/^(last|last ?name|l ?name|surname|family ?name|(customer|buyer|client|contact) last( name)?)$/.test(s)) return 'last';
    if (/e-?mail/.test(s)) return 'email';
    if (/(phone|cell|mobile|^tel|telephone)/.test(s)) return 'phone';
    if (/^(zip|zip ?code|zipcode|postal|postal ?code|postcode)$/.test(s)) return 'zip';
    if (/(sold|deal|sale|delivery|purchase|contract) ?date|^date ?sold$|^sold$|^date$/.test(s)) return 'date';
    if (/^(vehicle|car|model|unit|ymm|year make model)$|vehicle/.test(s)) return 'vehicle';
    if (/^(name|full ?name|client name|customer( full)?( name)?|(buyer|client|contact|purchaser|owner|guest)( full)?( name)?)$/.test(s)) return 'name';
    if (/name/.test(s) && !/(sales|dealer|store|user|file|company|business|vehicle|model|make|street|city|account|lender|bank|finance|manager|rep)/.test(s)) return 'name';
    return '';
  }

  function headerMap(cells) {
    var map = cells.map(headerKind);
    var useful = map.filter(Boolean).length;
    var hasName = map.indexOf('name') >= 0 || map.indexOf('first') >= 0 || map.indexOf('last') >= 0;
    // a header row has a name column and no data-looking cells
    var dataLike = cells.some(function (c) { var k = kindOfCell(c); return k === 'email' || k === 'phone' || k === 'zip'; });
    return hasName && useful >= 1 && !dataLike ? map : null;
  }

  function emptyCustomer() { return { name: '', phones: [], emails: [], zip: '', vehicle: '', soldAt: '' }; }

  function addValue(c, kind, v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return;
    if (kind === 'email') { s.split(/[,;\s]+/).forEach(function (e) { if (EMAIL.test(e) && c.emails.indexOf(e.toLowerCase()) < 0) c.emails.push(e.toLowerCase()); }); }
    else if (kind === 'phone') { s.split(/[,;\/]|\s{2,}/).forEach(function (p) { var d = phoneOf(p) || (digits(p).length === 10 ? digits(p) : ''); if (d && c.phones.indexOf(d) < 0) c.phones.push(d); }); }
    else if (kind === 'zip') { var z = (s.match(/\d{5}/) || [''])[0]; if (z && !c.zip) c.zip = z; }
    else if (kind === 'date') { if (!c.soldAt) c.soldAt = s; }
    else if (kind === 'vehicle') { if (!c.vehicle) c.vehicle = s; }
  }

  function fixName(n) {
    n = String(n || '').replace(/\s+/g, ' ').trim();
    var lf = n.match(/^([A-Za-z'\-]+),\s*([A-Za-z'\-]+(?: [A-Za-z'\-]+)?)$/); // "Last, First"
    return lf ? lf[2] + ' ' + lf[1] : n;
  }

  /** One row of cells -> customer, using a header map when there is one. */
  function rowToCustomer(cells, map) {
    var c = emptyCustomer(), first = '', last = '', names = [];
    cells.forEach(function (v, i) {
      var s = String(v == null ? '' : v).trim();
      if (!s) return;
      var k = map ? map[i] : '';
      if (k === 'first') first = first || s;
      else if (k === 'last') last = last || s;
      else if (k === 'name') names.push(s);
      else if (k) addValue(c, k, s);
      else {
        // unknown column: recognise by content
        var ck = kindOfCell(s);
        if (ck === 'name') { if (!map) names.push(s); }
        else if (ck) addValue(c, ck, s);
      }
    });
    c.name = fixName(names.length ? (names.length === 2 && names.every(function (x) { return !/\s/.test(x); }) ? names[0] + ' ' + names[1] : names[0]) : [first, last].filter(Boolean).join(' '));
    return c;
  }

  function splitLine(line) {
    if (line.indexOf('\t') >= 0) return line.split('\t');
    if (line.indexOf('|') >= 0) return line.split('|');
    var semi = (line.match(/;/g) || []).length, comma = (line.match(/,/g) || []).length;
    if (semi > comma) return line.split(';');
    var parts = line.split(',');
    // "Mitchell, Sarah" alone on a line is Last, First
    if (parts.length === 2 && parts.every(function (p) { return /^\s*[A-Za-z'\-]+\s*$/.test(p); })) return [parts[1].trim() + ' ' + parts[0].trim()];
    return parts;
  }

  /** Rows of cells (from paste, CSV or Excel) -> customers. */
  function rowsToCustomers(rows) {
    rows = rows.map(function (r) { return r.map(function (x) { return String(x == null ? '' : x).trim(); }); })
      .filter(function (r) { return r.some(Boolean); });
    var map = null, start = 0;
    for (var i = 0; i < Math.min(10, rows.length); i++) {
      var m = headerMap(rows[i]);
      if (m) { map = m; start = i + 1; break; }
    }
    var out = [];
    for (var j = start; j < rows.length; j++) {
      var c = rowToCustomer(rows[j], map);
      if (c.name && /[a-z]/i.test(c.name)) out.push(c);
      else if (!map && j < start + 1) continue; // stray title line
    }
    return out;
  }

  // A line with no delimiters: pull phone/email/ZIP tokens out by whitespace, the rest is the name
  function splitSpaces(line) {
    var words = line.trim().split(/\s+/), cells = [], name = [];
    words.forEach(function (w) {
      var t = w.replace(/[,;]$/, ''), k = kindOfCell(t);
      if (k === 'email' || k === 'phone' || k === 'zip' || k === 'date') cells.push(t);
      else name.push(w);
    });
    // phones typed with spaces: "805 555 1234"
    var joined = name.join(' '), m = joined.match(/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
    if (m) { cells.push(m[0]); joined = joined.replace(m[0], ' ').trim(); }
    return (joined ? [joined] : []).concat(cells);
  }

  function parseText(text) {
    var lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/).filter(function (l) { return l.trim(); });
    var rows = lines.map(function (l) { return /[\t,;|]/.test(l) ? splitLine(l) : splitSpaces(l); });
    for (var i = 0; i < Math.min(10, rows.length); i++) if (headerMap(rows[i])) return rowsToCustomers(rows);
    // No header: a line may be a whole customer, or one customer may be spread over
    // several lines (copied from a CRM card: "phone email" / "First" / "Last"). Stitch fragments.
    var out = [], cur = null, contactFirst = null;
    function hasContact(c) { return c.phones.length > 0 || c.emails.length > 0; }
    function isFull(c) { return !!c.name && c.name.indexOf(' ') > 0; }
    function flush() { if (cur && cur.name && /[a-z]/i.test(cur.name)) { cur.name = fixName(cur.name); out.push(cur); } cur = null; }
    rows.forEach(function (cells) {
      var c = rowToCustomer(cells, null);
      if (isFull(c) && hasContact(c)) { flush(); out.push(c); return; } // complete on one line
      if (contactFirst === null) contactFirst = hasContact(c) && !c.name; // layout: contact line before the name?
      if (!cur) { cur = c; return; }
      if (contactFirst) {
        if (hasContact(c) && cur.name) { flush(); cur = c; return; } // next person's contact
        if (c.name && isFull(cur) && isFull(c)) { flush(); cur = c; return; }
      } else if (c.name && cur.name && (isFull(cur) || isFull(c))) { flush(); cur = c; return; } // next person's name
      if (c.name) cur.name = cur.name ? cur.name + ' ' + c.name : c.name;
      c.phones.forEach(function (x) { if (cur.phones.indexOf(x) < 0) cur.phones.push(x); });
      c.emails.forEach(function (x) { if (cur.emails.indexOf(x) < 0) cur.emails.push(x); });
      ['zip', 'vehicle', 'soldAt'].forEach(function (f) { if (!cur[f] && c[f]) cur[f] = c[f]; });
    });
    flush();
    return out;
  }

  function parseCsv(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var firstLine = text.split(/\r?\n/)[0] || '';
    var delim = firstLine.indexOf('\t') >= 0 ? '\t' : ((firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',');
    var rows = [], row = [], field = '', inQ = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch; }
      else if (ch === '"') inQ = true;
      else if (ch === delim) { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (ch !== '\r') field += ch;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  // ------------------------------------------------------------ UI

  var $ = function (id) { return document.getElementById(id); };
  var text = $('qcText'), nameIn = $('qcName'), contactIn = $('qcContact'), zipIn = $('qcZip');
  var countEl = $('qcCount'), listEl = $('qcList'), checkBtn = $('qcCheck'), msg = $('qcMsg'), resultsEl = $('qcResults');
  var max = Number(root.getAttribute('data-max')) || 100;
  var uploaded = Number(root.getAttribute('data-uploaded')) || 0;
  var added = []; // from the single-customer row

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function pending() { return added.concat(parseText(text.value)); }

  function render() {
    var list = pending();
    var strong = list.filter(function (c) { return c.phones.length || c.emails.length; }).length;
    var weak = list.length - strong;
    countEl.innerHTML = list.length
      ? '<b class="text-surface-50">' + list.length + '</b> ready &middot; <span class="text-emerald-400">' + strong + ' with phone/email (strong match)</span>' + (weak ? ' &middot; <span class="text-amber-300">' + weak + ' name only (weak match)</span>' : '')
      : 'Nothing added yet.';
    checkBtn.disabled = !list.length;
    listEl.innerHTML = list.slice(0, 50).map(function (c, i) {
      var bits = [c.phones.map(fmtPhone).join(', '), c.emails.join(', '), c.zip, c.vehicle].filter(Boolean).join(' &middot; ');
      var fromAdd = i < added.length;
      return '<li class="flex items-center justify-between gap-2 py-1.5 border-b border-white/[.05] text-sm">' +
        '<span><span class="text-surface-50 font-semibold">' + esc(c.name) + '</span> <span class="text-surface-400">' + (bits ? esc(bits).replace(/&amp;middot;/g, '&middot;') : '<span class="text-amber-300">name only</span>') + '</span></span>' +
        (fromAdd ? '<button type="button" data-rm="' + i + '" class="text-surface-500 hover:text-surface-200 px-2" aria-label="Remove">&times;</button>' : '') + '</li>';
    }).join('') + (list.length > 50 ? '<li class="text-xs text-surface-500 py-1">+ ' + (list.length - 50) + ' more</li>' : '');
  }

  listEl.addEventListener('click', function (e) {
    var i = e.target.getAttribute('data-rm');
    if (i != null) { added.splice(Number(i), 1); render(); }
  });
  text.addEventListener('input', render);

  function addOne() {
    var c = emptyCustomer();
    c.name = fixName(nameIn.value);
    if (!/[a-z]/i.test(c.name)) { nameIn.focus(); msg.textContent = 'Enter a customer name.'; return; }
    var ct = contactIn.value.trim();
    if (ct) { if (EMAIL.test(ct)) addValue(c, 'email', ct); else if (digits(ct).length >= 10) addValue(c, 'phone', ct); else { msg.textContent = 'That phone or email doesn’t look right.'; contactIn.focus(); return; } }
    addValue(c, 'zip', zipIn.value);
    added.push(c);
    nameIn.value = contactIn.value = zipIn.value = '';
    msg.textContent = '';
    nameIn.focus();
    render();
  }
  $('qcAdd').addEventListener('click', addOne);
  [nameIn, contactIn, zipIn].forEach(function (el) { el.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addOne(); } }); });

  var LABEL = {
    shopping: ['Shopping now', 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'],
    site: ['On your website', 'bg-sky-500/15 text-sky-300 border-sky-500/40'],
    possible: ['Possible', 'bg-amber-500/15 text-amber-300 border-amber-500/40'],
    recent: ['Sold < 60 days', 'bg-surface-800 text-surface-400 border-white/10'],
    nokeys: ['Needs phone or email', 'bg-surface-800 text-surface-400 border-white/10'],
    quiet: ['Quiet today', 'bg-surface-800 text-surface-300 border-white/10']
  };

  function showResults(r) {
    var s = r.summary;
    var head;
    if (!s.checked) head = '<p class="text-surface-400 text-sm">No customers checked yet.</p>';
    else if (!r.ready) head = '<p class="text-brand-300 text-sm">Your customers are saved. Today’s in-market data is still loading, so check again in a few minutes.</p>';
    else if (s.inMarket) head = '<p class="font-display text-2xl sm:text-3xl font-bold text-surface-50 leading-tight">You checked ' + s.checked + ' customer' + (s.checked === 1 ? '' : 's') + '. <span class="text-emerald-400">' + s.inMarket + ' ' + (s.inMarket === 1 ? 'is' : 'are') + ' shopping for a car right now.</span></p>' +
      '<p class="text-surface-400 text-sm mt-1">They already know your store. Buyer Radar watches every customer you’ve ever sold, every day, and tells you the moment one starts shopping.</p>';
    else head = '<p class="font-display text-2xl font-bold text-surface-50 leading-tight">' + (s.checked === 1 ? 'This customer hasn’t' : 'None of these ' + s.checked + ' have') + ' shown up shopping ' + (r.radar ? 'in the last ' + r.radar.windowDays + ' days' : 'today') + '.</p>' +
      '<p class="text-surface-400 text-sm mt-1">That’s normal for a short list: in a typical month only a small share of past buyers start shopping. Buyer Radar re-checks every sold customer every day and alerts you the moment one comes back in market.' + (s.checked < 20 ? ' Try 20 or more customers with phone or email for a better read.' : '') + '</p>';
    var against = r.radar && r.radar.shoppers
      ? 'Checked against about ' + (Math.round(r.radar.shoppers / 1000) * 1000).toLocaleString() + ' in-market car shoppers seen in the last ' + r.radar.windowDays + ' days.'
      : 'Checked against today’s in-market car shopper data.';
    head += '<p class="text-xs text-surface-500 mt-2">' + esc(against) + ' A match needs the same phone or email the shopper uses online.</p>';
    var notes = [];
    if (s.possible) notes.push(s.possible + ' possible (weaker match, name + ZIP)');
    if (s.nokeys) notes.push(s.nokeys + ' name only, can’t be checked yet: add a phone or email, or run a Deep scan');
    if (s.recent) notes.push(s.recent + ' sold in the last 60 days (not counted, so a new delivery doesn’t look like a shopper)');
    function day(d) {
      if (!d) return '';
      var t = new Date(d), days = Math.floor((Date.now() - t.getTime()) / 86400000);
      if (days <= 0) return 'today';
      if (days === 1) return 'yesterday';
      if (days < 7) return days + ' days ago';
      return t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    function ago(d) {
      if (!d) return '';
      var m = Math.floor((Date.now() - new Date(d).getTime()) / (30.44 * 86400000));
      return m < 12 ? m + ' mo ago' : (Math.round(m / 6) / 2) + ' yrs ago';
    }
    function detailHtml(x) {
      if (!x.details || !x.details.length) return '';
      var market = x.details.filter(function (d) { return d.type === 'in_market'; });
      var site = x.details.filter(function (d) { return d.type === 'website'; });
      var out = '';
      if (market.length) {
        var topics = market.map(function (d) { return '<span class="inline-block mr-1 mb-1 px-2 py-0.5 rounded-md text-[11px] font-semibold ' + (d.tier === 'medium' ? 'bg-amber-500/10 text-amber-200' : 'bg-emerald-500/10 text-emerald-200') + '">' + esc(d.topic) + (d.tier ? ' &middot; ' + esc(d.tier) + ' intent' : '') + '</span>'; }).join('');
        var first = market.reduce(function (a, d) { return !a || (d.firstAt && new Date(d.firstAt) < new Date(a)) ? d.firstAt : a; }, null);
        var last = market.reduce(function (a, d) { return !a || (d.lastAt && new Date(d.lastAt) > new Date(a)) ? d.lastAt : a; }, null);
        var on = market.filter(function (d) { return d.strong; })[0] || market[0];
        out += '<div class="mt-1.5"><span class="text-[11px] uppercase tracking-wider text-surface-500 mr-1">Researching</span>' + topics + '</div>' +
          '<p class="text-xs text-surface-400">Last seen shopping <b class="text-surface-200">' + day(last) + '</b> &middot; first seen ' + day(first) + ' &middot; matched on ' + esc(on.matchedOn) + (x.score ? ' &middot; buyer score <b class="text-surface-200">' + x.score + '/100</b>' : '') + '</p>';
      }
      site.forEach(function (d) { out += '<p class="text-xs text-sky-300">On your website ' + day(d.lastAt) + (d.visits ? ' &middot; ' + d.visits + ' visits' : '') + (d.lastPage ? ' &middot; last page ' + esc(d.lastPage) : '') + '</p>'; });
      return out;
    }
    var rows = r.results.slice(0, 100).map(function (x) {
      var l = LABEL[x.status] || LABEL.quiet;
      return '<li class="flex items-start justify-between gap-3 py-2.5 border-b border-white/[.05]">' +
        '<span class="min-w-0"><span class="text-surface-50 font-semibold">' + esc(x.name) + '</span>' + (x.isNew ? ' <span class="text-[10px] uppercase tracking-wider text-brand-300">new</span>' : '') +
        '<span class="block text-xs text-surface-500">' + esc([x.vehicle ? 'Bought ' + x.vehicle + (x.soldAt ? ' (' + ago(x.soldAt) + ')' : '') : (x.soldAt ? 'Bought ' + ago(x.soldAt) : ''), x.checkedOn && x.checkedOn.length ? 'checked by ' + x.checkedOn.join(', ') : 'nothing to check yet'].filter(Boolean).join(' · ')) + '</span>' +
        detailHtml(x) + '</span>' +
        '<span class="shrink-0 flex flex-col items-end gap-1"><span class="text-xs font-semibold px-2.5 py-1 rounded-full border ' + l[1] + '">' + l[0] + '</span>' +
        (x.details && x.details.length ? '<a href="/owners/person/' + esc(x.id) + '" class="text-[11px] text-brand-300 hover:text-brand-200">Full details &rarr;</a>' : '') + '</span></li>';
    }).join('');
    resultsEl.innerHTML = '<div class="mt-5 pt-5 border-t border-white/[.07]">' + head +
      (notes.length ? '<p class="text-xs text-surface-500 mt-2">' + notes.map(esc).join(' &middot; ') + '</p>' : '') +
      '<ul class="mt-3">' + rows + '</ul>' +
      '<div class="flex flex-wrap gap-2 mt-4">' + (s.inMarket ? '<a href="/owners?show=market" class="btn btn-secondary text-sm">See them in your list</a>' : '') +
      '<a href="https://www.emilytix.com/#pricing" target="_blank" rel="noopener" class="btn btn-primary text-sm">Watch my whole list every day</a></div></div>';
    resultsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function send(customers, after) {
    if (!customers.length) { msg.textContent = 'No customer names found. Each line needs a name (phone or email makes the match much stronger).'; return; }
    if (uploaded >= max) { msg.textContent = 'You’ve reached ' + max + ' customers. Press "Delete my customers" to try a different list.'; return; }
    checkBtn.disabled = true;
    var label = checkBtn.textContent;
    checkBtn.textContent = 'Checking...';
    msg.textContent = 'Checking ' + customers.length + ' customer' + (customers.length === 1 ? '' : 's') + ' against in-market car shoppers...';
    fetch('/demo/quick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ customers: customers }) })
      .then(function (r) { return r.json(); })
      .then(function (r) {
        checkBtn.textContent = label;
        if (!r.ok) { msg.textContent = r.error || 'Check failed.'; checkBtn.disabled = false; return; }
        uploaded = r.summary.checked;
        var cnt = $('demoCount'); if (cnt) cnt.textContent = uploaded;
        msg.textContent = r.trimmed ? 'Only the first ' + r.max + ' customers are used in the demo.' : '';
        if (after) after();
        showResults(r);
        render();
      })
      .catch(function (e) { checkBtn.textContent = label; checkBtn.disabled = false; msg.textContent = 'Check failed: ' + e.message; });
  }

  checkBtn.addEventListener('click', function () {
    send(pending(), function () { added = []; text.value = ''; });
  });
  $('qcClear').addEventListener('click', function () { added = []; text.value = ''; msg.textContent = ''; render(); });

  // Show the current results right away when there are customers already
  if (uploaded) fetch('/demo/quick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{"customers":[]}' })
    .then(function (r) { return r.json(); }).then(function (r) { if (r.ok && r.summary.checked) showResults(r); }).catch(function () {});

  // ------------------------------------------------------------ file upload (same parser, same instant check)

  function loadXlsx(cb) {
    if (window.XLSX) return cb();
    var sc = document.createElement('script');
    sc.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
    sc.onload = cb;
    sc.onerror = function () { msg.textContent = 'Could not read Excel files right now. Save it as CSV, or copy the rows and paste them in the box.'; };
    document.head.appendChild(sc);
  }
  function fromFile(rows, fileName) {
    var list = rowsToCustomers(rows);
    if (!list.length) {
      var heads = (rows[0] || []).filter(function (x) { return String(x).trim(); }).slice(0, 8).join(', ');
      msg.textContent = 'No customer names found in ' + fileName + '.' + (heads ? ' Columns found: ' + heads + '.' : '') + ' Rename the name column to "Name", or copy the rows and paste them in the box above.';
      return;
    }
    send(list);
  }
  var file = $('demoFile');
  if (file) file.addEventListener('change', function (ev) {
    var f = ev.target.files[0];
    if (!f) return;
    msg.textContent = 'Reading ' + f.name + '...';
    if (/\.xlsx?$/i.test(f.name)) {
      loadXlsx(function () {
        var rd = new FileReader();
        rd.onload = function () {
          var wb = window.XLSX.read(new Uint8Array(rd.result), { type: 'array' });
          var best = [];
          wb.SheetNames.forEach(function (n) {
            var rows = window.XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '' });
            if (!best.length && rowsToCustomers(rows).length) best = rows;
          });
          fromFile(best.length ? best : window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }), f.name);
        };
        rd.readAsArrayBuffer(f);
      });
    } else {
      var rd = new FileReader();
      rd.onload = function () { fromFile(parseCsv(String(rd.result)), f.name); };
      rd.readAsText(f);
    }
    ev.target.value = '';
  });

  // ------------------------------------------------------------ deep scan (refreshes contact details first, 1-3 min)

  var run = $('demoRun'), bar = $('demoBar'), fill = $('demoBarFill'), log = $('demoLog');
  function fmtEta(sec) { sec = Math.max(5, Math.round(sec)); return sec < 60 ? 'about ' + sec + ' sec left' : 'about ' + Math.ceil(sec / 60) + ' min left'; }
  function deep() {
    run.disabled = true; run.textContent = 'Scanning...'; bar.classList.remove('hidden');
    var t0 = Date.now(), firstLeft = null;
    (function loop() {
      fetch('/demo/sync-step', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{}' })
        .then(function (r) { return r.json(); })
        .then(function (r) {
          if (r.error) { log.textContent = r.error; run.disabled = false; run.textContent = 'Continue deep scan'; return; }
          var total = r.total || 1, left = r.enrichLeft || 0, done = total - left;
          if (firstLeft === null) firstLeft = left;
          fill.style.width = (r.done ? 100 : Math.max(5, Math.min(95, Math.round(90 * done / total)))) + '%';
          if (r.done) { log.textContent = 'Deep scan complete.'; setTimeout(function () { location.href = '/owners?done=1'; }, 900); return; }
          var processed = firstLeft - left, secs = (Date.now() - t0) / 1000;
          log.textContent = 'Finding missing contact details: ' + done + ' of ' + total + ' - ' + (processed > 0 ? fmtEta(left * secs / processed) : 'estimating time') + '.';
          loop();
        })
        .catch(function () { log.textContent = 'Connection lost. Press Continue deep scan.'; run.disabled = false; run.textContent = 'Continue deep scan'; });
    })();
  }
  if (run) run.addEventListener('click', deep);

  render();

  // exposed for tests
  window.__quickCheck = { parseText: parseText, parseCsv: parseCsv, rowsToCustomers: rowsToCustomers };
})();
