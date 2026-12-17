import test from 'node:test';
import assert from 'node:assert/strict';
import { isApprovedTarget, isPublicIPv4, safeFetch } from './safe-upstream.mjs';
import { checkTargetStatus, statusProxyPlugin } from './status-proxy.mjs';
import { DEFAULT_SITES } from '../src-modern/scripts/config/services.js';
import { normalizePollInterval } from '../src-modern/scripts/config/polling.js';

test('catalogue contains 65 unique services and approved HTTPS endpoints', () => {
  assert.equal(DEFAULT_SITES.length, 65);
  assert.equal(new Set(DEFAULT_SITES.map((s) => s.id)).size, 65);
  for (const site of DEFAULT_SITES) assert.ok(isApprovedTarget(site.url));
});
test('rejects noncatalogue targets and unsafe URL variations', async () => {
  for (const url of [
    'http://127.0.0.1/',
    'https://169.254.169.254/',
    'https://localhost/',
    'https://status.1password.com.evil.example/',
    'https://user@status.1password.com/',
    'https://status.1password.com:444/',
    'https://status.1password.com/private',
  ]) {
    assert.equal(isApprovedTarget(url), false);
    assert.equal((await checkTargetStatus(url)).ok, false);
  }
  await assert.rejects(safeFetch('https://localhost/'));
});
test('rejects private and special-purpose IP ranges', () => {
  for (const ip of [
    '0.0.0.0',
    '10.1.2.3',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '198.18.0.1',
    '192.0.2.1',
    '203.0.113.1',
    '224.0.0.1',
    '::ffff:127.0.0.1',
  ])
    assert.equal(isPublicIPv4(ip), false);
  assert.equal(isPublicIPv4('8.8.8.8'), true);
});
test('polling accepts only two or five minutes, migrating old settings', () => {
  assert.equal(normalizePollInterval(120000), 120000);
  assert.equal(normalizePollInterval('300000'), 300000);
  for (const value of [30000, 60000, 0, -1, NaN, undefined])
    assert.equal(normalizePollInterval(value), 300000);
});
test('middleware rejects unsupported methods and destinations without network calls', async () => {
  let middleware;
  statusProxyPlugin().configureServer({
    middlewares: {
      use(fn) {
        middleware = fn;
      },
    },
  });
  for (const [method, url, status] of [
    ['POST', '/api/status-check', 405],
    ['GET', '/api/status-check?url=https%3A%2F%2Flocalhost%2F', 400],
  ]) {
    let code, body;
    await middleware(
      { method, url },
      {
        setHeader() {},
        writeHead(n) {
          code = n;
        },
        end(v) {
          body = JSON.parse(v);
        },
      },
      () => assert.fail('unexpected next')
    );
    assert.equal(code, status);
    assert.equal(body.ok, false);
  }
});

import { createCheckQueue } from './check-queue.mjs';
import { performCheck, parse3CX, scopeStatuspageComponents } from './status-proxy.mjs';
import {
  resolveCatalogueSite,
  isApprovedServiceScope,
} from '../src-modern/scripts/config/services.js';
import { readStorage, writeStorage, removeStorage } from '../src-modern/scripts/config/storage.js';
import { ThemeManager } from '../src-modern/scripts/utils/theme-manager.js';

test('queue accepts 65 distinct checks without exceeding its concurrency ceiling', async () => {
  const enqueue = createCheckQueue(24);
  let active = 0;
  let peak = 0;
  const results = await Promise.all(
    Array.from({ length: 65 }, (_, index) =>
      enqueue(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return index;
      })
    )
  );
  assert.equal(peak, 24);
  assert.deepEqual(
    results,
    Array.from({ length: 65 }, (_, index) => index)
  );
  await assert.rejects(
    enqueue(() => {
      throw new Error('failed');
    })
  );
  assert.equal(await enqueue(() => 42), 42);
});

test('blocked storage cannot throw into dashboard code', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('blocked');
    },
  });
  try {
    assert.equal(readStorage('checks'), null);
    assert.equal(writeStorage('checks', '{}'), false);
    assert.equal(removeStorage('checks'), false);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        setItem() {
          throw new Error('quota exceeded');
        },
      },
    });
    assert.equal(writeStorage('checks', '{}'), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  }
});

test('shared status page re-add preserves catalogue identity and product filter', async () => {
  const url = 'https://status.planetdds.com/';
  assert.equal(resolveCatalogueSite(' Denticon ', url).componentFilter, 'Denticon');
  assert.equal(resolveCatalogueSite('Cloud 9', url).id, 'cloud-9');
  assert.equal(resolveCatalogueSite('Ambiguous', url), null);
  assert.equal(isApprovedServiceScope(url, ''), false);
  assert.equal((await checkTargetStatus(url, '')).ok, false);
  assert.equal(isApprovedServiceScope(url, 'Denticon'), true);
  const components = [
    { name: 'Denticon', group: false },
    { name: 'Cloud 9', group: false },
  ];
  assert.deepEqual(scopeStatuspageComponents(components, 'Denticon'), [components[0]]);
  assert.deepEqual(scopeStatuspageComponents(components, 'Missing'), []);
});

test('failed Slack and Google feeds return immediately without generic fallback', async () => {
  for (const url of ['https://slack-status.com/', 'https://www.google.com/appsstatus/dashboard']) {
    let calls = 0;
    const result = await performCheck(url, '', async () => {
      calls++;
      throw new Error('provider unavailable');
    });
    assert.equal(calls, 1);
    assert.equal(result.state, 'unknown');
    assert.equal(result.label, 'Provider feed unavailable');
    const nonOk = await performCheck(url, '', async () => null);
    assert.equal(nonOk.label, 'Provider feed unavailable');
  }
});

test('3CX counts region sections rather than half of table cell counts', () => {
  const html =
    '<div class="zonetitle">Europe</div><table class="servertable"><td class="high">A</td><td class="normal">B</td><td class="ainormal">C</td></table>' +
    '<div class="zonetitle">Africa</div><table class="servertable"><td class="high">A</td><td class="normal">B</td></table>';
  const result = parse3CX(html, 10, 200);
  assert.equal(result.componentsTotal, 5);
  assert.match(result.description, /All 2 global regions/);
});

test('theme manager updates shared state and DOM through both controls', () => {
  const attrs = new Map();
  const state = { current: 'light' };
  globalThis.document = {
    documentElement: { setAttribute: (key, val) => attrs.set(key, val) },
    querySelectorAll: () => [],
  };
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
  try {
    const theme = new ThemeManager(state);
    theme.toggleTheme();
    assert.equal(state.current, 'dark');
    assert.equal(attrs.get('data-bs-theme'), 'dark');
    theme.setTheme('light');
    assert.equal(state.current, 'light');
    assert.equal(attrs.get('data-bs-theme'), 'light');
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});
import { parseCurve, explainFailure } from './status-proxy.mjs';

test('Curve only reports green for a complete recognized table on HTTP 200', () => {
  const rows = ['Dental', 'GRO', 'Payment Processing', 'Imaging', 'Business Analytics'].map(
    (name) =>
      '<tr><td>Curve ' +
      name +
      '</td><td><i class="fa-solid fa-circle text-[#27AE60]"></i></td></tr>'
  );
  const html = '<table><tr><th>System</th><th>Status</th></tr>' + rows.join('') + '</table>';
  assert.equal(parseCurve(html, 20, 200).componentsOperational, 5);
  assert.equal(parseCurve(html.replace('#27AE60', '#ffee22'), 20, 200), null);
  assert.equal(parseCurve(html.replace(rows[2], ''), 20, 200), null);
  assert.equal(parseCurve(html, 20, 503), null);
});
test('monitor failures are distinguished from provider outages', () => {
  for (const [code, label] of [
    ['ABORT_ERR', 'Check timed out'],
    ['ENOTFOUND', 'DNS lookup failed'],
    ['CERT_HAS_EXPIRED', 'TLS verification failed'],
  ]) {
    assert.equal(explainFailure(Object.assign(new Error(), { code }))[0], label);
  }
  assert.equal(explainFailure(new Error('Upstream redirects are disabled'))[0], 'Redirect blocked');
});
