import { gdacsMachineFallback, gdacsMachineMime, parseGdacsMachineBody, sourceUrl as gdacsMachineUrl } from '../../../gcp/mcp-proxy/gdacs-machine.js';
import {
  callCongressDetail,
  callFeedProxy,
  callMcpTool,
  fetchStaticFeed,
  sanitizeObservedUrl
} from './client.mjs';
import { redactCredentialFields } from './public_payload_safety.mjs';
import { inspectBlsPayload, sanitizeBlsBody } from '../../../gcp/feed-proxy/bls.js';
import { readGdacsPrimaryFailureDiagnostic } from '../../../gcp/feed-proxy/firms-diagnostics.js';
import { createAlert, applyKnownUpstreamQuirks, dedupeAlerts } from './reporting.mjs';
import { summarizeCpiPublication } from './cpi_cadence.mjs';
import { createHash } from 'node:crypto';
import { isTypedSeriesFeed, normalizeTypedSeriesSignals, parseGdeltSeenTime, parseObservationPeriod, parseWarspottingDate } from '../../../gcp/mcp-proxy/signal-normalization.js';

const PRIMARY_ARRAY_PATHS = [
  ['items'],
  ['packages'],
  ['results'],
  ['data'],
  ['states'],
  ['features'],
  ['events'],
  ['alerts'],
  ['vulnerabilities'],
  ['locations'],
  ['records'],
  ['response', 'data'],
  ['response', 'results'],
  ['response', 'items'],
  ['Results', 'Issues'],
  ['Results', 'series', 0, 'data'],
  ['series', 0, 'data'],
  ['series'],
  ['bills'],
  ['reports'],
  ['committeeReports'],
  ['committeeMeetings'],
  ['nominations'],
  ['treaties'],
  ['amendments'],
  ['houseVotes'],
  ['houseRollCallVotes'],
  ['articles']
];

const SKIPPABLE_ERRORS = new Set(['requires_config']);

function getPath(value, path) {
  let current = value;
  for (const key of path) {
    if (current == null) return null;
    current = current[key];
  }
  return current;
}

function coerceTimestamp(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}$/.test(raw)) {
    const parsedMonth = Date.parse(`${raw}-01T00:00:00Z`);
    return Number.isFinite(parsedMonth) ? parsedMonth : null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractTimestamp(item) {
  if (!item || typeof item !== 'object') return null;
  const candidates = [
    item.publishedAt,
    item.published_at,
    item.updatedAt,
    item.updated_at,
    item.updated,
    item.properties?.time,
    item.properties?.updated,
    item.pubDate,
    item.date,
    item.dateIssued,
    item.date_issued,
    item.datetime,
    item.timestamp,
    item.createdAt,
    item.created_at,
    item.dateAdded,
    item.effectiveDate,
    item.effective_date,
    item.latest_action_date,
    item.latest_action_at,
    item.first_action_date,
    item.record_date,
    item.period,
    item.acq_date,
    item.lastModified
  ];
  for (const candidate of candidates) {
    const parsed = coerceTimestamp(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function extractIdentifier(item) {
  if (!item || typeof item !== 'object') return null;
  return item.id
    || item.identifier
    || item.url
    || item.link
    || item.citation
    || item.cveID
    || item.docId
    || item.title
    || item.name
    || item.locationId
    || null;
}

function parseRssSummary(xml = '') {
  const itemCount = (xml.match(/<item\b/gi) || []).length || (xml.match(/<entry\b/gi) || []).length;
  const identifiers = [];
  const titles = [...xml.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)].slice(0, 5);
  for (const match of titles) {
    identifiers.push(match[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim());
  }
  // Channel generation is distinct from the publication/update time of an observation.
  const entries = xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi);
  const dateMatches = Array.from(entries).flatMap(([, , entry]) =>
    Array.from(entry.matchAll(/<(pubDate|updated|published|dc:date)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi), match => match[2]));
  const newestTimestamp = dateMatches
    .map(coerceTimestamp)
    .filter(Boolean)
    .sort((a, b) => b - a)[0] || null;
  return {
    itemCount,
    newestTimestamp,
    identifiers
  };
}

function parseCsvRows(text = '') {
  const rows = [];
  let row = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      const next = text[index + 1];
      if (inQuotes && next === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === ',' && !inQuotes) {
      row.push(current);
      current = '';
      continue;
    }
    if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      row.push(current);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      current = '';
      continue;
    }
    current += char;
  }
  if (current.length || row.length) {
    row.push(current);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

function parseCsvSummary(csv = '') {
  const rows = parseCsvRows(String(csv || '').trim());
  if (rows.length < 2) {
    return {
      itemCount: 0,
      newestTimestamp: null,
      identifiers: rows[0] || [],
      sampleItems: []
    };
  }
  const headers = rows[0].map((header) => String(header || '').trim());
  const items = rows.slice(1).map((row) => headers.reduce((acc, header, index) => {
    acc[header] = row[index] || '';
    return acc;
  }, {}));
  const usableItems = items.filter((item) => {
    if (item.Close === 'N/D') return false;
    if (item.Symbol && item.Date && item.Time && item.Close) return true;
    return Object.values(item).some((value) => String(value || '').trim() && value !== 'N/D');
  });
  const newestTimestamp = usableItems
    .map((item) => {
      if (item.Date) {
        const time = item.Time && item.Time !== 'N/D' ? `T${item.Time}Z` : 'T00:00:00Z';
        const parsed = Date.parse(`${item.Date}${time}`);
        if (Number.isFinite(parsed)) return parsed;
      }
      return extractTimestamp(item);
    })
    .filter(Boolean)
    .sort((a, b) => b - a)[0] || null;
  return {
    itemCount: usableItems.length,
    newestTimestamp,
    identifiers: usableItems
      .map((item) => extractIdentifier(item) || item.Symbol)
      .filter(Boolean)
      .slice(0, 5),
    sampleItems: usableItems.slice(0, 10)
  };
}

function parseBody(feed, payload) {
  if (!payload) {
    return { body: null, parseError: 'empty_payload' };
  }
  if (payload.body && typeof payload.body === 'object') {
    return { body: payload.body, parseError: null };
  }
  if (payload.data && typeof payload.data === 'object') {
    return { body: payload.data, parseError: null };
  }
  const bodyText = typeof payload.body === 'string' ? payload.body : '';
  if (feed.format === 'rss') {
    return { body: bodyText, parseError: null };
  }
  if (feed.format === 'csv') {
    return { body: bodyText, parseError: null };
  }
  if (!bodyText) {
    return { body: null, parseError: null };
  }
  try {
    return { body: JSON.parse(bodyText), parseError: null };
  } catch (error) {
    return { body: null, parseError: error.message };
  }
}

function findPrimaryItems(body, feed) {
  if (feed?.id === 'congress-committees' && Array.isArray(body?.committees)) return body.committees;
  if (feed?.id === 'warspotting-losses') return Array.isArray(body?.losses) ? body.losses : [];
  if (Array.isArray(body)) return body;
  for (const path of PRIMARY_ARRAY_PATHS) {
    const value = getPath(body, path);
    if (Array.isArray(value)) return value;
  }
  return [];
}

export function summarizeProxyPayload(feed, payload, transport = {}) {
  const parsed = parseBody(feed, payload);
  const bls = feed.id === 'bls-cpi' ? inspectBlsPayload(parsed.body) : null;
  const body = redactCredentialFields(bls ? JSON.parse(sanitizeBlsBody(parsed.body)) : parsed.body);
  const { parseError } = parsed;
  const errorMessage = redactCredentialFields(payload?.message || transport.error || null);
  if (feed.id === 'gdacs-alerts' && payload?.contentType === gdacsMachineMime) {
    const updates = parseGdacsMachineBody(typeof body === 'string' ? body : JSON.stringify(body));
    return {
      httpStatus: payload.httpStatus ?? transport.status ?? null, error: payload.error || (updates ? null : 'invalid_response'),
      stale: Boolean(payload.stale), fetchedAt: payload.fetchedAt || null, fallback: payload.fallback || null,
      primaryFailure: readGdacsPrimaryFailureDiagnostic(payload.primaryFailure), contentType: payload.contentType,
      rawItemCount: updates?.items.length ?? 0, newestTimestamp: updates?.newestUpdateAt ?? null,
      identifiers: [], sampleItems: [], timeSemantics: 'updated', coverage: updates?.coverage ?? null,
      directMachineFallback: Boolean(updates && payload.fallbackUsed === true && !payload.proxyUsed
        && payload.fallback === gdacsMachineFallback && payload.fetchedUrl === gdacsMachineUrl)
    };
  }
  if (feed.format === 'rss') {
    const rss = parseRssSummary(typeof body === 'string' ? body : '');
    return {
      ...(feed.id === 'gdacs-alerts' ? { primaryFailure: readGdacsPrimaryFailureDiagnostic(payload?.primaryFailure) } : {}),
      httpStatus: payload?.httpStatus ?? transport.status ?? null,
      error: payload?.error || transport.error || null,
      errorMessage,
      stale: Boolean(payload?.stale),
      fetchedAt: payload?.fetchedAt || null,
      fallback: payload?.fallback || null,
      contentType: payload?.contentType || null,
      parseError,
      rawItemCount: rss.itemCount,
      newestTimestamp: rss.newestTimestamp,
      identifiers: rss.identifiers,
      sampleItems: []
    };
  }
  if (feed.format === 'csv') {
    const csv = parseCsvSummary(typeof body === 'string' ? body : '');
    return {
      httpStatus: payload?.httpStatus ?? transport.status ?? null,
      error: payload?.error || transport.error || null,
      errorMessage,
      stale: Boolean(payload?.stale),
      fetchedAt: payload?.fetchedAt || null,
      fallback: payload?.fallback || null,
      contentType: payload?.contentType || null,
      parseError,
      rawItemCount: csv.itemCount,
      newestTimestamp: csv.newestTimestamp,
      identifiers: csv.identifiers,
      sampleItems: csv.sampleItems,
      parsedBody: null
    };
  }

  const typed = isTypedSeriesFeed(feed);
  const items = body ? (typed ? normalizeTypedSeriesSignals(body, feed) : findPrimaryItems(body, feed)) : [];
  const newestTimestamp = items
    .map(item => typed ? item.publishedAt : feed.id === 'warspotting-losses' ? parseWarspottingDate(item?.date) : feed.id === 'gdelt-doc' ? parseGdeltSeenTime(item.seendate)
      : feed.id === 'polymarket-markets' ? coerceTimestamp(item.updatedAt ?? item.updated_at)
        : feed.id === 'congress-house-votes' ? coerceTimestamp(item.updateDate) ?? coerceTimestamp(item.startDate)
        : extractTimestamp(item))
    .filter((stamp) => typed ? stamp !== null : Boolean(stamp))
    .sort((a, b) => b - a)[0] ?? null;
  const identifiers = items
    .map((item) => extractIdentifier(item))
    .filter(Boolean)
    .slice(0, 5);

  return {
    httpStatus: payload?.httpStatus ?? transport.status ?? null,
    error: payload?.error || transport.error || bls?.error || null,
    errorMessage: bls ? bls.message : errorMessage,
    ...(bls ? { apiStatus: bls.apiStatus, apiSuccess: bls.apiSuccess, schemaValid: bls.schemaValid,
      fallbackUsed: Boolean(payload?.fallbackUsed), upstreamHttpStatus: payload?.upstreamHttpStatus || null,
      upstreamError: payload?.upstreamError || null } : {}),
    stale: Boolean(payload?.stale),
    fetchedAt: payload?.fetchedAt || null,
    fallback: payload?.fallback || null,
    contentType: payload?.contentType || null,
    parseError,
    rawItemCount: items.length,
    newestTimestamp,
    identifiers,
    sampleItems: items.slice(0, 10),
    parsedBody: body
  };
}

function summarizeMcpRaw(feed, result) {
  const payload = result?.data || {};
  const rawWrapper = {
    body: payload.body ?? payload.data ?? null,
    data: payload.data ?? null,
    contentType: payload.contentType || null,
    httpStatus: payload.httpStatus || result?.status || null,
    error: payload.error || result?.error || null,
    message: payload.message || result?.message || null,
    primaryFailure: payload.primaryFailure
  };
  const summary = result?.gdacsVerification ?? summarizeProxyPayload(feed, rawWrapper, result || {});
  summary.fetchedUrl = payload.fetchedUrl || null;
  if (summary.fetchedUrl) {
    summary.fetchedUrl = sanitizeObservedUrl(summary.fetchedUrl);
  }
  summary.proxyUsed = payload.proxyUsed || null;
  summary.fallbackUsed = Boolean(payload.fallbackUsed);
  summary.responseHeaders = payload.responseHeaders || null;
  return summary;
}

function typedSignalTimestamp(value) {
  // Typed signal publishedAt is epoch milliseconds, including historical dates.
  return typeof value === 'number' ? (Number.isFinite(value) ? value : null) : coerceTimestamp(value);
}

export function summarizeSignals(result, feed) {
  const payload = result?.data || {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  return {
    error: payload.error || result?.error || null,
    errorMessage: payload.message || result?.message || null,
    count: items.length,
    items,
    newestTimestamp: items
      .map(item => feed?.id === 'gdacs-alerts' && item?.timeSemantics === 'updated'
        ? typedSignalTimestamp(item.updatedAt)
        : feed?.id === 'gdelt-doc' ? typedSignalTimestamp(item?.seenAt)
          : feed?.id === 'polymarket-markets' ? typedSignalTimestamp(item?.updatedAt)
          : isTypedSeriesFeed(feed) ? typedSignalTimestamp(item?.publishedAt) : extractTimestamp(item))
      .filter((stamp) => isTypedSeriesFeed(feed) ? stamp !== null : Boolean(stamp))
      .sort((a, b) => b - a)[0] ?? null,
    identifiers: items
      .map((item) => extractIdentifier(item))
      .filter(Boolean)
      .slice(0, 5),
    fetchedUrl: payload.fetchedUrl || null,
    ...(payload.fetchedUrl ? { fetchedUrl: sanitizeObservedUrl(payload.fetchedUrl) } : {}),
    proxyUsed: payload.proxyUsed || null,
    fallbackUsed: Boolean(payload.fallbackUsed),
    responseHeaders: payload.responseHeaders || null
  };
}

function summarizeStatic(feed, result) {
  if (!result) return { skipped: true };
  if (result.error) {
    return {
      error: result.error,
      errorMessage: result.error,
      count: 0,
      newestTimestamp: null,
      identifiers: []
    };
  }
  return summarizeProxyPayload(feed, result.data || {}, result);
}

function isDescending(items = []) {
  let previous = null;
  for (const item of items) {
    const stamp = extractTimestamp(item);
    if (!stamp) continue;
    if (previous !== null && stamp > previous) return false;
    previous = stamp;
  }
  return true;
}

function extractStateCode(sampleParams = {}) {
  const raw = sampleParams.jurisdiction || sampleParams.state || sampleParams.jurisdictionCode || '';
  const match = String(raw).match(/state:([a-z]{2})/i);
  if (match) return match[1].toUpperCase();
  return String(raw || '').slice(0, 2).toUpperCase();
}

function hasGeoCoordinates(item) {
  const lat = item?.geo?.lat ?? item?.latitude ?? item?.lat;
  const lon = item?.geo?.lon ?? item?.longitude ?? item?.lon;
  return Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
}

function extractCongressCitations(payload) {
  const data = payload?.data || payload?.parsedBody || payload || {};
  const reports = data?.reports || data?.committeeReports || data?.committeeReport || [];
  return Array.isArray(reports)
    ? reports.map((report) => report.citation || report.number || report.title).filter(Boolean).slice(0, 5)
    : [];
}

async function evaluateCommitteeReportSortHealth(base, timeoutMs) {
  const descUrl = 'https://api.congress.gov/v3/committee-report?format=json&limit=20&sort=updateDate+desc';
  const ascUrl = 'https://api.congress.gov/v3/committee-report?format=json&limit=20&sort=updateDate+asc';
  const [desc, asc] = await Promise.all([
    callCongressDetail(base, descUrl, timeoutMs),
    callCongressDetail(base, ascUrl, timeoutMs)
  ]);
  if (!desc.ok || !asc.ok || desc.error || asc.error) {
    return {
      ok: false,
      message: 'Unable to verify committee report sort health.'
    };
  }
  const descTop = extractCongressCitations(desc.data);
  const ascTop = extractCongressCitations(asc.data);
  const same = JSON.stringify(descTop) === JSON.stringify(ascTop) && descTop.length > 0;
  return {
    ok: !same,
    message: same ? 'Committee report asc/desc top citations are identical.' : null,
    descTop,
    ascTop
  };
}

export function compareStaticSnapshot(entry, liveSummary, staticSummary) {
  if (!staticSummary || staticSummary.skipped) return null;
  if (staticSummary.error) {
    return createAlert({
      feedId: entry.id,
      regressionClass: 'static-snapshot-unavailable',
      severity: 'warning',
      message: 'Published static snapshot could not be fetched.',
      metadata: { identity: 'static-snapshot' }
    });
  }
  if (liveSummary.rawItemCount > 0 && staticSummary.rawItemCount === 0) {
    return createAlert({
      feedId: entry.id,
      regressionClass: 'static-snapshot-empty',
      severity: 'warning',
      message: 'Live feed has data but the published static snapshot is empty.',
      metadata: { identity: 'static-empty' }
    });
  }
  if (liveSummary.newestTimestamp && staticSummary.newestTimestamp) {
    const ageDeltaMinutes = (liveSummary.newestTimestamp - staticSummary.newestTimestamp) / (1000 * 60);
    if (ageDeltaMinutes > entry.freshnessWindowMinutes) {
      const staticSnapshotLagWindowMinutes = Number(entry.staticSnapshotLagWindowMinutes || entry.freshnessWindowMinutes);
      const withinExpectedLag = Number.isFinite(staticSnapshotLagWindowMinutes)
        && ageDeltaMinutes <= staticSnapshotLagWindowMinutes;
      return createAlert({
        feedId: entry.id,
        regressionClass: 'static-snapshot-stale',
        severity: withinExpectedLag ? 'info' : 'warning',
        message: 'Published static snapshot lags live data beyond the feed freshness window.',
        metadata: {
          identity: 'static-stale',
          ageDeltaMinutes: Math.round(ageDeltaMinutes),
          staticSnapshotLagWindowMinutes
        }
      });
    }
  }
  return null;
}

function typedSeriesReference(entry, proxySummary, rawSummary) {
  if (!isTypedSeriesFeed(entry)) return null;
  // Raw MCP data is the closest acquisition boundary to normalized MCP output.
  const healthy = [rawSummary, proxySummary].find((summary) => summary
    && !summary.error && !summary.parseError && summary.rawItemCount > 0
    && summary.parsedBody && (!summary.httpStatus || summary.httpStatus === 200));
  if (!healthy) return null;
  const observations = normalizeTypedSeriesSignals(healthy.parsedBody, entry);
  return { summary: healthy, byKey: new Map(observations.map((item) => [item.observationKey, item])) };
}

function signalObservationTimestamp(item, entry) {
  const period = String(item.period ?? '');
  if (entry.id === 'bls-cpi') {
    return /^\d{4}-M(?:0[1-9]|1[0-2])$/.test(period)
      ? parseObservationPeriod(`${period.slice(0, 4)}-${period.slice(6)}`) : null;
  }
  const date = /^\d{8}$/.test(period) ? `${period.slice(0, 4)}-${period.slice(4, 6)}-${period.slice(6)}`
    : /^\d{6}$/.test(period) ? `${period.slice(0, 4)}-${period.slice(4)}` : period;
  return parseObservationPeriod(date);
}

export function inspectTypedSeriesSignals(entry, signalSummary, rawSummary = null, proxySummary = null) {
  const reference = typedSeriesReference(entry, proxySummary, rawSummary);
  const items = Array.isArray(signalSummary?.items) ? signalSummary.items : [];
  const ids = new Set();
  let invalidCount = 0;
  let fabricatedCount = 0;
  let matchedCount = 0;
  let availabilityLossCount = 0;
  let availableCount = 0;
  const rawAvailableCount = reference ? [...reference.byKey.values()].filter((item) => item.valueStatus === 'available').length : 0;
  const usableTimestamps = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidCount += 1;
      continue;
    }
    const key = JSON.stringify([entry.id, item.seriesId, item.period]);
    const id = createHash('sha1').update(key).digest('hex').slice(0, 12);
    const expected = reference?.byKey.get(key);
    if (expected) matchedCount += 1;
    if (expected?.valueStatus === 'available' && item.valueStatus === 'unavailable') availabilityLossCount += 1;
    // Independent acquisitions may contain different periods or revised values.
    // Reuse the typed mapper to check the list's own value representation.
    const intrinsic = normalizeTypedSeriesSignals(entry.id === 'bls-cpi'
      ? { Results: { series: [{ seriesID: item.seriesId, data: [{ year: item.year, period: item.periodCode, value: item.rawValue }] }] } }
      : { response: { data: [{ series: item.seriesId, period: item.period, value: item.rawValue }] } }, entry)[0];
    const facetsValid = item.facets && typeof item.facets === 'object' && !Array.isArray(item.facets)
      && Object.values(item.facets).every((value) => typeof value === 'string');
    const invalid = typeof item.seriesId !== 'string' || !item.seriesId.trim()
      || typeof item.period !== 'string' || !item.period.trim()
      || item.sourceId !== entry.id || item.id !== id || item.observationKey !== key || ids.has(item.id)
      || typeof item.title !== 'string' || !item.title.trim() || item.title === 'Untitled'
      || typeof item.summary !== 'string' || !item.summary.trim()
      || typeof item.description !== 'string' || !facetsValid
      || !(item.units === null || (typeof item.units === 'string' && item.units.trim()))
      || !Object.hasOwn(item, 'rawValue') || !(item.rawValue === null || typeof item.rawValue === 'string' || Number.isFinite(item.rawValue))
      || !Object.hasOwn(item, 'value') || item.value !== intrinsic?.value || item.valueStatus !== intrinsic?.valueStatus
      || (entry.id === 'bls-cpi' ? item.seriesID !== item.seriesId || item.period !== intrinsic?.period : item.series !== item.seriesId)
      || (expected && (item.description !== expected.description || item.units !== expected.units
        || Object.keys(item.facets || {}).length !== Object.keys(expected.facets).length
        || Object.entries(expected.facets).some(([name, value]) => item.facets?.[name] !== value)));
    ids.add(item.id);
    if (invalid) invalidCount += 1;
    const timestamp = signalObservationTimestamp(item, entry);
    const monthly = entry.id === 'bls-cpi' ? /^\d{4}-M(?:0[1-9]|1[0-2])$/.test(item.period)
      : /^(?:\d{4}-\d{2}|\d{6})$/.test(item.period);
    const observationDate = timestamp === null ? null : new Date(timestamp).toISOString().slice(0, monthly ? 7 : 10);
    const periodType = monthly ? 'monthly' : entry.id === 'bls-cpi'
      ? /^\d{4}-M13$/.test(item.period) ? 'annual-average' : 'unknown'
      : /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(item.period) ? 'date' : 'unknown';
    const fabricated = item.publishedAt !== timestamp || item.observationDate !== observationDate || item.periodType !== periodType;
    if (fabricated) fabricatedCount += 1;
    if (!invalid && !fabricated && item.valueStatus === 'available') {
      availableCount += 1;
      if (timestamp !== null) usableTimestamps.push(timestamp);
    }
  }
  return {
    invalidCount,
    fabricatedCount,
    empty: items.length === 0,
    newestTimestamp: usableTimestamps.sort((a, b) => b - a)[0] ?? null,
    rawNewestTimestamp: reference?.summary.newestTimestamp ?? null,
    comparison: {
      status: !reference ? 'unavailable' : matchedCount === items.length && !availabilityLossCount ? 'complete' : 'partial',
      matchedCount,
      unmatchedCount: items.length - matchedCount,
      availabilityLossCount,
      availableCount,
      rawAvailableCount,
      rawItemCount: reference?.summary.rawItemCount ?? null
    }
  };
}

export function evaluateInvariant(name, context) {
  const { entry, proxySummary, rawSummary, signalSummary } = context;
  const payloadSummary = proxySummary.error
    ? (rawSummary.error ? null : rawSummary)
    : proxySummary;
  switch (name) {
    case 'feed-fetch':
      if (proxySummary.error && !SKIPPABLE_ERRORS.has(proxySummary.error)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'feed-fetch-failed',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: proxySummary.errorMessage || proxySummary.error,
          metadata: { identity: 'feed-fetch' }
        });
      }
      return null;
    case 'signal-normalization':
      if (signalSummary.error && !SKIPPABLE_ERRORS.has(signalSummary.error)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'signal-normalization-failed',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: signalSummary.errorMessage || signalSummary.error,
          metadata: { identity: 'signals' }
        });
      }
      if (entry.id === 'congress-committees' && !signalSummary.error && signalSummary.count === 0
        && rawSummary.httpStatus === 200 && !rawSummary.error && !rawSummary.parseError
        && Array.isArray(rawSummary.parsedBody?.committees)
        && rawSummary.parsedBody.committees.some(row => typeof row?.name === 'string' && row.name.trim())) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'signal-normalization-unusable',
          severity: 'warning',
          message: 'MCP raw returned named committees but signals returned none.',
          metadata: { identity: 'committee-signals', rawItemCount: rawSummary.rawItemCount, signalCount: 0 }
        });
      }
      if (!signalSummary.error) {
        const typed = isTypedSeriesFeed(entry) ? inspectTypedSeriesSignals(entry, signalSummary, rawSummary, proxySummary) : null;
        if (typed && (typed.invalidCount || (typed.empty && typed.comparison.status !== 'unavailable'))) {
          return createAlert({
            feedId: entry.id,
            regressionClass: 'signal-normalization-unusable',
            severity: entry.tier === 'core' ? 'critical' : 'warning',
            message: 'Typed series normalized output is empty or violates its observation contract.',
            metadata: { identity: 'typed-signals', ...typed.comparison, invalidCount: typed.invalidCount, signalCount: signalSummary.count }
          });
        }
        if (typed && (typed.comparison.availabilityLossCount
          || (typed.comparison.rawAvailableCount && !typed.comparison.availableCount))) {
          return createAlert({
            feedId: entry.id,
            regressionClass: 'signal-normalization-availability-degraded',
            severity: 'warning',
            message: 'Returned numeric availability is reduced relative to raw evidence. Independent snapshots may reflect an availability transition; normalization or comparison proof is degraded.',
            metadata: { identity: 'typed-availability', ...typed.comparison, signalCount: signalSummary.count }
          });
        }
      }
      return null;
    case 'freshness': {
      let newest;
      if (isTypedSeriesFeed(entry)) {
        const typed = inspectTypedSeriesSignals(entry, signalSummary, rawSummary, proxySummary);
        if (typed.fabricatedCount) {
          return createAlert({
            feedId: entry.id,
            regressionClass: 'observation-freshness-fabricated',
            severity: entry.tier === 'core' ? 'critical' : 'warning',
            message: 'Normalized publication timestamps do not match source observation periods.',
            metadata: { identity: 'observation-freshness' }
          });
        }
        const publication = context.publication || summarizeCpiPublication(entry, signalSummary, typed, rawSummary, proxySummary);
        if (publication) {
          const findings = {
            'missing': ['cpi-publication-period-missing', 'The scheduled CPI reference period is not observed in usable returned signals; check collection and the current BLS calendar. This does not establish a BLS publication failure.'],
            'unavailable': ['cpi-publication-observation-unavailable', 'No usable monthly observation for the configured CPI series was returned; publication cadence cannot be established.'],
            'unknown-schedule': ['cpi-publication-schedule-unknown', 'The saved BLS calendar does not bracket this check; refresh official schedule evidence before claiming CPI publication freshness.'],
            'unexpected-period': ['cpi-publication-period-unexpected', 'Returned CPI observations are ahead of the saved release calendar; reconcile the schedule or observation evidence. Actual publication time is unknown.']
          };
          const finding = findings[publication.status];
          return finding ? createAlert({
            feedId: entry.id,
            regressionClass: finding[0],
            severity: 'warning',
            message: finding[1],
            metadata: { identity: 'cpi-publication', ...publication }
          }) : null;
        }
        newest = typed.newestTimestamp ?? (typed.empty ? typed.rawNewestTimestamp : null);
        if ((!typed.empty || typed.comparison.status !== 'unavailable') && newest === null) {
          return createAlert({
            feedId: entry.id,
            regressionClass: 'observation-freshness-unknown',
            severity: entry.tier === 'core' ? 'warning' : 'info',
            message: 'Series observations have no known monthly or daily observation date.',
            metadata: { identity: 'observation-freshness' }
          });
        }
      } else if (entry.id === 'foia-api') {
        return signalSummary.count ? createAlert({
          feedId: entry.id, regressionClass: 'observation-freshness-unknown', severity: 'info',
          message: 'FOIA agency components have no source publication timestamps.',
          metadata: { identity: 'observation-freshness' }
        }) : null;
      } else {
        newest = signalSummary.newestTimestamp || payloadSummary?.newestTimestamp
          || (['gdacs-alerts', 'gdelt-doc', 'polymarket-markets', 'warspotting-losses'].includes(entry.id) ? null : payloadSummary?.fetchedAt);
        if (['gdelt-doc', 'polymarket-markets'].includes(entry.id) && !newest && signalSummary.count) {
          return createAlert({
            feedId: entry.id, regressionClass: 'observation-freshness-unknown', severity: 'info',
            message: entry.id === 'gdelt-doc' ? 'GDELT returned articles without valid provider seen times.'
              : 'Polymarket returned markets without valid provider update times.',
            metadata: { identity: 'observation-freshness' }
          });
        }
      }
      if (isTypedSeriesFeed(entry) ? newest === null || newest === undefined || newest === '' : !newest) return null;
      const ageMinutes = (Date.now() - newest) / (1000 * 60);
      if (ageMinutes > entry.freshnessWindowMinutes) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'freshness-window-exceeded',
          severity: entry.tier === 'core' ? 'warning' : 'info',
          message: `Latest data is ${Math.round(ageMinutes)} minutes old.`,
          metadata: { identity: 'freshness' }
        });
      }
      return null;
    }
    case 'rss-structure':
      if (payloadSummary && !payloadSummary.rawItemCount) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'rss-empty',
          severity: entry.tier === 'core' ? 'warning' : 'info',
          message: 'RSS payload returned no items.',
          metadata: { identity: 'rss' }
        });
      }
      return null;
    case 'json-structure':
      if (payloadSummary?.parseError) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'json-parse-failed',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: payloadSummary.parseError,
          metadata: { identity: 'json-parse' }
        });
      }
      return null;
    case 'non-empty':
      if (!signalSummary.count
        && (payloadSummary ? !payloadSummary.rawItemCount : !signalSummary.error)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'empty-payload',
          severity: entry.tier === 'core' ? 'warning' : 'info',
          message: 'No items were returned by the live feed.',
          metadata: { identity: 'empty' }
        });
      }
      return null;
    case 'geojson-features':
      if (payloadSummary
        && (!Array.isArray(payloadSummary.parsedBody?.features) || !payloadSummary.parsedBody.features.length)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'geojson-features-missing',
          severity: entry.tier === 'core' ? 'warning' : 'info',
          message: 'GeoJSON features array missing or empty.',
          metadata: { identity: 'geojson' }
        });
      }
      return null;
    case 'newest-descending':
    case 'descending-update-sort':
      if (!isDescending(signalSummary.items.slice(0, 10))) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'descending-sort-broken',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: 'Recent signal timestamps are not descending.',
          metadata: { identity: 'sort' }
        });
      }
      return null;
    case 'state-param-roundtrip': {
      const expectedState = extractStateCode(entry.sampleParams);
      const mismatched = signalSummary.items
        .slice(0, 10)
        .filter((item) => item.jurisdictionCode && item.jurisdictionCode !== expectedState);
      if (expectedState && mismatched.length) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'state-param-roundtrip',
          severity: 'critical',
          message: `State-filtered results include mismatched jurisdictions for ${expectedState}.`,
          metadata: { identity: expectedState }
        });
      }
      return null;
    }
    case 'eia-response-data':
      if (payloadSummary
        && !Array.isArray(payloadSummary.parsedBody?.response?.data)
        && !Array.isArray(payloadSummary.parsedBody?.series?.[0]?.data)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'eia-response-data',
          severity: 'critical',
          message: 'EIA response is missing response.data or legacy series data.',
          metadata: { identity: 'eia' }
        });
      }
      return null;
    case 'nws-alert-geometry':
      if (payloadSummary
        && !payloadSummary.parsedBody?.features?.some((feature) => feature?.geometry?.coordinates)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'nws-alert-geometry',
          severity: 'critical',
          message: 'NWS alerts payload is missing geometry coordinates.',
          metadata: { identity: 'nws' }
        });
      }
      return null;
    case 'openaq-meta-results':
      if (payloadSummary
        && (!payloadSummary.parsedBody?.meta || !Array.isArray(payloadSummary.parsedBody?.results))) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'openaq-meta-results',
          severity: 'critical',
          message: 'OpenAQ response is missing meta/results.',
          metadata: { identity: 'openaq' }
        });
      }
      return null;
    case 'geo-coordinates':
      if (!signalSummary.items.some((item) => hasGeoCoordinates(item))) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'geo-coordinates-missing',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: 'Expected geospatial coordinates are missing.',
          metadata: { identity: 'geo' }
        });
      }
      return null;
    case 'kev-schema':
      if (payloadSummary
        && (!Array.isArray(payloadSummary.parsedBody?.vulnerabilities)
          || !payloadSummary.parsedBody.vulnerabilities[0]?.cveID)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'kev-schema',
          severity: 'critical',
          message: 'CISA KEV payload is missing vulnerabilities[].cveID.',
          metadata: { identity: 'kev' }
        });
      }
      return null;
    case 'coinpaprika-schema':
      if (payloadSummary
        && (!payloadSummary.parsedBody
          || (payloadSummary.parsedBody.market_cap_usd == null
            && !Array.isArray(payloadSummary.parsedBody?.quotes)
            && !Array.isArray(payloadSummary.parsedBody)))) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'coinpaprika-schema',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: 'CoinPaprika response is missing expected market fields.',
          metadata: { identity: 'coinpaprika' }
        });
      }
      return null;
    case 'nasa-eonet-events':
      if (payloadSummary
        && (!Array.isArray(payloadSummary.parsedBody?.events) || !payloadSummary.parsedBody.events.length)) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'nasa-eonet-events',
          severity: 'critical',
          message: 'NASA EONET response is missing events[].',
          metadata: { identity: 'eonet' }
        });
      }
      return null;
    case 'swpc-solar-wind-contract': {
      if (!payloadSummary) return null;
      const hasRequiredFields = Array.isArray(payloadSummary.parsedBody)
        && payloadSummary.parsedBody.some((item) => (
          item
          && typeof item === 'object'
          && item.time_tag
          && Object.hasOwn(item, 'proton_speed')
        ));
      if (!hasRequiredFields) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'swpc-solar-wind-contract',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: 'NOAA SWPC solar-wind payload is missing time_tag or proton_speed.',
          metadata: { identity: 'swpc-solar-wind' }
        });
      }
      return null;
    }
    case 'swpc-kp-contract': {
      if (!payloadSummary) return null;
      const hasRequiredFields = Array.isArray(payloadSummary.parsedBody)
        && payloadSummary.parsedBody.some((item) => (
          item
          && typeof item === 'object'
          && item.time_tag
          && Object.hasOwn(item, 'kp_index')
          && Object.hasOwn(item, 'estimated_kp')
          && Object.hasOwn(item, 'kp')
        ));
      if (!hasRequiredFields) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'swpc-kp-contract',
          severity: entry.tier === 'core' ? 'critical' : 'warning',
          message: 'NOAA SWPC K-index payload is missing required product fields.',
          metadata: { identity: 'swpc-kp' }
        });
      }
      return null;
    }
    case 'param-acceptance':
      if (proxySummary.error || signalSummary.error) {
        return createAlert({
          feedId: entry.id,
          regressionClass: 'param-acceptance',
          severity: entry.tier === 'core' ? 'warning' : 'info',
          message: 'Parameterized feed request failed.',
          metadata: { identity: 'params' }
        });
      }
      return null;
    default:
      return null;
  }
}

function shouldCompareStatic(entry) {
  return (entry.tier === 'core' || entry.id === 'gdacs-alerts') && !entry.requiresConfig;
}

export function getRawFetchFormat(format) {
  return format === 'rss' || format === 'csv' ? 'text' : 'json';
}

export function getFeedProxyTimeoutMs(entry, options = {}) {
  const monitorTimeoutMs = Number(options.timeoutMs);
  const governingTimeoutMs = Number.isFinite(monitorTimeoutMs) && monitorTimeoutMs > 0
    ? monitorTimeoutMs
    : 30000;
  const entryTimeoutMs = Number(entry.timeoutMs);
  const requestedTimeoutMs = Number.isFinite(entryTimeoutMs) && entryTimeoutMs > 0
    ? entryTimeoutMs
    : governingTimeoutMs;
  return Math.min(governingTimeoutMs, requestedTimeoutMs);
}

export async function auditEntry(entry, options) {
  const timeoutMs = Number(entry.timeoutMs || options.timeoutMs);
  const proxyTransport = await callFeedProxy(
    options.base,
    entry.id,
    entry.sampleParams,
    getFeedProxyTimeoutMs(entry, options)
  );
  const proxySummary = summarizeProxyPayload(entry, proxyTransport.data || {}, proxyTransport);

  const { query, ...params } = entry.sampleParams || {};
  const rawFormat = getRawFetchFormat(entry.format);
  const rawResult = await callMcpTool(options.mcp, 'raw.fetch', {
    sourceId: entry.id,
    ...(query ? { query } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    format: rawFormat
  }, timeoutMs, entry.id === 'gdacs-alerts' ? {
    inspectGdacsRaw: payload => payload?.contentType === gdacsMachineMime
      ? summarizeProxyPayload(entry, payload, { status: 200 }) : null
  } : {});
  const rawSummary = summarizeMcpRaw(entry, rawResult);

  const signalResult = await callMcpTool(options.mcp, 'signals.list', {
    sourceId: entry.id,
    ...(query ? { query } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    limit: 25
  }, timeoutMs);
  const signalSummary = summarizeSignals(signalResult, entry);
  let publication = null;
  if (isTypedSeriesFeed(entry)) {
    const inspection = inspectTypedSeriesSignals(entry, signalSummary, rawSummary, proxySummary);
    signalSummary.comparison = inspection.comparison;
    signalSummary.newestTimestamp = inspection.newestTimestamp;
    publication = summarizeCpiPublication(entry, signalSummary, inspection, rawSummary, proxySummary);
  }

  let staticSummary = { skipped: true };
  if (options.includeStatic && options.staticBase && shouldCompareStatic(entry)) {
    const staticResult = await fetchStaticFeed(options.staticBase, entry.id, timeoutMs);
    staticSummary = summarizeStatic(entry, staticResult);
  }

  const alerts = [];
  for (const invariant of entry.invariants) {
    if (invariant === 'committee-report-sort-health') {
      const sortCheck = await evaluateCommitteeReportSortHealth(options.base, timeoutMs);
      if (!sortCheck.ok) {
        alerts.push(createAlert({
          feedId: entry.id,
          regressionClass: 'committee-report-sort-health',
          severity: 'critical',
          message: sortCheck.message || 'Committee report sort health check failed.',
          metadata: { identity: 'committee-report-sort' }
        }));
      }
      continue;
    }
    const alert = evaluateInvariant(invariant, {
      entry,
      proxySummary,
      rawSummary,
      signalSummary,
      publication
    });
    if (alert) alerts.push(alert);
  }

  if (['nws-alerts', 'noaa-incidentnews'].includes(entry.id)
    && (rawSummary.error || rawSummary.parseError || rawSummary.httpStatus !== 200
      || (!rawSummary.rawItemCount && (proxySummary.rawItemCount || signalSummary.count)))) {
    alerts.push(createAlert({
      feedId: entry.id,
      regressionClass: 'raw-verification-incomplete',
      severity: 'warning',
      message: 'MCP raw verification is incomplete. Check raw transport, parsing and row counts.',
      metadata: { identity: 'raw-verification', rawItemCount: rawSummary.rawItemCount }
    }));
  }

  const gdacsMachineFallbackUsed = entry.id === 'gdacs-alerts' && proxySummary.directMachineFallback;
  const gdacsUpdateAgeMs = gdacsMachineFallbackUsed && proxySummary.newestTimestamp
    ? Date.now() - proxySummary.newestTimestamp : NaN;
  const gdacsCurrentUpdates = gdacsUpdateAgeMs >= 0 && gdacsUpdateAgeMs <= entry.freshnessWindowMinutes * 60_000;
  if (proxySummary.stale || gdacsCurrentUpdates) {
    alerts.push(createAlert({
      feedId: entry.id,
      regressionClass: gdacsCurrentUpdates ? 'primary-feed-degraded' : 'feed-stale',
      severity: 'warning',
      message: gdacsCurrentUpdates
        ? 'GDACS RSS primary is degraded. The official recent-event fallback supplies current updates.'
        : 'Feed proxy returned stale data.',
      metadata: { identity: gdacsCurrentUpdates ? 'gdacs-rss-primary' : 'stale' }
    }));
  }
  if (proxySummary.fallback || rawSummary.fallbackUsed || signalSummary.fallbackUsed) {
    alerts.push(createAlert({
      feedId: entry.id,
      regressionClass: 'fallback-engaged',
      severity: 'warning',
      message: gdacsMachineFallbackUsed
        ? 'The GDACS recent-event API was used. Coverage is limited to the four-day product and up to 100 events.'
        : 'Fallback data path was used for this feed.',
      metadata: { identity: 'fallback' }
    }));
  }
  const staticAlert = compareStaticSnapshot(entry, signalSummary.count ? signalSummary : proxySummary, staticSummary);
  if (staticAlert) alerts.push(staticAlert);

  // Keep upstream status separate from the HTTP status of the transport itself.
  // Successful MCP tools can omit httpStatus. Reject explicit failure or
  // staleness before summarization loses the original envelope flags.
  const supportsDoc = result => result.ok === true && !result.error &&
    !result.data?.error && !result.data?.stale &&
    (result.data?.httpStatus === undefined || result.data.httpStatus === 200);
  const docEvidence = entry.id === 'gdelt-doc' ? {
    proxy: supportsDoc(proxyTransport) ? proxySummary : null,
    raw: supportsDoc(rawResult) ? rawSummary : null,
    signals: supportsDoc(signalResult) ? signalSummary : null,
    feedError: proxySummary.error, signalError: signalSummary.error,
    feedStatus: proxyTransport.data?.httpStatus, signalStatus: signalResult.data?.httpStatus,
    fallback: rawResult.data?.fallbackUsed === true || signalResult.data?.fallbackUsed === true,
    windowMinutes: entry.freshnessWindowMinutes
  } : undefined;
  const normalizedAlerts = dedupeAlerts(alerts.map((alert) => applyKnownUpstreamQuirks(alert, entry.knownUpstreamQuirks, docEvidence)));
  const status = normalizedAlerts.length
    ? normalizedAlerts[0].severity
    : 'ok';

  return {
    feedId: entry.id,
    tier: entry.tier,
    category: entry.category,
    status,
    alerts: normalizedAlerts,
    proxy: proxySummary,
    raw: rawSummary,
    signals: signalSummary,
    ...(publication ? { publication } : {}),
    static: staticSummary
  };
}

export async function runFeedAudit(entries, options) {
  const results = [];
  const queue = [...entries];
  const concurrency = Number(options?.concurrency || 4);

  async function worker() {
    while (queue.length) {
      const entry = queue.shift();
      if (!entry) return;
      results.push(await auditEntry(entry, options));
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length || 1) }, () => worker()));
  return results.sort((a, b) => a.feedId.localeCompare(b.feedId));
}
