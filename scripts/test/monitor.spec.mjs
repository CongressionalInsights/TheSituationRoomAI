import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import {
  buildMonitorBaseline,
  buildMonitorBaselineScope,
  defaultMonitorBaselineDir,
  loadMonitorBaseline,
  MONITOR_PENDING_PUBLICATION_SCHEMA_VERSION,
  MONITOR_PUBLICATION_SCHEMA_VERSION,
  monitorBaselinePath,
  monitorPublicationHeadPath,
  monitorPublicationJournalPath,
  monitorPublicationLockPath,
  recoverMonitorPublicationJournal,
  recoverMonitorPublications,
  withMonitorPublicationLock,
  writeMonitorBaselineAtomic
} from '../../analysis/monitor/lib/baseline.mjs';
import {
  buildDefaultSampleParams,
  resolveMonitoringEntry
} from '../../analysis/monitor/lib/catalog.mjs';
import {
  callMcpTool,
  fetchText,
  hashContent,
  parseCliArgs,
  sanitizeObservedUrl,
  writeJson
} from '../../analysis/monitor/lib/client.mjs';
import {
  normalizeDocText,
  extractDatedEntries,
  classifyDocChange,
  collectDocumentSurfaces,
  watchDocumentation
} from '../../analysis/monitor/lib/doc_watch.mjs';
import {
  compareStaticSnapshot,
  getRawFetchFormat,
  summarizeProxyPayload,
  summarizeSignals,
  auditEntry,
  evaluateInvariant
} from '../../analysis/monitor/lib/audit.mjs';
import { normalizeJsonSignals } from '../../gcp/mcp-proxy/signal-normalization.js';
import { buildRawStructuredContent, createItemId } from '../../gcp/mcp-proxy/server.js';
import { redactCredentialFields } from '../../analysis/monitor/lib/public_payload_safety.mjs';
import {
  buildMarkdownReport,
  createAlert,
  applyKnownUpstreamQuirks,
  dedupeAlerts,
  diffAlerts
} from '../../analysis/monitor/lib/reporting.mjs';
import {
  applyMonitorWriteDisposition,
  buildDocAlerts,
  runMonitor,
  shouldFailMonitorRun
} from '../../analysis/monitor/lib/run.mjs';
import { verifyMcpCandidate } from '../../scripts/verify_mcp_candidate.mjs';
import { verifyTypedSeriesReport } from '../../scripts/verify_typed_series_report.mjs';

const fixture = (name) => fs.readFileSync(path.join(process.cwd(), 'scripts', 'test', 'fixtures', 'monitor', name), 'utf8');

test('GDACS monitor retains bounded primary failure evidence, unknowns and alerts through JSON', async (t) => {
  const entry = { id: 'gdacs-alerts', format: 'rss', tier: 'standard', invariants: [], knownUpstreamQuirks: [] };
  const diagnostic = { event: 'gdacs_primary_failure', feedId: entry.id,
    errorClass: 'invalid_response', upstreamStatus: 200, transportCode: null };
  let primaryFailure;
  let failed = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const payload = { body: '<rss><channel><item><title>Retained</title></item></channel></rss>',
      contentType: 'application/xml', httpStatus: 200, stale: true, fallback: 'live-cache', primaryFailure };
    if (String(url).endsWith('/api/feed')) return new Response(JSON.stringify(payload));
    const request = JSON.parse(options.body);
    const content = request.params.name === 'raw.fetch'
      ? { ...payload, error: failed ? 'fetch_failed' : null, fallbackUsed: !failed, proxyUsed: failed ? null : 'live-cache' }
      : { items: [], fallbackUsed: true };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: content } }));
  });
  for (primaryFailure of [undefined, { ...diagnostic, body: 'private-fixture', url: 'private-fixture' },
    { ...diagnostic, upstreamStatus: 'private-fixture', transportCode: 'private-fixture' }]) {
    const result = JSON.parse(JSON.stringify(await auditEntry(entry, {
      base: 'https://fixture.test', mcp: 'https://fixture.test/mcp', timeoutMs: 100, includeStatic: false
    })));
    const expected = !primaryFailure ? null : { ...diagnostic, upstreamStatus: typeof primaryFailure.upstreamStatus === 'number' ? 200 : null };
    assert.deepEqual(result.proxy.primaryFailure, expected);
    assert.deepEqual(result.raw.primaryFailure, expected);
    assert.equal(JSON.stringify(result).includes('private-fixture'), false);
    assert.deepEqual(result.alerts.map(alert => alert.regressionClass).sort(), ['fallback-engaged', 'feed-stale']);
  }
  failed = true;
  primaryFailure = diagnostic;
  const failure = await auditEntry(entry, { base: 'https://fixture.test', mcp: 'https://fixture.test/mcp', timeoutMs: 100, includeStatic: false });
  assert.equal(failure.raw.error, 'fetch_failed');
  assert.deepEqual(failure.raw.primaryFailure, diagnostic);
  assert.equal(summarizeProxyPayload(entry, { body: '<rss/>', httpStatus: 200 }).primaryFailure, null);
});
const parseFixture = (name) => JSON.parse(fixture(name));
const baselineModuleUrl = new URL('../../analysis/monitor/lib/baseline.mjs', import.meta.url).href;

const retainedTypedFixtures = parseFixture('eia-bls-retained.json');
const typedMonitorFeeds = JSON.parse(fs.readFileSync(new URL('../../data/feeds.json', import.meta.url))).feeds;
const typedMonitorOverrides = JSON.parse(fs.readFileSync(new URL('../../data/feed-monitoring.json', import.meta.url)));
function typedMonitorContext(id, body = retainedTypedFixtures[id]) {
  const feed = typedMonitorFeeds.find((entry) => entry.id === id);
  const entry = { ...feed, ...typedMonitorOverrides[id] };
  const raw = summarizeProxyPayload(entry, { body, httpStatus: 200 });
  const items = normalizeJsonSignals(JSON.stringify(body), feed).map((item) => ({ ...item, id: createItemId(item), sourceId: id }));
  return { entry, proxySummary: raw, rawSummary: raw, signalSummary: summarizeSignals({ data: { items } }, entry) };
}

function cpiPeriodFixture(period, value = '0', seriesID = 'CUUR0000SA0') {
  const body = structuredClone(retainedTypedFixtures['bls-cpi']);
  body.Results.series = [{ seriesID, data: [{ year: period.slice(0, 4), period: period.slice(5), value }] }];
  return body;
}

async function auditCpiCadence(t, body, { rawBody = body, signalError, proxyError, fallbackUsed = false, corrupt, entryOverride = {} } = {}) {
  const context = typedMonitorContext('bls-cpi', rawBody);
  const entry = resolveMonitoringEntry(typedMonitorFeeds.find((feed) => feed.id === 'bls-cpi'), typedMonitorOverrides['bls-cpi']);
  Object.assign(entry, entryOverride);
  const items = typedMonitorContext('bls-cpi', body).signalSummary.items;
  if (corrupt) corrupt(items);
  const calls = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'fixture.invalid', 'no provider transport');
    if (new URL(url).pathname === '/api/feed') {
      calls.push('proxy');
      return new Response(JSON.stringify(proxyError ? { error: proxyError } : { body: rawBody, httpStatus: 200 }));
    }
    const request = JSON.parse(options.body);
    calls.push(request.params.name);
    const output = request.params.name === 'raw.fetch' ? { data: rawBody, httpStatus: 200 }
      : signalError ? { error: signalError } : { items, fallbackUsed };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } }));
  });
  try {
    const result = await auditEntry(entry, { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', timeoutMs: 1000, includeStatic: false });
    assert.deepEqual(calls, ['proxy', 'raw.fetch', 'signals.list']);
    return result;
  } finally {
    mock.mock.restore();
  }
}

test('CPI publication cadence keeps normal monthly observation age distinct from publication freshness', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T12:00:00Z') });
  const result = await auditCpiCadence(t, retainedTypedFixtures['bls-cpi']);
  assert.deepEqual(result.alerts, []);
  assert.equal(result.publication.status, 'current');
  assert.equal(result.publication.expectedPeriod, '2026-M08');
  assert.equal(result.publication.observationDate, '2026-08');
  assert.equal(result.publication.observationAgeMinutes, 88560);
  assert.equal(result.publication.actualPublicationAt, null);
  assert.equal(result.publication.scheduledPublicationAt, '2026-09-11T08:30:00-04:00');
  assert.equal(result.publication.nextScheduledPublicationAt, '2026-10-14T08:30:00-04:00');
  assert.equal(result.signals.items[0].publishedAt, Date.parse('2026-08-01T00:00:00Z'));
  t.diagnostic(JSON.stringify({ retainedFixtureProof: { publication: result.publication, observations: result.signals.items.map(({ seriesId, period, publishedAt, value, units, id }) => ({ seriesId, period, publishedAt, value, units, id })) } }));
  const markdown = buildMarkdownReport({ mode: 'core', feedResults: [result] });
  assert.match(markdown, /CPI Publication Cadence/);
  assert.match(markdown, /actual publication time unknown/);
});

test('CPI publication cadence changes expected month at the exact Eastern scheduled boundary, not after an age window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-14T12:29:59Z') });
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M08'))).publication.status, 'current');
  t.mock.timers.setTime(Date.parse('2026-10-14T12:30:00Z'));
  const missing = await auditCpiCadence(t, cpiPeriodFixture('2026-M08'));
  assert.equal(missing.publication.expectedPeriod, '2026-M09');
  assert.equal(missing.publication.status, 'missing');
  const alert = missing.alerts.find((item) => item.regressionClass === 'cpi-publication-period-missing');
  assert.equal(alert.severity, 'warning');
  assert.match(alert.message, /not observed/);
  assert.ok(!missing.alerts.some((item) => item.regressionClass === 'feed-fetch-failed'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M09'))).publication.status, 'current');
});

test('CPI publication cadence uses returned usable canonical series, not fresh raw, another series, or unavailable values', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-15T12:00:00Z') });
  const freshRaw = cpiPeriodFixture('2026-M09');
  const stale = await auditCpiCadence(t, cpiPeriodFixture('2026-M08'), { rawBody: freshRaw });
  assert.equal(stale.publication.status, 'missing');
  assert.equal(stale.publication.observedPeriod, '2026-M08');
  for (const body of [cpiPeriodFixture('2026-M09', '-'), cpiPeriodFixture('2026-M09', '1', 'OTHER'), cpiPeriodFixture('2026-M13'), cpiPeriodFixture('2026-M99')]) {
    const result = await auditCpiCadence(t, body);
    assert.equal(result.publication.status, 'unavailable');
    assert.ok(result.alerts.some((item) => item.regressionClass === 'cpi-publication-observation-unavailable'));
    assert.equal(result.publication.actualPublicationAt, null);
  }
  assert.equal((await auditCpiCadence(t, freshRaw)).publication.status, 'current', 'zero is usable');
});

test('CPI publication cadence retains transport, fallback and typed integrity failures separately', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T12:00:00Z') });
  const failed = await auditCpiCadence(t, retainedTypedFixtures['bls-cpi'], { signalError: 'timeout', proxyError: 'timeout' });
  assert.equal(failed.publication.status, 'unavailable');
  assert.equal(failed.publication.collectionAvailability.signals, 'unavailable');
  assert.ok(failed.alerts.some((item) => item.regressionClass === 'signal-normalization-failed' && item.severity === 'critical'));
  assert.ok(failed.alerts.some((item) => item.regressionClass === 'feed-fetch-failed'));
  const fallback = await auditCpiCadence(t, retainedTypedFixtures['bls-cpi'], { fallbackUsed: true });
  assert.equal(fallback.publication.status, 'current');
  assert.equal(fallback.publication.collectionAvailability.signals, 'fallback');
  assert.equal(fallback.status, 'warning');
  assert.ok(fallback.alerts.some((item) => item.regressionClass === 'fallback-engaged'));
  for (const corrupt of [(items) => { items[0].publishedAt = Date.now(); }, (items) => { items[0] = null; }, (items) => { items.push({ ...items[0] }); }]) {
    const result = await auditCpiCadence(t, retainedTypedFixtures['bls-cpi'], { corrupt });
    assert.equal(result.publication.status, 'unusable');
    assert.ok(result.alerts.some((item) => item.regressionClass === 'observation-freshness-fabricated' || item.regressionClass === 'signal-normalization-unusable'));
  }
});

test('CPI publication cadence is explicitly unknown outside a complete bounded official calendar or with malformed policy', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-12-11T12:00:00Z') });
  const exhausted = await auditCpiCadence(t, cpiPeriodFixture('2027-M11'));
  assert.equal(exhausted.publication.status, 'unknown-schedule');
  assert.ok(exhausted.alerts.some((item) => item.regressionClass === 'cpi-publication-schedule-unknown'));
  t.mock.timers.setTime(Date.parse('2025-12-01T12:00:00Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2025-M10'))).publication.status, 'unknown-schedule');
  t.mock.timers.setTime(Date.parse('2026-10-01T12:00:00Z'));
  for (const releases of [[], [{ period: 'bad', scheduledAt: 'not-a-date' }], [{ period: '2026-M08', scheduledAt: '2026-09-11T08:30:00-04:00' }, { period: '2026-M10', scheduledAt: '2026-11-10T08:30:00-05:00' }], [{ period: '2026-M01', scheduledAt: '2026-02-30T08:30:00-05:00' }, { period: '2026-M02', scheduledAt: '2026-03-11T08:30:00-04:00' }]]) {
    const result = await auditCpiCadence(t, retainedTypedFixtures['bls-cpi'], { entryOverride: { publicationSchedule: { seriesId: 'CUUR0000SA0', releases } } });
    assert.equal(result.publication.status, 'unknown-schedule');
  }
});

test('CPI publication cadence handles year rollover and Eastern daylight changes from explicit source dates', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-13T13:29:59Z') });
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2025-M11'))).publication.expectedPeriod, '2025-M11');
  t.mock.timers.setTime(Date.parse('2026-01-13T13:30:00Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2025-M12'))).publication.expectedPeriod, '2025-M12');
  t.mock.timers.setTime(Date.parse('2027-01-13T13:29:59Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M11'))).publication.expectedPeriod, '2026-M11');
  t.mock.timers.setTime(Date.parse('2027-01-13T13:30:00Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M12'))).publication.expectedPeriod, '2026-M12');
  t.mock.timers.setTime(Date.parse('2026-03-11T12:30:00Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M02'))).publication.status, 'current');
  t.mock.timers.setTime(Date.parse('2026-11-10T13:29:59Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M09'))).publication.status, 'current');
  t.mock.timers.setTime(Date.parse('2026-11-10T13:30:00Z'));
  assert.equal((await auditCpiCadence(t, cpiPeriodFixture('2026-M10'))).publication.status, 'current');
});

test('CPI publication cadence flags a period ahead of the saved schedule without inventing a publication timestamp', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T12:00:00Z') });
  const result = await auditCpiCadence(t, cpiPeriodFixture('2026-M09'));
  assert.equal(result.publication.status, 'unexpected-period');
  assert.ok(result.alerts.some((item) => item.regressionClass === 'cpi-publication-period-unexpected'));
  assert.equal(result.publication.actualPublicationAt, null);
});

test('CPI publication cadence resolves only the configured canonical CPI feed and retains unrelated freshness policy', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T12:00:00Z') });
  const feed = typedMonitorFeeds.find((entry) => entry.id === 'bls-cpi');
  const resolved = resolveMonitoringEntry(feed, typedMonitorOverrides['bls-cpi']);
  assert.deepEqual(resolved.publicationSchedule, typedMonitorOverrides['bls-cpi'].publicationSchedule);
  assert.equal(resolved.freshnessWindowMinutes, 4320, 'not an arbitrary window widening');
  assert.deepEqual(resolved.knownUpstreamQuirks, [], 'not warning suppression');
  assert.equal(resolveMonitoringEntry({ ...feed, id: 'not-cpi' }, typedMonitorOverrides['bls-cpi']).publicationSchedule, undefined);
  const context = typedMonitorContext('bls-cpi');
  delete context.entry.publicationSchedule;
  assert.equal(evaluateInvariant('freshness', context).regressionClass, 'freshness-window-exceeded', 'legacy non-cadence behavior is unchanged');
  const expected = parseFixture('bls-cpi-calendar.json');
  assert.equal(resolved.publicationSchedule.sourceUrl, expected.sourceUrl);
  assert.deepEqual(resolved.publicationSchedule.releases.map(({ period, scheduledAt }) => [period, new Date(scheduledAt).toISOString()]), expected.releases);
});

test('typed monitor detects empty or generic normalized output without calling healthy raw transport failed', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T12:00:00Z') });
  for (const id of ['energy-eia', 'energy-eia-brent', 'energy-eia-ng', 'bls-cpi']) {
    const context = typedMonitorContext(id);
    const items = id === 'bls-cpi' ? [] : [
      { id: 'same-id', title: 'Untitled', summary: '', url: '', publishedAt: Date.now() },
      { id: 'same-id', title: 'Untitled', summary: '', url: '', publishedAt: Date.now() }
    ];
    context.signalSummary = summarizeSignals({ data: { items } }, context.entry);
    assert.equal(context.rawSummary.error, null);
    assert.equal(evaluateInvariant('feed-fetch', context), null);
    const alert = evaluateInvariant('signal-normalization', context);
    assert.equal(alert.regressionClass, 'signal-normalization-unusable');
    assert.equal(alert.severity, context.entry.tier === 'core' ? 'critical' : 'warning');
    assert.equal(alert.metadata.rawItemCount, 3);
    assert.equal(evaluateInvariant('non-empty', context), null, 'nonempty raw is not mislabeled an empty upstream payload');
    if (items.length) assert.equal(evaluateInvariant('freshness', context).regressionClass, 'observation-freshness-fabricated');
  }
});

test('typed monitor rejects stripped values, units, facets, identities and duplicate IDs', () => {
  for (const corrupt of [
    (items) => { delete items[0].value; },
    (items) => { items[0].value = null; },
    (items) => { items[0].units = null; },
    (items) => { items[0].description = ''; },
    (items) => { items[0].facets = {}; },
    (items) => { items[0].seriesId = 'wrong-series'; },
    (items) => { items[0].id = 'clock-dependent-id'; },
    (items) => { items.push({ ...items[0] }); }
  ]) {
    const context = typedMonitorContext('energy-eia');
    corrupt(context.signalSummary.items);
    assert.equal(evaluateInvariant('signal-normalization', context).regressionClass, 'signal-normalization-unusable');
  }
});

test('typed monitor honors observation freshness, not retrieval time, while preserving other feeds', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const context = typedMonitorContext('energy-eia');
  context.rawSummary.fetchedAt = Date.now();
  assert.equal(evaluateInvariant('signal-normalization', context), null);
  assert.equal(evaluateInvariant('freshness', context).regressionClass, 'freshness-window-exceeded');
  context.signalSummary.items[0].publishedAt = Date.now();
  context.signalSummary.newestTimestamp = Date.now();
  assert.equal(evaluateInvariant('freshness', context).regressionClass, 'observation-freshness-fabricated');
  context.entry = { ...context.entry, id: 'unrelated-feed' };
  assert.equal(evaluateInvariant('freshness', context), null, 'generic feed freshness selection is unchanged');
});

test('typed monitor keeps unknown dates and BLS M13 annual averages unknown even when just fetched', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01') });
  for (const [id, body] of [
    ['energy-eia', { response: { data: [{ ...retainedTypedFixtures['energy-eia'].response.data[0], period: '2026-02-30', value: 0 }] } }],
    ['bls-cpi', { Results: { series: [{ seriesID: 'CUUR0000SA0', data: [{ year: '2025', period: 'M13', periodName: 'Annual', value: '-' }] }] } }]
  ]) {
    const context = typedMonitorContext(id, body);
    context.rawSummary.fetchedAt = Date.now();
    assert.equal(context.rawSummary.newestTimestamp, null);
    assert.equal(context.signalSummary.newestTimestamp, null);
    assert.equal(evaluateInvariant('signal-normalization', context), null, 'unavailable value status and zero are explicit, not empty-output defects');
    assert.equal(evaluateInvariant('freshness', context).regressionClass, id === 'bls-cpi' ? 'cpi-publication-observation-unavailable' : 'observation-freshness-unknown');
    context.signalSummary.items[0].publishedAt = Date.now();
    assert.equal(evaluateInvariant('freshness', context).regressionClass, 'observation-freshness-fabricated');
  }
});

test('typed raw summarization includes every BLS series and ignores retrieval metadata for dates', () => {
  const body = { status: 'REQUEST_SUCCEEDED', Results: [{ series: [
    { seriesID: 'A', data: [{ year: '2024', period: 'M12', value: '0' }] },
    { seriesID: 'B', data: [{ year: '2026', period: 'M08', value: '1' }, { year: '2026', period: 'M13', value: '2' }] }
  ] }], fetchedAt: '2099-01-01', publishedAt: '2099-01-01' };
  const context = typedMonitorContext('bls-cpi', body);
  assert.equal(context.rawSummary.rawItemCount, 3);
  assert.equal(context.rawSummary.newestTimestamp, Date.parse('2026-08-01T00:00:00Z'));
  assert.equal(evaluateInvariant('signal-normalization', context), null);
});

test('typed monitor treats historical epoch milliseconds as observation dates, not seconds', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01') });
  for (const period of ['1970-01-01', '1986-01-03', '1999-12-31']) {
    const body = { response: { data: [{ ...retainedTypedFixtures['energy-eia-brent'].response.data[0], period }] } };
    const context = typedMonitorContext('energy-eia-brent', body);
    assert.equal(context.signalSummary.newestTimestamp, Date.parse(`${period}T00:00:00Z`));
    assert.equal(evaluateInvariant('signal-normalization', context), null);
    assert.equal(evaluateInvariant('freshness', context).regressionClass, 'freshness-window-exceeded');
  }
});

test('typed semantic checks do not disguise explicit normalization errors or invent proof from failed raw transport', () => {
  const context = typedMonitorContext('energy-eia');
  context.signalSummary.error = 'fixture-normalization-failure';
  assert.equal(evaluateInvariant('signal-normalization', context).regressionClass, 'signal-normalization-failed');
  context.signalSummary.error = 'requires_config';
  assert.equal(evaluateInvariant('signal-normalization', context), null);
  context.signalSummary.error = null;
  context.signalSummary.items = [];
  context.rawSummary = { ...context.rawSummary, error: 'timeout' };
  context.proxySummary = context.rawSummary;
  assert.equal(evaluateInvariant('signal-normalization', context), null);
});

test('typed freshness still audits source periods when raw and proxy transport are unavailable', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01') });
  for (const id of ['energy-eia', 'bls-cpi']) {
    const context = typedMonitorContext(id);
    context.rawSummary = { error: 'timeout' };
    context.proxySummary = { error: 'timeout' };
    assert.equal(evaluateInvariant('freshness', context).regressionClass, id === 'bls-cpi' ? 'cpi-publication-period-missing' : 'freshness-window-exceeded');
    context.signalSummary.items[0].publishedAt = Date.now();
    assert.equal(evaluateInvariant('freshness', context).regressionClass, 'observation-freshness-fabricated');
  }
});

test('actual typed audit reports semantic defects and corrected retained output through mocked transport', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  let current;
  let broken = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'fixture.invalid', 'no provider or live monitor transport');
    if (new URL(url).pathname === '/api/feed') return new Response(JSON.stringify({ body: retainedTypedFixtures[current.entry.id], httpStatus: 200 }), { headers: { 'content-type': 'application/json' } });
    const request = JSON.parse(options.body);
    const raw = request.params.name === 'raw.fetch';
    const output = raw ? { data: retainedTypedFixtures[current.entry.id], httpStatus: 200 }
      : { items: broken ? (current.entry.id === 'bls-cpi' ? [] : [{ id: 'bad', title: 'Untitled', publishedAt: Date.now() }]) : current.signalSummary.items };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } }), { headers: { 'content-type': 'application/json' } });
  });
  for (const id of ['energy-eia', 'energy-eia-brent', 'energy-eia-ng', 'bls-cpi']) {
    current = typedMonitorContext(id);
    const options = { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', timeoutMs: 1000, includeStatic: false };
    broken = true;
    const before = await auditEntry(current.entry, options);
    assert.equal(before.raw.error, null);
    assert.equal(before.proxy.error, null);
    assert.ok(before.alerts.some((alert) => alert.regressionClass === 'signal-normalization-unusable'));
    assert.ok(!before.alerts.some((alert) => alert.regressionClass === 'feed-fetch-failed'));
    broken = false;
    const after = await auditEntry(current.entry, options);
    assert.equal(after.signals.count, 3);
    assert.ok(!after.alerts.some((alert) => alert.regressionClass.startsWith('signal-normalization') || alert.regressionClass === 'observation-freshness-fabricated'));
    assert.equal(after.signals.items[0].value, current.signalSummary.items[0].value);
  }
});

async function auditTypedSnapshots(t, id, signalBody, { fallbackUsed = false, corrupt, rawBody = retainedTypedFixtures[id] } = {}) {
  const context = typedMonitorContext(id, rawBody);
  const signalContext = typedMonitorContext(id, signalBody);
  const items = signalContext.signalSummary.items;
  if (corrupt) corrupt(items);
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).hostname, 'fixture.invalid');
    if (new URL(url).pathname === '/api/feed') return new Response(JSON.stringify({ body: rawBody, httpStatus: 200 }), { headers: { 'content-type': 'application/json' } });
    const request = JSON.parse(options.body);
    const output = request.params.name === 'raw.fetch'
      ? { data: rawBody, httpStatus: 200, fallbackUsed: false }
      : { items, fallbackUsed, proxyUsed: fallbackUsed ? 'live-cache' : null };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } }), { headers: { 'content-type': 'application/json' } });
  });
  try {
    return await auditEntry(context.entry, { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', timeoutMs: 1000, includeStatic: false });
  } finally {
    fetchMock.mock.restore();
  }
}

test('typed full audit accepts independent unmatched snapshots with reduced comparison coverage and honest fallback severity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  const body = structuredClone(retainedTypedFixtures['energy-eia']);
  body.response.data = [{ ...body.response.data[0], period: '2026-03-09' }];
  const result = await auditTypedSnapshots(t, 'energy-eia', body, { fallbackUsed: true });
  assert.ok(!result.alerts.some((alert) => alert.regressionClass.startsWith('signal-normalization') || alert.regressionClass === 'observation-freshness-fabricated'));
  assert.equal(result.signals.comparison.status, 'partial');
  assert.equal(result.signals.comparison.unmatchedCount, 1);
  assert.ok(result.alerts.some((alert) => alert.regressionClass === 'freshness-window-exceeded'));
  assert.equal(result.alerts.find((alert) => alert.regressionClass === 'fallback-engaged').severity, 'warning');
});

test('typed full audit measures returned stale observations even when fresh raw has the same keys', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  const body = structuredClone(retainedTypedFixtures['energy-eia-brent']);
  body.response.data = [body.response.data[2]];
  const result = await auditTypedSnapshots(t, 'energy-eia-brent', body, { fallbackUsed: true });
  assert.equal(result.signals.comparison.status, 'complete');
  assert.ok(!result.alerts.some((alert) => alert.regressionClass === 'signal-normalization-unusable' || alert.regressionClass === 'observation-freshness-fabricated'));
  assert.ok(result.alerts.some((alert) => alert.regressionClass === 'freshness-window-exceeded'));
  assert.equal(result.alerts.find((alert) => alert.regressionClass === 'fallback-engaged').severity, 'info');
});

test('typed full audit does not let an unavailable latest value freshen older usable observations', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  const body = structuredClone(retainedTypedFixtures['energy-eia-brent']);
  body.response.data = [{ ...body.response.data[0], value: '-' }, body.response.data[2]];
  const result = await auditTypedSnapshots(t, 'energy-eia-brent', body);
  assert.equal(result.signals.newestTimestamp, Date.parse('2026-09-11T00:00:00Z'));
  assert.ok(result.alerts.some((alert) => alert.regressionClass === 'freshness-window-exceeded'));
  assert.equal(result.alerts.find((alert) => alert.regressionClass === 'signal-normalization-availability-degraded').metadata.availabilityLossCount, 1);
  assert.ok(!result.alerts.some((alert) => alert.regressionClass === 'signal-normalization-unusable'));
});

test('typed full audit retains corruption failures within otherwise legitimate unmatched snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  const body = structuredClone(retainedTypedFixtures['energy-eia']);
  body.response.data[0].period = '2026-03-09';
  for (const corrupt of [
    (items) => { items[0].observationKey = 'malformed-key'; },
    (items) => { items.push({ ...items[0] }); },
    (items) => { delete items[0].value; },
    (items) => { items[0].rawValue = '0'; items[0].value = 99; },
    (items) => { items[0].sourceId = 'energy-eia-ng'; }
  ]) {
    const result = await auditTypedSnapshots(t, 'energy-eia', body, { corrupt });
    assert.ok(result.alerts.some((alert) => alert.regressionClass === 'signal-normalization-unusable'));
  }
  const fabricated = await auditTypedSnapshots(t, 'energy-eia', body, { corrupt: (items) => { items[0].publishedAt = Date.now(); } });
  assert.ok(fabricated.alerts.some((alert) => alert.regressionClass === 'observation-freshness-fabricated'));
});

test('typed full audit exposes coherent numeric availability loss without asserting revision corruption', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  for (const id of ['energy-eia', 'bls-cpi']) {
    const result = await auditTypedSnapshots(t, id, retainedTypedFixtures[id], { corrupt: (items) => {
      for (const item of items) Object.assign(item, { rawValue: null, value: null, valueStatus: 'unavailable' });
    } });
    assert.equal(result.raw.error, null);
    const alert = result.alerts.find((item) => item.regressionClass === 'signal-normalization-availability-degraded');
    assert.ok(alert, 'finite matched raw values must not silently disappear');
    assert.equal(alert.metadata.availabilityLossCount, 3);
    assert.equal(alert.metadata.availableCount, 0);
    assert.ok(!result.alerts.some((item) => item.regressionClass === 'signal-normalization-unusable' || item.regressionClass === 'feed-fetch-failed'));
    const revised = await auditTypedSnapshots(t, id, retainedTypedFixtures[id], { corrupt: (items) => {
      items.forEach((item, index) => Object.assign(item, { rawValue: index ? '99' : '0', value: index ? 99 : 0 }));
    } });
    assert.ok(!revised.alerts.some((item) => item.regressionClass.startsWith('signal-normalization')));
  }
  const unavailable = structuredClone(retainedTypedFixtures['energy-eia']);
  unavailable.response.data.forEach((row) => { row.value = null; });
  const result = await auditTypedSnapshots(t, 'energy-eia', unavailable, { rawBody: unavailable });
  assert.ok(!result.alerts.some((item) => item.regressionClass.startsWith('signal-normalization')));
  assert.ok(result.alerts.some((item) => item.regressionClass === 'observation-freshness-unknown'));
});

function typedReleaseReport() {
  return {
    mcp: 'https://candidate.fixture.invalid/mcp',
    alerts: [],
    feedResults: ['energy-eia', 'energy-eia-brent', 'energy-eia-ng', 'bls-cpi'].map((id) => {
      const context = typedMonitorContext(id);
      return { feedId: id, raw: { ...context.rawSummary, fallbackUsed: false }, signals: { ...context.signalSummary, fallbackUsed: false }, alerts: [] };
    })
  };
}

test('typed series release report accepts offline independent acquisitions and preserves observation age warnings', (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('offline gate must not fetch'); });
  const report = typedReleaseReport();
  assert.equal(report.feedResults[3].raw.parsedBody.Results.series[0].catalog, undefined);
  assert.equal(report.feedResults[3].signals.items[0].description, typedMonitorFeeds.find((feed) => feed.id === 'bls-cpi').name);
  const warning = { feedId: 'bls-cpi', regressionClass: 'freshness-window-exceeded', severity: 'warning', message: 'Observation age, not release lateness' };
  const unrelated = { feedId: 'other-source', regressionClass: 'signal-normalization-failed', severity: 'critical' };
  report.alerts = [warning, unrelated];
  report.feedResults[3].alerts = [warning];
  const unmatched = structuredClone(retainedTypedFixtures['energy-eia']);
  unmatched.response.data[0].period = '2026-03-09';
  report.feedResults[0].signals = { ...typedMonitorContext('energy-eia', unmatched).signalSummary, fallbackUsed: false };
  report.feedResults[1].signals.items[0].rawValue = 0;
  report.feedResults[1].signals.items[0].value = 0;
  const before = JSON.stringify(report);
  const result = verifyTypedSeriesReport(report, report.mcp);
  assert.equal(result.ok, true);
  assert.equal(result.providerCalls, 0);
  assert.equal(result.sources[0].comparison.status, 'partial');
  assert.equal(result.sources[3].observationAgeWarnings[0].message, warning.message);
  assert.equal(JSON.stringify(report), before, 'pure verifier must not mutate reports or suppress warnings');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('typed series release report rejects absent duplicate wrong-endpoint and failed raw/list results', () => {
  for (const mutate of [
    (report) => { report.feedResults.pop(); },
    (report) => { report.feedResults.push(report.feedResults[0]); },
    (report) => { report.mcp = 'https://other.fixture.invalid/mcp'; },
    (report) => { report.feedResults[0].raw.error = 'timeout'; },
    (report) => { report.feedResults[0].signals.error = 'requires_config'; },
    (report) => { report.feedResults[0].raw.parsedBody = {}; },
    (report) => { report.feedResults[0].signals.items = []; report.feedResults[0].signals.count = 0; },
    (report) => { report.feedResults[0].signals.items = 'malformed'; },
    (report) => { report.feedResults[0].signals.count += 1; }
  ]) {
    const report = typedReleaseReport();
    mutate(report);
    assert.throws(() => verifyTypedSeriesReport(report, 'https://candidate.fixture.invalid/mcp'));
  }
});

test('typed series release report holds undersized lists and zero overlap but accepts bounded partial overlap', () => {
  const body = structuredClone(retainedTypedFixtures['energy-eia']);
  body.response.data = Array.from({ length: 30 }, (_, index) => ({ ...body.response.data[0], period: new Date(Date.UTC(2026, 8, index + 1)).toISOString().slice(0, 10) }));
  const context = typedMonitorContext('energy-eia', body);
  const report = typedReleaseReport();
  report.feedResults[0] = { feedId: 'energy-eia', raw: { ...context.rawSummary, fallbackUsed: false }, signals: { ...context.signalSummary, items: context.signalSummary.items.slice(0, 1), count: 1, fallbackUsed: false }, alerts: [] };
  assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_list_coverage_hold' });
  report.feedResults[0].signals.items = context.signalSummary.items.slice(0, 25);
  report.feedResults[0].signals.count = 25;
  assert.equal(verifyTypedSeriesReport(report, report.mcp).ok, true);
  const unmatched = structuredClone(body);
  unmatched.response.data = unmatched.response.data.map((row) => ({ ...row, period: row.period.replace('2026', '2025') }));
  const unmatchedItems = typedMonitorContext('energy-eia', unmatched).signalSummary.items;
  report.feedResults[0].signals.items = unmatchedItems.slice(0, 25);
  assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_comparison_coverage_hold' });
  report.feedResults[0].signals.items[0] = context.signalSummary.items[0];
  const verified = verifyTypedSeriesReport(report, report.mcp);
  assert.equal(verified.ok, true);
  assert.equal(verified.sources[0].comparison.status, 'partial');
  assert.equal(verified.sources[0].comparison.matchedCount, 1);
  assert.equal(verified.sources[0].comparison.unmatchedCount, 24);
});

test('typed series release report holds legitimate fallback separately from mapper corruption', () => {
  for (const mutate of [
    (report) => { report.feedResults[0].raw.fallbackUsed = true; },
    (report) => { report.feedResults[0].signals.fallbackUsed = true; },
    (report) => { report.feedResults[0].raw.stale = true; },
    (report) => { report.feedResults[0].signals.proxyUsed = 'live-cache'; },
    (report) => { report.feedResults[0].raw.fetchedUrl = 'https://static.fixture.invalid/data/feeds/energy-eia.json'; }
  ]) {
    const report = typedReleaseReport();
    mutate(report);
    assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_fallback_hold' });
  }
});

test('typed series release report holds coherent numeric loss but permits zero revisions and unavailable raw rows', () => {
  for (const index of [0, 3]) {
    const report = typedReleaseReport();
    report.feedResults[index].signals.items.forEach((item) => Object.assign(item, { rawValue: null, value: null, valueStatus: 'unavailable' }));
    assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_availability_comparison_hold' });
    report.feedResults[index].signals.items.forEach((item, i) => Object.assign(item, { rawValue: i ? '99' : '0', value: i ? 99 : 0, valueStatus: 'available' }));
    assert.equal(verifyTypedSeriesReport(report, report.mcp).ok, true);
  }
  const report = typedReleaseReport();
  const body = structuredClone(retainedTypedFixtures['energy-eia']);
  body.response.data[0].value = null;
  const context = typedMonitorContext('energy-eia', body);
  report.feedResults[0] = { feedId: 'energy-eia', raw: { ...context.rawSummary, fallbackUsed: false }, signals: { ...context.signalSummary, fallbackUsed: false }, alerts: [] };
  assert.equal(verifyTypedSeriesReport(report, report.mcp).ok, true);
});

test('typed series release report preserves explicit annual unknown-date and unavailable-value representation', () => {
  const report = typedReleaseReport();
  const body = { status: 'REQUEST_SUCCEEDED', Results: { series: [{ seriesID: 'CUUR0000SA0', data: [{ year: '2025', period: 'M13', periodName: 'Annual', value: '-' }] }] } };
  const context = typedMonitorContext('bls-cpi', body);
  report.feedResults[3] = { feedId: 'bls-cpi', raw: { ...context.rawSummary, fallbackUsed: false }, signals: { ...context.signalSummary, fallbackUsed: false }, alerts: [] };
  assert.equal(verifyTypedSeriesReport(report, report.mcp).sources[3].newestObservationTimestamp, null);
  report.feedResults[3].signals.items[0].publishedAt = Date.now();
  assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_semantic_corruption' });
});

test('typed series release report rejects intrinsic identity numeric and source-date corruption and semantic alerts', () => {
  for (const mutate of [
    (report) => { report.feedResults[0].signals.items[0].id = 'wrong-id'; },
    (report) => { report.feedResults[0].signals.items[0].sourceId = 'energy-eia-ng'; },
    (report) => { const list = report.feedResults[0].signals; list.items.push({ ...list.items[0] }); list.count += 1; },
    (report) => { delete report.feedResults[0].signals.items[0].value; },
    (report) => { report.feedResults[0].signals.items[0].value = '96.16'; },
    (report) => { report.feedResults[0].signals.items[0].units = null; },
    (report) => { report.feedResults[0].signals.items[0].publishedAt = Date.now(); },
    (report) => { report.feedResults[0].signals.items[0].observationDate = '2099-01-01'; },
    (report) => { report.feedResults[3].signals.items[0].periodType = 'annual-average'; },
    (report) => { report.feedResults[0].alerts = [{ regressionClass: 'signal-normalization-unusable' }]; },
    (report) => { report.alerts = [{ feedId: 'energy-eia', regressionClass: 'observation-freshness-fabricated' }]; }
  ]) {
    const report = typedReleaseReport();
    mutate(report);
    assert.throws(() => verifyTypedSeriesReport(report, report.mcp));
  }
});

test('typed series release report classifies null observations without aborting the full audit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-30T12:00:00Z') });
  const proof = [];
  for (const id of ['energy-eia', 'bls-cpi']) {
    const result = await auditTypedSnapshots(t, id, retainedTypedFixtures[id], { corrupt: (items) => { items[0] = null; } });
    assert.equal(result.raw.error, null);
    assert.equal(result.signals.items[0], null);
    assert.equal(result.signals.count, 3, 'malformed observations remain visible to the inspector');
    const alert = result.alerts.find((item) => item.regressionClass === 'signal-normalization-unusable');
    assert.equal(alert?.feedId, id);
    assert.equal(alert.metadata.invalidCount, 1);
    const report = typedReleaseReport();
    report.feedResults.find((item) => item.feedId === id).signals = result.signals;
    assert.throws(() => verifyTypedSeriesReport(report, report.mcp), { code: 'typed_semantic_corruption' });
    const context = typedMonitorContext(id);
    const items = [null, undefined, context.signalSummary.items[0]];
    const summary = summarizeSignals({ data: { items } }, context.entry);
    assert.equal(summary.items, items, 'summary must not remove null or undefined items');
    assert.equal(summary.count, 3);
    assert.equal(summary.newestTimestamp, context.signalSummary.items[0].publishedAt);
    assert.equal(evaluateInvariant('signal-normalization', { ...context, signalSummary: summary }).metadata.invalidCount, 2);
    proof.push({ feedId: id, rawError: result.raw.error, returnedCount: result.signals.count,
      nullPreserved: result.signals.items[0] === null, alert, gateHold: 'typed_semantic_corruption',
      directUndefinedPreserved: summary.items[1] === undefined, directInvalidCount: 2 });
  }
  t.diagnostic(`null-guard-proof ${JSON.stringify({ providerCalls: 0, cases: proof })}`);
});

test('typed series release report CLI reads one local report without provider calls', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-series-report-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = typedReleaseReport();
  const reportPath = path.join(root, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const scriptUrl = new URL('../../scripts/verify_typed_series_report.mjs', import.meta.url).href;
  const script = `globalThis.fetch = () => { throw new Error('CLI may not fetch'); }; process.argv = [process.execPath, ${JSON.stringify(new URL(scriptUrl).pathname)}, ${JSON.stringify(reportPath)}, ${JSON.stringify(report.mcp)}]; await import(${JSON.stringify(scriptUrl)});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).providerCalls, 0);
  const failure = spawnSync(process.execPath, ['scripts/verify_typed_series_report.mjs', reportPath, 'https://wrong.fixture.invalid/mcp'], { encoding: 'utf8' });
  assert.notEqual(failure.status, 0);
});

test('typed series release report workflow gate runs after collection and before promotion in the non-CISA branch', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy-mcp-proxy.yml', import.meta.url), 'utf8');
  const smoke = workflow.slice(workflow.indexOf('      - name: Smoke test isolated MCP candidate'), workflow.indexOf('      - name: Promote verified MCP revision'));
  const monitor = smoke.indexOf('node analysis/monitor/run_core_sentinel.mjs');
  const verifier = smoke.indexOf('node scripts/verify_typed_series_report.mjs analysis/monitor/latest.json "${CANDIDATE_URL}/mcp"');
  assert.ok(smoke.indexOf('else') < monitor && monitor > 0 && verifier > monitor);
  assert.ok(verifier < smoke.lastIndexOf('fi'));
  assert.match(smoke, /set -euo pipefail/);
  assert.match(smoke, /tee \/tmp\/mcp-diagnostics\/typed-series-candidate\.json/);
  // The full offline suite includes this spec, with no test-name filter.
  assert.match(workflow.split('\n  deploy:')[0], /run: \/usr\/bin\/time -v npm test/);
});

async function readJsonRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function withSlowProxyFixture({ rawBody, signalItems }, callback) {
  const server = http.createServer(async (request, response) => {
    if (request.url === '/api/feed') {
      setTimeout(() => {
        if (response.destroyed) return;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ body: rawBody, httpStatus: 200 }));
      }, 250);
      return;
    }
    if (request.url === '/mcp') {
      const payload = await readJsonRequest(request);
      const isRaw = payload.params?.name === 'raw.fetch';
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: {
          structuredContent: isRaw
            ? { body: rawBody, httpStatus: 200, fallbackUsed: false }
            : { items: signalItems, fallbackUsed: false }
        }
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await callback({ baseUrl });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const lockWorkerSource = String.raw`
import fs from 'node:fs';

const [
  moduleUrl,
  lockPath,
  releasePath,
  insidePath,
  logPath,
  holdMsRaw,
  timeoutMsRaw,
  staleLockMsRaw
] = process.argv.slice(1);
const { withMonitorPublicationLock } = await import(moduleUrl);
const waitArray = new Int32Array(new SharedArrayBuffer(4));

try {
  withMonitorPublicationLock(lockPath, () => {
    if (insidePath !== '-') {
      fs.writeFileSync(insidePath, String(process.pid), { flag: 'wx' });
    }
    if (logPath !== '-') fs.appendFileSync(logPath, 'enter ' + process.pid + '\n');
    process.stdout.write('entered ' + process.pid + '\n');
    if (releasePath === '-') {
      Atomics.wait(waitArray, 0, 0, Number(holdMsRaw));
    } else {
      while (!fs.existsSync(releasePath)) Atomics.wait(waitArray, 0, 0, 10);
    }
    if (logPath !== '-') fs.appendFileSync(logPath, 'exit ' + process.pid + '\n');
    if (insidePath !== '-') fs.unlinkSync(insidePath);
  }, {
    timeoutMs: Number(timeoutMsRaw),
    staleLockMs: Number(staleLockMsRaw)
  });
  process.stdout.write('released ' + process.pid + '\n');
} catch (error) {
  console.error(error?.stack || error);
  process.exitCode = 2;
}
`;

const delayedReclaimerSource = String.raw`
import fs from 'node:fs';

const [moduleUrl, lockPath, observedPath, resumePath, insidePath, logPath] = process.argv.slice(1);
const waitArray = new Int32Array(new SharedArrayBuffer(4));
const renameSync = fs.renameSync;
let delayed = false;
fs.renameSync = (source, destination) => {
  if (!delayed && source === lockPath && destination.includes('.retired-')) {
    delayed = true;
    fs.writeFileSync(observedPath, String(process.pid), { flag: 'wx' });
    process.stdout.write('observed ' + process.pid + '\n');
    while (!fs.existsSync(resumePath)) Atomics.wait(waitArray, 0, 0, 10);
  }
  return renameSync(source, destination);
};

const { withMonitorPublicationLock } = await import(moduleUrl);
try {
  withMonitorPublicationLock(lockPath, () => {
    fs.writeFileSync(insidePath, String(process.pid), { flag: 'wx' });
    fs.appendFileSync(logPath, 'enter ' + process.pid + '\n');
    process.stdout.write('entered ' + process.pid + '\n');
    Atomics.wait(waitArray, 0, 0, 25);
    fs.appendFileSync(logPath, 'exit ' + process.pid + '\n');
    fs.unlinkSync(insidePath);
  }, { timeoutMs: 3000, staleLockMs: 60000 });
  process.stdout.write('released ' + process.pid + '\n');
} catch (error) {
  console.error(error?.stack || error);
  process.exitCode = 2;
}
`;

function spawnLockWorker({
  lockPath,
  releasePath = '-',
  insidePath = '-',
  logPath = '-',
  holdMs = 25,
  timeoutMs = 3000,
  staleLockMs = 60000
}) {
  const child = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    lockWorkerSource,
    baselineModuleUrl,
    lockPath,
    releasePath,
    insidePath,
    logPath,
    String(holdMs),
    String(timeoutMs),
    String(staleLockMs)
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  let enteredSettled = false;
  let resolveEntered;
  let rejectEntered;
  const entered = new Promise((resolve, reject) => {
    resolveEntered = resolve;
    rejectEntered = reject;
  });
  entered.catch(() => {});
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (!enteredSettled && stdout.includes('entered ')) {
      enteredSettled = true;
      resolveEntered(stdout);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const completed = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (!enteredSettled) {
        enteredSettled = true;
        rejectEntered(new Error(`Lock worker exited before acquiring: ${stderr || stdout}`));
      }
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Lock worker exited ${code ?? signal}: ${stderr || stdout}`));
      }
    });
  });
  return { child, entered, completed, output: () => ({ stdout, stderr }) };
}

function spawnDelayedReclaimer({ lockPath, observedPath, resumePath, insidePath, logPath }) {
  const child = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    delayedReclaimerSource,
    baselineModuleUrl,
    lockPath,
    observedPath,
    resumePath,
    insidePath,
    logPath
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  let resolveObserved;
  let rejectObserved;
  let resolveEntered;
  let rejectEntered;
  const observed = new Promise((resolve, reject) => {
    resolveObserved = resolve;
    rejectObserved = reject;
  });
  const entered = new Promise((resolve, reject) => {
    resolveEntered = resolve;
    rejectEntered = reject;
  });
  observed.catch(() => {});
  entered.catch(() => {});
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.includes('observed ')) resolveObserved(stdout);
    if (stdout.includes('entered ')) resolveEntered(stdout);
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const completed = new Promise((resolve, reject) => {
    child.on('error', (error) => {
      rejectObserved(error);
      rejectEntered(error);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const error = new Error(`Delayed reclaimer exited ${code ?? signal}: ${stderr || stdout}`);
        rejectObserved(error);
        rejectEntered(error);
        reject(error);
      }
    });
  });
  return { child, observed, entered, completed, output: () => ({ stdout, stderr }) };
}

function lockOwnerPath(lockPath) {
  return path.join(lockPath, 'owner.json');
}

function readLockOwner(lockPath) {
  return JSON.parse(fs.readFileSync(lockOwnerPath(lockPath), 'utf8'));
}

function writeLockOwner(lockPath, owner) {
  fs.mkdirSync(lockPath, { recursive: true, mode: 0o700 });
  fs.writeFileSync(lockOwnerPath(lockPath), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
}

function retiredLockPath(lockPath, token) {
  return `${lockPath}.retired-${token}`;
}

function nonLockStateEntries(directory) {
  return fs.readdirSync(directory).filter((name) => !name.includes('.lock.'));
}

function buildContext(entry, proxySummary, signalSummary = { error: null, items: [], count: 0, newestTimestamp: null }) {
  return {
    entry,
    proxySummary,
    rawSummary: proxySummary,
    signalSummary
  };
}

function snapshotRecord(raw) {
  if (raw === null) {
    return { previousBase64: null, previousSha256: null };
  }
  const buffer = Buffer.from(raw);
  return {
    previousBase64: buffer.toString('base64'),
    previousSha256: hashContent(buffer.toString('utf8'))
  };
}

function rollbackRecord(raw, outputDir, stagedPath) {
  if (raw === null) {
    return { rollback: null, previousSha256: null };
  }
  const rollbackPath = `${stagedPath}.rollback`;
  fs.writeFileSync(rollbackPath, raw);
  return {
    rollback: path.relative(outputDir, rollbackPath),
    previousSha256: hashContent(raw)
  };
}

function writePendingMonitorPublication({
  baselineDir,
  outputDir,
  mode,
  scopeId,
  state = 'pending',
  publication,
  baselineRaw,
  previousBaselineRaw,
  artifacts
}) {
  const journalPath = monitorPublicationJournalPath(mode, baselineDir, scopeId);
  const stages = {};
  for (const [key, artifact] of Object.entries(artifacts)) {
    const targetPath = path.join(outputDir, artifact.target);
    const stagedPath = `${targetPath}.fixture.stage`;
    fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
    fs.writeFileSync(stagedPath, artifact.raw);
    stages[key] = {
      target: artifact.target,
      staged: path.relative(outputDir, stagedPath),
      sha256: hashContent(artifact.raw),
      ...rollbackRecord(artifact.previousRaw ?? null, outputDir, stagedPath)
    };
  }
  const publicationRaw = JSON.stringify(publication, null, 2);
  const markerPath = path.join(outputDir, 'latest-commit.json');
  const headPath = monitorPublicationHeadPath(baselineDir);
  const markerRaw = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : null;
  const headRaw = fs.existsSync(headPath) ? fs.readFileSync(headPath, 'utf8') : null;
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.writeFileSync(journalPath, JSON.stringify({
    schemaVersion: MONITOR_PENDING_PUBLICATION_SCHEMA_VERSION,
    state,
    mode,
    scopeId,
    outputDir,
    publication,
    baseline: {
      path: `${mode}.${scopeId}.json`,
      sha256: hashContent(baselineRaw),
      newBase64: Buffer.from(baselineRaw).toString('base64'),
      ...snapshotRecord(previousBaselineRaw)
    },
    stages,
    marker: {
      target: 'latest-commit.json',
      sha256: hashContent(publicationRaw),
      ...snapshotRecord(markerRaw)
    },
    head: {
      path: path.basename(headPath),
      sha256: hashContent(publicationRaw),
      ...snapshotRecord(headRaw)
    }
  }, null, 2));
  return { journalPath, stages };
}

test('CLI can allow alerts without failing workflow runs', () => {
  assert.equal(parseCliArgs([]).allowAlerts, false);
  assert.equal(parseCliArgs(['--allow-alerts']).allowAlerts, true);
  assert.equal(parseCliArgs([]).allowLegacyBaseline, false);
  assert.equal(parseCliArgs(['--allow-legacy-baseline']).allowLegacyBaseline, true);
  assert.equal(parseCliArgs(['--scope-tag', 'tenant-alpha']).scopeTag, 'tenant-alpha');
});

test('atomic JSON writer keeps pretty output by default and supports lossless compact output', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-json-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const value = { diagnostics: { unknown: null, available: false, count: 0, text: 'line\n  indentation' }, items: [1, 2] };
  const prettyPath = path.join(root, 'pretty.json');
  const compactPath = path.join(root, 'compact.json');
  writeJson(prettyPath, value);
  writeJson(compactPath, value, 0);
  assert.equal(fs.readFileSync(prettyPath, 'utf8'), JSON.stringify(value, null, 2));
  assert.equal(fs.readFileSync(compactPath, 'utf8'), JSON.stringify(value));
  assert.deepEqual(JSON.parse(fs.readFileSync(compactPath, 'utf8')), value);
  assert.deepEqual(fs.readdirSync(root).sort(), ['compact.json', 'pretty.json']);
});

test('monitor publication writes lossless compact latest and history with byte-bound markers', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-compact-publication-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'output');
  const baselineDir = path.join(root, 'state');
  const base = 'https://fixture.invalid';
  const mcp = `${base}/mcp`;
  const stamp = '2026-09-30T12:00:00.000Z';
  const cisaBody = { vulnerabilities: [{ cveID: 'CVE-2026-0001', dateAdded: '2026-09-30', vulnerabilityName: 'Fixture' }] };
  const bodyFor = (id) => retainedTypedFixtures[id] || (id === 'cisa-kev' ? cisaBody : { data: [{ id: 'fixture', value: 0, publishedAt: stamp }] });
  let fixtureCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    fixtureCalls += 1;
    const parsed = new URL(url);
    if (options.method !== 'POST') {
      return new Response(fixture('docs-contract.html'), { headers: { 'content-type': 'text/html' } });
    }
    assert.equal(parsed.hostname, 'fixture.invalid', 'all API calls use intercepted fixture transport');
    const request = JSON.parse(options.body);
    if (parsed.pathname === '/api/feed') {
      return Response.json({ body: bodyFor(request.id), httpStatus: 200, fetchedAt: stamp,
        stale: true, fallback: 'live-cache', ...(request.id === 'openaq-api' ? { error: 'fixture-failure' } : {}) });
    }
    assert.equal(parsed.pathname, '/mcp');
    const id = request.params.arguments.sourceId;
    const output = request.params.name === 'raw.fetch'
      ? { data: bodyFor(id), httpStatus: 200, fallbackUsed: true, proxyUsed: 'live-cache' }
      : { items: retainedTypedFixtures[id] ? typedMonitorContext(id).signalSummary.items
        : [{ id: `fixture:${id}`, sourceId: id, title: 'Fixture', publishedAt: Date.parse(stamp),
          forensicTriage: { status: 'fixture', evidence: ['retained'] } }], fallbackUsed: true };
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } });
  });

  const report = await runMonitor('core', [
    '--base', base, '--mcp', mcp, '--static', base,
    '--output-dir', outputDir, '--baseline-dir', baselineDir, '--no-static'
  ]);
  assert.ok(fixtureCalls > 0);
  const latestRaw = fs.readFileSync(path.join(outputDir, 'latest.json'), 'utf8');
  const markerRaw = fs.readFileSync(path.join(outputDir, 'latest-commit.json'), 'utf8');
  const marker = JSON.parse(markerRaw);
  const historyRaw = fs.readFileSync(path.join(outputDir, marker.artifacts.history.path), 'utf8');
  assert.equal(latestRaw, JSON.stringify(report));
  assert.equal(historyRaw, latestRaw);
  assert.deepEqual(JSON.parse(latestRaw), JSON.parse(JSON.stringify(report, null, 2)));
  assert.ok(Buffer.byteLength(latestRaw) < Buffer.byteLength(JSON.stringify(report, null, 2)));
  assert.deepEqual(JSON.parse(latestRaw).feedResults.find((result) => result.feedId === 'cisa-kev').raw.parsedBody, cisaBody);
  assert.ok(report.feedResults.find((result) => result.feedId === 'energy-eia').signals.comparison);
  assert.ok(report.feedResults.find((result) => result.feedId === 'cisa-kev').signals.items[0].forensicTriage);
  assert.equal(report.feedResults.find((result) => result.feedId === 'openaq-api').proxy.error, 'fixture-failure');
  assert.ok(report.docResults.length > 0 && report.docResults.every((result) => result.hash));
  assert.ok(report.alerts.length > 0);
  assert.equal(marker.runStartedAt, report.runStartedAt);
  assert.equal(marker.generatedAt, report.generatedAt);
  for (const [name, artifact] of Object.entries(marker.artifacts)) {
    const artifactRoot = name === 'baseline' ? baselineDir : outputDir;
    const raw = fs.readFileSync(path.join(artifactRoot, artifact.path), 'utf8');
    assert.equal(artifact.sha256, hashContent(raw), name);
    if (name === 'baseline') assert.equal(raw, `${JSON.stringify(JSON.parse(raw), null, 2)}\n`);
  }
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.md'), 'utf8'), buildMarkdownReport(report));
  assert.equal(markerRaw, JSON.stringify(marker, null, 2));
  assert.equal(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8'), markerRaw);
  assert.equal(fs.existsSync(monitorPublicationJournalPath('core', baselineDir, marker.scopeId)), false);
  assert.equal(fs.existsSync(monitorPublicationLockPath(baselineDir)), false);
  assert.deepEqual(fs.readdirSync(path.join(outputDir, 'history')), [path.basename(marker.artifacts.history.path)]);
  assert.deepEqual(fs.readdirSync(outputDir).sort(), ['history', 'latest-commit.json', 'latest.json', 'latest.md']);
});

test('only semantic supersession suppresses critical monitor exit status', () => {
  const criticalReport = {
    summary: { critical: 1 },
    semanticSuperseded: false
  };
  assert.equal(shouldFailMonitorRun(criticalReport), true);
  assert.equal(shouldFailMonitorRun(criticalReport, { allowAlerts: true }), false);
  assert.equal(shouldFailMonitorRun({ ...criticalReport, semanticSuperseded: true }), false);
  assert.equal(shouldFailMonitorRun({ ...criticalReport, publicationSuperseded: true }), true);
  assert.equal(shouldFailMonitorRun({ summary: { critical: 1 }, superseded: true }), false);
});

test('monitor baseline location has a durable host default and explicit CLI override', () => {
  assert.equal(
    defaultMonitorBaselineDir({ env: {}, homeDir: '/home/example' }),
    path.join('/home/example', '.local', 'state', 'the-situation-room-ai', 'monitor')
  );
  assert.equal(
    defaultMonitorBaselineDir({ env: { XDG_STATE_HOME: '/state' }, homeDir: '/ignored' }),
    path.join('/state', 'the-situation-room-ai', 'monitor')
  );
  assert.equal(
    defaultMonitorBaselineDir({ env: { SR_MONITOR_BASELINE_DIR: '/custom/state' }, homeDir: '/ignored' }),
    '/custom/state'
  );
  assert.equal(parseCliArgs(['--baseline-dir', '/tmp/monitor-state']).baselineDir, '/tmp/monitor-state');
});

test('monitor publication lock enforces mutual exclusion across real child processes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-workers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const insidePath = path.join(root, 'inside');
  const logPath = path.join(root, 'order.log');
  const workers = Array.from({ length: 4 }, () => spawnLockWorker({
    lockPath,
    insidePath,
    logPath,
    holdMs: 40
  }));
  t.after(() => {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }
    }
  });

  await Promise.all(workers.map((worker) => worker.completed));

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  let active = 0;
  let maximumActive = 0;
  for (const line of lines) {
    if (line.startsWith('enter ')) active += 1;
    if (line.startsWith('exit ')) active -= 1;
    maximumActive = Math.max(maximumActive, active);
    assert.ok(active >= 0, line);
  }
  assert.equal(lines.length, workers.length * 2);
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
  assert.equal(fs.existsSync(insidePath), false);
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.includes('.candidate-') || name.includes('.release-')),
    []
  );
});

test('same-host live lock owners are never reclaimed solely because they are stale', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const releasePath = path.join(root, 'release-holder');
  const holder = spawnLockWorker({ lockPath, releasePath });
  t.after(() => {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill('SIGKILL');
    }
  });
  await holder.entered;
  const owner = readLockOwner(lockPath);

  assert.throws(
    () => withMonitorPublicationLock(lockPath, () => {}, {
      timeoutMs: 75,
      staleLockMs: 0
    }),
    /Timed out waiting for monitor baseline lock/
  );
  assert.equal(readLockOwner(lockPath).token, owner.token);

  fs.writeFileSync(releasePath, 'release');
  await holder.completed;
  assert.equal(fs.existsSync(lockPath), false);
});

test('fresh dead same-host lock owners are reclaimed before the stale-age threshold', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-dead-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const holder = spawnLockWorker({
    lockPath,
    releasePath: path.join(root, 'never-release')
  });
  await holder.entered;
  const deadOwner = readLockOwner(lockPath);
  holder.child.kill('SIGKILL');
  await assert.rejects(holder.completed, /Lock worker exited/);

  let acquired = false;
  withMonitorPublicationLock(lockPath, () => {
    acquired = true;
  }, { timeoutMs: 500 });

  assert.equal(acquired, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(retiredLockPath(lockPath, deadOwner.token)), true);
});

test('an old lock holder cannot release a successor generation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-token-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const releaseOldPath = path.join(root, 'release-old');
  const releaseNewPath = path.join(root, 'release-new');
  const oldHolder = spawnLockWorker({ lockPath, releasePath: releaseOldPath });
  let newHolder = null;
  t.after(() => {
    for (const worker of [oldHolder, newHolder]) {
      if (worker?.child.exitCode === null && worker?.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }
    }
  });
  await oldHolder.entered;
  const oldOwner = readLockOwner(lockPath);
  fs.writeFileSync(lockOwnerPath(lockPath), `${JSON.stringify({
    ...oldOwner,
    pid: 99999999,
    processStartIdentityVerified: true,
    acquiredAt: '2000-01-01T00:00:00.000Z'
  }, null, 2)}\n`);

  newHolder = spawnLockWorker({
    lockPath,
    releasePath: releaseNewPath,
    staleLockMs: 0
  });
  await newHolder.entered;
  const newOwner = readLockOwner(lockPath);
  assert.notEqual(newOwner.token, oldOwner.token);

  fs.writeFileSync(releaseOldPath, 'release');
  await oldHolder.completed;
  assert.equal(readLockOwner(lockPath).token, newOwner.token);
  assert.throws(
    () => withMonitorPublicationLock(lockPath, () => {}, { timeoutMs: 75 }),
    /Timed out waiting for monitor baseline lock/
  );

  fs.writeFileSync(releaseNewPath, 'release');
  await newHolder.completed;
  assert.equal(fs.existsSync(lockPath), false);
});

test('foreign-host lock evidence requires staleness before reclamation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-foreign-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const foreignOwner = {
    schemaVersion: 1,
    token: '11111111-1111-4111-8111-111111111111',
    pid: 12345,
    hostname: `${os.hostname()}-other`,
    processStartIdentity: 'foreign-process-start',
    processStartIdentityVerified: true,
    acquiredAt: new Date().toISOString()
  };
  writeLockOwner(lockPath, foreignOwner);

  assert.throws(
    () => withMonitorPublicationLock(lockPath, () => {}, {
      timeoutMs: 50,
      staleLockMs: 60000
    }),
    /Timed out waiting for monitor baseline lock/
  );
  foreignOwner.acquiredAt = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(lockOwnerPath(lockPath), `${JSON.stringify(foreignOwner, null, 2)}\n`);

  let acquired = false;
  withMonitorPublicationLock(lockPath, () => {
    acquired = true;
  }, { timeoutMs: 500, staleLockMs: 0 });
  assert.equal(acquired, true);
  assert.equal(fs.existsSync(retiredLockPath(lockPath, foreignOwner.token)), true);
});

test('fresh same-host PID reuse evidence reclaims the prior owner immediately', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-pid-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const reusedPidOwner = {
    schemaVersion: 1,
    token: '22222222-2222-4222-8222-222222222222',
    pid: process.pid,
    hostname: os.hostname(),
    processStartIdentity: 'different-process-start-generation',
    processStartIdentityVerified: true,
    acquiredAt: new Date().toISOString()
  };
  writeLockOwner(lockPath, reusedPidOwner);

  let acquired = false;
  withMonitorPublicationLock(lockPath, () => {
    acquired = true;
  }, { timeoutMs: 500 });

  assert.equal(acquired, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(retiredLockPath(lockPath, reusedPidOwner.token)), true);
});

test('unverified process-start evidence never reclaims a live same-host owner', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-unverified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const unverifiedOwner = {
    schemaVersion: 1,
    token: '33333333-3333-4333-8333-333333333333',
    pid: process.pid,
    hostname: os.hostname(),
    processStartIdentity: `unverified:${process.pid}:unknown`,
    processStartIdentityVerified: false,
    acquiredAt: '2000-01-01T00:00:00.000Z'
  };
  writeLockOwner(lockPath, unverifiedOwner);

  assert.throws(
    () => withMonitorPublicationLock(lockPath, () => {}, {
      timeoutMs: 75,
      staleLockMs: 0
    }),
    /Timed out waiting for monitor baseline lock/
  );
  assert.equal(readLockOwner(lockPath).token, unverifiedOwner.token);
});

test('simultaneous stale reclaimers retain multiprocess mutual exclusion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-reclaimers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const insidePath = path.join(root, 'inside');
  const logPath = path.join(root, 'order.log');
  const deadOwner = {
    schemaVersion: 1,
    token: '44444444-4444-4444-8444-444444444444',
    pid: 99999999,
    hostname: os.hostname(),
    processStartIdentity: 'unverified:99999999:unknown',
    processStartIdentityVerified: false,
    acquiredAt: new Date().toISOString()
  };
  writeLockOwner(lockPath, deadOwner);
  const workers = Array.from({ length: 4 }, () => spawnLockWorker({
    lockPath,
    insidePath,
    logPath,
    holdMs: 40
  }));
  t.after(() => {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }
    }
  });

  await Promise.all(workers.map((worker) => worker.completed));

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  let active = 0;
  let maximumActive = 0;
  for (const line of lines) {
    if (line.startsWith('enter ')) active += 1;
    if (line.startsWith('exit ')) active -= 1;
    maximumActive = Math.max(maximumActive, active);
    assert.ok(active >= 0, line);
  }
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(retiredLockPath(lockPath, deadOwner.token)), true);
});

test('a delayed stale reclaimer cannot retire a successor generation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-lock-aba-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, 'publication.lock');
  const observedPath = path.join(root, 'observed');
  const resumePath = path.join(root, 'resume-delayed');
  const releaseSuccessorPath = path.join(root, 'release-successor');
  const insidePath = path.join(root, 'inside');
  const logPath = path.join(root, 'order.log');
  const deadOwner = {
    schemaVersion: 1,
    token: '55555555-5555-4555-8555-555555555555',
    pid: 99999999,
    hostname: os.hostname(),
    processStartIdentity: 'unverified:99999999:unknown',
    processStartIdentityVerified: false,
    acquiredAt: new Date().toISOString()
  };
  writeLockOwner(lockPath, deadOwner);
  const delayed = spawnDelayedReclaimer({
    lockPath,
    observedPath,
    resumePath,
    insidePath,
    logPath
  });
  let successor = null;
  t.after(() => {
    if (fs.existsSync(root) && !fs.existsSync(resumePath)) {
      fs.writeFileSync(resumePath, 'resume');
    }
    for (const worker of [delayed, successor]) {
      if (worker?.child.exitCode === null && worker?.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }
    }
  });
  await delayed.observed;

  successor = spawnLockWorker({
    lockPath,
    releasePath: releaseSuccessorPath,
    insidePath,
    logPath
  });
  await successor.entered;
  const successorOwner = readLockOwner(lockPath);
  fs.writeFileSync(resumePath, 'resume');
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(readLockOwner(lockPath).token, successorOwner.token);
  assert.equal(delayed.output().stdout.includes('entered '), false);
  assert.equal(fs.readFileSync(insidePath, 'utf8'), String(successor.child.pid));

  fs.writeFileSync(releaseSuccessorPath, 'release');
  await successor.completed;
  await delayed.entered;
  await delayed.completed;

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  let active = 0;
  let maximumActive = 0;
  for (const line of lines) {
    if (line.startsWith('enter ')) active += 1;
    if (line.startsWith('exit ')) active -= 1;
    maximumActive = Math.max(maximumActive, active);
  }
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
  assert.equal(fs.existsSync(retiredLockPath(lockPath, deadOwner.token)), true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('monitor baselines persist across output directories and isolate core from full', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-baseline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp', staticBase: 'https://static' });
  const coreReport = {
    mode: 'core',
    generatedAt: '2026-07-10T12:00:00.000Z',
    alerts: [{ dedupeKey: 'feed-a:stale', severity: 'warning' }],
    docResults: [{ key: 'docs:https://example.com', hash: 'hash-a', normalizedText: 'large content' }]
  };

  writeMonitorBaselineAtomic(coreReport, { baselineDir, scope });

  const fromFreshOutput = loadMonitorBaseline('core', {
    baselineDir,
    legacyLatestPath: path.join(root, 'fresh-worktree', 'analysis', 'monitor', 'latest.json'),
    scope
  });
  assert.equal(fromFreshOutput.source, 'durable');
  assert.deepEqual(fromFreshOutput.report.alerts, coreReport.alerts);
  assert.deepEqual(fromFreshOutput.report.docResults, [{ key: 'docs:https://example.com', hash: 'hash-a' }]);

  const fullBaseline = loadMonitorBaseline('full', { baselineDir, scope });
  assert.equal(fullBaseline.source, 'empty');
  assert.equal(fullBaseline.report, null);
  assert.notEqual(
    monitorBaselinePath('core', baselineDir, scope.id),
    monitorBaselinePath('full', baselineDir, scope.id)
  );
  assert.deepEqual(nonLockStateEntries(baselineDir), [`core.${scope.id}.json`]);
});

test('monitor baseline scopes isolate diagnostic options from production comparisons', () => {
  const production = buildMonitorBaselineScope({
    base: 'https://feed',
    mcp: 'https://mcp',
    staticBase: 'https://static',
    includeDocs: true,
    includeStatic: true,
    timeoutMs: 30000
  });
  const withoutDocs = buildMonitorBaselineScope({
    base: 'https://feed',
    mcp: 'https://mcp',
    staticBase: 'https://static',
    includeDocs: false,
    includeStatic: true,
    timeoutMs: 30000
  });
  const localFeed = buildMonitorBaselineScope({
    base: 'http://127.0.0.1:5173',
    mcp: 'https://mcp',
    staticBase: 'https://static',
    includeDocs: true,
    includeStatic: true,
    timeoutMs: 30000
  });
  assert.notEqual(production.id, withoutDocs.id);
  assert.notEqual(production.id, localFeed.id);
});

test('monitor baseline retains the last successful doc hash and replaces files atomically', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-atomic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previousReport = {
    mode: 'full',
    runStartedAt: '2026-07-10T11:55:00.000Z',
    generatedAt: '2026-07-10T12:00:00.000Z',
    alerts: [],
    docResults: [{ key: 'docs:https://example.com', hash: 'last-good' }]
  };
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  writeMonitorBaselineAtomic(previousReport, { baselineDir: root, scope });
  writeMonitorBaselineAtomic({
    ...previousReport,
    runStartedAt: '2026-07-10T12:55:00.000Z',
    generatedAt: '2026-07-10T13:00:00.000Z',
    docResults: [{ key: 'docs:https://example.com', hash: null }]
  }, { baselineDir: root, previousReport, scope });

  const loaded = loadMonitorBaseline('full', { baselineDir: root, scope });
  assert.equal(loaded.report.generatedAt, '2026-07-10T13:00:00.000Z');
  assert.equal(loaded.report.docResults[0].hash, 'last-good');
  assert.deepEqual(nonLockStateEntries(root), [`full.${scope.id}.json`]);
});

test('older-starting monitor run cannot replace a newer-start baseline after finishing later', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-ordering-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const newerStart = {
    mode: 'full',
    runStartedAt: '2026-07-10T12:55:00.000Z',
    generatedAt: '2026-07-10T13:00:00.000Z',
    alerts: [{ dedupeKey: 'newer-observation' }],
    docResults: []
  };
  writeMonitorBaselineAtomic(newerStart, { baselineDir: root, scope });
  let staleRunPublished = false;
  const staleWrite = writeMonitorBaselineAtomic({
    mode: 'full',
    runStartedAt: '2026-07-10T12:30:00.000Z',
    generatedAt: '2026-07-10T14:00:00.000Z',
    alerts: [{ dedupeKey: 'older-observation' }],
    docResults: []
  }, {
    baselineDir: root,
    scope,
    beforeCommit: () => {
      staleRunPublished = true;
    }
  });

  const afterOlderWrite = loadMonitorBaseline('full', { baselineDir: root, scope });
  assert.equal(staleWrite.written, false);
  assert.equal(staleWrite.semanticSupersededReason, 'scope-baseline');
  assert.equal(staleWrite.semanticSupersededBy.runStartedAt, newerStart.runStartedAt);
  assert.equal(staleWrite.publicationSupersededBy, undefined);
  assert.equal(staleRunPublished, false);
  assert.equal(afterOlderWrite.report.generatedAt, '2026-07-10T13:00:00.000Z');
  assert.equal(afterOlderWrite.report.runStartedAt, '2026-07-10T12:55:00.000Z');
  assert.deepEqual(afterOlderWrite.report.alerts, [{ dedupeKey: 'newer-observation' }]);
  assert.deepEqual(nonLockStateEntries(root), [`full.${scope.id}.json`]);
});

test('incomparable publication heads never suppress monitor alert semantics', (t) => {
  const critical = { dedupeKey: 'non-core:critical', feedId: 'non-core', severity: 'critical' };
  const resolved = { dedupeKey: 'docs:resolved', feedId: 'docs', severity: 'warning' };
  const conflicts = [
    { label: 'mode', publishedMode: 'core', publishedScopeId: null },
    { label: 'scope', publishedMode: 'full', publishedScopeId: 'other-production-scope' }
  ];

  for (const conflict of conflicts) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `situation-room-monitor-${conflict.label}-ordering-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const baselineDir = path.join(root, 'state');
    const outputDir = path.join(root, 'output');
    fs.mkdirSync(outputDir, { recursive: true });
    const publicationMarkerPath = path.join(outputDir, 'latest-commit.json');
    const publicationHeadPath = monitorPublicationHeadPath(baselineDir);
    const candidateScope = buildMonitorBaselineScope({
      base: 'https://feed',
      mcp: 'https://mcp',
      timeoutMs: 1000
    });
    const newerPublication = {
      schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
      commitState: 'complete',
      mode: conflict.publishedMode,
      runStartedAt: '2026-07-10T13:00:00.000Z',
      generatedAt: '2026-07-10T13:01:00.000Z',
      scopeId: conflict.publishedScopeId || candidateScope.id,
      artifacts: {}
    };
    fs.mkdirSync(baselineDir, { recursive: true });
    fs.writeFileSync(publicationHeadPath, JSON.stringify(newerPublication));
    const candidate = {
      mode: 'full',
      runStartedAt: '2026-07-10T12:00:00.000Z',
      generatedAt: '2026-07-10T14:00:00.000Z',
      notify: true,
      summary: { critical: 1, warning: 0, info: 0 },
      alerts: [critical],
      docResults: [],
      deltas: {
        newAlerts: [critical],
        resolvedAlerts: [resolved],
        ongoingAlerts: []
      }
    };
    let reportRebased = false;
    let artifactsPublished = false;
    const result = writeMonitorBaselineAtomic(candidate, {
      baselineDir,
      scope: candidateScope,
      publicationLockPath: monitorPublicationLockPath(baselineDir),
      publicationMarkerPath,
      publicationHeadPath,
      prepareReport: () => {
        reportRebased = true;
        return candidate;
      },
      beforeCommit: () => {
        artifactsPublished = true;
      }
    });
    const disposition = applyMonitorWriteDisposition(candidate, result);

    assert.equal(result.written, false, conflict.label);
    assert.equal(result.semanticSupersededBy, undefined, conflict.label);
    assert.equal(result.publicationSupersededReason, 'shared-publication', conflict.label);
    assert.equal(result.publicationSupersededBy.runStartedAt, newerPublication.runStartedAt, conflict.label);
    assert.equal(reportRebased, true, conflict.label);
    assert.equal(artifactsPublished, false, conflict.label);
    assert.equal(disposition.superseded, false, conflict.label);
    assert.equal(disposition.semanticSuperseded, false, conflict.label);
    assert.equal(disposition.publicationSuperseded, true, conflict.label);
    assert.equal(disposition.notify, true, conflict.label);
    assert.deepEqual(disposition.deltas, candidate.deltas, conflict.label);
    assert.deepEqual(disposition.alerts, candidate.alerts, conflict.label);
    assert.equal(shouldFailMonitorRun(disposition), true, conflict.label);
    assert.equal(
      fs.existsSync(monitorBaselinePath('full', baselineDir, candidateScope.id)),
      false,
      conflict.label
    );
    assert.equal(fs.existsSync(publicationMarkerPath), false, conflict.label);
    assert.deepEqual(JSON.parse(fs.readFileSync(publicationHeadPath, 'utf8')), newerPublication);
  }
});

test('semantic supersession still clears obsolete deltas and failure behavior', () => {
  const critical = { dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' };
  const candidate = {
    mode: 'full',
    notify: true,
    summary: { critical: 1 },
    alerts: [critical],
    docResults: [],
    deltas: { newAlerts: [critical], resolvedAlerts: [], ongoingAlerts: [] }
  };
  const newerBaseline = {
    mode: 'full',
    scope: { id: 'production' },
    runStartedAt: '2026-07-10T13:00:00.000Z',
    generatedAt: '2026-07-10T13:01:00.000Z'
  };
  const disposition = applyMonitorWriteDisposition(candidate, {
    written: false,
    semanticSupersededBy: newerBaseline,
    semanticSupersededReason: 'scope-baseline',
    report: candidate
  });

  assert.equal(disposition.superseded, true);
  assert.equal(disposition.semanticSuperseded, true);
  assert.equal(disposition.publicationSuperseded, true);
  assert.equal(disposition.notify, false);
  assert.deepEqual(disposition.deltas, { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [] });
  assert.equal(shouldFailMonitorRun(disposition), false);
});

test('baseline transaction recomputes alert deltas against the state committed under its lock', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-transaction-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const alert = { dedupeKey: 'feed-a:stale', feedId: 'feed-a', severity: 'warning' };
  const originallyLoaded = {
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:01:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(originallyLoaded, { baselineDir: root, scope });
  writeMonitorBaselineAtomic({
    ...originallyLoaded,
    runStartedAt: '2026-07-10T12:05:00.000Z',
    generatedAt: '2026-07-10T12:06:00.000Z',
    alerts: [alert]
  }, { baselineDir: root, previousReport: originallyLoaded, scope });

  let publishedReport = null;
  const candidate = {
    ...originallyLoaded,
    runStartedAt: '2026-07-10T12:10:00.000Z',
    generatedAt: '2026-07-10T12:11:00.000Z',
    alerts: [alert],
    notify: true,
    deltas: { newAlerts: [alert], resolvedAlerts: [], ongoingAlerts: [] }
  };
  const result = writeMonitorBaselineAtomic(candidate, {
    baselineDir: root,
    previousReport: originallyLoaded,
    scope,
    prepareReport: (existing) => {
      const deltas = diffAlerts(candidate.alerts, existing?.alerts || []);
      return {
        ...candidate,
        notify: deltas.newAlerts.length > 0 || deltas.resolvedAlerts.length > 0,
        deltas
      };
    },
    beforeCommit: (report) => {
      publishedReport = report;
    }
  });

  assert.equal(result.written, true);
  assert.equal(result.report.notify, false);
  assert.deepEqual(result.report.deltas.newAlerts, []);
  assert.deepEqual(result.report.deltas.ongoingAlerts, [alert]);
  assert.deepEqual(publishedReport, result.report);
});

test('failed final publication marker restores the previous durable baseline and aborts artifacts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:01:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(previous, { baselineDir: root, scope });

  let artifactsAborted = false;
  assert.throws(
    () => writeMonitorBaselineAtomic({
      ...previous,
      runStartedAt: '2026-07-10T12:10:00.000Z',
      generatedAt: '2026-07-10T12:11:00.000Z'
    }, {
      baselineDir: root,
      previousReport: previous,
      scope,
      afterBaselineCommit: (committedReport, { filePath }) => {
        const committedBaseline = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        assert.equal(committedBaseline.runStartedAt, committedReport.runStartedAt);
        throw new Error('publication pointer failed');
      },
      onAbort: () => {
        artifactsAborted = true;
      }
    }),
    /publication pointer failed/
  );

  const restored = loadMonitorBaseline('full', { baselineDir: root, scope });
  assert.equal(artifactsAborted, true);
  assert.equal(restored.report.runStartedAt, previous.runStartedAt);
  assert.equal(restored.report.generatedAt, previous.generatedAt);
  assert.deepEqual(nonLockStateEntries(root), [`full.${scope.id}.json`]);
});

test('pending publication recovery promotes a baseline committed before an abrupt exit', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-recover-committed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'output');
  const historyDir = path.join(outputDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const report = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [{ dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' }],
    docResults: []
  };
  const baselineWrite = writeMonitorBaselineAtomic(report, { baselineDir, scope });
  const latestRaw = JSON.stringify(report, null, 2);
  const markdownRaw = '# Monitor\n';
  const historyRaw = latestRaw;
  const latestPath = path.join(outputDir, 'latest.json');
  const markdownPath = path.join(outputDir, 'latest.md');
  const historyPath = path.join(historyDir, 'report.json');
  const markerPath = path.join(outputDir, 'latest-commit.json');
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(historyRaw) },
      baseline: {
        path: path.basename(baselineWrite.filePath),
        sha256: hashContent(fs.readFileSync(baselineWrite.filePath, 'utf8'))
      }
    }
  };
  const baselineRaw = fs.readFileSync(baselineWrite.filePath, 'utf8');
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: report.mode,
    scopeId: scope.id,
    publication,
    baselineRaw,
    previousBaselineRaw: null,
    artifacts: {
      history: { target: 'history/report.json', raw: historyRaw },
      latestMarkdown: { target: 'latest.md', raw: markdownRaw },
      latestJson: { target: 'latest.json', raw: latestRaw }
    }
  });

  assert.equal(fs.existsSync(latestPath), false);
  assert.equal(fs.existsSync(markdownPath), false);
  assert.equal(fs.existsSync(historyPath), false);
  fs.renameSync(path.join(outputDir, stages.history.staged), historyPath);
  const [recovery] = recoverMonitorPublications({ baselineDir });

  assert.equal(recovery.status, 'completed');
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), publication);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    publication
  );
  assert.equal(fs.readFileSync(latestPath, 'utf8'), latestRaw);
  assert.equal(fs.readFileSync(markdownPath, 'utf8'), markdownRaw);
  assert.equal(fs.readFileSync(historyPath, 'utf8'), historyRaw);
  assert.equal(fs.existsSync(journalPath), false);
  for (const stage of Object.values(stages)) {
    assert.equal(fs.existsSync(path.join(outputDir, stage.staged)), false);
  }
  assert.deepEqual(loadMonitorBaseline('full', { baselineDir, scope }).report.alerts, report.alerts);
});

test('pending publication recovery discards a journal when the baseline never committed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-recover-aborted-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'output');
  const historyDir = path.join(outputDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    mode: 'full',
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(previous, { baselineDir, scope });
  const interrupted = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [{ dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' }],
    docResults: []
  };
  const interruptedBaselineRaw = `${JSON.stringify(
    buildMonitorBaseline(interrupted, previous, scope),
    null,
    2
  )}\n`;
  const latestRaw = JSON.stringify(interrupted, null, 2);
  const markdownRaw = '# Interrupted monitor\n';
  const historyRaw = latestRaw;
  const previousLatestRaw = JSON.stringify(previous, null, 2);
  const previousMarkdownRaw = '# Previous monitor\n';
  fs.writeFileSync(path.join(outputDir, 'latest.json'), previousLatestRaw);
  fs.writeFileSync(path.join(outputDir, 'latest.md'), previousMarkdownRaw);
  const markerPath = path.join(outputDir, 'latest-commit.json');
  const previousPublication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: previous.mode,
    runStartedAt: previous.runStartedAt,
    generatedAt: previous.generatedAt,
    scopeId: scope.id,
    artifacts: {}
  };
  fs.writeFileSync(markerPath, JSON.stringify(previousPublication, null, 2));
  fs.writeFileSync(
    monitorPublicationHeadPath(baselineDir),
    JSON.stringify(previousPublication, null, 2)
  );
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: interrupted.mode,
    runStartedAt: interrupted.runStartedAt,
    generatedAt: interrupted.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(historyRaw) },
      baseline: {
        path: `full.${scope.id}.json`,
        sha256: hashContent(interruptedBaselineRaw)
      }
    }
  };
  const previousBaselineRaw = fs.readFileSync(
    monitorBaselinePath('full', baselineDir, scope.id),
    'utf8'
  );
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: interrupted.mode,
    scopeId: scope.id,
    publication,
    baselineRaw: interruptedBaselineRaw,
    previousBaselineRaw,
    artifacts: {
      history: { target: 'history/report.json', raw: historyRaw },
      latestMarkdown: {
        target: 'latest.md',
        raw: markdownRaw,
        previousRaw: previousMarkdownRaw
      },
      latestJson: {
        target: 'latest.json',
        raw: latestRaw,
        previousRaw: previousLatestRaw
      }
    }
  });

  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.json'), 'utf8'), previousLatestRaw);
  fs.renameSync(
    path.join(outputDir, stages.history.staged),
    path.join(historyDir, 'report.json')
  );
  const recovery = recoverMonitorPublicationJournal({ journalPath });
  const retained = loadMonitorBaseline('full', { baselineDir, scope }).report;

  assert.equal(recovery.status, 'aborted-before-baseline');
  assert.equal(fs.existsSync(journalPath), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), previousPublication);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    previousPublication
  );
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.json'), 'utf8'), previousLatestRaw);
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.md'), 'utf8'), previousMarkdownRaw);
  assert.equal(fs.existsSync(path.join(historyDir, 'report.json')), false);
  for (const stage of Object.values(stages)) {
    assert.equal(fs.existsSync(path.join(outputDir, stage.staged)), false);
  }
  assert.deepEqual(retained.alerts, []);
  assert.equal(diffAlerts(interrupted.alerts, retained.alerts).newAlerts.length, 1);
});

test('file-backed rollback keeps large publication journals small and restores prior bytes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-large-rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'output');
  const historyDir = path.join(outputDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    mode: 'full',
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(previous, { baselineDir, scope });
  const baselinePath = monitorBaselinePath('full', baselineDir, scope.id);
  const previousBaselineRaw = fs.readFileSync(baselinePath, 'utf8');
  const interrupted = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [{ dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' }],
    docResults: []
  };
  const interruptedBaselineRaw = `${JSON.stringify(
    buildMonitorBaseline(interrupted, previous, scope),
    null,
    2
  )}\n`;
  const latestRaw = JSON.stringify(interrupted, null, 2);
  const markdownRaw = '# Interrupted monitor\n';
  const previousLatestRaw = 'x'.repeat(8 * 1024 * 1024);
  const previousMarkdownRaw = '# Previous monitor\n';
  fs.writeFileSync(path.join(outputDir, 'latest.json'), previousLatestRaw);
  fs.writeFileSync(path.join(outputDir, 'latest.md'), previousMarkdownRaw);
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: interrupted.mode,
    runStartedAt: interrupted.runStartedAt,
    generatedAt: interrupted.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(latestRaw) },
      baseline: { path: path.basename(baselinePath), sha256: hashContent(interruptedBaselineRaw) }
    }
  };
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: interrupted.mode,
    scopeId: scope.id,
    publication,
    baselineRaw: interruptedBaselineRaw,
    previousBaselineRaw,
    artifacts: {
      history: { target: 'history/report.json', raw: latestRaw },
      latestMarkdown: {
        target: 'latest.md',
        raw: markdownRaw,
        previousRaw: previousMarkdownRaw
      },
      latestJson: {
        target: 'latest.json',
        raw: latestRaw,
        previousRaw: previousLatestRaw
      }
    }
  });
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.ok(fs.statSync(journalPath).size < 64 * 1024);
  assert.equal(journal.stages.latestJson.previousBase64, undefined);
  assert.match(journal.stages.latestJson.rollback, /\.rollback$/);
  assert.equal(
    fs.statSync(path.join(outputDir, journal.stages.latestJson.rollback)).size,
    previousLatestRaw.length
  );

  for (const stage of Object.values(stages)) {
    const targetPath = path.join(outputDir, stage.target);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.renameSync(path.join(outputDir, stage.staged), targetPath);
  }
  const recovery = recoverMonitorPublicationJournal({ journalPath });

  assert.equal(recovery.status, 'aborted-before-baseline');
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.json'), 'utf8'), previousLatestRaw);
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.md'), 'utf8'), previousMarkdownRaw);
  assert.equal(fs.existsSync(path.join(historyDir, 'report.json')), false);
  assert.equal(fs.existsSync(journalPath), false);
  for (const stage of Object.values(stages)) {
    assert.equal(fs.existsSync(path.join(outputDir, stage.staged)), false);
    if (stage.rollback) {
      assert.equal(fs.existsSync(path.join(outputDir, stage.rollback)), false);
    }
  }
});

test('publication cleanup retains its journal until staged rollback files are removed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-cleanup-journal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(outputDir, 'history'), { recursive: true });
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const report = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [],
    docResults: []
  };
  const baselineWrite = writeMonitorBaselineAtomic(report, { baselineDir, scope });
  const baselineRaw = fs.readFileSync(baselineWrite.filePath, 'utf8');
  const latestRaw = JSON.stringify(report, null, 2);
  const markdownRaw = '# Monitor\n';
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(latestRaw) },
      baseline: { path: path.basename(baselineWrite.filePath), sha256: hashContent(baselineRaw) }
    }
  };
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: report.mode,
    scopeId: scope.id,
    state: 'published',
    publication,
    baselineRaw,
    previousBaselineRaw: null,
    artifacts: {
      history: { target: 'history/report.json', raw: latestRaw, previousRaw: 'old history' },
      latestMarkdown: { target: 'latest.md', raw: markdownRaw, previousRaw: 'old markdown' },
      latestJson: { target: 'latest.json', raw: latestRaw, previousRaw: 'old latest' }
    }
  });
  for (const [key, stage] of Object.entries(stages)) {
    const raw = key === 'latestMarkdown' ? markdownRaw : latestRaw;
    const targetPath = path.join(outputDir, stage.target);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, raw);
  }
  const publicationRaw = JSON.stringify(publication, null, 2);
  fs.writeFileSync(path.join(outputDir, 'latest-commit.json'), publicationRaw);
  fs.writeFileSync(monitorPublicationHeadPath(baselineDir), publicationRaw);

  const blockedStagePath = path.join(outputDir, stages.history.staged);
  const unlinkSync = fs.unlinkSync;
  fs.unlinkSync = (filePath) => {
    if (path.resolve(filePath) === path.resolve(blockedStagePath)) {
      const error = new Error('simulated cleanup failure');
      error.code = 'EACCES';
      throw error;
    }
    return unlinkSync(filePath);
  };
  let firstRecovery;
  try {
    firstRecovery = recoverMonitorPublicationJournal({ journalPath });
  } finally {
    fs.unlinkSync = unlinkSync;
  }

  assert.equal(firstRecovery.status, 'completed-published-cleanup-incomplete');
  assert.equal(fs.existsSync(journalPath), true);
  assert.equal(fs.existsSync(blockedStagePath), true);

  const secondRecovery = recoverMonitorPublicationJournal({ journalPath });
  assert.equal(secondRecovery.status, 'completed-published');
  assert.equal(fs.existsSync(journalPath), false);
  for (const stage of Object.values(stages)) {
    assert.equal(fs.existsSync(path.join(outputDir, stage.staged)), false);
    if (stage.rollback) {
      assert.equal(fs.existsSync(path.join(outputDir, stage.rollback)), false);
    }
  }
});

test('durable recovery rolls back a committed baseline when its old output root vanished', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-missing-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'discarded-worktree', 'analysis', 'monitor');
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    mode: 'full',
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(previous, { baselineDir, scope });
  const baselinePath = monitorBaselinePath('full', baselineDir, scope.id);
  const previousBaselineRaw = fs.readFileSync(baselinePath, 'utf8');
  const interrupted = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [{ dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' }],
    docResults: []
  };
  const interruptedBaselineRaw = `${JSON.stringify(
    buildMonitorBaseline(interrupted, previous, scope),
    null,
    2
  )}\n`;
  const latestRaw = JSON.stringify(interrupted, null, 2);
  const markdownRaw = '# Interrupted monitor\n';
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: interrupted.mode,
    runStartedAt: interrupted.runStartedAt,
    generatedAt: interrupted.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(latestRaw) },
      baseline: { path: path.basename(baselinePath), sha256: hashContent(interruptedBaselineRaw) }
    }
  };
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: interrupted.mode,
    scopeId: scope.id,
    publication,
    baselineRaw: interruptedBaselineRaw,
    previousBaselineRaw,
    artifacts: {
      history: { target: 'history/report.json', raw: latestRaw },
      latestMarkdown: { target: 'latest.md', raw: markdownRaw },
      latestJson: { target: 'latest.json', raw: latestRaw }
    }
  });
  fs.writeFileSync(baselinePath, interruptedBaselineRaw);
  for (const stage of Object.values(stages)) {
    const stagedPath = path.join(outputDir, stage.staged);
    const targetPath = path.join(outputDir, stage.target);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.renameSync(stagedPath, targetPath);
  }
  const publicationRaw = JSON.stringify(publication, null, 2);
  fs.writeFileSync(path.join(outputDir, 'latest-commit.json'), publicationRaw);
  fs.writeFileSync(monitorPublicationHeadPath(baselineDir), publicationRaw);
  fs.rmSync(path.join(root, 'discarded-worktree'), { recursive: true, force: true });

  const recovery = recoverMonitorPublicationJournal({ journalPath });

  assert.equal(recovery.status, 'rolled-back-missing-output');
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), previousBaselineRaw);
  assert.equal(fs.existsSync(monitorPublicationHeadPath(baselineDir)), false);
  assert.equal(fs.existsSync(outputDir), false);
  assert.equal(fs.existsSync(journalPath), false);
});

test('published retained journal does not wedge a fresh runner without cached output artifacts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-retained-published-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'fresh-checkout', 'analysis', 'monitor');
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const report = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [],
    docResults: []
  };
  const baselineWrite = writeMonitorBaselineAtomic(report, { baselineDir, scope });
  const baselineRaw = fs.readFileSync(baselineWrite.filePath, 'utf8');
  const latestRaw = JSON.stringify(report, null, 2);
  const markdownRaw = '# Monitor\n';
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(markdownRaw) },
      history: { path: 'history/report.json', sha256: hashContent(latestRaw) },
      baseline: { path: path.basename(baselineWrite.filePath), sha256: hashContent(baselineRaw) }
    }
  };
  fs.mkdirSync(path.join(outputDir, 'history'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'latest.json'), 'previous latest');
  fs.writeFileSync(path.join(outputDir, 'latest.md'), 'previous markdown');
  fs.writeFileSync(path.join(outputDir, 'history', 'report.json'), 'previous history');
  fs.writeFileSync(path.join(outputDir, 'latest-commit.json'), JSON.stringify({
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    scopeId: scope.id,
    artifacts: {}
  }, null, 2));
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: report.mode,
    scopeId: scope.id,
    state: 'published',
    publication,
    baselineRaw,
    previousBaselineRaw: null,
    artifacts: {
      history: { target: 'history/report.json', raw: latestRaw, previousRaw: 'previous history' },
      latestMarkdown: { target: 'latest.md', raw: markdownRaw, previousRaw: 'previous markdown' },
      latestJson: { target: 'latest.json', raw: latestRaw, previousRaw: 'previous latest' }
    }
  });
  assert.equal(Object.keys(stages).length, 3);
  fs.rmSync(path.join(root, 'fresh-checkout'), { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(
    monitorPublicationHeadPath(baselineDir),
    JSON.stringify(publication, null, 2)
  );

  const recovery = recoverMonitorPublicationJournal({ journalPath });

  assert.equal(recovery.status, 'completed-published');
  assert.equal(fs.existsSync(journalPath), false);
  assert.equal(fs.readFileSync(baselineWrite.filePath, 'utf8'), baselineRaw);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    publication
  );
  assert.equal(fs.existsSync(path.join(outputDir, 'latest.json')), false);
  assert.equal(fs.existsSync(path.join(outputDir, 'latest-commit.json')), false);
});

test('published recovery resumes after head rollback before baseline rollback', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-restored-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputDir = path.join(root, 'analysis', 'monitor');
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    alerts: [],
    docResults: []
  };
  const previousBaselineWrite = writeMonitorBaselineAtomic(previous, { baselineDir, scope });
  const previousBaselineRaw = fs.readFileSync(previousBaselineWrite.filePath, 'utf8');
  const previousLatestRaw = JSON.stringify(previous, null, 2);
  const previousMarkdownRaw = '# Previous monitor\n';
  const previousHistoryPath = 'history/previous.json';
  const previousPublication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: previous.mode,
    runStartedAt: previous.runStartedAt,
    generatedAt: previous.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(previousLatestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(previousMarkdownRaw) },
      history: { path: previousHistoryPath, sha256: hashContent(previousLatestRaw) },
      baseline: {
        path: path.basename(previousBaselineWrite.filePath),
        sha256: hashContent(previousBaselineRaw)
      }
    }
  };
  const previousPublicationRaw = JSON.stringify(previousPublication, null, 2);
  fs.mkdirSync(path.join(outputDir, 'history'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'latest.json'), previousLatestRaw);
  fs.writeFileSync(path.join(outputDir, 'latest.md'), previousMarkdownRaw);
  fs.writeFileSync(path.join(outputDir, previousHistoryPath), previousLatestRaw);
  fs.writeFileSync(path.join(outputDir, 'latest-commit.json'), previousPublicationRaw);
  fs.writeFileSync(monitorPublicationHeadPath(baselineDir), previousPublicationRaw);

  const interrupted = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [{ dedupeKey: 'critical:new', feedId: 'critical', severity: 'critical' }],
    docResults: []
  };
  const interruptedBaselineRaw = `${JSON.stringify(
    buildMonitorBaseline(interrupted, previous, scope),
    null,
    2
  )}\n`;
  const interruptedLatestRaw = JSON.stringify(interrupted, null, 2);
  const interruptedMarkdownRaw = '# Interrupted monitor\n';
  const interruptedHistoryPath = 'history/interrupted.json';
  const publication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: interrupted.mode,
    runStartedAt: interrupted.runStartedAt,
    generatedAt: interrupted.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(interruptedLatestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(interruptedMarkdownRaw) },
      history: { path: interruptedHistoryPath, sha256: hashContent(interruptedLatestRaw) },
      baseline: {
        path: path.basename(previousBaselineWrite.filePath),
        sha256: hashContent(interruptedBaselineRaw)
      }
    }
  };
  const { journalPath, stages } = writePendingMonitorPublication({
    baselineDir,
    outputDir,
    mode: interrupted.mode,
    scopeId: scope.id,
    state: 'published',
    publication,
    baselineRaw: interruptedBaselineRaw,
    previousBaselineRaw,
    artifacts: {
      history: { target: interruptedHistoryPath, raw: interruptedLatestRaw },
      latestMarkdown: {
        target: 'latest.md',
        raw: interruptedMarkdownRaw,
        previousRaw: previousMarkdownRaw
      },
      latestJson: {
        target: 'latest.json',
        raw: interruptedLatestRaw,
        previousRaw: previousLatestRaw
      }
    }
  });
  fs.writeFileSync(previousBaselineWrite.filePath, interruptedBaselineRaw);
  for (const stage of Object.values(stages)) {
    fs.renameSync(path.join(outputDir, stage.staged), path.join(outputDir, stage.target));
  }
  const publicationRaw = JSON.stringify(publication, null, 2);
  fs.writeFileSync(path.join(outputDir, 'latest-commit.json'), publicationRaw);
  fs.writeFileSync(monitorPublicationHeadPath(baselineDir), publicationRaw);

  fs.writeFileSync(path.join(outputDir, 'latest.json'), previousLatestRaw);
  fs.writeFileSync(path.join(outputDir, 'latest.md'), previousMarkdownRaw);
  fs.unlinkSync(path.join(outputDir, interruptedHistoryPath));

  const renameSync = fs.renameSync;
  let interruptedRollback = false;
  fs.renameSync = (source, destination) => {
    if (
      !interruptedRollback
      && path.resolve(destination) === path.resolve(previousBaselineWrite.filePath)
      && String(source).endsWith('.rollback.tmp')
    ) {
      interruptedRollback = true;
      const error = new Error('simulated interruption before baseline rollback');
      error.code = 'EIO';
      throw error;
    }
    return renameSync(source, destination);
  };
  try {
    assert.throws(
      () => recoverMonitorPublicationJournal({ journalPath }),
      /simulated interruption before baseline rollback/
    );
  } finally {
    fs.renameSync = renameSync;
  }

  assert.equal(interruptedRollback, true);
  assert.equal(fs.existsSync(journalPath), true);
  assert.equal(fs.readFileSync(previousBaselineWrite.filePath, 'utf8'), interruptedBaselineRaw);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    previousPublication
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(outputDir, 'latest-commit.json'), 'utf8')),
    previousPublication
  );

  const recovery = recoverMonitorPublicationJournal({ journalPath });

  assert.equal(recovery.status, 'rolled-back-published-output');
  assert.equal(fs.readFileSync(previousBaselineWrite.filePath, 'utf8'), previousBaselineRaw);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    previousPublication
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(outputDir, 'latest-commit.json'), 'utf8')),
    previousPublication
  );
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.json'), 'utf8'), previousLatestRaw);
  assert.equal(fs.readFileSync(path.join(outputDir, 'latest.md'), 'utf8'), previousMarkdownRaw);
  assert.equal(fs.existsSync(path.join(outputDir, interruptedHistoryPath)), false);
  assert.equal(fs.existsSync(journalPath), false);
  for (const stage of Object.values(stages)) {
    assert.equal(fs.existsSync(path.join(outputDir, stage.staged)), false);
    if (stage.rollback) {
      assert.equal(fs.existsSync(path.join(outputDir, stage.rollback)), false);
    }
  }
  const restoredBaseline = loadMonitorBaseline('full', { baselineDir, scope }).report;
  const deltas = diffAlerts(interrupted.alerts, restoredBaseline.alerts);
  assert.equal(deltas.newAlerts.length, 1);
  assert.equal(deltas.newAlerts[0].dedupeKey, 'critical:new');
});

test('monitor baseline scope excludes credentials from public IDs and persisted endpoints', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-secret-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = buildMonitorBaselineScope({
    base: 'https://operator:password@example.com/feed?x-api-key=feed-secret&region=us',
    mcp: 'https://example.com/mcp?access_token=mcp-secret',
    staticBase: 'https://example.com/static?key=static-secret'
  });
  const rotatedSecretScope = buildMonitorBaselineScope({
    base: 'https://operator:different@example.com/feed?x-api-key=rotated-secret&region=us',
    mcp: 'https://example.com/mcp?access_token=rotated-mcp-secret',
    staticBase: 'https://example.com/static?key=rotated-static-secret'
  });
  const differentRegionScope = buildMonitorBaselineScope({
    base: 'https://operator:different@example.com/feed?x-api-key=rotated-secret&region=eu',
    mcp: 'https://example.com/mcp?access_token=rotated-mcp-secret',
    staticBase: 'https://example.com/static?key=rotated-static-secret'
  });
  assert.equal(scope.id, rotatedSecretScope.id);
  assert.notEqual(scope.id, differentRegionScope.id);
  assert.equal(scope.base, rotatedSecretScope.base);
  assert.equal(scope.mcp, rotatedSecretScope.mcp);
  assert.equal(scope.staticBase, rotatedSecretScope.staticBase);
  const report = {
    mode: 'core',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    alerts: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(report, { baselineDir: root, scope });

  const persisted = fs.readFileSync(monitorBaselinePath('core', root, scope.id), 'utf8');
  assert.doesNotMatch(persisted, /password|feed-secret|mcp-secret|static-secret/);
  assert.match(persisted, /REDACTED/);
  assert.match(persisted, /region=REDACTED/);
  assert.equal(loadMonitorBaseline('core', { baselineDir: root, scope }).source, 'durable');
});

test('monitor baseline descriptors redact every query value and URL fragment', () => {
  const scope = buildMonitorBaselineScope({
    base: 'https://example.com/feed?clientSecret=client-value&accessKeyId=access-value&region=us&appid=weather-secret#private-fragment',
    mcp: 'https://example.com/mcp?sessionId=session-value&subscriptionKey=subscription-value'
  });
  const rotatedSecrets = buildMonitorBaselineScope({
    base: 'https://example.com/feed?clientSecret=rotated-client&accessKeyId=rotated-access&region=us&appid=rotated-weather#different-fragment',
    mcp: 'https://example.com/mcp?sessionId=rotated-session&subscriptionKey=rotated-subscription'
  });
  const persistedDescriptors = JSON.stringify({ base: scope.base, mcp: scope.mcp });
  assert.doesNotMatch(
    persistedDescriptors,
    /client-value|access-value|session-value|subscription-value|weather-secret|private-fragment/
  );
  assert.match(scope.base, /clientSecret=REDACTED/);
  assert.match(scope.base, /accessKeyId=REDACTED/);
  assert.match(scope.mcp, /sessionId=REDACTED/);
  assert.match(scope.mcp, /subscriptionKey=REDACTED/);
  assert.match(scope.base, /region=REDACTED/);
  assert.match(scope.base, /appid=REDACTED/);
  assert.equal(scope.id, rotatedSecrets.id);
});

test('unknown endpoint selectors require an explicit non-secret scope tag', () => {
  assert.throws(
    () => buildMonitorBaselineScope({ base: 'https://example.com/feed?tenant=alpha' }),
    /explicit --scope-tag/
  );
  for (const selector of ['country_code', 'postal_code', 'client']) {
    assert.throws(
      () => buildMonitorBaselineScope({
        base: `https://example.com/feed?${selector}=alpha`
      }),
      /explicit --scope-tag/
    );
  }
  const alpha = buildMonitorBaselineScope({
    base: 'https://example.com/feed?tenant=alpha',
    scopeTag: 'tenant-alpha'
  });
  const beta = buildMonitorBaselineScope({
    base: 'https://example.com/feed?tenant=beta',
    scopeTag: 'tenant-beta'
  });
  assert.notEqual(alpha.id, beta.id);
  assert.equal(alpha.base, beta.base);
  assert.doesNotMatch(alpha.base, /alpha/);
  assert.match(alpha.base, /tenant=REDACTED/);
});

test('observed monitor URLs redact userinfo, every query value, and fragments', () => {
  const sanitized = sanitizeObservedUrl(
    'https://operator:password@example.com/feed?appid=weather-secret&access_token=oauth-secret&region=us#private-fragment'
  );
  assert.doesNotMatch(
    sanitized,
    /operator|password|weather-secret|oauth-secret|region=us|private-fragment/
  );
  assert.match(sanitized, /REDACTED/);
  assert.match(sanitized, /appid=REDACTED/);
  assert.match(sanitized, /access_token=REDACTED/);
  assert.match(sanitized, /region=REDACTED/);
});

test('monitor baseline requires explicit opt-in for unscoped legacy migration and rejects corrupt durable state', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacyPath = path.join(root, 'latest.json');
  const scope = buildMonitorBaselineScope({
    base: 'https://feed',
    mcp: 'https://mcp',
    staticBase: 'https://static'
  });
  fs.writeFileSync(legacyPath, JSON.stringify({
    mode: 'core',
    generatedAt: '2026-07-10T12:00:00.000Z',
    base: scope.rawIdentity.base,
    mcp: scope.rawIdentity.mcp,
    staticBase: scope.rawIdentity.staticBase,
    alerts: [],
    docResults: [{ key: 'docs:https://example.com', hash: 'hash-a' }]
  }));

  assert.equal(loadMonitorBaseline('core', {
    baselineDir: path.join(root, 'state'),
    legacyLatestPath: legacyPath,
    scope
  }).source, 'empty');
  assert.equal(loadMonitorBaseline('core', {
    baselineDir: path.join(root, 'state'),
    legacyLatestPath: legacyPath,
    allowLegacyMigration: true,
    scope
  }).source, 'legacy-latest');
  assert.equal(loadMonitorBaseline('full', {
    baselineDir: path.join(root, 'state'),
    legacyLatestPath: legacyPath,
    allowLegacyMigration: true,
    scope
  }).source, 'empty');

  fs.writeFileSync(legacyPath, JSON.stringify({
    publicationSchemaVersion: 1,
    mode: 'core',
    generatedAt: '2026-07-10T13:00:00.000Z',
    base: scope.rawIdentity.base,
    mcp: scope.rawIdentity.mcp,
    staticBase: scope.rawIdentity.staticBase,
    alerts: [{ dedupeKey: 'unpublished-alert' }],
    docResults: []
  }));
  assert.equal(loadMonitorBaseline('core', {
    baselineDir: path.join(root, 'modern-state'),
    legacyLatestPath: legacyPath,
    allowLegacyMigration: true,
    scope
  }).source, 'empty');

  const corruptPath = monitorBaselinePath('core', path.join(root, 'state'), scope.id);
  fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
  fs.writeFileSync(corruptPath, '{bad json');
  assert.throws(
    () => loadMonitorBaseline('core', { baselineDir: path.join(root, 'state'), scope }),
    /Invalid monitor baseline JSON/
  );
});

test('report regeneration holds the publication lock and refreshes the Markdown manifest hash', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const latestPath = path.join(root, 'latest.json');
  const latestMarkdownPath = path.join(root, 'latest.md');
  const publicationPath = path.join(root, 'latest-commit.json');
  const baselineDir = path.join(root, 'state');
  const baselineName = 'full.test-scope.json';
  const baselinePath = path.join(baselineDir, baselineName);
  const report = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    summary: { totalFeeds: 1, checkedFeeds: 1, critical: 0, warning: 0, info: 0 },
    alerts: [],
    deltas: { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [] },
    feedResults: [],
    docResults: []
  };
  const latestRaw = JSON.stringify(report, null, 2);
  const previousMarkdown = 'stale formatter output\n';
  const baselineRaw = JSON.stringify({
    schemaVersion: 1,
    mode: report.mode,
    scope: { id: 'test-scope' },
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    alerts: [],
    docResults: []
  }, null, 2);
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.writeFileSync(baselinePath, baselineRaw);
  fs.writeFileSync(latestPath, latestRaw);
  fs.writeFileSync(latestMarkdownPath, previousMarkdown);
  fs.writeFileSync(publicationPath, JSON.stringify({
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    scopeId: 'test-scope',
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(previousMarkdown) },
      history: { path: 'history/test.json', sha256: 'history-hash' },
      baseline: { path: baselineName, sha256: hashContent(baselineRaw) }
    }
  }, null, 2));

  const child = spawnSync(process.execPath, [
    'analysis/monitor/report_latest.mjs',
    '--output-dir',
    root,
    '--baseline-dir',
    baselineDir
  ], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  assert.equal(child.status, 0, child.stderr);
  const regeneratedMarkdown = fs.readFileSync(latestMarkdownPath, 'utf8');
  const publication = JSON.parse(fs.readFileSync(publicationPath, 'utf8'));
  assert.equal(regeneratedMarkdown, buildMarkdownReport(report));
  assert.equal(publication.artifacts.latestMarkdown.sha256, hashContent(regeneratedMarkdown));
  assert.equal(publication.artifacts.latestJson.sha256, hashContent(latestRaw));
  assert.equal(publication.runStartedAt, report.runStartedAt);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    publication
  );
  assert.equal(fs.existsSync(monitorPublicationLockPath(baselineDir)), false);
});

test('report regeneration recovers another output journal before touching the shared head', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-report-cross-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const outputA = path.join(root, 'output-a');
  const outputB = path.join(root, 'output-b');
  const scope = buildMonitorBaselineScope({ base: 'https://feed', mcp: 'https://mcp' });
  const previous = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T11:00:00.000Z',
    generatedAt: '2026-07-10T11:05:00.000Z',
    summary: { totalFeeds: 1, checkedFeeds: 1, critical: 0, warning: 0, info: 0 },
    alerts: [],
    deltas: { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [] },
    feedResults: [],
    docResults: []
  };
  writeMonitorBaselineAtomic(previous, { baselineDir, scope });
  const baselinePath = monitorBaselinePath('full', baselineDir, scope.id);
  const previousBaselineRaw = fs.readFileSync(baselinePath, 'utf8');
  const previousLatestRaw = JSON.stringify(previous, null, 2);
  const previousMarkdownRaw = buildMarkdownReport(previous);
  fs.mkdirSync(outputB, { recursive: true });
  fs.writeFileSync(path.join(outputB, 'latest.json'), previousLatestRaw);
  fs.writeFileSync(path.join(outputB, 'latest.md'), previousMarkdownRaw);
  const previousPublication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: previous.mode,
    runStartedAt: previous.runStartedAt,
    generatedAt: previous.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(previousLatestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(previousMarkdownRaw) },
      history: { path: 'history/previous.json', sha256: 'previous-history' },
      baseline: { path: path.basename(baselinePath), sha256: hashContent(previousBaselineRaw) }
    }
  };
  const previousPublicationRaw = JSON.stringify(previousPublication, null, 2);
  fs.writeFileSync(path.join(outputB, 'latest-commit.json'), previousPublicationRaw);
  fs.writeFileSync(monitorPublicationHeadPath(baselineDir), previousPublicationRaw);

  const pending = {
    ...previous,
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z'
  };
  const pendingLatestRaw = JSON.stringify(pending, null, 2);
  const pendingMarkdownRaw = buildMarkdownReport(pending);
  const pendingBaselineRaw = `${JSON.stringify(
    buildMonitorBaseline(pending, previous, scope),
    null,
    2
  )}\n`;
  const pendingPublication = {
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: pending.mode,
    runStartedAt: pending.runStartedAt,
    generatedAt: pending.generatedAt,
    scopeId: scope.id,
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(pendingLatestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: hashContent(pendingMarkdownRaw) },
      history: { path: 'history/pending.json', sha256: hashContent(pendingLatestRaw) },
      baseline: { path: path.basename(baselinePath), sha256: hashContent(pendingBaselineRaw) }
    }
  };
  const { journalPath } = writePendingMonitorPublication({
    baselineDir,
    outputDir: outputA,
    mode: pending.mode,
    scopeId: scope.id,
    publication: pendingPublication,
    baselineRaw: pendingBaselineRaw,
    previousBaselineRaw,
    artifacts: {
      history: { target: 'history/pending.json', raw: pendingLatestRaw },
      latestMarkdown: { target: 'latest.md', raw: pendingMarkdownRaw },
      latestJson: { target: 'latest.json', raw: pendingLatestRaw }
    }
  });
  fs.writeFileSync(baselinePath, pendingBaselineRaw);

  const child = spawnSync(process.execPath, [
    'analysis/monitor/report_latest.mjs',
    '--output-dir',
    outputB,
    '--baseline-dir',
    baselineDir
  ], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Publication marker or durable baseline does not match/);
  assert.equal(fs.existsSync(journalPath), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(monitorPublicationHeadPath(baselineDir), 'utf8')),
    pendingPublication
  );
  assert.equal(fs.readFileSync(path.join(outputA, 'latest.json'), 'utf8'), pendingLatestRaw);
  assert.equal(fs.readFileSync(path.join(outputB, 'latest.md'), 'utf8'), previousMarkdownRaw);
  assert.equal(fs.readFileSync(path.join(outputB, 'latest-commit.json'), 'utf8'), previousPublicationRaw);
});

test('report regeneration rejects an uncommitted modern report without its publication marker', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-uncommitted-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const latestPath = path.join(root, 'latest.json');
  const latestMarkdownPath = path.join(root, 'latest.md');
  fs.writeFileSync(latestPath, JSON.stringify({
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    summary: {},
    alerts: [],
    deltas: {},
    feedResults: [],
    docResults: []
  }, null, 2));

  const child = spawnSync(process.execPath, [
    'analysis/monitor/report_latest.mjs',
    '--output-dir',
    root,
    '--baseline-dir',
    baselineDir
  ], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /has no publication marker/);
  assert.equal(fs.existsSync(latestMarkdownPath), false);
  assert.equal(fs.existsSync(monitorPublicationLockPath(baselineDir)), false);
});

test('report regeneration rejects a final marker whose durable baseline is missing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'situation-room-monitor-missing-baseline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselineDir = path.join(root, 'state');
  const latestPath = path.join(root, 'latest.json');
  const latestMarkdownPath = path.join(root, 'latest.md');
  const report = {
    publicationSchemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    mode: 'full',
    runStartedAt: '2026-07-10T12:00:00.000Z',
    generatedAt: '2026-07-10T12:05:00.000Z',
    summary: {},
    alerts: [],
    deltas: {},
    feedResults: [],
    docResults: []
  };
  const latestRaw = JSON.stringify(report, null, 2);
  fs.writeFileSync(latestPath, latestRaw);
  fs.writeFileSync(path.join(root, 'latest-commit.json'), JSON.stringify({
    schemaVersion: MONITOR_PUBLICATION_SCHEMA_VERSION,
    commitState: 'complete',
    mode: report.mode,
    runStartedAt: report.runStartedAt,
    generatedAt: report.generatedAt,
    scopeId: 'test-scope',
    artifacts: {
      latestJson: { path: 'latest.json', sha256: hashContent(latestRaw) },
      latestMarkdown: { path: 'latest.md', sha256: 'not-yet-used' },
      history: { path: 'history/test.json', sha256: 'history-hash' },
      baseline: { path: 'full.test-scope.json', sha256: 'missing-baseline-hash' }
    }
  }, null, 2));

  const child = spawnSync(process.execPath, [
    'analysis/monitor/report_latest.mjs',
    '--output-dir',
    root,
    '--baseline-dir',
    baselineDir
  ], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /durable baseline does not match/);
  assert.equal(fs.existsSync(latestMarkdownPath), false);
  assert.equal(fs.existsSync(monitorPublicationLockPath(baselineDir)), false);
});

test('monitor fetch text times out while reading a stalled response body', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const startedAt = Date.now();
    const result = await fetchText(`http://127.0.0.1:${port}/stall`, { timeoutMs: 50 });
    assert.equal(result.error, 'timeout');
    assert.equal(result.text, '');
    assert.ok(Date.now() - startedAt < 1000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP retries preserve both backoffs and stop after three failed attempts', async t => {
  for (const error of ['network_error', 'invalid_response', 'response_too_large', 'rpc_failure']) {
    await t.test(error, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let attempts = 0;
      t.mock.method(globalThis, 'fetch', async (_url, options) => {
        attempts += 1;
        if (error === 'network_error') throw new Error('inert fixture');
        const { id } = JSON.parse(options.body);
        if (error === 'response_too_large') return new Response('{}', {
          headers: { 'content-length': String(16 * 1024 * 1024 + 1) }
        });
        return new Response(JSON.stringify(error === 'invalid_response'
          ? { jsonrpc: '2.0', id: id + 1, result: {} }
          : { jsonrpc: '2.0', id, error: { message: 'rpc_failure' } }));
      });
      const result = callMcpTool('https://fixture.invalid/mcp', 'signals.list');
      const settle = () => new Promise(resolve => setImmediate(resolve));
      await settle();
      assert.equal(attempts, 1);
      t.mock.timers.tick(499);
      await settle();
      assert.equal(attempts, 1);
      t.mock.timers.tick(1);
      await settle();
      assert.equal(attempts, 2);
      t.mock.timers.tick(1199);
      await settle();
      assert.equal(attempts, 2);
      t.mock.timers.tick(1);
      assert.equal((await result).error, error);
      assert.equal(attempts, 3);
      t.mock.timers.tick(30000);
      await settle();
      assert.equal(attempts, 3);
    });
  }
});

test('monitor transport failures do not echo credentials from endpoint URLs', async () => {
  const endpoint = 'https://operator:supersecret@example.com/mcp?access_token=querysecret';
  const result = await callMcpTool(endpoint, 'catalog.sources', {}, 10, { retry: false });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'network_error');
  assert.equal(result.message, 'MCP request failed.');
  assert.doesNotMatch(JSON.stringify(result), /operator|supersecret|querysecret/);

  const textResult = await fetchText(endpoint, { timeoutMs: 10 });
  assert.equal(textResult.ok, false);
  assert.equal(textResult.error, 'fetch_failed');
  assert.doesNotMatch(JSON.stringify(textResult), /operator|supersecret|querysecret/);
});

test('monitor MCP error payloads redact credentials echoed from endpoint URLs', async (t) => {
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: -32000,
        message: `Unauthorized credential querysecret in request ${req.url}`
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/mcp?x-api-key=querysecret&region=us-east-1`;
  const result = await callMcpTool(endpoint, 'catalog.sources', {}, 1000, { retry: false });

  assert.equal(result.ok, false);
  assert.equal(result.failureCategory, 'mcp_error');
  assert.equal(result.status, 200);
  assert.match(result.message, /credential REDACTED/);
  assert.match(result.message, /x-api-key=REDACTED/);
  assert.match(result.message, /region=REDACTED/);
  assert.doesNotMatch(JSON.stringify(result), /querysecret|us-east-1/);
});

test('monitor MCP tool-level failures redact endpoint credentials from structured results', async (t) => {
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    const echoedMessage = `Unauthorized request ${req.url}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        content: [{ type: 'text', text: echoedMessage }],
        structuredContent: { error: 'fetch_failed', message: echoedMessage }
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/mcp?access_token=querysecret`;
  const result = await callMcpTool(endpoint, 'raw.fetch', {}, 1000);

  assert.equal(result.ok, false);
  assert.equal(result.error, 'fetch_failed');
  assert.match(result.data.message, /access_token=REDACTED/);
  assert.match(result.message, /access_token=REDACTED/);
  assert.match(result.raw.content[0].text, /access_token=REDACTED/);
  assert.doesNotMatch(JSON.stringify(result), /querysecret/);
});

test('content-only MCP tool errors propagate a redacted monitor error', async (t) => {
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        isError: true,
        content: [{
          type: 'text',
          text: `Upstream failed for credential querysecret at ${req.url}`
        }]
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/mcp?access_token=querysecret`;
  const result = await callMcpTool(endpoint, 'signals.list', {}, 1000);

  assert.equal(result.ok, false);
  assert.equal(result.error, 'mcp_tool_error');
  assert.equal(result.data, null);
  assert.match(result.message, /credential REDACTED/);
  assert.match(result.message, /access_token=REDACTED/);
  assert.match(result.raw.content[0].text, /credential REDACTED/);
  assert.doesNotMatch(JSON.stringify(result), /querysecret/);
});

test('MCP event streams ignore notifications until the matching response arrives', async (t) => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const request = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progress: 0.5 }
      })}\n\n`);
      res.end(`data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32000, message: 'matching tool failure' }
      })}\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const result = await callMcpTool(`http://127.0.0.1:${port}/mcp`, 'signals.list', {}, 1000, { retry: false });

  assert.equal(result.ok, false);
  assert.equal(result.message, 'matching tool failure');
  assert.equal(result.error, 'matching tool failure');
});

test('SWPC raw MCP events may exceed the default event cap but remain under the total response cap', async (t) => {
  const largeProviderValue = 'x'.repeat((2 * 1024 * 1024) + 1024);
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        structuredContent: {
          sourceId: request.params?.arguments?.sourceId,
          data: [{ providerValue: largeProviderValue }]
        }
      }
    })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const result = await callMcpTool(
    `http://127.0.0.1:${port}/mcp`,
    'raw.fetch',
    { sourceId: 'swpc-json', format: 'json' },
    5000
  );

  assert.equal(result.ok, true);
  assert.equal(result.data.sourceId, 'swpc-json');
  assert.equal(result.data.data[0].providerValue.length, largeProviderValue.length);
});

test('military raw MCP audit retains all 200 features and full geometry without truncation params', async (t) => {
  const sourceId = 'arcgis-military-installations';
  const feed = typedMonitorFeeds.find((item) => item.id === sourceId);
  const entry = resolveMonitoringEntry(feed, typedMonitorOverrides[sourceId]);
  const ring = Array.from({ length: 900 }, (_, index) => {
    const angle = index * 2 * Math.PI / 900;
    return [Number((-120 + Math.cos(angle)).toFixed(9)), Number((35 + Math.sin(angle)).toFixed(9))];
  });
  ring.push(ring[0]);
  const body = {
    type: 'FeatureCollection',
    properties: { exceededTransferLimit: true },
    features: Array.from({ length: 200 }, (_, index) => ({
      type: 'Feature',
      properties: { OBJECTID: index + 1, name: `Installation ${index + 1}` },
      geometry: index % 2
        ? { type: 'MultiPolygon', coordinates: [[ring]] }
        : { type: 'Polygon', coordinates: [ring] }
    }))
  };
  const bodyText = JSON.stringify(body);
  assert.ok(Buffer.byteLength(bodyText) > 5 * 1024 * 1024);
  const raw = buildRawStructuredContent({
    sourceId, feed, responseFormat: 'json',
    result: { body: bodyText, httpStatus: 200, contentType: 'application/geo+json', fallbackUsed: false }
  });
  const items = normalizeJsonSignals(bodyText, feed).slice(0, 25);
  assert.equal(items.length, 25);
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    if (req.url === '/api/feed') {
      requests.push({ proxy: request });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ body, httpStatus: 200 }));
      return;
    }
    requests.push(request.params);
    const isRaw = request.params.name === 'raw.fetch';
    const event = `data: ${JSON.stringify({
      jsonrpc: '2.0', id: request.id,
      result: { structuredContent: isRaw ? raw : { items, fallbackUsed: false } }
    })}\n\n`;
    assert.ok(Buffer.byteLength(event) < 16 * 1024 * 1024);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(event);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await auditEntry(entry, { base, mcp: `${base}/mcp`, timeoutMs: 5000, includeStatic: false });

  assert.deepEqual(requests, [
    { proxy: { id: sourceId, force: true } },
    { name: 'raw.fetch', arguments: { sourceId, format: 'json' } },
    { name: 'signals.list', arguments: { sourceId, limit: 25 } }
  ]);
  assert.equal(result.raw.error, null);
  assert.equal(result.raw.rawItemCount, 200);
  assert.equal(result.raw.fallbackUsed, false);
  assert.deepEqual(result.raw.parsedBody, body);
  assert.equal(result.signals.count, 25);
  assert.deepEqual(result.alerts, []);
});

test('large unrelated MCP sources and tools retain the default response limit', async (t) => {
  let requestCount = 0;
  const largeProviderValue = 'x'.repeat((2 * 1024 * 1024) + 1024);
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    requestCount += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        structuredContent: {
          sourceId: request.params?.arguments?.sourceId,
          data: [{ providerValue: largeProviderValue }]
        }
      }
    })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const cases = [
    ['raw.fetch', 'other-json'],
    ['raw.fetch', 'nws-alerts-extra'],
    ['signals.list', 'noaa-incidentnews'],
    ['raw.history', 'nws-alerts'],
    ['raw.fetch', 'arcgis-military-installations-other'],
    ['signals.list', 'arcgis-military-installations'],
    ['raw.history', 'arcgis-military-installations']
  ];
  for (const [name, sourceId] of cases) {
    await t.test(`${name} ${sourceId}`, async () => {
      const before = requestCount;
      const result = await callMcpTool(
        `http://127.0.0.1:${port}/mcp`, name, { sourceId, format: 'json' }, 5000, { retry: false }
      );
      assert.equal(requestCount - before, 1);
      assert.equal(result.ok, false);
      assert.equal(result.error, 'response_too_large');
      assert.equal(result.message, 'MCP event exceeded the monitor response limit.');
    });
  }
});

test('bounded raw MCP events retain the total response byte limit', async (t) => {
  let requestCount = 0;
  const oversizedProviderValue = 'x'.repeat((16 * 1024 * 1024) + 1024);
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    requestCount += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        structuredContent: {
          sourceId: request.params?.arguments?.sourceId,
          data: [{ providerValue: oversizedProviderValue }]
        }
      }
    })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  for (const sourceId of ['swpc-json', 'arcgis-military-installations', 'nws-alerts', 'noaa-incidentnews']) {
    await t.test(sourceId, async () => {
      const before = requestCount;
      const result = await callMcpTool(
        `http://127.0.0.1:${port}/mcp`, 'raw.fetch', { sourceId, format: 'json' }, 5000, { retry: false }
      );
      assert.equal(requestCount - before, 1);
      assert.equal(result.ok, false);
      assert.equal(result.error, 'response_too_large');
      assert.equal(result.message, 'MCP response exceeded the monitor response limit.');
    });
  }
});

test('military raw MCP tool failures remain failures under the bounded allowance', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body);
    return new Response(`data: ${JSON.stringify({
      jsonrpc: '2.0', id: request.id,
      result: { isError: true, structuredContent: { error: 'upstream_failure', message: 'Provider failed.' } }
    })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const result = await callMcpTool('https://fixture.invalid/mcp', 'raw.fetch', { sourceId: 'arcgis-military-installations' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'upstream_failure');
    assert.equal(result.message, 'Provider failed.');
  } finally {
    mock.mock.restore();
  }
});

test('non-SSE MCP responses reject stale ids and notification-shaped results', async (t) => {
  let requestCount = 0;
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    requestCount += 1;
    const response = requestCount === 2
      ? {
          jsonrpc: '2.0',
          method: 'notifications/progress',
          result: { structuredContent: { items: [{ title: 'notification evidence' }] } }
        }
      : {
          jsonrpc: '2.0',
          id: request.id - 1,
          result: { structuredContent: { items: [{ title: 'stale evidence' }] } }
        };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  for (const expectedCount of [1, 2]) {
    const result = await callMcpTool(`http://127.0.0.1:${port}/mcp`, 'signals.list', {}, 1000, { retry: false });
    assert.equal(requestCount, expectedCount);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'invalid_response');
    assert.equal(result.data, null);
    assert.doesNotMatch(JSON.stringify(result), /stale evidence|notification evidence/);
  }
});

test('shaped non-success MCP responses remain audit-visible failures', async (t) => {
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        structuredContent: { items: [{ title: 'stale shaped payload' }] }
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const result = await callMcpTool(`http://127.0.0.1:${port}/mcp`, 'signals.list', {}, 1000);

  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.error, 'http_503');
  assert.match(result.message, /HTTP 503/);
});

test('monitor MCP result redaction does not corrupt ordinary semantic selector text', async (t) => {
  const server = http.createServer(async (req, res) => {
    const request = await readJsonRequest(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        structuredContent: {
          items: [{
            title: 'Russia status',
            source: 'USGS',
            apiKey: 'result-api-secret',
            accessToken: 'result-access-secret',
            authorization: 'Bearer result-auth-secret'
          }],
          request: req.url
        }
      }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/mcp?region=us&access_token=us&client_secret=status`;
  const result = await callMcpTool(endpoint, 'signals.list', {}, 1000);

  assert.equal(result.ok, true);
  assert.equal(result.data.items[0].title, 'Russia status');
  assert.equal(result.data.items[0].source, 'USGS');
  assert.equal(result.data.items[0].apiKey, 'REDACTED');
  assert.equal(result.data.items[0].accessToken, 'REDACTED');
  assert.equal(result.data.items[0].authorization, 'REDACTED');
  assert.match(result.data.request, /region=REDACTED/);
  assert.match(result.data.request, /access_token=REDACTED/);
  assert.match(result.data.request, /client_secret=REDACTED/);
  assert.doesNotMatch(JSON.stringify(result), /result-(?:api|access|auth)-secret/);
});

test('audit raw fetch format requests text for CSV and RSS feeds only', () => {
  assert.equal(getRawFetchFormat('csv'), 'text');
  assert.equal(getRawFetchFormat('rss'), 'text');
  assert.equal(getRawFetchFormat('json'), 'json');
  assert.equal(getRawFetchFormat(undefined), 'json');
});

test('monitoring entry derives defaults for feeds without explicit overrides', () => {
  const feed = {
    id: 'example-feed',
    name: 'Example Feed',
    category: 'news',
    format: 'rss',
    supportsQuery: true,
    defaultQuery: 'alerts',
    ttlMinutes: 30
  };
  const entry = resolveMonitoringEntry(feed, {}, { defaultRefreshMinutes: 60 });
  assert.equal(entry.tier, 'standard');
  assert.equal(entry.auditEnabled, true);
  assert.equal(entry.docsUrl, null);
  assert.equal(entry.freshnessWindowMinutes, 90);
  assert.equal(entry.timeoutMs, 30000);
  assert.deepEqual(buildDefaultSampleParams(feed), { query: 'alerts' });
  assert.ok(entry.invariants.includes('rss-structure'));
});

test('monitoring entry honors audit exclusions and per-feed timeout overrides', () => {
  const feed = {
    id: 'connector-feed',
    name: 'Connector Feed',
    category: 'gov',
    format: 'json',
    ttlMinutes: 60
  };
  const entry = resolveMonitoringEntry(feed, {
    auditEnabled: false,
    timeoutMs: 45000
  }, { defaultRefreshMinutes: 60 });
  assert.equal(entry.auditEnabled, false);
  assert.equal(entry.timeoutMs, 45000);
});

test('monitoring overrides pin widened freshness windows for known slow-cadence feeds', () => {
  const monitoring = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed-monitoring.json'), 'utf8'));
  assert.equal(monitoring['gdelt-doc'].timeoutMs, 60000);
  assert.equal(monitoring['cdc-travel-notices'].freshnessWindowMinutes, 31680);
  assert.equal(monitoring['eonet-events'].freshnessWindowMinutes, 10080);
  assert.equal(monitoring['pbs-headlines'].freshnessWindowMinutes, 1440);
  assert.equal(monitoring['bbc-world'].freshnessWindowMinutes, 480);
  assert.equal(monitoring['state-legislation'].freshnessWindowMinutes, 2880);
  assert.equal(monitoring['state-legislation'].timeoutMs, 60000);
  assert.equal(monitoring['bls-cpi'].timeoutMs, 60000);
  assert.equal(monitoring['congress-api'].freshnessWindowMinutes, 2880);
  assert.equal(monitoring['congress-api'].timeoutMs, 60000);
  assert.equal(monitoring['congress-api'].changelogUrl, 'https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/ChangeLog.md');
  assert.equal(monitoring['congress-api'].supportUrl, 'https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/README.md');
  assert.equal(monitoring['congress-reports'].changelogUrl, 'https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/ChangeLog.md');
  assert.equal(monitoring['congress-reports'].supportUrl, 'https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/README.md');
  assert.equal(monitoring['congress-reports'].freshnessWindowMinutes, 4320);
  assert.equal(monitoring['congress-treaties'].timeoutMs, 60000);
  assert.equal(monitoring['eia-today'].freshnessWindowMinutes, 10080);
  assert.equal(monitoring['fda-medwatch'].freshnessWindowMinutes, 4320);
  assert.equal(monitoring['fda-medwatch'].timeoutMs, 60000);
  assert.equal(monitoring['nasa-firms'].freshnessWindowMinutes, 240);
  assert.equal(monitoring['nasa-firms'].timeoutMs, 60000);
  assert.equal(monitoring['google-news-us'].staticSnapshotLagWindowMinutes, 240);
  assert.equal(monitoring['usgs-quakes-hour'].staticSnapshotLagWindowMinutes, 180);
  assert.ok(monitoring['treasury-debt'].knownUpstreamQuirks.some((quirk) => quirk.id === 'treasury-debt-feed-stale-transient'));
  assert.ok(monitoring['treasury-debt'].knownUpstreamQuirks.some((quirk) => quirk.id === 'treasury-debt-fallback-engaged-transient'));
  assert.equal(monitoring['stooq-quote'], undefined);
  assert.equal(monitoring['state-travel-advisories'].docsUrl, null);
  assert.equal(monitoring['state-travel-advisories'].supportUrl, null);
  assert.ok(monitoring['eonet-events'].knownUpstreamQuirks.some((quirk) => quirk.id === 'eonet-events-feed-stale-transient'));
  assert.ok(monitoring['eonet-events'].knownUpstreamQuirks.some((quirk) => quirk.id === 'eonet-events-fallback-engaged-transient'));
  assert.ok(monitoring['energy-eia'].knownUpstreamQuirks.some((quirk) => quirk.id === 'energy-eia-support-surface-volatility'));
  assert.ok(monitoring['energy-eia'].knownUpstreamQuirks.some((quirk) => quirk.id === 'energy-eia-docs-contract-keyword-noise'));
  assert.ok(monitoring['gdelt-doc'].knownUpstreamQuirks.some((quirk) => quirk.id === 'gdelt-signals-http403-transient'));
  assert.ok(monitoring['gdelt-doc'].knownUpstreamQuirks.some((quirk) => quirk.id === 'gdelt-feed-http500-transient'));
  assert.ok(monitoring['gdelt-doc'].knownUpstreamQuirks.some((quirk) => quirk.id === 'gdelt-feed-html-json-parse-transient'));
  assert.ok(monitoring['gdelt-doc'].knownUpstreamQuirks.some((quirk) => quirk.id === 'gdelt-fallback-engaged-transient'));
  assert.equal(monitoring['blockstream-mempool'].knownUpstreamQuirks[0].id, 'blockstream-fallback-engaged-transient');
  assert.equal(monitoring['transport-opensky'].knownUpstreamQuirks[0].id, 'opensky-signals-timeout-transient');
  assert.ok(monitoring['transport-opensky'].knownUpstreamQuirks.some((quirk) => quirk.id === 'opensky-feed-http502-transient'));
  assert.ok(monitoring['transport-opensky'].knownUpstreamQuirks.some((quirk) => quirk.id === 'opensky-fallback-engaged-transient'));
  assert.equal(monitoring['nws-alerts'].knownUpstreamQuirks[0].id, 'nws-docs-contract-keyword-noise');
  assert.deepEqual(
    monitoring['energy-eia'].acceptedSurfaceHashes.support['https://www.eia.gov/opendata/'],
    [
      '5062524fcefa96b4d9dbff29c6c99469ca704224501a36c7e2ef2035228f9f13',
      '99e7f6ebd194c4723639d07a8b184c92835039cbb602ca746e2fda21db1d4d46',
      '4998fe189750185f982d1b96e65ed006e3603738a02c8e1e13e5a6152d24deb0',
      'b594c1084497aab341e240ad2237b7beb73a98fe0a6590093ae6c154a5cef099',
      'd580c34939a932c392e6c6bb3ec5872827b6a3996ed841c13fbc260918266c31',
      '4f012b4d41bbe2b16ebfbc5ef435b2970c153be448b202e207ff50249238753c'
    ]
  );
});

test('Stooq is absent from active registry and monitoring', () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feeds.json'), 'utf8'));
  assert.equal(feeds.feeds.some((entry) => entry.id === 'stooq-quote'), false);
});

test('ArcGIS kinetic Europe feed uses the current published feature layer', () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feeds.json'), 'utf8'));
  const feed = feeds.feeds.find((entry) => entry.id === 'arcgis-kinetic-europe');
  assert.ok(feed);
  assert.ok(feed.url.includes('Kinetic_Activity_Tracker_Europe/FeatureServer/22/query'));
  assert.equal(feed.url.includes('FeatureServer/1/query'), false);
});

test('monitoring entry carries accepted doc surface hashes into document surfaces', () => {
  const entry = resolveMonitoringEntry({
    id: 'cisa-kev',
    name: 'CISA KEV',
    category: 'cyber',
    format: 'json',
    ttlMinutes: 60
  }, {
    docsUrl: 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
    acceptedSurfaceHashes: {
      docs: {
        'https://www.cisa.gov/known-exploited-vulnerabilities-catalog': 'abc123'
      }
    }
  }, { defaultRefreshMinutes: 60 });
  const surfaces = collectDocumentSurfaces([entry]);
  assert.deepEqual(surfaces[0].acceptedHashes, ['abc123']);
});

test('document surfaces accept multiple known hashes for nondeterministic docs pages', () => {
  const entry = resolveMonitoringEntry({
    id: 'nws-alerts',
    name: 'NWS Alerts',
    category: 'weather',
    format: 'json',
    ttlMinutes: 60
  }, {
    docsUrl: 'https://www.weather.gov/documentation/services-web-api',
    acceptedSurfaceHashes: {
      docs: {
        'https://www.weather.gov/documentation/services-web-api': ['hash-a', 'hash-b']
      }
    }
  }, { defaultRefreshMinutes: 60 });
  const surfaces = collectDocumentSurfaces([entry]);
  assert.deepEqual(surfaces[0].acceptedHashes, ['hash-a', 'hash-b']);
});

test('documentation watch pins stable provider surfaces without accepting unknown contracts', () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feeds.json'), 'utf8'));
  const monitoring = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed-monitoring.json'), 'utf8'));
  const ids = [
    'openaq-api',
    'cdc-travel-notices',
    'cisa-kev',
    'congress-api',
    'congress-reports',
    'eonet-events',
    'fda-medwatch',
    'nasa-firms',
    'swpc-json',
    'swpc-kp'
  ];
  const entries = ids.map((id) => resolveMonitoringEntry(
    feeds.feeds.find((feed) => feed.id === id),
    monitoring[id],
    feeds.app
  ));
  const surfaces = new Map(collectDocumentSurfaces(entries).map((surface) => [surface.key, surface]));
  const reviewed = {
    'support:https://docs.openaq.org/using-the-api/rate-limits': '847e49e7f50acbaf9b3d636ea94e1d321bf04f7ae7cf742513dbdd79bc1fa862',
    'docs:https://wwwnc.cdc.gov/travel/page/rss': [
      'e293b5588b81013d510b34e4e81b6c384c20ee97becee4f29545ecce8f6cb6bb',
      'cea87092ea9b4497a96fef6cd20b29ccc6f9864cc4688b90b539ea36bfb216d1',
      '17c50036aa512f713ba2111df80b6abe3e42ea308ea49c38badda6e4a9bcf644'
    ],
    'support:https://wwwnc.cdc.gov/travel/page/rss': [
      'e293b5588b81013d510b34e4e81b6c384c20ee97becee4f29545ecce8f6cb6bb',
      'cea87092ea9b4497a96fef6cd20b29ccc6f9864cc4688b90b539ea36bfb216d1',
      '17c50036aa512f713ba2111df80b6abe3e42ea308ea49c38badda6e4a9bcf644'
    ],
    'docs:https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities_schema.json': 'b29ea416edde504c2aa9d17331dbe2cda47d0a32f0d4d3ed3a42ece786966774',
    'changelog:https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/ChangeLog.md': '4ddb87422d0e9a45b5d85bb025b1d1d14ed629b645ea1f0b1301ed6c6f2c2dbc',
    'support:https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/README.md': 'ccb9cb02c600776548c7e54b7ecfadafe92107ed8a1b500dcf41bfac751df39d',
    'docs:https://services.swpc.noaa.gov/text/scn/fy26-03/solar-wind-speed.json': 'bdba7f8f67fc652f56a323d73ee2d66a1e833b344532b19e8d3bb721f104c74e',
    'docs:https://services.swpc.noaa.gov/text/scn/fy22-kp/10-102_planetary_k_index_1m_sample.json': '3887f823dbf795a7dd4c02c66a3917172b382ee12cba9b241e32212968a4911a'
  };

  for (const [key, hashes] of Object.entries(reviewed)) {
    const expectedHashes = Array.isArray(hashes) ? hashes : [hashes];
    assert.deepEqual(surfaces.get(key)?.acceptedHashes, expectedHashes, key);
    assert.equal(surfaces.get(key)?.acceptedHashes.includes('unknown-contract-hash'), false, key);
  }

  const congressUrl = 'https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/ChangeLog.md';
  const congressSurface = surfaces.get(`changelog:${congressUrl}`);
  assert.deepEqual(congressSurface.feedIds, ['congress-api', 'congress-reports']);
  assert.equal(congressSurface.representativeFeedId, 'congress-api');
  assert.equal(congressSurface.enforceAcceptedHashes, false);
  assert.deepEqual(congressSurface.requiredMarkers, []);
  for (const id of congressSurface.feedIds) {
    assert.equal(monitoring[id].acceptedSurfaceHashes.changelog[congressUrl], congressSurface.acceptedHashes[0]);
  }
  // The verified upcoming release-month edit changes no response or freshness contract.
  assert.equal(monitoring['congress-api'].freshnessWindowMinutes, 2880);
  assert.equal(monitoring['congress-reports'].freshnessWindowMinutes, 4320);
  assert.equal(classifyDocChange({
    previous: { hash: congressSurface.acceptedHashes[0] },
    current: { hash: 'unknown-contract-hash', normalizedText: 'A required field was removed.' },
    surfaceType: congressSurface.surfaceType,
    tier: 'core'
  }).regressionClass, 'docs-contract-change');

  const cisaSchema = surfaces.get('docs:https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities_schema.json');
  assert.equal(cisaSchema.acceptedHashes.includes('b29ea416edde504c2aa9d17331dbe2cda47d0a32f0d4d3ed3a42ece786966774'), true);
  assert.equal(cisaSchema.acceptedHashes.includes('6f5524d5e9e88d67c28a328218b8e738d3f39e546cd16de738d4a14467e64428'), false);
  assert.equal(cisaSchema.enforceAcceptedHashes, true);

  for (const key of Object.keys(reviewed).filter((key) => (
    key.includes('cdc.gov/travel/page/rss')
    || key.includes('known_exploited_vulnerabilities_schema.json')
    || key.includes('services.swpc.noaa.gov/text/scn')
  ))) {
    assert.equal(surfaces.get(key)?.enforceAcceptedHashes, true, key);
  }

  for (const obsoleteKey of [
    'docs:https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities_schema.json',
    'docs:https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
    'support:https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
    'changelog:https://eonet.gsfc.nasa.gov/docs/changelog',
    'support:https://eonet.gsfc.nasa.gov/',
    'docs:https://api.coinpaprika.com/',
    'support:https://api.coinpaprika.com/',
    'docs:https://www.spaceweather.gov/products/solar-wind',
    'support:https://www.spaceweather.gov/products/solar-wind',
    'docs:https://www.spaceweather.gov/products/planetary-k-index',
    'support:https://www.spaceweather.gov/products/planetary-k-index'
  ]) {
    assert.equal(surfaces.has(obsoleteKey), false, obsoleteKey);
  }

  assert.ok(monitoring['swpc-json'].invariants.includes('swpc-solar-wind-contract'));
  assert.ok(monitoring['swpc-kp'].invariants.includes('swpc-kp-contract'));

  assert.deepEqual(classifyDocChange({
    previous: null,
    current: {
      hash: 'unknown-contract-hash',
      normalizedText: 'A required schema field was removed.'
    },
    surfaceType: cisaSchema.surfaceType,
    tier: 'core',
    acceptedHashRequired: cisaSchema.enforceAcceptedHashes
  }), {
    regressionClass: 'docs-contract-change',
    severity: 'critical',
    message: 'Official docs or changelog includes contract-change keywords.'
  });

  assert.equal(classifyDocChange({
    previous: null,
    current: {
      hash: 'first-unpinned-hash',
      normalizedText: 'A required schema field was removed.'
    },
    surfaceType: 'docs',
    tier: 'core'
  }), null);
});

test('CISA documentation mirror keeps the reviewed schema and unrelated failures actionable', async (t) => {
  const entry = resolveMonitoringEntry(
    typedMonitorFeeds.find((feed) => feed.id === 'cisa-kev'),
    typedMonitorOverrides['cisa-kev']
  );
  const schemaUrl = 'https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities_schema.json';
  // CISA public mirror blob ec422845b354f58250d2e99cdfcce17a18659423, observed November 5, 2026.
  const schemaText = fixture('cisa-kev-schema.json');
  const schemaHash = hashContent(normalizeDocText(schemaText, 'application/json'));
  assert.equal(schemaHash, 'b29ea416edde504c2aa9d17331dbe2cda47d0a32f0d4d3ed3a42ece786966774');
  assert.equal(entry.docsUrl, schemaUrl);
  assert.equal(entry.enforceAcceptedSurfaceHashes, true);
  assert.equal(entry.acceptedSurfaceHashes.docs[schemaUrl], schemaHash);
  assert.deepEqual(entry.knownUpstreamQuirks, []);
  assert.deepEqual(entry.invariants, ['feed-fetch', 'signal-normalization', 'freshness', 'kev-schema', 'non-empty']);

  let status = 200;
  let text = schemaText;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, schemaUrl);
    requests.push(url);
    return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
  });

  const [healthy] = await watchDocumentation({ entries: [entry] });
  assert.equal(healthy.hash, schemaHash);
  assert.equal(healthy.acceptedBaseline, true);
  assert.equal(healthy.classification, null);

  const changedSchema = JSON.parse(schemaText);
  changedSchema.properties.catalogVersion.type = 'integer';
  text = JSON.stringify(changedSchema);
  const [changed] = await watchDocumentation({ entries: [entry] });
  assert.equal(changed.acceptedBaseline, false);
  assert.equal(changed.classification.regressionClass, 'docs-contract-change');
  assert.equal(changed.classification.severity, 'critical');

  status = 403;
  text = 'Forbidden';
  const [unavailable] = await watchDocumentation({ entries: [entry] });
  assert.equal(unavailable.acceptedBaseline, false);
  assert.equal(unavailable.classification.regressionClass, 'docs-fetch-failed');
  assert.equal(unavailable.classification.severity, 'warning');
  assert.deepEqual(requests, [schemaUrl, schemaUrl, schemaUrl]);
});

// Normalization replaces NBSP after collapsing spaces; replay its saved output without a second collapse.
const treasuryDocumentationReplay = (text) => text.replace(/ {2,}/g, (spaces) => '\u00a0'.repeat(spaces.length));

test('Congress support acknowledgement accepts only the reviewed README and preserves reported failure policy', async (t) => {
  const observed = parseFixture('congress-support-observed.json');
  assert.equal(hashContent(observed.normalizedText), observed.observedHash);
  assert.equal(normalizeDocText(observed.normalizedText), observed.normalizedText);
  assert.equal(observed.reviewedAddition.length, 146);
  assert.equal(observed.normalizedText.split(observed.reviewedAddition).length - 1, 1);
  assert.equal(hashContent(observed.normalizedText.replace(observed.reviewedAddition, '')), observed.previousHash);
  const entries = ['congress-api', 'congress-reports'].map((id) => {
    const entry = resolveMonitoringEntry(typedMonitorFeeds.find((feed) => feed.id === id), typedMonitorOverrides[id]);
    assert.equal(entry.supportUrl, observed.sourceUrl);
    assert.equal(entry.enforceAcceptedSurfaceHashes, false);
    assert.deepEqual(entry.enforceAcceptedSurfaceHashesByUrl, { support: { [observed.sourceUrl]: true } });
    assert.equal(entry.acceptedSurfaceHashes.support[observed.sourceUrl], observed.observedHash);
    return entry;
  });
  const supportEntries = entries.map((entry) => ({ ...entry, docsUrl: null, changelogUrl: null, statusUrl: null }));
  const [surface] = collectDocumentSurfaces(supportEntries);
  assert.deepEqual(surface.feedIds, ['congress-api', 'congress-reports']);
  assert.deepEqual(surface.acceptedHashes, [observed.observedHash]);
  assert.equal(surface.enforceAcceptedHashes, true);
  assert.deepEqual(surface.requiredMarkers, []);
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const reported = (result, severity) => {
    const alerts = buildDocAlerts([result], entriesById);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].severity, severity);
    assert.equal(alerts[0].docsHash, result.hash);
    const markdown = buildMarkdownReport({ mode: 'docs', alerts, docResults: [result] });
    assert.ok(markdown.includes(`support ${observed.sourceUrl} (${severity})`));
    return alerts[0];
  };
  let text = observed.normalizedText;
  let status = 200;
  let failure = null;
  let expectedUrl = observed.sourceUrl;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, expectedUrl, 'offline documentation fixture only; never live transport');
    requests += 1;
    if (failure === 'transport') throw new TypeError('fixture transport failure');
    if (failure === 'timeout') throw new DOMException('fixture timeout', 'AbortError');
    return new Response(text, { status, headers: { 'Content-Type': 'text/plain' } });
  });
  const watch = async (previousDocs = {}) => {
    const before = requests;
    const results = await watchDocumentation({ entries: supportEntries, previousDocs, timeoutMs: 1000 });
    assert.equal(requests - before, 1, 'shared URL is acquired once per watch');
    assert.equal(results.length, 1);
    return results[0];
  };
  const accepted = await watch();
  assert.equal(accepted.hash, observed.observedHash);
  assert.equal(accepted.acceptedHashRequired, true);
  assert.equal(accepted.acceptedBaseline, true);
  assert.equal(accepted.classification, null);
  assert.deepEqual(buildDocAlerts([accepted], entriesById), []);
  assert.equal((await watch({ [surface.key]: { hash: observed.previousHash } })).classification, null);

  for (text of [
    observed.normalizedText.replace('version 3 (v3)', 'version 4 (v4)'),
    observed.normalizedText + '\nUnreviewed authentication requirement.',
    'Unreviewed support revision.',
    ''
  ]) {
    assert.notEqual(hashContent(text), observed.observedHash);
    const first = await watch();
    const repeated = await watch({ [surface.key]: first });
    for (const result of [first, repeated]) {
      assert.equal(result.acceptedBaseline, false);
      assert.equal(result.acceptedHashRequired, true);
      assert.equal(result.changed, true);
      assert.equal(result.classification.regressionClass, 'support-surface-updated');
      assert.equal(result.classification.severity, 'warning');
      assert.equal(reported(result, 'warning').regressionClass, 'support-surface-updated');
    }
  }
  text = observed.normalizedText;
  for (failure of ['403', 'transport', 'timeout']) {
    status = failure === '403' ? 403 : 200;
    const result = await watch({ [surface.key]: accepted });
    assert.equal(result.ok, false);
    assert.equal(result.hash, null, 'even a reviewed error body is not an accepted response');
    assert.equal(result.acceptedBaseline, false);
    assert.equal(result.classification.regressionClass, 'docs-fetch-failed');
    assert.equal(result.classification.severity, 'warning');
    const alert = reported(result, 'info');
    assert.equal(alert.regressionClass, 'docs-fetch-failed');
    assert.equal(alert.knownQuirkId, 'congress-github-docs-fetch-transient');
  }
  // A README acknowledgement must not pin editorial changes to the sibling changelog.
  failure = null;
  status = 200;
  text = 'Editorial correction.';
  expectedUrl = entries[0].changelogUrl;
  const changelogEntries = entries.map((entry) => ({ ...entry, docsUrl: null, supportUrl: null, statusUrl: null }));
  const [changelogSurface] = collectDocumentSurfaces(changelogEntries);
  assert.equal(changelogSurface.enforceAcceptedHashes, false);
  const [changed] = await watchDocumentation({ entries: changelogEntries,
    previousDocs: { [changelogSurface.key]: { hash: 'previous-changelog-hash' } } });
  assert.equal(changed.acceptedHashRequired, false);
  assert.equal(changed.classification.severity, 'critical');
  const [repeated] = await watchDocumentation({ entries: changelogEntries,
    previousDocs: { [changelogSurface.key]: changed } });
  assert.equal(repeated.classification, null);
});

test('Treasury documentation fixture binds the exact reviewed endpoint-count change', () => {
  const observed = parseFixture('treasury-docs-observed.json');
  assert.equal(observed.sourceUrl, 'https://fiscaldata.treasury.gov/api-documentation/');
  assert.equal(observed.observedHash, 'f0a5611f27426afc6dc79feb4bb87e2f2be0a33cbf0ff6e1c23c3ef04edee9e5');
  assert.equal(observed.previousHash, '30f66a98b2d82092be322c2a804bd90ae339dbf5bf6a71db86923843549e0295');
  assert.equal(Buffer.byteLength(observed.normalizedText, 'utf8'), 23071);
  assert.equal(hashContent(observed.normalizedText), observed.observedHash);
  assert.equal(normalizeDocText(treasuryDocumentationReplay(observed.normalizedText), 'text/plain'), observed.normalizedText);
  assert.equal(observed.normalizedText.split(observed.observedCountLabel).length - 1, 1);
  const previousText = observed.normalizedText.replace(observed.observedCountLabel, observed.previousCountLabel);
  assert.equal(hashContent(previousText), observed.previousHash);
});

const treasury2027Hash = 'cd1aadfe26f94024b31c752f0f4c80f98d5236a27513a11e2532331413270ce0';
for (const [count, year] of [[182, 2026], [184, 2026], [184, 2027]]) {
  test(`Treasury documentation watch accepts only the exact reviewed ${count}-row body with ${year} footer`, async (t) => {
    const observed = parseFixture('treasury-docs-observed.json');
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'treasury-debt'),
      typedMonitorOverrides['treasury-debt']
    );
    assert.equal(entry.docsUrl, observed.sourceUrl);
    assert.equal(entry.supportUrl, null);
    assert.equal(entry.enforceAcceptedSurfaceHashes, true);
    assert.deepEqual(entry.acceptedSurfaceHashes.docs[observed.sourceUrl], [
      observed.previousHash, observed.observedHash, treasury2027Hash
    ]);
    assert.deepEqual(collectDocumentSurfaces([entry])[0].requiredMarkers, []);
    const text = count === 184 ? observed.normalizedText.replace('USAspending © 2026', `USAspending © ${year}`)
      : observed.normalizedText.replace(observed.observedCountLabel, observed.previousCountLabel);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, observed.sourceUrl, 'retained documentation only, never a provider acquisition');
      requests.push(url);
      return new Response(treasuryDocumentationReplay(text), { headers: { 'Content-Type': 'text/plain' } });
    });
    const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    assert.deepEqual(requests, [observed.sourceUrl]);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.surfaceType, 'docs');
    assert.equal(result.hash, year === 2027 ? treasury2027Hash : count === 184 ? observed.observedHash : observed.previousHash);
    assert.equal(result.acceptedHashRequired, true);
    assert.equal(result.acceptedBaseline, true);
    assert.equal(result.changed, false);
    assert.equal(result.classification, null);
  });
}

for (const scenario of ['method', 'authentication', 'endpoint', 'count', 'footer', 'unknown', 'empty']) {
  test(`Treasury documentation watch keeps unreviewed ${scenario} evidence actionable on first and repeated observation`, async (t) => {
    const observed = parseFixture('treasury-docs-observed.json');
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'treasury-debt'),
      typedMonitorOverrides['treasury-debt']
    );
    const mutations = {
      method: (text) => text.replace('Our API accepts GET requests', 'Our API accepts POST requests'),
      authentication: (text) => text.replace('does not require a user account or registration for a token', 'requires a user account and registration for a token'),
      endpoint: (text) => text.replaceAll('v2/accounting/od/debt_to_penny', 'retired_debt_endpoint'),
      count: (text) => text.replace(observed.observedCountLabel, 'Showing 1 - 10 rows of 185 rows'),
      footer: (text) => text.replace('USAspending © 2026', 'USAspending © 2028'),
      unknown: () => 'Unreviewed page revision.',
      empty: () => ''
    };
    const text = mutations[scenario](observed.normalizedText);
    assert.notEqual(text, observed.normalizedText);
    assert.equal(normalizeDocText(treasuryDocumentationReplay(text), 'text/plain'), text);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, observed.sourceUrl);
      requests.push(url);
      return new Response(treasuryDocumentationReplay(text), { headers: { 'Content-Type': 'text/plain' } });
    });
    const initial = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    const repeated = await watchDocumentation({
      entries: [entry],
      previousDocs: { [initial[0].key]: initial[0] },
      timeoutMs: 1000
    });
    assert.deepEqual(requests, [observed.sourceUrl, observed.sourceUrl]);
    for (const results of [initial, repeated]) {
      assert.equal(results.length, 1);
      const [result] = results;
      assert.equal(result.hash, hashContent(text));
      assert.equal(result.acceptedHashRequired, true);
      assert.equal(result.acceptedBaseline, false);
      assert.equal(result.changed, true);
      const hasContractText = !['unknown', 'empty'].includes(scenario);
      assert.equal(result.classification.regressionClass, hasContractText ? 'docs-contract-change' : 'docs-surface-updated');
      assert.equal(result.classification.severity, hasContractText ? 'critical' : 'warning');
      const alert = createAlert({ feedId: entry.id, ...result.classification, docsHash: result.hash,
        metadata: { surfaceKey: result.key, url: result.url } });
      assert.deepEqual(applyKnownUpstreamQuirks(alert, entry.knownUpstreamQuirks), alert);
    }
  });
}

for (const failure of ['403', 'transport', 'timeout']) {
  test(`Treasury documentation watch retains one ${failure} warning with an unknown hash`, async (t) => {
    const observed = parseFixture('treasury-docs-observed.json');
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'treasury-debt'),
      typedMonitorOverrides['treasury-debt']
    );
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, observed.sourceUrl);
      requests.push(url);
      if (failure === 'transport') throw new TypeError('fixture transport failure');
      if (failure === 'timeout') throw new DOMException('fixture timeout', 'AbortError');
      return new Response(observed.normalizedText, { status: 403 });
    });
    const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    assert.deepEqual(requests, [observed.sourceUrl]);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.ok, false);
    assert.equal(result.hash, null, 'even an error body identical to reviewed content must not be accepted');
    assert.equal(result.acceptedBaseline, false);
    assert.equal(result.changed, true);
    assert.deepEqual(result.classification, {
      regressionClass: 'docs-fetch-failed', severity: 'warning',
      message: failure === '403' ? 'HTTP 403' : failure === 'timeout' ? 'timeout' : 'fetch_failed'
    });
  });
}

test('Treasury documentation deduplication removes a role, not a unique URL or failure class', async (t) => {
  const entry = resolveMonitoringEntry(
    typedMonitorFeeds.find((feed) => feed.id === 'treasury-debt'),
    typedMonitorOverrides['treasury-debt']
  );
  const priorEntry = { ...entry, supportUrl: entry.docsUrl };
  const before = collectDocumentSurfaces([priorEntry]);
  const after = collectDocumentSurfaces([entry]);
  assert.deepEqual(before.map((surface) => surface.surfaceType), ['docs', 'support']);
  assert.deepEqual(after.map((surface) => surface.surfaceType), ['docs']);
  assert.deepEqual([...new Set(before.map((surface) => surface.url))], after.map((surface) => surface.url));
  assert.deepEqual(after[0].feedIds, ['treasury-debt']);
  assert.equal(after[0].tiers['treasury-debt'], 'core');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, entry.docsUrl);
    requests.push(url);
    return new Response('A required schema field was removed.');
  });
  const [result] = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
  assert.deepEqual(requests, [entry.docsUrl]);
  assert.equal(result.classification.regressionClass, 'docs-contract-change');
  assert.equal(result.classification.severity, 'critical');
});

test('CDC documentation watch accepts the exact owner-reviewed saved body for both roles', async (t) => {
  const observed = parseFixture('cdc-rss-observed.json');
  const entry = resolveMonitoringEntry(
    typedMonitorFeeds.find((feed) => feed.id === 'cdc-travel-notices'),
    typedMonitorOverrides['cdc-travel-notices']
  );
  assert.equal(Buffer.byteLength(observed.normalizedText, 'utf8'), 5721);
  assert.equal(hashContent(observed.normalizedText), observed.observedHash);
  assert.equal(observed.observedHash, 'cea87092ea9b4497a96fef6cd20b29ccc6f9864cc4688b90b539ea36bfb216d1');
  assert.equal(entry.enforceAcceptedSurfaceHashes, true);
  for (const role of ['docs', 'support']) {
    assert.equal(entry[`${role}Url`], observed.sourceUrl);
    assert.deepEqual(entry.acceptedSurfaceHashes[role][observed.sourceUrl], [
      'e293b5588b81013d510b34e4e81b6c384c20ee97becee4f29545ecce8f6cb6bb',
      observed.observedHash,
      '17c50036aa512f713ba2111df80b6abe3e42ea308ea49c38badda6e4a9bcf644'
    ]);
  }
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, observed.sourceUrl);
    requests.push(url);
    return new Response(observed.normalizedText, { headers: { 'Content-Type': 'text/plain' } });
  });

  const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
  assert.deepEqual(requests, [observed.sourceUrl, observed.sourceUrl]);
  assert.deepEqual(results.map((result) => result.surfaceType), ['docs', 'support']);
  for (const result of results) {
    assert.equal(result.hash, observed.observedHash);
    assert.equal(result.acceptedHashRequired, true);
    assert.equal(result.acceptedBaseline, true);
    assert.equal(result.changed, false);
    assert.equal(result.classification, null);
  }
});

test('CDC numeric accents match only the reviewed December 21 representation', async t => {
  const saved = parseFixture('cdc-rss-observed.json');
  const text = saved.normalizedText.replace(/[óé]/g, c => `&#${c.codePointAt(0)};`);
  assert.equal(hashContent(text), '17c50036aa512f713ba2111df80b6abe3e42ea308ea49c38badda6e4a9bcf644');
  const entry = resolveMonitoringEntry(
    typedMonitorFeeds.find(feed => feed.id === 'cdc-travel-notices'),
    typedMonitorOverrides['cdc-travel-notices']
  );
  t.mock.method(globalThis, 'fetch', async () => new Response(text));
  const results = await watchDocumentation({ entries: [entry] });
  assert.deepEqual(results.map(r => r.surfaceType), ['docs', 'support']);
  for (const result of results) {
    assert.equal(result.acceptedBaseline, true);
    assert.equal(result.classification, null);
  }
});

for (const body of ['Unreviewed page revision.', 'A required schema field was removed.']) {
  test(`CDC documentation watch rejects unknown body even with a matching prior hash: ${body}`, async (t) => {
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'cdc-travel-notices'),
      typedMonitorOverrides['cdc-travel-notices']
    );
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, entry.docsUrl);
      requests.push(url);
      return new Response(body);
    });
    const initial = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    const repeated = await watchDocumentation({
      entries: [entry],
      previousDocs: Object.fromEntries(initial.map((result) => [result.key, result])),
      timeoutMs: 1000
    });
    assert.deepEqual(requests, Array(4).fill(entry.docsUrl));
    for (const results of [initial, repeated]) {
      assert.deepEqual(results.map((result) => result.surfaceType), ['docs', 'support']);
      for (const result of results) {
        const breakingDocs = result.surfaceType === 'docs' && body.includes('required');
        assert.equal(result.hash, hashContent(body));
        assert.equal(result.acceptedHashRequired, true);
        assert.equal(result.acceptedBaseline, false);
        assert.equal(result.changed, true);
        assert.equal(result.classification.regressionClass, result.surfaceType === 'support'
          ? 'support-surface-updated' : breakingDocs ? 'docs-contract-change' : 'docs-surface-updated');
        assert.equal(result.classification.severity, breakingDocs ? 'critical' : 'warning');
      }
    }
  });
}

for (const failure of ['403', 'transport', 'timeout']) {
  test(`CDC documentation watch preserves warning-level ${failure} failures for both roles`, async (t) => {
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'cdc-travel-notices'),
      typedMonitorOverrides['cdc-travel-notices']
    );
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, entry.docsUrl);
      requests.push(url);
      if (failure === 'transport') throw new TypeError('fixture transport failure');
      if (failure === 'timeout') throw new DOMException('fixture timeout', 'AbortError');
      return new Response('Access Denied', { status: 403 });
    });

    const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    assert.deepEqual(requests, [entry.docsUrl, entry.supportUrl]);
    assert.deepEqual(results.map((result) => result.surfaceType), ['docs', 'support']);
    for (const result of results) {
      assert.equal(result.status, failure === '403' ? 403 : null);
      assert.equal(result.ok, false);
      assert.equal(result.hash, null);
      assert.equal(result.acceptedBaseline, false);
      assert.equal(result.changed, true);
      assert.deepEqual(result.classification, {
        regressionClass: 'docs-fetch-failed',
        severity: 'warning',
        message: failure === '403' ? 'HTTP 403' : failure === 'timeout' ? 'timeout' : 'fetch_failed'
      });
    }
  });
}

for (const failure of ['403', 'transport', 'timeout']) {
  test(`BLS documentation watch keeps one actionable warning for ${failure}`, async (t) => {
    const entry = resolveMonitoringEntry(
      typedMonitorFeeds.find((feed) => feed.id === 'bls-cpi'),
      typedMonitorOverrides['bls-cpi']
    );
    const url = 'https://blsmon1.bls.gov/developers/api_signature_v2.htm';
    assert.equal(entry.docsUrl, url);
    assert.equal(entry.supportUrl, null);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (requestedUrl) => {
      assert.equal(requestedUrl, url, 'documentation fixtures must not acquire provider data');
      requests.push(requestedUrl);
      if (failure === 'transport') throw new TypeError('fixture transport failure');
      if (failure === 'timeout') throw new DOMException('fixture timeout', 'AbortError');
      return new Response('Access Denied', { status: 403 });
    });

    const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
    assert.deepEqual(requests, [url]);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.key, `docs:${url}`);
    assert.equal(result.representativeFeedId, 'bls-cpi');
    assert.deepEqual(result.feedIds, ['bls-cpi']);
    assert.equal(result.status, failure === '403' ? 403 : null);
    assert.equal(result.ok, false);
    assert.equal(result.hash, null);
    assert.equal(result.acceptedBaseline, false);
    assert.equal(result.changed, true);
    assert.deepEqual(result.classification, {
      regressionClass: 'docs-fetch-failed',
      severity: 'warning',
      message: failure === '403' ? 'HTTP 403' : failure === 'timeout' ? 'timeout' : 'fetch_failed'
    });
    const alert = createAlert({
      feedId: entry.id,
      ...result.classification,
      metadata: { surfaceKey: result.key, url: result.url }
    });
    assert.deepEqual(applyKnownUpstreamQuirks(alert, entry.knownUpstreamQuirks), alert);
  });
}

test('documentation watch keeps distinct resolved docs and support surfaces independent', async (t) => {
  const entry = resolveMonitoringEntry(
    typedMonitorFeeds.find((feed) => feed.id === 'openaq-api'),
    typedMonitorOverrides['openaq-api']
  );
  assert.ok(entry.docsUrl);
  assert.ok(entry.supportUrl);
  assert.notEqual(entry.docsUrl, entry.supportUrl);
  const surfaces = collectDocumentSurfaces([entry]);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(surfaces.some((surface) => surface.url === url), 'only configured documentation fixtures');
    requests.push(url);
    return new Response('Access Denied', { status: 403 });
  });

  const results = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
  assert.deepEqual(requests.sort(), surfaces.map((surface) => surface.url).sort());
  for (const surfaceType of ['docs', 'support']) {
    const matching = results.filter((result) => result.surfaceType === surfaceType);
    assert.equal(matching.length, 1, surfaceType);
    assert.equal(matching[0].url, entry[`${surfaceType}Url`]);
    assert.equal(matching[0].classification.regressionClass, 'docs-fetch-failed');
    assert.equal(matching[0].classification.severity, 'warning');
  }
});

test('documentation contracts alert on missing markers and ignore cosmetic churn', async (t) => {
  let body = '<main>Required endpoint required_field cosmetic-v1</main>';
  let status = 200;
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': 'text/html' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/contract`;
  const materialBody = '<main>Required endpoint renamed_field</main>';
  const entry = {
    id: 'contract-feed',
    tier: 'core',
    docsUrl: url,
    changelogUrl: null,
    statusUrl: null,
    supportUrl: null,
    requiredSurfaceMarkers: {
      docs: {
        [url]: ['Required endpoint', 'required_field']
      }
    },
    enforceAcceptedSurfaceHashes: true,
    acceptedSurfaceHashes: {
      docs: {
        [url]: hashContent(normalizeDocText(materialBody, 'text/html'))
      }
    }
  };

  const initial = await watchDocumentation({ entries: [entry], timeoutMs: 1000 });
  assert.equal(initial[0].classification, null);
  assert.equal(initial[0].acceptedBaseline, true);

  body = '<nav>new cosmetic navigation</nav><main>REQUIRED ENDPOINT REQUIRED_FIELD cosmetic-v2</main>';
  const cosmetic = await watchDocumentation({
    entries: [entry],
    previousDocs: { [initial[0].key]: initial[0] },
    timeoutMs: 1000
  });
  assert.notEqual(cosmetic[0].hash, initial[0].hash);
  assert.equal(cosmetic[0].classification, null);
  assert.deepEqual(cosmetic[0].missingRequiredMarkers, []);

  body = materialBody;
  const material = await watchDocumentation({
    entries: [entry],
    previousDocs: { [cosmetic[0].key]: cosmetic[0] },
    timeoutMs: 1000
  });
  assert.deepEqual(material[0].missingRequiredMarkers, ['required_field']);
  assert.equal(material[0].classification.regressionClass, 'docs-contract-change');
  assert.equal(material[0].classification.severity, 'critical');

  status = 503;
  const unavailable = await watchDocumentation({
    entries: [entry],
    previousDocs: { [material[0].key]: material[0] },
    timeoutMs: 1000
  });
  assert.equal(unavailable[0].ok, false);
  assert.equal(unavailable[0].classification.regressionClass, 'docs-fetch-failed');
  assert.equal(unavailable[0].classification.severity, 'warning');
});

test('provider documentation watches use official contract markers instead of rendered-page hashes', () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feeds.json'), 'utf8'));
  const monitoring = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed-monitoring.json'), 'utf8'));
  const ids = [
    'arxiv-ai',
    'arxiv-rss-ai',
    'eonet-events',
    'coinpaprika-global',
    'coinpaprika-tickers',
    'fda-medwatch',
    'nasa-firms'
  ];
  const entries = ids.map((id) => resolveMonitoringEntry(
    feeds.feeds.find((feed) => feed.id === id),
    monitoring[id],
    feeds.app
  ));
  const surfaces = new Map(collectDocumentSurfaces(entries).map((surface) => [surface.key, surface]));
  const expected = {
    'docs:https://info.arxiv.org/help/api/basics.html': [
      'arXiv API Basics',
      'export.arxiv.org/api/query',
      'Atom 1.0'
    ],
    'docs:https://info.arxiv.org/help/rss.html': [
      'RSS news feeds',
      'Feeds are updated daily',
      'https://rss.arxiv.org/rss/'
    ],
    'docs:https://eonet.gsfc.nasa.gov/docs/v3': [
      'https://eonet.gsfc.nasa.gov/api/v3/events',
      'closed',
      'categories',
      'sources',
      'geometry'
    ],
    'docs:https://docs.coinpaprika.com/api-reference/global/get-market-overview-data.md': [
      'get /global',
      'https://api.coinpaprika.com/v1/global',
      'market_cap_usd',
      'volume_24h_usd'
    ],
    'docs:https://docs.coinpaprika.com/api-reference/tickers/get-tickers-for-all-active-coins.md': [
      'get /tickers',
      'https://api.coinpaprika.com/v1/tickers',
      'circulating_supply',
      'quotes'
    ],
    'docs:https://www.fda.gov/safety/medwatch-fda-safety-information-and-adverse-event-reporting-program/subscribe-medwatch-safety-alerts': [
      'Subscribe to MedWatch',
      'MedWatch RSS Feed'
    ],
    'support:https://www.fda.gov/safety/medwatch-fda-safety-information-and-adverse-event-reporting-program': [
      'MedWatch',
      'Reporting Serious Problems'
    ],
    'docs:https://firms.modaps.eosdis.nasa.gov/api/': [
      'area Fire detection hotspots based on area, date and sensor in CSV format',
      'data_availability Date availability of SP and NRT data',
      'map_key Setup MAP_KEY',
      'API Version:'
    ]
  };

  for (const [key, markers] of Object.entries(expected)) {
    assert.deepEqual(surfaces.get(key)?.requiredMarkers, markers, key);
    assert.deepEqual(surfaces.get(key)?.acceptedHashes, [], key);
    assert.equal(surfaces.get(key)?.enforceAcceptedHashes, false, key);
  }

  for (const [id, expectedUrl] of Object.entries({
    'arxiv-ai': 'https://info.arxiv.org/help/api/basics.html',
    'arxiv-rss-ai': 'https://info.arxiv.org/help/rss.html'
  })) {
    assert.equal(monitoring[id].docsUrl, expectedUrl, `${id} docs surface`);
    assert.equal(monitoring[id].supportUrl, null, `${id} support surface`);
    assert.deepEqual(
      [...surfaces.values()]
        .filter((surface) => surface.feedIds.includes(id))
        .map(({ surfaceType, url }) => ({ surfaceType, url })),
      [{ surfaceType: 'docs', url: expectedUrl }],
      `${id} should expose one docs-only surface`
    );
  }
});

test('feed proxy deploy workflow injects OpenSky credentials', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-feed-proxy.yml'), 'utf8');
  assert.match(workflow, /OPENSKY_CLIENTID:\s*\$\{\{\s*secrets\.OPENSKY_CLIENTID\s*\}\}/);
  assert.match(workflow, /OPENSKY_CLIENTSECRET:\s*\$\{\{\s*secrets\.OPENSKY_CLIENTSECRET\s*\}\}/);
  const helper = fs.readFileSync(path.join(process.cwd(), 'scripts', 'deploy_feed_candidate.sh'), 'utf8');
  assert.match(helper, /cloud revisions describe "\$ROLLBACK"/);
  assert.doesNotMatch(helper, /--(?:update|set)-secrets|--env-vars-file|--allow-unauthenticated/);
});

test('proxy deploy workflows retain eligible core sentinel reports as artifacts', () => {
  const expected = [
    ['deploy-feed-proxy.yml', 'Feed', 'feed-core-sentinel', ' && !inputs.candidate_only'],
    ['deploy-mcp-proxy.yml', 'MCP', 'mcp-core-sentinel', ' && !inputs.cisa_only && !inputs.metadata_only']
  ];
  for (const [file, label, artifact, extraGuard] of expected) {
    const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', file), 'utf8');
    const step = new RegExp(`- name: Upload ${label} core sentinel reports\\n\\s*if: always\\(\\)${RegExp.escape(extraGuard)} && hashFiles\\('analysis/monitor/latest\\.json', 'analysis/monitor/latest\\.md'\\) != ''\\n\\s*uses: actions/upload-artifact@v7\\n\\s*with:\\n\\s*name: ${artifact}-\\$\\{\\{ github\\.run_id \\}\\}-\\$\\{\\{ github\\.run_attempt \\}\\}\\n\\s*path: \\|\\n\\s*analysis/monitor/latest\\.json\\n\\s*analysis/monitor/latest\\.md\\n\\s*if-no-files-found: warn`);
    assert.match(workflow, step, file);
  }
});

test('mcp proxy deploy workflow preserves the deployed secret bindings by default', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-mcp-proxy.yml'), 'utf8');
  assert.match(workflow, /OPENSKY_CLIENTID:\s*\$\{\{\s*secrets\.OPENSKY_CLIENTID\s*\}\}/);
  assert.match(workflow, /OPENSKY_CLIENTSECRET:\s*\$\{\{\s*secrets\.OPENSKY_CLIENTSECRET\s*\}\}/);
  assert.match(workflow, /sync_secret_versions:\s*\n[\s\S]*?default:\s*false/);
  assert.match(workflow, /if:\s*github\.event_name == 'workflow_dispatch' && inputs\.sync_secret_versions/);
  assert.match(workflow, /gcloud run revisions describe "\$ROLLBACK_REVISION"/);
  assert.match(workflow, /jq -er -f scripts\/cloud-run-serving-revision\.jq/);
  assert.match(workflow, /jq -S -c -f scripts\/cloud-run-secret-schema\.jq/);
  assert.match(workflow, /test "\$SYNC_SECRET_VERSIONS" = false/);
  assert.doesNotMatch(workflow, /--update-secrets/);
  assert.doesNotMatch(workflow, /--set-secrets/);
  assert.match(workflow, /--image "\$IMAGE"[\s\S]*?--revision-suffix "\$REVISION_SUFFIX"[\s\S]*?--tag "\$REVISION_SUFFIX"[\s\S]*?--no-traffic/);
  assert.doesNotMatch(workflow, /--allow-unauthenticated|--min-instances|--update-env-vars/);
  assert.match(workflow, /check_mcp_state.sh candidate/);
  assert.match(workflow, /expected_serving_tag:\s*\n[\s\S]*?default: ''/);
  assert.match(workflow, /MCP traffic tags differ from the exact serving tag approved for this release/);
  const tagGuard = workflow.match(/jq -e --arg revision "\$ROLLBACK_REVISION" --arg expected "\$EXPECTED_SERVING_TAG" '([\s\S]*?)' \\\n\s*\/tmp\/mcp-service-before\.json/);
  assert.ok(tagGuard);
  const checkTagGuard = (traffic, expected) => spawnSync('jq', ['-e', '--arg', 'revision', 'serving', '--arg', 'expected', expected, tagGuard[1]], {
    input: JSON.stringify({ status: { traffic } }),
    encoding: 'utf8'
  });
  assert.equal(checkTagGuard([{ revisionName: 'serving', percent: 100, tag: 'gha-123-1' }], 'gha-123-1').status, 0);
  assert.notEqual(checkTagGuard([{ revisionName: 'other', percent: 0, tag: 'gha-123-1' }], 'gha-123-1').status, 0);
  assert.notEqual(checkTagGuard([{ revisionName: 'serving', percent: 100, tag: 'gha-123-1' }], '').status, 0);
  assert.notEqual(checkTagGuard([{ revisionName: 'serving', percent: 100, tag: 'gha-123-1' }, { revisionName: 'other', percent: 0, tag: 'legacy' }], 'gha-123-1').status, 0);
  const prepromotionFilter = workflow.match(/jq -e --arg rollback "\$CURRENT_REVISION" --arg old_tag "\$EXPECTED_SERVING_TAG" \\\n\s*--arg candidate "\$CANDIDATE_REVISION" --arg candidate_tag "\$CANDIDATE_TAG" '([\s\S]*?)' \/tmp\/mcp-service-prepromote\.json/);
  assert.ok(prepromotionFilter);
  const checkPrepromotion = (traffic, oldTag = '') => spawnSync('jq', ['-e', '--arg', 'rollback', 'serving', '--arg', 'old_tag', oldTag, '--arg', 'candidate', 'candidate', '--arg', 'candidate_tag', 'smoke', prepromotionFilter[1]], {
    input: JSON.stringify({ status: { traffic } }),
    encoding: 'utf8'
  });
  assert.equal(checkPrepromotion([
    { revisionName: 'serving', percent: 100, tag: 'gha-123-1' },
    { revisionName: 'candidate', percent: 0, tag: 'smoke' }
  ], 'gha-123-1').status, 0);
  assert.notEqual(checkPrepromotion([
    { revisionName: 'other', percent: 0, tag: 'gha-123-1' },
    { revisionName: 'candidate', percent: 0, tag: 'smoke' }
  ], 'gha-123-1').status, 0);
  assert.notEqual(checkPrepromotion([
    { revisionName: 'serving', percent: 100, tag: 'gha-123-1' },
    { revisionName: 'candidate', percent: 0, tag: 'smoke' },
    { revisionName: 'other', percent: 0, tag: 'legacy' }
  ], 'gha-123-1').status, 0);
  assert.doesNotMatch(workflow, /--update-env-vars/);
  assert.doesNotMatch(workflow, /--env-vars-file/);
  assert.match(workflow, /gcloud run revisions describe "\$CANDIDATE_REVISION"/);
  assert.match(workflow, /cmp -s "\$DIAG_DIR\/secret-bindings-before\.json" "\$DIAG_DIR\/secret-bindings-after\.json"/);
  assert.ok(workflow.indexOf('name: Smoke test isolated MCP candidate') < workflow.indexOf('name: Promote verified MCP revision'));
  assert.match(workflow, /CANDIDATE_URL=\$\(gcloud run services describe[\s\S]*?\.revisionName == \$revision and \.tag == \$tag/);
  assert.match(workflow, /node scripts\/verify_mcp_candidate\.mjs "\$\{CANDIDATE_URL\}\/mcp"/);
  assert.match(workflow, /gcloud run services update-traffic "\$SERVICE_NAME"[\s\S]*?--to-revisions "\$\{CANDIDATE_REVISION\}=100"/);
  assert.match(workflow, /\[\.status\.traffic\[\]\? \| select\(\.revisionName != \$revision\)\] as \$old/);
  const promotionFilter = workflow.match(/jq -e --arg revision "\$CANDIDATE_REVISION" \\\n\s*--arg rollback "\$\{\{ steps\.current\.outputs\.rollback_revision \}\}" \\\n\s*--arg old_tag "\$EXPECTED_SERVING_TAG" '([\s\S]*?)' \/tmp\/mcp-service-promoted\.json/);
  assert.ok(promotionFilter);
  const checkPromotion = (traffic, oldTag = '') => spawnSync('jq', ['-e', '--arg', 'revision', 'candidate', '--arg', 'rollback', 'serving', '--arg', 'old_tag', oldTag, promotionFilter[1]], {
    input: JSON.stringify({ status: { traffic } }),
    encoding: 'utf8'
  });
  assert.equal(checkPromotion([{ revisionName: 'candidate', percent: 100, tag: 'smoke' }]).status, 0);
  assert.equal(checkPromotion([
    { revisionName: 'candidate', percent: 100, tag: 'smoke' },
    { revisionName: 'serving', percent: 0, tag: 'gha-123-1' }
  ], 'gha-123-1').status, 0);
  assert.notEqual(checkPromotion([
    { revisionName: 'candidate', percent: 100, tag: 'smoke' },
    { revisionName: 'legacy', percent: 0 }
  ]).status, 0);
  assert.notEqual(checkPromotion([
    { revisionName: 'candidate', percent: 100, tag: 'smoke' },
    { revisionName: 'other', percent: 0, tag: 'gha-123-1' }
  ], 'gha-123-1').status, 0);
  assert.match(workflow, /--remove-tags "\$EXPECTED_SERVING_TAG"/);
  assert.match(workflow, /name: Verify canonical MCP release\n\s*id: canonical\n\s*if: steps\.promote\.outcome == 'success'/);
  const canonicalStep = workflow.split('name: Verify canonical MCP release')[1].split('name: Restore captured traffic')[0];
  assert.match(canonicalStep, /else\n\s*node scripts\/verify_mcp_candidate\.mjs "\$\{SERVICE_URL\}\/mcp"\n\s*fi/);
  assert.match(workflow, /name: Remove this release's temporary smoke tag\n\s*if: always\(\) && steps\.deploy\.outputs\.candidate_revision != ''/);
  assert.match(workflow, /--remove-tags "\$CANDIDATE_TAG"/);
  assert.ok(workflow.indexOf('name: Verify canonical MCP release') < workflow.indexOf('name: Restore captured traffic after failed promotion or parity'));
  assert.ok(workflow.indexOf('name: Restore captured traffic after failed promotion or parity') < workflow.indexOf("name: Remove this release's temporary smoke tag"));
  assert.doesNotMatch(workflow, /name: Health check MCP proxy/);
});

test('MCP candidate verification fails closed on SWPC transport and contract errors', async () => {
  const calls = [];
  const success = async (_endpoint, name, args) => {
    calls.push([name, args]);
    if (name === 'raw.fetch') {
      return { ok: true, data: { fallbackUsed: false, data: [{ time_tag: '2026-08-12 00:00:00.000', proton_speed: null }] } };
    }
    if (name === 'signals.list') {
      return { ok: true, data: { fallbackUsed: false, items: [{ title: 'Solar wind observation' }] } };
    }
    return { ok: true, data: { sources: [{ id: 'swpc-json' }] } };
  };
  assert.deepEqual(
    await verifyMcpCandidate('https://candidate.example/mcp', { callTool: success }),
    { rawRows: 1, signals: 1 }
  );
  assert.deepEqual(calls.map(([name]) => name), ['catalog.sources', 'raw.fetch', 'signals.list']);

  await assert.rejects(
    verifyMcpCandidate('https://candidate.example/mcp', {
      callTool: async (_endpoint, name) => name === 'raw.fetch'
        ? { ok: false, error: 'invalid_response' }
        : { ok: true, data: {} }
    }),
    /raw\.fetch failed: invalid_response/
  );
  await assert.rejects(
    verifyMcpCandidate('https://candidate.example/mcp', {
      callTool: async (_endpoint, name) => name === 'signals.list'
        ? { ok: true, data: { fallbackUsed: true, items: [] } }
        : (name === 'raw.fetch'
            ? { ok: true, data: { fallbackUsed: false, data: [{}] } }
            : { ok: true, data: {} })
    }),
    /signals\.list did not return non-fallback SWPC signals/
  );
});

test('Cloud Run rollback selection uses the sole fully serving revision', () => {
  const filter = path.join(process.cwd(), 'scripts', 'cloud-run-serving-revision.jq');
  const selectServingRevision = (service) => spawnSync('jq', ['-e', '-r', '-f', filter], {
    input: JSON.stringify(service),
    encoding: 'utf8'
  });
  const service = {
    status: {
      latestReadyRevisionName: 'situation-room-mcp-rejected-candidate',
      traffic: [
        { revisionName: 'situation-room-mcp-serving', percent: 100 },
        { revisionName: 'situation-room-mcp-rejected-candidate', percent: 0, tag: 'candidate' }
      ]
    }
  };
  const selected = selectServingRevision(service);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout.trim(), 'situation-room-mcp-serving');

  const split = structuredClone(service);
  split.status.traffic = [
    { revisionName: 'situation-room-mcp-a', percent: 50 },
    { revisionName: 'situation-room-mcp-b', percent: 50 }
  ];
  assert.notEqual(selectServingRevision(split).status, 0);
});

test('Cloud Run secret schema canonicalizer detects complete contract drift', () => {
  const filter = path.join(process.cwd(), 'scripts', 'cloud-run-secret-schema.jq');
  const canonicalize = (revision) => {
    const child = spawnSync('jq', ['-S', '-c', '-f', filter], {
      input: JSON.stringify(revision),
      encoding: 'utf8'
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  };
  const revision = {
    metadata: {
      annotations: {
        'run.googleapis.com/secrets': 'token-a:projects/example/secrets/token-a,token-b:projects/example/secrets/token-b'
      }
    },
    spec: {
      containers: [
        {
          name: 'app',
          env: [
            { name: 'PLAIN', value: 'unchanged' },
            { name: 'TOKEN_B', valueFrom: { secretKeyRef: { name: 'token-b', key: '2' } } },
            { name: 'TOKEN_A', valueFrom: { secretKeyRef: { name: 'token-a', key: 'latest', optional: true } } }
          ]
        },
        {
          name: 'sidecar',
          env: [{ name: 'TOKEN_C', valueFrom: { secretKeyRef: { name: 'token-c', key: '4' } } }]
        }
      ],
      volumes: [
        { name: 'scratch', emptyDir: {} },
        { name: 'certs', secret: { secretName: 'tls-certs', items: [{ key: '5', path: 'tls.pem' }] } }
      ]
    }
  };
  const reordered = structuredClone(revision);
  reordered.spec.containers[0].env.reverse();
  reordered.spec.volumes.reverse();
  assert.equal(canonicalize(reordered), canonicalize(revision));

  const changedEnvContract = structuredClone(revision);
  changedEnvContract.spec.containers[0].env[2].valueFrom.secretKeyRef.optional = false;
  assert.notEqual(canonicalize(changedEnvContract), canonicalize(revision));

  const changedVolumeContract = structuredClone(revision);
  changedVolumeContract.spec.volumes[1].secret.items[0].key = '6';
  assert.notEqual(canonicalize(changedVolumeContract), canonicalize(revision));

  const changedAliasContract = structuredClone(revision);
  changedAliasContract.metadata.annotations['run.googleapis.com/secrets'] =
    'token-a:projects/example/secrets/other-token,token-b:projects/example/secrets/token-b';
  assert.notEqual(canonicalize(changedAliasContract), canonicalize(revision));
});

test('acled proxy deploy workflow preserves deployed secret bindings unless manually opted in', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-acled-proxy.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:\n\s*inputs:\n\s*sync_secret_versions:\n\s*description:[^\n]+\n\s*required: false\n\s*default: false\n\s*type: boolean/);
  assert.match(workflow, /name: Ensure ACLED secrets\n\s*if: github\.event_name == 'workflow_dispatch' && inputs\.sync_secret_versions\n\s*env:/);
  assert.match(workflow, /SYNC_SECRET_VERSIONS: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.sync_secret_versions \}\}/);
  assert.doesNotMatch(workflow, /--set-secrets|--clear-secrets|--remove-secrets/);
  const deployStep = workflow.split('      - name: Deploy ACLED proxy service\n')[1];
  assert.ok(deployStep);
  assert.doesNotMatch(deployStep, /secrets\.ACLED_|gcloud secrets/);
  const setup = deployStep.match(/          SECRET_ARGS=\(\)\n[\s\S]*?          fi\n/)?.[0];
  const command = deployStep.match(/          gcloud run deploy "\$SERVICE_NAME" \\\n[\s\S]*?--env-vars-file \/tmp\/sr-acled-env\.yaml/)?.[0];
  assert.ok(setup && command);
  const runFixture = (sync) => {
    const result = spawnSync('bash', ['-c', `${setup}\ngcloud() { printf '%s\\n' "$@"; }\n${command}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, SERVICE_NAME: 'fixture-acled', REGION: 'fixture-region', SYNC_SECRET_VERSIONS: sync }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  const ordinary = ['run', 'deploy', 'fixture-acled', '--region', 'fixture-region', '--source', 'gcp/acled-proxy', '--allow-unauthenticated', '--env-vars-file', '/tmp/sr-acled-env.yaml'];
  assert.deepEqual(runFixture(''), ordinary);
  assert.deepEqual(runFixture('false'), ordinary);
  assert.deepEqual(runFixture('true'), [...ordinary.slice(0, 8), '--update-secrets', 'ACLED_NAME=acled-name:latest,ACLED_PASS=acled-pass:latest', ...ordinary.slice(8)]);
});

test('proxy deploy workflows preserve an unchanged Secret Manager version', () => {
  const workflows = [
    'deploy-acled-proxy.yml',
    'deploy-feed-proxy.yml',
    'deploy-mcp-proxy.yml',
    'deploy-opensky-proxy.yml'
  ];

  for (const workflowName of workflows) {
    const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', workflowName), 'utf8');
    assert.match(
      workflow,
      /gcloud secrets versions access latest --secret .* --project "\$PROJECT_ID" 2>\/dev\/null \| cmp -s - <\(printf '%s'/,
      workflowName
    );
    assert.match(workflow, /Secret .* unchanged; preserving latest version\./, workflowName);
    assert.match(workflow, /printf '%s' .* \| gcloud secrets versions add .* --data-file=-/, workflowName);
    assert.doesNotMatch(workflow, /echo -n .* \| gcloud secrets versions add/, workflowName);
  }
  const openai = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-openai-proxy.yml'), 'utf8');
  assert.match(openai, /gcloud secrets describe openai-api-key --project "\$PROJECT_ID"/);
  assert.match(openai, /gcloud secrets versions describe latest --secret openai-api-key --project "\$PROJECT_ID"/);
  assert.match(openai, /--set-secrets OPENAI_API_KEY=openai-api-key:latest/);
  assert.doesNotMatch(openai, /gcloud secrets (?:create|versions (?:access|add|enable|disable|destroy))/);
  assert.doesNotMatch(openai, /secrets\.OPEN_AI|cmp -s/);
});

test('pages deploy workflow validates required static build secrets', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'deploy-pages.yml'), 'utf8');
  assert.match(workflow, /Missing required secret: OPENSTATES/);
  assert.doesNotMatch(workflow, /secrets\.EIA/);
});

test('monitor serialization redacts nested credential fields without changing feed health', () => {
  const feed = { id: 'energy-eia', format: 'json' };
  const summary = summarizeProxyPayload(feed, {
    httpStatus: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      request: { params: { api_key: 'fixture-secret', frequency: 'daily' } },
      response: { data: [{ period: '2026-08-29', value: 64.2 }] }
    })
  });

  assert.equal(summary.httpStatus, 200);
  assert.equal(summary.error, null);
  assert.equal(summary.rawItemCount, 1);
  assert.equal(summary.parsedBody.request.params.api_key, 'REDACTED');
  assert.equal(summary.parsedBody.request.params.frequency, 'daily');
  assert.doesNotMatch(JSON.stringify(summary), /fixture-secret/);
  assert.equal(redactCredentialFields({ clientSecret: 'fixture-secret' }).clientSecret, 'REDACTED');
});

test('scheduled monitor workflow serializes runs and restores durable baseline state', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'monitor-data-streams.yml'), 'utf8');
  assert.match(workflow, /concurrency:\s*\n\s+group: monitor-data-streams\s*\n\s+cancel-in-progress: false/);
  assert.match(workflow, /SR_MONITOR_BASELINE_DIR:\s*\$\{\{\s*github\.workspace\s*\}\}\/\.monitor-state/);
  assert.match(workflow, /uses: actions\/cache\/restore@v5/);
  assert.match(workflow, /uses: actions\/cache\/save@v5/);
  assert.doesNotMatch(workflow, /uses: actions\/cache@v5/);
  assert.match(workflow, /path: \.monitor-state/);
  assert.match(workflow, /key: data-monitor-baseline-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/);
  assert.match(workflow, /restore-keys:\s*\|\s*\n\s+data-monitor-baseline-\$\{\{\s*runner\.os\s*\}\}-/);
  assert.match(workflow, /Save durable monitor baseline\s*\n\s+if: success\(\) && github\.event_name == 'schedule' && github\.run_attempt == 1\s*\n\s+uses: actions\/cache\/save@v5/);
  assert.match(workflow, /Upload monitor artifacts\s*\n\s+if: success\(\)/);
  assert.match(workflow, /analysis\/monitor\/latest-commit\.json/);
  assert.match(workflow, /name: data-monitor-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/);
});

test('doc alerts apply per-feed known upstream quirks', () => {
  const runSource = fs.readFileSync(path.join(process.cwd(), 'analysis', 'monitor', 'lib', 'run.mjs'), 'utf8');
  assert.match(runSource, /applyKnownUpstreamQuirks\(createAlert\(/);
  assert.match(runSource, /const docAlerts = buildDocAlerts\(comparedDocResults, entriesById\)/);
  assert.match(runSource, /base: baselineScope\.base/);
  assert.match(runSource, /publicationJournalPath,/);
  assert.match(runSource, /previousBaselineSnapshot/);
  assert.match(runSource, /recoverMonitorPublicationJournalUnderLock/);
  assert.match(runSource, /recoverMonitorPublications\(\{ baselineDir: cli\.baselineDir \}\)/);
  assert.match(runSource, /monitorPublicationLockPath\(cli\.baselineDir\)/);
  assert.match(runSource, /monitorPublicationHeadPath\(cli\.baselineDir\)/);
  assert.match(runSource, /writeJson\(stageArtifacts\.latestJson\.stagedPath/);
});

test('document helpers normalize content, extract dates, and classify contract changes', () => {
  const html = fixture('docs-contract.html');
  const normalized = normalizeDocText(html, 'text/html');
  assert.match(normalized, /Breaking schema change/i);
  const dated = extractDatedEntries(html);
  assert.equal(dated[0].date, 'April 1, 2026');
  const classification = classifyDocChange({
    previous: { hash: 'old' },
    current: { hash: 'new', normalizedText: normalized },
    surfaceType: 'changelog',
    tier: 'core'
  });
  assert.equal(classification.regressionClass, 'docs-contract-change');
  assert.equal(classification.severity, 'critical');
});

test('document surfaces dedupe shared URLs across feeds', () => {
  const surfaces = collectDocumentSurfaces([
    { id: 'congress-api', tier: 'core', docsUrl: 'https://api.congress.gov/', changelogUrl: null, statusUrl: null, supportUrl: null },
    { id: 'congress-reports', tier: 'core', docsUrl: 'https://api.congress.gov/', changelogUrl: null, statusUrl: null, supportUrl: null }
  ]);
  assert.equal(surfaces.length, 1);
  assert.deepEqual(surfaces[0].feedIds.sort(), ['congress-api', 'congress-reports']);
  assert.equal(surfaces[0].representativeFeedId, 'congress-api');
});

test('freshness alert continuity retains current age through staleness, recovery and recurrence', (t) => {
  const now = Date.parse('2026-10-31T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const context = {
    entry: { id: 'fixture-feed', tier: 'core', freshnessWindowMinutes: 60 },
    proxySummary: { error: null },
    rawSummary: { error: null },
    signalSummary: { newestTimestamp: now - 120 * 60000 }
  };
  const first = evaluateInvariant('freshness', context);
  t.mock.timers.setTime(now + 30 * 60000);
  const current = evaluateInvariant('freshness', context);
  assert.equal(first.message, 'Latest data is 120 minutes old.');
  assert.equal(current.message, 'Latest data is 150 minutes old.');
  assert.equal(current.severity, 'warning');
  assert.equal(current.dedupeKey, first.dedupeKey);
  const deltas = diffAlerts([current], [first]);
  assert.deepEqual(deltas, { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [current] });
  const markdown = buildMarkdownReport({ mode: 'full', alerts: [current], deltas, summary: { warning: 1 } });
  assert.match(markdown, /Changes: new 0, resolved 0, ongoing 1/);
  assert.match(markdown, /\[warning\] fixture-feed: Latest data is 150 minutes old\./);
  assert.doesNotMatch(markdown, /120 minutes|## New Alerts|No actionable changes detected/);

  context.signalSummary.newestTimestamp = Date.now();
  assert.equal(evaluateInvariant('freshness', context), null);
  assert.deepEqual(diffAlerts([], [current]), { newAlerts: [], resolvedAlerts: [current], ongoingAlerts: [] });
  t.mock.timers.setTime(Date.now() + 61 * 60000);
  const recurrent = evaluateInvariant('freshness', context);
  assert.deepEqual(diffAlerts([recurrent], []), { newAlerts: [recurrent], resolvedAlerts: [], ongoingAlerts: [] });
});

test('ongoing freshness Markdown caps display at ten without truncating alert data or counts', () => {
  const previous = Array.from({ length: 13 }, (_, index) => createAlert({
    feedId: `fixture-feed-${index + 1}`,
    regressionClass: 'freshness-window-exceeded',
    severity: 'warning',
    message: `Latest data is ${120 + index} minutes old.`,
    metadata: { identity: 'freshness' }
  }));
  const alerts = previous.map((alert, index) => createAlert({
    ...alert, message: `Latest data is ${240 + index} minutes old.`
  }));
  const deltas = diffAlerts(alerts, previous);
  const report = { mode: 'full', alerts, deltas, summary: { warning: 13 } };
  const before = JSON.stringify(report);
  const markdown = buildMarkdownReport(report);
  const section = markdown.split('## Ongoing Freshness Alerts\n')[1].split('\n## ')[0];
  const rows = section.split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(rows, alerts.slice(0, 10).map((alert) => `- [${alert.severity}] ${alert.feedId}: ${alert.message}`));
  for (const alert of alerts.slice(10)) {
    assert.ok(!section.includes(`${alert.feedId}:`));
    assert.ok(!section.includes(alert.message));
  }
  assert.match(markdown, /Changes: new 0, resolved 0, ongoing 13/);
  assert.equal(JSON.stringify(report), before, 'rendering must preserve complete JSON data');
  assert.equal(report.alerts.length, 13);
  assert.equal(deltas.ongoingAlerts.length, 13);
  for (const [index, alert] of alerts.entries()) {
    assert.strictEqual(deltas.ongoingAlerts[index], alert);
    assert.equal(alert.dedupeKey, previous[index].dedupeKey);
  }
  assert.deepEqual(diffAlerts([], alerts), { newAlerts: [], resolvedAlerts: alerts, ongoingAlerts: [] });
});

test('freshness alert continuity compares persisted age-based keys without mutating historical evidence', () => {
  const original = createAlert({ feedId: 'arxiv-ai', regressionClass: 'freshness-window-exceeded', severity: 'info',
    message: 'Latest data is 1187 minutes old.', metadata: { identity: 'freshness' } });
  const legacy = { ...original, dedupeKey: `${original.feedId}:${original.regressionClass}:${hashContent(JSON.stringify({
    regressionClass: original.regressionClass, message: original.message, identity: 'freshness'
  })).slice(0, 12)}` };
  const previous = JSON.parse(JSON.stringify(buildMonitorBaseline({ mode: 'full', alerts: [legacy], docResults: [] }))).alerts;
  const before = JSON.stringify(previous);
  const current = createAlert({ ...original, message: 'Latest data is 2627 minutes old.' });
  assert.notEqual(current.dedupeKey, legacy.dedupeKey);
  assert.deepEqual(diffAlerts([current], previous), { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [current] });
  assert.equal(JSON.stringify(previous), before);
  assert.deepEqual(diffAlerts([], previous).resolvedAlerts, previous);

  const quirk = { id: 'stale-note', regressionClass: 'freshness-window-exceeded', severity: 'info',
    suppressNew: true, note: 'Known cadence.' };
  const decorated = applyKnownUpstreamQuirks(current, [quirk]);
  assert.deepEqual(diffAlerts([decorated], [applyKnownUpstreamQuirks(legacy, [quirk])]), {
    newAlerts: [], resolvedAlerts: [], ongoingAlerts: [decorated]
  });
  assert.deepEqual(diffAlerts([decorated], []).newAlerts, [decorated], 'suppressNew must not hide a genuinely new stale condition');
  assert.equal(decorated.knownQuirkId, 'stale-note');
  assert.match(decorated.message, /2627 minutes old\. Known cadence\./);
});

test('freshness alert continuity preserves distinct feed and metadata identities and mixed real transitions', () => {
  const stale = (feedId, message, metadata = { identity: 'freshness' }) => createAlert({
    feedId, regressionClass: 'freshness-window-exceeded', severity: 'info', message, metadata
  });
  const ongoing = stale('continuing', 'Latest data is 2627 minutes old.');
  const newlyStale = stale('newly-stale', 'Latest data is 90 minutes old.');
  const recovered = stale('recovered', 'Latest data is 100 minutes old.');
  assert.deepEqual(diffAlerts([ongoing, newlyStale], [stale('continuing', 'Latest data is 1187 minutes old.'), recovered]), {
    newAlerts: [newlyStale], resolvedAlerts: [recovered], ongoingAlerts: [ongoing]
  });
  for (const metadata of [{ identity: 'freshness' }, { url: 'https://fixture.invalid/a' }, { surfaceKey: 'surface-a' }, {}]) {
    const first = stale('feed-a', 'Latest data is 1187 minutes old.', metadata);
    const current = stale('feed-a', 'Latest data is 586 minutes old.', metadata);
    assert.equal(current.dedupeKey, first.dedupeKey, 'age may decrease while still stale');
    for (const changed of [stale('feed-b', current.message, metadata), stale('feed-a', current.message,
      metadata.identity ? { identity: 'other' } : metadata.url ? { url: 'https://fixture.invalid/b' }
        : metadata.surfaceKey ? { surfaceKey: 'surface-b' } : { identity: 'freshness' })]) {
      assert.notEqual(changed.dedupeKey, first.dedupeKey);
      assert.deepEqual(diffAlerts([changed], [first]), { newAlerts: [changed], resolvedAlerts: [first], ongoingAlerts: [] });
    }
  }
});

test('freshness alert continuity leaves other message identities and documentation hashes unchanged', () => {
  for (const regressionClass of ['feed-fetch-failed', 'docs-fetch-failed', 'docs-contract-change', 'observation-freshness-unknown']) {
    for (const docsHash of [null, 'known-doc-hash']) {
      const first = createAlert({ feedId: 'fixture-feed', regressionClass, severity: 'warning', message: 'HTTP 403',
        docsHash, metadata: { url: 'https://fixture.invalid/docs' } });
      assert.equal(first.dedupeKey, `fixture-feed:${regressionClass}:${docsHash || hashContent(JSON.stringify({
        regressionClass, message: first.message, identity: first.metadata.url
      })).slice(0, 12)}`);
      const current = createAlert({ ...first, message: 'timeout' });
      const changed = createAlert({ ...current, docsHash: docsHash ? 'changed-doc-hash' : null });
      assert.deepEqual(diffAlerts([changed], [first]), docsHash
        ? { newAlerts: [changed], resolvedAlerts: [first], ongoingAlerts: [] }
        : { newAlerts: [current], resolvedAlerts: [first], ongoingAlerts: [] });
    }
  }
  const hashed = createAlert({ feedId: 'fixture-feed', regressionClass: 'freshness-window-exceeded', severity: 'info',
    message: 'Latest data is 120 minutes old.', docsHash: 'explicit-hash' });
  const changedHash = createAlert({ ...hashed, docsHash: 'changed-hash' });
  assert.deepEqual(diffAlerts([changedHash], [hashed]), { newAlerts: [changedHash], resolvedAlerts: [hashed], ongoingAlerts: [] });
});

test('known quirks downgrade alerts and alert diffs suppress repeated known issues', () => {
  const alert = createAlert({
    feedId: 'congress-reports',
    regressionClass: 'committee-report-sort-health',
    severity: 'critical',
    message: 'Committee report asc/desc top citations are identical.'
  });
  const downgraded = applyKnownUpstreamQuirks(alert, [{
    id: 'committee-report-sort-degraded',
    regressionClass: 'committee-report-sort-health',
    severity: 'warning',
    suppressNew: true,
    note: 'Known upstream issue.'
  }]);
  assert.equal(downgraded.severity, 'warning');
  const deduped = dedupeAlerts([downgraded, downgraded]);
  assert.equal(deduped.length, 1);
  const deltas = diffAlerts(deduped, [downgraded]);
  assert.equal(deltas.newAlerts.length, 0);
});

test('static snapshot stale severity is bounded by the configured static lag window', () => {
  const entry = {
    id: 'usgs-quakes-hour',
    freshnessWindowMinutes: 60,
    staticSnapshotLagWindowMinutes: 180
  };
  const liveSummary = { newestTimestamp: Date.parse('2026-05-16T13:00:00Z'), rawItemCount: 5 };
  const normalLagSummary = { newestTimestamp: Date.parse('2026-05-16T11:45:00Z'), rawItemCount: 4 };
  const stalledSummary = { newestTimestamp: Date.parse('2026-05-16T09:30:00Z'), rawItemCount: 4 };

  const normalLagAlert = compareStaticSnapshot(entry, liveSummary, normalLagSummary);
  assert.equal(normalLagAlert.regressionClass, 'static-snapshot-stale');
  assert.equal(normalLagAlert.severity, 'info');
  assert.equal(normalLagAlert.metadata.staticSnapshotLagWindowMinutes, 180);

  const stalledAlert = compareStaticSnapshot(entry, liveSummary, stalledSummary);
  assert.equal(stalledAlert.regressionClass, 'static-snapshot-stale');
  assert.equal(stalledAlert.severity, 'warning');
});

test('Google News static snapshot lag uses the resolved monitoring override', () => {
  const feeds = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feeds.json'), 'utf8'));
  const monitoring = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed-monitoring.json'), 'utf8'));
  const feed = feeds.feeds.find((entry) => entry.id === 'google-news-us');
  const entry = resolveMonitoringEntry(feed, monitoring['google-news-us'], { defaultRefreshMinutes: feeds.defaultRefreshMinutes });
  const liveSummary = { newestTimestamp: Date.parse('2026-05-27T13:00:00Z'), rawItemCount: 5 };
  const expectedLagSummary = { newestTimestamp: Date.parse('2026-05-27T09:30:00Z'), rawItemCount: 5 };
  const staleSummary = { newestTimestamp: Date.parse('2026-05-27T08:00:00Z'), rawItemCount: 5 };

  assert.equal(entry.staticSnapshotLagWindowMinutes, 240);

  const expectedLagAlert = compareStaticSnapshot(entry, liveSummary, expectedLagSummary);
  assert.equal(expectedLagAlert.regressionClass, 'static-snapshot-stale');
  assert.equal(expectedLagAlert.severity, 'info');
  assert.equal(expectedLagAlert.metadata.staticSnapshotLagWindowMinutes, 240);

  const staleAlert = compareStaticSnapshot(entry, liveSummary, staleSummary);
  assert.equal(staleAlert.regressionClass, 'static-snapshot-stale');
  assert.equal(staleAlert.severity, 'warning');
});

test('monitoring config quirks downgrade recent Google News and Congress doc noise', () => {
  const monitoring = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed-monitoring.json'), 'utf8'));

  const googleNewsAlert = createAlert({
    feedId: 'google-news-us',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Published live-cache snapshot satisfied the request.'
  });
  const downgradedGoogleNewsAlert = applyKnownUpstreamQuirks(
    googleNewsAlert,
    monitoring['google-news-us'].knownUpstreamQuirks
  );
  assert.equal(downgradedGoogleNewsAlert.severity, 'info');
  assert.equal(downgradedGoogleNewsAlert.suppressNew, true);
  assert.match(downgradedGoogleNewsAlert.message, /live-cache snapshot/i);

  const congressDocsAlert = createAlert({
    feedId: 'congress-api',
    regressionClass: 'docs-fetch-failed',
    severity: 'warning',
    message: 'Failed to fetch Congress API support page.'
  });
  const downgradedCongressDocsAlert = applyKnownUpstreamQuirks(
    congressDocsAlert,
    monitoring['congress-api'].knownUpstreamQuirks
  );
  assert.equal(downgradedCongressDocsAlert.severity, 'info');
  assert.equal(downgradedCongressDocsAlert.suppressNew, true);
  assert.match(downgradedCongressDocsAlert.message, /informational unless the primary api\.congress\.gov docs surface also regresses/i);

  const energyEiaSupportAlert = createAlert({
    feedId: 'energy-eia',
    regressionClass: 'support-surface-updated',
    severity: 'warning',
    message: 'Official support surface changed.'
  });
  const downgradedEnergyEiaSupportAlert = applyKnownUpstreamQuirks(
    energyEiaSupportAlert,
    monitoring['energy-eia'].knownUpstreamQuirks
  );
  assert.equal(downgradedEnergyEiaSupportAlert.severity, 'info');
  assert.equal(downgradedEnergyEiaSupportAlert.suppressNew, true);
  assert.equal(downgradedEnergyEiaSupportAlert.knownQuirkId, 'energy-eia-support-surface-volatility');

  const treasuryDebtStaleAlert = createAlert({
    feedId: 'treasury-debt',
    regressionClass: 'feed-stale',
    severity: 'warning',
    message: 'Feed proxy returned stale data.'
  });
  const downgradedTreasuryDebtStaleAlert = applyKnownUpstreamQuirks(
    treasuryDebtStaleAlert,
    monitoring['treasury-debt'].knownUpstreamQuirks
  );
  assert.equal(downgradedTreasuryDebtStaleAlert.severity, 'info');
  assert.equal(downgradedTreasuryDebtStaleAlert.suppressNew, true);
  assert.equal(downgradedTreasuryDebtStaleAlert.knownQuirkId, 'treasury-debt-feed-stale-transient');

  const treasuryDebtFallbackAlert = createAlert({
    feedId: 'treasury-debt',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedTreasuryDebtFallbackAlert = applyKnownUpstreamQuirks(
    treasuryDebtFallbackAlert,
    monitoring['treasury-debt'].knownUpstreamQuirks
  );
  assert.equal(downgradedTreasuryDebtFallbackAlert.severity, 'info');
  assert.equal(downgradedTreasuryDebtFallbackAlert.suppressNew, true);
  assert.equal(downgradedTreasuryDebtFallbackAlert.knownQuirkId, 'treasury-debt-fallback-engaged-transient');

  const openSkyFetchAlert = createAlert({
    feedId: 'transport-opensky',
    regressionClass: 'feed-fetch-failed',
    severity: 'warning',
    message: 'HTTP 502'
  });
  const downgradedOpenSkyFetchAlert = applyKnownUpstreamQuirks(
    openSkyFetchAlert,
    monitoring['transport-opensky'].knownUpstreamQuirks
  );
  assert.equal(downgradedOpenSkyFetchAlert.severity, 'info');
  assert.equal(downgradedOpenSkyFetchAlert.suppressNew, true);
  assert.equal(downgradedOpenSkyFetchAlert.knownQuirkId, 'opensky-feed-http502-transient');
  const openSkyFallbackAlert = createAlert({
    feedId: 'transport-opensky',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedOpenSkyFallbackAlert = applyKnownUpstreamQuirks(
    openSkyFallbackAlert,
    monitoring['transport-opensky'].knownUpstreamQuirks
  );
  assert.equal(downgradedOpenSkyFallbackAlert.severity, 'info');
  assert.equal(downgradedOpenSkyFallbackAlert.suppressNew, true);
  assert.equal(downgradedOpenSkyFallbackAlert.knownQuirkId, 'opensky-fallback-engaged-transient');

  const gdeltFallbackAlert = createAlert({
    feedId: 'gdelt-doc',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedGdeltFallbackAlert = applyKnownUpstreamQuirks(
    gdeltFallbackAlert,
    monitoring['gdelt-doc'].knownUpstreamQuirks
  );
  assert.equal(downgradedGdeltFallbackAlert.severity, 'info');
  assert.equal(downgradedGdeltFallbackAlert.suppressNew, true);
  assert.equal(downgradedGdeltFallbackAlert.knownQuirkId, 'gdelt-fallback-engaged-transient');

  const googleNewsSearchStaleAlert = createAlert({
    feedId: 'google-news-search',
    regressionClass: 'feed-stale',
    severity: 'warning',
    message: 'Feed proxy returned stale data.'
  });
  const downgradedGoogleNewsSearchStaleAlert = applyKnownUpstreamQuirks(
    googleNewsSearchStaleAlert,
    monitoring['google-news-search'].knownUpstreamQuirks
  );
  assert.equal(downgradedGoogleNewsSearchStaleAlert.severity, 'info');
  assert.equal(downgradedGoogleNewsSearchStaleAlert.suppressNew, true);
  assert.equal(downgradedGoogleNewsSearchStaleAlert.knownQuirkId, 'google-news-search-feed-stale-transient');

  const googleNewsUsStaleAlert = createAlert({
    feedId: 'google-news-us',
    regressionClass: 'feed-stale',
    severity: 'warning',
    message: 'Feed proxy returned stale data.'
  });
  const downgradedGoogleNewsUsStaleAlert = applyKnownUpstreamQuirks(
    googleNewsUsStaleAlert,
    monitoring['google-news-us'].knownUpstreamQuirks
  );
  assert.equal(downgradedGoogleNewsUsStaleAlert.severity, 'info');
  assert.equal(downgradedGoogleNewsUsStaleAlert.suppressNew, true);
  assert.equal(downgradedGoogleNewsUsStaleAlert.knownQuirkId, 'google-news-us-feed-stale-transient');

  const arxivAiStaleAlert = createAlert({
    feedId: 'arxiv-ai',
    regressionClass: 'feed-stale',
    severity: 'warning',
    message: 'Feed proxy returned stale data.'
  });
  const downgradedArxivAiStaleAlert = applyKnownUpstreamQuirks(
    arxivAiStaleAlert,
    monitoring['arxiv-ai'].knownUpstreamQuirks
  );
  assert.equal(downgradedArxivAiStaleAlert.severity, 'info');
  assert.equal(downgradedArxivAiStaleAlert.suppressNew, true);
  assert.equal(downgradedArxivAiStaleAlert.knownQuirkId, 'arxiv-ai-feed-stale-transient');

  const arxivAiFallbackAlert = createAlert({
    feedId: 'arxiv-ai',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedArxivAiFallbackAlert = applyKnownUpstreamQuirks(
    arxivAiFallbackAlert,
    monitoring['arxiv-ai'].knownUpstreamQuirks
  );
  assert.equal(downgradedArxivAiFallbackAlert.severity, 'info');
  assert.equal(downgradedArxivAiFallbackAlert.suppressNew, true);
  assert.equal(downgradedArxivAiFallbackAlert.knownQuirkId, 'arxiv-ai-fallback-engaged-transient');

  const arxivAiSignalsAlert = createAlert({
    feedId: 'arxiv-ai',
    regressionClass: 'signal-normalization-failed',
    severity: 'warning',
    message: 'This operation was aborted'
  });
  const downgradedArxivAiSignalsAlert = applyKnownUpstreamQuirks(
    arxivAiSignalsAlert,
    monitoring['arxiv-ai'].knownUpstreamQuirks
  );
  assert.equal(downgradedArxivAiSignalsAlert.severity, 'info');
  assert.equal(downgradedArxivAiSignalsAlert.suppressNew, true);
  assert.equal(downgradedArxivAiSignalsAlert.knownQuirkId, 'arxiv-ai-signals-timeout-transient');

  const energyEiaBrentFallbackAlert = createAlert({
    feedId: 'energy-eia-brent',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedEnergyEiaBrentFallbackAlert = applyKnownUpstreamQuirks(
    energyEiaBrentFallbackAlert,
    monitoring['energy-eia-brent'].knownUpstreamQuirks
  );
  assert.equal(downgradedEnergyEiaBrentFallbackAlert.severity, 'info');
  assert.equal(downgradedEnergyEiaBrentFallbackAlert.suppressNew, true);
  assert.equal(downgradedEnergyEiaBrentFallbackAlert.knownQuirkId, 'energy-eia-brent-fallback-engaged-transient');



  const eonetStaleAlert = createAlert({
    feedId: 'eonet-events',
    regressionClass: 'feed-stale',
    severity: 'warning',
    message: 'Feed proxy returned stale data.'
  });
  const downgradedEonetStaleAlert = applyKnownUpstreamQuirks(
    eonetStaleAlert,
    monitoring['eonet-events'].knownUpstreamQuirks
  );
  assert.equal(downgradedEonetStaleAlert.severity, 'info');
  assert.equal(downgradedEonetStaleAlert.suppressNew, true);
  assert.equal(downgradedEonetStaleAlert.knownQuirkId, 'eonet-events-feed-stale-transient');

  const eonetFallbackAlert = createAlert({
    feedId: 'eonet-events',
    regressionClass: 'fallback-engaged',
    severity: 'warning',
    message: 'Fallback data path was used for this feed.'
  });
  const downgradedEonetFallbackAlert = applyKnownUpstreamQuirks(
    eonetFallbackAlert,
    monitoring['eonet-events'].knownUpstreamQuirks
  );
  assert.equal(downgradedEonetFallbackAlert.severity, 'info');
  assert.equal(downgradedEonetFallbackAlert.suppressNew, true);
  assert.equal(downgradedEonetFallbackAlert.knownQuirkId, 'eonet-events-fallback-engaged-transient');

  assert.equal(monitoring['guardian-world'].freshnessWindowMinutes, 480);
});

test('markdown report shows quirk-adjusted severity for changed official surfaces', () => {
  const markdown = buildMarkdownReport({
    mode: 'full',
    generatedAt: '2026-04-18T15:02:10.844Z',
    summary: { checkedFeeds: 91, totalFeeds: 91, critical: 0, warning: 0, info: 1 },
    deltas: { newAlerts: [], resolvedAlerts: [], ongoingAlerts: [] },
    alerts: [
      {
        feedId: 'nws-alerts',
        regressionClass: 'docs-contract-change',
        severity: 'info',
        message: 'Official docs or changelog includes contract-change keywords. https://www.weather.gov/documentation/services-web-api',
        metadata: {
          surfaceKey: 'changelog:https://www.weather.gov/documentation/services-web-api',
          url: 'https://www.weather.gov/documentation/services-web-api'
        }
      }
    ],
    feedResults: [],
    docResults: [
      {
        key: 'changelog:https://www.weather.gov/documentation/services-web-api',
        changed: true,
        surfaceType: 'changelog',
        url: 'https://www.weather.gov/documentation/services-web-api',
        classification: {
          severity: 'critical'
        }
      },
      {
        key: 'docs:https://www.weather.gov/documentation/services-web-api',
        changed: true,
        surfaceType: 'docs',
        url: 'https://www.weather.gov/documentation/services-web-api',
        classification: {
          severity: 'critical'
        }
      }
    ]
  });

  assert.match(markdown, /changelog https:\/\/www\.weather\.gov\/documentation\/services-web-api \(info\)/);
  assert.match(markdown, /docs https:\/\/www\.weather\.gov\/documentation\/services-web-api \(info\)/);
  assert.doesNotMatch(markdown, /changelog https:\/\/www\.weather\.gov\/documentation\/services-web-api \(critical\)/);
  assert.doesNotMatch(markdown, /docs https:\/\/www\.weather\.gov\/documentation\/services-web-api \(critical\)/);
});

test('RSS fixture is summarized correctly', () => {
  const feed = { id: 'google-news-us', format: 'rss' };
  const summary = summarizeProxyPayload(feed, {
    body: fixture('rss.xml'),
    contentType: 'application/rss+xml',
    httpStatus: 200
  }, {});
  assert.equal(summary.rawItemCount, 2);
  assert.equal(summary.error, null);
  assert.ok(summary.newestTimestamp);
});

test('GovInfo package arrays are summarized as raw items', () => {
  const feed = { id: 'govinfo-api', format: 'json' };
  const summary = summarizeProxyPayload(feed, {
    body: JSON.stringify({
      packages: [
        {
          packageId: 'CMR-1',
          title: 'Mandated report',
          lastModified: '2026-03-16T14:22:40Z'
        }
      ]
    }),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(summary.rawItemCount, 1);
  assert.equal(summary.parseError, null);
  assert.ok(summary.newestTimestamp);
});

test('monitor summaries honor snake_case update timestamps', () => {
  const feed = { id: 'state-legislation', format: 'json' };
  const updatedAt = '2026-04-10T06:13:39.839413+00:00';
  const latestActionDate = '2026-04-01';
  const summary = summarizeProxyPayload(feed, {
    body: JSON.stringify({
      results: [
        {
          title: 'State bill with newer update timestamp',
          updated_at: updatedAt,
          latest_action_date: latestActionDate
        }
      ]
    }),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(summary.newestTimestamp, Date.parse(updatedAt));
});

test('monitor summaries inspect Stooq CSV quote fields', () => {
  const feed = { id: 'stooq-quote', format: 'csv' };
  const summary = summarizeProxyPayload(feed, {
    body: 'Symbol,Date,Time,Open,High,Low,Close,Volume\nAAPL.US,2026-05-13,16:30:22,293.5,297.51,293.5,295.5,6106704\n',
    contentType: 'text/csv; charset=utf-8',
    httpStatus: 200
  }, {});
  assert.equal(summary.rawItemCount, 1);
  assert.equal(summary.parseError, null);
  assert.equal(summary.identifiers[0], 'AAPL.US');
  assert.equal(summary.newestTimestamp, Date.parse('2026-05-13T16:30:22Z'));

  const missingSummary = summarizeProxyPayload(feed, {
    body: 'Symbol,Date,Time,Open,High,Low,Close,Volume\nMONITORING,N/D,N/D,N/D,N/D,N/D,N/D,N/D\n',
    contentType: 'text/csv; charset=utf-8',
    httpStatus: 200
  }, {});
  assert.equal(missingSummary.rawItemCount, 0);
});

test('monitor summaries inspect GeoJSON feature timestamps', () => {
  const feed = { id: 'usgs-quakes-hour', format: 'json' };
  const summary = summarizeProxyPayload(feed, {
    body: JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        id: 'nc75360036',
        properties: {
          title: 'M 1.2 - 7 km NW of The Geysers, CA',
          time: 1778683419930,
          updated: 1778683514046
        },
        geometry: {
          type: 'Point',
          coordinates: [-122.803833007812, 38.8283348083496, 1.8]
        }
      }]
    }),
    contentType: 'application/geo+json',
    httpStatus: 200
  }, {});
  assert.equal(summary.rawItemCount, 1);
  assert.equal(summary.newestTimestamp, 1778683419930);
  assert.equal(summary.identifiers[0], 'nc75360036');
});

test('EIA proxy timeout retains healthy raw proof without a secondary schema critical', async () => {
  const { auditEntry } = await import('../../analysis/monitor/lib/audit.mjs');
  assert.equal(typeof auditEntry, 'function');
  const rawBody = {
    response: {
      data: [{ period: '2099-08-21', series: 'RBRTE', value: 94.2 }]
    }
  };
  await withSlowProxyFixture({
    rawBody,
    signalItems: normalizeJsonSignals(JSON.stringify(rawBody), { id: 'energy-eia-brent', name: 'Brent crude', category: 'energy' })
      .map((item) => ({ ...item, id: createItemId(item), sourceId: 'energy-eia-brent' }))
  }, async ({ baseUrl }) => {
    const result = await auditEntry({
      id: 'energy-eia-brent',
      tier: 'core',
      category: 'energy',
      format: 'json',
      timeoutMs: 1000,
      freshnessWindowMinutes: 20160,
      sampleParams: {},
      invariants: ['feed-fetch', 'signal-normalization', 'freshness', 'eia-response-data', 'non-empty'],
      knownUpstreamQuirks: []
    }, {
      base: baseUrl,
      mcp: `${baseUrl}/mcp`,
      timeoutMs: 20,
      includeStatic: false
    });

    assert.equal(result.proxy.error, 'timeout');
    assert.equal(result.raw.rawItemCount, 1);
    assert.equal(result.signals.count, 1);
    assert.equal(result.status, 'critical');
    assert.deepEqual(result.alerts.map((alert) => alert.regressionClass), ['feed-fetch-failed']);
  });
});

test('FDA proxy timeout obeys the monitor deadline and preserves healthy RSS raw evidence', async () => {
  const { auditEntry } = await import('../../analysis/monitor/lib/audit.mjs');
  assert.equal(typeof auditEntry, 'function');
  const rawBody = [
    '<?xml version="1.0"?>',
    '<rss><channel><title>FDA MedWatch</title><item>',
    '<title>Safety notice</title><pubDate>Fri, 21 Aug 2099 00:00:00 GMT</pubDate>',
    '</item></channel></rss>'
  ].join('');
  await withSlowProxyFixture({
    rawBody,
    signalItems: [{ id: 'fda-notice', title: 'Safety notice', publishedAt: '2099-08-21T00:00:00Z' }]
  }, async ({ baseUrl }) => {
    const result = await auditEntry({
      id: 'fda-medwatch',
      tier: 'standard',
      category: 'health',
      format: 'rss',
      timeoutMs: 1000,
      freshnessWindowMinutes: 4320,
      sampleParams: {},
      invariants: ['feed-fetch', 'signal-normalization', 'freshness', 'rss-structure'],
      knownUpstreamQuirks: []
    }, {
      base: baseUrl,
      mcp: `${baseUrl}/mcp`,
      timeoutMs: 20,
      includeStatic: false
    });

    assert.equal(result.proxy.error, 'timeout');
    assert.equal(result.raw.rawItemCount, 1);
    assert.equal(result.signals.count, 1);
    assert.equal(result.status, 'warning');
    assert.deepEqual(result.alerts.map((alert) => alert.regressionClass), ['feed-fetch-failed']);
  });
});

test('successful malformed proxy payloads remain actionable when raw data is healthy', () => {
  const healthyRaw = summarizeProxyPayload({ id: 'energy-eia-brent', format: 'json' }, {
    body: { response: { data: [{ period: '2099-08-21', value: 94.2 }] } },
    httpStatus: 200
  });
  const malformedEiaProxy = summarizeProxyPayload({ id: 'energy-eia-brent', format: 'json' }, {
    body: { response: {} },
    httpStatus: 200
  });
  const eiaAlert = evaluateInvariant('eia-response-data', {
    entry: { id: 'energy-eia-brent', tier: 'core' },
    proxySummary: malformedEiaProxy,
    rawSummary: healthyRaw,
    signalSummary: { error: null, count: 1, items: [] }
  });
  assert.equal(eiaAlert.regressionClass, 'eia-response-data');
  assert.equal(eiaAlert.severity, 'critical');

  const malformedFdaProxy = summarizeProxyPayload({ id: 'fda-medwatch', format: 'rss' }, {
    body: '<rss><channel><title>FDA MedWatch</title></channel></rss>',
    httpStatus: 200
  });
  const healthyFdaRaw = summarizeProxyPayload({ id: 'fda-medwatch', format: 'rss' }, {
    body: '<rss><channel><item><title>Safety notice</title></item></channel></rss>',
    httpStatus: 200
  });
  const rssAlert = evaluateInvariant('rss-structure', {
    entry: { id: 'fda-medwatch', tier: 'standard' },
    proxySummary: malformedFdaProxy,
    rawSummary: healthyFdaRaw,
    signalSummary: { error: null, count: 1, items: [] }
  });
  assert.equal(rssAlert.regressionClass, 'rss-empty');
  assert.equal(rssAlert.severity, 'info');
});

test('successful empty signals stay actionable when proxy and raw transports fail', () => {
  const alert = evaluateInvariant('non-empty', {
    entry: { id: 'energy-eia-brent', tier: 'core' },
    proxySummary: { error: 'timeout', rawItemCount: 0 },
    rawSummary: { error: 'timeout', rawItemCount: 0 },
    signalSummary: { error: null, count: 0, items: [] }
  });
  assert.equal(alert.regressionClass, 'empty-payload');
  assert.equal(alert.severity, 'warning');

  assert.equal(evaluateInvariant('non-empty', {
    entry: { id: 'energy-eia-brent', tier: 'core' },
    proxySummary: { error: 'timeout', rawItemCount: 0 },
    rawSummary: { error: 'timeout', rawItemCount: 0 },
    signalSummary: { error: 'timeout', count: 0, items: [] }
  }), null);
});

test('deep-core invariants pass on valid fixtures and fail on state mismatch', () => {
  const openaqFeed = { id: 'openaq-api', format: 'json' };
  const openaqEntry = {
    id: 'openaq-api',
    tier: 'core',
    sampleParams: {}
  };
  const openaqSummary = summarizeProxyPayload(openaqFeed, {
    body: fixture('openaq.json'),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant('openaq-meta-results', buildContext(openaqEntry, openaqSummary)), null);

  const eiaFeed = { id: 'energy-eia', format: 'json' };
  const eiaEntry = { id: 'energy-eia', tier: 'core', sampleParams: {} };
  const eiaSummary = summarizeProxyPayload(eiaFeed, {
    body: fixture('eia.json'),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant('eia-response-data', buildContext(eiaEntry, eiaSummary)), null);

  const nwsFeed = { id: 'nws-alerts', format: 'json' };
  const nwsEntry = { id: 'nws-alerts', tier: 'core', sampleParams: {} };
  const nwsSummary = summarizeProxyPayload(nwsFeed, {
    body: fixture('nws.geojson'),
    contentType: 'application/geo+json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant('nws-alert-geometry', buildContext(nwsEntry, nwsSummary)), null);

  const nasaFeed = { id: 'nasa-firms', format: 'json' };
  const nasaEntry = { id: 'nasa-firms', tier: 'core', sampleParams: {} };
  const nasaSummary = summarizeProxyPayload(nasaFeed, {
    body: JSON.stringify({
      items: [
        {
          title: 'Fire detection',
          geo: { lat: 34.1, lon: -118.2 },
          publishedAt: '2026-03-15T12:00:00Z'
        }
      ]
    }),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant('geo-coordinates', buildContext(nasaEntry, nasaSummary, {
    error: null,
    count: 1,
    items: [{ geo: { lat: 34.1, lon: -118.2 }, publishedAt: '2026-03-15T12:00:00Z' }],
    newestTimestamp: Date.parse('2026-03-15T12:00:00Z')
  })), null);

  const stateSignals = parseFixture('state-legislation-signals.json').items;
  const stateEntry = {
    id: 'state-legislation',
    tier: 'core',
    sampleParams: {
      jurisdiction: 'ocd-jurisdiction/country:us/state:ny/government'
    }
  };
  assert.equal(evaluateInvariant('state-param-roundtrip', buildContext(stateEntry, eiaSummary, {
    error: null,
    count: stateSignals.length,
    items: stateSignals,
    newestTimestamp: Date.parse('2026-03-15T12:00:00Z')
  })), null);

  const mismatchAlert = evaluateInvariant('state-param-roundtrip', buildContext(stateEntry, eiaSummary, {
    error: null,
    count: 1,
    items: [{ jurisdictionCode: 'CA', publishedAt: '2026-03-15T12:00:00Z' }],
    newestTimestamp: Date.parse('2026-03-15T12:00:00Z')
  }));
  assert.equal(mismatchAlert.regressionClass, 'state-param-roundtrip');

  const sortAlert = evaluateInvariant('descending-update-sort', buildContext({
    id: 'congress-api',
    tier: 'core',
    sampleParams: {}
  }, eiaSummary, {
    error: null,
    count: 2,
    items: [
      { id: 'older', publishedAt: '2026-03-14T12:00:00Z' },
      { id: 'newer', publishedAt: '2026-03-15T12:00:00Z' }
    ],
    newestTimestamp: Date.parse('2026-03-15T12:00:00Z')
  }));
  assert.equal(sortAlert.regressionClass, 'descending-sort-broken');
});

test('SWPC product invariants preserve warnings for live wire-format failures', () => {
  const windEntry = { id: 'swpc-json', tier: 'standard', sampleParams: {} };
  const windSummary = summarizeProxyPayload(windEntry, {
    body: JSON.stringify([{
      time_tag: '2026-07-22T15:40:00',
      proton_speed: 435
    }]),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant(
    'swpc-solar-wind-contract',
    buildContext(windEntry, windSummary)
  ), null);

  const missingWindField = evaluateInvariant(
    'swpc-solar-wind-contract',
    buildContext(windEntry, summarizeProxyPayload(windEntry, {
      body: JSON.stringify([{ time_tag: '2026-07-22T15:40:00' }]),
      contentType: 'application/json',
      httpStatus: 200
    }, {}))
  );
  assert.equal(missingWindField.regressionClass, 'swpc-solar-wind-contract');
  assert.equal(missingWindField.severity, 'warning');

  const malformedWindSummary = summarizeProxyPayload(windEntry, {
    body: '[{"time_tag":"2026-07-22T15:40:00","proton_speed":NaN}]',
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.match(malformedWindSummary.parseError, /Unexpected token/);
  const malformedWindAlert = evaluateInvariant(
    'swpc-solar-wind-contract',
    buildContext(windEntry, malformedWindSummary)
  );
  assert.equal(malformedWindAlert.regressionClass, 'swpc-solar-wind-contract');
  assert.equal(malformedWindAlert.severity, 'warning');

  const kpEntry = { id: 'swpc-kp', tier: 'standard', sampleParams: {} };
  const kpSummary = summarizeProxyPayload(kpEntry, {
    body: JSON.stringify([{
      time_tag: '2026-07-22T15:40:00',
      kp_index: 2,
      estimated_kp: 2.33,
      kp: '2P'
    }]),
    contentType: 'application/json',
    httpStatus: 200
  }, {});
  assert.equal(evaluateInvariant('swpc-kp-contract', buildContext(kpEntry, kpSummary)), null);

  const missingKpField = evaluateInvariant(
    'swpc-kp-contract',
    buildContext(kpEntry, summarizeProxyPayload(kpEntry, {
      body: JSON.stringify([{
        time_tag: '2026-07-22T15:40:00',
        kp_index: 2,
        estimated_kp: 2.33
      }]),
      contentType: 'application/json',
      httpStatus: 200
    }, {}))
  );
  assert.equal(missingKpField.regressionClass, 'swpc-kp-contract');
  assert.equal(missingKpField.severity, 'warning');
});


test('Congress additive bill-list changelog acknowledgement is exact and future contract changes still alert', async t => {
  const url='https://raw.githubusercontent.com/LibraryOfCongress/api.congress.gov/main/ChangeLog.md';
  const reviewed='4ddb87422d0e9a45b5d85bb025b1d1d14ed629b645ea1f0b1301ed6c6f2c2dbc';
  const entries=['congress-api','congress-reports'].map(id=>{
    const entry=resolveMonitoringEntry(typedMonitorFeeds.find(feed=>feed.id===id),typedMonitorOverrides[id]);
    assert.equal(entry.acceptedSurfaceHashes.changelog[url],reviewed);
    assert.deepEqual(entry.enforceAcceptedSurfaceHashesByUrl,{support:{[entry.supportUrl]:true}});
    assert.equal(entry.freshnessWindowMinutes,id==='congress-api'?2880:4320);
    return {...entry,docsUrl:null,supportUrl:null,statusUrl:null};
  });
  const [surface]=collectDocumentSurfaces(entries);assert.deepEqual(surface.acceptedHashes,[reviewed]);
  // Milestone 68 completed. Milestone 69 adds optional sorting and legislationUrl. Future edits still require review.
  let text='Future unreviewed authentication parameter required.',status=200,calls=0;
  t.mock.method(globalThis,'fetch',async actual=>{assert.equal(actual,url);calls++;return new Response(text,{status,headers:{'Content-Type':'text/plain'}});});
  for(const body of ['Future unreviewed authentication parameter required.','Unreviewed editorial change.']){
    text=body;const [result]=await watchDocumentation({entries,previousDocs:{[surface.key]:{hash:reviewed}}});
    assert.equal(result.acceptedBaseline,false);assert.notEqual(result.hash,reviewed);assert.equal(result.classification.severity,'critical');
  }
  status=403;const [failed]=await watchDocumentation({entries});assert.equal(failed.hash,null);assert.equal(failed.acceptedBaseline,false);assert.equal(failed.classification.regressionClass,'docs-fetch-failed');assert.equal(calls,3);
});

test('Congress committee counts use the returned directory rows, not the pagination total', () => {
  const count = (committees, id = 'congress-committees') => summarizeProxyPayload({ id, format: 'json' }, {
    httpStatus: 200, contentType: 'application/json', body: JSON.stringify({ committees, pagination: { count: 200 } })
  }).rawItemCount;
  const rows = Array.from({ length: 20 }, (_, i) => ({ name: 'Committee ' + i }));
  assert.equal(count(rows), 20);
  assert.equal(count([]), 0);
  assert.equal(count({}), 0);
  assert.equal(count(rows, 'congress-committee-meetings'), 0);
});

test('committee audit warns only for named raw rows missing from a successful signal response', async t => {
  const directory = { committees: Array.from({ length: 20 }, (_, i) => ({ name: 'Committee ' + i })) };
  const run = async ({ data = directory, items = [], id = 'congress-committees', rawStatus = 200, error } = {}) => {
    const entry = resolveMonitoringEntry(typedMonitorFeeds.find(feed => feed.id === id), typedMonitorOverrides[id]);
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      if (new URL(url).pathname === '/api/feed') return Response.json({ body: JSON.stringify(data), httpStatus: 200 });
      const request = JSON.parse(options.body);
      const output = request.params.name === 'raw.fetch'
        ? { data, httpStatus: rawStatus, fallbackUsed: false }
        : { items, error, fallbackUsed: false };
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } });
    });
    try {
      return await auditEntry(entry, { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', timeoutMs: 1000, includeStatic: false });
    } finally {
      mock.mock.restore();
    }
  };
  const result = await run();
  assert.equal(result.raw.rawItemCount, 20);
  assert.equal(result.status, 'warning');
  assert.deepEqual(result.alerts.map(a => a.regressionClass), ['signal-normalization-unusable']);
  for (const options of [{ data: { committees: [] } }, { data: { committees: [{ name: ' ' }] } },
    { items: [{ title: 'Committee 1' }] }, { id: 'congress-committee-meetings' }, { rawStatus: 403 }]) {
    assert.equal((await run(options)).alerts.some(a => a.regressionClass === 'signal-normalization-unusable'), false);
  }
  assert.deepEqual((await run({ error: 'fetch_failed' })).alerts.map(a => a.regressionClass), ['signal-normalization-failed']);
});

test('NWS and NOAA raw audits read large events and surface incomplete verification', async t => {
  for (const id of ['nws-alerts', 'noaa-incidentnews']) {
    const entry = resolveMonitoringEntry(typedMonitorFeeds.find(feed => feed.id === id), typedMonitorOverrides[id]);
    const csv = entry.format === 'csv';
    const pad = 'x'.repeat(2 * 1024 * 1024);
    const body = csv ? 'Name\n' + pad : JSON.stringify({ features: [{ properties: { headline: pad }, geometry: null }] });
    let raw = { body, fallbackUsed: false };
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      if (new URL(url).pathname === '/api/feed') return Response.json({ body, httpStatus: 200 });
      const request = JSON.parse(options.body);
      const output = request.params.name === 'raw.fetch' ? raw : { items: [{ title: 'Fixture' }] };
      const event = { jsonrpc: '2.0', id: request.id, result: { structuredContent: output } };
      return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    });
    try {
      const run = () => auditEntry(entry, { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', timeoutMs: 5000, includeStatic: false });
      const incomplete = result => result.alerts.some(a => a.regressionClass === 'raw-verification-incomplete' && a.severity === 'warning');
      const good = await run();
      assert.equal(good.raw.rawItemCount, 1);
      assert.equal(incomplete(good), false);
      raw = { error: 'upstream_failure', httpStatus: 403 };
      const failed = await run();
      assert.equal(failed.raw.error, 'upstream_failure');
      assert.equal(failed.raw.httpStatus, 403);
      assert.equal(incomplete(failed), true);
      raw = { body: csv ? 'Name' : '{"features":[]}' };
      assert.equal(incomplete(await run()), true);
    } finally {
      mock.mock.restore();
    }
  }
});

test('GDELT DOC HTTP exceptions require exact failing surface and current supporting data', async t => {
  const id = 'gdelt-doc';
  const entry = resolveMonitoringEntry(typedMonitorFeeds.find(f => f.id === id), typedMonitorOverrides[id]);
  const data = { articles: [{ title: 'News', seendate: new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z') }] };
  const ok = { httpStatus: 200, body: JSON.stringify(data) };
  const raw = { sourceId: id, data, fallbackUsed: true };
  const signals = { items: [{ title: 'News', seenAt: Date.now() }] };
  const fail = status => ({ error: 'fetch_failed', httpStatus: status, message: 'HTTP ' + status });
  const check = async (feed, source, items, kind, info = false) => {
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(new URL(url).hostname, 'fixture.invalid');
      if (new URL(url).pathname === '/api/feed') return Response.json(feed);
      const request = JSON.parse(options.body);
      const output = request.params.name === 'raw.fetch' ? source : items;
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: output } });
    });
    try {
      const report = await auditEntry(entry, { base: 'https://fixture.invalid', mcp: 'https://fixture.invalid/mcp', includeStatic: false });
      const alert = report.alerts.find(a => a.regressionClass === kind);
      assert.equal(alert.severity, info ? 'info' : 'warning', alert.message);
      assert.equal(Boolean(alert.suppressNew), info);
      if (!info) assert.equal(alert.knownQuirkId, undefined);
      return alert;
    } finally { mock.mock.restore(); }
  };
  const feed = 'feed-fetch-failed', signal = 'signal-normalization-failed';
  const timeout = { error: 'fetch_failed', message: 'timeout' };
  assert.equal((await check(timeout, fail(403), { items: [] }, feed)).message, 'timeout');
  const error500 = { ...fail(500), error: 'http_500' };
  await check(error500, raw, signals, feed, true);
  await check(timeout, raw, signals, feed);
  await check({ ...error500, httpStatus: 502 }, raw, signals, feed);
  await check(error500, { ...raw, fallbackUsed: false }, signals, feed);
  await check(error500, { ...raw, fallbackUsed: 'false' }, signals, feed);
  await check(error500, { ...raw, fallbackUsed: false }, { ...signals, fallbackUsed: true }, feed, true);
  await check(error500, fail(403), signals, feed);
  for (const invalid of [{ stale: true }, { httpStatus: 503 }, { error: 'fetch_failed' }]) {
    await check(error500, { ...raw, ...invalid }, signals, feed);
    await check(error500, raw, { ...signals, ...invalid }, feed);
    await check(ok, { ...raw, ...invalid }, fail(403), signal);
  }
  await check(error500, raw, { items: [] }, feed);
  await check(error500, raw, { items: [{ seenAt: Date.now() - 181 * 60000 }] }, feed);
  await check(ok, raw, fail(403), signal, true);
  await check(ok, raw, timeout, signal);
  await check(ok, raw, { ...fail(403), httpStatus: 429 }, signal);
  await check(ok, fail(403), fail(403), signal);
  await check({ ...ok, stale: true }, raw, fail(403), signal);
  await check(ok, { ...raw, data: { articles: [] } }, fail(403), signal);
});

test('DOC exceptions escalating on the same key notify once and stay visible on repeat', () => {
  for (const [regressionClass, message, detail] of [
    ['feed-fetch-failed', 'timeout', 'timeout'],
    ['signal-normalization-failed', 'HTTP 403: <html>private body', 'HTTP 403']
  ]) {
    const warning = createAlert({ feedId: 'gdelt-doc', regressionClass, severity: 'warning', message });
    const suppressed = { ...warning, severity: 'info', suppressNew: true };
    const first = diffAlerts([warning], [suppressed]);
    assert.deepEqual(first, { newAlerts: [warning], ongoingAlerts: [], resolvedAlerts: [] });
    const repeat = diffAlerts([warning], [warning]);
    assert.deepEqual(repeat, { newAlerts: [], ongoingAlerts: [warning], resolvedAlerts: [] });
    for (const deltas of [first, repeat]) {
      const md = buildMarkdownReport({ alerts: [warning], deltas });
      assert.ok(md.includes('gdelt-doc: ' + detail));
      assert.ok(!md.includes('private body'));
    }
    assert.equal(diffAlerts([suppressed], [warning]).newAlerts.length, 0);
    assert.equal(diffAlerts([{ ...warning, feedId: 'other' }], [suppressed]).newAlerts.length, 0);
  }
});

test('new GDELT DOC warnings remain visible beyond the Markdown alert limit', () => {
  const otherAlerts = Array.from({ length: 11 }, (_, index) => createAlert({
    feedId: `other-feed-${index + 1}`,
    regressionClass: 'feed-fetch-failed',
    severity: 'warning',
    message: 'timeout'
  }));
  const docWarning = createAlert({
    feedId: 'gdelt-doc', regressionClass: 'feed-fetch-failed', severity: 'warning', message: 'timeout'
  });
  const newAlerts = [...otherAlerts, docWarning];
  const md = buildMarkdownReport({ alerts: newAlerts, deltas: { newAlerts } });

  assert.match(md, /^- \[warning\] gdelt-doc: timeout$/m);
  assert.match(md, /^- \[warning\] other-feed-10: timeout$/m);
  assert.doesNotMatch(md, /^- \[warning\] other-feed-11:/m);
});
