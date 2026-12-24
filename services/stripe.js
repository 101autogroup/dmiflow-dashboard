/**
 * Minimal Stripe Checkout client (plain HTTPS, no SDK).
 * STRIPE_SECRET_KEY is set in Vercel. Until it is, card payment is hidden on offers.
 */
const API = process.env.STRIPE_API_BASE || 'https://api.stripe.com';

const enabled = () => !!process.env.STRIPE_SECRET_KEY;

/** { a: { b: 1 }, c: [{ d: 2 }] } -> a[b]=1&c[0][d]=2 */
function encode(obj, prefix, out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') encode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call(method, path, params, idempotencyKey) {
  const headers = { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'Stripe-Version': '2026-02-25.clover' }; // pinned: branding_settings needs 2025-09-30 or later
  const opts = { method, headers, signal: AbortSignal.timeout(15000) };
  if (params) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    opts.body = encode(params).toString();
  }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const r = await fetch(API + path, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Stripe ${r.status}: ${(body.error && body.error.message) || 'request failed'}`);
  return body;
}

const createSession = (params, key) => call('POST', '/v1/checkout/sessions', params, key);
const getSession = id => call('GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`);

const expireSession = id => call('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {});

module.exports = { enabled, encode, createSession, getSession, expireSession };
