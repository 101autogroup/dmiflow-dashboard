#!/usr/bin/env node
/** Run the Buyer Radar outcome log once for every client account (normally step 4 of radar-worker). */
require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const User = require('../models/User');
const outcomes = require('../services/outcomes');

(async () => {
  await connectDB();
  const accounts = await User.find({ 'owners.enabled': true, 'demo.isDemo': { $ne: true } });
  for (const u of accounts) {
    const s = await outcomes.track(u);
    console.log(u.name, JSON.stringify(s));
    console.log(u.name, 'funnel', JSON.stringify(await outcomes.funnel(u._id)));
  }
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
