/**
 * Custom-price offers: a rep sends one from /proposal, the dealer gets a private
 * link (/offer/<token>) and pays by card (Stripe) or picks check, then signs the
 * agreement at TERMS_URL.
 */
const crypto = require('crypto');
const Proposal = require('../models/Proposal');
const stripe = require('./stripe');

const TERMS_URL = process.env.TERMS_URL || 'https://join.emilytix.com/terms-sand-conditions';
// Make: emails { to, subject, html, text } from Emilytix, and { alert_subject, alert_text } to sales@emilytix.com
const EMAIL_WEBHOOK = process.env.PROPOSAL_EMAIL_WEBHOOK || 'https://hook.us2.make.com/u0n93ry7571s2dxrbdp54jj8tdbkquuk';
// Make: puts a dealer who accepted into GHL and starts onboarding
const ACCEPTED_WEBHOOK = process.env.PROPOSAL_ACCEPTED_WEBHOOK || 'https://hook.us2.make.com/3rd2hv9v9os2ehoj7159a7elwz101r96';
const TRIAL_DAYS = 30;   // monthly fee starts on day 31
const EXPIRES_DAYS = 30; // the offer link stops working after this
const MAX_CENTS = 10000000; // $100,000: catches typos

// today/monthly: suggested prices in dollars, shown on /proposal. The rep can change the totals.
const PRODUCTS = {
  radar: { name: 'Buyer Radar', line: 'Your sold customers checked every day, so you know who is shopping again.', today: 1595, monthly: 1295 },
  emily: { name: 'Emily - Smart Receptionist', line: 'Emily answers your calls 24/7. 1,200 minutes a month included, then $0.30 per minute.', today: 995, monthly: 599 },
  pixel: { name: 'Website Pixel', line: 'The Emilytix pixel on your website, so Radar can spot past customers who come back to it.', today: 0, monthly: 500, monthlyChoices: [500, 750, 995] },
  // Grow bills from day one: its first month is part of what is due today, the next one is on day 31
  grow: { name: 'Grow', line: 'We run your Meta & Google ads. You pay the ad spend directly to Meta and Google.', today: 3500, monthly: 3500, from: true }
};

const base = () => (process.env.PUBLIC_BASE_URL || 'https://my.emilytix.com').replace(/\/+$/, '');
const offerUrl = p => `${base()}/offer/${p.token}`;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = c => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
const day = d => new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' });
/** Agreement page with the dealer's details after the #, so they reach only that page's form and are never sent to a server. */
function termsUrl(p) {
  const w = p.contactName.split(' ');
  const d = { f: w[0], l: w.slice(1).join(' '), e: p.email, p: p.phone, b: p.dealership };
  return `${TERMS_URL}#d=${Buffer.from(JSON.stringify(d)).toString('base64url')}`;
}
const hasGrow = p => p.products.includes('grow');
/** What the amount due today covers. */
const todayLabel = p => !hasGrow(p) ? 'One-time setup' : p.products.length === 1 ? 'First month of Grow' : p.products.some(k => k !== 'grow' && PRODUCTS[k].today) ? 'Setup and first month of Grow' : 'First month of Grow';
const names = p => p.products.map(k => PRODUCTS[k].name);
const lowerFirst = s => s[0].toLowerCase() + s.slice(1);
const dueWord = p => hasGrow(p) ? 'today' : 'setup';
const isOpen = p => ['sent', 'opened', 'check'].includes(p.status);
const expired = p => isOpen(p) && p.status !== 'check' && p.expiresAt < new Date();

/** "1,295" / "$1295.50" -> cents, or null */
function cents(v) {
  const s = String(v == null ? '' : v).replace(/[$,\s]/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null;
  const c = Math.round(parseFloat(s) * 100);
  return c <= MAX_CENTS ? c : null;
}

const clean = (v, n) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

/** Validates the rep's form. Returns { error } or { data }. */
function parse(body) {
  const data = {
    repName: clean(body.repName, 80), dealership: clean(body.dealership, 120), contactName: clean(body.contactName, 100),
    email: clean(body.email, 200).toLowerCase(), phone: clean(body.phone, 40),
    products: [].concat(body.products || []).filter(k => Object.prototype.hasOwnProperty.call(PRODUCTS, k)),
    setupCents: cents(body.setup), monthlyCents: cents(body.monthly)
  };
  data.products = Object.keys(PRODUCTS).filter(k => data.products.includes(k));
  if (!data.repName) return { error: 'Enter your name so we know who made the sale.' };
  if (!data.dealership || !data.contactName) return { error: 'Enter the dealership and the contact name.' };
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(data.email)) return { error: 'Enter a valid email for the dealer.' };
  if (data.phone.replace(/\D/g, '').length < 10) return { error: 'Enter the dealer\'s phone number with area code. We text them the setup link.' };
  if (!data.products.length) return { error: 'Check at least one product.' };
  if (data.setupCents === null || data.monthlyCents === null) return { error: 'Enter both prices as dollar amounts, like 1595 or 1,295.00. Use 0 for no charge.' };
  if (!data.setupCents && !data.monthlyCents) return { error: 'At least one price has to be more than $0.' };
  if ([data.setupCents, data.monthlyCents].some(c => c > 0 && c < 100)) return { error: 'Prices have to be $0 or at least $1.' };
  return { data };
}

const create = (data, sentBy) => Proposal.create({
  ...data, sentBy, token: crypto.randomBytes(24).toString('hex'), expiresAt: new Date(Date.now() + EXPIRES_DAYS * 86400000)
});

async function post(url, body) {
  if (!url) throw new Error('webhook not configured');
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(`webhook answered ${r.status}`);
}

const summary = p => `${p.dealership}\nContact: ${p.contactName}, ${p.email}${p.phone ? ', ' + p.phone : ''}\nProducts: ${names(p).join(', ')}\n${hasGrow(p) ? 'Due today (' + lowerFirst(todayLabel(p)) + ')' : 'Setup'}: ${money(p.setupCents)}\nMonthly from day 31: ${money(p.monthlyCents)}\nSales rep: ${p.repName}`;

function offerEmail(p) {
  const url = offerUrl(p);
  const first = p.contactName.split(' ')[0];
  const row = (a, b) => `<tr><td style="padding:10px 0;border-bottom:1px solid #e5e9ef;color:#4a5563">${a}</td><td style="padding:10px 0;border-bottom:1px solid #e5e9ef;text-align:right;font-weight:700;color:#141a23">${b}</td></tr>`;
  const html = `<div style="background:#f2f5f9;padding:28px 12px;font-family:Arial,Helvetica,sans-serif"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:30px">
  <div style="font-size:24px;font-weight:700;color:#141a23;margin-bottom:22px">emily<span style="color:#f07413">tix</span></div>
  <p style="font-size:16px;line-height:1.55;color:#2a3340;margin:0 0 14px">Hi ${esc(first)},</p>
  <p style="font-size:16px;line-height:1.55;color:#2a3340;margin:0 0 18px">Here is the Emilytix offer ${esc(p.repName)} put together for ${esc(p.dealership)}. You can review it, choose how to pay, and sign up from one page.</p>
  <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 22px">${p.products.map(k => row('Included', esc(PRODUCTS[k].name))).join('')}${row(hasGrow(p) ? `Due today: ${lowerFirst(todayLabel(p))}` : 'One-time setup', money(p.setupCents))}${row('Monthly, starting day 31', money(p.monthlyCents))}</table>
  <p style="margin:0 0 22px"><a href="${url}" style="display:inline-block;background:#ff8a2b;color:#1c0e00;font-weight:700;font-size:16px;text-decoration:none;padding:14px 26px;border-radius:10px">Review your offer</a></p>
  <p style="font-size:14px;line-height:1.5;color:#6b7888;margin:0">This link is private to ${esc(p.dealership)} and works until ${day(p.expiresAt)}. Questions? Email <a href="mailto:sales@emilytix.com" style="color:#c75c0c">sales@emilytix.com</a>.</p>
</div></div>`;
  const text = `Hi ${first},\n\nHere is the Emilytix offer ${p.repName} put together for ${p.dealership}.\n\nIncluded: ${names(p).join(', ')}\n${hasGrow(p) ? 'Due today (' + lowerFirst(todayLabel(p)) + ')' : 'One-time setup'}: ${money(p.setupCents)}\nMonthly, starting day 31: ${money(p.monthlyCents)}\n\nReview it and sign up: ${url}\n\nThis link is private to ${p.dealership} and works until ${day(p.expiresAt)}. Questions? Email sales@emilytix.com.`;
  return { to: p.email, subject: `Your Emilytix offer for ${p.dealership}`, html, text };
}

/** Emails the dealer and alerts sales@. Throws if it could not be handed to the mailer. */
async function sendOffer(p, again) {
  await post(EMAIL_WEBHOOK, {
    ...offerEmail(p),
    alert_subject: `Offer ${again ? 're-sent' : 'sent'}: ${p.dealership} - ${money(p.setupCents)} ${dueWord(p)}, ${money(p.monthlyCents)}/mo (${p.repName})`,
    alert_text: `${summary(p)}\n\nOffer link: ${offerUrl(p)}`
  });
  p.emailedAt = new Date();
  await p.save();
}

/**
 * Tells GHL and sales@ what a dealer did. Never blocks the dealer.
 * how: 'card' (paid), 'check' (will pay by check) or 'received' (Christian got the check).
 * GHL gets the tag offer-paid or offer-check; offer-paid starts the onboarding workflow.
 */
async function notifyAccepted(p, how) {
  const first = new Date((p.paidAt || new Date()).getTime() + TRIAL_DAYS * 86400000);
  const lines = [summary(p), '', how === 'received'
    ? `Check received. Onboarding starts as soon as the agreement is signed. Monthly billing is not in Stripe, so invoice ${money(p.monthlyCents)}/mo by hand from day 31.`
    : how === 'card'
    ? `Paid by card in Stripe. First monthly charge: ${p.monthlyCents ? day(first) : 'none'}.`
    : `PAY BY CHECK: collect ${money(p.setupCents)} for ${hasGrow(p) ? lowerFirst(todayLabel(p)) : 'setup'}. Monthly billing is not in Stripe, so invoice ${money(p.monthlyCents)}/mo by hand from day 31.`];
  if (how !== 'received') lines.push('', 'They were sent to the agreement page to sign. Onboarding starts by itself once they have signed and paid.');
  if (how === 'check') lines.push(`When the check arrives, press "Check received" at ${base()}/proposal (your own admin login, not the sales team login). Onboarding starts once it is received and the agreement is signed.`);
  try {
    await post(ACCEPTED_WEBHOOK, {
      how: how === 'check' ? 'check' : 'paid', dealership: p.dealership, name: p.contactName, email: p.email, phone: p.phone, rep: p.repName,
      products: names(p).join(', '), buy_tag: p.products.includes('emily') ? 'bought-emily' : '', setup: money(p.setupCents), monthly: money(p.monthlyCents),
      alert_subject: `${{ card: 'PAID', check: 'PAY BY CHECK', received: 'CHECK RECEIVED' }[how]}: ${p.dealership} - ${money(p.setupCents)} ${dueWord(p)}, ${money(p.monthlyCents)}/mo (${p.repName})`,
      alert_text: lines.join('\n')
    });
  } catch (e) {
    console.error('Offer accepted webhook failed:', p.dealership, e.message);
  }
}

function sessionParams(p) {
  const list = names(p).join(' + ');
  const item = (name, amount, recurring) => ({ quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name }, ...(recurring ? { recurring: { interval: 'month' } } : {}) } });
  const items = [];
  if (p.monthlyCents) items.push(item(`Emilytix monthly: ${list}`, p.monthlyCents, true));
  if (p.setupCents) items.push(item(`Emilytix ${lowerFirst(todayLabel(p))}: ${list}`, p.setupCents, false));
  const metadata = { proposal_id: String(p._id), sales_rep: p.repName, dealership: p.dealership };
  return {
    mode: p.monthlyCents ? 'subscription' : 'payment',
    line_items: items,
    payment_method_types: ['card'], // includes Apple Pay and Google Pay; no Klarna or Cash App on business offers
    // The Stripe account belongs to the repair shop (Joel DM Inc), so these sessions carry their own branding
    branding_settings: { display_name: 'Emilytix', icon: { type: 'url', url: `${base()}/icon-512.png` }, button_color: '#F07413', background_color: '#FFFFFF' },
    ...(p.monthlyCents ? { custom_text: { submit: { message: `${money(p.setupCents)} today. ${money(p.monthlyCents)} a month starts ${day(Date.now() + TRIAL_DAYS * 86400000)}. ${hasGrow(p) ? 'Today includes your first month of Grow.' : 'Cancel before then and you never pay a monthly fee.'}` } } } : {}),
    customer_email: p.email,
    client_reference_id: String(p._id),
    billing_address_collection: 'required',
    phone_number_collection: { enabled: true },
    success_url: `${offerUrl(p)}/paid`,
    cancel_url: offerUrl(p),
    metadata,
    ...(p.monthlyCents
      ? { subscription_data: { trial_period_days: TRIAL_DAYS, metadata } } // Stripe rejects billing_cycle_anchor + proration 'none' when a one-time fee is on the same order
      : { payment_intent_data: { metadata } })
  };
}

/** Asks Stripe whether this offer's checkout finished; marks it paid exactly once. */
async function refreshPaid(p) {
  if (p.status === 'paid' || !p.stripeSessionId || !stripe.enabled()) return { p, session: null };
  const session = await stripe.getSession(p.stripeSessionId);
  const ours = session.client_reference_id === String(p._id);
  if (ours && session.status === 'complete' && ['paid', 'no_payment_required'].includes(session.payment_status)) {
    const won = await Proposal.findOneAndUpdate(
      { _id: p._id, status: { $ne: 'paid' } },
      { $set: { status: 'paid', paidBy: 'card', paidAt: new Date(), stripeSubscriptionId: String(session.subscription || '') } },
      { new: true });
    if (won) { await notifyAccepted(won, 'card'); return { p: won, session }; }
    return { p: await Proposal.findById(p._id), session };
  }
  return { p, session };
}

/** Cancels an offer, closing any card page the dealer still has open. */
async function cancel(p) {
  const r = await refreshPaid(p);
  if (!isOpen(r.p)) return;
  if (r.session && r.session.status === 'complete') return; // money is on its way
  if (r.session && r.session.status === 'open') await stripe.expireSession(p.stripeSessionId);
  await Proposal.updateOne({ _id: p._id, status: { $ne: 'paid' } }, { $set: { status: 'canceled', canceledAt: new Date() } });
}

/** Returns the Stripe page to send the dealer to (reusing one that is still open). */
async function checkoutUrl(p) {
  let n = 'first';
  if (p.stripeSessionId) {
    const r = await refreshPaid(p);
    if (r.p.status === 'paid') return `${offerUrl(p)}/paid`;
    // Finished but still clearing (bank debit): never offer a second payment
    if (r.session && r.session.status === 'complete') return `${offerUrl(p)}/paid`;
    if (r.session && r.session.status === 'open' && r.session.url) return r.session.url;
    n = p.stripeSessionId;
  }
  // Same order twice (double click) gives one session; a changed order gets a new key, or Stripe would refuse it for 24h
  const params = sessionParams(p);
  const sig = crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 12);
  const s = await stripe.createSession(params, `offer-${p._id}-${n}-${sig}`.slice(0, 250));
  p.stripeSessionId = s.id;
  await p.save();
  return s.url;
}

module.exports = {
  PRODUCTS, TERMS_URL, termsUrl, EXPIRES_DAYS, TRIAL_DAYS, parse, cents, create, sendOffer, notifyAccepted, sessionParams, refreshPaid, checkoutUrl, cancel,
  hasGrow, todayLabel, dueWord, offerUrl, money, day, names, isOpen, expired, cardEnabled: stripe.enabled, emailReady: () => !!EMAIL_WEBHOOK
};
