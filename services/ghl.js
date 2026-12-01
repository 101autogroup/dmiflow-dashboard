/**
 * Minimal GoHighLevel (LeadConnector) API v2 client.
 *
 * Auth: a Private Integration token for the sub-account, in GHL_API_TOKEN.
 * Required scopes: opportunities.readonly, contacts.readonly.
 */
const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';

function token() {
  const t = process.env.GHL_API_TOKEN;
  if (!t) throw new Error('GHL_API_TOKEN is not set');
  return t;
}

async function ghl(path, params = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token(), Version: VERSION, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000)
    });
    if (res.status === 429 && attempt < 3) { await new Promise(r => setTimeout(r, 1500 * attempt)); continue; }
    const text = await res.text();
    if (!res.ok) throw new Error(`GHL ${path} ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
}

async function getPipelines(locationId) {
  const r = await ghl('/opportunities/pipelines', { locationId });
  return r.pipelines || [];
}

/** Find a pipeline by (case-insensitive) name. */
async function findPipeline(locationId, name) {
  const want = String(name || '').trim().toLowerCase();
  const pipes = await getPipelines(locationId);
  return pipes.find(p => String(p.name || '').trim().toLowerCase() === want) || null;
}

/** All opportunities in a pipeline, any status. */
async function listOpportunities(locationId, pipelineId) {
  const all = [];
  let page = 1;
  let startAfter, startAfterId;
  for (let i = 0; i < 100; i++) {
    const r = await ghl('/opportunities/search', {
      location_id: locationId,
      pipeline_id: pipelineId,
      status: 'all',
      limit: 100,
      page: startAfterId ? undefined : page,
      startAfter,
      startAfterId
    });
    const opps = r.opportunities || [];
    all.push(...opps);
    const meta = r.meta || {};
    if (!opps.length || opps.length < 100 || (meta.total != null && all.length >= meta.total)) break;
    if (meta.startAfterId) { startAfterId = meta.startAfterId; startAfter = meta.startAfter; }
    else page++;
  }
  // de-dupe in case pagination overlaps
  const seen = new Set();
  return all.filter(o => o && o.id && !seen.has(o.id) && seen.add(o.id));
}

async function getContact(contactId) {
  const r = await ghl('/contacts/' + encodeURIComponent(contactId));
  return r.contact || null;
}

module.exports = { getPipelines, findPipeline, listOpportunities, getContact, configured: () => !!process.env.GHL_API_TOKEN };
