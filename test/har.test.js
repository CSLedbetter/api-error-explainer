import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeHar, analyzeHar, summaryText, escalationText, isHar, scrubUrl, REDACTED } from '../public/har.js';

const raw = readFileSync(new URL('../public/samples/lumen-care-portal-demo.har', import.meta.url), 'utf8');
const { har, report } = sanitizeHar(raw);
const out = JSON.stringify(har);

// Every fake secret and personal detail planted in the sample. None may survive anywhere in the output.
const PLANTED = [
  's%3AqK29xPz81LmN0vW4tYb6Hd2Rj7Fs', 'csrf_7Hq2Lm9Xp4Rt8Vw1', 'rt_9f8e7d6c5b4a3f2e1d0c9b8a', 'eyJ', 'Zm9vYmFyc2lnbmF0dXJl',
  'Tulip', 'Dana', 'dana.whitfield', 'Whitfield', '1961-03-14', '03/14/1961', '555-0147', '1450 Sample Ave', 'MRN-00412398', 'PT-5521907',
];

test('no planted secret or personal detail survives sanitizing', () => {
  for (const s of PLANTED) assert.ok(!out.includes(s), `still contains ${s}`);
  assert.equal(report.leaks, 0);
});

test('keeps what an escalation needs: status, request IDs, error codes, paths, timings', () => {
  assert.ok(out.includes('rq_01HZX4M7K1L'));
  assert.ok(out.includes('REPORT_NOT_RELEASED'));
  assert.ok(out.includes('PRACTICE_MISMATCH'));
  assert.ok(out.includes('/api/reports/ORD-1042/download'));
  assert.ok(out.includes('invalid_token'), 'www-authenticate is kept for 401s');
  assert.equal(har.log.entries.length, 11);
  assert.equal(har.log.entries[9].response.content.text.startsWith('[REMOVED'), true, 'images are dropped');
  assert.equal(har.log.entries[0].response.content.text.startsWith('[REMOVED'), true, 'HTML pages are dropped');
  assert.equal(har.log.entries[0]._initiator, undefined);
});

test('the original object is not changed', () => {
  const original = JSON.parse(raw);
  sanitizeHar(original);
  assert.ok(JSON.stringify(original).includes('Tulip'));
});

test('finds failed and slow requests with their request IDs', () => {
  const a = analyzeHar(har);
  assert.deepEqual(a.failed.map((e) => e.status), [404, 403, 500, 0, 401]);
  assert.equal(a.failed[0].requestId, 'x-request-id: rq_01HZX4M7K1L');
  assert.match(a.failed[3].statusText, /BLOCKED_BY_CLIENT/);
  assert.deepEqual(a.slow.map((e) => e.status), [200]);
  assert.equal(a.total, 11);
});

test('summary fits the explainer box and the escalation lists every request ID', () => {
  const a = analyzeHar(har);
  const s = summaryText(a, 'demo.har');
  assert.ok(s.length <= 8000);
  assert.match(s, /404 Not Found/);
  for (const s2 of PLANTED) assert.ok(!s.includes(s2));
  const esc = escalationText(a, 'demo.har');
  for (const id of ['rq_01HZX4M7K1L', 'rq_01HZX4M8P3Q', 'rq_01HZX4M9R5S', 'rq_01HZX4MAT7U']) assert.ok(esc.includes(id), id);
  assert.match(esc, /demo\.sanitized\.har/);
});

test('URL tokens, OAuth codes and fragments are removed', () => {
  const u = scrubUrl('https://app.example/cb?code=abc123xyz789&state=s7d8f9g0h1&page=2#access_token=eyJabc.def.ghi&token_type=bearer');
  assert.doesNotMatch(u, /abc123xyz789|s7d8f9g0h1|access_token=eyJ/);
  assert.match(u, /page=2/);
  assert.ok(u.includes(REDACTED));
});

test('rejects files that are not HAR', () => {
  assert.equal(isHar({ foo: 1 }), false);
  assert.throws(() => sanitizeHar('{"foo":1}'), /not a HAR/);
});
