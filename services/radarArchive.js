/**
 * Permanent archive of the Buyer Radar downloads (radar worker server only).
 *
 *   <dir>/raw/<YYYY-MM-DD>/<audience id>/page-0001.json.gz   every page exactly as downloaded
 *   <dir>/radar.db                                           everything compiled into one SQLite database
 *
 * The files hold readable contact details: they stay on the server (root only)
 * and must never be committed to the repo or served publicly.
 *
 * Tables in radar.db
 *   shoppers        one row per person, latest details, first/last seen
 *   sightings       person + audience + day
 *   earlier_days    days a person was seen before the archive began (from the hashed history)
 *   matches         day + dealership + customer + the shopper record that matched
 *   client_matches  every customer match on file per dealership, including before the archive began
 *   downloads       what was downloaded each day
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const mk = require('./matchKeys');

const DIR = process.env.RADAR_ARCHIVE_DIR || '/var/lib/emilytix-radar';
const MIN_FREE_GB = Number(process.env.RADAR_ARCHIVE_MIN_FREE_GB) || 5;
// Accounts are named after their login; reports need the store
const DEALERSHIPS = { '6a7d112a65d89c42ee2488c4': 'New Car Superstore' };
const dealershipName = u => u.company || DEALERSHIPS[String(u._id)] || u.name || '';

const rawDir = (day, audId) => path.join(DIR, 'raw', day, ...(audId ? [String(audId).replace(/[^\w-]/g, '_')] : []));
const iso = d => (d ? new Date(d).toISOString() : null);

function freeGb() {
  const s = fs.statfsSync(DIR);
  return (s.bavail * s.bsize) / 1e9;
}

/** Save one downloaded page. Safe to repeat; page 1 starts the audience's day over. */
function savePage(day, aud, page, records) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  if (freeGb() < MIN_FREE_GB) throw new Error(`less than ${MIN_FREE_GB} GB free on the server - page not archived`);
  const dir = rawDir(day, aud.id);
  if (page === 1) {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const m of ['compiled', 'published']) fs.rmSync(path.join(rawDir(day), m), { force: true });
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'audience.json'), JSON.stringify({ id: aud.id, name: aud.name, topic: aud.topic, tier: aud.tier }), { mode: 0o600 });
  const file = path.join(dir, `page-${String(page).padStart(4, '0')}.json.gz`);
  fs.writeFileSync(file + '.tmp', zlib.gzipSync(JSON.stringify(records || [])), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function openDb() {
  const { DatabaseSync } = require('node:sqlite'); // Node 22.13+
  const file = path.join(DIR, 'radar.db');
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS audiences (id INTEGER PRIMARY KEY, audience_id TEXT UNIQUE, name TEXT, topic TEXT, tier TEXT);
    CREATE TABLE IF NOT EXISTS shoppers (id INTEGER PRIMARY KEY, key TEXT UNIQUE, first_name TEXT, last_name TEXT, email TEXT, phone TEXT,
      address TEXT, zip TEXT, first_seen TEXT, last_seen TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS sightings (day TEXT, audience INTEGER, shopper INTEGER, PRIMARY KEY (day, audience, shopper)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sightings_shopper ON sightings (shopper);
    CREATE TABLE IF NOT EXISTS earlier_days (shopper INTEGER, day TEXT, PRIMARY KEY (shopper, day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS matches (day TEXT, dealership TEXT, account_id TEXT, customer_id TEXT, customer TEXT, audience INTEGER,
      shopper INTEGER, matched_on TEXT, PRIMARY KEY (day, account_id, customer_id, audience, shopper)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS matches_shopper ON matches (shopper);
    CREATE TABLE IF NOT EXISTS client_matches (dealership TEXT, account_id TEXT, customer_id TEXT, customer TEXT, kind TEXT, sold_at TEXT,
      audience_id TEXT, topic TEXT, tier TEXT, matched_on TEXT, first_matched TEXT, last_matched TEXT, pushed_at TEXT,
      PRIMARY KEY (account_id, customer_id, audience_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS downloads (day TEXT, audience INTEGER, records INTEGER, PRIMARY KEY (day, audience)) WITHOUT ROWID;
  `);
  return db;
}

/** Stable id of a person: the provider's person id, else the strongest match key. */
function personKey(rec, keys) {
  for (const [k, v] of Object.entries(rec || {})) if (/^(uuid|upid|up_id)$/i.test(k) && v) return 'u:' + v;
  return [...keys].sort((a, b) => mk.keyRank(a) - mk.keyRank(b))[0] || '';
}

/** customer key -> matched customers, for the customers matched in this run */
async function matchedCustomers(accounts, since) {
  const Owner = require('../models/Owner');
  const byKey = new Map();
  for (const u of accounts) {
    const list = await Owner.find({ accountId: u._id, signals: { $elemMatch: { type: 'in_market', active: true, lastAt: { $gte: since } } } })
      .select('firstName lastName matchKeys signals').lean();
    for (const o of list) {
      const auds = new Set(o.signals.filter(s => s.type === 'in_market' && s.active && new Date(s.lastAt) >= since).map(s => s.source));
      const c = { id: String(o._id), name: [o.firstName, o.lastName].filter(Boolean).join(' '), account: String(u._id), dealership: dealershipName(u), auds };
      for (const k of o.matchKeys || []) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(c); }
    }
  }
  return byKey;
}

async function compileDay(db, day, customers) {
  const { RadarKey, hashKey } = require('./demoCache');
  const q = {
    aud: db.prepare('INSERT INTO audiences (audience_id,name,topic,tier) VALUES (?,?,?,?) ON CONFLICT(audience_id) DO UPDATE SET name=excluded.name, topic=excluded.topic, tier=excluded.tier RETURNING id'),
    find: db.prepare('SELECT id FROM shoppers WHERE key=?'),
    // an older day compiled late never overwrites newer details
    up: db.prepare(`INSERT INTO shoppers (key,first_name,last_name,email,phone,address,zip,first_seen,last_seen,data) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        first_name=CASE WHEN excluded.last_seen>=last_seen THEN excluded.first_name ELSE first_name END,
        last_name=CASE WHEN excluded.last_seen>=last_seen THEN excluded.last_name ELSE last_name END,
        email=CASE WHEN excluded.last_seen>=last_seen THEN excluded.email ELSE email END,
        phone=CASE WHEN excluded.last_seen>=last_seen THEN excluded.phone ELSE phone END,
        address=CASE WHEN excluded.last_seen>=last_seen THEN excluded.address ELSE address END,
        zip=CASE WHEN excluded.last_seen>=last_seen THEN excluded.zip ELSE zip END,
        data=CASE WHEN excluded.last_seen>=last_seen THEN excluded.data ELSE data END,
        first_seen=min(first_seen,excluded.first_seen), last_seen=max(last_seen,excluded.last_seen)
      RETURNING id`),
    see: db.prepare('INSERT OR IGNORE INTO sightings VALUES (?,?,?)'),
    early: db.prepare('INSERT OR IGNORE INTO earlier_days VALUES (?,?)'),
    first: db.prepare('UPDATE shoppers SET first_seen=min(first_seen,?) WHERE id=?'),
    match: db.prepare('INSERT OR IGNORE INTO matches VALUES (?,?,?,?,?,?,?,?)'),
    dl: db.prepare('INSERT OR REPLACE INTO downloads VALUES (?,?,?)')
  };
  for (const t of ['sightings', 'matches', 'downloads']) db.prepare(`DELETE FROM ${t} WHERE day=?`).run(day);
  let records = 0;
  for (const name of fs.readdirSync(rawDir(day))) {
    const dir = path.join(rawDir(day), name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const aud = JSON.parse(fs.readFileSync(path.join(dir, 'audience.json'), 'utf8'));
    const audRow = q.aud.get(aud.id, aud.name || '', aud.topic || '', aud.tier || '').id;
    let n = 0;
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json.gz')).sort()) {
      const page = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))));
      const fresh = new Map(); // hashed key -> shopper id, for people new to the archive
      db.exec('BEGIN');
      try {
        for (const rec of page) {
          n++;
          const parts = mk.partsFromRecord(rec);
          const keys = mk.buildKeys(parts);
          const key = personKey(rec, keys);
          if (!key) continue; // still kept in the raw file
          const known = q.find.get(key);
          const a = parts.addresses[0] || {};
          const id = q.up.get(key, parts.firstName, parts.lastName, parts.emails[0] || '', parts.phones[0] || '', a.street || '',
            mk.zip5(parts.zips[0] || a.zip), day, day, JSON.stringify(rec)).id;
          q.see.run(day, audRow, id);
          // email and phone only: a name or address can belong to someone else in the household
          if (!known) for (const k of keys) if (mk.keyRank(k) <= 1) fresh.set(hashKey(k), id);
          const best = new Map();
          for (const k of keys) for (const c of customers.get(k) || []) {
            if (!c.auds.has('aud:' + aud.id)) continue;
            const b = best.get(c.id);
            if (!b || mk.keyRank(k) < mk.keyRank(b.k)) best.set(c.id, { c, k });
          }
          for (const { c, k } of best.values()) q.match.run(day, c.dealership, c.account, c.id, c.name, audRow, id, mk.describeKey(k));
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }

      const hashes = [...fresh.keys()];
      for (let i = 0; i < hashes.length; i += 2000) {
        const docs = await RadarKey.find({ _id: { $in: hashes.slice(i, i + 2000) } }).select('_id ds').lean();
        db.exec('BEGIN');
        for (const d of docs) for (const x of d.ds || []) if (x < day) { const id = fresh.get(d._id); q.early.run(id, x); q.first.run(x, id); }
        db.exec('COMMIT');
      }
    }
    q.dl.run(day, audRow, n);
    records += n;
  }
  return records;
}

/** Every match on file per dealership, so matches from before the archive are kept too. */
async function saveClientMatches(db, accounts) {
  const Owner = require('../models/Owner');
  const up = db.prepare(`INSERT INTO client_matches VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(account_id,customer_id,audience_id) DO UPDATE SET dealership=excluded.dealership, customer=excluded.customer, kind=excluded.kind,
      sold_at=excluded.sold_at, matched_on=excluded.matched_on, last_matched=excluded.last_matched, pushed_at=excluded.pushed_at`);
  for (const u of accounts) {
    const list = await Owner.find({ accountId: u._id, 'signals.type': 'in_market' }).select('firstName lastName kind soldAt signals ghlPushedAt').lean();
    db.exec('BEGIN');
    for (const o of list) for (const s of o.signals) {
      if (s.type !== 'in_market') continue;
      up.run(dealershipName(u), String(u._id), String(o._id), [o.firstName, o.lastName].filter(Boolean).join(' '), o.kind || 'sold', iso(o.soldAt),
        String(s.source).replace(/^aud:/, ''), s.topic || '', s.tier || '', s.matchedOn || '', iso(s.firstAt), iso(s.lastAt), iso(o.ghlPushedAt));
    }
    db.exec('COMMIT');
  }
}

/** Copy everyone seen on `day` to MongoDB for the admin archive page. */
async function publishDay(db, day) {
  const store = require('./archiveStore');
  await store.ensureIndexes();
  const auds = new Map(db.prepare('SELECT * FROM audiences').all().map(a => [a.id, a]));
  const days = db.prepare('SELECT count(*) c FROM (SELECT day FROM sightings WHERE shopper=? UNION SELECT day FROM earlier_days WHERE shopper=?)');
  const seenIn = db.prepare('SELECT DISTINCT audience FROM sightings WHERE shopper=?');
  const matched = db.prepare('SELECT DISTINCT dealership, account_id, customer_id, customer, matched_on FROM matches WHERE shopper=?');
  const history = db.prepare(`SELECT day, group_concat(audience) auds FROM sightings WHERE shopper=? GROUP BY day
    UNION ALL SELECT day, '' FROM earlier_days WHERE shopper=? AND day NOT IN (SELECT day FROM sightings WHERE shopper=?) ORDER BY day DESC`);
  let batch = [], full = [];
  for (const s of db.prepare('SELECT * FROM shoppers WHERE id IN (SELECT shopper FROM sightings WHERE day=?)').iterate(day)) {
    const list = seenIn.all(s.id).map(x => auds.get(x.audience)).filter(Boolean);
    const place = {};
    const data = JSON.parse(s.data);
    for (const [k, v] of Object.entries(data)) {
      const m = k.match(/^(personal_)?(city|state)$/i);
      if (m && v && (m[1] || !place[m[2].toLowerCase()])) place[m[2].toLowerCase()] = String(v);
    }
    const customers = new Map();
    for (const m of matched.all(s.id)) if (!customers.has(m.customer_id)) customers.set(m.customer_id, m);
    full.push({ _id: s.key, data, days: history.all(s.id, s.id, s.id).map(r => ({ d: r.day, t: r.auds ? r.auds.split(',').map(x => { const a = auds.get(Number(x)); return a ? a.topic || a.name : ''; }).filter(Boolean) : [] })) });
    batch.push({
      _id: s.key, fn: s.first_name, ln: s.last_name, em: s.email, ph: s.phone, ad: s.address, ci: place.city || '', st: place.state || '', z: s.zip,
      f: s.first_seen, l: s.last_seen, n: days.get(s.id, s.id).c,
      t: [...new Set(list.map(a => a.topic || a.name))], hi: list.some(a => a.tier !== 'medium'),
      d: [...new Set([...customers.values()].map(m => m.dealership))],
      c: [...customers.values()].map(m => ({ id: m.customer_id, ac: m.account_id, n: m.customer, on: m.matched_on }))
    });
    if (batch.length === 1000) { await store.save(batch); await store.saveDetails(full); batch = []; full = []; }
  }
  await store.save(batch);
  await store.saveDetails(full);
}

function dirBytes(d) {
  let n = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    n += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return n;
}

/**
 * Compile today, plus any earlier complete day that failed to compile.
 * `since`: start of today's download (today's matches are at or after it).
 */
async function compile(day, accounts, since) {
  const db = openDb();
  try {
    const none = new Map();
    for (const d of fs.readdirSync(path.join(DIR, 'raw')).sort()) {
      const mark = path.join(rawDir(d), 'compiled');
      if (d > day) continue;
      if (!fs.existsSync(mark)) {
        await compileDay(db, d, d === day ? await matchedCustomers(accounts, new Date(since)) : none);
        fs.writeFileSync(mark, new Date().toISOString());
      }
      const pub = path.join(rawDir(d), 'published');
      if (!fs.existsSync(pub)) { await publishDay(db, d); fs.writeFileSync(pub, new Date().toISOString()); }
    }
    await saveClientMatches(db, accounts);
    const one = sql => Object.values(db.prepare(sql).get())[0];
    return {
      days: one('SELECT count(DISTINCT day) FROM downloads'), since: one('SELECT min(day) FROM downloads'),
      shoppers: one('SELECT count(*) FROM shoppers'), clientMatches: one('SELECT count(DISTINCT customer_id) FROM client_matches'),
      matchedToday: Object.values(db.prepare('SELECT count(DISTINCT customer_id) FROM matches WHERE day=?').get(day))[0],
      rawMb: Math.round(dirBytes(path.join(DIR, 'raw')) / 1e6), dbMb: Math.round(fs.statSync(path.join(DIR, 'radar.db')).size / 1e6),
      freeGb: Math.round(freeGb()), at: new Date()
    };
  } finally { db.close(); }
}

/** Have the next compile() copy a day to the dashboard again. */
const republish = day => fs.rmSync(path.join(rawDir(day), 'published'), { force: true });

module.exports = { republish, savePage, compile, DIR };
