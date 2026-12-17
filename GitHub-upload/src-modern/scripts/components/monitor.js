// ==========================================================================
// Monitor Component — live uptime engine + Alpine store + ApexCharts
// Supports 65+ platforms with bounded concurrency, live Statuspage/vendor
// APIs via /api/status-check, component scoping, and explicit unknown status.
// ==========================================================================

import Alpine from 'alpinejs';
import { readStorage, writeStorage, removeStorage } from '../config/storage.js';
import { DEFAULT_SITES, resolveCatalogueSite } from '../config/services.js';
import { DEFAULT_POLL_MS, normalizePollInterval } from '../config/polling.js';
export { DEFAULT_SITES } from '../config/services.js';
import { STATUS } from '../utils/chart-palette.js';
import ApexCharts from '../utils/apex.js';

const MAX_CHECK_SLOTS = 24;
const PROXY_TIMEOUT_MS = 120_000;
const POLL_BATCH_SIZE = 6;
const LS_SITES_KEY = 'uptime-sites-v4';
const LS_CHECKS_KEY = 'uptime-checks-v4';
const LS_SETTINGS_KEY = 'uptime-monitor-settings-v1';

// ---------------------------------------------------------------------------
// Settings & Persistence
// ---------------------------------------------------------------------------
export function loadMonitorSettings() {
  const defaults = {
    pollIntervalMs: DEFAULT_POLL_MS,
    showIncidentBanner: true,
  };
  try {
    const raw = readStorage(LS_SETTINGS_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      return {
        pollIntervalMs: normalizePollInterval(saved?.pollIntervalMs),
        showIncidentBanner: saved?.showIncidentBanner !== false,
      };
    }
  } catch {
    /* ignore */
  }
  return defaults;
}

export function saveMonitorSettings(settings) {
  return writeStorage(
    LS_SETTINGS_KEY,
    JSON.stringify({ ...settings, pollIntervalMs: normalizePollInterval(settings.pollIntervalMs) })
  );
}

function loadSites() {
  try {
    const raw = readStorage(LS_SITES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed))
        return parsed.map((site) => {
          const match = resolveCatalogueSite(site.name, site.url);
          return match ? { ...site, componentFilter: match.componentFilter || '' } : site;
        });
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_SITES.map((s) => ({ ...s }));
}

function saveSites(sites) {
  return writeStorage(LS_SITES_KEY, JSON.stringify(sites));
}

function loadChecks() {
  try {
    const raw = readStorage(LS_CHECKS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return {};
}

function saveChecks(checks) {
  return writeStorage(LS_CHECKS_KEY, JSON.stringify(checks));
}

function recordCheck(checks, id, result) {
  if (!checks[id]) checks[id] = [];
  checks[id].push({
    ts: Date.now(),
    time: new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
    state: result.state,
    latencyMs: result.latencyMs,
    compOp: result.componentsOperational ?? 0,
    compTotal: result.componentsTotal ?? 0,
  });
  while (checks[id].length > MAX_CHECK_SLOTS) checks[id].shift();
}

function computeTrackedUptimePct(checks, id) {
  const list = (checks[id] || []).filter((item) => item.state !== 'unknown');
  if (list.length === 0) return null;
  const score = list.reduce((sum, item) => {
    if (item.state === 'operational' || item.state === 'maintenance') return sum + 1;
    if (item.state === 'degraded') return sum + 0.5;
    return sum;
  }, 0);
  return Math.round((score / list.length) * 1000) / 10;
}

function computeHealthPct(site, checks) {
  if (site.componentsTotal > 0) {
    return Math.round((site.componentsOperational / site.componentsTotal) * 1000) / 10;
  }
  return computeTrackedUptimePct(checks, site.id);
}

function makeEmptySite(site) {
  return {
    category: 'Custom',
    componentFilter: '',
    ...site,
    state: 'unknown',
    label: 'Checking…',
    bsClass: 'secondary',
    description: '',
    method: null,
    latencyMs: null,
    componentsTotal: 0,
    componentsOperational: 0,
    affectedComponents: [],
    incidents: [],
    upstreamUpdatedAt: null,
    checking: false,
    stale: false,
    lastChecked: null,
  };
}

// ---------------------------------------------------------------------------
// Live Probes
// ---------------------------------------------------------------------------
async function probeViaProxy(url, componentFilter, signal) {
  try {
    const qs = new URLSearchParams({ url });
    if (componentFilter) qs.set('component', componentFilter);
    const res = await fetch(`/api/status-check?${qs.toString()}`, {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROXY_TIMEOUT_MS)]),
    });
    if (res.status === 429 || res.status >= 500) return { transient: true };
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('json')) return null;
    const data = await res.json();
    if (!data?.ok) return null;
    return data;
  } catch {
    return { transient: true };
  }
}

async function probeSite(site, signal) {
  return (
    (await probeViaProxy(site.url, site.componentFilter || '', signal)) || {
      state: 'unknown',
      label: 'Status unavailable',
      bsClass: 'secondary',
      description: 'No verified provider status received from the monitoring proxy.',
      method: null,
      latencyMs: null,
    }
  );
}

// ---------------------------------------------------------------------------
// Alpine store: $store.monitor
// ---------------------------------------------------------------------------
export function initMonitorStore() {
  Alpine.store('monitor', {
    sites: [],
    checks: {},
    settings: loadMonitorSettings(),
    lastChecked: null,
    polling: false,
    storageWarning: false,
    defaultPollMs: DEFAULT_POLL_MS,

    // UI Filters (used on Overview)
    searchQuery: '',
    filterState: 'all',
    filterCategory: 'All',
    viewMode: 'grid',

    get categories() {
      const set = new Set(this.sites.map((s) => s.category || 'Custom'));
      return ['All', ...Array.from(set).sort()];
    },

    get filteredSites() {
      const q = this.searchQuery.trim().toLowerCase();
      return this.sites.filter((s) => {
        if (this.filterCategory !== 'All' && (s.category || 'Custom') !== this.filterCategory) {
          return false;
        }
        if (this.filterState === 'operational' && s.state !== 'operational') return false;
        if (
          this.filterState === 'issues' &&
          s.state !== 'degraded' &&
          s.state !== 'outage' &&
          s.state !== 'maintenance'
        ) {
          return false;
        }
        if (this.filterState === 'live' && !this.isLiveFeed(s.method)) return false;
        if (q) {
          const hay =
            `${s.name} ${s.category || ''} ${s.statusPage} ${s.description || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    },

    get totalSites() {
      return this.sites.length;
    },
    get operationalCount() {
      return this.sites.filter((s) => s.state === 'operational').length;
    },
    get degradedCount() {
      return this.sites.filter((s) => s.state === 'degraded' || s.state === 'maintenance').length;
    },
    get outageCount() {
      return this.sites.filter((s) => s.state === 'outage').length;
    },
    get unknownCount() {
      return this.sites.filter((s) => s.state === 'unknown').length;
    },
    get issuesCount() {
      return this.degradedCount + this.outageCount;
    },
    get staleCount() {
      return this.sites.filter((s) => s.stale).length;
    },
    get allOperational() {
      return (
        this.outageCount === 0 &&
        this.degradedCount === 0 &&
        this.unknownCount === 0 &&
        this.staleCount === 0 &&
        this.sites.length > 0
      );
    },
    get hasIssues() {
      return this.outageCount > 0 || this.degradedCount > 0;
    },

    get activeIssues() {
      return this.sites
        .filter(
          (s) =>
            s.state === 'degraded' ||
            s.state === 'outage' ||
            s.state === 'maintenance' ||
            s.incidents.length > 0 ||
            s.affectedComponents.length > 0
        )
        .map((s) => ({
          id: s.id,
          name: s.name,
          state: s.state,
          label: s.label,
          bsClass: s.bsClass,
          description: s.description,
          statusPage: s.statusPage,
          affectedComponents: s.affectedComponents,
          incidents: s.incidents,
        }));
    },

    get avgHealthPct() {
      const vals = this.sites
        .map((s) => computeHealthPct(s, this.checks))
        .filter((v) => v !== null);
      if (!vals.length) return null;
      return (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
    },

    get liveApiCount() {
      return this.sites.filter((s) => this.isLiveFeed(s.method)).length;
    },

    get headerLabel() {
      if (this.outageCount > 0)
        return `${this.outageCount} Outage${this.outageCount !== 1 ? 's' : ''}`;
      if (this.degradedCount > 0) return `${this.degradedCount} Degraded`;
      if (this.sites.length === 0) return 'No services';
      if (this.unknownCount > 0) return `${this.unknownCount} Status Unavailable`;
      if (this.staleCount > 0) return `${this.staleCount} Checks Stale`;
      return 'All Systems Operational';
    },

    get headerBs() {
      if (this.outageCount > 0) return 'danger';
      if (this.degradedCount > 0) return 'warning';
      if (this.unknownCount > 0 || this.staleCount > 0 || this.sites.length === 0)
        return 'secondary';
      return 'success';
    },

    isLiveFeed(method) {
      return method === 'statuspage' || method === 'live-api' || method === 'live-parse';
    },

    init() {
      this.settings = loadMonitorSettings();
      this.sites = loadSites().map(makeEmptySite);
      this.checks = loadChecks();
    },

    async pollAll() {
      if (this.polling || !pollController || pollController.signal.aborted) return;
      const signal = pollController.signal;
      this.polling = true;
      try {
        for (let i = 0; i < this.sites.length; i += POLL_BATCH_SIZE) {
          if (signal.aborted) break;
          const batch = this.sites.slice(i, i + POLL_BATCH_SIZE);
          await Promise.all(batch.map((s) => this._pollSite(s, signal)));
        }
        if (!signal.aborted) {
          this.lastChecked = new Date().toLocaleTimeString();
          this.storageWarning = !saveChecks(this.checks) || this.storageWarning;
          window.dispatchEvent(new CustomEvent('monitor:updated'));
        }
      } finally {
        this.polling = false;
        if (signal.aborted && pollController && !pollController.signal.aborted) this.pollAll();
      }
    },

    async _pollSite(site, signal) {
      if (signal.aborted) return;
      site.checking = true;
      try {
        const result = await probeSite(site, signal);
        if (signal.aborted) return;
        if (result.transient) {
          site.stale = true;
          if (!site.lastChecked) site.label = 'Check deferred';
          return;
        }
        site.stale = false;
        site.state = result.state;
        site.label = result.label;
        site.bsClass = result.bsClass;
        site.description = result.description;
        site.method = result.method;
        site.latencyMs = result.latencyMs;
        site.componentsTotal = result.componentsTotal ?? 0;
        site.componentsOperational = result.componentsOperational ?? 0;
        site.affectedComponents = result.affectedComponents ?? [];
        site.incidents = result.incidents ?? [];
        site.upstreamUpdatedAt = result.upstreamUpdatedAt ?? null;
        site.lastChecked = new Date().toLocaleTimeString();
        recordCheck(this.checks, site.id, result);
      } finally {
        site.checking = false;
      }
    },

    healthPct(site) {
      return computeHealthPct(site, this.checks);
    },

    checkSlots(id) {
      const list = this.checks[id] || [];
      const filled = Array(MAX_CHECK_SLOTS).fill(null);
      list.forEach((slot, i) => {
        filled[MAX_CHECK_SLOTS - list.length + i] = slot;
      });
      return filled;
    },

    checkCount(id) {
      return (this.checks[id] || []).length;
    },

    methodLabel(method) {
      return (
        {
          statuspage: 'Statuspage API',
          'live-api': 'Live API',
          'live-parse': 'Live Parse',
          'http-check': 'HTTP Check',
          probe: 'Probe',
        }[method] ?? '…'
      );
    },

    borderClass(state) {
      return (
        {
          operational: 'border-success',
          degraded: 'border-warning',
          maintenance: 'border-info',
          outage: 'border-danger',
          unknown: 'border-secondary',
        }[state] ?? 'border-secondary'
      );
    },

    addSite(site) {
      if (this.sites.find((s) => s.id === site.id)) return false;
      const newSite = makeEmptySite(site);
      this.sites.push(newSite);
      this.storageWarning = !saveSites(this._exportableSites()) || this.storageWarning;
      this.pollAll();
      return true;
    },

    removeSite(id) {
      this.sites = this.sites.filter((s) => s.id !== id);
      this.storageWarning = !saveSites(this._exportableSites()) || this.storageWarning;
      window.dispatchEvent(new CustomEvent('monitor:updated'));
    },

    resetDefaultSites() {
      this.sites = DEFAULT_SITES.map(makeEmptySite);
      this.storageWarning = !saveSites(this._exportableSites()) || this.storageWarning;
      this.pollAll();
    },

    clearHistory() {
      this.checks = {};
      this.storageWarning = !removeStorage(LS_CHECKS_KEY) || this.storageWarning;
      this.pollAll();
    },

    _exportableSites() {
      return this.sites.map(({ id, name, category, url, statusPage, componentFilter }) => ({
        id,
        name,
        category: category || 'Custom',
        url,
        statusPage,
        ...(componentFilter ? { componentFilter } : {}),
      }));
    },
  });
}

// ---------------------------------------------------------------------------
// Dashboard Charts (scaled cleanly for 65+ platforms)
// ---------------------------------------------------------------------------
export class MonitorDashboardManager {
  constructor() {
    this.charts = new Map();
    this._onUpdated = () => this.renderAll();
    window.addEventListener('monitor:updated', this._onUpdated);

    const store = Alpine.store('monitor');
    if (store && !store.polling && store.lastChecked) {
      this.renderAll();
    }
  }

  renderAll() {
    this.renderUptimeChart();
    this.renderStatusDonut();
    this.renderLatencyChart();
  }

  renderUptimeChart() {
    const el = document.getElementById('uptimeRadialChart');
    if (!el) return;
    const store = Alpine.store('monitor');
    const total = store.totalSites || 1;
    const avgHealth = Number(store.avgHealthPct ?? 0);
    const opPct = Math.round((store.operationalCount / total) * 1000) / 10;
    const livePct = Math.round((store.liveApiCount / total) * 1000) / 10;

    const series = [avgHealth, opPct, livePct];
    const labels = ['Component Health', 'Fully Operational', 'Live API Feeds'];

    const existing = this.charts.get('uptimeRadial');
    if (existing) {
      existing.updateOptions({ series, labels }, false, true);
      return;
    }

    const chart = new ApexCharts(el, {
      chart: { type: 'radialBar', height: 280, toolbar: { show: false } },
      series,
      labels,
      colors: [STATUS.success, STATUS.info, '#6366f1'],
      plotOptions: {
        radialBar: {
          hollow: { size: '38%' },
          dataLabels: {
            name: { fontSize: '12px' },
            value: { fontSize: '14px', formatter: (v) => v + '%' },
            total: {
              show: true,
              label: 'Avg Health',
              formatter: () => (Alpine.store('monitor').avgHealthPct ?? '—') + '%',
            },
          },
        },
      },
      legend: { show: true, position: 'bottom' },
    });
    chart.render();
    this.charts.set('uptimeRadial', chart);
  }

  renderStatusDonut() {
    const el = document.getElementById('statusDonutChart');
    if (!el) return;
    const store = Alpine.store('monitor');
    const series = [
      store.operationalCount,
      store.degradedCount,
      store.outageCount,
      store.unknownCount,
    ];
    const existing = this.charts.get('donut');
    if (existing) {
      existing.updateSeries(series);
      return;
    }

    const chart = new ApexCharts(el, {
      chart: { type: 'donut', height: 260 },
      series,
      labels: ['Operational', 'Degraded / Maint.', 'Outage', 'Unknown'],
      colors: [STATUS.success, STATUS.warning, STATUS.danger, '#64748b'],
      legend: { position: 'bottom' },
      dataLabels: { enabled: false },
      plotOptions: { pie: { donut: { size: '62%' } } },
    });
    chart.render();
    this.charts.set('donut', chart);
  }

  renderLatencyChart() {
    const el = document.getElementById('latencyBarChart');
    if (!el) return;
    const store = Alpine.store('monitor');
    // Show top 10 slowest polled sites so chart labels stay readable at 65+ scale
    const topSlow = [...store.sites]
      .filter((s) => s.latencyMs !== null)
      .sort((a, b) => b.latencyMs - a.latencyMs)
      .slice(0, 10);

    const labels = topSlow.map((s) => s.name);
    const data = topSlow.map((s) => s.latencyMs);
    const colors = topSlow.map(
      (s) =>
        ({
          operational: STATUS.info,
          degraded: STATUS.warning,
          maintenance: STATUS.info,
          outage: STATUS.danger,
        })[s.state] ?? STATUS.info
    );

    const existing = this.charts.get('latency');
    if (existing) {
      existing.updateOptions(
        {
          xaxis: { categories: labels },
          series: [{ name: 'Latency (ms)', data }],
          colors,
        },
        false,
        true
      );
      return;
    }

    const chart = new ApexCharts(el, {
      chart: { type: 'bar', height: 240, toolbar: { show: false } },
      series: [{ name: 'Latency (ms)', data: data.length ? data : [0] }],
      xaxis: {
        categories: labels.length ? labels : [''],
        labels: { rotate: -25, trim: true },
      },
      colors: colors.length ? colors : [STATUS.info],
      plotOptions: { bar: { borderRadius: 4, columnWidth: '55%', distributed: true } },
      dataLabels: { enabled: false },
      yaxis: { labels: { formatter: (v) => v + ' ms' } },
      grid: { borderColor: 'rgba(0,0,0,0.08)', strokeDashArray: 4 },
      legend: { show: false },
    });
    chart.render();
    this.charts.set('latency', chart);
  }

  destroy() {
    window.removeEventListener('monitor:updated', this._onUpdated);
    this.charts.forEach((c) => c.destroy());
    this.charts.clear();
  }
}

let pollTimerId = null;
let pollController = null;

export function stopPolling() {
  clearInterval(pollTimerId);
  pollTimerId = null;
  pollController?.abort();
  pollController = null;
}

export function startPolling({ immediate = false } = {}) {
  clearInterval(pollTimerId);
  if (!pollController || pollController.signal.aborted) pollController = new AbortController();
  const store = Alpine.store('monitor');
  const interval = normalizePollInterval(store.settings.pollIntervalMs);
  pollTimerId = setInterval(() => store.pollAll(), interval);
  if (immediate) store.pollAll();
}
