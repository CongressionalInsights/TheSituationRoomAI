import { hashContent } from './client.mjs';

const SEVERITY_RANK = {
  critical: 3,
  warning: 2,
  info: 1,
  ok: 0
};

function rankSeverity(value) {
  return SEVERITY_RANK[value] ?? 0;
}

export function createAlert({
  feedId,
  regressionClass,
  severity,
  message,
  docsHash = null,
  metadata = {}
}) {
  const fingerprint = docsHash
    || hashContent(JSON.stringify({
      regressionClass,
      message: regressionClass === 'freshness-window-exceeded' ? undefined : message,
      identity: metadata.identity || metadata.url || metadata.surfaceKey || null
    })).slice(0, 12);
  return {
    feedId,
    regressionClass,
    severity,
    message,
    docsHash,
    metadata,
    dedupeKey: `${feedId}:${regressionClass}:${fingerprint}`
  };
}

function matchesDocException(id, evidence) {
  if (id !== 'gdelt-feed-http500-transient' && id !== 'gdelt-signals-http403-transient') return true;
  if (!evidence) return false;
  const { proxy, raw, signals, feedStatus, signalStatus, windowMinutes } = evidence;
  const now = Date.now();
  const current = row => !row.error && !row.stale && !row.parseError &&
    Number.isFinite(row.newestTimestamp) && row.newestTimestamp <= now &&
    now - row.newestTimestamp <= windowMinutes * 60000;
  const usable = row => row?.httpStatus === 200 && row.rawItemCount > 0 && current(row);
  if (!usable(raw)) return false;
  if (id === 'gdelt-feed-http500-transient') {
    return feedStatus === 500 && evidence.feedError === 'http_500' && signals?.count > 0 &&
      current(signals) && evidence.fallback;
  }
  return signalStatus === 403 && evidence.signalError === 'fetch_failed' && usable(proxy);
}

export function applyKnownUpstreamQuirks(alert, quirks = [], evidence) {
  for (const quirk of quirks) {
    if (!quirk || quirk.regressionClass !== alert.regressionClass) continue;
    if (alert.feedId === 'gdelt-doc' && !matchesDocException(quirk.id, evidence)) continue;
    if (quirk.messageIncludes && !String(alert.message || '').includes(quirk.messageIncludes)) continue;
    return {
      ...alert,
      severity: quirk.severity || alert.severity,
      knownQuirkId: quirk.id || null,
      suppressNew: Boolean(quirk.suppressNew),
      message: quirk.note ? `${alert.message} ${quirk.note}` : alert.message
    };
  }
  return alert;
}

export function dedupeAlerts(alerts = []) {
  const deduped = new Map();
  for (const alert of alerts) {
    const existing = deduped.get(alert.dedupeKey);
    if (!existing || rankSeverity(alert.severity) > rankSeverity(existing.severity)) {
      deduped.set(alert.dedupeKey, alert);
    }
  }
  return [...deduped.values()].sort((a, b) => {
    const severityDelta = rankSeverity(b.severity) - rankSeverity(a.severity);
    if (severityDelta) return severityDelta;
    return a.feedId.localeCompare(b.feedId);
  });
}

function isDocWarning(alert) {
  return alert.feedId === 'gdelt-doc' && alert.severity === 'warning' && !alert.suppressNew &&
    ['feed-fetch-failed', 'signal-normalization-failed'].includes(alert.regressionClass);
}

function alertLine(alert) {
  // Upstream HTTP errors can include an entire HTML response.
  const detail = isDocWarning(alert)
    ? /^(?:HTTP [1-5]\d{2}|timeout)\b/i.exec(alert.message)?.[0] || alert.regressionClass
    : alert.message;
  return `- [${alert.severity}] ${alert.feedId}: ${detail}`;
}

export function diffAlerts(currentAlerts = [], previousAlerts = []) {
  // Re-key saved age-based freshness alerts without rewriting historical evidence.
  const comparisonKey = (alert) => alert.regressionClass === 'freshness-window-exceeded' && !alert.docsHash
    ? createAlert(alert).dedupeKey
    : alert.dedupeKey;
  const previous = new Map(previousAlerts.map((alert) => [comparisonKey(alert), alert]));
  const current = new Map(currentAlerts.map((alert) => [comparisonKey(alert), alert]));

  // Quirk notes and severity are applied after the stable key is built.
  const isNew = alert => {
    const prior = previous.get(comparisonKey(alert));
    return !prior || (isDocWarning(alert) && prior.severity === 'info' && prior.suppressNew === true);
  };
  const newAlerts = currentAlerts.filter(isNew);
  const resolvedAlerts = previousAlerts.filter((alert) => !current.has(comparisonKey(alert)));
  const ongoingAlerts = currentAlerts.filter(alert => !isNew(alert));

  return {
    newAlerts,
    resolvedAlerts,
    ongoingAlerts
  };
}

export function summarizeAlerts(alerts = []) {
  return alerts.reduce((acc, alert) => {
    acc.total += 1;
    acc[alert.severity] = (acc[alert.severity] || 0) + 1;
    return acc;
  }, {
    total: 0,
    critical: 0,
    warning: 0,
    info: 0
  });
}

export function buildMarkdownReport(report) {
  const { summary = {}, alerts = [], deltas = {}, feedResults = [], docResults = [] } = report || {};
  const lines = [];
  const docAlertsBySurfaceKey = new Map(
    alerts
      .filter((alert) => alert.metadata?.surfaceKey)
      .map((alert) => [alert.metadata.surfaceKey, alert])
  );
  const docAlertsByUrl = new Map(
    alerts
      .filter((alert) => alert.metadata?.url)
      .map((alert) => [alert.metadata.url, alert])
  );
  lines.push(`# Data Monitor: ${report.mode}`);
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Feeds checked: ${summary.checkedFeeds || 0}/${summary.totalFeeds || 0}`);
  lines.push(`Alerts: critical ${summary.critical || 0}, warning ${summary.warning || 0}, info ${summary.info || 0}`);
  lines.push(`Changes: new ${deltas.newAlerts?.length || 0}, resolved ${deltas.resolvedAlerts?.length || 0}, ongoing ${deltas.ongoingAlerts?.length || 0}`);
  lines.push('');

  const newAlerts = deltas.newAlerts || [];
  if (newAlerts.length) {
    lines.push('## New Alerts');
    newAlerts.filter((alert, index) => index < 10 || isDocWarning(alert)).forEach((alert) => {
      lines.push(alertLine(alert));
    });
    lines.push('');
  }

  const ongoingDoc = (deltas.ongoingAlerts || []).filter(isDocWarning);
  if (ongoingDoc.length) {
    lines.push('## Ongoing GDELT DOC Alerts', ...ongoingDoc.map(alertLine), '');
  }

  const ongoingFreshness = (deltas.ongoingAlerts || [])
    .filter((alert) => alert.regressionClass === 'freshness-window-exceeded');
  if (ongoingFreshness.length) {
    lines.push('## Ongoing Freshness Alerts');
    ongoingFreshness.slice(0, 10).forEach((alert) => {
      lines.push(`- [${alert.severity}] ${alert.feedId}: ${alert.message}`);
    });
    lines.push('');
  }

  const criticalAlerts = alerts.filter((alert) => alert.severity === 'critical');
  if (criticalAlerts.length) {
    lines.push('## Critical');
    criticalAlerts.slice(0, 12).forEach((alert) => {
      lines.push(`- ${alert.feedId}: ${alert.message}`);
    });
    lines.push('');
  }

  const changedDocs = docResults
    .filter((result) => result.changed)
    .map((result) => ({
      result,
      alert: docAlertsBySurfaceKey.get(result.key) || docAlertsByUrl.get(result.url) || null
    }));
  if (changedDocs.length) {
    lines.push('## Official Surface Changes');
    changedDocs.slice(0, 10).forEach(({ result, alert }) => {
      lines.push(`- ${result.surfaceType} ${result.url} (${alert?.severity || result.classification?.severity || 'info'})`);
    });
    lines.push('');
  }

  if (report.moneyFlowResult) {
    lines.push('## Money-flow discovery audit', '', report.moneyFlowResult.note || 'Bounded discovery sample.', '');
    for (const [name, source] of Object.entries(report.moneyFlowResult.sources || {})) {
      const acquired = name === 'fec' && source.coverage?.status === 'partial' && Number.isSafeInteger(source.count)
        ? `${source.count} acquired before matching and deduplication, ` : '';
      lines.push(`- ${name}: ${source.coverage?.status || 'unknown'}; ${acquired}${source.returnedCount ?? 'unknown'} returned rows.`);
    }
    lines.push('');
  }

  const degradedFeeds = feedResults.filter((result) => result.status !== 'ok');
  if (degradedFeeds.length) {
    lines.push('## Degraded Feeds');
    degradedFeeds.slice(0, 12).forEach((result) => {
      lines.push(`- ${result.feedId}: ${result.status} (${result.alerts.length} alerts)`);
    });
    lines.push('');
  }

  const cpiPublication = feedResults.find((result) => result.feedId === 'bls-cpi')?.publication;
  if (cpiPublication) {
    lines.push('## CPI Publication Cadence');
    lines.push(`- ${cpiPublication.status}: expected ${cpiPublication.expectedPeriod || 'unknown'}, observed ${cpiPublication.observedPeriod || 'unavailable'}.`);
    lines.push(`- Scheduled publication: ${cpiPublication.scheduledPublicationAt || 'unknown'}; next: ${cpiPublication.nextScheduledPublicationAt || 'unknown'}; actual publication time unknown.`);
    lines.push(`- Observation month: ${cpiPublication.observationDate || 'unknown'}; anchor age: ${cpiPublication.observationAgeMinutes ?? 'unknown'} minutes (not release lateness).`);
    lines.push(`- Collection: proxy ${cpiPublication.collectionAvailability.proxy}, raw ${cpiPublication.collectionAvailability.raw}, signals ${cpiPublication.collectionAvailability.signals}.`);
    lines.push('');
  }

  if (!newAlerts.length && !ongoingFreshness.length && !criticalAlerts.length && !changedDocs.length && !degradedFeeds.length) {
    lines.push('No actionable changes detected.');
  }

  return `${lines.join('\n').trim()}\n`;
}
