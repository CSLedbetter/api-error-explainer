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
  handle(parsed, 'pasted HAR');
});

// Drag and drop onto the input panel.
const drop = $('input').closest('.panel');
drop.addEventListener('dragover', (ev) => { if ([...ev.dataTransfer.items].some((i) => i.kind === 'file')) { ev.preventDefault(); drop.classList.add('dropping'); } });
drop.addEventListener('dragleave', () => drop.classList.remove('dropping'));
drop.addEventListener('drop', async (ev) => {
  drop.classList.remove('dropping');
  const file = ev.dataTransfer.files?.[0];
  if (!file) return;
  ev.preventDefault();
  if (file.size > MAX_BYTES) return showError('That file is over the 50 MB limit.');
  handle(await file.text(), file.name);
});

function handle(raw, name) {
  let result;
  try { result = sanitizeHar(raw); } catch (err) {
    return showError(err instanceof SyntaxError ? 'That file isn’t valid JSON, so it can’t be a HAR file.' : err.message);
  }
  current = { name, ...result, analysis: analyzeHar(result.har) };
  render();
}

function showError(msg) {
  const box = $('har');
  box.hidden = false;
  box.replaceChildren(el('p', { className: 'error', textContent: msg }));
}

function render() {
  const { name, report, analysis: a } = current;
  const box = $('har');
  box.hidden = false;

  const head = el('div', { className: 'res-head' },
    el('p', { className: 'eyebrow', textContent: 'HAR file, sanitized in your browser' }),
    el('h2', { textContent: name }),
    el('div', { className: 'badges' },
      el('span', { className: 'badge', textContent: `${a.total} requests` }),
      el('span', { className: `badge ${a.failed.length ? 'esc' : ''}`, textContent: `${a.failed.length} failed` }),
      el('span', { className: `badge ${a.slow.length ? 'customer' : ''}`, textContent: `${a.slow.length} slow` }),
      el('span', { className: 'badge approved', textContent: `${report.total} sensitive values removed` }),
      el('span', { className: `badge ${report.leaks ? 'esc' : 'approved'}`, textContent: report.leaks ? `Leak check: ${report.leaks} found` : 'Leak check passed' }),
    ));

  const removed = Object.entries(report.counts).filter(([, n]) => n);
  const facts = el('details', { className: 'facts-box' },
    el('summary', { textContent: 'What was removed before anything else happened' }),
    el('dl', {}, ...removed.flatMap(([k, n]) => [el('dt', { textContent: LABELS[k] || k }), el('dd', { textContent: String(n) })])),
    el('p', { className: 'muted small', textContent: 'Kept on purpose: status codes, request IDs, error codes, URL paths, timings and the browser version, because an escalation needs them. The leak check searches the cleaned file for every original value it removed. Free-text fields can still hold a name, so skim the file before you share it.' }));

  const rows = [...a.failed, ...a.slow];
  const table = rows.length
    ? el('div', { className: 'table-wrap' }, el('table', { className: 'people har-table' },
        el('thead', {}, el('tr', {}, ...['#', 'Status', 'Request', 'Time', 'Request ID'].map((t) => el('th', { textContent: t })))),
        el('tbody', {}, ...rows.map((e) => el('tr', { className: e.failed ? 'failed' : 'slow' },
          el('td', { className: 'mono', textContent: String(e.index) }),
          el('td', {}, el('span', { className: `badge ${e.failed ? 'esc' : 'customer'}`, textContent: e.status ? `${e.status}` : 'none' })),
          el('td', {}, el('span', { className: 'mono', textContent: `${e.method} ${shortUrl(e.url, 90)}` }), el('span', { className: 'muted small block', textContent: e.statusText })),
          el('td', { className: 'mono', textContent: `${e.time.toLocaleString('en-US')} ms` }),
          el('td', { className: 'mono', textContent: e.requestId.replace(/^[^:]+:\s*/, '') || '—' }),
        )))))
    : el('p', { className: 'muted', textContent: 'No failed or slow requests in this capture. Ask the customer to reproduce the problem with DevTools open and “Preserve log” checked.' });

  const download = el('button', { type: 'button', textContent: 'Download sanitized HAR' });
  download.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(current.har, null, 2)], { type: 'application/json' });
    const a2 = el('a', { href: URL.createObjectURL(blob), download: `${name.replace(/\.har$/i, '').replace(/[^\w.-]+/g, '-')}.sanitized.har` });
    document.body.append(a2); a2.click(); a2.remove();
    setTimeout(() => URL.revokeObjectURL(a2.href), 2000);
  });
  download.disabled = report.leaks > 0;

  const escText = escalationText(a, name);
  const copyEsc = el('button', { type: 'button', className: 'link', textContent: 'Copy' });
  copyEsc.addEventListener('click', () => copy(copyEsc, escText));

  const send = el('button', { type: 'button', className: 'secondary', textContent: 'Send failed requests to the explainer' });
  send.disabled = !a.failed.length && !a.slow.length;
  send.addEventListener('click', () => {
    const input = $('input');
    input.value = summaryText(a, name);
    input.dispatchEvent(new Event('input'));
    $('ticket-chip').textContent = `Sanitized summary of ${name}`;
    $('ticket-chip').hidden = false;
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  const close = el('button', { type: 'button', className: 'link', textContent: 'Close' });
  close.addEventListener('click', () => { current = null; box.hidden = true; box.replaceChildren(); });

  box.replaceChildren(
    el('div', { className: 'sec-head' }, head, close),
    facts,
    el('div', {}, el('h3', { textContent: 'Failed and slow requests' }), table),
    el('div', { className: 'actions' }, download, send,
      el('span', { className: 'muted small', textContent: 'The explainer diagnoses Claude API errors. For other apps, the escalation draft below is the result.' })),
    el('article', { className: 'reply' },
      el('header', {}, el('h3', { textContent: 'Escalation draft for engineering' }), copyEsc),
      el('pre', { textContent: escText })),
  );
  box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function copy(btn, text) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; } catch { btn.textContent = 'Select and copy'; }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
}
