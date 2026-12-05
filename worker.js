// Cloudflare Worker — Airtable API Proxy for Show Operations Dashboard
// Keeps the Airtable PAT server-side. Dashboard never sees the token.
//
// Environment variables / secrets:
//   AIRTABLE_PAT — Airtable personal access token (existing)
//   DASH_PIN     — shared PIN; every request must include ?key=<PIN>.
//                  If DASH_PIN is not set, requests are allowed (pre-migration mode).
// KV Namespaces: TEMP_FILES (temporary file upload storage), DASH_NOTES (Granola notes, Radar analyst catches, flag state, time tracking drafts tt_<eventId>)
// Secrets: AIRTABLE_PAT, DASH_PIN, INFODOC_FLOW_URL (r14, the Power Automate URL the InfoDoc button posts to), optional INFODOC_FROM
//          RW_USER, RW_PASSWORD (r17, the RentalWorks sign-in the read-only /rw/status route uses; without them only that route answers 503)
// r18: /rw/deal (the other orders on the same RentalWorks deal), /rw/crew (make and switch off crew links; kept in KV DASH_NOTES key rw_crew),
//      and crew links themselves: /rw/status, /rw/deal and /rw/crew/me with ?crew=<code> answer WITHOUT the PIN, for that code's orders only.
// r19: /rw/status also carries header.showShip, the show's ship date as Airtable has it (Events "Booth Ship Date", matched by quote number).
// r21: /rw/deal also says which warehouse each order pulls from (warehouse, wh = its short code), so Pull Status can show one warehouse at a time.
// r22: every show list read from RentalWorks is also kept in KV (DASH_NOTES key rw_shows). /rw/deal?...&saved=1 answers from that copy at once,
//      marked `saved`; a plain /rw/deal is still always RentalWorks. A live read of an order whose deal is known skips the "find the order" call.
// r23: GET /rw/mine (PIN only): "My shows". The RentalWorks sign-in token names its user (claim usersid); orders carry ProjectManagerId.
//      One read of orderstatus/validateorder/browse filtered on both, grouped by show (DealId, never sent to the page), listed through
//      each show's load-out (StrikeDate) day. 5-minute memory; KV copy (DASH_NOTES key rw_mine) for &saved=1. A crew link gets 403.
// r24: PM sign-in (off until the secret RW_VAULT_KEY is set). POST /rw/signin { user, password } signs in to RentalWorks once; the
//      password is then dropped. The token RentalWorks returns is kept sealed (AES-GCM) in KV rw_pms under the user id it names, and
//      the PM's device gets a session (Authorization: Bearer pm_…, never in the address). With it: /rw/status, /rw/deal, /rw/mine,
//      /rw/crew read RentalWorks as that PM, with their own memories, KV copies (rw_shows:<id>, rw_mine:<id>) and crew links.
//      RentalWorks refusing the token ends that sign-in (401 relogin); the worker never signs in as a PM by itself.
//      /rw/me, /rw/signout (?forget=1 deletes everything of theirs). PIN only: GET /rw/pms, POST /rw/pms?revoke=<n>.
// r25: /rw/mine lists the shows AIRTABLE names this person Project Manager on (Events, "ProjectManager Email"), matched by the email
//      on their RentalWorks account (GET account/session, webUser.email). Not cancelled, not a calendar placeholder, listed through
//      the load-out day. Each show's order number is looked up in RentalWorks; one that is not an order yet is marked noOrder.
//      A PM's session gets its own shows' names, dates and order numbers from Airtable and nothing else. Airtable is only read.
//      No email, an Airtable error, or no shows there: the answer is r24's (RentalWorks ProjectManagerId), marked src "rw".
//
// Deploy: npx wrangler deploy   (then: npx wrangler secret put DASH_PIN)
// Or paste this file into the Cloudflare dashboard editor and add the
// DASH_PIN secret under Settings → Variables and Secrets.

const ALLOWED_ORIGINS = [
  'https://iqlarode-wq.github.io',
  'http://localhost',
  'null',      // file:// pages send Origin: null — allows local testing
  'file://'
];

const ALLOWED_BASE = 'appcbc1CDJKyKb8db';
const FILES_TABLE = 'tblivTW2lEP56DiuQ';

function corsHeaders(origin) {
  const allowedOrigin = ALLOWED_ORIGINS.find(o => origin && origin.startsWith(o));
  return {
    'Access-Control-Allow-Origin': allowedOrigin || ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

// ═══ PIN check ═══
// Every route except /tmp/* (Airtable's own servers download from there,
// protected by unguessable random UUIDs + 5-min expiry) requires ?key=PIN.
function pinOk(url, env) {
  if (!env.DASH_PIN) return true; // secret not configured yet — allow
  return url.searchParams.get('key') === env.DASH_PIN;
}

function unauthorized(cors) {
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401, headers: { ...cors, 'Content-Type': 'application/json' }
  });
}

// ═══ File upload handler ═══
async function handleUpload(request, env, cors) {
  const url = new URL(request.url);
  const eventId = url.searchParams.get('eventId');
  if (!eventId) {
    return new Response(JSON.stringify({ error: 'Missing eventId' }), {
      status: 400, headers: { ...cors, 'Content-Type': 'application/json' }
    });
  }

  const formData = await request.formData();
  const file = formData.get('file');
  if (!file) {
    return new Response(JSON.stringify({ error: 'No file provided' }), {
      status: 400, headers: { ...cors, 'Content-Type': 'application/json' }
    });
  }

  const fileName = file.name || 'uploaded-file';
  const fileType = file.type || 'application/octet-stream';

  const fileKey = crypto.randomUUID();
  const fileBytes = await file.arrayBuffer();
  await env.TEMP_FILES.put(fileKey, fileBytes, {
    expirationTtl: 300,
    metadata: { fileName, fileType }
  });

  const workerUrl = new URL(request.url).origin;
  const fileUrl = workerUrl + '/tmp/' + fileKey;

  const createRes = await fetch('https://api.airtable.com/v0/' + ALLOWED_BASE + '/' + FILES_TABLE, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.AIRTABLE_PAT,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      records: [{
        fields: {
          'Name': fileName,
          'Events': [eventId],
          'File': [{ url: fileUrl, filename: fileName }]
        }
      }]
    })
  });

  if (!createRes.ok) {
    const err = await createRes.text();
    await env.TEMP_FILES.delete(fileKey);
    return new Response(JSON.stringify({ error: 'Failed to create record', detail: err }), {
      status: createRes.status, headers: { ...cors, 'Content-Type': 'application/json' }
    });
  }

  const createData = await createRes.json();

  return new Response(JSON.stringify({
    success: true,
    recordId: createData.records[0].id,
    fileName: fileName
  }), {
    status: 200,
    headers: { ...cors, 'Content-Type': 'application/json' }
  });
}

// ═══ Serve temporary files (for Airtable to download) ═══
async function handleTmpFile(fileKey, env, cors) {
  const { value, metadata } = await env.TEMP_FILES.getWithMetadata(fileKey, { type: 'arrayBuffer' });
  if (!value) {
    return new Response('File not found or expired', { status: 404, headers: cors });
  }

  return new Response(value, {
    status: 200,
    headers: {
      ...cors,
      'Content-Type': metadata?.fileType || 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + (metadata?.fileName || 'file') + '"',
    }
  });
}

// ═══ InfoDoc helpers (r14) ═══
const EVENTS_TABLE = 'tblno1XUMyyVeA2z6';
const POSITIONS_TABLE = 'tblloB4sAREi8YqrC';
const INFODOC_TABLE = 'tbl67bphejzbs8STq';
const INFODOC_FROM_DEFAULT = 'ilarode@fuse-tg.com';
const COMPOSE_WAIT_MS = 25000;   // how long to wait for Airtable's automation to fill Subject/Body/To

const first = v => Array.isArray(v) ? v[0] : v;
const qs = o => Object.entries(o).map(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => encodeURIComponent(k) + '=' + encodeURIComponent(x)).join('&')).join('&');
function fail(msg, status, blocks) { const e = new Error(msg); e.status = status || 400; if (blocks) e.blocks = blocks; return e; }

// Airtable REST, same token the proxy uses. Throws with Airtable's own message.
async function at(env, path, init) {
  const r = await fetch('https://api.airtable.com/v0/' + ALLOWED_BASE + path, Object.assign({ headers: { 'Authorization': 'Bearer ' + env.AIRTABLE_PAT, 'Content-Type': 'application/json' } }, init || {}));
  let j = null; try { j = await r.json(); } catch (e) { j = {}; }
  if (!r.ok || (j && j.error)) throw fail((j && j.error && (j.error.message || j.error.type)) || ('Airtable ' + r.status), 502);
  return j;
}

// What has to be true before an InfoDoc goes out. Computed here, from Airtable, regardless of what the page showed.
async function infodocPreflight(env, eventId) {
  const ev = await at(env, '/' + EVENTS_TABLE + '/' + eventId);
  const f = ev.fields || {};
  const pos = (await at(env, '/' + POSITIONS_TABLE + '?' + qs({ filterByFormula: `FIND('${eventId}',ARRAYJOIN({id (from Event)}))`, 'fields[]': ['Name (from Crew)', 'Email (from Crew)', 'Status', 'Short Name (from Roles)'] }))).records || [];
  const files = (await at(env, '/' + FILES_TABLE + '?' + qs({ filterByFormula: `FIND('${eventId}',ARRAYJOIN({id (from Events)}))`, 'fields[]': ['Name', 'File'], maxRecords: 100 }))).records || [];
  const crew = pos.map(p => {
    const pf = p.fields || {}, role = first(pf['Short Name (from Roles)']) || '';
    return { name: String(first(pf['Name (from Crew)']) || '').replace(/^\*/, '').trim(), email: String(first(pf['Email (from Crew)']) || '').trim(), status: String(pf['Status'] || '').trim(), role, staff: role === 'Staff' };
  });
  const real = crew.filter(c => !c.staff && !/^away$/i.test(c.status));
  const empty = real.filter(c => !c.name || /^empty$/i.test(c.status));
  const pencilled = real.filter(c => c.name && /pencil/i.test(c.status));
  const noEmail = real.filter(c => c.name && !/^empty$/i.test(c.status) && !c.email);
  const nFiles = files.filter(r => (r.fields.File || []).length).length;
  const checks = [
    { id: 'binder', ok: !!f['AV Binder Live Link'], label: 'AV Binder link', detail: f['AV Binder Live Link'] ? 'linked' : 'missing — add it on the show page', hard: true },
    { id: 'files', ok: nFiles > 0, label: 'Files for the crew', detail: nFiles ? `${nFiles} file${nFiles === 1 ? '' : 's'}` : 'none uploaded — gear list, drawings', hard: true },
    { id: 'link', ok: !!f['infoDocs link'], label: 'InfoDoc link', detail: f['infoDocs link'] ? 'present' : 'missing on the Events record', hard: true },
    { id: 'crew', ok: real.length - empty.length > 0, label: 'Crew assigned', detail: real.length - empty.length ? `${real.length - empty.length} on the email` : 'no crew on this show', hard: true },
    { id: 'email', ok: !noEmail.length, label: 'Crew emails', detail: noEmail.length ? `${noEmail.length} without an email: ${noEmail.map(c => c.name).join(', ')}` : 'all present', hard: true },
    { id: 'empty', ok: !empty.length, label: 'Open positions', detail: empty.length ? `${empty.length} still Empty` : 'none', hard: true },
    { id: 'pencilled', ok: !pencilled.length, label: 'Pencilled crew', detail: pencilled.length ? pencilled.map(c => c.name).join(', ') + ' not confirmed' : 'all confirmed', hard: true },
    { id: 'sent', ok: !f['Infodoc Email Sent'], label: 'Not sent yet', detail: f['Infodoc Email Sent'] ? 'already sent — sending again goes to everyone again' : 'not sent', hard: false },
    { id: 'drawing', ok: !f['Drawing Needed'] || /^done$/i.test(String(f['Drawing Status'] || '')), label: 'Drawing', detail: f['Drawing Needed'] ? String(f['Drawing Status'] || 'not started').toLowerCase() : 'not needed', hard: false },
    { id: 'booth', ok: !!f['Booth Number'] && !/tbd/i.test(String(f['Booth Number'])), label: 'Booth number', detail: f['Booth Number'] || 'TBD', hard: false }
  ];
  return { name: f['Name'] || '', checks, blocks: checks.filter(c => c.hard && !c.ok).map(c => c.label), alreadySent: !!f['Infodoc Email Sent'], existing: f['Send Infodoc Email'] || [], recipients: real.filter(c => c.email && c.name && !/^empty$/i.test(c.status)).map(c => c.email) };
}

// Read-only: the checklist plus what has been sent before. Creates nothing.
async function infodocStatus(env, eventId) {
  const pre = await infodocPreflight(env, eventId);
  let history = [];
  if (pre.existing.length) {
    const got = (await at(env, '/' + INFODOC_TABLE + '?' + qs({ filterByFormula: 'OR(' + pre.existing.map(id => `RECORD_ID()='${id}'`).join(',') + ')', 'fields[]': ['Subject', 'Email Sent', 'Email To', 'Created date', 'Created By'] }))).records || [];
    history = got.map(r => ({ id: r.id, sent: !!r.fields['Email Sent'], to: r.fields['Email To'] || '', at: r.fields['Created date'] || r.createdTime || '', by: (r.fields['Created By'] && r.fields['Created By'].name) || '' })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }
  return { name: pre.name, checks: pre.checks, blocks: pre.blocks, alreadySent: pre.alreadySent, recipients: pre.recipients, history, configured: !!env.INFODOC_FLOW_URL };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const composed = r => !!(r && r.fields && r.fields['Subject'] && r.fields['Message Body'] && r.fields['Email To']);
// Iq's standing rule (2026-10-30): he is never on the To line and appears exactly once, on CC.
// Applied in one place so the preview and the actual send always match.
const splitClean = v => { const seen = new Set(); return String(v || '').split(',').map(x => x.trim()).filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())); };
const shapeRecipients = (f, from) => {
  const me = String(from || '').toLowerCase();
  const to = splitClean(f['Email To']).filter(x => x.toLowerCase() !== me).join(', ');
  const cc = [from].concat(splitClean(f['Email CC']).filter(x => x.toLowerCase() !== me)).join(', ');
  return { to, cc };
};
const draftOf = (r, pre, from) => { const sh = shapeRecipients(r.fields || {}, from); return { recordId: r.id, to: sh.to, cc: sh.cc, from: r.fields['Email From'] || '', subject: r.fields['Subject'] || '', body: r.fields['Message Body'] || '', sent: !!r.fields['Email Sent'], preflight: pre }; };

// Reuse an unsent record for this show if there is one; otherwise create one and let Airtable compose it.
async function infodocPrepare(env, eventId, force) {
  const pre = await infodocPreflight(env, eventId);
  if (pre.blocks.length) throw fail('Not ready to send: ' + pre.blocks.join(', '), 409, pre.checks);
  if (pre.alreadySent && !force) throw fail('InfoDoc already sent for this show. Send again only on purpose.', 409, pre.checks);
  let rec = null;
  if (pre.existing.length) {
    const got = (await at(env, '/' + INFODOC_TABLE + '?' + qs({ filterByFormula: 'OR(' + pre.existing.map(id => `RECORD_ID()='${id}'`).join(',') + ')', 'fields[]': ['Subject', 'Message Body', 'Email To', 'Email CC', 'Email From', 'Email Sent', 'Event'] }))).records || [];
    rec = got.find(r => !r.fields['Email Sent']) || null;
  }
  let created = false;
  if (!rec) {
    rec = await at(env, '/' + INFODOC_TABLE, { method: 'POST', body: JSON.stringify({ fields: { 'Event': [eventId] } }) });
    created = true;
  }
  // Airtable's "InfoDoc Create Email" automation fills Subject / Body / To / CC within a few seconds.
  const t0 = Date.now();
  while (!composed(rec) && Date.now() - t0 < COMPOSE_WAIT_MS) {
    await sleep(1500);
    rec = await at(env, '/' + INFODOC_TABLE + '/' + rec.id);
  }
  if (!composed(rec)) throw fail('Airtable did not compose the email in time (record ' + rec.id + ' is there, nothing was sent). Try Prepare again in a minute.', 504);
  return Object.assign(draftOf(rec, pre.checks, env.INFODOC_FROM || INFODOC_FROM_DEFAULT), { created, recipients: pre.recipients });
}

// Send exactly what the record holds, the way the Airtable button does. Marks sent only after the flow said yes.
async function infodocSend(env, eventId, recordId, test) {
  if (!env.INFODOC_FLOW_URL) throw fail('The send flow is not configured on the worker (INFODOC_FLOW_URL secret).', 503);
  const from = env.INFODOC_FROM || INFODOC_FROM_DEFAULT;
  const rec = await at(env, '/' + INFODOC_TABLE + '/' + recordId);
  const f = rec.fields || {};
  if (!(f['Event'] || []).includes(eventId)) throw fail('That email record belongs to a different show.', 409);
  if (!composed(rec)) throw fail('The email record is not composed yet.', 409);
  if (f['Email Sent'] && !test) throw fail('This email record was already sent. Prepare again to send a new one.', 409);
  const sh = shapeRecipients(f, from);
  const to = test ? from : sh.to;
  const cc = test ? '' : sh.cc;
  if (!to) throw fail('No recipients on the email record.', 409);
  const subject = (test ? 'TEST — ' : '') + String(f['Subject'] || '');
  const payload = { To: to, cc: cc, From: from, Subject: subject, Body: String(f['Message Body'] || ''), Attachments: [[]], AttachmentName: [] };
  const r = await fetch(env.INFODOC_FLOW_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const text = await r.text().catch(() => '');
  if (!r.ok) throw fail('The send flow refused the email (HTTP ' + r.status + (text ? ': ' + text.slice(0, 200) : '') + '). Nothing was marked sent.', 502);
  if (test) return { ok: true, test: true, to, subject, flowStatus: r.status };
  await at(env, '/' + INFODOC_TABLE + '/' + recordId, { method: 'PATCH', body: JSON.stringify({ fields: { 'Email Sent': true } }) });
  await at(env, '/' + EVENTS_TABLE + '/' + eventId, { method: 'PATCH', body: JSON.stringify({ fields: { 'Infodoc Email Sent': true } }) });
  return { ok: true, test: false, to, cc, subject, flowStatus: r.status, sentAt: new Date().toISOString() };
}

// ═══ RentalWorks order status (r17, 2026-12-02) — READ ONLY ═══
// GET /rw/status?order=<order number>&key=<PIN>   → the order's Order Status grid as compact JSON, for the /pull page.
// The worker signs in to RentalWorks itself with the RW_USER / RW_PASSWORD secrets (the page never sees them),
// looks the order up by number, and reads the same three things the Order Status screen reads:
//   POST /api/v1/orderstatus/validateorder/browse   (order number → OrderId)
//   GET  /api/v1/orderstatus/headerdetail/<OrderId> (description, status, dates)
//   POST /api/v1/orderstatussummary/browse          (one row per line: ordered / staged / out)
// "browse" is RentalWorks' name for a read; nothing here creates, edits or deletes anything in RentalWorks.
// Self-contained on purpose: no other route calls this code and it calls no other route's code. If the secrets
// are missing or RentalWorks refuses, this route answers with a JSON error and everything else is unaffected.
// To remove it: delete this block and the '/rw/status' route below, and the two secrets.
const RW_ORIGIN = 'https://fuse.rentalworks.cloud';
const RW_CLIENT_VERSION = '2026.1.012';   // what the RentalWorks web app sent on 2026-12-02; proven with this value
const RW_TOKEN_TTL_MS = 4 * 60 * 1000;    // sign in again after 4 minutes (their tokens are stamped for 5)
const RW_CACHE_MS = 45 * 1000;            // repeat opens inside 45 s reuse the last answer
const RW_TIMEOUT_MS = 20000;
let rwToken = null;                       // { value, at, usersid } — memory of this worker instance only, never stored
const rwAnswers = new Map();              // order number → { at, body }

function rwFail(msg, status) { const e = new Error(msg); e.rwStatus = status || 502; return e; }

async function rwFetch(path, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RW_TIMEOUT_MS);
  try { return await fetch(RW_ORIGIN + path, Object.assign({ signal: ctl.signal }, init)); }
  catch (e) { throw rwFail('RentalWorks did not answer' + (e && e.name === 'AbortError' ? ' in time' : '') + '.', 504); }
  finally { clearTimeout(timer); }
}

async function rwLogin(env) {
  if (!env.RW_USER || !env.RW_PASSWORD) throw rwFail('RentalWorks sign-in is not set up on the worker (RW_USER and RW_PASSWORD secrets).', 503);
  const r = await rwFetch('/api/v1/jwt', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ UserName: env.RW_USER, Password: env.RW_PASSWORD })
  });
  let j = null; try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok || !j || !j.access_token) {
    const why = (j && j.resetpassword) ? 'RentalWorks wants the password reset' : String((j && j.statusmessage) || ('HTTP ' + r.status)).slice(0, 160);
    throw rwFail('RentalWorks refused the sign-in: ' + why, 502);
  }
  rwToken = { value: String(j.access_token), at: Date.now(), usersid: rwWho(String(j.access_token)) };
  return rwToken.value;
}

// r23: who a RentalWorks token belongs to. Its middle part is JSON; the claim's name may be a full URI ending in /usersid.
// Returns '' for anything unexpected: the caller treats that as "RentalWorks did not say who is signed in". Never logged, never sent.
function rwWho(token) {
  try {
    const p = String(token).split('.')[1]; if (!p) return '';
    const b = p.replace(/-/g, '+').replace(/_/g, '/'), pad = b + '='.repeat((4 - b.length % 4) % 4);
    const claims = JSON.parse(atob(pad));
    if (!claims || typeof claims !== 'object') return '';
    const k = Object.keys(claims).find(n => n.split('/').pop().toLowerCase() === 'usersid');
    const v = k ? String(claims[k]) : '';
    return /^[A-Za-z0-9]{4,24}$/.test(v) ? v : '';
  } catch (e) { return ''; }
}

// One authenticated read. A refused token is dropped and the call is tried once more with a fresh sign-in.
// r24: in a PM's scope (env.rwPm) the call uses that PM's kept token. A refusal ends their sign-in: there is no password to sign in again with.
async function rwApi(env, path, body) {
  if (env.rwPm) {
    const r = await rwFetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': 'Bearer ' + env.rwPm.token, 'X-Requested-With': 'XMLHttpRequest' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (r.status === 401 || r.status === 403) { await rwPmEnded(env, env.rwPm.id); throw rwRelogin(); }
    if (!r.ok) throw rwFail('RentalWorks answered HTTP ' + r.status + '.', 502);
    try { return await r.json(); } catch (e) { throw rwFail('RentalWorks sent something unreadable.', 502); }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = (rwToken && Date.now() - rwToken.at < RW_TOKEN_TTL_MS) ? rwToken.value : await rwLogin(env);
    const r = await rwFetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': 'Bearer ' + token, 'X-Requested-With': 'XMLHttpRequest' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (r.status === 401 || r.status === 403) {
      rwToken = null;
      if (attempt === 0) continue;
      throw rwFail('RentalWorks refused the request (HTTP ' + r.status + ') even after signing in again.', 502);
    }
    if (!r.ok) throw rwFail('RentalWorks answered HTTP ' + r.status + '.', 502);
    try { return await r.json(); } catch (e) { throw rwFail('RentalWorks sent something unreadable.', 502); }
  }
}

const rwBrowse = (module, extra) => Object.assign({
  module, options: {}, orderby: '', orderbydirection: '', top: '0', pageno: '1', pagesize: '0',
  searchfieldoperators: [], searchfields: [], searchfieldvalues: [], searchfieldtypes: [], searchseparators: [],
  searchcondition: [], searchconjunctions: [], searchgroupings: [], totalfields: [],
  uniqueids: {}, boundids: {}, filterfields: {}, miscfields: {}, activeview: '', fields: [],
  timezoneOffset: '-6', Locale: '', clientVersion: RW_CLIENT_VERSION
}, extra);

// RentalWorks answers a browse with Columns [{DataField}] and Rows [[...]]. Map field name → position.
function rwIndex(j) {
  const ix = {};
  ((j && j.Columns) || []).forEach((c, i) => { if (c && c.DataField) ix[c.DataField] = i; });
  return ix;
}

const RW_ROW_COLS = ['icode', 'description', 'ordered', 'staged', 'out', 'in', 'notYetStaged', 'itemClass', 'recType', 'level', 'vendor', 'subQty', 'inHouse', 'type', 'category'];

// r18: RentalWorks' own department names (Inventory Type: LED, Lighting, Audio ...) and category names, by id.
// A nicety for the crew view: if these reads fail the order still answers, with the names left blank.
const RW_NAMES_MS = 12 * 60 * 60 * 1000;
let rwNamesCache = null;                  // { at, types, cats }
async function rwNames(env) {
  if (rwNamesCache && Date.now() - rwNamesCache.at < RW_NAMES_MS) return rwNamesCache;
  try {
    const [t, c] = await Promise.all([
      rwApi(env, '/api/v1/inventorytype/browse', rwBrowse('inventorytype')),
      rwApi(env, '/api/v1/category/browse', rwBrowse('category'))
    ]);
    const map = (j, idf, nf) => { const ix = rwIndex(j), m = {}; if (idf in ix && nf in ix) for (const r of ((j && j.Rows) || [])) if (r[ix[idf]] != null) m[String(r[ix[idf]])] = String(r[ix[nf]] == null ? '' : r[ix[nf]]).trim(); return m; };
    rwNamesCache = { at: Date.now(), types: map(t, 'InventoryTypeId', 'InventoryType'), cats: map(c, 'CategoryId', 'Category') };
    return rwNamesCache;
  } catch (e) { return { types: {}, cats: {} }; }
}

// r19: the show's ship date as Airtable has it. RentalWorks' own Ship Date on an order is often out of step with the
// real truck day (Iq, 2026-12-03), so the page shows this one and uses RentalWorks' only to remind him to fix it.
// Events are matched by quote number = order number, so only a show's main order gets a date. One read-only Airtable
// call per fresh answer; it never fails or holds up the order: blank when there is no match, an error, or no reply in 4 s.
const RW_SHIP_WAIT_MS = 4000;
async function rwShowShip(env, orderNo) {
  let timer;
  try {
    const q = '/' + EVENTS_TABLE + '?' + qs({ filterByFormula: "{QuoteNumber(string)}='" + orderNo + "'", maxRecords: 1, 'fields[]': ['Booth Ship Date'] });
    const slow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('slow')), RW_SHIP_WAIT_MS); });
    const j = await Promise.race([at(env, q), slow]);
    const v = String((j && j.records && j.records[0] && j.records[0].fields && j.records[0].fields['Booth Ship Date']) || '');
    return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '';
  } catch (e) { return ''; } finally { clearTimeout(timer); }
}

// Order number → the row RentalWorks returns for it (exact match only).
async function rwFindOrder(env, orderNo) {
  const v = await rwApi(env, '/api/v1/orderstatus/validateorder/browse', rwBrowse('OrderStatus', {
    pagesize: '5', searchfieldoperators: ['='], searchfields: ['OrderNumber'], searchfieldvalues: [orderNo], searchfieldtypes: ['text']
  }));
  const vi = rwIndex(v);
  const hit = ((v && v.Rows) || []).find(r => String(r[vi.OrderNumber]) === orderNo);
  if (!hit) throw rwFail('RentalWorks has no order ' + orderNo + ' that this sign-in can see.', 404);
  return { vi, hit };
}

async function rwOrderStatus(env, orderNo) {
  const { vi, hit } = await rwFindOrder(env, orderNo);
  const orderId = String(hit[vi.OrderId] || '');
  if (!/^[A-Za-z0-9]{4,24}$/.test(orderId)) throw rwFail('RentalWorks returned an order id in a shape this worker does not know.', 502);

  const [head, grid, names, showShip] = await Promise.all([
    rwApi(env, '/api/v1/orderstatus/headerdetail/' + orderId),
    rwApi(env, '/api/v1/orderstatussummary/browse', rwBrowse('OrderStatusSummaryGrid', {
      orderby: 'OrderBy asc', miscfields: { OrderId: { datafield: 'OrderId', value: orderId } },
      uniqueids: { OrderId: orderId }, filterfields: { Status: 'ALL' }
    })),
    rwNames(env),
    rwShowShip(env, orderNo)
  ]);

  const gi = rwIndex(grid);
  const missing = ['ICode', 'Description', 'QuantityOrdered', 'StagedQuantity', 'OutQuantity', 'NotYetStagedQuantity', 'ItemClass', 'NestingLevel'].filter(f => !(f in gi));
  if (missing.length || !Array.isArray(grid.Rows)) throw rwFail('RentalWorks changed its Order Status columns (missing: ' + (missing.join(', ') || 'rows') + '). The worker needs an update.', 502);
  const num = (r, f) => (f in gi) ? (Number(r[gi[f]]) || 0) : 0;
  const str = (r, f) => (f in gi && r[gi[f]] != null) ? String(r[gi[f]]).trim() : '';
  const rows = grid.Rows.map(r => [
    str(r, 'ICode'), str(r, 'Description'), num(r, 'QuantityOrdered'), num(r, 'StagedQuantity'), num(r, 'OutQuantity'), num(r, 'InQuantity'),
    num(r, 'NotYetStagedQuantity'), str(r, 'ItemClass'), str(r, 'RecType'), num(r, 'NestingLevel'), str(r, 'Vendor'), num(r, 'SubQuantity'), num(r, 'WarehouseInQuantity'),
    names.types[str(r, 'InventoryTypeId')] || '', names.cats[str(r, 'CategoryId')] || ''
  ]);
  const h = head || {}, hs = k => (h[k] == null ? '' : String(h[k]));
  return {
    ok: true, order: orderNo, fetchedAt: new Date().toISOString(),
    header: {
      description: hs('Description'), status: hs('Status'), deal: hs('Deal'), warehouse: hs('Warehouse'),
      pickDate: hs('PickDate'), pickTime: hs('PickTime'), startDate: hs('EstimatedStartDate'), startTime: hs('EstimatedStartTime'),
      stopDate: hs('EstimatedStopDate'), stopTime: hs('EstimatedStopTime'), shipDate: hs('ShipDate'), showShip
    },
    cols: RW_ROW_COLS, rows, serverVersion: String(grid.ServerVersion || '')
  };
}

// One order, reusing the last answer for 45 s.
const rwKey = (env, k) => env.rwScope ? env.rwScope + '|' + k : k;      // r24: a PM's answers never meet the PIN's or another PM's
async function rwStatusCached(env, order, fresh) {
  const saved = rwAnswers.get(rwKey(env, order));
  if (saved && !fresh && Date.now() - saved.at < RW_CACHE_MS) return Object.assign({}, saved.body, { cached: true });
  const body = await rwOrderStatus(env, order);
  rwAnswers.set(rwKey(env, order), { at: Date.now(), body });
  while (rwAnswers.size > 20) rwAnswers.delete(rwAnswers.keys().next().value);
  return body;
}

// r18: the other orders on the same RentalWorks deal (a show usually has several: main booth, adds, a second booth).
const RW_DEAL_MS = 5 * 60 * 1000;
const rwDeals = new Map();                // order number → { at, body }
// ── r22: show lists kept in KV ──
// Measured 2026-12-03 in RentalWorks itself: finding one big order takes about 3 seconds and listing its deal 5 to 7 more
// (asking for fewer fields is refused with HTTP 400), so the first open of a show cost 9 to 12 seconds on every device.
// Every list read from RentalWorks is now also kept in KV: DASH_NOTES key rw_shows = { shows: { <dealId>: { at, body } } }, 40 shows, 14 days.
// Two uses. Both are optional, and any KV trouble falls back to exactly what r21 did:
//  1. /rw/deal?order=N&saved=1 answers from that copy at once, with `saved: <ISO time it was read>`. The page shows it as a saved
//     list and asks again without saved=1 for the live one. A plain /rw/deal never answers from KV.
//  2. A live read of an order whose deal is in the copy goes straight to "list the deal" and skips "find the order".
// One key for all shows (read, change, write): two shows saved in the same instant can lose one of the two writes. It is a
// convenience copy, so the cost is one slow open; nothing else reads it.
const RW_SHOWS_KEY = 'rw_shows', RW_SHOWS_MAX = 40, RW_SHOWS_MS = 14 * 24 * 3600 * 1000, RW_SHOWS_REWRITE_MS = 15 * 60 * 1000;
const RW_DEALID_RE = /^[A-Za-z0-9]{4,24}$/;
const rwShowsKey = env => env.rwScope ? RW_SHOWS_KEY + ':' + env.rwScope : RW_SHOWS_KEY;     // r24
async function rwShowsLoad(env) {
  let j = null; try { j = JSON.parse((await env.DASH_NOTES.get(rwShowsKey(env))) || '{}'); } catch (e) { j = null; }
  if (!j || typeof j.shows !== 'object' || !j.shows || Array.isArray(j.shows)) j = { shows: {} };
  const now = Date.now();
  for (const k of Object.keys(j.shows)) { const s = j.shows[k]; if (!RW_DEALID_RE.test(k) || !s || !s.body || !Array.isArray(s.body.orders) || !(now - s.at < RW_SHOWS_MS)) delete j.shows[k]; }
  return j;
}
function rwShowOf(j, orderNo) {
  for (const k of Object.keys(j.shows)) if (j.shows[k].body.orders.some(o => o && o.order === orderNo)) return { dealId: k, at: j.shows[k].at, body: j.shows[k].body };
  return null;
}
async function rwShowsSave(env, dealId, body) {
  const j = await rwShowsLoad(env), was = j.shows[dealId], now = Date.now();
  // An unchanged list is written again only every 15 minutes: `at` (the "saved" time the page shows) stays close to the last
  // time RentalWorks confirmed it, and KV writes stay far below the plan's daily allowance.
  if (was && now - was.at < RW_SHOWS_REWRITE_MS && was.body.deal === body.deal && JSON.stringify(was.body.orders) === JSON.stringify(body.orders)) return;
  j.shows[dealId] = { at: now, body: { ok: true, deal: body.deal, orders: body.orders } };
  for (const k of Object.keys(j.shows).sort((x, y) => j.shows[y].at - j.shows[x].at).slice(RW_SHOWS_MAX)) delete j.shows[k];
  await env.DASH_NOTES.put(rwShowsKey(env), JSON.stringify(j));
}
async function rwDealOrders(env, orderNo, wantSaved) {
  const saved = rwDeals.get(rwKey(env, orderNo));
  if (saved && Date.now() - saved.at < RW_DEAL_MS) return saved.body;
  let known = null;                                           // r22: what KV holds for this order's show, if anything
  if (env.DASH_NOTES) { try { known = rwShowOf(await rwShowsLoad(env), orderNo); } catch (e) { known = null; } }
  if (wantSaved && known) return Object.assign({}, known.body, { order: orderNo, saved: new Date(known.at).toISOString() });
  const cell = (r, ix, f) => (f in ix && r[ix[f]] != null) ? String(r[ix[f]]).trim() : '';
  // r21: the same lookup already names each order's warehouse (Warehouse "Nashville", WarehouseCode "TN"); pass it on. Empty when RentalWorks sends none.
  const one = (r, ix, no) => ({ order: no, description: cell(r, ix, 'Description'), status: cell(r, ix, 'Status'), warehouse: cell(r, ix, 'Warehouse').slice(0, 60), wh: cell(r, ix, 'WarehouseCode').slice(0, 12) });
  const listDeal = async dealId => {
    const d = await rwApi(env, '/api/v1/orderstatus/validateorder/browse', rwBrowse('OrderStatus', {
      pagesize: '60', searchfieldoperators: ['='], searchfields: ['DealId'], searchfieldvalues: [dealId], searchfieldtypes: ['text']
    }));
    const di = rwIndex(d);
    const rows = ((d && d.Rows) || []).filter(r => cell(r, di, 'DealId') === dealId && /^\d{4,8}$/.test(cell(r, di, 'OrderNumber')));
    const mine = rows.find(r => cell(r, di, 'OrderNumber') === orderNo);
    return { has: !!mine, deal: mine ? cell(mine, di, 'Deal') : '', list: rows.map(r => one(r, di, cell(r, di, 'OrderNumber'))) };
  };
  let orders = null, deal = '', dealId = '';
  if (known) {                                                // r22: the deal is known, so ask for its list directly (one RentalWorks call, not two)
    const l = await listDeal(known.dealId);
    if (l.has) { orders = l.list; deal = l.deal; dealId = known.dealId; }      // not on that deal any more: fall through and find it the long way
  }
  if (!orders) {
    const { vi, hit } = await rwFindOrder(env, orderNo);
    dealId = cell(hit, vi, 'DealId'); deal = cell(hit, vi, 'Deal');
    orders = [one(hit, vi, orderNo)];
    if (RW_DEALID_RE.test(dealId)) { const l = await listDeal(dealId); if (l.has) orders = l.list; }
  }
  orders.sort((a, b) => Number(b.order) - Number(a.order));
  const body = { ok: true, order: orderNo, deal, orders };
  const at = Date.now();
  for (const o of orders) rwDeals.set(rwKey(env, o.order), { at, body: Object.assign({}, body, { order: o.order }) });      // r22: any order on the show finds the same answer for 5 minutes
  rwDeals.set(rwKey(env, orderNo), { at, body });
  while (rwDeals.size > 300) rwDeals.delete(rwDeals.keys().next().value);
  if (env.DASH_NOTES && RW_DEALID_RE.test(dealId)) { try { await rwShowsSave(env, dealId, body); } catch (e) {} }     // never fails the request
  return body;
}

// ── r23: "My shows" ──
const RW_MINE_MS = 5 * 60 * 1000, RW_MINE_KEY = 'rw_mine', RW_MINE_REWRITE_MS = 15 * 60 * 1000;
const rwMineMem = new Map();                                  // scope -> { at, body }. Only 'pin' in r23; a PM's scope in r24.
const rwCentral = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
function rwDay(v) {                                           // RentalWorks dates arrive as YYYY-MM-DD (seen 2026-12-04); accept M/D/YYYY too
  const s = String(v == null ? '' : v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
  return '';
}
// Iq, 2026-12-04: a show "should leave on load out date". Listed through its load-out day; with no load-out date, while its gear is due back.
const rwMineKeep = (strike, stop, today) => strike ? strike >= today : (!stop || stop >= today);
async function rwMineLive(env) {
  if (!env.rwPm && !(rwToken && Date.now() - rwToken.at < RW_TOKEN_TTL_MS)) await rwLogin(env);
  const uid = env.rwPm ? env.rwPm.id : (rwToken && rwToken.usersid);         // r24: a PM's id is the one their own token named at sign-in
  if (!uid) throw rwFail('RentalWorks did not say who is signed in.', 502);
  const now = Date.now(), today = rwCentral(now), yday = rwCentral(now - 86400000);
  const d = await rwApi(env, '/api/v1/orderstatus/validateorder/browse', rwBrowse('OrderStatus', {
    pagesize: '200', searchfieldoperators: ['=', '>='], searchfields: ['ProjectManagerId', 'EstimatedStopDate'],
    searchfieldvalues: [uid, yday], searchfieldtypes: ['text', 'date'], searchseparators: [',', ','], searchcondition: ['and', 'and']
  }));
  const ix = rwIndex(d), rows = (d && d.Rows) || [];
  const cell = (r, f) => (f in ix && r[ix[f]] != null) ? String(r[ix[f]]).trim() : '';
  const shows = new Map();
  for (const r of rows) {
    if (cell(r, 'ProjectManagerId') !== uid) continue;                 // never trust the search alone
    if (cell(r, 'Status').toUpperCase() === 'CANCELLED') continue;
    const no = cell(r, 'OrderNumber'), deal = cell(r, 'DealId');
    if (!/^\d{4,8}$/.test(no) || !RW_DEALID_RE.test(deal)) continue;
    const strike = rwDay(cell(r, 'StrikeDate')), stop = rwDay(cell(r, 'EstimatedStopDate')), load = rwDay(cell(r, 'LoadInDate'));
    if (!rwMineKeep(strike, stop, today)) continue;
    let s = shows.get(deal);
    if (!s) { s = { deal: cell(r, 'Deal').slice(0, 120), order: no, orders: 0, loadIn: '', strike: '', wh: [], travel: false }; shows.set(deal, s); }
    s.orders++;
    if (Number(no) > Number(s.order)) s.order = no;
    if (load && (!s.loadIn || load < s.loadIn)) s.loadIn = load;
    if (strike && strike > s.strike) s.strike = strike;
    const wh = cell(r, 'WarehouseCode').slice(0, 12); if (wh && !s.wh.includes(wh) && s.wh.length < 6) s.wh.push(wh);
    if (cell(r, 'ExhibitsTravelPm').toLowerCase() === 'true') s.travel = true;
  }
  const list = [...shows.values()].sort((a, b) => (a.loadIn ? 0 : 1) - (b.loadIn ? 0 : 1) || a.loadIn.localeCompare(b.loadIn) || a.deal.localeCompare(b.deal));
  const body = { ok: true, fetchedAt: new Date(now).toISOString(), shows: list };
  const total = Number(d && d.TotalRows);
  if (total > rows.length) body.more = true;
  return body;
}
// ── r25: whose show it is comes from Airtable ──
const RW_EMAIL_RE = /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9][a-z0-9.-]{0,62}\.[a-z]{2,24}$/;     // nothing that could leave the quotes of a formula
const RW_AT_WAIT_MS = 6000, RW_MINE_CHECK_MAX = 12;
const rwEmailMem = new Map();                                 // scope -> the email on that RentalWorks account, this instance only
// The email RentalWorks holds for whoever is signed in. Asked directly, never through rwApi: a refusal here must not end a PM's sign-in.
async function rwEmail(env) {
  const scope = env.rwScope || 'pin';
  if (rwEmailMem.has(scope)) return rwEmailMem.get(scope);
  let email = env.rwPm ? String(env.rwPm.email || '') : '';
  if (!RW_EMAIL_RE.test(email)) {
    if (!env.rwPm && !(rwToken && Date.now() - rwToken.at < RW_TOKEN_TTL_MS)) await rwLogin(env);
    const token = env.rwPm ? env.rwPm.token : rwToken.value;
    const r = await rwFetch('/api/v1/account/session', { method: 'GET', headers: { 'Accept': 'application/json', 'Authorization': 'Bearer ' + token, 'X-Requested-With': 'XMLHttpRequest' } });
    if (!r.ok) return '';
    let s = null; try { s = await r.json(); } catch (e) { s = null; }
    email = String((s && s.webUser && s.webUser.email) || '').trim().toLowerCase();
    if (!RW_EMAIL_RE.test(email)) return '';
    if (env.rwPm && env.DASH_NOTES) { try { const j = await rwPmsLoad(env); if (j.pms[env.rwPm.id]) { j.pms[env.rwPm.id].email = email; await rwPmsSave(env, j); } } catch (e) {} }
  }
  rwEmailMem.set(scope, email);
  while (rwEmailMem.size > 50) rwEmailMem.delete(rwEmailMem.keys().next().value);
  return email;
}
async function rwMineAirtable(env, email) {
  if (!RW_EMAIL_RE.test(email)) return null;
  const now = Date.now(), today = rwCentral(now);
  // Airtable narrows (its TODAY() is UTC, so the window is left wide); the exact rules are applied again below.
  const formula = "AND(IS_AFTER({Timeline End},DATEADD(TODAY(),-3,'days')),FIND('" + email + "',LOWER(ARRAYJOIN({ProjectManager Email},','))),{Event Type}!='Cancelled',{Event Type}!='Cal')";
  const q = '/' + EVENTS_TABLE + '?' + qs({ filterByFormula: formula, pageSize: 100, 'fields[]': ['Name', 'QuoteNumber(string)', 'Load In', 'Load Out', 'Timeline End', 'ProjectManager Email', 'Event Type'] });
  let timer;
  const slow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('slow')), RW_AT_WAIT_MS); });
  let j; try { j = await Promise.race([at(env, q), slow]); } finally { clearTimeout(timer); }
  const one = v => String(Array.isArray(v) ? (v[0] == null ? '' : v[0]) : (v == null ? '' : v)).trim();
  const shows = [];
  for (const rec of (j && Array.isArray(j.records) ? j.records : [])) {
    const f = (rec && rec.fields) || {};
    const pms = [].concat(f['ProjectManager Email'] == null ? [] : f['ProjectManager Email']).map(x => String(x).trim().toLowerCase());
    if (!pms.includes(email)) continue;                       // never trust the search alone: FIND also matches inside a longer address
    const type = one(f['Event Type']);
    if (type === 'Cancelled' || type === 'Cal') continue;
    const name = one(f.Name).slice(0, 120);
    if (!name) continue;
    const strike = rwDay(one(f['Load Out'])), end = rwDay(one(f['Timeline End'])), load = rwDay(one(f['Load In']));
    if (!rwMineKeep(strike, end, today)) continue;            // Iq: a show "should leave on load out date"
    const no = one(f['QuoteNumber(string)']), order = /^\d{4,8}$/.test(no) ? no : '';
    const s = { deal: name, order, orders: 0, loadIn: load, strike: strike || end, wh: [], travel: false };
    if (!order) s.noOrder = true;
    shows.push(s);
  }
  shows.sort((a, b) => (a.loadIn ? 0 : 1) - (b.loadIn ? 0 : 1) || a.loadIn.localeCompare(b.loadIn) || a.deal.localeCompare(b.deal));
  // Is each show's number an order in RentalWorks yet? A quote that has not become one cannot be opened. Unknown stays openable.
  let ended = null;
  await Promise.all(shows.filter(s => s.order).slice(0, RW_MINE_CHECK_MAX).map(async s => {
    try { await rwFindOrder(env, s.order); }
    catch (e) { if (e && e.relogin) ended = e; else if (e && e.rwStatus === 404) s.noOrder = true; }
  }));
  if (ended) throw ended;
  const body = { ok: true, fetchedAt: new Date(now).toISOString(), src: 'airtable', shows };
  if (j && j.offset) body.more = true;
  return body;
}
// Airtable first. No email, an Airtable error, or nothing there for this person: RentalWorks' own Project Manager field, as in r24.
async function rwMineBest(env) {
  let viaAirtable = null;
  try { const email = await rwEmail(env); if (email) viaAirtable = await rwMineAirtable(env, email); }
  catch (e) { if (e && e.relogin) throw e; viaAirtable = null; }
  if (viaAirtable && viaAirtable.shows.length) return viaAirtable;
  const live = await rwMineLive(env); live.src = 'rw';
  return live;
}
async function rwMine(env, scope, wantSaved) {
  const kvKey = scope === 'pin' ? RW_MINE_KEY : RW_MINE_KEY + ':' + scope;     // r24: one KV key per PM
  let kept = {};
  if (env.DASH_NOTES) { try { kept = JSON.parse((await env.DASH_NOTES.get(kvKey)) || '{}') || {}; } catch (e) { kept = {}; } }
  const mine = kept[scope];
  if (wantSaved) return mine && mine.body ? Object.assign({}, mine.body, { saved: new Date(mine.at).toISOString() }) : null;
  const mem = rwMineMem.get(scope);
  if (mem && Date.now() - mem.at < RW_MINE_MS) return mem.body;
  const body = await rwMineBest(env);
  rwMineMem.set(scope, { at: Date.now(), body });
  if (env.DASH_NOTES) {
    const changed = !mine || JSON.stringify(mine.body && mine.body.shows) !== JSON.stringify(body.shows) || !!(mine.body && mine.body.more) !== !!body.more;
    if (changed || Date.now() - (mine.at || 0) > RW_MINE_REWRITE_MS) {
      try { kept[scope] = { at: Date.now(), body }; await env.DASH_NOTES.put(kvKey, JSON.stringify(kept)); } catch (e) {}      // never fails the request
    }
  }
  return body;
}

const rwJson = cors => (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const rwOrderParam = url => { const o = (url.searchParams.get('order') || '').trim(); return /^\d{4,8}$/.test(o) ? o : ''; };

// PIN side: /rw/status and /rw/deal for any order the RentalWorks sign-in can see.
async function handleRwStatus(request, url, env, cors) {
  const json = rwJson(cors);
  try {
    if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed' }, 405);
    if (!env.DASH_PIN) return json({ ok: false, error: 'This route needs the dashboard PIN to be set on the worker.' }, 503);
    if (url.pathname === '/rw/mine') {                        // r23
      const saved = url.searchParams.get('saved') === '1';
      const body = await rwMine(env, env.rwScope || 'pin', saved);
      return body ? json(body) : json({ ok: false, none: true, error: 'No saved list yet.' }, 404);
    }
    const order = rwOrderParam(url);
    if (!order) return json({ ok: false, error: 'Missing or invalid order number.' }, 400);
    if (url.pathname === '/rw/deal') return json(await rwDealOrders(env, order, url.searchParams.get('saved') === '1'));
    return json(await rwStatusCached(env, order, url.searchParams.get('fresh') === '1'));
  } catch (e) {
    return json(Object.assign({ ok: false, error: (e && e.message) || 'RentalWorks lookup failed.' }, e && e.relogin ? { relogin: true } : {}), (e && e.rwStatus) || 500);
  }
}

// ── Crew links (r18) ──
// A crew link is a 12-character code Iq makes from the Pull Status page (with the PIN). It opens Pull Status for the
// order numbers stored with it and nothing else: not the dashboard, not Airtable, not any other order. It ends on its
// own (14 days unless set otherwise) and Iq can switch it off at any time. Codes live in KV (DASH_NOTES, key rw_crew).
const RW_CREW_KEY = 'rw_crew';
const RW_CODE_RE = /^[A-HJ-NP-Z2-9]{12}$/;
async function rwCrewLoad(env) {
  let j; try { j = JSON.parse((await env.DASH_NOTES.get(RW_CREW_KEY)) || '{}'); } catch (e) { j = {}; }
  if (!j || typeof j.codes !== 'object' || !j.codes || Array.isArray(j.codes)) j = { codes: {} };
  const now = Date.now();
  for (const k of Object.keys(j.codes)) { const c = j.codes[k]; if (!RW_CODE_RE.test(k) || !c || !Array.isArray(c.orders) || !(c.exp > now)) delete j.codes[k]; }
  return j;
}
function rwNewCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';       // 32 symbols, no I, O, 0 or 1
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), x => abc[x % 32]).join('');
}
// r24: a link made by a signed-in PM carries owner: <their id>; a link made with the PIN has none. Each sees and switches off only their own.
const rwCrewOwner = env => env.rwScope || '';
const rwCrewMine = (env, c) => (c.owner || '') === rwCrewOwner(env);
const rwCrewList = (j, env) => Object.entries(j.codes).filter(([, c]) => !env || rwCrewMine(env, c)).map(([code, c]) => ({ code, label: c.label || '', orders: c.orders, created: new Date(c.created || 0).toISOString(), expires: new Date(c.exp).toISOString() })).sort((a, b) => b.created.localeCompare(a.created));

// PIN side: GET lists the links; POST { orders:[...], label, days } makes one; POST ?revoke=<code> switches one off.
async function handleRwCrewAdmin(request, url, env, cors) {
  const json = rwJson(cors);
  try {
    if (!env.DASH_PIN) return json({ ok: false, error: 'This route needs the dashboard PIN to be set on the worker.' }, 503);
    const j = await rwCrewLoad(env);
    if (request.method === 'GET') return json({ ok: true, codes: rwCrewList(j, env) });
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
    const revoke = (url.searchParams.get('revoke') || '').trim().toUpperCase();
    if (revoke) {
      if (!RW_CODE_RE.test(revoke)) return json({ ok: false, error: 'That is not a crew code.' }, 400);
      if (j.codes[revoke] && rwCrewMine(env, j.codes[revoke])) {           // r24: someone else's code is left alone, and nothing says it exists
        delete j.codes[revoke];
        await env.DASH_NOTES.put(RW_CREW_KEY, JSON.stringify(j));
      }
      return json({ ok: true, codes: rwCrewList(j, env) });
    }
    let body = null; try { body = JSON.parse(await request.text()); } catch (e) { body = null; }
    const orders = body && Array.isArray(body.orders) ? [...new Set(body.orders.map(o => String(o).trim()))] : [];
    if (!orders.length || orders.length > 12 || !orders.every(o => /^\d{4,8}$/.test(o))) return json({ ok: false, error: 'Give 1 to 12 order numbers.' }, 400);
    if (Object.keys(j.codes).length >= 40) return json({ ok: false, error: 'There are 40 crew links already. Switch some off first.' }, 409);
    const days = Math.max(1, Math.min(60, Math.round(Number(body.days) || 14)));
    const code = rwNewCode();
    j.codes[code] = Object.assign({ orders, label: String(body.label || '').slice(0, 80), created: Date.now(), exp: Date.now() + days * 86400000 }, rwCrewOwner(env) ? { owner: rwCrewOwner(env) } : {});
    await env.DASH_NOTES.put(RW_CREW_KEY, JSON.stringify(j));
    return json({ ok: true, code, link: url.origin + '/pull?c=' + code, codes: rwCrewList(j, env) });
  } catch (e) {
    return json(Object.assign({ ok: false, error: (e && e.message) || 'Could not update the crew links.' }, e && e.relogin ? { relogin: true } : {}), (e && e.rwStatus) || 500);
  }
}

// Crew side (no PIN): only /rw/crew/me, /rw/status and /rw/deal, only GET, only for the code's own orders.
async function handleRwCrew(request, url, env, cors) {
  const json = rwJson(cors);
  try {
    if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed' }, 405);
    const code = (url.searchParams.get('crew') || '').trim().toUpperCase();
    const entry = RW_CODE_RE.test(code) && env.DASH_NOTES ? (await rwCrewLoad(env)).codes[code] : null;
    if (!entry) return json({ ok: false, crew: true, error: 'This crew link is not valid any more. Ask for a new one.' }, 401);
    if (url.pathname === '/rw/crew/me') return json({ ok: true, label: entry.label || '', orders: entry.orders, expires: new Date(entry.exp).toISOString() });
    if (url.pathname === '/rw/mine') return json({ ok: false, error: 'A crew link cannot see this.' }, 403);       // r23
    if (url.pathname !== '/rw/status' && url.pathname !== '/rw/deal') return json({ ok: false, error: 'Not found' }, 404);
    const order = rwOrderParam(url);
    if (!order) return json({ ok: false, error: 'Missing or invalid order number.' }, 400);
    if (!entry.orders.includes(order)) return json({ ok: false, error: 'This crew link does not cover order ' + order + '.' }, 403);
    if (entry.owner) {                                        // r24: made by a signed-in PM: read RentalWorks as them
      const p = env.RW_VAULT_KEY ? (await rwPmsLoad(env)).pms[entry.owner] : null;
      if (!p) return json({ ok: false, crew: true, error: 'This crew link is not valid any more. Ask for a new one.' }, 401);
      env = await rwPmEnv(env, entry.owner, p);
    }
    if (url.pathname === '/rw/status') return json(await rwStatusCached(env, order, false));
    const d = await rwDealOrders(env, order, url.searchParams.get('saved') === '1');
    return json(Object.assign({}, d, { orders: d.orders.filter(o => entry.orders.includes(o.order)) }));
  } catch (e) {
    // r24: the crew's page must not be sent to a sign-in screen; it is the PM who made the link who has to sign in again
    if (e && e.relogin) return json({ ok: false, error: 'This link is paused: the project manager who made it needs to sign in to Pull Status again.' }, 503);
    return json({ ok: false, error: (e && e.message) || 'RentalWorks lookup failed.' }, (e && e.rwStatus) || 500);
  }
}

// ════════ r24: PM sign-in ════════
// Nothing here runs until the secret RW_VAULT_KEY (32 random bytes, base64) is set; without it /rw/signin answers 503 and a session
// header gets 401. KV DASH_NOTES key rw_pms = { pms: { <usersid>: { user, enc, sessions: [{ h, at, seen }], created, seen, tokAt, ended } } }.
//  enc: the PM's RentalWorks token sealed with AES-GCM 256 (new 12-byte iv each time, the id as additional data). Never the password.
//  sessions[].h: SHA-256 of the session the PM's device holds; 30 days from last use, 5 at most per PM.
//  ended: RentalWorks refused the token. The worker has nothing else to try; the PM signs in again.
const RW_PMS_KEY = 'rw_pms', RW_ID_RE = /^[A-Za-z0-9]{4,24}$/, RW_SESS_RE = /^Bearer pm_([A-Za-z0-9_-]{43})$/;
const RW_SESS_MAX = 5, RW_SESS_MS = 30 * 86400000, RW_SEEN_EVERY_MS = 60 * 60 * 1000;
const RW_RL_KEY = 'rw_signin_rl', RW_RL_MS = 15 * 60 * 1000, RW_RL_USER = 5, RW_RL_IP = 10;
const rwPmTok = new Map();                                    // id -> { enc, value }: the opened token, this instance only
const rwB64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
const rwUnB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rwHash = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
function rwRelogin() { const e = rwFail('RentalWorks ended your sign-in. Sign in again.', 401); e.relogin = true; return e; }
async function rwVaultKey(env) {
  let raw = null; try { raw = rwUnB64(String(env.RW_VAULT_KEY || '').trim()); } catch (e) { raw = null; }
  if (!raw || raw.length !== 32) throw rwFail('PM sign-in is not set up right on the worker: RW_VAULT_KEY must be 32 random bytes in base64.', 503);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function rwSeal(env, id, text) {
  const k = await rwVaultKey(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) }, k, new TextEncoder().encode(text)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return rwB64(out);
}
async function rwOpen(env, id, enc) {
  const k = await rwVaultKey(env), all = rwUnB64(enc);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: new TextEncoder().encode(id) }, k, all.slice(12)));
}
async function rwPmsLoad(env) {
  let j; try { j = JSON.parse((await env.DASH_NOTES.get(RW_PMS_KEY)) || '{}'); } catch (e) { j = {}; }
  if (!j || typeof j.pms !== 'object' || !j.pms || Array.isArray(j.pms)) j = { pms: {} };
  const now = Date.now();
  for (const [id, p] of Object.entries(j.pms)) {
    if (!RW_ID_RE.test(id) || !p || typeof p.enc !== 'string') { delete j.pms[id]; continue; }
    p.sessions = (Array.isArray(p.sessions) ? p.sessions : []).filter(s => s && /^[0-9a-f]{64}$/.test(s.h) && now - (s.seen || s.at || 0) < RW_SESS_MS);
  }
  return j;
}
const rwPmsSave = (env, j) => env.DASH_NOTES.put(RW_PMS_KEY, JSON.stringify(j));
async function rwPmEnded(env, id) {
  rwPmTok.delete(id);
  try { const j = await rwPmsLoad(env); if (j.pms[id]) { j.pms[id].ended = true; await rwPmsSave(env, j); } } catch (e) {}
}
// The env a PM's request runs with: the same bindings, plus whose token to use and the key every memory and KV copy is filed under.
async function rwPmEnv(env, id, p) {
  if (!p || p.ended) throw rwRelogin();
  let tok = rwPmTok.get(id);
  if (!tok || tok.enc !== p.enc) {
    let value = ''; try { value = await rwOpen(env, id, p.enc); } catch (e) { value = ''; }
    if (!value) throw rwRelogin();                            // tampered or sealed with another key: fail closed
    tok = { enc: p.enc, value }; rwPmTok.set(id, tok);
    while (rwPmTok.size > 50) rwPmTok.delete(rwPmTok.keys().next().value);
  }
  return Object.assign(Object.create(env), { rwScope: id, rwPm: { id, token: tok.value, email: typeof p.email === 'string' ? p.email : '' } });
}
async function rwPmFromHeader(request, env) {
  const m = RW_SESS_RE.exec(request.headers.get('Authorization') || '');
  if (!m) return null;
  const h = await rwHash(m[1]), j = await rwPmsLoad(env);
  for (const [id, p] of Object.entries(j.pms)) {
    const s = p.sessions.find(x => x.h === h);
    if (!s) continue;
    if (Date.now() - (s.seen || 0) > RW_SEEN_EVERY_MS) { s.seen = p.seen = Date.now(); try { await rwPmsSave(env, j); } catch (e) {} }
    return { id, p, h, j };
  }
  return null;
}
// Forget one PM: their record, sealed token, sessions, saved lists, memories and crew links.
async function rwPmForget(env, j, id) {
  delete j.pms[id]; await rwPmsSave(env, j);
  rwPmTok.delete(id); rwMineMem.delete(id); rwEmailMem.delete(id);
  for (const m of [rwAnswers, rwDeals]) for (const k of [...m.keys()]) if (k.startsWith(id + '|')) m.delete(k);
  try { await env.DASH_NOTES.delete(RW_SHOWS_KEY + ':' + id); } catch (e) {}
  try { await env.DASH_NOTES.delete(RW_MINE_KEY + ':' + id); } catch (e) {}
  try { const c = await rwCrewLoad(env); let n = 0; for (const [k, v] of Object.entries(c.codes)) if (v.owner === id) { delete c.codes[k]; n++; } if (n) await env.DASH_NOTES.put(RW_CREW_KEY, JSON.stringify(c)); } catch (e) {}
}
async function rwSignIn(request, env) {
  let body = null; try { body = JSON.parse(await request.text()); } catch (e) { body = null; }
  const user = body && typeof body.user === 'string' ? body.user.trim() : '';
  const pass = body && typeof body.password === 'string' ? body.password : '';
  if (!user || user.length > 80 || !pass || pass.length > 200) throw rwFail('Enter your RentalWorks username and password.', 400);
  // Attempts: at most 5 per username and 10 per network address in 15 minutes, so this page cannot be used to guess RentalWorks passwords.
  const now = Date.now(), uk = (await rwHash('u:' + user.toLowerCase())).slice(0, 24), ipk = (await rwHash('ip:' + (request.headers.get('CF-Connecting-IP') || '?'))).slice(0, 24);
  let rl; try { rl = JSON.parse((await env.DASH_NOTES.get(RW_RL_KEY)) || '{}') || {}; } catch (e) { rl = {}; }
  for (const g of ['u', 'ip']) { rl[g] = rl[g] && typeof rl[g] === 'object' ? rl[g] : {}; for (const k of Object.keys(rl[g])) { rl[g][k] = (Array.isArray(rl[g][k]) ? rl[g][k] : []).filter(t => now - t < RW_RL_MS); if (!rl[g][k].length) delete rl[g][k]; } }
  if ((rl.u[uk] || []).length >= RW_RL_USER || (rl.ip[ipk] || []).length >= RW_RL_IP) throw rwFail('Too many sign-in attempts. Try again in a few minutes.', 429);
  (rl.u[uk] = rl.u[uk] || []).push(now); (rl.ip[ipk] = rl.ip[ipk] || []).push(now);
  try { await env.DASH_NOTES.put(RW_RL_KEY, JSON.stringify(rl)); } catch (e) {}
  const r = await rwFetch('/api/v1/jwt', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify({ UserName: user, Password: pass }) });
  let a = null; try { a = await r.json(); } catch (e) { a = null; }
  if (!r.ok || !a || !a.access_token) {
    if (a && a.resetpassword) throw rwFail('RentalWorks wants this password reset: do that in RentalWorks, then sign in here.', 401);
    if (r.status >= 500) throw rwFail('RentalWorks did not answer. Try again in a minute.', 502);
    throw rwFail('RentalWorks did not accept that sign-in.', 401);
  }
  const token = String(a.access_token), id = rwWho(token);
  if (!id) throw rwFail('RentalWorks did not say who is signed in.', 502);
  delete rl.u[uk]; try { await env.DASH_NOTES.put(RW_RL_KEY, JSON.stringify(rl)); } catch (e) {}
  const j = await rwPmsLoad(env), p = j.pms[id] || { created: now, sessions: [] };
  p.user = user.slice(0, 80); p.enc = await rwSeal(env, id, token); p.tokAt = now; p.seen = now; p.ended = false; delete p.email;
  const session = rwB64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  p.sessions = p.sessions.concat({ h: await rwHash(session), at: now, seen: now }).sort((x, y) => y.seen - x.seen).slice(0, RW_SESS_MAX);
  j.pms[id] = p; await rwPmsSave(env, j);
  rwPmTok.delete(id); rwMineMem.delete(id); rwEmailMem.delete(id);
  return { ok: true, session: 'pm_' + session, user: p.user };
}
// A PM's requests: /rw/signin (no session yet), /rw/me, /rw/signout, and the read routes in their own scope.
async function handleRwPm(request, url, env, cors) {
  const json = rwJson(cors);
  try {
    if (!env.RW_VAULT_KEY || !env.DASH_NOTES) {
      if (url.pathname === '/rw/signin') return json({ ok: false, off: true, error: 'PM sign-in is not switched on yet.' }, 503);
      return json({ ok: false, relogin: true, error: 'PM sign-in is not switched on.' }, 401);
    }
    if (url.pathname === '/rw/signin') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      await rwVaultKey(env);                                  // a malformed secret says so before anyone's password is sent anywhere
      return json(await rwSignIn(request, env));
    }
    const who = await rwPmFromHeader(request, env);
    if (!who) return json({ ok: false, relogin: true, error: 'Sign in again.' }, 401);
    if (url.pathname === '/rw/me') return json({ ok: true, user: who.p.user, since: new Date(who.p.created || 0).toISOString(), ended: !!who.p.ended });
    if (url.pathname === '/rw/signout') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      if (url.searchParams.get('forget') === '1') { await rwPmForget(env, who.j, who.id); return json({ ok: true, forgot: true }); }
      who.p.sessions = who.p.sessions.filter(s => s.h !== who.h); await rwPmsSave(env, who.j);
      return json({ ok: true });
    }
    if (who.p.ended) return json({ ok: false, relogin: true, error: 'RentalWorks ended your sign-in. Sign in again.' }, 401);
    const penv = await rwPmEnv(env, who.id, who.p);
    if (url.pathname === '/rw/status' || url.pathname === '/rw/deal' || url.pathname === '/rw/mine') return await handleRwStatus(request, url, penv, cors);
    if (url.pathname === '/rw/crew') return await handleRwCrewAdmin(request, url, penv, cors);
    return json({ ok: false, error: 'Not found' }, 404);
  } catch (e) {
    return json(Object.assign({ ok: false, error: (e && e.message) || 'Sign-in failed.' }, e && e.relogin ? { relogin: true } : {}), (e && e.rwStatus) || 500);
  }
}
// PIN only: who has signed in, and switching one off. Rows are numbered for this answer; no id, session or token leaves the worker.
async function handleRwPms(request, url, env, cors) {
  const json = rwJson(cors);
  try {
    if (!env.RW_VAULT_KEY) return json({ ok: false, off: true, error: 'PM sign-in is not switched on. Set the RW_VAULT_KEY secret on the worker to switch it on.' }, 503);
    const j = await rwPmsLoad(env);
    const ids = Object.keys(j.pms).sort((a, b) => (j.pms[a].created || 0) - (j.pms[b].created || 0) || a.localeCompare(b));
    const list = () => ids.filter(id => j.pms[id]).map((id, i) => { const p = j.pms[id]; return { n: i + 1, user: p.user || '', since: new Date(p.created || 0).toISOString(), seen: new Date(p.seen || p.created || 0).toISOString(), devices: p.sessions.length, ended: !!p.ended }; });
    if (request.method === 'GET') return json({ ok: true, pms: list() });
    if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
    const n = Number(url.searchParams.get('revoke'));
    const id = Number.isInteger(n) && n >= 1 ? ids[n - 1] : '';
    const user = (url.searchParams.get('user') || '').trim();
    if (!id || (user && j.pms[id].user !== user)) return json({ ok: false, error: 'That list has changed. Look again.' }, 409);
    await rwPmForget(env, j, id);
    ids.splice(n - 1, 1);
    return json({ ok: true, pms: list() });
  } catch (e) {
    return json({ ok: false, error: (e && e.message) || 'Could not read who is signed in.' }, (e && e.rwStatus) || 500);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const url = new URL(request.url);

      // ═══ Temporary file serving (Airtable downloads from here — no PIN) ═══
      if (url.pathname.startsWith('/tmp/') && request.method === 'GET') {
        const fileKey = url.pathname.replace('/tmp/', '');
        return await handleTmpFile(fileKey, env, cors);
      }

      // ═══ Pull Status crew links (r18): a crew code opens the read-only RentalWorks routes for its own orders — no PIN, and nothing else ═══
      if (url.pathname.startsWith('/rw/') && url.searchParams.has('crew')) {
        return await handleRwCrew(request, url, env, cors);
      }

      // ═══ r24: PM sign-in, and a signed-in PM's own RentalWorks routes (a session header, never the PIN) ═══
      if (url.pathname.startsWith('/rw/') && (url.pathname === '/rw/signin' || /^Bearer pm_/.test(request.headers.get('Authorization') || ''))) {
        return await handleRwPm(request, url, env, cors);
      }

      // ═══ Everything else requires the PIN ═══
      if (!pinOk(url, env)) {
        return unauthorized(cors);
      }

      // ═══ RentalWorks order status (r17) — read-only; used only by the /pull page. See the block above `export default`. ═══
      if (url.pathname === '/rw/status' || url.pathname === '/rw/deal' || url.pathname === '/rw/mine') {
        return await handleRwStatus(request, url, env, cors);
      }
      if (url.pathname === '/rw/crew') {
        return await handleRwCrewAdmin(request, url, env, cors);
      }
      if (url.pathname === '/rw/pms') {                       // r24, PIN only
        return await handleRwPms(request, url, env, cors);
      }

      // ═══ Upload route ═══
      if (url.pathname === '/upload' && request.method === 'POST') {
        return await handleUpload(request, env, cors);
      }

      // ═══ Granola notes: GET reads the synced blob, POST stores it ═══
      // The daily sync (Claude session) POSTs matched notes here; the
      // dashboard GETs them. Personal to Iq — nothing touches Airtable.
      if (url.pathname === '/notes') {
        if (request.method === 'GET') {
          const blob = await env.DASH_NOTES.get('notes_index');
          return new Response(blob || '{"generatedAt":null,"shows":{},"unmatched":[]}', {
            status: 200, headers: { ...cors, 'Content-Type': 'application/json' }
          });
        }
        if (request.method === 'POST') {
          const body = await request.text();
          try { JSON.parse(body); } catch (e) {
            return new Response(JSON.stringify({ error: 'invalid JSON' }), {
              status: 400, headers: { ...cors, 'Content-Type': 'application/json' }
            });
          }
          await env.DASH_NOTES.put('notes_index', body);
          return new Response(JSON.stringify({ success: true, bytes: body.length }), {
            status: 200, headers: { ...cors, 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405, headers: { ...cors, 'Content-Type': 'application/json' }
        });
      }

      // ═══ Radar analyst catches: GET reads the blob, POST stores it ═══
      // Judgement-call catches written by a Claude run (things only reading the email
      // trail / calendar reveals). The page merges them with its own live checks.
      // Personal to Iq — nothing touches Airtable.
      if (url.pathname === '/radar') {
        if (request.method === 'GET') {
          const blob = await env.DASH_NOTES.get('radar_index');
          return new Response(blob || '{"generatedAt":null,"items":[]}', {
            status: 200, headers: { ...cors, 'Content-Type': 'application/json' }
          });
        }
        if (request.method === 'POST') {
          const body = await request.text();
          let parsed;
          try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
          if (!parsed || !Array.isArray(parsed.items)) {
            return new Response(JSON.stringify({ error: 'expected JSON with an items array' }), {
              status: 400, headers: { ...cors, 'Content-Type': 'application/json' }
            });
          }
          await env.DASH_NOTES.put('radar_index', body);
          return new Response(JSON.stringify({ success: true, items: parsed.items.length }), {
            status: 200, headers: { ...cors, 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405, headers: { ...cors, 'Content-Type': 'application/json' }
        });
      }

      // ═══ Flag state: what Iq did about each dashboard flag (resolved / snoozed / in progress + notes) ═══
      // GET returns the whole map. POST {items:{key:entry}} merges per key, newest `t` wins, so
      // phone and laptop can both write without clobbering each other. Nothing touches Airtable.
      if (url.pathname === '/flags') {
        const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json' } });
        let cur;
        try { cur = JSON.parse((await env.DASH_NOTES.get('flags_index')) || '{}'); } catch (e) { cur = {}; }
        if (!cur || typeof cur.items !== 'object' || !cur.items) cur = { items: {} };
        if (request.method === 'GET') return json(cur);
        if (request.method === 'POST') {
          const body = await request.text();
          if (body.length > 200000) return json({ error: 'too large' }, 413);
          let parsed;
          try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
          if (!parsed || typeof parsed.items !== 'object' || !parsed.items || Array.isArray(parsed.items)) {
            return json({ error: 'expected JSON with an items object' }, 400);
          }
          const ok = ['resolved', 'snoozed', 'progress', 'open'];
          for (const [k, v] of Object.entries(parsed.items)) {
            if (k.length > 400 || !v || typeof v !== 'object' || typeof v.t !== 'number' || !ok.includes(v.st)) continue;
            if (!cur.items[k] || v.t > (cur.items[k].t || 0)) cur.items[k] = v;
          }
          const cutoff = Date.now() - 180 * 86400000;   // forget choices untouched for six months
          for (const k of Object.keys(cur.items)) if ((cur.items[k].t || 0) < cutoff) delete cur.items[k];
          cur.updatedAt = new Date().toISOString();
          await env.DASH_NOTES.put('flags_index', JSON.stringify(cur));
          return json(cur);
        }
        return json({ error: 'Method not allowed' }, 405);
      }

      // ═══ Time tracking drafts (t1): hours typed on the Show Hours page, held until Iq pushes them ═══
      // One KV entry per show ("tt_<eventId>"). GET returns { items }. POST { items: { "<positionId>|YYYY-MM-DD": entry } }
      // merges per key, newest `t` wins, so phone and laptop agree. Optional choices: { "<positionId>": { v: "track"|"ignore", t } },
      // merged the same way. An entry is { s, e, c, n, t, rec?, del? };
      // del marks a draft that was cleared or pushed. Nothing here touches Airtable.
      if (url.pathname === '/timedrafts') {
        const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json' } });
        const eventId = url.searchParams.get('eventId') || '';
        if (!/^rec[A-Za-z0-9]{14}$/.test(eventId)) return json({ error: 'missing or invalid eventId' }, 400);
        const kvKey = 'tt_' + eventId;
        let cur;
        try { cur = JSON.parse((await env.DASH_NOTES.get(kvKey)) || '{}'); } catch (e) { cur = {}; }
        if (!cur || typeof cur.items !== 'object' || !cur.items) cur = { items: {} };
        if (typeof cur.choices !== 'object' || !cur.choices) cur.choices = {};   // t1.2: track / ignore answers for named positions marked Empty
        if (request.method === 'GET') return json(cur);
        if (request.method === 'POST') {
          const body = await request.text();
          if (body.length > 200000) return json({ error: 'too large' }, 413);
          let parsed;
          try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
          if (!parsed || typeof parsed.items !== 'object' || !parsed.items || Array.isArray(parsed.items)) {
            return json({ error: 'expected JSON with an items object' }, 400);
          }
          if (parsed.choices && typeof parsed.choices === 'object' && !Array.isArray(parsed.choices)) {
            for (const [k, v] of Object.entries(parsed.choices)) {
              if (!/^rec[A-Za-z0-9]{14}$/.test(k) || !v || typeof v !== 'object' || typeof v.t !== 'number' || (v.v !== 'track' && v.v !== 'ignore')) continue;
              if (!cur.choices[k] || v.t > (cur.choices[k].t || 0)) cur.choices[k] = { v: v.v, t: v.t };
            }
          }
          const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
          for (const [k, v] of Object.entries(parsed.items)) {
            if (!/^rec[A-Za-z0-9]{14}\|\d{4}-\d{2}-\d{2}$/.test(k) || !v || typeof v !== 'object' || typeof v.t !== 'number') continue;
            if (cur.items[k] && v.t <= (cur.items[k].t || 0)) continue;
            if (v.del === true) { cur.items[k] = { del: true, t: v.t }; continue; }
            if (!hm.test(v.s) || !hm.test(v.e)) continue;
            const clean = { s: v.s, e: v.e, c: Math.max(0, Math.min(24, Math.round(Number(v.c) || 0))), n: String(v.n || '').slice(0, 4000), t: v.t };
            if (typeof v.rec === 'string' && /^rec[A-Za-z0-9]{14}$/.test(v.rec)) clean.rec = v.rec;
            cur.items[k] = clean;
          }
          const cutoff = Date.now() - 60 * 86400000;   // cleared / pushed markers are forgotten after two months
          for (const k of Object.keys(cur.items)) if (cur.items[k].del && (cur.items[k].t || 0) < cutoff) delete cur.items[k];
          cur.updatedAt = new Date().toISOString();
          await env.DASH_NOTES.put(kvKey, JSON.stringify(cur));
          return json(cur);
        }
        return json({ error: 'Method not allowed' }, 405);
      }

      // ═══ InfoDoc (r14): prepare and send the PM InfoDoc email from the dashboard ═══
      // Mirrors the Airtable interface flow step for step: a record in "Send Infodoc Email" (Airtable's
      // own "InfoDoc Create Email" automation composes To/CC/Subject/Body), then the same POST to the
      // Power Automate flow that the "InfoDoc Send Email" button makes, then Email Sent on the record
      // and Infodoc Email Sent on the Event — only after the flow accepted the message.
      // The flow URL lives only in the INFODOC_FLOW_URL secret. From is always INFODOC_FROM (Iq).
      // test=1 sends To/CC = Iq only with a TEST subject and marks nothing in Airtable.
      if (url.pathname === '/infodoc/status' || url.pathname === '/infodoc/prepare' || url.pathname === '/infodoc/send') {
        const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json' } });
        const wantGet = url.pathname === '/infodoc/status';
        if (request.method !== (wantGet ? 'GET' : 'POST')) return json({ error: 'Method not allowed' }, 405);
        const eventId = url.searchParams.get('eventId') || '';
        if (!/^rec[A-Za-z0-9]{14}$/.test(eventId)) return json({ error: 'missing or invalid eventId' }, 400);
        try {
          if (wantGet) return json(await infodocStatus(env, eventId));
          if (url.pathname === '/infodoc/prepare') return json(await infodocPrepare(env, eventId, url.searchParams.get('force') === '1'));
          const recordId = url.searchParams.get('recordId') || '';
          if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) return json({ error: 'missing or invalid recordId' }, 400);
          return json(await infodocSend(env, eventId, recordId, url.searchParams.get('test') === '1'));
        } catch (e) {
          return json({ error: e.message, blocks: e.blocks || undefined }, e.status || 500);
        }
      }

      // ═══ Delete a file record (Files table ONLY — cannot touch any other table) ═══
      if (url.pathname === '/delete-file' && request.method === 'POST') {
        const id = url.searchParams.get('id');
        if (!id || !/^rec[A-Za-z0-9]{14}$/.test(id)) {
          return new Response(JSON.stringify({ error: 'missing or invalid record id' }), {
            status: 400, headers: { ...cors, 'Content-Type': 'application/json' }
          });
        }
        const delRes = await fetch('https://api.airtable.com/v0/' + ALLOWED_BASE + '/' + FILES_TABLE + '/' + id, {
          method: 'DELETE',
          headers: { 'Authorization': 'Bearer ' + env.AIRTABLE_PAT }
        });
        const delBody = await delRes.text();
        return new Response(delBody, {
          status: delRes.status, headers: { ...cors, 'Content-Type': 'application/json' }
        });
      }

      // ═══ Standard Airtable proxy ═══
      const airtablePath = url.pathname;

      if (!airtablePath.startsWith('/v0/' + ALLOWED_BASE)) {
        return new Response(JSON.stringify({ error: 'Forbidden: invalid base' }), {
          status: 403, headers: { ...cors, 'Content-Type': 'application/json' }
        });
      }

      if (!['GET', 'POST', 'PATCH'].includes(request.method)) {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405, headers: { ...cors, 'Content-Type': 'application/json' }
        });
      }

      // Strip the PIN before forwarding to Airtable
      url.searchParams.delete('key');
      const airtableUrl = 'https://api.airtable.com' + airtablePath + url.search;
      const headers = {
        'Authorization': 'Bearer ' + env.AIRTABLE_PAT,
        'Content-Type': 'application/json',
      };

      const fetchOptions = { method: request.method, headers };
      if (request.method === 'POST' || request.method === 'PATCH') {
        fetchOptions.body = await request.text();
      }

      const response = await fetch(airtableUrl, fetchOptions);
      const body = await response.text();

      return new Response(body, {
        status: response.status,
        headers: { ...cors, 'Content-Type': 'application/json' }
      });

    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500, headers: { ...cors, 'Content-Type': 'application/json' }
      });
    }
  }
};
