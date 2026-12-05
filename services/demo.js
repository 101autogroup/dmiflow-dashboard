/**
 * Self-serve Buyer Radar demo.
 *
 * A dealer signs up at /demo and gets an account right away:
 *   - a locked sample batch (fictional customers with preset signals) they can
 *     look at but not delete
 *   - up to MAX_UPLOAD of their own sold customers, matched by the normal
 *     Buyer Radar run (services/owners.js) against DEMO_AUDIENCE_ID
 *   - no export, no CRM push, refreshed contact details hidden
 *
 * Uploaded customers are deleted when the dealer logs out, when they press
 * "Delete my customers", and with the whole account when the demo expires.
 */
const User = require('../models/User');
const Owner = require('../models/Owner');
const { ownerKeys } = require('./owners');

const DAY = 86400000;
const DEMO_DAYS = Number(process.env.DEMO_DAYS) || 7;
const MAX_UPLOAD = 100;
const MAX_PER_IP_PER_DAY = 3;
const RESULTS_WEBHOOK = process.env.DEMO_RESULTS_WEBHOOK || 'https://hook.us2.make.com/avliopuyn2964os2r5r7a76qna3z5ml1';
const APP_URL = process.env.PUBLIC_BASE_URL || 'https://my.emilytix.com';
const LEAD_WEBHOOK = process.env.DEMO_LEAD_WEBHOOK || 'https://hook.us2.make.com/njfqxfy4o7p53w1eqg6524hzai8h3f1p';

// Free and personal mailboxes: a demo needs a dealership email
const FREE_DOMAINS = new Set(('gmail.com googlemail.com yahoo.com ymail.com rocketmail.com hotmail.com outlook.com live.com msn.com ' +
  'aol.com icloud.com me.com mac.com proton.me protonmail.com gmx.com gmx.net mail.com zoho.com yandex.com yandex.ru ' +
  'hey.com fastmail.com tutanota.com att.net sbcglobal.net comcast.net verizon.net cox.net charter.net earthlink.net ' +
  'mailinator.com guerrillamail.com 10minutemail.com tempmail.com temp-mail.org sharklasers.com yopmail.com trashmail.com').split(' '));

function isWorkEmail(email) {
  const m = String(email || '').toLowerCase().trim().match(/^[^@\s]+@([^@\s]+\.[a-z]{2,})$/);
  return !!m && !FREE_DOMAINS.has(m[1]);
}

function isDemo(user) { return !!(user && user.demo && user.demo.isDemo); }

// ---------------------------------------------------------------- sample batch

const daysAgo = n => new Date(Date.now() - n * DAY);

// Fictional customers. Emails use example.com and phones the 555-01xx range, and
// no ZIP or address is stored, so they can never match a real person.
const SAMPLES = [
  ['Maria', 'Gonzalez', '2022 Toyota RAV4 XLE', 1100, 'hot', 3, 'Lease ends in 2 months'],
  ['David', 'Kim', '2021 Toyota Highlander', 1300, 'site', 2, ''],
  ['James', 'Ruiz', '2020 Toyota Tacoma TRD', 1600, 'market', 5, ''],
  ['Sarah', 'Mitchell', '2023 Toyota Camry SE', 420, 'market', 1, ''],
  ['Robert', 'Chen', '2019 Toyota 4Runner', 1900, 'hot', 8, 'Spouse also shopping'],
  ['Linda', 'Patel', '2022 Toyota Corolla Cross', 900, 'site', 4, ''],
  ['Michael', 'Brooks', '2021 Toyota Tundra', 1250, 'market', 11, ''],
  ['Angela', 'Torres', '2020 Toyota Sienna', 1500, 'past', 60, ''],
  ['Kevin', 'Nguyen', '2023 Toyota RAV4 Hybrid', 300, 'quiet', 0, ''],
  ['Jennifer', 'Lopez', '2022 Toyota Camry', 700, 'quiet', 0, ''],
  ['Brian', 'Walker', '2021 Toyota Corolla', 1150, 'quiet', 0, ''],
  ['Patricia', 'Reyes', '2020 Toyota Prius', 1700, 'quiet', 0, ''],
  ['Daniel', 'Foster', '2022 Toyota Tacoma', 800, 'quiet', 0, ''],
  ['Michelle', 'Hayes', '2023 Toyota bZ4X', 250, 'quiet', 0, ''],
  ['Steven', 'Ortiz', '2019 Toyota Highlander', 2000, 'quiet', 0, ''],
  ['Karen', 'Murphy', '2021 Toyota Venza', 1050, 'quiet', 0, ''],
  ['Thomas', 'Bennett', '2022 Toyota GR86', 650, 'quiet', 0, ''],
  ['Nancy', 'Rivera', '2020 Toyota Avalon', 1400, 'quiet', 0, ''],
  ['Jason', 'Price', '2021 Toyota Sequoia', 1200, 'quiet', 0, ''],
  ['Lisa', 'Ward', '2023 Toyota Grand Highlander', 200, 'quiet', 0, '']
];

const SAMPLE_PAGES = ['/new-inventory/toyota-rav4', '/used-vehicles', '/new-inventory/toyota-highlander', '/specials/lease-offers', '/new-inventory/toyota-tundra', '/value-your-trade'];

function sampleDoc(user, s, i) {
  const [firstName, lastName, deal, soldDaysAgo, kind, activeDaysAgo, notes] = s;
  const signals = [];
  if (kind === 'hot' || kind === 'market') {
    signals.push({ type: 'in_market', source: 'sample', firstAt: daysAgo(activeDaysAgo + 6), lastAt: daysAgo(0), active: true, matchedOn: 'email' });
  }
  if (kind === 'hot' || kind === 'site') {
    signals.push({ type: 'website', source: 'sample:web', firstAt: daysAgo(activeDaysAgo + 2), lastAt: daysAgo(activeDaysAgo), active: true, visits: 2 + (i % 4), lastPage: SAMPLE_PAGES[i % SAMPLE_PAGES.length], matchedOn: 'email' });
  }
  if (kind === 'past') {
    signals.push({ type: 'in_market', source: 'sample', firstAt: daysAgo(activeDaysAgo + 20), lastAt: daysAgo(activeDaysAgo), active: false, matchedOn: 'phone' });
  }
  const doc = {
    accountId: user._id, source: 'sample', sample: true, externalId: 'sample:' + (i + 1),
    firstName, lastName,
    email: `${firstName}.${lastName}@example.com`.toLowerCase(),
    phone: '(805) 555-01' + String(i).padStart(2, '0'),
    deal, stage: 'Sample customer', status: 'won', soldAt: daysAgo(soldDaysAgo), notes,
    // never enriched: samples cost nothing and stay fictional
    enrichStatus: 'found', enrichedAt: new Date(),
    signals
  };
  const firsts = signals.map(x => new Date(x.firstAt).getTime());
  const lasts = signals.map(x => new Date(x.lastAt).getTime());
  doc.reactivatedAt = firsts.length ? new Date(Math.min(...firsts)) : null;
  doc.lastActiveAt = lasts.length ? new Date(Math.max(...lasts)) : null;
  doc.inMarketNow = signals.some(x => x.type === 'in_market' && x.active);
  doc.onWebsite30d = signals.some(x => x.type === 'website' && Date.now() - new Date(x.lastAt) < 30 * DAY);
  doc.matchKeys = ownerKeys(doc);
  return doc;
}

async function seedSamples(user) {
  await Owner.deleteMany({ accountId: user._id, sample: true });
  await Owner.insertMany(SAMPLES.map((s, i) => sampleDoc(user, s, i)));
}

// ---------------------------------------------------------------- lifecycle

async function notifyTeam(user, extra) {
  try {
    await fetch(LEAD_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: user.name, shop: user.demo.dealership || user.company || '', phone: user.demo.phone || '', email: user.email,
        notes: ['Instant Buyer Radar demo started (my.emilytix.com/demo)', extra].filter(Boolean).join(' | '),
        industry: user.demo.dealershipType || '', call_volume: '', time: new Date().toISOString(), type: 'radar_demo'
      }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (e) {
    console.error('Demo lead webhook failed:', e.message);
  }
}

/** Create a demo account. Returns { user } or { error }. */
async function createDemo({ name, email, password, dealership, dealershipType, phone, ip }) {
  email = String(email || '').toLowerCase().trim();
  name = String(name || '').trim();
  dealership = String(dealership || '').trim();
  phone = String(phone || '').trim();
  // No lead, no demo: name, store and a callable phone are required
  if (!name || !email || !dealership || !password || !phone) return { error: 'Please fill in every field.' };
  if (name.replace(/[^a-z]/gi, '').length < 2) return { error: 'Please enter your name.' };
  if (dealership.replace(/[^a-z0-9]/gi, '').length < 2) return { error: 'Please enter your dealership name.' };
  const digits = phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits.length !== 10 || /^(\d)\1{9}$/.test(digits) || /^[01]/.test(digits)) return { error: 'Please enter a valid 10-digit phone number.' };
  phone = '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6);
  if (!isWorkEmail(email)) return { error: 'Please use your dealership email address (not Gmail, Yahoo, Outlook or similar).' };
  if (String(password).length < 8) return { error: 'Password must be at least 8 characters.' };
  if (await User.exists({ email })) return { error: 'That email already has an account. Sign in instead, or email sales@emilytix.com.' };
  if (ip && await User.countDocuments({ 'demo.signupIp': ip, createdAt: { $gte: new Date(Date.now() - DAY) } }) >= MAX_PER_IP_PER_DAY) {
    return { error: 'Too many demo accounts from this connection today. Email sales@emilytix.com and we will set you up.' };
  }

  const user = new User({
    name, email, passwordHash: String(password), role: 'user', company: dealership,
    provisionedBy: 'demo',
    owners: {
      enabled: true,
      // matched against the shared daily cache (services/demoCache.js), not paged per account
      audienceId: '',
      audienceName: '',
      ghlPush: false
    },
    demo: {
      isDemo: true,
      expiresAt: new Date(Date.now() + DEMO_DAYS * DAY),
      signupIp: ip || '',
      dealership,
      dealershipType: String(dealershipType || '').trim(),
      phone
    }
  });
  await user.save();
  await seedSamples(user);
  await notifyTeam(user);
  return { user };
}

// ---------------------------------------------------------------- scan results

function resultsEmail(user, r) {
  const esc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const first = esc(String(user.name || '').split(' ')[0] || 'there');
  const pct = r.checked ? Math.round(100 * r.inMarket / r.checked) : 0;
  const link = APP_URL + '/owners?show=market';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;background:#0A0D12;padding:32px 16px">
  <div style="max-width:560px;margin:0 auto;background:#141A23;border:1px solid #2A3340;border-radius:16px;padding:32px;color:#EEF2F7">
    <p style="margin:0 0 6px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#FF8A2B;font-weight:bold">Buyer Radar results</p>
    <h1 style="margin:0 0 16px;font-size:26px;line-height:1.25">${r.inMarket} of your ${r.checked} customers are shopping for a car right now.</h1>
    <p style="margin:0 0 20px;color:#909DAD;font-size:15px;line-height:1.6">Hi ${first}, we finished checking the sold customers you uploaded for ${esc(user.demo.dealership)}. ${r.inMarket ? `That's ${pct}% of your list showing in-market signals today. Every one of them already knows your store.` : 'None of them are showing in-market signals today. Buyer Radar checks every day, so this changes as customers start shopping.'}</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 24px"><tr>
      <td style="background:#0E131A;border-radius:12px;padding:16px;text-align:center"><div style="font-size:30px;font-weight:bold;color:#2FE08A">${r.inMarket}</div><div style="font-size:12px;color:#909DAD">shopping now</div></td>
      <td style="width:12px"></td>
      <td style="background:#0E131A;border-radius:12px;padding:16px;text-align:center"><div style="font-size:30px;font-weight:bold">${r.checked}</div><div style="font-size:12px;color:#909DAD">customers checked</div></td>
    </tr></table>
    <a href="${link}" style="display:inline-block;background:#FF8A2B;color:#1a0d02;text-decoration:none;font-weight:bold;padding:14px 22px;border-radius:10px">See who's shopping</a>
    <p style="margin:24px 0 0;color:#586675;font-size:12px;line-height:1.6">Your demo ends ${esc(new Date(user.demo.expiresAt).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' }))}, and your uploaded customers are deleted when you log out. Buyer Radar is $1,295/mo, month-to-month: <a href="https://www.emilytix.com/#pricing" style="color:#FFB16A">see plans</a> or reply to this email.</p>
  </div></div>`;
  const text = `${r.inMarket} of your ${r.checked} customers are shopping for a car right now.\n\nSee who: ${link}\n\nBuyer Radar is $1,295/mo, month-to-month: https://www.emilytix.com/#pricing`;
  return { subject: `${r.inMarket} of your customers are shopping right now - Buyer Radar`, html, text };
}

/** Save the scan result and email the dealer (once per upload) plus an alert to the team. */
async function finishScan(user, r) {
  const onSite = await Owner.countDocuments({ accountId: user._id, sample: { $ne: true }, onWebsite30d: true });
  const result = { checked: r.checked, inMarket: r.inMarket, onSite, at: new Date() };
  const first = !user.demo.notifiedAt || (user.demo.uploadedAt && user.demo.notifiedAt < user.demo.uploadedAt);
  user.demo.lastResult = result;
  if (first) user.demo.notifiedAt = new Date();
  user.markModified('demo');
  await user.save();
  if (!first) return result;
  try {
    const mail = resultsEmail(user, result);
    await fetch(RESULTS_WEBHOOK, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        to: user.email, ...mail,
        alert_subject: `Demo results: ${user.demo.dealership} - ${result.inMarket} of ${result.checked} shopping now`,
        alert_text: `${user.name} (${user.email}, ${user.demo.phone || 'no phone'}) at ${user.demo.dealership} (${user.demo.dealershipType || 'type not given'}) just got Buyer Radar demo results: ${result.inMarket} of ${result.checked} uploaded customers shopping now. Good time to call.`
      })
    });
  } catch (e) {
    console.error('Demo results webhook failed:', e.message);
  }
  return result;
}

/** The dealer's own uploaded customers (the sample batch stays). */
async function deleteUploads(userId) {
  const r = await Owner.deleteMany({ accountId: userId, sample: { $ne: true } });
  await User.updateOne({ _id: userId }, { $set: { 'ownersSync.phase': 'idle', 'ownersSync.audienceSeen': [], 'ownersSync.audienceHow': {}, 'demo.uploadedAt': null, 'demo.lastResult': null } });
  return r.deletedCount || 0;
}

/** Delete every expired demo account and all of its customers. */
async function purgeExpired() {
  const expired = await User.find({ 'demo.isDemo': true, 'demo.expiresAt': { $lt: new Date() } }).select('_id').lean();
  if (!expired.length) return 0;
  const ids = expired.map(u => u._id);
  await Owner.deleteMany({ accountId: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
  return ids.length;
}

async function uploadedCount(userId) {
  return Owner.countDocuments({ accountId: userId, sample: { $ne: true } });
}

module.exports = { finishScan, createDemo, seedSamples, deleteUploads, purgeExpired, uploadedCount, isDemo, isWorkEmail, MAX_UPLOAD, DEMO_DAYS };
