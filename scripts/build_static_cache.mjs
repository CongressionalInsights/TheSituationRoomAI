import {
  fetchGdacsMachinePayload, gdacsMachineFallback, gdacsMachineMime, parseGdacsMachineBody, sourceUrl as gdacsMachineUrl
} from '../gcp/mcp-proxy/gdacs-machine.js';
import { mkdir, readFile, writeFile, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { redactCredentialFields, sanitizeEiaBody } from '../analysis/monitor/lib/public_payload_safety.mjs';
import { nasaFirmsCoordinates, normalizeNasaFirmsItems, parseFirmsTimestamp, parseNasaFirmsRows, selectNewestFirmsItems } from './firms-csv.js';
import { getBlsApiError, sanitizeBlsBody } from '../gcp/feed-proxy/bls.js';
import { generateBriefing } from '../gcp/openai-proxy/briefing.js';

const ROOT = process.cwd();
const FEEDS_PATH = join(ROOT, 'data', 'feeds.json');
const OUT_DIR = join(ROOT, 'public', 'data');
const FEED_DIR = join(OUT_DIR, 'feeds');
const TIMEOUT_MS = 12000;
const DEFAULT_LIVE_BASE = 'https://congressionalinsights.github.io/TheSituationRoomAI';
const LIVE_BASE = process.env.SR_LIVE_BASE
  || (process.env.GITHUB_REPOSITORY
    ? `https://${process.env.GITHUB_REPOSITORY.split('/')[0].toLowerCase()}.github.io/${process.env.GITHUB_REPOSITORY.split('/')[1]}`
    : DEFAULT_LIVE_BASE);
const DEFAULT_FEED_PROXY_BASE = 'https://situation-room-feed-382918878290.us-central1.run.app';
const FEED_PROXY_BASE = process.env.SR_FEED_PROXY_BASE || DEFAULT_FEED_PROXY_BASE;
const OPENSKY_PUBLIC_STATES_URL = 'https://opensky-network.org/api/states/all?extended=1';
const OPENSKY_CLIENTID = process.env.OPENSKY_CLIENTID;
const OPENSKY_CLIENTSECRET = process.env.OPENSKY_CLIENTSECRET;
const OPENSKY_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
let openSkyToken = null;
let openSkyTokenExpiresAt = 0;
const seededFeedFallbacks = new Map();
const SEEDED_JSON_FALLBACK_IDS = new Set(['eonet-events', 'nasa-firms', 'transport-opensky']);
const EIA_FEED_IDS = new Set(['energy-eia', 'energy-eia-brent', 'energy-eia-ng']);

const feedsConfig = JSON.parse(await readFile(FEEDS_PATH, 'utf8'));
const appConfig = feedsConfig.app || { defaultRefreshMinutes: 60, userAgent: 'TheSituationRoom/0.1' };

function buildUrl(template, params = {}) {
  let url = template;
  Object.entries(params).forEach(([key, value]) => {
    url = url.replaceAll(`{{${key}}}`, encodeURIComponent(value ?? ''));
  });
  return url;
}

function getUrlTemplateParamNames(template = '') {
  const names = new Set();
  String(template || '').replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_match, name) => {
    names.add(name);
    return '';
  });
  return names;
}

function getRuntimeOnlyParamNames(feed) {
  return new Set(feed?.congressCommitteeBills ? ['congress'] : []);
}

function getCongressDateWindow(congress) {
  const congressNumber = Number.parseInt(String(congress || ''), 10);
  if (!Number.isFinite(congressNumber) || congressNumber < 1) return null;
  const startYear = 1789 + ((congressNumber - 1) * 2);
  return {
    fromDateTime: `${startYear}-01-03T00:00:00Z`,
    toDateTime: `${startYear + 2}-01-03T00:00:00Z`
  };
}

function applyCongressCommitteeDateWindow(url, feed, params = {}) {
  if (!feed?.congressCommitteeBills) return url;
  const window = getCongressDateWindow(params.congress || feed.defaultParams?.congress);
  if (!window) return url;
  const parsed = new URL(url);
  if (!parsed.searchParams.has('fromDateTime')) parsed.searchParams.set('fromDateTime', window.fromDateTime);
  if (!parsed.searchParams.has('toDateTime')) parsed.searchParams.set('toDateTime', window.toDateTime);
  return parsed.toString();
}

function applyProxy(url, proxy) {
  if (!proxy) return url;
  if (proxy === 'allorigins') {
    return `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`;
  }
  if (proxy === 'jina') {
    const stripped = url.replace(/^https?:\/\//, '');
    return `https://r.jina.ai/http://${stripped}`;
  }
  return url;
}

function applyUrlParams(url, params = {}, excludedParamNames = new Set()) {
  if (!url || !params || typeof params !== 'object') return url;
  const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (!entries.length) return url;
  const parsed = new URL(url);
  entries.forEach(([key, value]) => {
    if (excludedParamNames.has(key)) return;
    parsed.searchParams.set(key, String(value));
  });
  return parsed.toString();
}

function normalizeContentType(contentType = '') {
  return String(contentType || '').toLowerCase();
}

function getCongressCommitteeBillRows(data) {
  const committeeBills = data?.['committee-bills'] || data?.committeeBills || {};
  if (Array.isArray(committeeBills?.bills)) return committeeBills.bills;
  if (Array.isArray(data?.bills)) return data.bills;
  return [];
}

function filterCongressCommitteeBillsBody(body, requestedCongress = '') {
  const congress = String(requestedCongress || '').trim();
  if (!congress || typeof body !== 'string' || !body.trim().startsWith('{')) return body;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  const rows = getCongressCommitteeBillRows(parsed);
  if (!rows.length) return body;
  const filtered = rows.filter((entry) => String(entry?.congress || '').trim() === congress);
  const next = { ...parsed, bills: filtered };
  if (parsed['committee-bills']) {
    next['committee-bills'] = {
      ...parsed['committee-bills'],
      bills: filtered,
      count: filtered.length
    };
  }
  if (parsed.committeeBills) {
    next.committeeBills = {
      ...parsed.committeeBills,
      bills: filtered,
      count: filtered.length
    };
  }
  return JSON.stringify(next);
}

function looksLikeHtmlDocument(text = '') {
  const sample = String(text || '').slice(0, 2048).trim().toLowerCase();
  if (!sample) return false;
  return sample.startsWith('<!doctype html')
    || sample.startsWith('<html')
    || sample.includes('<html')
    || sample.includes('<body');
}

function looksLikeXmlFeed(text = '') {
  const sample = String(text || '').slice(0, 4096).trim().toLowerCase();
  if (!sample) return false;
  return sample.startsWith('<?xml')
    || sample.includes('<rss')
    || sample.includes('<feed')
    || sample.includes('<rdf:rdf');
}

function isLikelyRssPayload(contentType = '', body = '') {
  const normalizedType = normalizeContentType(contentType);
  const xmlType = normalizedType.includes('rss')
    || normalizedType.includes('atom')
    || normalizedType.includes('xml');
  if (looksLikeXmlFeed(body)) return true;
  if (xmlType && !looksLikeHtmlDocument(body)) return true;
  return false;
}

function buildFetchCandidates(url, proxies = [], { includeHttpFallback = true } = {}) {
  const candidates = [];
  const seen = new Set();
  const push = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  push(url);
  if (includeHttpFallback && url.startsWith('https://')) {
    push(`http://${url.slice('https://'.length)}`);
  }
  proxies.forEach((proxy) => {
    push(applyProxy(url, proxy));
  });
  return candidates;
}

function resolveServerKey(feed) {
  if (feed.keySource !== 'server') return null;
  let value = null;
  if (feed.keyGroup === 'api.data.gov') value = process.env.DATA_GOV;
  if (feed.keyGroup === 'openstates') value = process.env.OPENSTATES;
  if (feed.keyGroup === 'earthdata') value = process.env.EARTHDATA_NASA;
  if (feed.id === 'openaq-api') value = process.env.OPEN_AQ;
  if (feed.id === 'nasa-firms') value = process.env.NASA_FIRMS;
  return typeof value === 'string' ? value.trim() : (value || null);
}

function isEiaFeed(feed) {
  return feed?.keyGroup === 'eia' || EIA_FEED_IDS.has(feed?.id);
}

function isJsonHtmlError(contentType = '', body = '') {
  return normalizeContentType(contentType).includes('html') || looksLikeHtmlDocument(body);
}

function applyKey(url, feed, key) {
  if (!key) return { url, headers: {} };
  if (feed.keyHeader) {
    return { url, headers: { [feed.keyHeader]: key } };
  }
  if (feed.keyParam) {
    const parsed = new URL(url);
    parsed.searchParams.set(feed.keyParam, key);
    return { url: parsed.toString(), headers: {} };
  }
  return { url, headers: {} };
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function decodeJsonString(value) {
  try {
    return JSON.parse(`"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  } catch {
    return value;
  }
}

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function buildNasaFirmsItems(data, source = 'NASA FIRMS') {
  return normalizeNasaFirmsItems(data, source);
}

function normalizeGovinfoPackages(data = {}) {
  const packages = Array.isArray(data?.packages) ? data.packages : [];
  if (!packages.length) return data;
  return {
    items: packages.map((entry) => ({
      id: entry.packageId || entry.id || '',
      title: entry.title || entry.packageId || 'GovInfo package',
      url: entry.packageLink || entry.detailsLink || '',
      summary: entry.docClass || entry.collectionName || '',
      publishedAt: entry.lastModified || entry.dateIssued || '',
      source: 'GovInfo'
    }))
  };
}

function normalizeFederalRegisterItems(data = {}) {
  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) return data;
  return {
    items: results.map((entry) => ({
      id: entry.document_number || entry.id || '',
      title: entry.title || entry.document_number || 'Federal Register document',
      url: entry.html_url || entry.pdf_url || '',
      summary: entry.abstract || entry.excerpts || '',
      publishedAt: entry.publication_date || '',
      source: 'Federal Register'
    }))
  };
}

async function buildArcgisFireFallback() {
  const fireFeed = feedsConfig.feeds.find((feed) => feed.id === 'arcgis-hms-fire');
  if (!fireFeed?.url) return null;
  try {
    const response = await fetchWithFallbacks(fireFeed.url, { 'User-Agent': appConfig.userAgent }, [], TIMEOUT_MS);
    if (!response.ok) return null;
    const data = await response.json();
    const features = Array.isArray(data?.features) ? data.features : [];
    const items = selectNewestFirmsItems((function* () {
      for (const feature of features) {
        const props = feature?.properties || {};
        const coords = feature?.geometry?.coordinates || [];
        const geo = nasaFirmsCoordinates({ latitude: coords[1], longitude: coords[0] });
        if (!geo) continue;
        const label = props.name || props.NAME || props.fire_name || 'Fire detection';
        const confidence = props.confidence || props.CONFIDENCE || props.confidence_level;
        const frp = props.frp || props.FRP;
        const parts = [];
        if (confidence) parts.push(`Confidence ${confidence}`);
        if (frp) parts.push(`FRP ${frp}`);
        yield {
          title: label,
          summary: parts.length ? parts.join(' | ') : 'NOAA HMS fire detection',
          latitude: geo.lat,
          longitude: geo.lon,
          publishedAt: parseFirmsTimestamp(props.acq_date || props.date),
          source: 'NOAA HMS',
          alertType: 'Fire'
        };
      }
    })());
    if (!items.length) return null;
    return {
      id: 'nasa-firms',
      fallback: 'arcgis-hms-fire',
      fallbackUsed: true,
      proxyUsed: 'arcgis-hms-fire',
      fetchedAt: Date.now(),
      contentType: 'application/json',
      body: JSON.stringify({ items }),
      httpStatus: 200
    };
  } catch {
    return null;
  }
}



function extractTitlesFromPayload(feed, payload) {
  if (!payload?.body) return [];
  const titles = new Set();
  const source = payload.body;
  const feedName = (feed?.name || '').toLowerCase();

  const pushTitle = (raw) => {
    const cleaned = decodeHtml(decodeJsonString(raw))
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 8 || cleaned.length > 180) return;
    const lower = cleaned.toLowerCase();
    if (feedName && lower.includes(feedName) && cleaned.length - feedName.length < 12) return;
    if (lower.includes('rss') && cleaned.length < 24) return;
    titles.add(cleaned);
  };

  const titleRegex = /<title[^>]*>([^<]{4,200})<\/title>/gi;
  for (const match of source.matchAll(titleRegex)) {
    pushTitle(match[1]);
  }

  const jsonTitleRegex = /"title"\s*:\s*"([^"]{4,200})"/g;
  for (const match of source.matchAll(jsonTitleRegex)) {
    pushTitle(match[1]);
  }

  return Array.from(titles);
}

async function buildAnalysis(feedPayloads) {
  const allTitles = [];
  feedPayloads.forEach(({ feed, payload }) => {
    extractTitlesFromPayload(feed, payload).forEach((title) => allTitles.push(title));
  });
  const uniqueTitles = Array.from(new Set(allTitles)).slice(0, 60);
  const generatedAt = new Date().toISOString();

  const fallback = {
    generatedAt,
    source: 'fallback',
    text: uniqueTitles.length
      ? `Top signals:\n${uniqueTitles.slice(0, 8).map((title) => `- ${title}`).join('\n')}`
      : 'No signals available for briefing.'
  };

  const prompt = `Provide a concise situational briefing based on these headlines. Return 3 bullet sections with short labels.\n\nHeadlines:\n${uniqueTitles.map((title) => `- ${title}`).join('\n')}`;
  const result = await generateBriefing({
    apiKey: process.env.OPEN_AI || process.env.OPENAI_API_KEY,
    model: process.env.SR_BRIEFING_MODEL,
    maxOutputTokens: process.env.SR_BRIEFING_MAX_OUTPUT_TOKENS,
    skipReason: uniqueTitles.length < 4 ? 'insufficient_headlines' : null,
    input: [
      { role: 'system', content: 'You are an intelligence analyst. Produce a concise situational briefing with labeled bullet sections.' },
      { role: 'user', content: prompt }
    ]
  });
  if (!result.text) return { ...fallback, briefing: result.provenance };
  return { generatedAt, source: 'openai', text: result.text, briefing: result.provenance };
}

function assertTrustedFirmsUrl(url) {
  let target;
  try { target = new URL(url); } catch {}
  if (!target || target.origin !== 'https://firms.modaps.eosdis.nasa.gov'
    || !target.pathname.startsWith('/api/area/')
    || target.username || target.password || target.hash) {
    throw new Error('invalid_firms_source_url');
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUT_MS, consumeResponse = null) {
  const hasOptions = options && typeof options === 'object' && ('headers' in options || 'method' in options || 'body' in options);
  const fetchOptions = hasOptions ? { ...options } : { headers: options };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    return consumeResponse ? await consumeResponse(response) : response;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithFallbacks(url, headers, proxies = [], timeoutMs = TIMEOUT_MS, { includeHttpFallback = true, redirect = null } = {}) {
  const candidates = buildFetchCandidates(url, proxies, { includeHttpFallback });
  let lastResponse = null;
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const response = await fetchWithTimeout(candidate, redirect ? { headers, redirect } : headers, timeoutMs);
      if (response.ok) return response;
      lastResponse = response;
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResponse) return lastResponse;
  if (lastError) throw lastError;
  throw new Error('fetch_failed');
}

async function fetchRssWithFallbacks(url, headers, proxies = [], timeoutMs = TIMEOUT_MS, { throughBody = false, diagnoseGuardian = false } = {}) {
  const candidates = buildFetchCandidates(url, proxies, { includeHttpFallback: false });
  const effectiveTimeout = Math.max(8000, timeoutMs);
  const directTimeout = Math.max(15000, Math.floor(effectiveTimeout * 0.75));
  const fallbackTimeout = candidates.length > 1
    ? Math.max(4000, Math.floor((effectiveTimeout * 0.25) / (candidates.length - 1)))
    : directTimeout;
  let lastResponse = null;
  let lastError = null;
  let lastBody = '';
  let lastContentType = 'text/plain';

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const perAttemptTimeout = index === 0 ? directTimeout : fallbackTimeout;
    const diagnostic = diagnoseGuardian && index === 0;
    const started = diagnostic ? Date.now() : null;
    let response, body;
    let stage = 'fetch';
    const report = (stage, failureCode = null) => {
      const mime = normalizeContentType(response?.headers.get('content-type'));
      console.log(JSON.stringify({
        event: 'guardian_pages_primary', feedId: 'guardian-world', stage,
        status: response?.status ?? null, redirected: response?.redirected ?? null,
        type: !response ? null : mime === 'text/html' ? 'html'
          : /(?:xml|rss|atom)/.test(mime) ? 'xml' : 'other',
        bodyBytes: typeof body === 'string' ? Buffer.byteLength(body) : null,
        elapsedMs: Date.now() - started, failureCode
      }));
    };
    try {
      if (throughBody) {
        [response, body] = await fetchWithTimeout(candidate, headers, perAttemptTimeout,
          async upstream => {
            response = upstream;
            stage = 'body';
            return [upstream, await upstream.text()];
          });
      } else {
        response = await fetchWithTimeout(candidate, headers, perAttemptTimeout);
        stage = 'body';
        body = await response.text();
      }
      const contentType = response.headers.get('content-type') || 'text/plain';
      lastResponse = response;
      lastBody = body;
      lastContentType = contentType;
      if (!response.ok) {
        if (diagnostic) report('http');
        continue;
      }
      stage = 'rss';
      if (isLikelyRssPayload(contentType, body)) {
        if (diagnostic) report('accepted');
        return {
          response,
          contentType,
          body,
          valid: true
        };
      }
      if (diagnostic) report('rss');
    } catch (err) {
      lastError = err;
      if (diagnostic) {
        const code = err?.cause?.code;
        const known = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
          'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
          'UND_ERR_SOCKET', 'Z_DATA_ERROR', 'Z_BUF_ERROR'];
        const failureCode = err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 'timeout'
          : known.includes(code) ? code : 'unknown';
        report(stage, failureCode);
      }
    }
  }

  if (lastResponse) {
    return {
      response: lastResponse,
      contentType: lastContentType,
      body: lastBody,
      valid: false
    };
  }
  if (lastError) throw lastError;
  throw new Error('fetch_failed');
}

async function getOpenSkyToken() {
  if (!OPENSKY_CLIENTID || !OPENSKY_CLIENTSECRET) return null;
  if (openSkyToken && Date.now() < openSkyTokenExpiresAt) {
    return openSkyToken;
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: OPENSKY_CLIENTID,
    client_secret: OPENSKY_CLIENTSECRET
  });
  const response = await fetchWithTimeout(OPENSKY_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  }, 10000);
  if (!response.ok) return null;
  const data = await response.json();
  if (!data?.access_token) return null;
  const ttl = Number(data.expires_in) || 1800;
  openSkyToken = data.access_token;
  openSkyTokenExpiresAt = Date.now() + Math.max(60, ttl - 60) * 1000;
  return openSkyToken;
}

async function fetchLiveFallback(feedId) {
  if (!feedId) return null;
  const url = `${LIVE_BASE}/data/feeds/${feedId}.json?ts=${Date.now()}`;
  try {
    const response = await fetchWithTimeout(url, {}, 10000);
    if (!response.ok) return null;
    const payload = await response.json();
    if (!payload || payload.error) return null;
    return payload;
  } catch {
    return null;
  }
}

async function fetchFeedProxyFallback(feed, { params = {} } = {}) {
  if (!FEED_PROXY_BASE || !feed?.id) return null;
  try {
    const response = await fetchWithTimeout(`${FEED_PROXY_BASE}/api/feed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': appConfig.userAgent
      },
      body: JSON.stringify({
        id: feed.id,
        force: !isEiaFeed(feed),
        ...(params && Object.keys(params).length ? { params } : {})
      })
    }, isEiaFeed(feed)
      ? 210000
      : Math.max(feed.id === 'state-legislation' ? 45000 : 15000, Number(feed.timeoutMs) || 0));
    if (!response.ok) return null;
    const payload = await response.json();
    return payload && !payload.error ? payload : null;
  } catch {
    return null;
  }
}

async function fetchGdacsPagesMachine() {
  const direct = await fetchGdacsMachinePayload({ diagnosticSurface: 'pages' });
  if (direct) return direct;

  const started = Date.now();
  let status = null;
  let outcome = 'transport_error';
  let newestUpdateAt = null;
  try {
    return await fetchWithTimeout(`${DEFAULT_FEED_PROXY_BASE}/api/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      body: JSON.stringify({ id: 'gdacs-alerts', force: true })
    }, 25_000, async response => {
      status = response.status;
      const mediaType = normalizeContentType(response.headers.get('content-type')).split(';', 1)[0].trim();
      if (!response.ok || !response.body || mediaType !== 'application/json') {
        outcome = response.ok ? 'invalid_response' : 'http_status';
        await response.body?.cancel();
        return null;
      }
      outcome = 'body_error';
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 2 * 1024 * 1024) {
          outcome = 'body_cap';
          return null;
        }
        chunks.push(chunk);
      }
      outcome = 'invalid_json';
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // A Feed cache can contain the previously published Pages snapshot.
      // Accept only a fresh official machine acquisition so it cannot recirculate.
      if (payload?.id !== 'gdacs-alerts' || payload.error || payload.httpStatus !== 200
        || payload.contentType !== gdacsMachineMime || payload.fallback !== gdacsMachineFallback
        || payload.fallbackUsed !== true || payload.proxyUsed !== null
        || payload.sourceUrl !== gdacsMachineUrl || payload.fetchedUrl !== gdacsMachineUrl) {
        outcome = payload?.fallback === 'live-cache' || payload?.fallback === 'seed-cache' ? 'cached_response' : 'ineligible_response';
        return null;
      }
      const updates = parseGdacsMachineBody(payload.body);
      const now = Date.now();
      if (!Number.isSafeInteger(updates?.newestUpdateAt) || updates.newestUpdateAt > now) {
        outcome = 'invalid_updates';
        return null;
      }
      newestUpdateAt = updates.newestUpdateAt;
      if (now - newestUpdateAt > 90 * 60_000) {
        outcome = 'valid_stale';
        return null;
      }
      outcome = 'fresh';
      return {
        id: payload.id, fetchedAt: now, contentType: gdacsMachineMime, httpStatus: 200,
        body: JSON.stringify(updates), fallback: gdacsMachineFallback, fallbackUsed: true, stale: true,
        sourceUrl: gdacsMachineUrl, fetchedUrl: gdacsMachineUrl, proxyUsed: 'tsr-feed'
      };
    });
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') outcome = 'timeout';
    return null;
  } finally {
    console.info(JSON.stringify({ event: 'gdacs_pages_feed_acquisition', outcome, httpStatus: status,
      elapsedMs: Date.now() - started, newestUpdateAt }));
  }
}

function buildFeedProxyFallbackParams(feed) {
  if (!feed) return {};
  if (feed.id === 'state-legislation') {
    return buildStaticRequestParams(feed);
  }
  return feed.defaultParams || {};
}

function buildStaticRequestParams(feed) {
  if (!feed) return {};
  const defaults = feed.supportsParams ? { ...(feed.defaultParams || {}) } : {};
  if (feed.id === 'gdelt-conflict-geo') {
    // GEO supports at most seven days, unlike the DOC API's longer window.
    return { timespan: '7d', ...defaults };
  }
  if (feed.id === 'state-legislation') {
    return {
      jurisdiction: 'ocd-jurisdiction/country:us/state:ny/government',
      ...defaults
    };
  }
  return defaults;
}

function isUsableRssSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.error) return false;
  if (!payload.body) return false;
  if (payload.id === 'gdacs-alerts' && payload.contentType === gdacsMachineMime) return Boolean(parseGdacsMachineBody(payload.body));
  return isLikelyRssPayload(payload.contentType || '', payload.body);
}

function isUsableJsonSnapshot(payload, feed = null) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.error) return false;
  if (!payload.body) return false;
  if (isJsonHtmlError(payload.contentType || '', payload.body)) return false;
  try {
    const parsed = JSON.parse(payload.body);
    if (feed?.id === 'bls-cpi' && getBlsApiError(parsed, 'CUUR0000SA0')) {
      return false;
    }
    if (feed?.id === 'nasa-firms') {
      if (parsed?.error) return false;
      if (buildNasaFirmsItems(parsed).length) return true;
      const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      // NOAA substitutions can explicitly lack acquisition time; NASA primaries cannot.
      return rows.some((entry) => entry?.source === 'NOAA HMS'
        && entry.publishedAt === null
        && [entry.acq_date, entry.acq_time, entry.date, entry.timestamp, entry.acquired]
          .every((value) => value === null || value === undefined)
        && nasaFirmsCoordinates(entry));
    }
    return true;
  } catch {
    return false;
  }
}

async function loadSeedFeedFallbacks() {
  for (const feed of feedsConfig.feeds) {
    const shouldSeedRss = feed.format === 'rss';
    const shouldSeedJson = SEEDED_JSON_FALLBACK_IDS.has(feed.id);
    if (!shouldSeedRss && !shouldSeedJson) continue;
    const filePath = join(FEED_DIR, `${feed.id}.json`);
    try {
      const payload = JSON.parse(await readFile(filePath, 'utf8'));
      const usable = shouldSeedRss
        ? isUsableRssSnapshot(payload)
        : isUsableJsonSnapshot(payload, feed);
      if (usable) {
        seededFeedFallbacks.set(feed.id, payload);
      }
    } catch {
      // ignore missing or invalid seed snapshot files
    }
  }
}

async function fetchFoiaCkanFallback() {
  const url = 'https://catalog.data.gov/api/3/action/package_search?q=foia&rows=15&sort=metadata_modified%20desc';
  try {
    const response = await fetchWithTimeout(url, {
      'User-Agent': appConfig.userAgent,
      'Accept': 'application/json'
    }, 15000);
    if (!response.ok) return null;
    const body = await response.text();
    return {
      id: 'foia-api',
      fetchedAt: Date.now(),
      contentType: response.headers.get('content-type') || 'application/json',
      body,
      httpStatus: response.status,
      fallback: 'ckan'
    };
  } catch {
    return null;
  }
}

async function writeJson(path, payload) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(payload, null, 2));
}

async function loadBestFallbackPayload(feed, { allowSeededJson = false } = {}) {
  const isRssFeed = feed.format === 'rss';
  const liveFallback = await fetchLiveFallback(feed.id);
  const liveUsable = isRssFeed
    ? isUsableRssSnapshot(liveFallback)
    : isUsableJsonSnapshot(liveFallback, feed);
  if (liveUsable) {
    return { ...liveFallback, fetchedAt: Date.now(), stale: true, fallback: 'live-cache',
      ...(feed.id === 'bls-cpi' ? { body: sanitizeBlsBody(liveFallback.body), fallbackUsed: true } : {}) };
  }
  // GDACS already attempted its provenance-checked Feed route before loading snapshots.
  const proxyFallback = feed.id === 'gdacs-alerts' ? null
    : await fetchFeedProxyFallback(feed, { params: buildFeedProxyFallbackParams(feed) });
  const proxyUsable = isRssFeed
    ? isUsableRssSnapshot(proxyFallback)
    : isUsableJsonSnapshot(proxyFallback, feed);
  if (proxyUsable) {
    return { ...proxyFallback, fetchedAt: Date.now(), stale: true, fallback: 'feed-proxy',
      ...(feed.id === 'bls-cpi' ? { body: sanitizeBlsBody(proxyFallback.body), fallbackUsed: true } : {}) };
  }
  if (isRssFeed || allowSeededJson) {
    const seeded = seededFeedFallbacks.get(feed.id);
    const seededUsable = isRssFeed
      ? isUsableRssSnapshot(seeded)
      : isUsableJsonSnapshot(seeded, feed);
    if (seededUsable) {
      return { ...seeded, fetchedAt: Date.now(), stale: true, fallback: 'seed-cache',
        ...(feed.id === 'bls-cpi' ? { body: sanitizeBlsBody(seeded.body), fallbackUsed: true } : {}) };
    }
  }
  return null;
}

async function buildFeedPayload(feed) {
  const isRssFeed = feed.format === 'rss';
  const supportsSeededJsonFallback = SEEDED_JSON_FALLBACK_IDS.has(feed.id);
  const feedProxyFallback = async () => fetchFeedProxyFallback(feed, { params: buildFeedProxyFallbackParams(feed) });

  if (feed.requiresConfig && !feed.url) {
    if (feed.id !== 'acled-events') {
      const fallback = await loadBestFallbackPayload(feed, { allowSeededJson: supportsSeededJsonFallback });
      if (fallback) return fallback;
      return { id: feed.id, fetchedAt: Date.now(), error: 'requires_config', message: 'Feed URL not configured.' };
    }
  }

  if (isEiaFeed(feed)) {
    const proxyPayload = await feedProxyFallback();
    if (isUsableJsonSnapshot(proxyPayload, feed)) {
      return {
        ...proxyPayload,
        body: sanitizeEiaBody(proxyPayload.body),
        fetchedAt: proxyPayload.fetchedAt || Date.now(),
        proxyUsed: 'feed-proxy'
      };
    }
    return {
      id: feed.id,
      fetchedAt: Date.now(),
      error: 'server_proxy_unavailable',
      message: 'Server-side EIA proxy unavailable; no client-side fallback is permitted.'
    };
  }

  const key = feed.requiresKey ? resolveServerKey(feed) : null;
  if (feed.requiresKey && !key) {
    if (feed.id === 'nasa-firms') {
      const fireFallback = await buildArcgisFireFallback();
      if (fireFallback) return fireFallback;
    }
    const fallback = await loadBestFallbackPayload(feed, { allowSeededJson: supportsSeededJsonFallback });
    if (fallback) return fallback;
    return {
      id: feed.id,
      fetchedAt: Date.now(),
      error: feed.keySource === 'server' ? 'missing_server_key' : 'requires_key',
      message: feed.keySource === 'server' ? 'Server API key required for this feed.' : 'API key required for this feed.'
    };
  }

  if (feed.id === 'state-legislation') {
    const proxySnapshot = await feedProxyFallback();
    if (isUsableJsonSnapshot(proxySnapshot, feed)) {
      return {
        ...proxySnapshot,
        fetchedAt: proxySnapshot.fetchedAt || new Date().toISOString()
      };
    }
  }

  const query = feed.supportsQuery ? (feed.defaultQuery || '') : undefined;
  const now = new Date();
  const end = now.toISOString().slice(0, 10);
  const start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const dateParams = (feed.url || '').includes('{{start}}') || (feed.url || '').includes('{{end}}')
    ? { start, end }
    : {};
  const fallbackUrl = feed.id === 'acled-events'
    ? 'https://situation-room-acled-382918878290.us-central1.run.app/api/acled/events'
    : '';
  const transportSourceUrl = feed.id === 'transport-opensky'
    ? OPENSKY_PUBLIC_STATES_URL
    : null;
  const templateUrl = transportSourceUrl || feed.url || fallbackUrl;
  const staticRequestParams = buildStaticRequestParams(feed);
  const templateParams = { ...staticRequestParams, key, ...dateParams };
  if (feed.supportsQuery) {
    templateParams.query = query;
  }
  const templateParamNames = getUrlTemplateParamNames(templateUrl);
  const runtimeOnlyParamNames = getRuntimeOnlyParamNames(feed);
  const excludedUrlParamNames = new Set([...templateParamNames, ...runtimeOnlyParamNames]);
  const baseUrl = buildUrl(templateUrl, templateParams);
  const urlWithParams = applyUrlParams(baseUrl, staticRequestParams, excludedUrlParamNames);
  const windowedUrl = applyCongressCommitteeDateWindow(urlWithParams, feed, staticRequestParams);
  const applied = applyKey(windowedUrl, feed, key);
  const headers = {
    'User-Agent': appConfig.userAgent,
    'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    ...applied.headers
  };
  if (feed.id === 'transport-opensky' && /opensky-network\.org/.test(applied.url)) {
    const token = await getOpenSkyToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  const proxyList = Array.isArray(feed.proxy) ? feed.proxy : (feed.proxy ? [feed.proxy] : []);
  let response;
  let contentType = 'text/plain';
  let body = '';
  let rssValid = true;
  try {
    if (isRssFeed) {
      const rssResult = await fetchRssWithFallbacks(applied.url, headers, proxyList, feed.timeoutMs || TIMEOUT_MS,
        { throughBody: feed.id === 'gdacs-alerts', diagnoseGuardian: feed.id === 'guardian-world' });
      response = rssResult.response;
      contentType = rssResult.contentType;
      body = rssResult.body;
      rssValid = rssResult.valid;
    } else {
      if (feed.id === 'nasa-firms') assertTrustedFirmsUrl(applied.url);
      response = await fetchWithFallbacks(applied.url, headers, feed.id === 'nasa-firms' ? [] : proxyList, feed.timeoutMs || TIMEOUT_MS, {
        includeHttpFallback: feed.id !== 'nasa-firms',
        ...(feed.id === 'nasa-firms' ? { redirect: 'error' } : {})
      });
      contentType = response.headers.get('content-type') || 'text/plain';
      body = await response.text();
    }
  } catch (error) {
    if (feed.id === 'gdacs-alerts') {
      const machine = await fetchGdacsPagesMachine();
      if (machine) return machine;
    }
    const fallback = await loadBestFallbackPayload(feed, { allowSeededJson: supportsSeededJsonFallback });
    if (fallback) return fallback;
    if (feed.id === 'nasa-firms') {
      throw new Error(error.message === 'invalid_firms_source_url' ? 'invalid_firms_source_url' : 'fetch_failed');
    }
    throw error;
  }
  let payload = {
    id: feed.id,
    fetchedAt: Date.now(),
    contentType,
    body,
    httpStatus: response.status
  };
  if (!response.ok) {
    payload.error = `http_${response.status}`;
    payload.message = `HTTP ${response.status}`;
  } else if (isRssFeed && !rssValid) {
    payload.error = 'invalid_rss';
    payload.message = 'Upstream response was not valid RSS/Atom XML.';
  } else if (feed.format === 'json' && isJsonHtmlError(contentType, body)) {
    payload.error = 'invalid_html';
    payload.message = 'Upstream returned HTML instead of JSON.';
  }

  if (!payload.error && feed.id === 'bls-cpi') {
    try {
      const parsed = JSON.parse(body);
      const blsError = getBlsApiError(parsed, 'CUUR0000SA0');
      payload.body = sanitizeBlsBody(parsed, 'CUUR0000SA0');
      if (blsError) {
        payload.error = 'bls_api_error';
        payload.message = blsError;
      }
    } catch {
      payload.error = 'invalid_json';
      payload.message = 'BLS returned invalid JSON.';
    }
  }

  if (payload.error && feed.id === 'bls-cpi') {
    payload.body = JSON.stringify({ error: payload.error, message: payload.message });
    const fallback = await loadBestFallbackPayload(feed, { allowSeededJson: supportsSeededJsonFallback });
    if (fallback) return fallback;
  }

  if (!payload.error && feed.id === 'nasa-firms') {
    try {
      const items = buildNasaFirmsItems(parseNasaFirmsRows(body, contentType));
      if (items.length) {
        payload.body = JSON.stringify({ items });
        payload.contentType = 'application/json';
        payload.transformed = true;
      } else {
        payload.error = 'empty_payload';
        payload.message = 'NASA FIRMS returned no usable geolocated detections.';
      }
    } catch {
      payload.error = 'invalid_response';
      payload.message = 'NASA FIRMS returned an invalid detection payload.';
    }
  }

  if (!payload.error && feed.id === 'govinfo-api' && contentType.includes('json')) {
    try {
      payload.body = JSON.stringify(normalizeGovinfoPackages(JSON.parse(payload.body)));
      payload.contentType = 'application/json';
      payload.transformed = true;
    } catch {
      // keep original payload
    }
  }

  if (!payload.error && feed.congressCommitteeBills && contentType.includes('json')) {
    payload.body = filterCongressCommitteeBillsBody(payload.body, staticRequestParams.congress || feed.defaultParams?.congress);
    payload.contentType = 'application/json';
    payload.transformed = true;
  }

  if (!payload.error
    && (feed.id === 'federal-register' || feed.id === 'federal-register-transport' || feed.id === 'federal-register-ed')
    && contentType.includes('json')) {
    try {
      payload.body = JSON.stringify(normalizeFederalRegisterItems(JSON.parse(payload.body)));
      payload.contentType = 'application/json';
      payload.transformed = true;
    } catch {
      // keep original payload
    }
  }

  if (payload.error && feed.id === 'nasa-firms') {
    payload.body = JSON.stringify({ error: payload.error, message: payload.message });
    payload.contentType = 'application/json';
    const fireFallback = await buildArcgisFireFallback();
    if (fireFallback) return fireFallback;
  }

  if (payload.error && (feed.id === 'nasa-firms' || feed.id === 'eonet-events')) {
    const fallback = await fetchLiveFallback(feed.id);
    if (fallback) {
      return { ...fallback, fallback: fallback.fallback || 'live-cache' };
    }
    const seeded = seededFeedFallbacks.get(feed.id);
    if (seeded && isUsableJsonSnapshot(seeded)) {
      return { ...seeded, fetchedAt: Date.now(), stale: true, fallback: 'seed-cache' };
    }
  }

  if (payload.error && isRssFeed) {
    if (feed.id === 'gdacs-alerts') {
      const machine = await fetchGdacsPagesMachine();
      if (machine) return machine;
    }
    const fallback = await fetchLiveFallback(feed.id);
    if (fallback && isUsableRssSnapshot(fallback)) {
      return { ...fallback, fetchedAt: Date.now(), fallback: 'live-cache', ...(feed.id === 'gdacs-alerts' ? { stale: true } : {}) };
    }
    const seeded = seededFeedFallbacks.get(feed.id);
    if (seeded && isUsableRssSnapshot(seeded)) {
      return { ...seeded, fetchedAt: Date.now(), stale: true, fallback: 'seed-cache' };
    }
  }

  if (payload.error && feed.id === 'nasa-firms') {
    const fallbackUrl = buildUrl(feed.url, { key, dataset: 'VIIRS_NOAA20_NRT' })
      .replace('VIIRS_SNPP_NRT', 'VIIRS_NOAA20_NRT');
    const fallbackApplied = applyKey(fallbackUrl, feed, key);
    if (fallbackApplied.url !== applied.url) {
      try {
        assertTrustedFirmsUrl(fallbackApplied.url);
        const fallbackResponse = await fetchWithFallbacks(fallbackApplied.url, headers, [], feed.timeoutMs || TIMEOUT_MS, {
          includeHttpFallback: false,
          redirect: 'error'
        });
        const fallbackBody = await fallbackResponse.text();
        if (fallbackResponse.ok && fallbackBody) {
          const items = buildNasaFirmsItems(parseNasaFirmsRows(fallbackBody, fallbackResponse.headers.get('content-type')));
          if (items.length) {
            payload = {
              id: feed.id,
              fetchedAt: Date.now(),
              contentType: 'application/json',
              body: JSON.stringify({ items }),
              httpStatus: fallbackResponse.status,
              fallback: 'VIIRS_NOAA20_NRT'
            };
          }
        }
      } catch {
        // keep original payload
      }
    }
  }

  if (payload.error && feed.id === 'state-legislation') {
    const fallback = await feedProxyFallback();
    if (isUsableJsonSnapshot(fallback, feed)) {
      return {
        ...fallback,
        fetchedAt: fallback.fetchedAt || new Date().toISOString(),
        fallback: fallback.fallback || 'feed-proxy'
      };
    }
  }

  if (payload.error && feed.id === 'foia-api') {
    const fallback = await fetchLiveFallback(feed.id);
    if (fallback) {
      return { ...fallback, fallback: true };
    }
    const ckanFallback = await fetchFoiaCkanFallback();
    if (ckanFallback) {
      return ckanFallback;
    }
  }

  if (!payload.error && feed.id === 'polymarket-markets' && contentType.includes('json')) {
    try {
      const markets = JSON.parse(body);
      if (Array.isArray(markets) && markets.length) {
        const sortedByVolume = [...markets].sort((a, b) => Number(b.volume24hr || 0) - Number(a.volume24hr || 0));
        const byVolume = sortedByVolume.slice(0, 2);
        const sortedByNewest = [...markets].sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
        const byNewest = sortedByNewest.filter((item) => !byVolume.includes(item)).slice(0, 2);
        const targetIds = new Set([...byVolume, ...byNewest].map((item) => item.id));

        for (const market of markets) {
          if (!targetIds.has(market.id)) continue;
          const tokenIds = parseJsonArray(market.clobTokenIds);
          if (!tokenIds.length) continue;
          const prices = [];
          for (const tokenId of tokenIds.slice(0, 3)) {
            try {
              const priceUrl = `https://clob.polymarket.com/price?token_id=${tokenId}&side=BUY`;
              const priceResponse = await fetchWithTimeout(priceUrl, {
                'User-Agent': appConfig.userAgent,
                'Accept': 'application/json'
              }, 8000);
              if (!priceResponse.ok) continue;
              const priceData = await priceResponse.json();
              const price = Number(priceData?.price);
              prices.push(Number.isFinite(price) ? price : null);
            } catch {
              prices.push(null);
            }
          }
          if (prices.length) {
            market.outcomePrices = prices;
          }
        }

        payload.body = JSON.stringify(markets);
        payload.contentType = 'application/json';
      }
    } catch {
      // keep original payload
    }
  }
  return payload;
}

async function buildEnergyMap() {
  try {
    const response = await fetchWithTimeout(`${FEED_PROXY_BASE}/api/energy-map`, {
      'User-Agent': appConfig.userAgent,
      'Accept': 'application/json'
    }, 45000);
    if (!response.ok) {
      return { error: 'server_proxy_unavailable', message: `Server-side EIA proxy failed (${response.status})` };
    }
    const data = redactCredentialFields(await response.json());
    if (data?.error) return { error: data.error, message: data.message || 'Server-side EIA proxy failed.' };
    return data;
  } catch (err) {
    return { error: 'server_proxy_unavailable', message: err.message || 'Server-side EIA proxy failed.' };
  }
}

function buildRetiredQuotePayload(id) {
  return { id, sourceId: 'stooq-quote', error: 'source_retired', status: 'retired',
    available: false, httpStatus: 410, fallbackUsed: false,
    message: 'TSR retired the Stooq integration; no replacement is active.' };
}

async function buildEnergyMarket() {
  return buildRetiredQuotePayload('energy-market');
}

async function main() {
  await loadSeedFeedFallbacks();
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(FEED_DIR, { recursive: true });

  const feedPayloads = [];
  const analysisInputs = [];
  for (const feed of feedsConfig.feeds) {
    if (!feed.url && !feed.requiresConfig) continue;
    try {
      const payload = await buildFeedPayload(feed);
      await writeJson(join(FEED_DIR, `${feed.id}.json`), payload);
      feedPayloads.push({ id: feed.id, ok: !payload.error });
      analysisInputs.push({ feed, payload });
    } catch (err) {
      const payload = {
        id: feed.id,
        fetchedAt: Date.now(),
        error: 'fetch_failed',
        message: err.message
      };
      await writeJson(join(FEED_DIR, `${feed.id}.json`), payload);
      feedPayloads.push({ id: feed.id, ok: false });
      analysisInputs.push({ feed, payload });
    }
  }

  const feedsIndex = {
    app: feedsConfig.app,
    feeds: feedsConfig.feeds
  };
  await writeJson(join(OUT_DIR, 'feeds.json'), feedsIndex);
  await writeJson(join(FEED_DIR, 'stooq-quote.json'), buildRetiredQuotePayload('stooq-quote'));

  const energyMap = await buildEnergyMap();
  await writeJson(join(OUT_DIR, 'energy-map.json'), energyMap);

  const energyMarket = await buildEnergyMarket();
  await writeJson(join(OUT_DIR, 'energy-market.json'), energyMarket);

  const analysis = await buildAnalysis(analysisInputs);
  await writeJson(join(OUT_DIR, 'analysis.json'), analysis);

  await writeJson(join(OUT_DIR, 'unavailable.json'), {
    error: 'static_mode',
    message: 'This endpoint requires a server-side proxy in static deployments.'
  });

  await writeJson(join(OUT_DIR, 'build.json'), {
    generatedAt: new Date().toISOString(),
    feeds: feedPayloads
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
