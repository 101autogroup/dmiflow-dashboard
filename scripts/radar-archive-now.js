#!/usr/bin/env node
/**
 * Save AudienceLab's current Radar audiences into the permanent archive right now,
 * without waiting for the 3am run. Only downloads and archives: no client sync,
 * no GHL changes, no emails. Today's customer matches come from this morning's run.
 *
 *   cd /opt/radar-worker && git pull && node scripts/radar-archive-now.js
 *
 * --rebuild: no download; compiles today's saved files again (after a matching fix).
 *            Only for the first archive day: matches of earlier days cannot be redone.
 *
 * Safe to run again the same day. Refuses while the daily run is not finished.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const User = require('../models/User');
const al = require('../services/audiencelabApi');
const owners = require('../services/owners');
const archive = require('../services/radarArchive');

(async () => {
  await connectDB();
  const col = mongoose.connection.collection('radar_worker');
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const run = await col.findOne({ _id: 'run:' + day });
  if (!run || run.phase !== 'done') throw new Error(`Today's daily run is not finished (${run ? run.phase : 'not started'}) - it archives by itself, nothing to do`);

  const accounts = await User.find({ 'owners.enabled': true, 'demo.isDemo': { $ne: true } });
  const auds = [...new Map(accounts.flatMap(u => owners.audienceList(u)).map(a => [a.id, a])).values()];
  const rebuild = process.argv.includes('--rebuild');
  if (rebuild) {
    const days = fs.readdirSync(path.join(archive.DIR, 'raw'));
    if (days.length !== 1 || days[0] !== day) throw new Error('--rebuild only works while today is the only archived day');
    archive.reset();
  } else for (const aud of auds) {
    for (let page = 1; ; page++) {
      const r = await al.audiencePage(aud.id, page);
      if (page === 1 && !r.records.length) throw new Error(`${aud.name}: AudienceLab returned no records - try again later`);
      archive.savePage(day, aud, page, r.records);
      if (!r.records.length || !r.totalPages || page >= r.totalPages) { console.log(`${aud.name}: ${r.total.toLocaleString()} records`); break; }
    }
  }
  const a = await archive.compile(day, accounts, run.startedAt);
  await col.updateOne({ _id: run._id }, { $set: { archive: a } });
  console.log(`\nDONE: ${a.shoppers.toLocaleString()} shoppers saved, ${a.matchedToday} customers matched. Open my.emilytix.com/admin/archive`);
  await mongoose.disconnect();
})().catch(e => { console.error('\nFAILED:', e.message); process.exit(1); });
