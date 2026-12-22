#!/usr/bin/env node
/**
 * Buyer Radar daily worker (runs on a server, not Vercel - no time limit).
 *
 *   1. DOWNLOAD  every client audience from AudienceLab into the
 *                shopper history (demo_radar_keys, kept permanently) and the
 *                raw archive (services/radarArchive.js). Resumable, retried.
 *   2. CHECK     today's download is complete and not suspiciously small,
 *                and AudienceLab actually refreshed it (not the same data as
 *                the last run). Unchanged data: wait and download again next
 *                hour; still unchanged on the last run of the day (9am): sync
 *                anyway and report the run as NOT ok so the watchdog emails.
 *   3. UPDATE    only then: each client account runs its normal sync
 *                (GHL import, contacts, enrichment, push), matching against
 *                the saved history instead of paging AudienceLab again.
 *
 * Status of every run is kept in the radar_worker collection; the dashboard
 * exposes it at /owners/worker-status for the watchdog.
 *
 * Usage:  node scripts/radar-worker.js            (normal daily run)
 *         node scripts/radar-worker.js --force    (run again even if done today)
 */
require('dotenv').config();
const os = require('os');
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const User = require('../models/User');
const al = require('../services/audiencelabApi');
const owners = require('../services/owners');
const demoCache = require('../services/demoCache');
const archive = require('../services/radarArchive');

const FORCE = process.argv.includes('--force');
const MIN_RATIO = Number(process.env.RADAR_MIN_RATIO) || 0.2; // today vs recent average: below this = broken download
const LOCK_HOURS = 6;
const LAST_HOUR = Number(process.env.RADAR_LAST_HOUR) || 9; // last hourly timer run (Pacific)
const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const hourPT = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false })) % 24;
const log = (...a) => console.log(new Date().toISOString(), ...a);

let col;
const getStatus = id => col.findOne({ _id: id });
const setStatus = (id, set) => col.updateOne({ _id: id }, { $set: { ...set, updatedAt: new Date() } }, { upsert: true });

/** AudienceLab page with patient retries (the client already retries 3x quickly). */
async function pageWithRetry(audId, page) {
  for (let attempt = 1; ; attempt++) {
    try { return await al.audiencePage(audId, page); }
    catch (e) {
      if (attempt >= 6) throw e;
      log(`  page ${page} failed (${e.message.slice(0, 120)}), retry ${attempt}/5 in ${30 * attempt}s`);
      await sleep(30000 * attempt);
    }
  }
}

/** Retry any step through database or network blips (e.g. an Atlas upgrade or failover), up to ~30 min. */
async function steady(label, fn) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (attempt >= 12) throw e;
      const wait = Math.min(300000, 15000 * attempt);
      log(`  ${label} failed (${String(e.message).slice(0, 120)}), retry ${attempt}/11 in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

async function acquireLock() {
  const now = new Date();
  const r = await col.findOneAndUpdate(
    { _id: 'lock', $or: [{ until: { $lt: now } }, { until: { $exists: false } }] },
    { $set: { until: new Date(now.getTime() + LOCK_HOURS * 3600000), host: os.hostname(), pid: process.pid, at: now } },
    { upsert: false, returnDocument: 'after' }
  ).catch(() => null);
  if (r && (r.value || r._id)) return true;
  const cur = await col.findOne({ _id: 'lock' });
  if (cur && cur.host === os.hostname() && cur.pid !== process.pid) {
    let alive = true;
    try { process.kill(cur.pid, 0); } catch (_) { alive = false; }
    if (!alive) {
      await col.updateOne({ _id: 'lock' }, { $set: { until: new Date(now.getTime() + LOCK_HOURS * 3600000), pid: process.pid, at: now } });
      log(`Took over a stale lock from pid ${cur.pid}`);
      return true;
    }
  }
  // first run ever: create the lock doc
  try { await col.insertOne({ _id: 'lock', until: new Date(now.getTime() + LOCK_HOURS * 3600000), host: os.hostname(), pid: process.pid, at: now }); return true; }
  catch (_) { return false; }
}
const releaseLock = () => col.updateOne({ _id: 'lock' }, { $set: { until: new Date(0) } });

async function main() {
  await connectDB();
  col = mongoose.connection.collection('radar_worker');
  const day = today();
  const runId = 'run:' + day;

  if (!(await acquireLock())) { log('Another worker run is in progress - exiting'); return; }
  try {
    let st = (await getStatus(runId)) || {};
    if (st.phase === 'done' && !FORCE) { log(`Already done for ${day}`); return; }
    if (FORCE) { await col.deleteOne({ _id: runId }); st = {}; log('--force: starting today over'); }

    // ---------------------------------------------------------------- audiences
    const accounts = await User.find({ 'owners.enabled': true, 'demo.isDemo': { $ne: true } });
    for (const u of accounts) { try { await owners.autoConfigureRadar(u); } catch (e) { log('radar setup', u.name, e.message); } }
    const audMap = new Map();
    for (const u of accounts) for (const a of owners.audienceList(u)) if (!audMap.has(a.id)) audMap.set(a.id, a);
    const auds = [...audMap.values()];
    if (!auds.length) { log('No client audiences configured'); await setStatus(runId, { day, phase: 'done', note: 'no audiences' }); return; }

    const startedAt = st.startedAt || new Date();
    await setStatus(runId, { day, phase: 'download', startedAt, host: os.hostname() });
    log(`Download: ${auds.length} audiences for ${accounts.length} client account(s)`);

    // ---------------------------------------------------------------- 1. download
    const prog = st.download || {};
    let archiveError = st.archiveError || '';
    for (const aud of auds) {
      const p = prog[aud.id] || { page: 0, total: 0, totalPages: 0, done: false, newKeys: 0 };
      if (p.done) continue;
      log(`  ${aud.name || aud.id}: from page ${p.page + 1}`);
      while (!p.done) {
        const page = p.page + 1;
        const r = await pageWithRetry(aud.id, page);
        p.total = r.total || 0;
        p.totalPages = r.totalPages || 0;
        const last = !r.records || !r.records.length || !r.totalPages || page >= r.totalPages;
        const saved = await steady('save page ' + page, () => demoCache.storeRecords(r.records, aud, { total: p.total, done: last }));
        // An archive problem never stops the client update; it is reported at the end
        try { archive.savePage(day, aud, page, r.records); }
        catch (e) { archiveError = 'page not archived: ' + e.message; log('  ARCHIVE', aud.name, 'page', page, e.message); }
        p.newKeys = (p.newKeys || 0) + ((saved && saved.newKeys) || 0);
        p.page = page;
        p.done = last;
        prog[aud.id] = { ...p, name: aud.name };
        await steady('save progress', () => setStatus(runId, { download: prog }));
        if (page % 10 === 0 || last) log(`    page ${page}/${p.totalPages} (${p.total.toLocaleString()} records)`);
      }
    }

    // ---------------------------------------------------------------- 2. check
    // AudienceLab sizes swing day to day (Dec 8: all ~65% smaller with unchanged
    // settings), so only stop on an audience that is empty or nearly empty
    // compared with its average over the last 7 good runs
    const prevRuns = await col.find({ _id: { $regex: '^run:' }, phase: 'done', day: { $lt: day }, download: { $exists: true } }).sort({ day: -1 }).limit(7).toArray();
    const totals = {};
    const problems = [];
    const retry = []; // audiences to download again on the next hourly run
    for (const aud of auds) {
      const t = (prog[aud.id] && prog[aud.id].total) || 0;
      totals[aud.id] = t;
      const past = prevRuns.map(r => r.download && r.download[aud.id] && r.download[aud.id].total).filter(Boolean);
      const before = past.length ? Math.round(past.reduce((a, b) => a + b, 0) / past.length) : 0;
      if (!t) { problems.push(`${aud.name}: 0 records`); retry.push(aud.id); }
      else if (before && t < before * MIN_RATIO) { problems.push(`${aud.name}: ${t} records vs ${before} recent average`); retry.push(aud.id); }
    }
    if (problems.length) {
      // AudienceLab may still be rebuilding these audiences: forget their pages so the
      // next hourly run (until 9am) downloads them again instead of re-checking the same data
      for (const id of retry) delete prog[id];
      await setStatus(runId, { phase: 'failed', download: prog, error: 'Download check failed (will re-download next hour): ' + problems.join('; '), failedChecks: (st.failedChecks || 0) + 1 });
      log('STOPPED - download check failed, clients NOT updated, will retry:', problems.join('; '));
      process.exitCode = 2;
      return;
    }
    // ---------------------------------------------------------------- 2b. fresh data?
    // Same size for every audience as the last good run AND no shopper we have
    // never seen = AudienceLab has not refreshed yet (Dec 9: the 3am run re-read
    // Dec 8's data and found nothing; New/Trade-in refreshed ~7am).
    let stale = '';
    const last = prevRuns[0];
    if (last && last.download) {
      const same = auds.every(a => last.download[a.id] && last.download[a.id].total === totals[a.id]);
      const newKeys = auds.reduce((n, a) => n + ((prog[a.id] && prog[a.id].newKeys) || 0), 0);
      if (same && !newKeys) stale = `AudienceLab data unchanged since the ${last.day} run (same audience sizes, 0 new shoppers)`;
    }
    if (stale && !FORCE && hourPT() < LAST_HOUR) {
      for (const a of auds) delete prog[a.id]; // download again next hour
      await setStatus(runId, { phase: 'waiting', download: prog, error: stale + ' - waiting for AudienceLab, will download again next hour', staleChecks: (st.staleChecks || 0) + 1 });
      log('WAITING -', stale, '- clients NOT updated, will download again next hour');
      return;
    }
    if (stale) log('STALE -', stale, '- last try today, syncing anyway and reporting not ok');
    await setStatus(runId, { archiveError, phase: 'update', downloadedAt: new Date(), totals, stale, error: '' });
    log('Download OK. Updating clients');

    // ---------------------------------------------------------------- 3. update clients
    const results = st.results || {};
    for (const u of accounts) {
      if (results[u._id] && results[u._id].done) continue;
      log(`  ${u.name}: sync`);
      let r = { done: false };
      while (!r.done) r = await steady(u.name + ' sync step', () => owners.runStep(u, Date.now() + 10 * 60000, { historySince: startedAt, totals }));
      results[u._id] = { name: u.name, done: true, error: r.error || '', summary: (r.message || '').slice(-300), at: new Date() };
      await setStatus(runId, { results });
      log(`  ${u.name}: ${r.error ? 'ERROR ' + r.error : 'done'} - ${(r.message || '').slice(-200)}`);
    }
    // ---------------------------------------------------------------- 4. outcome log
    const outcomes = require('../services/outcomes');
    const outStats = st.outcomes || {};
    for (const u of accounts) {
      if (outStats[u._id]) continue;
      try {
        const fresh = await User.findById(u._id);
        const o = await steady(u.name + ' outcomes', () => outcomes.track(fresh));
        outStats[u._id] = { name: u.name, ...o };
        log(`  ${u.name} outcomes: ${JSON.stringify(o)}`);
      } catch (e) {
        outStats[u._id] = { name: u.name, error: e.message.slice(0, 200) };
        log(`  ${u.name} outcomes ERROR: ${e.message}`);
      }
      await setStatus(runId, { outcomes: outStats });
    }

    // ---------------------------------------------------------------- 5. permanent archive
    try {
      const a = await archive.compile(day, accounts, startedAt);
      await setStatus(runId, { archive: a });
      log('Archive:', JSON.stringify(a));
    } catch (e) { archiveError = 'compile failed: ' + e.message.slice(0, 200); log('ARCHIVE', e.stack || e.message); }

    const errors = Object.values(results).filter(x => x.error);
    const runSt = (await getStatus(runId)) || {};
    const errList = errors.map(e => `${e.name}: ${e.error}`);
    if (runSt.stale) errList.push(runSt.stale + ' - no new Radar data today');
    if (archiveError) errList.push('Archive: ' + archiveError);
    await setStatus(runId, { phase: 'done', finishedAt: new Date(), errors: errList });
    log('Finished');
  } catch (e) {
    log('Worker error:', e.stack || e.message);
    await setStatus(runId, { lastError: e.message.slice(0, 500), lastErrorAt: new Date() });
    process.exitCode = 1;
  } finally {
    await releaseLock().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }
}

main();
