/**
 * AudienceLab public API (https://api.audiencelab.io), key in AUDIENCELAB_API_KEY.
 *
 * Used by Owners in Market:
 *   GET  /audiences               list audiences (settings dropdown)
 *   GET  /audiences/{id}          one page of the latest completed snapshot
 *   POST /enrich                  look up one person, synchronous
 */
const BASE = 'https://api.audiencelab.io';

function key() {
  const k = process.env.AUDIENCELAB_API_KEY;
  if (!k) throw new Error('AUDIENCELAB_API_KEY is not set');
  return k;
}

async function al(method, path, { params, body, timeout = 30000 } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params || {})) if (v != null && v !== '') url.searchParams.set(k, v);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { 'X-Api-Key': key(), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout)
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise(r => setTimeout(r, 1500 * attempt)); continue; }
    const text = await res.text();
    if (res.status === 404 && path === '/enrich') return { found: 0, result: [] };
    if (!res.ok) throw new Error(`AudienceLab ${method} ${path} ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
}

async function listAudiences() {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await al('GET', '/audiences', { params: { page, page_size: 1000 } });
    out.push(...(r.data || []));
    if (!r.total_pages || page >= r.total_pages) break;
  }
  return out;
}

/** One page of an audience's latest snapshot. Returns { records, page, totalPages, total }. */
async function audiencePage(audienceId, page, pageSize = 1000) {
  const r = await al('GET', '/audiences/' + encodeURIComponent(audienceId), { params: { page, page_size: pageSize }, timeout: 45000 });
  return { records: r.data || [], page: r.page || page, totalPages: r.total_pages || 0, total: r.total_records || 0 };
}

/** Look up a person. filter: { first_name, last_name, email, phone, personal_zip, ... } (AND match). */
async function enrich(filter) {
  const r = await al('POST', '/enrich', { body: { filter, is_or_match: false } });
  return Array.isArray(r.result) ? r.result : [];
}

module.exports = { listAudiences, audiencePage, enrich, configured: () => !!process.env.AUDIENCELAB_API_KEY };
