// The "Load a HAR file" panel. Everything here runs in the browser: the file is read, sanitized and
// summarized locally, and nothing is sent anywhere until the visitor clicks Explain on the summary.
// Rendered with textContent only, so nothing in a HAR can inject markup.
import { sanitizeHar, analyzeHar, summaryText, escalationText, isHar, shortUrl } from './har.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const MAX_BYTES = 50 * 1024 * 1024;
const LABELS = {
  cookie_header: 'Cookie and Set-Cookie headers', cookie: 'Cookies', secret_header: 'Auth and token headers',
  query_param: 'Token query parameters', url_fragment: 'Tokens in URL fragments', url_credentials: 'Passwords in URLs',
  form_field: 'Sign-in form fields', body_secret: 'Tokens in request or response bodies', request_body: 'Unreadable request bodies',
  personal_field: 'Personal or patient fields', response_body_removed: 'Page, script and image bodies dropped',
  jwt: 'JWTs in free text', api_key: 'API keys in free text', bearer: 'Bearer tokens in free text', email: 'Email addresses',
  ssn: 'SSN-shaped numbers', phone: 'Phone numbers', second_pass: 'Copies caught by the second pass',
};
let current = null;

$('har-file').addEventListener('change', async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (!file) return;
  if (file.size > MAX_BYTES) return showError(`That file is ${(file.size / 1048576).toFixed(0)} MB. The limit is 50 MB; capture just the failing steps and try again.`);
  handle(await file.text(), file.name);
});
$('har-load').addEventListener('click', () => $('har-file').click());
$('har-sample').addEventListener('click', async () => {
  const res = await fetch('/samples/lumen-care-portal-demo.har');
  handle(await res.text(), 'lumen-care-portal-demo.har');
});

// A raw HAR pasted into the text box is caught before it lands there and goes through the same sanitizer.
$('input').addEventListener('paste', (ev) => {
  const text = ev.clipboardData?.getData('text') || '';
  if (!/^\s*\{/.test(text) || !text.includes('"entries"')) return;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return; }
  if (!isHar(parsed)) return;
  ev.preventDefault();
  setMode('har');
  handle(parsed, 'pasted HAR');
});

// Drag and drop onto the HAR tool.
const drop = $('mode-har');
const zone = $('har-drop');
drop.addEventListener('dragover', (ev) => { if ([...ev.dataTransfer.items].some((i) => i.kind === 'file')) { ev.preventDefault(); zone.classList.add('dropping'); } });
drop.addEventListener('dragleave', (ev) => { if (!drop.contains(ev.relatedTarget)) zone.classList.remove('dropping'); });
drop.addEventListener('drop', async (ev) => {
  zone.classList.remove('dropping');
  const file = ev.dataTransfer.files?.[0];
  if (!file) return;
  ev.preventDefault();
  if (file.size > MAX_BYTES) return showError('That file is over the 50 MB limit.');
  handle(await file.text(), file.name);
});

// ---------- the two tools are tabs ----------
export function setMode(mode, { focus = false } = {}) {
  const har = mode === 'har';
  $('mode-har').hidden = !har;
  $('mode-api').hidden = har;
  $('tab-har').setAttribute('aria-selected', String(har));
  $('tab-api').setAttribute('aria-selected', String(!har));
  if (har && location.hash !== '#har') history.replaceState(null, '', '#har');
  if (!har && location.hash === '#har') history.replaceState(null, '', location.pathname + location.search);
  if (focus) $(har ? 'tab-har' : 'tab-api').focus();
}
$('tab-api').addEventListener('click', () => setMode('api'));
$('tab-har').addEventListener('click', () => setMode('har'));
document.querySelector('.modes').addEventListener('keydown', (ev) => {
  if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
  setMode($('tab-har').getAttribute('aria-selected') === 'true' ? 'api' : 'har', { focus: true });
});
if (location.hash === '#har') setMode('har');

function handle(raw, name) {
  let result;
  try { result = sanitizeHar(raw); } catch (err) {
    return showError(err instanceof SyntaxError ? 'That file isn’t valid JSON, so it can’t be a HAR file.' : err.message);
  }
  current = { name, ...result, analysis: analyzeHar(result.har) };
  render();
}

function showError(msg) {
  setMode('har');
  const box = $('har');
  box.hidden = false;
  box.replaceChildren(el('p', { className: 'error', textContent: msg }));
}

const step = (n, title, lead, ...body) => el('section', { className: 'har-step' },
  el('div', { className: 'har-step-head' }, el('span', { className: 'step-n', textContent: String(n) }),
    el('div', {}, el('h3', { textContent: title }), el('p', { className: 'muted', textContent: lead }))),
  ...body);
const fmtTime = (iso) => { try { return new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' }); } catch { return iso; } };

function render() {
  const { name, report, analysis: a } = current;
  const box = $('har');
  box.hidden = false;
  const fileBase = name.replace(/\.har$/i, '').replace(/[^\w.-]+/g, '-');

  // Header
  const again = el('button', { type: 'button', className: 'secondary', textContent: 'Load another file' });
  again.addEventListener('click', () => { $('har-drop').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('har-load').focus(); });
  const head = el('div', { className: 'har-result-head' },
    el('div', {}, el('p', { className: 'eyebrow', textContent: 'Results' }), el('h2', { textContent: name })),
    again);

  // Step 1
  const removed = Object.entries(report.counts).filter(([, n]) => n);
  const download = el('button', { type: 'button', textContent: 'Download the sanitized HAR' });
  download.disabled = report.leaks > 0;
  download.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(current.har, null, 2)], { type: 'application/json' });
    const link = el('a', { href: URL.createObjectURL(blob), download: `${fileBase}.sanitized.har` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  });
  const s1 = step(1, 'Sanitized',
    report.leaks
      ? `Removed ${report.total} sensitive values, but the leak check still found ${report.leaks}. Download is turned off.`
      : `Removed ${report.total} sensitive values. Leak check passed: none of them appear anywhere in the cleaned file.`,
    el('div', { className: 'badges' },
      el('span', { className: 'badge approved', textContent: `${report.total} values removed` }),
      el('span', { className: `badge ${report.leaks ? 'esc' : 'approved'}`, textContent: report.leaks ? 'Leak check failed' : 'Leak check passed' })),
    el('details', { className: 'facts-box' },
      el('summary', { textContent: 'See what was removed' }),
      el('dl', {}, ...removed.flatMap(([k, n]) => [el('dt', { textContent: LABELS[k] || k }), el('dd', { textContent: String(n) })])),
      el('p', { className: 'muted small', textContent: 'Kept on purpose: status codes, request IDs, error codes, URL paths, timings and the browser version, because engineering needs them. Free-text fields can still hold a name, so skim the file before you share it.' })),
    el('div', { className: 'actions' }, download,
      el('span', { className: 'muted small', textContent: `Saves ${fileBase}.sanitized.har, the version to attach to the ticket.` })));

  // Step 2
  const rows = [...a.failed, ...a.slow];
  const window2 = a.first ? ` captured ${fmtTime(a.first)} to ${fmtTime(a.last)}` : '';
  const table = rows.length
    ? el('div', { className: 'table-wrap' }, el('table', { className: 'people har-table' },
        el('thead', {}, el('tr', {}, ...['Status', 'Request', 'Time', 'Request ID', 'What the server said'].map((t) => el('th', { textContent: t })))),
        el('tbody', {}, ...rows.map((e) => el('tr', { className: e.failed ? 'failed' : 'slow' },
          el('td', {}, el('span', { className: `badge ${e.failed ? 'esc' : 'customer'}`, textContent: e.status ? String(e.status) : 'none' }),
            el('span', { className: 'muted small block', textContent: e.failed ? 'failed' : 'slow' })),
          el('td', {}, el('span', { className: 'mono', textContent: `${e.method} ${shortUrl(e.url, 120)}` })),
          el('td', { className: 'mono', textContent: `${e.time.toLocaleString('en-US')} ms` }),
          el('td', { className: 'mono', textContent: e.requestId.replace(/^[^:]+:\s*/, '') || 'none returned' }),
          el('td', { className: 'said' }, el('span', { textContent: e.statusText || '' }),
            e.body ? el('span', { className: 'mono small block', textContent: errorSnippet(e.body) }) : ''),
        )))))
    : el('p', { className: 'muted', textContent: 'No failed or slow requests in this capture. Ask the customer to reproduce the problem with DevTools open and “Preserve log” checked, then export again.' });
  const s2 = step(2, 'Scanned',
    `Read ${a.total} requests${window2}. Found ${a.failed.length} failed and ${a.slow.length} slow. For each one: status, timing, request ID header and the error body.`,
    table);

  // Step 3
  const escText = escalationText(a, name);
  const copyEsc = el('button', { type: 'button', className: 'link', textContent: 'Copy' });
  copyEsc.addEventListener('click', () => copy(copyEsc, escText));
  const s3 = step(3, 'Escalation draft for engineering',
    'Built from the failed requests in step 2. Paste it into Jira or ServiceNow, attach the sanitized file from step 1, and fill in the lines in [brackets].',
    el('article', { className: 'reply' },
      el('header', {}, el('h3', { textContent: 'Ticket text' }), copyEsc),
      el('pre', { textContent: escText })));

  // Hand-off to the other tool, only when it applies.
  const send = el('button', { type: 'button', className: 'secondary', textContent: 'Send these to the API error explainer' });
  send.addEventListener('click', () => {
    setMode('api');
    const input = $('input');
    input.value = summaryText(a, name);
    input.dispatchEvent(new Event('input'));
    $('ticket-chip').textContent = `Sanitized summary of ${name}`;
    $('ticket-chip').hidden = false;
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  const claudeCalls = a.failed.some((e) => /api\.anthropic\.com/i.test(e.url));
  const handoff = el('div', { className: 'handoff-note' },
    el('p', { className: 'small', textContent: claudeCalls
      ? 'Some of these failures are Claude API calls. The API error explainer can diagnose them and draft the customer replies (needs an approved sign-in).'
      : 'Are any of these failures Claude API calls? The API error explainer can diagnose those and draft the customer replies (needs an approved sign-in).' }),
    send);
  send.disabled = !a.failed.length && !a.slow.length;

  box.replaceChildren(head, s1, s2, s3, handoff);
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function errorSnippet(body) {
  // Prefer the error message from a JSON body; otherwise the first readable text.
  try {
    const j = JSON.parse(body);
    const err = j.error || j;
    const parts = [err.code || err.type, err.message || err.detail || err.error_description].filter((x) => typeof x === 'string');
    if (parts.length) return parts.join(': ').slice(0, 220);
  } catch { /* not JSON */ }
  const text = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 220 ? `${text.slice(0, 219)}…` : text;
}

async function copy(btn, text) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; } catch { btn.textContent = 'Select and copy'; }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
}
