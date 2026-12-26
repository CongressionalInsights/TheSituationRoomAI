import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Preserve the offline transport guard previously supplied by imported specs.
globalThis.fetch = async () => { throw new Error('Unmocked MCP fixture transport'); };

const {
  getStateBillSortTimestamp,
  normalizeCsvSignals,
  normalizeJsonSignals,
  normalizeSwpcTimestamp,
  parseJsonFeedPayload
} = await import('../../gcp/mcp-proxy/signal-normalization.js');
const {
  buildFeedUrl,
  buildMoneyQueryProfile,
  buildRawStructuredContent,
  buildMcpServer,
  createItemId,
  dedupeSignals,
  fetchRaw,
  resetBlsRawCacheForTest,
  matchesSignalQuery,
  buildUsaspendingTransactionKey,
  attachMoneyMatch,
  findBestMoneyNameMatch,
  getOpenStatesCachedRaw,
  getFeedConfiguration,
  getStateConnectorCoverage,
  getOpenStatesSuccessCacheTtl,
  resetOpenStatesRawCacheForTest,
  fetchFeedProxyFallback,
  resolveMoneyAliasExpansion,
  selectSmartFeeds,
  setOpenStatesCachedRaw,
  settleMoneyTasks,
  summarizeMoneyEntities,
  shouldFilterSmartFeedLocally,
  shouldUseLiveFallback,
  supportsHistoryRange
} = await import('../../gcp/mcp-proxy/server.js');
const { sanitizeEiaPayload } = await import('../../gcp/mcp-proxy/public-payload-safety.js');

const typedSeriesFixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/monitor/eia-bls-retained.json', import.meta.url)));
const typedSeriesFeeds = JSON.parse(fs.readFileSync(new URL('../../data/feeds.json', import.meta.url))).feeds
  .filter((feed) => Object.hasOwn(typedSeriesFixtures, feed.id));
const normalizeTypedFixture = (id, body = typedSeriesFixtures[id]) => normalizeJsonSignals(
  JSON.stringify(body), typedSeriesFeeds.find((feed) => feed.id === id)
);

test('MCP tools/list preserves retrieval annotations and reviewed declarations', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('tools/list must not fetch providers'); });
  const server = buildMcpServer();
  const client = new Client({ name: 'annotations-contract-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = serverTransport.send.bind(serverTransport);
  let emitted;
  t.mock.method(serverTransport, 'send', async (message, ...rest) => {
    if (message.result?.tools) emitted = structuredClone(message.result.tools);
    return send(message, ...rest);
  });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools, emitted);
  assert.deepEqual(tools.map(tool => tool.name), [
    'catalog.sources', 'raw.fetch', 'raw.history', 'money.flows', 'signals.list', 'signals.get', 'search.smart'
  ]);
  // Pin reviewed SDK declarations. Money-flow description and optional mode/cursor inputs expose LDA/FEC traversal; retrieval annotations remain unchanged.
  const declarations = emitted.map(({ annotations, ...tool }) => tool);
  assert.equal(createHash('sha256').update(JSON.stringify(declarations)).digest('hex'),
    'c413a1365c2384462b08e64b269bb26b4c9984474e2e69e1e06ee014996d4f89');
  for (const tool of tools) {
    await t.test(tool.name, () => assert.deepEqual(tool.annotations, {
      readOnlyHint: true, destructiveHint: false, openWorldHint: tool.name !== 'catalog.sources'
    }));
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('EIA retained WTI, Brent and gas observations retain values, units, periods and facets', () => {
  for (const feed of typedSeriesFeeds.filter((entry) => entry.id !== 'bls-cpi')) {
    const rows = typedSeriesFixtures[feed.id].response.data;
    const items = normalizeTypedFixture(feed.id);
    assert.equal(items.length, rows.length);
    assert.equal(new Set(items.map(createItemId)).size, rows.length);
    items.forEach((item, index) => {
      const row = rows[index];
      assert.equal(item.value, row.value);
      assert.equal(item.units, row.units);
      assert.equal(item.seriesId, row.series);
      assert.equal(item.period, row.period);
      assert.equal(item.description, row['series-description']);
      assert.equal(item.title, row['series-description']);
      assert.equal(item.publishedAt, Date.parse(`${row.period}T00:00:00Z`));
      assert.equal(item.observationDate, row.period);
      assert.equal(item.facets.product, row.product);
      assert.equal(item.facets['process-name'], row['process-name']);
      assert.match(item.summary, new RegExp(String(row.value).replace('.', '\\.')));
      assert.equal(item.url, 'https://www.eia.gov/opendata/');
    });
  }
});

test('EIA identities are stable across clocks, row order and revisions, distinct across sources and series', (t) => {
  const body = structuredClone(typedSeriesFixtures['energy-eia']);
  body.response.data.push({ ...body.response.data[0], series: 'OTHER-SERIES' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01') });
  const before = normalizeTypedFixture('energy-eia', body);
  t.mock.timers.tick(86400000);
  body.response.data.reverse().forEach((row) => { row.value = 0; row.units = 'Revised metadata'; });
  const after = normalizeTypedFixture('energy-eia', body);
  assert.deepEqual(after.map(createItemId).reverse(), before.map(createItemId));
  assert.equal(new Set(before.map(createItemId)).size, 4);
  const otherSource = normalizeTypedFixture('energy-eia-brent', body);
  assert.notEqual(createItemId(after[0]), createItemId(otherSource[0]));
  assert.equal(dedupeSignals([...after, ...otherSource]).length, 8, 'shared public evidence URL must not collapse observations');
});

test('EIA zero, unavailable and invalid date observations never become retrieval-clock data', () => {
  const rows = typedSeriesFixtures['energy-eia'].response.data;
  const cases = [
    ['2024-02-29', '0', 0, Date.parse('2024-02-29T00:00:00Z')],
    ['2026-09', '-1.5', -1.5, Date.parse('2026-09-01T00:00:00Z')],
    ['2026-02-30', null, null, null],
    ['2026-13', '', null, null],
    ['unknown', '   ', null, null],
    ['', '-', null, null],
    ['2026', 'NaN', null, null],
    ['2026-01-01T12:00:00Z', 'Infinity', null, null],
    ['2026-01-01', false, null, Date.parse('2026-01-01T00:00:00Z')]
  ];
  const items = normalizeTypedFixture('energy-eia', { response: { data: cases.map(([period, value]) => ({ ...rows[0], period, value })) } });
  items.forEach((item, index) => {
    assert.equal(item.value, cases[index][2]);
    assert.equal(item.publishedAt, cases[index][3]);
    assert.equal(item.valueStatus, item.value === null ? 'unavailable' : 'available');
    if (item.publishedAt === null) assert.equal(item.observationDate, null);
  });
  assert.match(items[0].summary, /0 \$\/BBL/);
  assert.match(items[2].summary, /Value unavailable/);
});

test('legacy EIA series tuples retain original period identity and deliberate monthly dates', () => {
  const [month, day, unknown] = normalizeTypedFixture('energy-eia', { series: [{
    series_id: 'PET.RWTC.M', name: 'Legacy WTI', units: 'Dollars per Barrel', f: 'M',
    data: [['202608', 0], ['20260831', '95.1'], ['2026Q3', null]]
  }] });
  assert.equal(month.period, '202608');
  assert.equal(month.observationDate, '2026-08');
  assert.equal(month.value, 0);
  assert.equal(day.publishedAt, Date.parse('2026-08-31T00:00:00Z'));
  assert.equal(unknown.publishedAt, null);
  assert.equal(new Set([month, day, unknown].map(createItemId)).size, 3);
});

test('BLS retained Results.series data maps monthly observations without invented units', () => {
  const items = normalizeTypedFixture('bls-cpi');
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.value), [334.980, 333.918, 333.952]);
  assert.equal(items[0].seriesId, 'CUUR0000SA0');
  assert.equal(items[0].period, '2026-M08');
  assert.equal(items[0].periodCode, 'M08');
  assert.equal(items[0].periodName, 'August');
  assert.equal(items[0].year, '2026');
  assert.equal(items[0].publishedAt, Date.parse('2026-08-01T00:00:00Z'));
  assert.equal(items[0].units, null, 'unit metadata was absent in the retained public response');
  assert.equal(items[0].rawValue, '334.980');
});

test('BLS supports Results arrays, multiple series, zero, M13 annual averages and unknown periods', (t) => {
  const body = { Results: [{ series: [
    { seriesID: 'CPI-A', catalog: { series_title: 'Public CPI series A', measure: 'Consumer Price Index', units: 'Index', area: 'US' }, data: [
      { year: '2026', period: 'M01', periodName: 'January', value: '0' },
      { year: '2025', period: 'M13', periodName: 'Annual', value: '300.2' },
      { year: '2026', period: 'M14', value: '-' },
      { year: 'bad-year', period: 'M12', value: ' ' }
    ] },
    { seriesID: 'CPI-B', data: [{ year: '2026', period: 'M01', value: '1.2' }] }
  ] }] };
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01') });
  const before = normalizeTypedFixture('bls-cpi', body);
  assert.equal(before.length, 5);
  assert.equal(before[0].value, 0);
  assert.equal(before[0].units, 'Index');
  assert.equal(before[0].description, 'Public CPI series A');
  assert.equal(before[0].facets.area, 'US');
  assert.equal(before[0].facets.measure, 'Consumer Price Index');
  assert.equal(before[1].periodType, 'annual-average');
  assert.equal(before[1].period, '2025-M13');
  assert.equal(before[1].value, 300.2);
  for (const index of [1, 2, 3]) assert.equal(before[index].publishedAt, null);
  assert.equal(before[2].value, null);
  assert.equal(before[3].value, null);
  t.mock.timers.tick(86400000);
  body.Results[0].series.reverse().forEach((series) => series.data.reverse().forEach((row) => { row.value = '99.9'; }));
  const after = normalizeTypedFixture('bls-cpi', body);
  assert.deepEqual(after.map(createItemId).sort(), before.map(createItemId).sort());
  assert.equal(new Set(before.map(createItemId)).size, 5);
});

test('BLS descriptive measure metadata does not invent measurement units', () => {
  const body = structuredClone(typedSeriesFixtures['bls-cpi']);
  body.Results.series[0].catalog = { measure: 'Consumer Price Index' };
  const [item] = normalizeTypedFixture('bls-cpi', body);
  assert.equal(item.facets.measure, 'Consumer Price Index');
  assert.equal(item.units, null);
});

test('typed normalization leaves unrelated generic JSON behavior unchanged', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 2000000000000 });
  const feed = { id: 'unrelated-fixture', name: 'Other feed', category: 'other' };
  assert.deepEqual(normalizeJsonSignals(JSON.stringify({ response: { data: [{ period: '2026-09-29', series: 'RWTC', value: 0 }] } }), feed), [{
    title: 'Untitled', url: '', summary: '', publishedAt: 2000000000000,
    source: feed.name, category: feed.category, geo: null
  }]);
});

test('EIA and BLS MCP list, get and search preserve typed fields, IDs, limits and public-payload safety', async (t) => {
  resetBlsRawCacheForTest();
  t.after(resetBlsRawCacheForTest);
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  t.mock.property(process, 'env', { ...process.env, EIA: 'inert-eia-contract-key' });
  let payloads = structuredClone(typedSeriesFixtures);
  // A late observation must remain addressable after normalizing the whole response.
  payloads['energy-eia'].response.data = Array.from({ length: 60 }, (_, index) => ({
    ...payloads['energy-eia'].response.data[0], period: new Date(Date.UTC(2026, 6, index + 1)).toISOString().slice(0, 10)
  }));
  t.mock.method(globalThis, 'fetch', async (url) => {
    const request = new URL(url);
    const feed = typedSeriesFeeds.find((entry) => request.origin + request.pathname === new URL(entry.url).origin + new URL(entry.url).pathname);
    assert.ok(feed, 'only the selected fixed sources may be mocked');
    return new Response(JSON.stringify(payloads[feed.id]), { headers: { 'content-type': 'application/json' } });
  });
  const server = buildMcpServer();
  const client = new Client({ name: 'typed-series-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const toolDefinitions = (await client.listTools()).tools;
  for (const name of ['signals.list', 'signals.get', 'search.smart']) {
    assert.equal(toolDefinitions.find((tool) => tool.name === name).outputSchema, undefined, 'existing best-effort tool schemas remain unchanged');
  }
  for (const feed of typedSeriesFeeds) {
    const listed = await call('signals.list', { sourceId: feed.id });
    const expected = normalizeTypedFixture(feed.id, payloads[feed.id]);
    assert.equal(listed.items.length, expected.length);
    assert.deepEqual(listed.items.map((item) => item.id), expected.map(createItemId));
    const limited = await call('signals.list', { sourceId: feed.id, limit: 2 });
    assert.deepEqual(limited.items, listed.items.slice(0, 2));
    const searched = await call('search.smart', { sources: [feed.id], perSourceLimit: 100 });
    assert.deepEqual(searched.signals.map((item) => item.id), listed.items.map((item) => item.id));
    for (const item of searched.signals) {
      const original = listed.items.find((entry) => entry.id === item.id);
      for (const key of ['seriesId', 'period', 'observationDate', 'publishedAt', 'description', 'units', 'value', 'rawValue', 'valueStatus', 'facets', 'observationKey']) assert.deepEqual(item[key], original[key]);
    }
    const last = listed.items.at(-1);
    const beforeRevision = structuredClone(payloads[feed.id]);
    if (feed.id === 'bls-cpi') payloads[feed.id].Results.series[0].data.reverse().forEach((row) => { row.value = '0'; });
    else payloads[feed.id].response.data.reverse().forEach((row) => { row.value = 0; });
    if (feed.id === 'bls-cpi') resetBlsRawCacheForTest();
    const found = await call('signals.get', { sourceId: feed.id, id: last.id });
    assert.equal(found.item.id, last.id);
    assert.equal(found.item.value, 0);
    assert.equal(found.item.period, last.period);
    assert.ok(!JSON.stringify({ listed, searched, found }).includes('inert-eia-contract-key'));
    payloads[feed.id] = beforeRevision;
  }
});

test('OpenAQ keeps its key on one direct HTTPS request and never substitutes a snapshot', async (t) => {
  const feed = {
    ...JSON.parse(fs.readFileSync(new URL('../../data/feeds.json', import.meta.url))).feeds.find(f => f.id === 'openaq-api'),
    proxy: ['allorigins', 'jina']
  };
  const key = 'fixture-only-not-a-real-key';
  const requests = [];
  let status = 200;
  let networkFailure = false;
  const successBody = JSON.stringify({ meta: { page: 1, limit: 20 }, results: [{ id: 123 }] });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(String(url));
    assert.equal(String(url), 'https://api.openaq.org/v3/locations?limit=20');
    assert.equal(options.headers['X-API-Key'], key);
    assert.equal(options.redirect, 'error');
    if (networkFailure) throw new Error('fixture network failure');
    return new Response(status === 200 ? successBody : `fixture HTTPS failure ${status}`, {
      status, headers: { 'Content-Type': 'application/json' }
    });
  });
  assert.equal(shouldUseLiveFallback(feed, {}), false);
  assert.equal(shouldUseLiveFallback(feed, { params: { limit: 20 } }), false);
  for (status of [200, 301, 302, 307, 308, 401, 403, 429, 500, 502, 503, 504]) {
    requests.length = 0;
    const result = await fetchRaw(feed, { key, proxy: 'allorigins' });
    assert.equal(requests.length, 1, 'no proxy, plaintext, Feed or published-cache attempt');
    assert.equal(result.httpStatus, status);
    assert.equal(result.proxyUsed, null);
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.fetchedUrl, feed.url);
    if (status === 200) {
      assert.equal(result.error, undefined);
      assert.equal(result.body, successBody);
    } else {
      assert.equal(result.error, 'fetch_failed');
      assert.equal(result.upstreamStatus, status);
      assert.equal(result.body, `fixture HTTPS failure ${status}`);
    }
  }
  requests.length = 0;
  networkFailure = true;
  const failure = await fetchRaw(feed, { key, proxy: 'jina' });
  assert.equal(requests.length, 1);
  assert.equal(failure.error, 'fetch_failed');
  assert.equal(failure.message, 'fixture network failure');
  assert.equal(failure.proxyUsed, null);
  assert.equal(failure.fallbackUsed, false);
  assert.equal(failure.fetchedUrl, feed.url);
});

test('OpenAQ rejects noncanonical source URLs before injecting or forwarding its key', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    throw new Error('invalid OpenAQ URLs must not reach transport');
  });
  const url = 'https://api.openaq.org/v3/locations?limit=20';
  const feed = { id: 'openaq-api', format: 'json', requiresKey: true, keyHeader: 'X-API-Key', url };
  for (const invalid of [
    url.replace('https:', 'http:'),
    url.replace('api.openaq.org', 'fixture.invalid'),
    url.replace('api.openaq.org', 'api.openaq.org.fixture.invalid'),
    url.replace('/v3/locations', '/v3/other'),
    url.replace('https://', 'https://fixture:fixture@'),
    `${url}#fixture`,
    'not a URL'
  ]) {
    const result = await fetchRaw({ ...feed, url: invalid }, { key: 'fixture-only-not-a-real-key' });
    assert.equal(result.error, 'invalid_source_url');
    assert.equal(result.body, undefined);
  }
  assert.equal(calls, 0);
});

const stooqTransportFeed = {
  id: 'stooq-quote', format: 'csv', supportsQuery: true,
  url: 'https://fixture.invalid/stooq.csv', timeoutMs: 100
};
const flushStooqTimers = () => new Promise((resolve) => setImmediate(resolve));
function waitForStooqAbort(signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

for (const stalledPhase of ['headers', 'body']) {
  test(`OpenAQ stalled ${stalledPhase} consumes one deadline without fallback`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const feed = {
      id: 'openaq-api', format: 'json', requiresKey: true, keyHeader: 'X-API-Key',
      url: 'https://api.openaq.org/v3/locations?limit=20', timeoutMs: 100
    };
    const signals = [];
    t.mock.method(globalThis, 'fetch', async (url, { signal, redirect, headers }) => {
      assert.equal(String(url), feed.url);
      assert.equal(redirect, 'error');
      assert.equal(headers['X-API-Key'], 'fixture-only-not-a-real-key');
      signals.push(signal);
      if (stalledPhase === 'headers') return waitForStooqAbort(signal);
      return { ok: true, status: 200, headers: new Headers(), text: () => waitForStooqAbort(signal) };
    });
    const pending = fetchRaw(feed, { key: 'fixture-only-not-a-real-key' });
    await flushStooqTimers();
    t.mock.timers.tick(99);
    assert.equal(signals[0].aborted, false);
    t.mock.timers.tick(1);
    await flushStooqTimers();
    const result = await pending;
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, true);
    assert.equal(result.error, 'fetch_failed');
    assert.equal(result.code, 'timeout');
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.fetchedUrl, feed.url);
  });
}

// Stooq transport contracts are superseded by the no-acquisition retirement tests.
test('Stooq retirement preempts raw transport, history and every public MCP selector', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('retired source must never acquire data'); });
  for (const options of [{}, { query: 'aapl.us', proxy: 'allorigins' }, { history: true, start: '2026-01-01', end: '2026-01-02' }]) {
    const result = await fetchRaw(stooqTransportFeed, options);
    assert.equal(result.error, 'source_retired');
    assert.equal(result.httpStatus, 410);
    assert.equal(result.available, false);
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.body, undefined);
  }
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  const server = buildMcpServer();
  const client = new Client({ name: 'retirement-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const catalog = await client.callTool({ name: 'catalog.sources', arguments: {} });
  assert.equal(catalog.structuredContent.sources.length, 98);
  assert.equal(catalog.structuredContent.sources.some(source => source.id === 'stooq-quote'), false);
  assert.ok(catalog.structuredContent.sources.some(source => source.id === 'coinpaprika-tickers'));
  for (const [name, args] of [
    ['raw.fetch', {}], ['raw.history', { start: '2026-01-01', end: '2026-01-02' }],
    ['signals.list', {}], ['signals.get', { id: 'historical-fixture' }],
    ['search.smart', { sources: ['stooq-quote'] }],
    ['search.smart', { sources: ['stooq-quote', 'bls-cpi'] }]
  ]) {
    const result = await client.callTool({ name, arguments: { ...(name === 'search.smart' ? {} : { sourceId: 'stooq-quote' }), ...args } });
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.error, 'source_retired', name);
    assert.equal(result.structuredContent.available, false, name);
    assert.equal(result.structuredContent.fallbackUsed, false, name);
    assert.equal(result.structuredContent.items, undefined, name);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('MCP EIA sanitization covers success, error, and legacy response bodies', () => {
  const feed = { id: 'energy-eia-brent', keyGroup: 'eia' };
  for (const body of [
    JSON.stringify({ request: { params: { api_key: 'fixture-secret' } }, response: { data: [1] } }),
    JSON.stringify({ error: { apiKey: 'fixture-secret', message: 'quota' } }),
    'upstream failed: https://api.eia.gov/series/?api_key=fixture-secret&series_id=x'
  ]) {
    const result = sanitizeEiaPayload(feed, {
      body,
      message: body,
      fetchedUrl: 'https://api.eia.gov/v2/petroleum/pri/spt/data/?api_key=fixture-secret&frequency=daily'
    });
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);
  }

  const proxied = sanitizeEiaPayload(feed, {
    fetchedUrl: 'https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.eia.gov%2Fv2%2Fpetroleum%2Fpri%2Fspt%2Fdata%2F%3Fapi_key%3Dfixture-secret%26frequency%3Ddaily'
  });
  assert.doesNotMatch(JSON.stringify(proxied), /fixture-secret/);
  assert.match(proxied.fetchedUrl, /api_key%3DREDACTED%26frequency%3Ddaily/i);
});

const openStatesCacheEntryCapacity = Math.max(1, Math.ceil(Number(process.env.OPENSTATES_CACHE_MAX_ENTRIES || 256)));

const gdacsFeed = JSON.parse(fs.readFileSync(new URL('../../data/feeds.json', import.meta.url))).feeds
  .find((entry) => entry.id === 'gdacs-alerts');
const gdacsRss = (title) => `<?xml version="1.0"?><rss><channel><item><title>${title}</title><link>https://www.gdacs.org/report/fixture</link><pubDate>Sun, 04 Oct 2026 13:45:03 GMT</pubDate></item></channel></rss>`;

test('GDACS structured diagnostic metadata keeps only optional allowlisted values', () => {
  const baseline = { event: 'gdacs_primary_failure', feedId: gdacsFeed.id,
    errorClass: 'invalid_response', upstreamStatus: 200, transportCode: null };
  for (const metadata of [{}, { bodyCharacterCount: 0, xmlContentTypeHint: false, htmlDocumentHint: false },
    { bodyCharacterCount: 35, xmlContentTypeHint: true, htmlDocumentHint: true }]) {
    const raw = buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, responseFormat: 'text',
      result: { contentType: 'application/xml', body: gdacsRss('Retained fixture'), fallbackUsed: true,
        proxyUsed: 'live-cache', primaryFailure: { ...baseline, ...metadata,
          body: 'private-fixture', headers: 'private-fixture', url: 'private-fixture', bodyHash: 'private-fixture' } } });
    assert.deepEqual(raw.primaryFailure, { ...baseline, ...metadata });
    assert.equal(raw.fallbackUsed, true);
    assert.match(raw.warning, /published cache snapshot/);
    assert.doesNotMatch(JSON.stringify(raw.primaryFailure), /private-fixture|bodyHash|headers/);
  }
});

async function gdacsWithinMockDeadline(t, run) {
  const startedAt = Date.now();
  let outcome;
  const callerTimer = setTimeout(() => { outcome ||= { error: 'monitor_timeout' }; }, gdacsFeed.timeoutMs);
  const pending = run().then(result => { outcome ||= { result, elapsedMs: Date.now() - startedAt }; });
  while (!outcome && Date.now() - startedAt <= gdacsFeed.timeoutMs) {
    for (let flush = 0; flush < 10; flush += 1) await new Promise(resolve => setImmediate(resolve));
    if (!outcome) t.mock.timers.tick(1000);
  }
  clearTimeout(callerTimer);
  if (!outcome.error) await pending;
  return outcome;
}

for (const spentMs of [0, 8000]) {
  for (const phase of ['headers', 'body']) {
    test(`GDACS MCP reserves snapshot deadline after ${spentMs}ms spent and stalled Feed Proxy ${phase}`, async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
        const target = String(url);
        if (target.endsWith('/events4app')) {
          calls.push({ path: 'machine', at: Date.now() });
          return new Response(null, { status: 503 });
        }
        if (target.includes('/data/feeds/gdacs-alerts.json')) {
          calls.push({ path: 'snapshot', at: Date.now() });
          return new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify({ body: gdacsRss('Retained alert'), contentType: 'application/xml', httpStatus: 200 }))), 1000));
        }
        if (target.endsWith('/api/feed')) {
          calls.push({ path: 'feed-proxy', at: Date.now() });
          const aborted = () => new DOMException('fixture stalled', 'AbortError');
          if (phase === 'headers') return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(aborted()), { once: true });
          });
          return new Response(new ReadableStream({ start(controller) {
            signal.addEventListener('abort', () => controller.error(aborted()), { once: true });
          } }), { headers: { 'content-type': 'application/json' } });
        }
        if (!calls.length) t.mock.timers.tick(spentMs);
        calls.push({ path: 'upstream', at: Date.now() });
        return new Response('unavailable', { status: 503 });
      });
      const outcome = await gdacsWithinMockDeadline(t, () => fetchRaw(gdacsFeed, {}));
      console.log(JSON.stringify({ regression: 'gdacs-recovery-deadline', spentMs, phase, ...outcome, calls }));
      assert.equal(outcome.error, undefined, 'the monitor must receive the available snapshot before timing out');
      assert.ok(outcome.elapsedMs < gdacsFeed.timeoutMs);
      assert.equal(outcome.result.proxyUsed, 'live-cache');
      assert.equal(outcome.result.fallbackUsed, true);
      assert.match(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result: outcome.result, responseFormat: 'text' }).warning, /published cache snapshot/);
      assert.deepEqual(calls.map(call => call.path), ['upstream', 'upstream', 'upstream', 'machine', 'feed-proxy', 'snapshot']);
      assert.equal(calls.find(call => call.path === 'snapshot').at - 1000, 14000, 'prior attempts consume the same recovery budget');
    });
  }
}

test('GDACS MCP snapshot deadline remains reachable when initial RSS attempts stall', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (String(url).includes('/data/feeds/gdacs-alerts.json')) {
      calls.push('snapshot');
      return new Response(JSON.stringify({ body: gdacsRss('Retained alert'), contentType: 'application/xml', httpStatus: 200 }));
    }
    if (String(url).endsWith('/events4app')) {
      calls.push('machine');
      return new Response(null, { status: 503 });
    }
    calls.push(String(url).endsWith('/api/feed') ? 'feed-proxy' : 'upstream');
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('fixture stalled', 'AbortError')), { once: true }));
  });
  const outcome = await gdacsWithinMockDeadline(t, () => fetchRaw(gdacsFeed, {}));
  console.log(JSON.stringify({ regression: 'gdacs-initial-attempt-deadline', ...outcome, calls }));
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.result.proxyUsed, 'live-cache');
  assert.ok(outcome.elapsedMs < gdacsFeed.timeoutMs);
  assert.deepEqual(calls, ['upstream', 'machine', 'feed-proxy', 'snapshot'], 'the machine and fallback share a separate recovery slice without starving the snapshot');
});

test('GDACS MCP snapshot body uses only its reserved deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (String(url).endsWith('/api/feed')) return new Response('unavailable', { status: 503 });
    if (String(url).includes('/data/feeds/gdacs-alerts.json')) return new Response(new ReadableStream({ start(controller) {
      signal.addEventListener('abort', () => controller.error(new DOMException('fixture stalled', 'AbortError')), { once: true });
    } }), { headers: { 'content-type': 'application/json' } });
    return new Response('unavailable', { status: 503 });
  });
  const outcome = await gdacsWithinMockDeadline(t, () => fetchRaw(gdacsFeed, {}));
  console.log(JSON.stringify({ regression: 'gdacs-snapshot-body-deadline', ...outcome }));
  assert.equal(outcome.error, undefined, 'unavailable snapshots must also finish inside the caller deadline');
  assert.equal(outcome.result.error, 'fetch_failed');
  assert.ok(outcome.elapsedMs <= 5000);
});

test('GDACS MCP service recovery still succeeds within the deadline after time already spent', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/events4app')) return new Response(null, { status: 503 });
    if (String(url).endsWith('/api/feed')) {
      calls.push('feed-proxy');
      return new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify({ body: gdacsRss('Current service alert'), contentType: 'application/xml', httpStatus: 200 }))), 2000));
    }
    assert.ok(!String(url).includes('/data/feeds/'), 'successful recovery must not read the older snapshot');
    if (!calls.length) t.mock.timers.tick(8000);
    calls.push('upstream');
    return new Response('unavailable', { status: 503 });
  });
  const outcome = await gdacsWithinMockDeadline(t, () => fetchRaw(gdacsFeed, {}));
  console.log(JSON.stringify({ regression: 'gdacs-bounded-service-success', ...outcome, calls }));
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.elapsedMs, 10000);
  assert.equal(outcome.result.proxyUsed, 'feed-proxy');
  assert.equal(outcome.result.fallbackUsed, true);
  assert.match(outcome.result.body, /Current service alert/);
  assert.match(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result: outcome.result, responseFormat: 'text' }).warning, /fallback \(feed-proxy\)/);
  assert.equal(outcome.result.primaryFailure.upstreamStatus, 503);
  assert.deepEqual(calls, ['upstream', 'upstream', 'upstream', 'feed-proxy']);
});

test('GDACS MCP raw and signals try the forced Feed Proxy before a published snapshot and retain warnings', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = String(url);
    if (target.endsWith('/events4app')) return new Response(null, { status: 503 });
    if (target.endsWith('/api/feed')) {
      calls.push('feed-proxy');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { id: gdacsFeed.id, force: true });
      return new Response(JSON.stringify({ id: gdacsFeed.id, body: gdacsRss('Current alert'), contentType: 'application/xml', httpStatus: 200 }));
    }
    if (target.includes('/data/feeds/gdacs-alerts.json')) {
      calls.push('snapshot');
      return new Response(JSON.stringify({ body: gdacsRss('Old alert'), contentType: 'application/xml', httpStatus: 200 }));
    }
    calls.push('upstream');
    return new Response('unavailable', { status: 503 });
  });
  const server = buildMcpServer();
  const client = new Client({ name: 'gdacs-fallback-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  for (const name of ['raw.fetch', 'signals.list']) {
    calls.length = 0;
    const result = (await client.callTool({ name, arguments: { sourceId: gdacsFeed.id, ...(name === 'raw.fetch' ? { format: 'text' } : {}) } })).structuredContent;
    assert.equal(result.error, undefined);
    assert.equal(result.proxyUsed, 'feed-proxy');
    assert.equal(result.fallbackUsed, true);
    assert.match(result.warning, /fallback \(feed-proxy\)/);
    assert.match(result.fetchedUrl, /\/api\/feed$/);
    if (name === 'raw.fetch') assert.match(result.body, /Current alert/);
    else {
      assert.equal(result.items[0].title, 'Current alert');
      assert.equal(result.items[0].publishedAt, Date.parse('2026-10-04T13:45:03Z'));
      assert.equal(result.items[0].sourceId, gdacsFeed.id);
    }
    assert.deepEqual(calls, ['upstream', 'upstream', 'upstream', 'feed-proxy']);
  }
});

test('GDACS MCP keeps snapshot fallback warnings when the Feed Proxy is unusable and leaves direct success alone', async (t) => {
  const calls = [];
  let proxyPayload;
  let direct = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url);
    if (target.endsWith('/events4app')) return new Response(null, { status: 503 });
    if (target.endsWith('/api/feed')) {
      calls.push('feed-proxy');
      if (proxyPayload === 'throw') throw new Error('fixture failure');
      return new Response(JSON.stringify(proxyPayload));
    }
    if (target.includes('/data/feeds/gdacs-alerts.json')) {
      calls.push('snapshot');
      return new Response(JSON.stringify({ body: gdacsRss('Old alert'), contentType: 'application/xml', httpStatus: 200 }));
    }
    calls.push('upstream');
    return direct
      ? new Response(gdacsRss('Direct alert'), { headers: { 'content-type': 'application/xml' } })
      : new Response('unavailable', { status: 503 });
  });
  for (proxyPayload of [
    { error: 'http_503', body: gdacsRss('Error alert'), contentType: 'application/xml', httpStatus: 503 },
    { body: '<html>not RSS</html>', contentType: 'text/html', httpStatus: 200 },
    { body: gdacsRss('Old proxy alert'), contentType: 'application/xml', httpStatus: 200, stale: true },
    { body: gdacsRss('Old proxy alert'), contentType: 'application/xml', httpStatus: 200, fallback: 'live-cache' },
    { body: gdacsRss('Error alert'), contentType: 'application/xml', httpStatus: 503 },
    'throw'
  ]) {
    calls.length = 0;
    const result = await fetchRaw(gdacsFeed, {});
    assert.equal(result.proxyUsed, 'live-cache');
    assert.equal(result.fallbackUsed, true);
    assert.match(result.body, /Old alert/);
    assert.match(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result, responseFormat: 'text' }).warning, /published cache snapshot/);
    assert.deepEqual(calls, ['upstream', 'upstream', 'upstream', 'feed-proxy', 'snapshot']);
  }
  direct = true;
  calls.length = 0;
  const result = await fetchRaw(gdacsFeed, {});
  assert.equal(result.proxyUsed, null);
  assert.equal(result.fallbackUsed, false);
  assert.deepEqual(calls, ['upstream']);
});

test('GDACS MCP logs only the first bounded primary failure before service or snapshot fallback', async (t) => {
  const logs = [];
  let scenario;
  let primaryCalls = 0;
  let direct = false;
  let relayRecovery = false;
  t.mock.method(console, 'warn', value => logs.push(JSON.parse(value)));
  t.mock.method(globalThis, 'fetch', async url => {
    const target = String(url);
    if (target.endsWith('/events4app')) return new Response(null, { status: 503 });
    if (target.endsWith('/api/feed')) {
      assert.equal(logs.length, 1, 'diagnostic precedes fallback acquisition');
      return new Response(JSON.stringify(scenario.serviceRecovery ? {
        body: gdacsRss('Service alert'), contentType: 'application/xml', httpStatus: 200,
        primaryFailure: { event: 'gdacs_primary_failure', feedId: gdacsFeed.id,
          errorClass: 'invalid_response', upstreamStatus: 200, transportCode: null,
          bodyCharacterCount: 999, xmlContentTypeHint: true, htmlDocumentHint: false }
      } : { error: 'fixture-unavailable' }));
    }
    if (target.includes('/data/feeds/gdacs-alerts.json')) {
      assert.equal(logs.length, 1);
      return new Response(JSON.stringify({ body: gdacsRss('Old alert'), contentType: 'application/xml', httpStatus: 200 }));
    }
    primaryCalls += 1;
    if (direct || (relayRecovery && primaryCalls > 1)) {
      return new Response(gdacsRss('Current alert'), { headers: { 'content-type': 'application/xml' } });
    }
    if (scenario.failure && primaryCalls === 1) throw scenario.failure;
    return new Response(primaryCalls === 1 ? scenario.body ?? '<html>fixture-secret-url-body</html>' : 'later-relay-body', {
      status: primaryCalls === 1 ? scenario.status : 200,
      headers: { 'content-type': primaryCalls === 1 ? scenario.contentType || 'text/html' : 'text/plain' }
    });
  });
  for (scenario of [
    { status: 503, errorClass: 'fetch_failed', transportCode: null },
    { status: 403, errorClass: 'fetch_failed', transportCode: null },
    { status: 200, errorClass: 'invalid_response', transportCode: null,
      metadata: { bodyCharacterCount: '<html>fixture-secret-url-body</html>'.length,
        xmlContentTypeHint: false, htmlDocumentHint: true } },
    { status: 200, body: '<html>fixture-secret-url-body</html>', contentType: 'APPLICATION/XML; charset=UTF-8',
      errorClass: 'invalid_response', transportCode: null, serviceRecovery: true,
      metadata: { bodyCharacterCount: '<html>fixture-secret-url-body</html>'.length,
        xmlContentTypeHint: true, htmlDocumentHint: true } },
    { status: 200, body: '', contentType: 'text/plain', errorClass: 'invalid_response', transportCode: null,
      metadata: { bodyCharacterCount: 0, xmlContentTypeHint: false, htmlDocumentHint: false } },
    { status: 200, body: 'A\u{1f30d}', contentType: 'text/plain', errorClass: 'invalid_response', transportCode: null,
      metadata: { bodyCharacterCount: 3, xmlContentTypeHint: false, htmlDocumentHint: false } },
    { failure: Object.assign(new Error('fixture-secret-url-body'), { cause: { code: 'ECONNRESET' } }),
      errorClass: 'fetch_failed', transportCode: 'ECONNRESET' },
    { failure: new Error('fixture-secret-url-body'), errorClass: 'fetch_failed', transportCode: null }
  ]) {
    logs.length = 0;
    primaryCalls = 0;
    const result = await fetchRaw(gdacsFeed, {});
    assert.equal(primaryCalls, 3, 'existing direct/relay request count remains unchanged');
    assert.equal(result.proxyUsed, scenario.serviceRecovery ? 'feed-proxy' : 'live-cache');
    assert.equal(result.fallbackUsed, true);
    assert.match(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result, responseFormat: 'text' }).warning,
      scenario.serviceRecovery ? /fallback \(feed-proxy\)/ : /published cache snapshot/);
    assert.deepEqual(logs, [{ event: 'gdacs_primary_failure', feedId: gdacsFeed.id,
      errorClass: scenario.errorClass, upstreamStatus: scenario.status || null, transportCode: scenario.transportCode,
      ...scenario.metadata }]);
    assert.deepEqual(result.primaryFailure, logs[0]);
    assert.deepEqual(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result, responseFormat: 'text' }).primaryFailure, logs[0]);
    assert.equal(JSON.stringify(logs).includes('fixture-secret'), false);
  }
  scenario = { status: 200 };
  for (direct of [true, false]) {
    relayRecovery = !direct;
    primaryCalls = 0;
    logs.length = 0;
    const result = await fetchRaw(gdacsFeed, {});
    assert.equal(primaryCalls, direct ? 1 : 2);
    assert.equal(result.proxyUsed, direct ? null : gdacsFeed.proxy[0]);
    assert.equal(result.fallbackUsed, false, 'configured relay success retains its existing fallback classification');
    assert.deepEqual(logs, []);
    assert.equal(result.primaryFailure, undefined);
    assert.equal(buildRawStructuredContent({ sourceId: gdacsFeed.id, feed: gdacsFeed, result, responseFormat: 'text' }).primaryFailure, null);
  }
});

test('Google News MCP fallback preserves the requested query through the Feed Proxy', async () => {
  const calls = [];
  const result = await fetchFeedProxyFallback({ id: 'google-news-search', format: 'rss' }, {
    query: 'breaking news'
  }, {
    base: 'https://feed-proxy.test',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        body: '<?xml version="1.0"?><rss><channel><item><title>Current</title></item></channel></rss>',
        contentType: 'application/xml; charset=utf-8',
        httpStatus: 200
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://feed-proxy.test/api/feed');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    id: 'google-news-search',
    force: true,
    query: 'breaking news'
  });
  assert.equal(result.proxyUsed, 'feed-proxy');
  assert.equal(result.fallbackUsed, true);
  assert.match(result.body, /<rss>/);
});

const feed = {
  id: 'state-legislation',
  name: 'State Legislation',
  category: 'state',
  format: 'json',
  jurisdictionLevel: 'state',
  capabilities: ['legislation']
};

[
  ['response.data', { response: { data: [{ title: 'Nested data bill', state: 'CA', summary: 'Tracks nested data arrays' }] } }],
  ['response.items', { response: { items: [{ title: 'Nested items bill', state: 'NY', summary: 'Tracks nested items arrays' }] } }],
  ['response.results', { response: { results: [{ title: 'Nested results bill', state: 'TX', summary: 'Tracks nested results arrays' }] } }]
].forEach(([shape, payload]) => {
  test(`normalizeJsonSignals reads ${shape} arrays`, () => {
    const [item] = normalizeJsonSignals(JSON.stringify(payload), feed);
    assert.ok(item, `expected one normalized item for ${shape}`);
    assert.match(item.title, /Nested/);
    assert.equal(item.category, 'state');
    assert.equal(item.source, 'State Legislation');
    assert.ok(item.publishedAt > 0);
    assert.ok(item.jurisdictionCode, `expected jurisdiction metadata for ${shape}`);
  });
});

const swpcFeed = {
  id: 'swpc-json',
  name: 'NOAA SWPC Space Weather (JSON)',
  category: 'space',
  format: 'json',
  url: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json'
};
const swpcNonFinitePayload = `[
  {
    "time_tag": "2026-08-11T19:40:00",
    "source": "SOLAR1",
    "proton_speed": NaN,
    "proton_density": Infinity,
    "proton_temperature": 178434,
    "bx_gsm": -Infinity,
    "by_gsm": +Infinity,
    "status": "NaN and Infinity remain provider text"
  },
  {
    "time_tag": "2026-08-11T19:40:00",
    "source": "ACE",
    "proton_speed": 435,
    "proton_density": 5.1
  }
]`;

test('SWPC JSON parser converts bare non-finite values to null without changing strings', () => {
  const parsed = parseJsonFeedPayload(swpcNonFinitePayload, swpcFeed);
  assert.equal(parsed[0].proton_speed, null);
  assert.equal(parsed[0].proton_density, null);
  assert.equal(parsed[0].bx_gsm, null);
  assert.equal(parsed[0].by_gsm, null);
  assert.equal(parsed[0].status, 'NaN and Infinity remain provider text');

  assert.throws(
    () => parseJsonFeedPayload(swpcNonFinitePayload, { ...swpcFeed, id: 'other-json' }),
    SyntaxError
  );
});

test('SWPC non-finite root arrays remain available through raw and signal normalization', () => {
  const items = normalizeJsonSignals(swpcNonFinitePayload, swpcFeed);
  assert.equal(items.length, 2);
  assert.equal(items[0].publishedAt, Date.parse('2026-08-11T19:40:00Z'));
  assert.equal(items[0].title, 'Solar wind - SOLAR1');
  assert.match(items[0].summary, /Proton temperature 178434 K/);
  assert.equal(items[0].protonSpeed, null);
  assert.equal(items[1].title, 'Solar wind - ACE');
  assert.match(items[1].summary, /Proton speed 435 km\/s/);
  assert.equal(items[1].spacecraft, 'ACE');
  assert.notEqual(items[0].title, items[1].title);

  const structured = buildRawStructuredContent({
    sourceId: swpcFeed.id,
    feed: swpcFeed,
    result: {
      contentType: 'application/json',
      fetchedUrl: swpcFeed.url,
      body: swpcNonFinitePayload,
      responseHeaders: null,
      fallbackUsed: false,
      proxyUsed: null
    },
    responseFormat: 'text'
  });
  assert.equal(structured.data.length, 2);
  assert.equal(structured.data[0].proton_speed, null);
  assert.equal(structured.body, swpcNonFinitePayload);
});

test('SWPC timestamps without an explicit zone are normalized as UTC', () => {
  assert.equal(normalizeSwpcTimestamp('2026-08-11T19:40:00'), '2026-08-11T19:40:00Z');
  assert.equal(normalizeSwpcTimestamp('2026-08-11T19:40:00-04:00'), '2026-08-11T19:40:00-04:00');
});

test('normalizeJsonSignals uses snake_case state dates for timestamps and metadata', () => {
  const latestActionDate = '2026-04-01T12:34:56Z';
  const [item] = normalizeJsonSignals(JSON.stringify({
    response: {
      data: [{
        title: 'State bill with snake_case fields',
        state_code: 'wa',
        state_name: 'Washington',
        summary: 'Tracks normalized state metadata',
        effective_date: '2026-05-01',
        latest_action_date: latestActionDate,
        latest_action_description: 'Signed by governor'
      }]
    }
  }), feed);

  assert.ok(item);
  assert.equal(item.jurisdictionCode, 'WA');
  assert.equal(item.jurisdictionName, 'Washington');
  assert.equal(item.effectiveDate, '2026-05-01');
  assert.equal(item.status, 'Signed by governor');
  assert.equal(item.publishedAt, Date.parse(latestActionDate));
});

test('normalizeJsonSignals maps OpenStates URLs, identifiers, and passage dates', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    results: [{
      identifier: 'SB 304',
      title: 'Creates the education savings account program',
      state_code: 'la',
      openstates_url: 'https://openstates.org/la/bills/2026/SB304/',
      updated_at: '2026-06-01T10:00:00Z',
      latest_passage_date: '2026-06-03',
      latest_action_description: 'Sent to the Governor'
    }]
  }), feed);

  assert.ok(item);
  assert.equal(item.title, 'LA SB 304 - Creates the education savings account program');
  assert.equal(item.url, 'https://openstates.org/la/bills/2026/SB304/');
  assert.equal(item.latestPassageDate, '2026-06-03');
  assert.equal(item.effectiveDate, '2026-06-03');
});

test('normalizeJsonSignals prefers published_at over later snake_case state fallbacks', () => {
  const publishedAt = '2026-04-03T08:00:00Z';
  const latestActionDate = '2026-04-01T12:34:56Z';
  const [item] = normalizeJsonSignals(JSON.stringify({
    response: {
      data: [{
        title: 'State bill with explicit published_at',
        state_code: 'or',
        published_at: publishedAt,
        latest_action_date: latestActionDate,
        effective_date: '2026-05-01'
      }]
    }
  }), feed);

  assert.ok(item);
  assert.equal(item.jurisdictionCode, 'OR');
  assert.equal(item.effectiveDate, '2026-05-01');
  assert.equal(item.publishedAt, Date.parse(publishedAt));
});

test('normalizeJsonSignals uses effective_date as a state timestamp fallback', () => {
  const effectiveDate = '2026-05-01';
  const [item] = normalizeJsonSignals(JSON.stringify({
    response: {
      data: [{
        title: 'State bill with effective date only',
        state_code: 'or',
        effective_date: effectiveDate
      }]
    }
  }), feed);

  assert.ok(item);
  assert.equal(item.jurisdictionCode, 'OR');
  assert.equal(item.effectiveDate, effectiveDate);
  assert.equal(item.publishedAt, Date.parse(effectiveDate));
});

test('getStateBillSortTimestamp falls back to effective_date for state legislation ordering', () => {
  const olderAction = {
    id: 'older-action',
    latest_action_date: '2026-04-20'
  };
  const newerEffective = {
    id: 'newer-effective',
    effective_date: '2026-05-01'
  };

  assert.equal(
    [olderAction, newerEffective].sort((a, b) => getStateBillSortTimestamp(b) - getStateBillSortTimestamp(a))[0]?.id,
    'newer-effective'
  );
  assert.equal(getStateBillSortTimestamp(newerEffective), Date.parse('2026-05-01'));
});

test('normalizeJsonSignals uses Congress updateDateIncludingText when it is the only timestamp', () => {
  const updateDateIncludingText = '2026-04-02';
  const [item] = normalizeJsonSignals(JSON.stringify({
    bills: [{
      title: 'Congress bill with updateDateIncludingText only',
      updateDateIncludingText
    }]
  }), {
    id: 'congress-bills',
    name: 'Congress Bills',
    category: 'federal',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.publishedAt, Date.parse(updateDateIncludingText));
});

test('normalizeJsonSignals retains additive Congress introducedDate fields and sort order', () => {
  const fixture = fs.readFileSync(path.join(
    process.cwd(),
    'scripts',
    'test',
    'fixtures',
    'monitor',
    'congress-bills-introduced-date.json'
  ), 'utf8');
  const items = normalizeJsonSignals(fixture, {
    id: 'congress-api',
    name: 'Congress.gov Bills',
    category: 'gov',
    format: 'json'
  });

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.title), [
    'HR 901 - Later introduced bill',
    'S 402 - Earlier introduced bill'
  ]);
  assert.deepEqual(items.map((item) => item.introducedDate), ['2026-07-21', '2026-07-18']);
  assert.deepEqual(items.map((item) => item.publishedAt), [
    Date.parse('2026-07-21'),
    Date.parse('2026-07-18')
  ]);
  assert.ok(items[0].publishedAt > items[1].publishedAt);
  assert.equal(items[0].url, 'https://www.congress.gov/bill/119th-congress/house-bill/901');
});

test('normalizeJsonSignals maps committee-scoped Congress bills to titled web links', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    bills: [{
      congress: 119,
      type: 'HR',
      number: '28',
      title: 'Protection of Women and Girls in Sports Act of 2025',
      latestAction: {
        actionDate: '2025-01-15',
        text: 'Received in the Senate.'
      },
      updateDate: '2025-07-21T19:44:15Z',
      apiUrl: 'https://api.congress.gov/v3/bill/119/hr/28?format=json',
      url: 'https://www.congress.gov/bill/119th-congress/house-bill/28'
    }]
  }), {
    id: 'congress-ew-bills',
    name: 'Congress.gov House Education & Workforce Bills',
    category: 'gov',
    format: 'json',
    congressCommitteeBills: true
  });

  assert.ok(item);
  assert.equal(item.title, 'HR 28 - Protection of Women and Girls in Sports Act of 2025');
  assert.equal(item.url, 'https://www.congress.gov/bill/119th-congress/house-bill/28');
  assert.equal(item.summary, 'Received in the Senate. • 2025-01-15 • 2025-07-21T19:44:15Z');
  assert.equal(item.latestAction.text, 'Received in the Senate.');
  assert.equal(item.updateDate, '2025-07-21T19:44:15Z');
  assert.equal(item.apiUrl, 'https://api.congress.gov/v3/bill/119/hr/28?format=json');
});

test('normalizeJsonSignals maps committee bill rows when detail enrichment is skipped', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    bills: [{
      congress: 119,
      billType: 'S',
      billNumber: '47',
      latestAction: {
        actionDate: '2025-01-09T19:48:33Z',
        text: 'Referred To'
      },
      updateDate: '2025-01-10T11:56:25Z',
      apiUrl: 'https://api.congress.gov/v3/bill/119/s/47?format=json',
    }]
  }), {
    id: 'congress-help-bills',
    name: 'Congress.gov Senate HELP Bills',
    category: 'gov',
    format: 'json',
    congressCommitteeBills: true
  });

  assert.ok(item);
  assert.equal(item.title, 'S 47');
  assert.equal(item.url, 'https://www.congress.gov/bill/119th-congress/senate-bill/47');
  assert.equal(item.summary, 'Referred To • 2025-01-09T19:48:33Z • 2025-01-10T11:56:25Z');
  assert.equal(item.publishedAt, Date.parse('2025-01-10T11:56:25Z'));
});

test('normalizeJsonSignals prefers enriched committee bills over the original wrapper rows', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    bills: [{
      congress: 119,
      type: 'HR',
      number: '28',
      title: 'Protection of Women and Girls in Sports Act of 2025',
      latestAction: {
        actionDate: '2025-01-15',
        text: 'Received in the Senate.'
      },
      updateDate: '2025-07-21T19:44:15Z',
      apiUrl: 'https://api.congress.gov/v3/bill/119/hr/28?format=json',
      url: 'https://www.congress.gov/bill/119th-congress/house-bill/28'
    }],
    committeeBills: {
      bills: [{
        congress: 119,
        billType: 'HR',
        billNumber: '28',
        relationshipType: 'Referred to Committee',
        updateDate: '2025-01-01T00:00:00Z',
        url: 'https://api.congress.gov/v3/bill/119/hr/28?format=json'
      }]
    }
  }), {
    id: 'congress-ew-bills',
    name: 'Congress.gov House Education & Workforce Bills',
    category: 'gov',
    format: 'json',
    congressCommitteeBills: true
  });

  assert.ok(item);
  assert.equal(item.title, 'HR 28 - Protection of Women and Girls in Sports Act of 2025');
  assert.equal(item.summary, 'Received in the Senate. • 2025-01-15 • 2025-07-21T19:44:15Z');
  assert.equal(item.updateDate, '2025-07-21T19:44:15Z');
  assert.equal(item.apiUrl, 'https://api.congress.gov/v3/bill/119/hr/28?format=json');
});

test('normalizeJsonSignals maps Federal Register Education document links and dates', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    results: [{
      title: 'Education Department notice',
      abstract: 'Comment request.',
      html_url: 'https://www.federalregister.gov/documents/2026/07/08/2026-13799/example',
      publication_date: '2026-07-08',
      agencies: [{ slug: 'education-department' }]
    }]
  }), {
    id: 'federal-register-ed',
    name: 'Federal Register (Education)',
    category: 'gov',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.title, 'Education Department notice');
  assert.equal(item.url, 'https://www.federalregister.gov/documents/2026/07/08/2026-13799/example');
  assert.equal(item.publishedAt, Date.parse('2026-07-08'));
});

test('normalizeJsonSignals synthesizes Congress hearing list titles', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    hearings: [{
      chamber: 'Senate',
      congress: 119,
      jacketNumber: 62972,
      number: 315,
      updateDate: '2026-07-07T22:51:20Z',
      url: 'https://api.congress.gov/v3/hearing/119/senate/62972'
    }]
  }), {
    id: 'congress-hearings',
    name: 'Congress.gov Hearings',
    category: 'gov',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.title, 'Senate hearing 119-315 (jacket 62972)');
  assert.equal(item.url, 'https://api.congress.gov/v3/hearing/119/senate/62972');
  assert.equal(item.publishedAt, Date.parse('2026-07-07T22:51:20Z'));
});

test('normalizeJsonSignals reads Congress committee meetings and synthesizes titles', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    committeeMeetings: [{
      chamber: 'House',
      congress: 119,
      eventId: '119449',
      updateDate: '2026-07-07T18:19:06Z',
      url: 'https://api.congress.gov/v3/committee-meeting/119/house/119449?format=json'
    }]
  }), {
    id: 'congress-committee-meetings',
    name: 'Congress.gov Committee Meetings',
    category: 'gov',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.title, 'House committee meeting 119449');
  assert.equal(item.url, 'https://api.congress.gov/v3/committee-meeting/119/house/119449?format=json');
  assert.equal(item.publishedAt, Date.parse('2026-07-07T18:19:06Z'));
});

test('normalizeJsonSignals skips invalid earlier timestamps and falls back to later valid Congress dates', () => {
  const updateDateIncludingText = '2026-04-03';
  const [item] = normalizeJsonSignals(JSON.stringify({
    bills: [{
      title: 'Congress bill with invalid earlier timestamp',
      updateDate: 'not-a-date',
      updateDateIncludingText
    }]
  }), {
    id: 'congress-bills',
    name: 'Congress Bills',
    category: 'federal',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.publishedAt, Date.parse(updateDateIncludingText));
});

test('normalizeJsonSignals extracts wrapped JSON payloads from Jina-style text responses', () => {
  const [item] = normalizeJsonSignals(`Title: URL Source: http://example.com\nMarkdown Content:\n{"articles":[{"title":"Wrapped GDELT article","seendate":"2026-04-09T10:00:00Z","url":"https://example.com/story"}]}`, {
    id: 'gdelt-doc',
    name: 'GDELT Global News',
    category: 'news',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.title, 'Wrapped GDELT article');
  assert.equal(item.url, 'https://example.com/story');
});

test('normalizeCsvSignals maps Stooq quote fields into finance signals', () => {
  const [item] = normalizeCsvSignals(
    'Symbol,Date,Time,Open,High,Low,Close,Volume\nAAPL.US,2026-05-13,16:30:22,293.5,297.51,293.5,295.5,6106704\n',
    {
      id: 'stooq-quote',
      name: 'Stooq Quote',
      category: 'finance',
      format: 'csv'
    }
  );

  assert.ok(item);
  assert.equal(item.title, 'AAPL.US Price');
  assert.equal(item.symbol, 'AAPL.US');
  assert.equal(item.value, 295.5);
  assert.equal(item.volume, 6106704);
  assert.ok(item.publishedAt > 0);
});

test('raw history maps Federal Register date ranges to upstream publication date params', () => {
  const federalRegister = {
    id: 'federal-register-ed',
    url: 'https://www.federalregister.gov/api/v1/documents?format=json&per_page=20&order=newest'
  };
  const url = buildFeedUrl(federalRegister, {
    start: '2026-06-01',
    end: '2026-06-07',
    history: true
  });
  const parsed = new URL(url);

  assert.equal(supportsHistoryRange(federalRegister), true);
  assert.equal(parsed.searchParams.get('conditions[publication_date][gte]'), '2026-06-01');
  assert.equal(parsed.searchParams.get('conditions[publication_date][lte]'), '2026-06-07');
  assert.equal(parsed.searchParams.has('start'), false);
  assert.equal(parsed.searchParams.has('end'), false);
});

test('committee Congress feed URLs keep congress local and add a date window', () => {
  const feed = {
    id: 'congress-ew-bills',
    url: 'https://api.congress.gov/v3/committee/house/hsed00/bills?format=json&limit=20',
    supportsParams: true,
    congressCommitteeBills: true,
    defaultParams: { congress: 119 }
  };

  const defaultUrl = new URL(buildFeedUrl(feed, {}));
  assert.equal(defaultUrl.pathname, '/v3/committee/house/hsed00/bills');
  assert.equal(defaultUrl.searchParams.has('congress'), false);
  assert.equal(defaultUrl.searchParams.get('fromDateTime'), '2025-01-03T00:00:00Z');
  assert.equal(defaultUrl.searchParams.get('toDateTime'), '2027-01-03T00:00:00Z');

  const requestedUrl = new URL(buildFeedUrl(feed, { params: { congress: 118 } }));
  assert.equal(requestedUrl.pathname, '/v3/committee/house/hsed00/bills');
  assert.equal(requestedUrl.searchParams.has('congress'), false);
  assert.equal(requestedUrl.searchParams.get('fromDateTime'), '2023-01-03T00:00:00Z');
  assert.equal(requestedUrl.searchParams.get('toDateTime'), '2025-01-03T00:00:00Z');
});

test('committee Congress enrichment synthesizes detail URLs from bill identifiers', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'gcp', 'mcp-proxy', 'server.js'), 'utf8');
  assert.match(source, /function buildCongressBillDetailApiUrl/);
  assert.match(source, /const type = row\.type \|\| row\.billType/);
  assert.match(source, /const number = row\.number \|\| row\.billNumber/);
  assert.match(source, /const upstreamRows = getCongressCommitteeBillRows\(parsed\)/);
  assert.match(source, /committeeBills: \{[\s\S]*bills: \[\]/);
  assert.match(source, /fetchCongressBillDetail\(apiUrl, feed, key, requestHeaders, timeoutMs\)/);
});

test('signals.list passes limit to committee detail enrichment without breaking raw.fetch', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'gcp', 'mcp-proxy', 'server.js'), 'utf8');
  assert.match(source, /'raw\.fetch'[\s\S]*const result = await fetchRaw\(feed, \{ query, start, end, params \}\)/);
  assert.match(source, /'signals\.list'[\s\S]*const result = await fetchRaw\(feed, \{ query, start, end, params, limit \}\)/);
});

test('signal item ids prefer stable upstream identifiers before titles and timestamps', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'gcp', 'mcp-proxy', 'server.js'), 'utf8');
  assert.match(source, /const stableSourceId = item\.apiUrl \|\| item\.docId \|\| item\.documentNumber \|\| item\.packageId \|\| item\.sourceId \|\| ''/);
  assert.ok(source.includes('const base = stableSourceId'));
  assert.ok(source.includes('`${stableSourceId}|${item.url || \'\'}'));
});

test('history support is explicit for unsupported sources and template sources', () => {
  assert.equal(supportsHistoryRange({
    id: 'congress-api',
    url: 'https://api.congress.gov/v3/bill?format=json&sort=updateDate+desc&limit=20'
  }), false);
  assert.equal(supportsHistoryRange({
    id: 'ucdp-candidate-events',
    url: 'https://ucdpapi.pcr.uu.se/api/gedevents/25.0.11?StartDate={{start}}&EndDate={{end}}&pagesize=500'
  }), true);
});

test('raw history does not fall back to current static snapshots', () => {
  assert.equal(shouldUseLiveFallback({ history: true }), false);
  assert.equal(shouldUseLiveFallback({ history: false }), true);
  assert.equal(shouldUseLiveFallback({}), true);
});

test('live fallback is disabled when query or params differ from the static snapshot request', () => {
  const openStatesFeed = {
    id: 'state-legislation',
    supportsParams: true,
    paramStrategy: 'openstates-jurisdiction',
    defaultParams: {
      classification: '',
      per_page: 20
    }
  };
  const rulemakingFeed = {
    id: 'state-rulemaking',
    supportsParams: true,
    paramStrategy: 'state-code',
    defaultParams: {
      state: '',
      signalType: 'rulemaking'
    },
    capabilities: ['rulemaking']
  };
  const searchFeed = {
    id: 'google-news-search',
    supportsQuery: true,
    defaultQuery: 'breaking'
  };
  const plainFeed = {
    id: 'congress-hearings'
  };

  assert.equal(shouldUseLiveFallback(openStatesFeed, {}), true);
  assert.equal(shouldUseLiveFallback(openStatesFeed, { params: { per_page: 20 } }), true);
  assert.equal(shouldUseLiveFallback(openStatesFeed, { params: { q: 'noncompete', per_page: 3 } }), false);
  assert.equal(shouldUseLiveFallback(openStatesFeed, { params: { state: 'NY' } }), false);
  assert.equal(shouldUseLiveFallback(rulemakingFeed, { params: { state: 'TX' } }), false);
  assert.equal(shouldUseLiveFallback(searchFeed, {}), true);
  assert.equal(shouldUseLiveFallback(searchFeed, { query: 'breaking' }), true);
  assert.equal(shouldUseLiveFallback(searchFeed, { query: '' }), true);
  assert.equal(shouldUseLiveFallback(searchFeed, { query: 'breaking when:1d' }), true);
  assert.equal(shouldUseLiveFallback(searchFeed, { query: 'accreditation' }), false);
  assert.equal(shouldUseLiveFallback(searchFeed, { query: 'accreditation when:1d' }), false);
  assert.equal(shouldUseLiveFallback(plainFeed, { params: { q: 'noncompete' } }), false);
  assert.equal(shouldUseLiveFallback(plainFeed, { query: 'noncompete' }), true);
  assert.equal(shouldUseLiveFallback({ ...plainFeed, url: 'https://example.test/{{query}}' }, { query: 'noncompete' }), false);
  assert.equal(shouldUseLiveFallback(openStatesFeed, { start: '2026-07-01' }), false);
});

test('OpenStates raw result cache evicts the least recently used entry and clones results', () => {
  resetOpenStatesRawCacheForTest();
  try {
    setOpenStatesCachedRaw('first', { body: 'first', responseHeaders: { etag: 'first' } });
    const firstHit = getOpenStatesCachedRaw('first');
    firstHit.responseHeaders.etag = 'mutated';
    assert.equal(getOpenStatesCachedRaw('first').responseHeaders.etag, 'first');

    if (openStatesCacheEntryCapacity === 1) {
      setOpenStatesCachedRaw('second', { body: 'second' });
      assert.equal(getOpenStatesCachedRaw('first'), null);
      assert.equal(getOpenStatesCachedRaw('second').body, 'second');
      return;
    }

    setOpenStatesCachedRaw('second', { body: 'second' });
    getOpenStatesCachedRaw('first');

    for (let index = 0; index < openStatesCacheEntryCapacity - 2; index += 1) {
      setOpenStatesCachedRaw(`entry-${index}`, { body: String(index) });
    }
    setOpenStatesCachedRaw('overflow', { body: 'overflow' });

    assert.equal(getOpenStatesCachedRaw('second'), null);
    assert.equal(getOpenStatesCachedRaw('first').responseHeaders.etag, 'first');
    assert.equal(getOpenStatesCachedRaw('overflow').body, 'overflow');
  } finally {
    resetOpenStatesRawCacheForTest();
  }
});

test('OpenStates success cache TTL is bounded by the feed freshness contract', () => {
  assert.equal(getOpenStatesSuccessCacheTtl({ ttlMinutes: 120 }), 120 * 60 * 1000);
  assert.equal(getOpenStatesSuccessCacheTtl({ ttlMinutes: 480 }), 6 * 60 * 60 * 1000);
  assert.equal(getOpenStatesSuccessCacheTtl({}), 6 * 60 * 60 * 1000);
});

test('raw structured content parses JSON content regardless of requested text format', () => {
  const structured = buildRawStructuredContent({
    sourceId: 'congress-hearings',
    feed: {
      id: 'congress-hearings',
      url: 'https://api.congress.gov/v3/hearing?format=json&limit=20'
    },
    result: {
      contentType: 'application/json',
      fetchedUrl: 'https://api.congress.gov/v3/hearing?format=json&limit=20&api_key=REDACTED',
      body: '{"hearings":[{"jacketNumber":62972}]}',
      responseHeaders: null,
      fallbackUsed: false,
      proxyUsed: null
    },
    responseFormat: 'text'
  });

  assert.deepEqual(structured.data, { hearings: [{ jacketNumber: 62972 }] });
  assert.equal(structured.body, '{"hearings":[{"jacketNumber":62972}]}');
});

test('smart search honors explicit gov category before news fallback', () => {
  const selected = selectSmartFeeds({
    query: 'senate hearing',
    categories: ['gov'],
    maxSources: 8
  });

  assert.ok(selected.length > 0);
  assert.equal(selected.every((entry) => entry.category === 'gov'), true);
  assert.equal(selected.some((entry) => entry.id === 'google-news-search'), false);
});

test('smart search only filters non-query feeds for explicit constrained searches', () => {
  const congressFeed = { id: 'congress-hearings', category: 'gov', supportsQuery: false };

  assert.equal(shouldFilterSmartFeedLocally({
    feed: congressFeed,
    query: 'what happened in Congress today',
    categories: undefined,
    sources: undefined
  }), false);
  assert.equal(shouldFilterSmartFeedLocally({
    feed: congressFeed,
    query: 'postal products',
    categories: ['gov'],
    sources: undefined
  }), true);
  assert.equal(shouldFilterSmartFeedLocally({
    feed: { ...congressFeed, supportsQuery: true },
    query: 'postal products',
    categories: ['gov'],
    sources: undefined
  }), false);
});

test('money flow entity matching uses aliases, word tokens, and relevance scores', () => {
  const capella = buildMoneyQueryProfile('Capella University');
  const capellaMatch = findBestMoneyNameMatch(capella, 'CAPELLA EDUCATION COMPANY');
  assert.ok(capellaMatch);
  assert.equal(capellaMatch.name, 'CAPELLA EDUCATION COMPANY');

  const strategic = buildMoneyQueryProfile('Strategic Education');
  assert.equal(findBestMoneyNameMatch(strategic, 'STRATEGIC DEFENSE LLC'), null);
  assert.equal(findBestMoneyNameMatch(strategic, 'STRATEGIC EDUCATION RESEARCH PARTNERSHIP INSTITUTE'), null);
  assert.ok(findBestMoneyNameMatch(strategic, 'STRATEGIC EDUCATION INC'));
});

test('money flow umbrella aliases expand from data-driven mappings', () => {
  const expectedExpansion = {
    umbrella: 'Strategic Education',
    expandedTo: [
      'STRAYER UNIVERSITY, LLC',
      'STRAYER UNIVERSITY',
      'CAPELLA EDUCATION COMPANY',
      'CAPELLA UNIVERSITY',
      'STRATEGIC EDUCATION, INC.'
    ]
  };

  assert.deepEqual(resolveMoneyAliasExpansion('SEI'), expectedExpansion);

  const profile = buildMoneyQueryProfile('Strategic Education');
  assert.deepEqual(profile.aliasExpansion, expectedExpansion);
  assert.ok(findBestMoneyNameMatch(profile, 'STRAYER UNIVERSITY, LLC'));
  assert.ok(findBestMoneyNameMatch(profile, 'CAPELLA EDUCATION COMPANY'));
  assert.equal(findBestMoneyNameMatch(profile, 'STRATEGIC DEFENSE LLC'), null);
});

test('money flow explicit entities bypass umbrella aliases', () => {
  const profile = buildMoneyQueryProfile('Strategic Education', {
    entities: ['Example Legal Entity LLC']
  });

  assert.deepEqual(profile.aliasExpansion, {
    umbrella: 'Strategic Education',
    expandedTo: ['Example Legal Entity LLC'],
    explicit: true
  });
  assert.deepEqual(profile.searchTerms, ['Example Legal Entity LLC']);
  assert.ok(findBestMoneyNameMatch(profile, 'EXAMPLE LEGAL ENTITY, LLC'));
  assert.equal(findBestMoneyNameMatch(profile, 'STRAYER UNIVERSITY, LLC'), null);
});

test('money flow match modes and minScore tune word-boundary matching', () => {
  const normal = buildMoneyQueryProfile('Strategic Education');
  const loose = buildMoneyQueryProfile('Strategic Education', { matchMode: 'loose', minScore: 50 });

  assert.equal(normal.matchMode, 'normal');
  assert.equal(normal.matchThreshold, 0.66);
  assert.equal(findBestMoneyNameMatch(normal, 'STRATEGIC EDUCATION RESEARCH PARTNERSHIP INSTITUTE'), null);
  assert.ok(findBestMoneyNameMatch(loose, 'STRATEGIC EDUCATION RESEARCH PARTNERSHIP INSTITUTE'));
  assert.equal(findBestMoneyNameMatch(loose, 'STRATEGIC DEFENSE LLC'), null);
});

test('money flow entity matching deeply flattens contribution item name arrays', () => {
  const profile = buildMoneyQueryProfile('Microsoft');
  const match = findBestMoneyNameMatch(profile, [['Microsoft Corporation PAC']]);

  assert.ok(match);
  assert.equal(match.name, 'Microsoft Corporation PAC');
  assert.equal(match.score, 0.667);
  assert.equal(findBestMoneyNameMatch(profile, 'Microsoft Research Partnership Institute'), null);
});

test('money flow LDA normalized items retain private contribution match fields', () => {
  const profile = buildMoneyQueryProfile('Second Contributor');
  const item = attachMoneyMatch(profile, {
    source: 'LDA',
    entity: 'First Contributor',
    recipient: 'First Payee',
    registrant: 'Different Registrant',
    moneyMatchFields: [
      ['First Contributor', 'First Payee'],
      ['Second Contributor', 'Second Payee']
    ]
  });

  assert.ok(item);
  assert.equal(item.matchedName, 'Second Contributor');
  assert.equal(item.moneyMatchFields, undefined);
});

test('money flow keyword matches preserve non-entity program results', () => {
  const profile = buildMoneyQueryProfile('airport terminal');
  const item = attachMoneyMatch(profile, {
    source: 'USAspending',
    entity: 'City Transit Authority',
    recipient: 'City Transit Authority',
    keywordMatchFields: ['Airport terminal expansion and safety grant']
  });

  assert.ok(item);
  assert.equal(item.matchedName, 'Airport terminal expansion and safety grant');
  assert.equal(item.matchType, 'keyword');
  assert.equal(item.keywordMatchFields, undefined);

  const strictProfile = buildMoneyQueryProfile('airport terminal', { minScore: 90 });
  assert.equal(attachMoneyMatch(strictProfile, {
    source: 'USAspending',
    entity: 'City Transit Authority',
    recipient: 'City Transit Authority',
    keywordMatchFields: ['Airport terminal expansion and safety grant']
  }), null);
  assert.equal(attachMoneyMatch(buildMoneyQueryProfile('airport terminal', { matchMode: 'strict' }), {
    source: 'USAspending',
    entity: 'City Transit Authority',
    recipient: 'City Transit Authority',
    keywordMatchFields: ['Airport terminal expansion and safety grant']
  }), null);

  const entities = summarizeMoneyEntities([item]);
  assert.equal(entities[0].name, 'CITY TRANSIT AUTHORITY');
  assert.equal(entities[0].sample, 'City Transit Authority');
});

test('money flow USAspending dedupe keeps separate same-award transactions', () => {
  const first = {
    'Award ID': 'FAKE-AWARD-1',
    'Recipient Name': 'Recipient',
    'Action Date': '2026-01-02',
    'Transaction Amount': 100,
    'Transaction Description': 'Base award'
  };
  const second = {
    ...first,
    'Action Date': '2026-02-03',
    'Transaction Amount': 250,
    'Transaction Description': 'Modification'
  };

  assert.notEqual(buildUsaspendingTransactionKey(first), buildUsaspendingTransactionKey(second));
});

test('money flow variant tasks preserve fulfilled sibling results after a rejection', async () => {
  const results = await settleMoneyTasks([
    Promise.resolve({ items: [{ sourceId: 'kept' }] }),
    Promise.reject(new Error('timeout'))
  ]);

  assert.deepEqual(results[0], { items: [{ sourceId: 'kept' }] });
  assert.deepEqual(results[1], { items: [], error: 'timeout' });
});

test('state connector configuration is explicit in catalog metadata', () => {
  const rulemakingFeed = {
    id: 'state-rulemaking',
    requiresConfig: true
  };

  assert.deepEqual(getFeedConfiguration(rulemakingFeed, {}), {
    configured: false,
    requiredEnv: ['STATE_CONNECTOR_BASE_URL', 'STATE_CONNECTOR_API_KEY'],
    optionalEnv: ['STATE_CONNECTOR_KEY_HEADER'],
    coveredStates: ['CA', 'FL', 'MN', 'NC', 'NY', 'TX', 'VA'],
    message: 'State connector provider is not configured.'
  });
  assert.equal(getFeedConfiguration(rulemakingFeed, {
    STATE_CONNECTOR_BASE_URL: 'https://state.example',
    STATE_CONNECTOR_API_KEY: 'secret'
  }).configured, true);
  assert.deepEqual(getStateConnectorCoverage('North Carolina'), { coverageStatus: 'SUPPORTED', requestedState: 'NC' });
  assert.deepEqual(getStateConnectorCoverage('MD'), { coverageStatus: 'UNSUPPORTED', requestedState: 'MD' });
  assert.equal(getStateConnectorCoverage().coverageStatus, 'PARTIAL');

  assert.deepEqual(getFeedConfiguration({ id: 'acled-events', acledMode: 'aggregated', requiresConfig: true }, {}), {
    configured: false,
    requiredEnv: ['ACLED_PROXY'],
    optionalEnv: [],
    message: 'ACLED proxy is not configured.'
  });
  assert.equal(getFeedConfiguration({ id: 'acled-events', acledMode: 'aggregated', requiresConfig: true }, {
    ACLED_PROXY: 'https://acled.example'
  }).configured, true);
});

test('normalizeCsvSignals drops Stooq missing ticker rows', () => {
  const items = normalizeCsvSignals(
    'Symbol,Date,Time,Open,High,Low,Close,Volume\nMONITORING,N/D,N/D,N/D,N/D,N/D,N/D,N/D\n',
    {
      id: 'stooq-quote',
      name: 'Stooq Quote',
      category: 'finance',
      format: 'csv'
    }
  );

  assert.deepEqual(items, []);
});

test('normalizeJsonSignals maps GeoJSON feature properties into signal fields', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      id: 'nc75360036',
      properties: {
        title: 'M 1.2 - 7 km NW of The Geysers, CA',
        url: 'https://earthquake.usgs.gov/earthquakes/eventpage/nc75360036',
        time: 1778683419930,
        updated: 1778683514046,
        status: 'automatic',
        type: 'earthquake'
      },
      geometry: {
        type: 'Point',
        coordinates: [-122.803833007812, 38.8283348083496, 1.8]
      }
    }]
  }), {
    id: 'usgs-quakes-hour',
    name: 'USGS Earthquakes (Past Hour)',
    category: 'disaster',
    format: 'json'
  });

  assert.ok(item);
  assert.equal(item.title, 'M 1.2 - 7 km NW of The Geysers, CA');
  assert.equal(item.url, 'https://earthquake.usgs.gov/earthquakes/eventpage/nc75360036');
  assert.equal(item.publishedAt, 1778683419930);
  assert.deepEqual(item.geo, { lat: 38.8283348083496, lon: -122.803833007812 });
});

const cisaFeed = {
  id: 'cisa-kev', name: 'CISA Known Exploited Vulnerabilities', category: 'cyber', format: 'json',
  url: 'https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json'
};
function cisaFixture(overrides = {}) {
  return {
    cveID: 'CVE-2026-12345', vendorProject: 'Fixture Vendor', product: 'Fixture Gateway',
    vulnerabilityName: 'Fixture authentication bypass', dateAdded: '2026-09-01',
    shortDescription: 'An authentication bypass in the fixture gateway.',
    requiredAction: 'Apply the fixture update.', dueDate: '2026-09-22',
    knownRansomwareCampaignUse: 'Unknown', forensicTriage: 'Yes', notes: 'https://untrusted.example/notes', cwes: ['CWE-287'],
    ...overrides
  };
}
function cisaCatalog(vulnerabilities = []) {
  return { catalogVersion: '2026.09.02', dateReleased: '2026-09-02T12:00:00Z', count: vulnerabilities.length, vulnerabilities };
}

test('CISA normalization maps CVE fields to source-dated signals with fixed official evidence', () => {
  const record = cisaFixture({ url: 'https://untrusted.example/evidence', source: 'Untrusted source' });
  const [item] = normalizeJsonSignals(JSON.stringify(cisaCatalog([record])), cisaFeed);
  assert.equal(item.docId, record.cveID);
  assert.equal(item.title, 'CVE-2026-12345 - Fixture authentication bypass');
  assert.equal(item.summary, 'Fixture Vendor Fixture Gateway - An authentication bypass in the fixture gateway.');
  assert.equal(item.url, 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog');
  assert.equal(item.publishedAt, Date.parse('2026-09-01T00:00:00Z'));
  assert.equal(item.source, cisaFeed.name);
  assert.equal(item.category, 'cyber');
  for (const field of ['cveID', 'vendorProject', 'product', 'vulnerabilityName', 'shortDescription', 'dateAdded', 'requiredAction', 'dueDate', 'knownRansomwareCampaignUse', 'forensicTriage', 'notes', 'cwes']) {
    assert.deepEqual(item[field], record[field], field);
  }
  for (const query of ['cve-2026-12345', 'fixture vendor', 'fixture gateway', 'authentication bypass']) {
    assert.equal(matchesSignalQuery(item, query, cisaFeed), true, query);
  }
  assert.equal(matchesSignalQuery(item, 'unrelated vulnerability', cisaFeed), false);
});

test('CISA valid empty catalogs and malformed records do not fabricate signals', () => {
  for (const payload of [cisaCatalog(), {}, null, [], { vulnerabilities: {} }, { items: [cisaFixture()] }]) {
    assert.deepEqual(normalizeJsonSignals(JSON.stringify(payload), cisaFeed), []);
  }
  assert.deepEqual(normalizeJsonSignals('{"vulnerabilities":', cisaFeed), []);
  const malformed = [null, false, 42, 'CVE-2026-12345', [], {}, { cveID: {} }, { cveID: 'CVE-2026-123' }, { cveID: 'CVE-2026-12345 extra' }];
  const items = normalizeJsonSignals(JSON.stringify(cisaCatalog([...malformed, cisaFixture()])), cisaFeed);
  assert.equal(items.length, 1);
  assert.equal(items[0].cveID, 'CVE-2026-12345');
});

test('CISA forensic triage preserves Yes/No and normalizes missing or invalid values to null', () => {
  const values = ['Yes', 'No', ' \tYes\n ', undefined, null, '', ' \t\n ', {}, 42];
  const records = values.map((forensicTriage, index) => cisaFixture({
    cveID: `CVE-2026-${20000 + index}`,
    forensicTriage
  }));
  const items = normalizeJsonSignals(JSON.stringify(cisaCatalog(records)), cisaFeed);
  assert.equal(items.length, values.length);
  assert.deepEqual(items.map((item) => item.forensicTriage), ['Yes', 'No', 'Yes', null, null, null, null, null, null]);
  assert.equal(new Set(items.map(createItemId)).size, values.length);
});

test('CISA missing or invalid dates stay unknown without consulting the current clock', (t) => {
  t.mock.method(Date, 'now', () => { throw new Error('CISA normalization must not consult the clock'); });
  for (const dateAdded of [undefined, null, '', 'not-a-date', '2026-02-29', '2026-04-31', '2026-13-01', '2026-9-01', '2026-09-01T12:00:00Z', 1788220800000, {}]) {
    const [item] = normalizeJsonSignals(JSON.stringify(cisaCatalog([cisaFixture({ dateAdded, publishedAt: '2026-09-10', updated: '2026-09-11' })])), cisaFeed);
    assert.ok(item);
    assert.equal(item.publishedAt, null, JSON.stringify(dateAdded));
  }
  const [leapDay] = normalizeJsonSignals(JSON.stringify(cisaCatalog([cisaFixture({ dateAdded: '2024-02-29' })])), cisaFeed);
  assert.equal(leapDay.publishedAt, Date.parse('2024-02-29T00:00:00Z'));
});

test('CISA skips incomplete content but retains records with sparse optional fields', () => {
  const incomplete = [
    { cveID: ' cve-2026-12345 ', vulnerabilityName: {}, shortDescription: [], vendorProject: false, cwes: [null, {}, ' CWE-287 ', ''] },
    { cveID: 'CVE-2026-12346', vendorProject: 'Fixture Vendor', product: 'Fixture Gateway' },
    ...['vulnerabilityName', 'shortDescription'].flatMap((field) =>
      [undefined, null, '', ' \t\n ', {}, [], false, 42].map((value) => cisaFixture({ [field]: value })))
  ];
  assert.deepEqual(normalizeJsonSignals(JSON.stringify(cisaCatalog(incomplete)), cisaFeed), []);
  const items = normalizeJsonSignals(JSON.stringify(cisaCatalog([...incomplete, {
    cveID: ' cve-2026-12347 ', vulnerabilityName: ' Fixture vulnerability ',
    shortDescription: ' Fixture description. ', cwes: [null, {}, ' CWE-287 ', '']
  }])), cisaFeed);
  assert.equal(items.length, 1);
  const [sparse] = items;
  assert.equal(sparse.docId, 'CVE-2026-12347');
  assert.equal(sparse.title, 'CVE-2026-12347 - Fixture vulnerability');
  assert.equal(sparse.summary, 'Fixture description.');
  assert.equal(sparse.publishedAt, null);
  assert.equal(sparse.knownRansomwareCampaignUse, null);
  assert.deepEqual(sparse.cwes, ['CWE-287']);
});

test('CISA keeps the full catalog and stable distinct CVE identities across reordering and metadata changes', () => {
  const records = Array.from({ length: 55 }, (_, index) => cisaFixture({ cveID: `CVE-2026-${10000 + index}` }));
  records.push(cisaFixture({ cveID: 'CVE-2026-99999', vulnerabilityName: 'Late catalog match', forensicTriage: undefined }));
  const items = normalizeJsonSignals(JSON.stringify(cisaCatalog(records)), cisaFeed);
  assert.equal(items.length, 56);
  assert.equal(items.filter((item) => matchesSignalQuery(item, 'late catalog match', cisaFeed)).length, 1);
  assert.equal(new Set(items.map(createItemId)).size, 56);
  assert.equal(dedupeSignals([...items, items[0]]).length, 56);
  const revised = normalizeJsonSignals(JSON.stringify(cisaCatalog([...records].reverse().map((record) => ({ ...record, vulnerabilityName: 'Revised title', dateAdded: null, forensicTriage: 'No' })))), cisaFeed);
  assert.deepEqual(revised.map(createItemId).reverse(), items.map(createItemId));
});

test('CISA specialization leaves non-CISA JSON selection and mapping unchanged', () => {
  const otherFeed = { id: 'other-json', name: 'Other JSON', category: 'other' };
  assert.deepEqual(normalizeJsonSignals(JSON.stringify(cisaCatalog([cisaFixture()])), otherFeed), []);
  const [item] = normalizeJsonSignals(JSON.stringify({ items: [{
    title: 'Existing title', summary: 'Existing summary', url: 'https://example.test/item', publishedAt: '2026-08-01T10:00:00Z',
    ...cisaFixture()
  }] }), otherFeed);
  assert.deepEqual(item, {
    title: 'Existing title', summary: 'Existing summary', url: 'https://example.test/item', publishedAt: Date.parse('2026-08-01T10:00:00Z'),
    source: otherFeed.name, category: otherFeed.category, geo: null
  });
});

test('CISA MCP raw, list, search, and get preserve identities, query limits, and provenance', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  const records = Array.from({ length: 55 }, (_, index) => cisaFixture({
    cveID: `CVE-2026-${10000 + index}`,
    forensicTriage: index === 1 ? 'No' : 'Yes'
  }));
  const lateRecord = cisaFixture({ cveID: 'CVE-2026-99999', vulnerabilityName: 'Late catalog match' });
  delete lateRecord.forensicTriage;
  records.push(lateRecord);
  let payload = cisaCatalog(records);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), cisaFeed.url, 'all acquisition remains mocked at the fixed source');
    return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json', etag: '"cisa-fixture"' } });
  });
  const server = buildMcpServer();
  const client = new Client({ name: 'cisa-contract-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const raw = await call('raw.fetch', { sourceId: 'cisa-kev', format: 'json' });
  assert.deepEqual(raw.data, payload);
  assert.equal(raw.fetchedUrl, cisaFeed.url);
  assert.equal(raw.fallbackUsed, false);
  assert.equal(raw.proxyUsed, null);
  assert.equal(raw.warning, null);
  const listed = await call('signals.list', { sourceId: 'cisa-kev' });
  assert.equal(listed.items.length, 56);
  assert.equal(listed.items[0].forensicTriage, 'Yes');
  assert.equal(listed.items[1].forensicTriage, 'No');
  assert.equal(listed.items[55].forensicTriage, null);
  assert.equal(listed.fetchedUrl, raw.fetchedUrl);
  assert.equal(listed.fallbackUsed, false);
  assert.equal(listed.warning, null);
  // Existing non-state list queries are unfiltered; local query filtering belongs to smart search.
  const limited = await call('signals.list', { sourceId: 'cisa-kev', query: 'Late catalog match', limit: 2 });
  assert.deepEqual(limited.items, listed.items.slice(0, 2));
  const all = await call('search.smart', { sources: ['cisa-kev'], perSourceLimit: 100, totalLimit: 100 });
  assert.deepEqual(all.signals.map((item) => item.id), listed.items.map((item) => item.id));
  assert.equal(all.signals[1].forensicTriage, 'No');
  const searched = await call('search.smart', { sources: ['cisa-kev'], query: 'CVE-2026-99999', perSourceLimit: 1, totalLimit: 1 });
  assert.equal(searched.signals.length, 1);
  assert.equal(searched.signals[0].id, listed.items[55].id);
  assert.equal(searched.signals[0].forensicTriage, null);
  assert.equal(searched.sourcesChecked[0].count, 1);
  payload = cisaCatalog([...records].reverse());
  const found = await call('signals.get', { sourceId: 'cisa-kev', id: searched.signals[0].id });
  assert.deepEqual(found.item, listed.items[55]);
  assert.equal(found.fallbackUsed, false);
  const unmatched = await call('search.smart', { sources: ['cisa-kev'], query: 'unrelated vulnerability' });
  assert.equal(unmatched.signals.length, 0);
  assert.equal(unmatched.sourcesChecked[0].ok, true);
  payload = cisaCatalog();
  assert.deepEqual((await call('raw.fetch', { sourceId: 'cisa-kev', format: 'json' })).data, payload);
  assert.deepEqual((await call('signals.list', { sourceId: 'cisa-kev' })).items, []);
  const empty = await call('search.smart', { sources: ['cisa-kev'] });
  assert.deepEqual(empty.signals, []);
  assert.equal(empty.sourcesChecked[0].ok, true);
  assert.equal((await call('signals.get', { sourceId: 'cisa-kev', id: searched.signals[0].id })).item, null);
});

const nwsFeed = { id: 'nws-alerts', name: 'NWS Alerts (US)', category: 'weather', format: 'json', url: 'https://api.weather.gov/alerts/active' };
function nwsFixture(overrides = {}) {
  return {
    type: 'Feature',
    id: 'https://api.weather.gov/alerts/fixture-nc',
    geometry: { type: 'Polygon', coordinates: [[[-83, 35], [-82, 35], [-82, 36], [-83, 35]]] },
    properties: {
      id: 'urn:fixture:nc', event: 'Flood Warning', headline: 'Flood Warning for Buncombe',
      description: 'Fixture warning description.', instruction: 'Fixture action.',
      status: 'Actual', messageType: 'Alert', severity: 'Severe', urgency: 'Immediate', certainty: 'Observed',
      sent: '2026-09-04T12:00:00-04:00', effective: '2026-09-04T12:05:00-04:00', expires: '2026-09-04T14:00:00-04:00',
      areaDesc: 'Buncombe', geocode: { UGC: ['NCC021'] }, affectedZones: ['https://api.weather.gov/zones/county/NCC021'],
      ...overrides
    }
  };
}

test('NWS normalization preserves alert details, polygons, source timestamps, and state search', () => {
  const feature = nwsFixture();
  const [item] = normalizeJsonSignals(JSON.stringify({ features: [feature] }), nwsFeed);
  assert.equal(item.title, feature.properties.headline);
  assert.equal(item.url, feature.id);
  assert.equal(item.docId, feature.properties.id);
  assert.equal(item.publishedAt, Date.parse(feature.properties.sent));
  assert.equal(item.expires, feature.properties.expires);
  assert.equal(item.instruction, feature.properties.instruction);
  assert.equal(item.severity, 'Severe');
  assert.equal(item.status, 'Actual');
  assert.deepEqual(item.geometry, feature.geometry);
  assert.equal(item.geo, null, 'do not turn a polygon into a fabricated point');
  assert.deepEqual(item.jurisdictionCodes, ['NC']);
  assert.deepEqual(item.jurisdictionNames, ['North Carolina']);
  assert.equal(matchesSignalQuery(item, 'north carolina', nwsFeed), true);
  assert.equal(matchesSignalQuery(item, 'buncombe', nwsFeed), true);
  assert.equal(matchesSignalQuery(item, 'california', nwsFeed), false);
  assert.equal(shouldFilterSmartFeedLocally({ feed: nwsFeed, query: 'North Carolina' }), true);
});

test('NWS searches include records beyond the generic first-50 cap and suppress test alerts', () => {
  const features = Array.from({ length: 55 }, (_, index) => nwsFixture({ id: `urn:fixture:${index}`, areaDesc: 'Virginia', geocode: { UGC: ['VAC001'] }, affectedZones: [] }));
  features.push(nwsFixture(), nwsFixture({ status: 'Test' }), nwsFixture({ status: 'Exercise' }));
  const items = normalizeJsonSignals(JSON.stringify({ features }), nwsFeed);
  assert.equal(items.length, 56);
  assert.equal(items.filter((item) => matchesSignalQuery(item, 'north carolina', nwsFeed)).length, 1);
  assert.equal(items.filter((item) => matchesSignalQuery(item, 'alaska', nwsFeed)).length, 0);
  assert.deepEqual(normalizeJsonSignals('{"features":[]}', nwsFeed), []);
});

test('NWS missing dates stay unknown, fallback event titles work, and multi-state zones remain searchable', () => {
  const [item] = normalizeJsonSignals(JSON.stringify({ features: [nwsFixture({
    headline: null, sent: 'bad-date', effective: null,
    geocode: { UGC: ['NCC021', 'SCC001'] }, affectedZones: []
  })] }), nwsFeed);
  assert.equal(item.title, 'Flood Warning');
  assert.equal(item.publishedAt, null);
  assert.equal(matchesSignalQuery(item, 'south carolina', nwsFeed), true);
});

test('fire identities and deduplication preserve distinct detections with equal titles and times', () => {
  const fireFeed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster' };
  const rows = [
    { title: 'Fire detection', publishedAt: 1788548983402, source: 'NOAA HMS', latitude: 46.47, longitude: -105.15, summary: 'FRP 10' },
    { title: 'Fire detection', publishedAt: 1788548983402, source: 'NOAA HMS', latitude: 46.48, longitude: -105.16, summary: 'FRP 10' },
    { title: 'Fire detection', publishedAt: 1788548983402, source: 'NOAA HMS', latitude: 46.47, longitude: -105.15, summary: 'FRP 20' }
  ];
  const items = normalizeJsonSignals(JSON.stringify({ items: rows }), fireFeed);
  assert.equal(new Set(items.map(createItemId)).size, 3);
  assert.equal(dedupeSignals([...items, items[0]]).length, 3);
  assert.equal(items[0].source, 'NOAA HMS');
  const reordered = normalizeJsonSignals(JSON.stringify({ items: [...rows].reverse() }), fireFeed);
  assert.deepEqual(reordered.map(createItemId), items.map(createItemId));
  for (const row of rows) {
    const key = JSON.stringify([row.source, null, { lat: row.latitude, lon: row.longitude }, row.publishedAt, null, null, row.summary]);
    assert.ok(items.some((item) => item.observationKey === key), 'existing observation identity is preserved');
  }
});

test('geographic zero coordinates survive while missing coordinates stay missing', () => {
  const items = normalizeJsonSignals(JSON.stringify({ items: [
    { title: 'Zero', latitude: 0, longitude: 0 },
    { title: 'Missing', latitude: null, longitude: null }
  ] }), { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster' });
  assert.deepEqual(items.find((item) => item.title === 'Zero').geo, { lat: 0, lon: 0 });
  assert.equal(items.find((item) => item.title === 'Missing').geo, null);
  assert.ok(items.every((item) => item.publishedAt === null), 'missing acquisition time is not fetch time');
});

test('FIRMS signal selection ranks full JSON snapshots and ties without changing observation identity', () => {
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster' };
  const rows = Array.from({ length: 220 }, (_, index) => ({
    title: 'Fire detection', source: 'NASA FIRMS', latitude: index / 10, longitude: -100,
    publishedAt: '2026-09-22T00:35:00Z', summary: `FRP ${index}`
  }));
  const newest = { ...rows[0], publishedAt: '2026-09-30T13:00:00Z', summary: 'Newest' };
  const unknown = { ...rows[0], publishedAt: '2026-02-30T13:00:00Z' };
  const parse = (items) => normalizeJsonSignals(JSON.stringify({ items }), feed);
  const selected = parse([unknown, ...rows, newest, unknown]);
  assert.equal(selected.length, 200);
  assert.equal(selected[0].publishedAt, Date.parse(newest.publishedAt));
  assert.deepEqual(parse([unknown, newest, ...rows.toReversed(), unknown]), selected);
  assert.deepEqual(parse([...rows.filter((_, i) => i % 2), newest, ...rows.filter((_, i) => !(i % 2))]), selected);
  assert.ok(selected.every((item) => item.publishedAt !== null));
  const [old, undated] = parse([unknown, rows[0]]);
  assert.equal(old.publishedAt, Date.parse('2026-09-22T00:35:00Z'));
  assert.equal(undated.publishedAt, null);
  const valid = parse([...rows, newest]);
  for (const candidates of [
    { publishedAt: 'not-a-date', date: newest.publishedAt },
    { publishedAt: '', date: 'invalid', timestamp: newest.publishedAt },
    { publishedAt: false, timestamp: 'invalid', acquired: newest.publishedAt }
  ]) {
    assert.deepEqual(parse([...rows, { ...newest, ...candidates }]), valid,
      'direct signal normalization also resolves later timestamps before the bound');
  }
});

test('unsupported state connector requests report coverage before any network request', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('should not fetch'); });
  for (const id of ['state-rulemaking', 'state-executive-orders']) {
    const result = await fetchRaw({ id, supportsParams: true, paramStrategy: 'state-code' }, { params: { state: 'MD' } });
    assert.equal(result.error, 'unsupported_state');
    assert.equal(result.coverageStatus, 'UNSUPPORTED');
    assert.match(result.message, /does not cover MD/);
    assert.match(result.message, /CA, FL, MN, NC, NY, TX, VA/);
  }
  const invalid = await fetchRaw({ id: 'state-rulemaking', supportsParams: true, paramStrategy: 'state-code' }, { params: { state: 'not-a-state' } });
  assert.equal(invalid.error, 'invalid_state');
  assert.equal(invalid.coverageStatus, 'INVALID_STATE');
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('supported state zero-result metadata remains bound to the requested state', () => {
  const moduleUrl = new URL('../../gcp/mcp-proxy/server.js', import.meta.url).href;
  const script = `
    let providerState = 'NC';
    globalThis.fetch = async () => new Response(JSON.stringify({
      results: [],
      meta: {
        state: providerState, signalType: 'rulemaking', coverageStatus: 'SUPPORTED', count: 0,
        partial: false, adapterCount: 1, errors: [], coveredStates: ['NC'],
        generatedAt: '2026-09-26T20:00:00Z', verifiedZeroResults: true
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { fetchRaw } = await import(${JSON.stringify(moduleUrl)});
    const feed = { id: 'state-rulemaking', supportsParams: true, paramStrategy: 'state-code', capabilities: ['rulemaking'] };
    const result = await fetchRaw(feed, { params: { state: 'NC' } });
    providerState = 'VA';
    const mismatched = await fetchRaw(feed, { params: { state: 'NC' } });
    console.log(JSON.stringify({ coverageStatus: result.coverageStatus, requestedState: result.requestedState, verifiedZeroResults: result.verifiedZeroResults, fetchedUrl: result.fetchedUrl, mismatchVerified: mismatched.verifiedZeroResults }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, STATE_CONNECTOR_BASE_URL: 'https://connector.example', STATE_CONNECTOR_API_KEY: 'fixture-key' }
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(result.coverageStatus, 'SUPPORTED');
  assert.equal(result.requestedState, 'NC');
  assert.equal(result.verifiedZeroResults, true);
  assert.equal(result.mismatchVerified, false);
  assert.equal(new URL(result.fetchedUrl).searchParams.get('state'), 'NC');
});

test('NASA FIRMS MCP never relays a keyed URL and rejects untrusted sources before transport', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-06T21:00:00Z') });
  const registry = JSON.parse(fs.readFileSync(new URL('../../gcp/mcp-proxy/feeds.json', import.meta.url), 'utf8')).feeds;
  const feed = { ...registry.find(row => row.id === 'nasa-firms'), proxy: ['jina', 'allorigins'] };
  const csv = fs.readFileSync(new URL('./fixtures/firms/noaa20-documentation.csv', import.meta.url), 'utf8');
  const requests = [];
  let scenario;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: String(url), redirect: options.redirect });
    if (String(url).startsWith('https://firms.modaps.eosdis.nasa.gov/')) {
      if (scenario === 'throw' || scenario === 'redirect') throw new TypeError('fake-firms-key transport failure');
      return new Response(scenario === 200 ? csv : 'unavailable', { status: scenario, headers: { 'content-type': 'text/csv' } });
    }
    return new Response('unavailable', { status: 403 });
  });
  for (scenario of [200, 401, 403, 429, 503, 'throw', 'redirect']) {
    requests.length = 0;
    const result = await fetchRaw(feed, { key: 'fake-firms-key', proxy: 'allorigins' });
    const primary = { url: feed.url.replace('{{key}}', 'fake-firms-key'), redirect: 'error' };
    assert.deepEqual(requests.filter(row => row.url.includes('fake-firms-key')), [primary], String(scenario));
    assert.deepEqual(requests.map(row => row.url), scenario === 200 ? [primary.url] : [
      primary.url, registry.find(row => row.id === 'arcgis-hms-fire').url,
      `https://congressionalinsights.github.io/TheSituationRoomAI/data/feeds/nasa-firms.json?ts=${Date.now()}`
    ]);
    assert.equal(JSON.stringify(result).includes('fake-firms-key'), false);
    if (scenario !== 200) assert.ok(result.error);
  }
  for (const url of [feed.url.replace('https:', 'http:'), feed.url.replace('nasa.gov', 'nasa.gov.relay.invalid'), feed.url.replace('/api/area/', '/other/')]) {
    requests.length = 0;
    const result = await fetchRaw({ ...feed, url }, { key: 'fake-firms-key', proxy: 'jina' });
    assert.equal(result.error, 'invalid_source_url');
    assert.deepEqual(requests, []);
  }
  requests.length = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(String(url));
    return new Response('{}', { status: String(url).startsWith('https://fixture.invalid/') ? 503 : 200,
      headers: { 'content-type': 'application/json' } });
  });
  const control = await fetchRaw({ id: 'public-json-fixture', format: 'json', url: 'https://fixture.invalid/public', proxy: 'jina' });
  assert.equal(control.proxyUsed, 'jina');
  assert.deepEqual(requests, ['https://fixture.invalid/public', 'https://r.jina.ai/http://fixture.invalid/public']);
});

test('NASA FIRMS NOAA20 CSV primary preserves normalized JSON, acquisition time and redacted URL', async (t) => {
  const logs = [];
  t.mock.method(console, 'warn', log => logs.push(log));
  const csv = fs.readFileSync(new URL('./fixtures/firms/noaa20-documentation.csv', import.meta.url), 'utf8');
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', requiresKey: true,
    url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/{{key}}/VIIRS_NOAA20_NRT/world/1' };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), feed.url.replace('{{key}}', 'fixture-secret'));
    return new Response(csv, { headers: { 'content-type': 'text/csv' } });
  });
  const result = await fetchRaw(feed, { key: 'fixture-secret' });
  assert.equal(result.error, undefined);
  assert.equal(result.contentType, 'application/json');
  assert.equal(result.fallbackUsed, false);
  assert.equal(result.proxyUsed, null);
  assert.equal(result.fetchedUrl.includes('fixture-secret'), false);
  assert.match(result.fetchedUrl, /\/csv\/REDACTED\//);
  assert.match(result.fetchedUrl, /\/VIIRS_NOAA20_NRT\/world\/1$/);
  const raw = buildRawStructuredContent({ sourceId: feed.id, feed, result, responseFormat: 'json' });
  assert.equal(raw.warning, null);
  assert.deepEqual(raw.data.items.map(item => item.latitude).sort((a, b) => a - b), [-16.28359, -16.2819]);
  assert.equal(raw.data.items[0].publishedAt, Date.parse('2025-06-06T00:01:00Z'));
  assert.equal(raw.data.items[0].source, 'NASA FIRMS');
  assert.equal(raw.data.items[0].satellite, undefined);
  assert.equal(normalizeJsonSignals(result.body, feed).length, 2);
  assert.deepEqual(logs, []);
});

test('NASA FIRMS MCP logs bounded direct failures before NOAA fallback and preserves outward metadata', async (t) => {
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', requiresKey: true,
    url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/{{key}}/VIIRS_NOAA20_NRT/world/1' };
  const logs = [];
  t.mock.method(console, 'warn', log => logs.push(JSON.parse(log)));
  let scenario;
  let primaryRequests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('arcgis')) {
      assert.equal(logs.length, 1, 'the diagnostic precedes the NOAA request');
      return new Response(JSON.stringify({ features: [{
        geometry: { coordinates: [-105, 46] }, properties: { frp: 10 }
      }] }), { headers: { 'content-type': 'application/json' } });
    }
    primaryRequests += 1;
    if (scenario.failure) throw scenario.failure;
    return new Response(scenario.body || 'fixture-secret', {
      status: primaryRequests === 1 ? scenario.status : 502,
      headers: { 'content-type': 'text/csv', 'x-private-key': 'fixture-secret' }
    });
  });
  for (scenario of [
    { status: 401 }, { status: 403 }, { status: 429 }, { status: 503 },
    { status: 200, body: 'Invalid MAP_KEY fixture-secret', errorClass: 'invalid_response',
      payload: { responseFormat: 'csv', schemaRecognized: false, parseCompleted: false, parsedRowCount: 0, normalizedItemCount: null } },
    { status: 200, body: 'latitude,longitude,acq_date,acq_time', errorClass: 'empty_payload',
      payload: { responseFormat: 'csv', schemaRecognized: true, parseCompleted: true, parsedRowCount: 0, normalizedItemCount: 0 } },
    { status: 200, body: 'latitude,longitude,acq_date,acq_time\n999,0,2026-09-22,0035', errorClass: 'empty_payload',
      payload: { responseFormat: 'csv', schemaRecognized: true, parseCompleted: true, parsedRowCount: 1, normalizedItemCount: 0 } },
    { failure: Object.assign(new Error('fixture-secret'), { name: 'AbortError' }), transportCode: 'timeout' },
    { failure: Object.assign(new Error('fixture-secret'), { cause: { code: 'ECONNRESET', message: 'fixture-secret' } }), transportCode: 'ECONNRESET' },
    { failure: Object.assign(new Error('fixture-secret'), { code: 'fixture-secret' }), transportCode: null }
  ]) {
    logs.length = 0;
    primaryRequests = 0;
    const result = await fetchRaw(feed, { key: 'fixture-secret' });
    assert.deepEqual(logs, [{ event: 'firms_primary_failure', feedId: feed.id,
      errorClass: scenario.errorClass || 'fetch_failed', upstreamStatus: scenario.status || null,
      transportCode: scenario.transportCode || null, ...scenario.payload }]);
    assert.equal(JSON.stringify(logs).includes('fixture-secret'), false);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.contentType, 'application/json');
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.proxyUsed, 'arcgis-hms-fire');
    assert.equal(result.responseHeaders, null);
    const raw = buildRawStructuredContent({ sourceId: feed.id, feed, result, responseFormat: 'json' });
    assert.equal(raw.data.items[0].source, 'NOAA HMS');
    assert.equal(raw.data.items[0].publishedAt, null);
    assert.match(raw.warning, /NASA FIRMS unavailable.*NOAA HMS/);
  }
});

test('NASA FIRMS MCP raw, bounded signals, search and get retain the newest tail acquisition', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  const feed = JSON.parse(fs.readFileSync(new URL('../../gcp/mcp-proxy/feeds.json', import.meta.url), 'utf8'))
    .feeds.find((entry) => entry.id === 'nasa-firms');
  const header = 'latitude,longitude,acq_date,acq_time,frp';
  const rows = Array.from({ length: 220 }, (_, index) =>
    `10,-100,2026-09-30,${String(Math.floor(index / 60)).padStart(2, '0')}${String(index % 60).padStart(2, '0')},${index}`);
  rows.push('0,0,2026-09-30,1300,900');
  let primary = [header, ...rows].join('\n');
  let contentType = 'text/csv';
  t.mock.property(process, 'env', { ...process.env, NASA_FIRMS: 'fixture-only-key' });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('firms.modaps')) {
      assert.equal(String(url), feed.url.replace('{{key}}', 'fixture-only-key'));
      return new Response(primary, { headers: { 'content-type': contentType } });
    }
    assert.match(String(url), /arcgis/i, 'only the existing NOAA fallback may be requested');
    return new Response(JSON.stringify({ features: [{
      geometry: { coordinates: [-105, 46] }, properties: { frp: 10 }
    }] }), { headers: { 'content-type': 'application/json' } });
  });
  const server = buildMcpServer();
  const client = new Client({ name: 'firms-freshness-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const raw = await call('raw.fetch', { sourceId: feed.id, format: 'json' });
  assert.equal(raw.data.items.length, 200);
  assert.equal(raw.data.items[0].publishedAt, Date.parse('2026-09-30T13:00:00Z'));
  assert.equal(raw.fallbackUsed, false);
  assert.equal(raw.warning, null);
  assert.equal(JSON.stringify(raw).includes('fixture-only-key'), false);
  const listed = await call('signals.list', { sourceId: feed.id, limit: 25 });
  assert.equal(listed.items.length, 25);
  assert.equal(listed.items[0].publishedAt, raw.data.items[0].publishedAt);
  assert.deepEqual(listed.items[0].geo, { lat: 0, lon: 0 });
  assert.equal(listed.fetchedUrl, raw.fetchedUrl);
  assert.equal(listed.fallbackUsed, false);
  const searched = await call('search.smart', { sources: [feed.id], query: 'FRP 900', perSourceLimit: 1, totalLimit: 1 });
  assert.equal(searched.signals[0].id, listed.items[0].id);
  primary = [header, ...rows.toReversed()].join('\n');
  assert.deepEqual((await call('raw.fetch', { sourceId: feed.id, format: 'json' })).data, raw.data);
  assert.deepEqual((await call('signals.list', { sourceId: feed.id, limit: 25 })).items, listed.items);
  assert.deepEqual((await call('signals.get', { sourceId: feed.id, id: listed.items[0].id })).item, listed.items[0]);
  contentType = 'application/json';
  const jsonRows = Array.from({ length: 220 }, (_, index) => ({
    latitude: 10, longitude: -100, acq_date: '2026-09-30',
    acq_time: `${String(Math.floor(index / 60)).padStart(2, '0')}${String(index % 60).padStart(2, '0')}`, frp: index
  }));
  for (const candidates of [
    { publishedAt: 'not-a-date', date: '2026-09-30T13:00:00Z' },
    { publishedAt: '', date: 'invalid', timestamp: '2026-09-30T13:00:00Z' },
    { publishedAt: false, date: null, timestamp: 'invalid', acquired: '2026-09-30T13:00:00Z' }
  ]) {
    const recovered = { latitude: 0, longitude: 0, frp: 900, ...candidates };
    for (const items of [[...jsonRows, recovered], [recovered, ...jsonRows.toReversed()]]) {
      primary = JSON.stringify({ items });
      const aliasRaw = await call('raw.fetch', { sourceId: feed.id, format: 'json' });
      assert.deepEqual(aliasRaw.data, raw.data, 'JSON aliases retain the same bounded raw acquisitions as CSV');
      assert.equal(aliasRaw.fallbackUsed, false);
      assert.equal(aliasRaw.warning, null);
      assert.deepEqual((await call('signals.list', { sourceId: feed.id, limit: 25 })).items, listed.items,
        'recovered timestamps retain observation identities');
      assert.deepEqual((await call('signals.get', { sourceId: feed.id, id: listed.items[0].id })).item, listed.items[0]);
    }
  }
  contentType = 'text/csv';
  primary = [header, ...rows, '0,0,2026-09-30,1400,"unfinished'].join('\n');
  const fallbackRaw = await call('raw.fetch', { sourceId: feed.id, format: 'json' });
  assert.equal(fallbackRaw.fallbackUsed, true);
  assert.equal(fallbackRaw.proxyUsed, 'arcgis-hms-fire');
  assert.match(fallbackRaw.warning, /NASA FIRMS unavailable.*NOAA HMS/);
  assert.equal(fallbackRaw.data.items[0].publishedAt, null);
  const fallbackList = await call('signals.list', { sourceId: feed.id, limit: 25 });
  assert.equal(fallbackList.items[0].source, 'NOAA HMS');
  assert.equal(fallbackList.items[0].publishedAt, null);
  assert.equal(fallbackList.fallbackUsed, true);
  assert.equal(fallbackList.warning, fallbackRaw.warning);
  const foundFallback = await call('signals.get', { sourceId: feed.id, id: fallbackList.items[0].id });
  assert.deepEqual(foundFallback.item, fallbackList.items[0]);
});

test('NASA FIRMS invalid or empty CSV retains NOAA fallback attribution and warnings', async (t) => {
  let primary = 'latitude,longitude,acq_date,acq_time';
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('firms.modaps')) return new Response(primary, { headers: { 'content-type': 'text/csv' } });
    assert.match(String(url), /arcgis/i);
    return new Response(JSON.stringify({ features: [{
      geometry: { type: 'Point', coordinates: [-105, 46] }, properties: { frp: 10, acq_date: '2026-09-04' }
    }] }), { headers: { 'content-type': 'application/json' } });
  });
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/fixture-key/VIIRS_NOAA20_NRT/world/1' };
  for (const body of [primary, 'Invalid MAP_KEY', 'latitude,longitude,acq_date,acq_time\n91,0,2026-09-22,0']) {
    primary = body;
    const result = await fetchRaw(feed, {});
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.proxyUsed, 'arcgis-hms-fire');
    assert.equal(result.contentType, 'application/json');
    const raw = buildRawStructuredContent({ sourceId: feed.id, feed, result, responseFormat: 'json' });
    assert.equal(raw.data.items[0].source, 'NOAA HMS');
    assert.match(raw.warning, /NASA FIRMS unavailable.*NOAA HMS/);
  }
});

test('NASA FIRMS unusable CSV without a fallback remains an explicit redacted failure', async (t) => {
  let primary = 'latitude,longitude,acq_date,acq_time';
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('firms.modaps')) return new Response(primary, { headers: { 'content-type': 'text/csv' } });
    return new Response('unavailable', { status: 403 });
  });
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', requiresKey: true,
    url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/{{key}}/VIIRS_SNPP_NRT/world/1' };
  for (const [body, error] of [[primary, 'empty_payload'], ['Invalid MAP_KEY fixture-secret', 'invalid_response']]) {
    primary = body;
    const result = await fetchRaw(feed, { key: 'fixture-secret' });
    assert.equal(result.error, error);
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.body, undefined);
    assert.equal(result.payloadDiagnostic, undefined, 'internal diagnostic counts must not change the public error contract');
    assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
  }
});

test('NASA fire fallback keeps the raw response contract and identifies NOAA substitution', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('firms.modaps')) return new Response('unavailable', { status: 403 });
    return new Response(JSON.stringify({ features: [{ geometry: { type: 'Point', coordinates: [-105, 46] }, properties: { frp: 10, acq_date: '2026-09-04' } }] }), { headers: { 'content-type': 'application/json' } });
  });
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/fixture-key/VIIRS_NOAA20_NRT/world/1' };
  const result = await fetchRaw(feed, {});
  assert.equal(result.error, undefined);
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.proxyUsed, 'arcgis-hms-fire');
  assert.equal(result.httpStatus, 200);
  assert.equal(result.data, undefined, 'raw result fields must not be nested under data');
  const raw = buildRawStructuredContent({ sourceId: feed.id, feed, result, responseFormat: 'json' });
  assert.equal(raw.data.items[0].source, 'NOAA HMS');
  assert.match(raw.warning, /NASA FIRMS unavailable.*NOAA HMS/);
  assert.equal(normalizeJsonSignals(result.body, feed).length, 1);
});

test('published NASA snapshots remain flagged as fallback and retain record attribution', async (t) => {
  let body;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('/data/feeds/nasa-firms.json')) return new Response(JSON.stringify({ body, contentType: 'application/json', httpStatus: 200 }));
    return new Response('unavailable', { status: 403 });
  });
  const feed = { id: 'nasa-firms', name: 'NASA FIRMS', category: 'disaster', format: 'json', url: 'https://firms.modaps.eosdis.nasa.gov/api/area/csv/fixture-key/VIIRS_NOAA20_NRT/world/1' };
  for (const publishedAt of [1788548983402, null]) {
    body = JSON.stringify({ items: [{ title: 'Fire detection', latitude: 40, longitude: -100, source: 'NOAA HMS', publishedAt }] });
    const result = await fetchRaw(feed, {});
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.proxyUsed, 'live-cache');
    const raw = buildRawStructuredContent({ sourceId: feed.id, feed, result, responseFormat: 'json' });
    assert.match(raw.warning, /cache snapshot/);
    assert.equal(raw.data.items[0].source, 'NOAA HMS');
    assert.equal(raw.data.items[0].publishedAt, publishedAt);
    const [signal] = normalizeJsonSignals(result.body, feed);
    assert.equal(signal.source, 'NOAA HMS');
    assert.equal(signal.publishedAt, publishedAt, 'cached unknown acquisitions remain unknown');
    assert.equal(signal.observationKey, JSON.stringify([
      'NOAA HMS', null, { lat: 40, lon: -100 }, publishedAt, null, null, ''
    ]), 'cached observations keep the existing identity tuple');
  }
});

test('malformed NWS responses are failures while a real empty alert set is successful', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
  const bad = await fetchRaw(nwsFeed, {});
  assert.equal(bad.error, 'invalid_response');
  globalThis.fetch.mock.mockImplementation(async () => new Response('{"features":[]}', { headers: { 'content-type': 'application/json' } }));
  const empty = await fetchRaw(nwsFeed, {});
  assert.equal(empty.error, undefined);
  assert.deepEqual(normalizeJsonSignals(empty.body, nwsFeed), []);
});

test('MCP tool calls preserve NWS geography through raw, list, search, and get routes', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ features: [nwsFixture(), nwsFixture({ status: 'Test' })] }), { headers: { 'content-type': 'application/geo+json' } }));
  const server = buildMcpServer();
  const client = new Client({ name: 'signal-contract-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const raw = await call('raw.fetch', { sourceId: 'nws-alerts', format: 'json' });
  assert.equal(raw.data.features.length, 2, 'raw access preserves upstream test messages');
  const listed = await call('signals.list', { sourceId: 'nws-alerts', query: 'North Carolina', limit: 5 });
  assert.equal(listed.items.length, 1);
  assert.deepEqual(listed.items[0].geometry, nwsFixture().geometry);
  const searched = await call('search.smart', { sources: ['nws-alerts'], query: 'North Carolina', totalLimit: 5 });
  assert.equal(searched.signals.length, 1);
  assert.equal(searched.signals[0].id, listed.items[0].id);
  const found = await call('signals.get', { sourceId: 'nws-alerts', id: listed.items[0].id });
  assert.equal(found.item.docId, 'urn:fixture:nc');
  const empty = await call('search.smart', { sources: ['nws-alerts'], query: 'Alaska' });
  assert.equal(empty.signals.length, 0);
  assert.equal(empty.sourcesChecked[0].ok, true);
  const catalog = await call('catalog.sources', { category: 'gov', state: 'NC' });
  assert.equal(catalog.sources.find((source) => source.id === 'state-rulemaking').coverageStatus, 'SUPPORTED');
  assert.equal(catalog.sources.find((source) => source.id === 'state-executive-orders').coverageStatus, 'SUPPORTED');
  const unsupported = await call('signals.list', { sourceId: 'state-rulemaking', params: { state: 'MD' } });
  assert.equal(unsupported.error, 'unsupported_state');
  assert.equal(unsupported.coverageStatus, 'UNSUPPORTED');
  assert.equal(unsupported.requestedState, 'MD');
  const rawUnsupported = await call('raw.fetch', { sourceId: 'state-executive-orders', params: { state: 'MD' } });
  assert.equal(rawUnsupported.coverageStatus, 'UNSUPPORTED');
  const smartUnsupported = await call('search.smart', { sources: ['state-rulemaking'], params: { state: 'MD' } });
  assert.equal(smartUnsupported.sourcesChecked[0].coverageStatus, 'UNSUPPORTED');
});

test('money.flows exposes stateless LDA page arguments through the MCP protocol', async (t) => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const url = new URL(raw); requests++;
    assert.equal(url.hostname, 'lda.gov');
    assert.equal(url.searchParams.get('page_size'), '25');
    return new Response(JSON.stringify({ results: [1, 2].map((id) => ({ filing_uuid: String(id), client: { name: 'Acme' }, income: id })), next: null }), { headers: { 'Content-Type': 'application/json' } });
  });
  const server = buildMcpServer();
  const client = new Client({ name: 'lda-continuation-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const response = await client.callTool({ name: 'money.flows', arguments: { query: 'Acme', start: '2026-01-01', end: '2026-11-03', mode: 'lda_pages', limit: 1 } });
  const data = response.structuredContent;
  assert.equal(data.items.length, 2);
  assert.equal(data.coverage.status, 'lda_page');
  assert.equal(data.ldaTraversal.next.mode, 'lda_pages');
  const rejected = await client.callTool({ name: 'money.flows', arguments: { ...data.ldaTraversal.next, query: 'Other' } });
  assert.equal(rejected.structuredContent.error, 'invalid_cursor');
  assert.equal(requests, 1);
});

test('money.flows MCP schema, text and discovery expose bounded FEC continuation without provider access on malformed cursors', async t => {
  const requireFromProxy = createRequire(new URL('../../gcp/mcp-proxy/server.js', import.meta.url));
  const { Client } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(requireFromProxy.resolve('@modelcontextprotocol/sdk/inMemory.js'));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async raw => {
    const url = new URL(raw); assert.equal(url.hostname, 'api.open.fec.gov'); requests++;
    const index = Number(url.searchParams.get('last_index') || 0);
    return new Response(JSON.stringify({ results: [{ sub_id: String(index + 1), contributor_name: 'Acme', contribution_receipt_amount: index === 0 ? null : -5 }],
      pagination: { last_indexes: { last_index: String(index + 1), last_contribution_receipt_date: '2026-01-01' } } }));
  });
  const server = buildMcpServer(), client = new Client({ name: 'fec-continuation-fixture', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st); await client.connect(ct);
  const listed = (await client.listTools()).tools.find(tool => tool.name === 'money.flows');
  assert.deepEqual(listed.inputSchema.properties.mode.enum, ['sample', 'lda_pages', 'fec_pages', 'fec_employer_pages']);
  const first = await client.callTool({ name: 'money.flows', arguments: { query: 'Acme', start: '2025-01-01', end: '2026-11-03', mode: 'fec_pages', limit: 1 } });
  assert.equal(first.structuredContent.items.length, 3); assert.match(first.content[0].text, /FEC batch/);
  const next = first.structuredContent.fecTraversal.next;
  const second = await client.callTool({ name: 'money.flows', arguments: next });
  assert.equal(second.structuredContent.items[0].sourceId, '4');
  const invalid = await client.callTool({ name: 'money.flows', arguments: { ...next, query: 'Other' } });
  assert.equal(invalid.structuredContent.error, 'invalid_cursor'); assert.equal(requests, 6);
  const employer = await client.callTool({ name: 'money.flows', arguments: {
    query: 'Acme', start: '2025-01-01', end: '2026-11-03', mode: 'fec_employer_pages'
  } });
  assert.deepEqual(employer.structuredContent.items.map(item => item.sourceId), ['1']);
  const employerSecond = await client.callTool({ name: 'money.flows', arguments: employer.structuredContent.fecTraversal.next });
  assert.deepEqual(employerSecond.structuredContent.items.map(item => item.sourceId), ['2']);
  assert.equal(requests, 8);
});

test('Congress committee directory maps names and actual update times only for its own feed', () => {
  const feed = { id: 'congress-committees', name: 'Congress.gov Committees', format: 'json', category: 'gov' };
  const row = { name: 'Committee on Agriculture', updateDate: '2026-10-07T18:23:20Z', url: 'https://api.congress.gov/v3/committee/house/hsag00' };
  const body = JSON.stringify({ committees: [row], pagination: { count: 200 } });
  const items = normalizeJsonSignals(body, feed);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, row.name);
  assert.equal(items[0].url, row.url);
  assert.equal(items[0].publishedAt, Date.parse(row.updateDate));
  assert.deepEqual(normalizeJsonSignals(body, { ...feed, id: 'congress-committee-meetings' }), []);
  assert.deepEqual(normalizeJsonSignals('{"committees":[]}', feed), []);
});
