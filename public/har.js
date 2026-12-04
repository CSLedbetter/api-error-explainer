// Sanitizes and summarizes a HAR file entirely in the browser. Nothing in this file talks to a server.
//
// A HAR file records every request a page made, with headers, cookies and bodies, so it usually holds
// session cookies, tokens and (in a patient or customer portal) personal data. Sanitizing is not optional:
// every HAR goes through sanitizeHar() before it is shown, summarized, downloaded or sent anywhere.
// Request IDs, status codes, timings and URLs paths are kept, because those are what an escalation needs.

export const REDACTED = '[REDACTED]';

// Headers whose value is always a secret.
const SECRET_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'api-key', 'apikey',
  'x-auth-token', 'x-access-token', 'x-refresh-token', 'x-csrf-token', 'x-xsrf-token', 'csrf-token',
  'x-amz-security-token', 'x-goog-api-key', 'x-session-id', 'x-sfdc-session',
]);
// Headers that look secret by name but are what support needs to trace a request. Never redacted.
const KEEP_HEADERS = new Set([
  'request-id', 'x-request-id', 'x-amzn-requestid', 'x-amz-request-id', 'x-amz-cf-id', 'cf-ray',
  'x-correlation-id', 'x-trace-id', 'traceparent', 'x-datadog-trace-id', 'x-b3-traceid', 'x-cloud-trace-context',
  'anthropic-organization-id', 'content-type', 'content-length', 'cache-control', 'user-agent',
  'www-authenticate', 'access-control-allow-credentials', 'access-control-allow-headers', 'access-control-expose-headers',
]);
// Any other header (or JSON key, or query parameter) whose name contains one of these is treated as a secret.
const SECRET_NAME = /(token|secret|passw|pwd|session|sid$|auth|api[-_]?key|signature|^sig$|credential|cookie|saml(request|response)|relaystate|^code$|^state$|nonce|otp|^pin$)/i;
// Names that carry personal or patient data. Redacted wherever they appear as a JSON key, form field or query parameter.
const PERSONAL_NAME = /^(first|last|middle|full|given|family|patient|user)?[-_]?(name|names)$|^(e[-_]?mail|email[-_]?address|phone|mobile|tel|telephone|fax|ssn|social|dob|date[-_]?of[-_]?birth|birth[-_]?date|birthdate|mrn|medical[-_]?record[-_]?(number|no|id)?|patient[-_]?id|member[-_]?id|insurance[-_]?(id|number)|policy[-_]?number|address|address[-_]?line[-_]?\d|street|city|zip|zip[-_]?code|postal[-_]?code|diagnosis|icd[-_]?10|username|login)$/i;

// Patterns scrubbed from any free text that survives (URLs, error bodies, page titles).
const PATTERNS = [
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['api_key', /\bsk-ant-[A-Za-z0-9_-]{8,}/g],
  ['api_key', /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g],
  ['api_key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ['ssn', /\b\d{3}-\d{2}-\d{4}\b/g],
  ['phone', /(?<![\w.-])(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/g],
];

const MAX_ERROR_BODY = 4000; // characters of an error response body kept in the sanitized file

export function isHar(value) {
  return !!(value && typeof value === 'object' && value.log && Array.isArray(value.log.entries));
}

// Returns { har, report } where har is a sanitized deep copy and report counts what was removed.
// report.leaks lists any original secret value still found in the output; it should always be empty.
export function sanitizeHar(input) {
  const original = typeof input === 'string' ? JSON.parse(input) : input;
  if (!isHar(original)) throw new Error('That file is not a HAR file (no log.entries found).');
  const har = structuredClone(original);
  const ctx = { counts: {}, secrets: new Set(), personal: new Set() };

  for (const page of har.log.pages || []) {
    if (typeof page.title === 'string') page.title = scrubText(page.title, ctx);
  }
  for (const e of har.log.entries) {
    const req = e.request || {};
    const res = e.response || {};
    req.headers = scrubHeaders(req.headers, ctx);
    res.headers = scrubHeaders(res.headers, ctx);
    req.cookies = scrubCookies(req.cookies, ctx);
    res.cookies = scrubCookies(res.cookies, ctx);
    if (typeof req.url === 'string') req.url = scrubUrl(req.url, ctx);
    if (Array.isArray(req.queryString)) req.queryString = req.queryString.map((p) => scrubPair(p, ctx, 'query_param'));
    if (typeof res.redirectURL === 'string' && res.redirectURL) res.redirectURL = scrubUrl(res.redirectURL, ctx);
    if (req.postData) scrubPostData(req.postData, ctx);
    if (res.content) scrubContent(res.content, res.status, ctx);
    // Chrome-only fields that can hold call stacks with full URLs or connection details.
    delete e._initiator;
    delete e._securityDetails;
  }

  // Second pass: a value removed in one place can still sit somewhere else, such as a patient ID in a URL path
  // or a token echoed in an error message. Remove every remaining copy of anything the first pass removed.
  let out = JSON.stringify(har);
  for (const s of [...ctx.secrets].sort((a, b) => b.length - a.length)) {
    const escaped = JSON.stringify(s).slice(1, -1);
    if (!out.includes(escaped)) continue;
    const n = out.split(escaped).length - 1;
    out = out.split(escaped).join(REDACTED);
    count(ctx, 'second_pass', n);
  }
  for (const w of [...ctx.personal].sort((a, b) => b.length - a.length)) {
    const escaped = JSON.stringify(w).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'g');
    const n = (out.match(re) || []).length;
    if (n) { out = out.replace(re, REDACTED); count(ctx, 'second_pass', n); }
  }
  let clean;
  try { clean = JSON.parse(out); } catch { clean = har; out = JSON.stringify(har); } // never return broken JSON
  const leaks = [...ctx.secrets].filter((s) => out.includes(JSON.stringify(s).slice(1, -1))).length;
  return { har: clean, report: { counts: ctx.counts, total: Object.values(ctx.counts).reduce((a, b) => a + b, 0), leaks } };
}

function count(ctx, kind, n = 1) { ctx.counts[kind] = (ctx.counts[kind] || 0) + n; }
function remember(ctx, value, personal = false) {
  if (typeof value !== 'string') return;
  // Personal values can be short (a first name, a city), so they are kept down to 3 characters
  // and later matched as whole words only.
  if (personal && ctx.personal) {
    const v = value.trim();
    if (v.length >= 3) ctx.personal.add(v);
    for (const w of v.split(/\s+/)) if (w.length >= 4 && w !== v) ctx.personal.add(w);
  }
  // Remember the whole value and, for cookie-style strings, each piece, so the leak check is thorough.
  for (const v of [value, ...value.split(/[;,&]\s*/).map((p) => p.split('=').slice(1).join('='))]) {
    const t = v && v.trim();
    if (t && t.length >= 8) ctx.secrets.add(t);
  }
}

function scrubHeaders(headers, ctx) {
  if (!Array.isArray(headers)) return headers;
  return headers.map((h) => {
    const name = String(h.name || '').toLowerCase();
    if (KEEP_HEADERS.has(name)) return { ...h, value: scrubText(String(h.value ?? ''), ctx) };
    if (SECRET_HEADERS.has(name) || SECRET_NAME.test(name)) {
      remember(ctx, h.value);
      count(ctx, name === 'cookie' || name === 'set-cookie' ? 'cookie_header' : 'secret_header');
      return { ...h, value: REDACTED };
    }
    if (name === 'referer' || name === 'location' || name === 'origin') return { ...h, value: scrubUrl(String(h.value || ''), ctx) };
    return { ...h, value: scrubText(String(h.value ?? ''), ctx) };
  });
}

function scrubCookies(cookies, ctx) {
  if (!Array.isArray(cookies)) return cookies;
  if (cookies.length) count(ctx, 'cookie', cookies.length);
  return cookies.map((c) => { remember(ctx, c.value); return { ...c, value: REDACTED }; });
}

function scrubPair(p, ctx, kind) {
  const name = String(p.name || '');
  if (SECRET_NAME.test(name)) { remember(ctx, p.value); count(ctx, kind); return { ...p, value: REDACTED }; }
  if (PERSONAL_NAME.test(name)) { remember(ctx, p.value, true); count(ctx, 'personal_field'); return { ...p, value: REDACTED }; }
  return typeof p.value === 'string' ? { ...p, value: scrubText(p.value, ctx) } : p;
}

export function scrubUrl(url, ctx = { counts: {}, secrets: new Set() }) {
  let u;
  try { u = new URL(url); } catch { return scrubText(url, ctx); }
  if (u.username || u.password) { remember(ctx, u.password); u.username = ''; u.password = ''; count(ctx, 'url_credentials'); }
  const params = [...u.searchParams.entries()];
  if (params.length) {
    const clean = params.map(([name, value]) => scrubPair({ name, value }, ctx, 'query_param'));
    u.search = clean.map((p) => `${encodeURIComponent(p.name)}=${p.value === REDACTED ? REDACTED : encodeURIComponent(p.value)}`).join('&');
  }
  if (u.hash.length > 1) {
    // OAuth implicit flows put tokens in the fragment.
    const frag = new URLSearchParams(u.hash.slice(1));
    if ([...frag.keys()].some((k) => SECRET_NAME.test(k))) { remember(ctx, u.hash.slice(1)); u.hash = REDACTED; count(ctx, 'url_fragment'); }
  }
  return scrubText(u.toString().replace(/%5BREDACTED%5D/g, REDACTED), ctx);
}

function scrubPostData(pd, ctx) {
  if (Array.isArray(pd.params)) pd.params = pd.params.map((p) => scrubPair(p, ctx, 'form_field'));
  if (typeof pd.text !== 'string' || !pd.text) return;
  const mime = String(pd.mimeType || '');
  if (/json/i.test(mime) || /^\s*[[{]/.test(pd.text)) {
    try { pd.text = JSON.stringify(scrubJson(JSON.parse(pd.text), ctx)); return; } catch { /* not JSON after all */ }
  }
  if (/x-www-form-urlencoded/i.test(mime)) {
    const clean = [...new URLSearchParams(pd.text).entries()].map(([name, value]) => scrubPair({ name, value }, ctx, 'form_field'));
    pd.text = clean.map((p) => `${encodeURIComponent(p.name)}=${p.value === REDACTED ? REDACTED : encodeURIComponent(p.value)}`).join('&');
    return;
  }
  remember(ctx, pd.text);
  count(ctx, 'request_body');
  pd.text = `${REDACTED}: ${mime || 'unknown'} request body, ${pd.text.length.toLocaleString('en-US')} characters`;
}

// Response bodies: keep JSON (with sensitive keys removed) and short error pages; drop everything else.
// HTML, scripts, images and fonts rarely help an escalation and often hold personal data.
function scrubContent(content, status, ctx) {
  if (typeof content.text !== 'string' || !content.text) return;
  const mime = String(content.mimeType || '');
  const isError = status >= 400 || status === 0;
  if (content.encoding === 'base64' || !/(json|text|xml|javascript|html)/i.test(mime)) return drop(content, ctx, mime);
  if (/json/i.test(mime) || /^\s*[[{]/.test(content.text)) {
    try { content.text = JSON.stringify(scrubJson(JSON.parse(content.text), ctx)); return; } catch { /* fall through */ }
  }
  if (isError) {
    const kept = content.text.length > MAX_ERROR_BODY ? `${content.text.slice(0, MAX_ERROR_BODY)}\n[truncated]` : content.text;
    content.text = scrubText(kept, ctx);
    return;
  }
  drop(content, ctx, mime);
}

function drop(content, ctx, mime) {
  count(ctx, 'response_body_removed');
  const len = content.text.length;
  delete content.encoding;
  content.text = `[REMOVED: ${mime || 'unknown type'} body, ${len.toLocaleString('en-US')} characters]`;
}

function scrubJson(value, ctx, key = '') {
  if (Array.isArray(value)) return value.map((v) => scrubJson(v, ctx, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // "code" and "state" are OAuth secrets in URLs and forms, but in a JSON body they are usually error codes and statuses.
      const secret = SECRET_NAME.test(k) && !/^(code|state|auth_?type|token_?type|session_?(expired|expires(_at)?|timeout))$/i.test(k);
      if ((secret || PERSONAL_NAME.test(k)) && v !== null && typeof v !== 'boolean') {
        collect(v, ctx, !secret);
        count(ctx, secret ? 'body_secret' : 'personal_field');
        out[k] = REDACTED;
      } else out[k] = scrubJson(v, ctx, k);
    }
    return out;
  }
  return typeof value === 'string' ? scrubText(value, ctx) : value;
}

function collect(v, ctx, personal) {
  if (typeof v === 'string') remember(ctx, v, personal);
  else if (typeof v === 'number') remember(ctx, String(v), personal);
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => collect(x, ctx, personal));
}

export function scrubText(text, ctx = { counts: {}, secrets: new Set() }) {
  let out = text;
  for (const [kind, re] of PATTERNS) {
    out = out.replace(re, (m) => { remember(ctx, m); count(ctx, kind); return REDACTED; });
  }
  return out;
}

// ---------- analysis (runs on the sanitized copy only) ----------

const ID_HEADERS = ['request-id', 'x-request-id', 'x-amzn-requestid', 'x-amz-request-id', 'x-correlation-id', 'x-trace-id', 'cf-ray', 'x-datadog-trace-id', 'traceparent'];

export function analyzeHar(har, { slowMs = 3000 } = {}) {
  const entries = har.log.entries.map((e, i) => {
    const res = e.response || {};
    const headers = Object.fromEntries((res.headers || []).map((h) => [String(h.name).toLowerCase(), h.value]));
    const idName = ID_HEADERS.find((n) => headers[n]);
    const status = Number(res.status) || 0;
    const time = Math.round(Number(e.time) || 0);
    const body = res.content?.text && !/^\[REMOVED/.test(res.content.text) ? res.content.text : '';
    return {
      index: i + 1,
      started: e.startedDateTime || '',
      method: e.request?.method || 'GET',
      url: e.request?.url || '',
      status,
      statusText: res.statusText || (status === 0 ? (e._error || 'no response (blocked, CORS, or network)') : ''),
      time,
      mime: res.content?.mimeType || '',
      requestId: idName ? `${idName}: ${headers[idName]}` : '',
      body,
      failed: status === 0 || status >= 400,
      slow: time >= slowMs,
    };
  });
  const times = entries.map((e) => e.started).filter(Boolean).sort();
  const ua = har.log.entries.flatMap((e) => e.request?.headers || []).find((h) => String(h.name).toLowerCase() === 'user-agent')?.value;
  return {
    total: entries.length,
    failed: entries.filter((e) => e.failed),
    slow: entries.filter((e) => e.slow && !e.failed),
    first: times[0] || '',
    last: times[times.length - 1] || '',
    page: har.log.pages?.[0]?.title || '',
    browser: har.log.browser ? `${har.log.browser.name} ${har.log.browser.version || ''}`.trim() : '',
    userAgent: ua || '',
    creator: har.log.creator ? `${har.log.creator.name} ${har.log.creator.version || ''}`.trim() : '',
  };
}

export function shortUrl(url, max = 110) {
  let s = url;
  try { const u = new URL(url); s = `${u.host}${u.pathname}${u.search}`; } catch { /* keep as is */ }
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function line(e) {
  return `${e.method} ${shortUrl(e.url, 160)} -> ${e.status || 'no response'} ${e.statusText}`.trim() +
    ` (${e.time} ms${e.requestId ? `, ${e.requestId}` : ''})`;
}

// A compact, already-sanitized text summary that fits the explainer's 8,000-character box.
export function summaryText(a, fileName = 'HAR file', limit = 7800) {
  const head = [
    `HAR summary (sanitized in the browser before sending): ${fileName}`,
    `${a.total} requests, ${a.failed.length} failed, ${a.slow.length} slow (3 s or more). Captured ${a.first || 'unknown'} to ${a.last || 'unknown'}.`,
    a.page ? `Page: ${a.page}` : '',
  ].filter(Boolean).join('\n');
  const parts = [head];
  if (a.failed.length) parts.push('Failed requests:');
  for (const e of a.failed) {
    let block = line(e);
    if (e.body) block += `\n  response body: ${e.body.replace(/\s+/g, ' ').slice(0, 700)}`;
    parts.push(block);
  }
  if (a.slow.length) parts.push('Slow requests:', ...a.slow.slice(0, 10).map(line));
  let text = '';
  for (const p of parts) {
    if ((text + '\n' + p).length > limit) { text += '\n[more requests left out to fit the size limit]'; break; }
    text += (text ? '\n' : '') + p;
  }
  return text;
}

// An engineering escalation draft built by code from the sanitized capture. Placeholders in [brackets] are for the agent.
export function escalationText(a, fileName = 'HAR file') {
  const failed = a.failed.slice(0, 15);
  const top = failed[0];
  const ids = failed.filter((e) => e.requestId).map((e) => `- ${e.requestId} (${e.method} ${shortUrl(e.url, 80)}, ${e.status})`);
  return [
    `Summary: ${top ? `${top.method} ${shortUrl(top.url, 70)} returns ${top.status || 'no response'} ${top.statusText}`.trim() : 'No failed requests in the capture'}${failed.length > 1 ? ` (+${failed.length - 1} more failed request${failed.length > 2 ? 's' : ''})` : ''}`,
    '',
    'Environment:',
    `- Browser: ${a.browser || a.userAgent || '[unknown]'}`,
    `- Capture window: ${a.first || '[unknown]'} to ${a.last || '[unknown]'}`,
    `- Page: ${a.page || '[page name]'}`,
    '- Affected users / accounts: [one user, one practice, or everyone?]',
    '',
    'Steps to reproduce:',
    '1. [Sign in as / go to ...]',
    '2. [Action the user took]',
    '3. Observe the failed request(s) below.',
    '',
    'Expected: [what should have happened]',
    `Actual: ${failed.length ? `${failed.length} request${failed.length > 1 ? 's' : ''} failed:` : 'no failed requests captured.'}`,
    ...failed.map((e) => `- ${line(e)}`),
    '',
    'Request IDs for log search:',
    ...(ids.length ? ids : ['- None returned in response headers. Search logs by timestamp and path instead.']),
    '',
    `Attachment: ${fileName.replace(/\.har$/i, '')}.sanitized.har (cookies, tokens, auth headers and personal fields removed in the browser).`,
    'Impact / priority: [patients or clinicians blocked? workaround available?]',
  ].join('\n');
}
