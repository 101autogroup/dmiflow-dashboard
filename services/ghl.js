/**
 * Minimal GoHighLevel (LeadConnector) API v2 client.
 *
 * Auth: a Private Integration token for the sub-account, in GHL_API_TOKEN.
 * Scopes: opportunities.readonly, contacts.readonly (import);
 *         contacts.write, opportunities.write (Re-Active push to GHL);
 *         conversations.readonly (optional: skip clients messaged recently);
 *         conversations/message.write (optional daily digest email).
 */
const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';

function token() {
  const t = process.env.GHL_API_TOKEN;
  if (!t) throw new Error('GHL_API_TOKEN is not set');
  return t;
}

async function ghl(path, params = {}, method = 'GET', body = null) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  const headers = { Authorization: 'Bearer ' + token(), Version: VERSION, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, {
      method, headers,
      body: body ? JSON.stringify(body) : undefined,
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

/** All opportunities in a pipeline (optionally one stage), any status. */
async function listOpportunities(locationId, pipelineId, stageId) {
  const all = [];
  let page = 1;
  let startAfter, startAfterId;
  for (let i = 0; i < 100; i++) {
    const r = await ghl('/opportunities/search', {
      location_id: locationId,
      pipeline_id: pipelineId,
      pipeline_stage_id: stageId,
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
  return all.filter(o => o && o.id && !seen.has(o.id) && seen.add(o.id) && (!stageId || o.pipelineStageId === stageId));
}

/**
 * One page of the location's contacts (100), oldest cursor first.
 * Pass the returned `next` back in to continue; next is null at the end.
 */
async function listContactsPage(locationId, next) {
  const r = await ghl('/contacts/', { locationId, limit: 100, startAfterId: next && next.id, startAfter: next && next.at });
  const contacts = r.contacts || [];
  const meta = r.meta || {};
  const more = contacts.length === 100 && meta.startAfterId;
  return { contacts, total: meta.total, next: more ? { id: meta.startAfterId, at: meta.startAfter } : null };
}

/** One opportunity by id (stage, status), or null if deleted. */
async function getOpportunity(id) {
  try { const r = await ghl('/opportunities/' + encodeURIComponent(id)); return r.opportunity || null; }
  catch (e) { if (/ 404|not found/i.test(e.message)) return null; throw e; }
}

async function getContact(contactId) {
  const r = await ghl('/contacts/' + encodeURIComponent(contactId));
  return r.contact || null;
}

/** Open opportunities for one contact, in any pipeline. */
async function openOpportunitiesForContact(locationId, contactId) {
  const r = await ghl('/opportunities/search', { location_id: locationId, contact_id: contactId, status: 'open', limit: 100 });
  return (r.opportunities || []).filter(o => !o.contactId || o.contactId === contactId || (o.contact && o.contact.id === contactId));
}

/** Time of the newest message (any channel, either direction) with a contact, or 0. Needs conversations.readonly. */
async function lastMessageAt(locationId, contactId) {
  const r = await ghl('/conversations/search', { locationId, contactId, limit: 20 });
  let last = 0;
  for (const c of r.conversations || []) {
    const t = typeof c.lastMessageDate === 'number' ? c.lastMessageDate : new Date(c.lastMessageDate || 0).getTime();
    if (t > last) last = t;
  }
  return last;
}

/** DND on the contact: everything, or calls/texts. */
function isDnd(contact) {
  if (!contact) return false;
  if (contact.dnd === true) return true;
  const d = contact.dndSettings || {};
  return ['Call', 'SMS'].some(k => d[k] && String(d[k].status || '').toLowerCase() === 'active');
}

// ---------------------------------------------------------------- writes

/**
 * Find an existing contact by email, then by phone. Never creates one: a new
 * contact would fire "Contact Created" workflows (e.g. the new-lead process).
 */
async function findContact(locationId, { email, phone }) {
  for (const q of [email ? { email } : null, phone ? { number: phone } : null].filter(Boolean)) {
    const r = await ghl('/contacts/search/duplicate', { locationId, ...q });
    if (r && r.contact && r.contact.id) return r.contact;
  }
  return null;
}

/** Create or update a contact (matched by email/phone per the location's duplicate settings). */
async function upsertContact(locationId, fields) {
  const r = await ghl('/contacts/upsert', {}, 'POST', { locationId, ...fields });
  return r.contact || null;
}

async function addTags(contactId, tags) {
  return ghl('/contacts/' + encodeURIComponent(contactId) + '/tags', {}, 'POST', { tags });
}

async function addNote(contactId, body) {
  return ghl('/contacts/' + encodeURIComponent(contactId) + '/notes', {}, 'POST', { body });
}

/** One opportunity per contact per pipeline; updates it if it already exists. */
async function upsertOpportunity(fields) {
  const r = await ghl('/opportunities/upsert', {}, 'POST', fields);
  return r.opportunity || r;
}

async function sendEmail(contactId, subject, html) {
  return ghl('/conversations/messages', {}, 'POST', { type: 'Email', contactId, subject, html });
}

module.exports = { listContactsPage,
  getPipelines, findPipeline, listOpportunities, getContact, getOpportunity,
  openOpportunitiesForContact, lastMessageAt, isDnd,
  findContact, upsertContact, addTags, addNote, upsertOpportunity, sendEmail,
  configured: () => !!process.env.GHL_API_TOKEN
};
