import { createCheckQueue } from './check-queue.mjs';
import { isApprovedServiceScope } from '../src-modern/scripts/config/services.js';
import { safeFetch, isApprovedTarget } from './safe-upstream.mjs';

// ==========================================================================
// Server-side Status Proxy Middleware for Vite (dev & preview)
// Fetches live upstream status pages without browser CORS limitations and
// supports Statuspage, Instatus, BetterStack, SorryApp, Slack, Google
// Workspace, Azure DevOps, Azure RSS, AWS RSS, Status.io, Cachet, 3CX,
// Five9, DocuSign, and generic HTTP checks.
// ==========================================================================

const TIMEOUT_MS = 7_000;
const PROBE_API_TIMEOUT_MS = 3_500;
const CACHE_TTL_MS = 20_000;

const INDICATOR_MAP = {
  none: { state: 'operational', label: 'Operational', bsClass: 'success' },
  minor: { state: 'degraded', label: 'Degraded', bsClass: 'warning' },
  major: { state: 'outage', label: 'Major Outage', bsClass: 'danger' },
  critical: { state: 'outage', label: 'Critical Outage', bsClass: 'danger' },
  maintenance: { state: 'maintenance', label: 'Maintenance', bsClass: 'info' },
};

// Short-lived cache & in-flight deduplication keyed by cacheKey
const responseCache = new Map();
const inflightRequests = new Map();
const enqueueCheck = createCheckQueue(24);

function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeResult(fields) {
  return {
    ok: true,
    method: 'http-check',
    state: 'operational',
    label: 'Operational',
    bsClass: 'success',
    description: '',
    latencyMs: null,
    httpStatus: 200,
    componentsTotal: 0,
    componentsOperational: 0,
    affectedComponents: [],
    incidents: [],
    upstreamUpdatedAt: null,
    ...fields,
  };
}

/**
 * Filter Statuspage components when a platform shares a multi-product status page.
 */
export function scopeStatuspageComponents(allComponents, filterText) {
  if (!filterText) {
    return allComponents.filter((c) => !c.group);
  }
  const needle = filterText.toLowerCase();
  const matchedGroups = allComponents.filter(
    (c) => c.group && c.name?.toLowerCase().includes(needle)
  );
  const groupIds = new Set(matchedGroups.map((g) => g.id));
  const children = allComponents.filter(
    (c) => !c.group && (groupIds.has(c.group_id) || c.name?.toLowerCase().includes(needle))
  );
  if (children.length > 0) return children;
  if (matchedGroups.length > 0) return matchedGroups;
  return [];
}

/**
 * 1. Atlassian Statuspage (/api/v2/summary.json)
 */
async function tryStatuspageSummary(origin, componentFilter = '') {
  const start = performance.now();
  try {
    const res = await safeFetch(`${origin}/api/v2/summary.json`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(
        origin.endsWith('.statuspage.io') ? TIMEOUT_MS : PROBE_API_TIMEOUT_MS
      ),
    });
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('json')) return null;

    const data = await res.json();
    if (!data?.status || !data?.page) return null;

    const latencyMs = Math.round(performance.now() - start);
    const allComponents = data.components || [];
    const scoped = scopeStatuspageComponents(allComponents, componentFilter);
    const componentsTotal = scoped.length;
    if (componentFilter && !componentsTotal)
      return makeResult({
        state: 'unknown',
        label: 'Product status unavailable',
        bsClass: 'secondary',
        description: `No matching components for ${componentFilter}`,
        method: 'statuspage',
        latencyMs,
      });
    const nonOp = scoped.filter((c) => c.status !== 'operational');
    const componentsOperational = componentsTotal - nonOp.length;

    let stateInfo = INDICATOR_MAP[data.status.indicator ?? 'none'] ?? INDICATOR_MAP.none;
    let description = data.status.description || 'All Systems Operational';

    // When scoped to a sub-product on a shared status page, derive state from its own components
    if (componentFilter && componentsTotal > 0) {
      if (nonOp.length === 0) {
        stateInfo = INDICATOR_MAP.none;
        description = 'All Systems Operational';
      } else if (nonOp.some((c) => c.status === 'major_outage')) {
        stateInfo = INDICATOR_MAP.major;
        description = `${nonOp.length} ${componentFilter} component(s) experiencing major outage`;
      } else if (nonOp.some((c) => c.status === 'under_maintenance')) {
        stateInfo = INDICATOR_MAP.maintenance;
        description = `${componentFilter} under maintenance`;
      } else {
        stateInfo = INDICATOR_MAP.minor;
        description = `${nonOp.length} ${componentFilter} component(s) degraded`;
      }
    }

    const activeMaint = (data.scheduled_maintenances || []).filter(
      (m) => m.status === 'in_progress' || m.status === 'verifying'
    );
    if (!componentFilter && activeMaint.length > 0 && stateInfo.state === 'operational') {
      stateInfo = INDICATOR_MAP.maintenance;
      description = activeMaint[0].name || 'Scheduled Maintenance in Progress';
    }

    const incidents = (data.incidents || [])
      .filter((inc) => !inc.name?.startsWith('_system_metadata'))
      .filter((inc) => {
        if (!componentFilter) return true;
        const needle = componentFilter.toLowerCase();
        return (
          inc.name?.toLowerCase().includes(needle) ||
          (inc.components || []).some((c) => c.name?.toLowerCase().includes(needle))
        );
      })
      .slice(0, 4)
      .map((inc) => ({
        name: inc.name,
        status: inc.status,
        impact: inc.impact,
        updatedAt: inc.updated_at,
      }));

    return makeResult({
      method: 'statuspage',
      state: stateInfo.state,
      label: stateInfo.label,
      bsClass: stateInfo.bsClass,
      description,
      latencyMs,
      httpStatus: res.status,
      componentsTotal,
      componentsOperational,
      affectedComponents: nonOp.slice(0, 6).map((c) => ({ name: c.name, status: c.status })),
      incidents,
      upstreamUpdatedAt: data.page.updated_at || null,
    });
  } catch {
    return null;
  }
}

/**
 * 2. Instatus (/summary.json + /v2/components.json)
 */
async function tryInstatus(origin) {
  const start = performance.now();
  try {
    const res = await safeFetch(`${origin}/summary.json`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PROBE_API_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('json')) return null;

    const data = await res.json();
    if (!data?.page?.status) return null;

    const latencyMs = Math.round(performance.now() - start);
    const pageStatus = data.page.status.toUpperCase();
    const activeIncidents = data.activeIncidents || [];
    const activeMaint = data.activeMaintenances || [];

    let componentsTotal = 0;
    let componentsOperational = 0;
    const affectedComponents = [];
    try {
      const compRes = await safeFetch(`${origin}/v2/components.json`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (compRes.ok) {
        const compJson = await compRes.json();
        const comps = (compJson.components || []).filter((c) => !c.isCollapsed);
        componentsTotal = comps.length;
        for (const c of comps) {
          if (c.status === 'OPERATIONAL') componentsOperational++;
          else affectedComponents.push({ name: c.name, status: c.status.toLowerCase() });
        }
      }
    } catch {
      /* optional */
    }

    let state = 'operational';
    let label = 'Operational';
    let bsClass = 'success';
    let description = 'All Systems Operational';

    if (pageStatus === 'UNDERMAINTENANCE' || activeMaint.length > 0) {
      state = 'maintenance';
      label = 'Maintenance';
      bsClass = 'info';
      description = activeMaint[0]?.name || 'Scheduled Maintenance';
    } else if (pageStatus === 'HASISSUES' || activeIncidents.length > 0) {
      const major = activeIncidents.some((i) => i.impact === 'MAJOROUTAGE');
      state = major ? 'outage' : 'degraded';
      label = major ? 'Major Outage' : 'Degraded';
      bsClass = major ? 'danger' : 'warning';
      description = activeIncidents[0]?.name || 'Active service issue reported';
    }

    return makeResult({
      method: 'live-api',
      state,
      label,
      bsClass,
      description,
      latencyMs,
      httpStatus: res.status,
      componentsTotal,
      componentsOperational,
      affectedComponents: affectedComponents.slice(0, 6),
      incidents: activeIncidents.slice(0, 4).map((i) => ({
        name: i.name,
        status: i.status || 'active',
        impact: (i.impact || 'minor').toLowerCase(),
      })),
    });
  } catch {
    return null;
  }
}

/**
 * 3. BetterStack (/index.json)
 */
async function tryBetterStack(origin) {
  const start = performance.now();
  try {
    const res = await safeFetch(`${origin}/index.json`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PROBE_API_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('json')) return null;

    const json = await res.json();
    const attrs = json?.data?.attributes;
    if (!attrs?.aggregate_state) return null;

    const latencyMs = Math.round(performance.now() - start);
    const agg = attrs.aggregate_state.toLowerCase();
    const included = json.included || [];
    const resources = included.filter((i) => i.type === 'status_page_resource');
    const nonOp = resources.filter((r) => r.attributes?.status !== 'operational');

    let state = 'operational';
    let label = 'Operational';
    let bsClass = 'success';
    let description = 'All Services Operational';

    if (agg === 'downtime') {
      state = 'outage';
      label = 'Major Outage';
      bsClass = 'danger';
      description = `${nonOp.length || 1} service(s) experiencing outage`;
    } else if (agg === 'degraded') {
      state = 'degraded';
      label = 'Degraded';
      bsClass = 'warning';
      description = `${nonOp.length || 1} service(s) degraded`;
    } else if (agg === 'maintenance') {
      state = 'maintenance';
      label = 'Maintenance';
      bsClass = 'info';
      description = 'Scheduled maintenance in progress';
    }

    return makeResult({
      method: 'live-api',
      state,
      label,
      bsClass,
      description,
      latencyMs,
      httpStatus: res.status,
      componentsTotal: resources.length,
      componentsOperational: resources.length - nonOp.length,
      affectedComponents: nonOp.slice(0, 6).map((r) => ({
        name: r.attributes?.public_name || 'Service',
        status: r.attributes?.status || 'degraded',
      })),
    });
  } catch {
    return null;
  }
}

/**
 * 4. Vendor-specific JSON / RSS feeds (Slack, Pipedrive, Google Workspace, Azure DevOps, Azure RSS, AWS RSS)
 */
async function tryVendorSpecific(parsed, componentFilter = '') {
  const host = parsed.hostname.toLowerCase();
  const start = performance.now();

  // Slack
  if (host === 'slack-status.com') {
    const res = await safeFetch('https://slack-status.com/api/v2.0.0/current', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json();
      const incidents = data.active_incidents || [];
      const hasOutage = incidents.some((i) => i.type === 'outage');
      const isOk = data.status === 'ok' && incidents.length === 0;
      return makeResult({
        method: 'live-api',
        state: isOk ? 'operational' : hasOutage ? 'outage' : 'degraded',
        label: isOk ? 'Operational' : hasOutage ? 'Outage' : 'Degraded',
        bsClass: isOk ? 'success' : hasOutage ? 'danger' : 'warning',
        description: isOk
          ? 'Slack is up and running'
          : incidents[0]?.title || 'Active Slack incident',
        latencyMs: Math.round(performance.now() - start),
        incidents: incidents.slice(0, 4).map((i) => ({
          name: i.title,
          status: i.status || 'active',
          impact: i.type || 'incident',
        })),
        upstreamUpdatedAt: data.date_updated || null,
      });
    }
  }

  // Pipedrive (SorryApp)
  if (host === 'status.pipedrive.com') {
    const res = await safeFetch('https://status.pipedrive.com/api/v1/status', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json();
      const s = (data?.page?.state || 'operational').toLowerCase();
      const isOp = s === 'operational';
      return makeResult({
        method: 'live-api',
        state: isOp ? 'operational' : s.includes('outage') ? 'outage' : 'degraded',
        label: isOp ? 'Operational' : s,
        bsClass: isOp ? 'success' : s.includes('outage') ? 'danger' : 'warning',
        description: data?.page?.state_text || (isOp ? 'All Systems Operational' : s),
        latencyMs: Math.round(performance.now() - start),
        upstreamUpdatedAt: data?.page?.updated_at || null,
      });
    }
  }

  // Google Workspace / Chat / Meet / Voice
  if (host.includes('google.com') && parsed.pathname.includes('appsstatus')) {
    const res = await safeFetch('https://www.google.com/appsstatus/dashboard/incidents.json', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const incidents = await res.json();
      const needle = (componentFilter || '').toLowerCase();
      const active = incidents.filter((inc) => {
        if (inc.end) return false;
        if (!needle || needle === 'google workspace') return true;
        return (inc.affected_products || []).some((p) => p.title?.toLowerCase().includes(needle));
      });
      const isOutage = active.some((i) => i.status_impact === 'SERVICE_OUTAGE');
      const isOp = active.length === 0;
      return makeResult({
        method: 'live-api',
        state: isOp ? 'operational' : isOutage ? 'outage' : 'degraded',
        label: isOp ? 'Operational' : isOutage ? 'Outage' : 'Degraded',
        bsClass: isOp ? 'success' : isOutage ? 'danger' : 'warning',
        description: isOp
          ? `No active ${componentFilter || 'Google Workspace'} incidents`
          : active[0]?.external_desc || 'Active service disruption',
        latencyMs: Math.round(performance.now() - start),
        incidents: active.slice(0, 4).map((i) => ({
          name: i.external_desc || 'Service Incident',
          status: i.status_impact || 'active',
          impact: i.severity || 'medium',
        })),
      });
    }
  }

  // Azure DevOps
  if (host === 'status.dev.azure.com') {
    const res = await safeFetch('https://status.dev.azure.com/_apis/status/health', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json();
      const health = (data?.status?.health || 'healthy').toLowerCase();
      const services = data?.services || [];
      let total = 0;
      let op = 0;
      const affected = [];
      for (const svc of services) {
        for (const geo of svc.geographies || []) {
          total++;
          if ((geo.health || '').toLowerCase() === 'healthy') op++;
          else affected.push({ name: `${svc.id} (${geo.id})`, status: geo.health });
        }
      }
      const isOp = health === 'healthy';
      const isOutage = health === 'unhealthy';
      return makeResult({
        method: 'live-api',
        state: isOp ? 'operational' : isOutage ? 'outage' : 'degraded',
        label: isOp ? 'Operational' : isOutage ? 'Unhealthy' : 'Advisory',
        bsClass: isOp ? 'success' : isOutage ? 'danger' : 'warning',
        description: data?.status?.message || 'Everything is looking good',
        latencyMs: Math.round(performance.now() - start),
        componentsTotal: total,
        componentsOperational: op,
        affectedComponents: affected.slice(0, 6),
        upstreamUpdatedAt: data?.lastUpdated || null,
      });
    }
  }

  // Microsoft Azure & Power BI RSS
  if (host === 'azure.status.microsoft') {
    const res = await safeFetch('https://rssfeed.azure.status.microsoft/en-us/status/feed/', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const xml = await res.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => {
        const title = m[1].match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
        return stripTags(title.replace(/<!\[CDATA\[|\]\]>/g, ''));
      });
      const needle = (componentFilter || '').toLowerCase();
      const filtered = needle ? items.filter((t) => t.toLowerCase().includes(needle)) : items;
      const isOp = filtered.length === 0;
      return makeResult({
        method: 'live-api',
        state: isOp ? 'operational' : 'degraded',
        label: isOp ? 'Operational' : 'Active Advisory',
        bsClass: isOp ? 'success' : 'warning',
        description: isOp
          ? `No active ${componentFilter || 'Azure'} incidents in RSS feed`
          : filtered[0],
        latencyMs: Math.round(performance.now() - start),
        incidents: filtered
          .slice(0, 4)
          .map((t) => ({ name: t, status: 'active', impact: 'minor' })),
      });
    }
  }

  // Amazon WorkSpaces RSS
  if (host === 'health.aws.amazon.com') {
    const res = await safeFetch('https://status.aws.amazon.com/rss/workspaces-us-east-1.rss', {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const xml = await res.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
      const recentActive = items
        .map((m) =>
          stripTags(
            (m[1].match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '')
          )
        )
        .filter((t) => t && !t.toLowerCase().includes('[resolved]'));
      const isOp = recentActive.length === 0;
      return makeResult({
        method: 'live-api',
        state: isOp ? 'operational' : 'degraded',
        label: isOp ? 'Operational' : 'Service Issue',
        bsClass: isOp ? 'success' : 'warning',
        description: isOp ? 'Amazon WorkSpaces operating normally' : recentActive[0],
        latencyMs: Math.round(performance.now() - start),
        incidents: recentActive
          .slice(0, 3)
          .map((t) => ({ name: t, status: 'active', impact: 'minor' })),
      });
    }
  }

  return null;
}

/**
 * 5. HTML Live Parsers (3CX, Five9, Status.io/ConnectWise, Cachet/Peerlogic, DocuSign)
 */
export function parse3CX(html, latencyMs, httpStatus) {
  const zoneRe =
    /<div class="zonetitle">([^<]+)<\/div>\s*<table class="servertable">([\s\S]*?)<\/table>/gi;
  let total = 0;
  let operational = 0;
  let regions = 0;
  let hasOutage = false;
  let hasDegraded = false;
  const affected = [];

  for (const match of html.matchAll(zoneRe)) {
    const zone = stripTags(match[1]);
    if (/<td[^>]*class="[^"]*"/i.test(match[2])) regions++;
    for (const cell of match[2].matchAll(/<td[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/td>/gi)) {
      total++;
      const cls = cell[1].toLowerCase().trim();
      const text = stripTags(cell[2]);
      if (cls === 'high' || cls === 'ainormal' || cls === 'normal') {
        operational++;
      } else if (
        cls.includes('down') ||
        cls.includes('low') ||
        cls.includes('outage') ||
        cls.includes('offline')
      ) {
        hasOutage = true;
        affected.push({ name: `${zone}: ${text}`, status: 'outage' });
      } else {
        hasDegraded = true;
        affected.push({ name: `${zone}: ${text}`, status: 'degraded' });
      }
    }
  }
  if (total === 0) return null;

  const updatedMatch = html.match(/<p class="statusline">([^<]+)<\/p>/i);
  const upstreamUpdatedAt = updatedMatch
    ? stripTags(updatedMatch[1]).replace(/^Last updated on\s*/i, '')
    : null;

  return makeResult({
    method: 'live-parse',
    state: hasOutage ? 'outage' : hasDegraded ? 'degraded' : 'operational',
    label: hasOutage ? 'Service Outage' : hasDegraded ? 'Degraded' : 'Operational',
    bsClass: hasOutage ? 'danger' : hasDegraded ? 'warning' : 'success',
    description:
      hasOutage || hasDegraded
        ? `${affected.length} regional service issue(s)`
        : `All ${regions} global regions normal (WebMeeting & AI)`,
    latencyMs,
    httpStatus,
    componentsTotal: total,
    componentsOperational: operational,
    affectedComponents: affected.slice(0, 6),
    upstreamUpdatedAt,
  });
}

function parseFive9(html, latencyMs, httpStatus) {
  const bannerMatch = html.match(/<section class="messages current">([\s\S]*?)<\/section>/i);
  if (!bannerMatch) return null;

  const bannerCls = (
    bannerMatch[1].match(/class="solid-circle\s*([^"]*)"/i)?.[1] || ''
  ).toLowerCase();
  const cardBody = bannerMatch[1].match(/<div class="card-body">([\s\S]*?)<\/div>/i)?.[1];
  const bannerText = cardBody ? stripTags(cardBody) : 'All Systems Operational';

  const tableMatch = html.match(
    /<section class="messages mt-4 table-alert">([\s\S]*?)<\/section>/i
  );
  let total = 0;
  let operational = 0;
  let tableOutage = false;
  let tableDegraded = false;
  const affected = [];

  if (tableMatch) {
    const headers = [
      ...(tableMatch[1].match(/<thead>([\s\S]*?)<\/thead>/i)?.[1] || '').matchAll(
        /<th[^>]*>([\s\S]*?)<\/th>/gi
      ),
    ].map((m) => stripTags(m[1]));

    for (const row of (tableMatch[1].match(/<tbody>([\s\S]*?)<\/tbody>/i)?.[1] || '').matchAll(
      /<tr>([\s\S]*?)<\/tr>/gi
    )) {
      const svc = stripTags(row[1].match(/<th[^>]*>([\s\S]*?)<\/th>/i)?.[1] || 'Service');
      let colIdx = 1;
      for (const td of row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
        const span = td[1].match(/class="solid-circle\s*([^"]*)"/i);
        if (span) {
          total++;
          const cls = span[1].toLowerCase();
          const region = headers[colIdx] || `Region ${colIdx}`;
          if (cls.includes('outage')) {
            tableOutage = true;
            affected.push({ name: `${svc} (${region})`, status: 'outage' });
          } else if (cls.includes('degraded')) {
            tableDegraded = true;
            affected.push({ name: `${svc} (${region})`, status: 'degraded' });
          } else {
            operational++;
          }
        }
        colIdx++;
      }
    }
  }

  const isOutage = bannerCls.includes('outage') || tableOutage;
  const isDegraded = bannerCls.includes('degraded') || tableDegraded;

  return makeResult({
    method: 'live-parse',
    state: isOutage ? 'outage' : isDegraded ? 'degraded' : 'operational',
    label: isOutage ? 'Outage' : isDegraded ? 'Degraded' : 'Operational',
    bsClass: isOutage ? 'danger' : isDegraded ? 'warning' : 'success',
    description: bannerText || 'All Systems Operational',
    latencyMs,
    httpStatus,
    componentsTotal: total,
    componentsOperational: operational,
    affectedComponents: affected.slice(0, 6),
  });
}

function parseStatusIoHtml(html, latencyMs, httpStatus) {
  const barMatch = html.match(/id="statusbar_text"[^>]*>([^<]+)</i);
  if (!barMatch) return null;
  const text = stripTags(barMatch[1]);
  const lower = text.toLowerCase();
  const isOp = lower.includes('all systems operational');
  const isOutage = lower.includes('outage') || lower.includes('down');
  return makeResult({
    method: 'live-parse',
    state: isOp ? 'operational' : isOutage ? 'outage' : 'degraded',
    label: isOp ? 'Operational' : isOutage ? 'Outage' : 'Degraded',
    bsClass: isOp ? 'success' : isOutage ? 'danger' : 'warning',
    description: text,
    latencyMs,
    httpStatus,
  });
}

function parsePeerlogicCachet(html, latencyMs, httpStatus) {
  const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i)?.[1];
  if (!h1) return null;
  const text = stripTags(h1);
  const lower = text.toLowerCase();
  const isOp = lower.includes('all systems are operational');
  const isOutage = lower.includes('major') || lower.includes('outage');
  return makeResult({
    method: 'live-parse',
    state: isOp ? 'operational' : isOutage ? 'outage' : 'degraded',
    label: isOp ? 'Operational' : isOutage ? 'Outage' : 'Degraded',
    bsClass: isOp ? 'success' : isOutage ? 'danger' : 'warning',
    description: text,
    latencyMs,
    httpStatus,
  });
}

export function parseCurve(html, latencyMs, httpStatus) {
  if (httpStatus !== 200) return null;
  const table = html
    .match(/<table\b[^>]*>(?:(?!<\/table>)[\s\S])*?<\/table>/gi)
    ?.find((part) => stripTags(part).startsWith('System Status Curve Dental'));
  if (!table) return null;
  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].slice(1);
  if (
    rows.length < 5 ||
    !rows.every(([, row]) =>
      /^\s*<td[^>]*>Curve [^<]+<\/td>\s*<td[^>]*>\s*<i class="fa-solid fa-circle text-\[#27AE60\]"><\/i>\s*<\/td>\s*$/i.test(
        row
      )
    )
  )
    return null;
  return makeResult({
    ...INDICATOR_MAP.none,
    method: 'live-parse',
    latencyMs,
    httpStatus,
    componentsTotal: rows.length,
    componentsOperational: rows.length,
    description:
      'Curve Dental reports green indicators for all ' + rows.length + ' listed systems.',
  });
}

export function explainFailure(err) {
  if (
    ['AbortError', 'TimeoutError'].includes(err.name) ||
    ['ABORT_ERR', 'ETIMEDOUT'].includes(err.code)
  )
    return [
      'Check timed out',
      'The status page did not respond in time. The next refresh will retry.',
    ];
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(err.code))
    return ['DNS lookup failed', 'The monitoring server could not resolve the provider hostname.'];
  if (/CERT|TLS|SSL/.test(err.code || ''))
    return [
      'TLS verification failed',
      'The monitoring server could not verify the secure connection.',
    ];
  if (err.message.includes('redirects'))
    return [
      'Redirect blocked',
      'The provider redirected the check. Review the configured status URL.',
    ];
  if (err.message.includes('exceeds limit'))
    return [
      'Page too large',
      'The status page exceeds the 2 MB download limit. Check the provider page directly.',
    ];
  if (err.message.includes('not permitted'))
    return [
      'DNS address blocked',
      'The status hostname did not resolve exclusively to allowed public addresses.',
    ];
  return [
    'Connection failed',
    'The monitor could not connect to the status page. Service health is unknown.',
  ];
}

const manualChecks = {
  'status.cloud.microsoft': [
    'Tenant check required',
    'Check Service health under Health in the Microsoft 365 admin center. The public page cannot verify individual tenant services.',
  ],
  'www.opendental.com': [
    'Announcements only',
    'Open Dental publishes dated announcements here. Review the latest notice for current impact.',
  ],
  'status.salesforce.com': [
    'Instance check required',
    'Open Salesforce Trust and select your Salesforce instance.',
  ],
  'status.webex.com': [
    'Interactive status page',
    'Open Webex Status to check the relevant service and region.',
  ],
  'status.ringcentral.com': [
    'Interactive status page',
    'Open RingCentral Status to check the relevant product and region.',
  ],
};

function parseDocuSign(html, latencyMs, httpStatus) {
  const incMatch = html.match(/Incidents \((\d+)\)/i);
  const ariaOp = html.includes('aria-label="All systems operational"');
  if (!incMatch && !ariaOp) return null;
  const count = incMatch ? Number(incMatch[1]) : 0;
  const isOp = count === 0 && ariaOp;
  return makeResult({
    method: 'live-parse',
    state: isOp ? 'operational' : 'degraded',
    label: isOp ? 'Operational' : `${count} Incident(s)`,
    bsClass: isOp ? 'success' : 'warning',
    description: isOp
      ? 'All systems operational (0 incidents)'
      : `${count} active incident(s) reported`,
    latencyMs,
    httpStatus,
  });
}

/**
 * Inspect any target URL server-side with caching and deduplication.
 */
export async function performCheck(
  targetUrl,
  componentFilter = '',
  vendorCheck = tryVendorSpecific
) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Invalid protocol');
    }
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }

  // 1. Vendor-specific live APIs (Slack, Pipedrive, Google Workspace, Azure DevOps, Azure RSS, AWS RSS)
  try {
    const vendor = await vendorCheck(parsed, componentFilter);
    if (vendor) return vendor;
  } catch {
    /* fall through */
  }

  // These providers have authoritative dedicated feeds; generic probes cannot
  // establish their product health and only delay an error response.
  if (
    parsed.hostname === 'slack-status.com' ||
    (parsed.hostname === 'www.google.com' && parsed.pathname.includes('appsstatus'))
  ) {
    return makeResult({
      method: 'live-api',
      state: 'unknown',
      label: 'Provider feed unavailable',
      bsClass: 'secondary',
      description: 'The dedicated provider status feed did not return verified data.',
    });
  }

  // 2. Try Atlassian Statuspage, Instatus, and BetterStack JSON endpoints in parallel
  if (
    !parsed.pathname.includes('system-status') &&
    !manualChecks[parsed.hostname] &&
    !['status.adobe.com', 'www.curvedental.com'].includes(parsed.hostname)
  ) {
    const [sp, instatus, betterStack] = await Promise.all([
      tryStatuspageSummary(parsed.origin, componentFilter),
      tryInstatus(parsed.origin),
      tryBetterStack(parsed.origin),
    ]);
    if (sp) return sp;
    if (parsed.hostname === 'status.planetdds.com' && componentFilter)
      return makeResult({
        state: 'unknown',
        label: 'Product status unavailable',
        bsClass: 'secondary',
        description: 'No verified product-specific status received.',
      });
    if (instatus) return instatus;
    if (betterStack) return betterStack;
  }

  // 4. Fetch HTML directly and apply live HTML parsers or HTTP reachability check
  const start = performance.now();
  try {
    const readPage = (alternateAddress) =>
      safeFetch(parsed.href, {
        alternateAddress,
        headers: { Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    const res = await readPage(false).catch((error) => {
      if (!['ABORT_ERR', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code)) throw error;
      return readPage(true);
    });
    const latencyMs = Math.round(performance.now() - start);
    const body = await res.text();

    if (parsed.hostname === 'www.curvedental.com') {
      const curve = parseCurve(body, latencyMs, res.status);
      if (curve) return curve;
    }
    if (!res.ok || manualChecks[parsed.hostname]) {
      const [label, description] = res.ok
        ? manualChecks[parsed.hostname]
        : [
            res.status === 403 ? 'Automated access denied' : 'Status page HTTP ' + res.status,
            'The provider returned HTTP ' +
              res.status +
              '. Open the status page directly to check service health.',
          ];
      return makeResult({
        state: 'unknown',
        bsClass: 'secondary',
        label,
        description,
        latencyMs,
        httpStatus: res.status,
      });
    }

    if (
      parsed.hostname.includes('3cx.net') ||
      body.includes('3CX WebMeeting & AI Service Status')
    ) {
      const r = parse3CX(body, latencyMs, res.status);
      if (r) return r;
    }
    if (parsed.hostname.includes('five9.com') || body.includes('Five9 System Status')) {
      const r = parseFive9(body, latencyMs, res.status);
      if (r) return r;
    }
    if (body.includes('statusbar_text')) {
      const r = parseStatusIoHtml(body, latencyMs, res.status);
      if (r) return r;
    }
    if (parsed.hostname.includes('peerlogic.com')) {
      const r = parsePeerlogicCachet(body, latencyMs, res.status);
      if (r) return r;
    }
    if (parsed.hostname.includes('docusign.com')) {
      const r = parseDocuSign(body, latencyMs, res.status);
      if (r) return r;
    }

    return makeResult({
      state: 'unknown',
      bsClass: 'secondary',
      label: 'Manual check required',
      description:
        'The page responded (HTTP ' +
        res.status +
        ') without a recognized health report. Open the provider page to verify.',
      latencyMs,
      httpStatus: res.status,
    });
  } catch (err) {
    const [label, description] = explainFailure(err);
    return makeResult({
      state: 'unknown',
      bsClass: 'secondary',
      label,
      description,
      latencyMs: null,
      httpStatus: null,
    });
  }
}

export async function checkTargetStatus(targetUrl, componentFilter = '') {
  if (
    !isApprovedTarget(targetUrl) ||
    typeof componentFilter !== 'string' ||
    componentFilter.length > 100
  ) {
    return { ok: false, error: 'Unapproved provider or invalid component filter' };
  }
  targetUrl = new URL(targetUrl).href;
  if (!isApprovedServiceScope(targetUrl, componentFilter))
    return { ok: false, error: 'Unapproved service scope' };
  const key = `${targetUrl}::${componentFilter}`;
  const cached = responseCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  if (inflightRequests.has(key)) {
    return inflightRequests.get(key);
  }

  for (const [cacheKey, entry] of responseCache) {
    if (Date.now() - entry.ts >= CACHE_TTL_MS) responseCache.delete(cacheKey);
  }
  const promise = enqueueCheck(() => performCheck(targetUrl, componentFilter))
    .then((data) => {
      if (data?.ok) {
        if (responseCache.size >= 256) responseCache.delete(responseCache.keys().next().value);
        responseCache.set(key, { ts: Date.now(), data });
      }
      return data;
    })
    .catch(() => ({ ok: false, error: 'Status check failed' }))
    .finally(() => inflightRequests.delete(key));

  inflightRequests.set(key, promise);
  return promise;
}

/**
 * Vite plugin exposing GET /api/status-check?url=<encodedUrl>&component=<optionalFilter>
 */
export function statusProxyPlugin() {
  const middleware = async (req, res, next) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== '/api/status-check') return next();
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return send(405, { ok: false, error: 'Method not allowed' });
    }
    const target = reqUrl.searchParams.get('url');
    const componentFilter = reqUrl.searchParams.get('component') || '';
    if (
      !target ||
      !isApprovedTarget(target) ||
      !isApprovedServiceScope(new URL(target).href, componentFilter)
    ) {
      return send(400, { ok: false, error: 'Unapproved provider or invalid component filter' });
    }
    const result = await checkTargetStatus(target, componentFilter);
    return send(result.ok ? 200 : 503, result);
  };

  return {
    name: 'uptime-status-proxy',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
