import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('each enable reloads the sample and ignores late successes and failures', async () => {
  const toggle = { addEventListener(_, handler) { this.change = handler; } };
  const label = {};
  const pending = [];
  const group = { remove() {}, clearLayers() {}, addTo() {} };
  const source = readFileSync(new URL('../../public/modules/gdelt-reports.js', import.meta.url), 'utf8');
  runInNewContext(source.replace('export function', 'function') + '\nattachReports({}, "/sample");', {
    window: { L: { layerGroup: () => group } },
    document: { getElementById: id => id === 'gdeltReports' ? toggle : label },
    AbortSignal, clearTimeout, setTimeout: () => 1,
    fetch(path, opts) {
      assert.equal(path, '/sample');
      assert.equal(opts.cache, 'no-store');
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    }
  });
  const change = checked => { toggle.checked = checked; return toggle.change(); };
  const answer = batches => ({ ok: true, json: async () => ({ batches, gaps: [], rows: [] }) });
  for (const response of [answer([]), answer(['20200101000000']), { ok: false }]) {
    const done = change(true);
    pending.at(-1).resolve(response);
    await done;
    assert.match(label.textContent, /unavailable|stale/i);
    await change(false);
  }
  const slow = change(true);
  await change(false);
  const failed = change(true);
  await change(false);
  const fresh = change(true);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12) + '00';
  pending.at(-1).resolve(answer([stamp]));
  await fresh;
  pending.at(-2).reject(new Error());
  pending.at(-3).resolve(answer([]));
  await Promise.all([slow, failed]);
  assert.match(label.textContent, /1\/4 quarter-hours/);
  await change(false);
  assert.equal(label.textContent, '');
  assert.equal(pending.length, 6);
});
