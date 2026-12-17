# Centralised IT Service Status Monitoring Dashboard

Internal technical review build for GTS and BI. This application consolidates public provider status feeds into a browser dashboard. It is based on the Metis Bootstrap Admin Dashboard; upstream copyright and MIT licence are retained in LICENSE.md.

## Stack and local review

JavaScript ES modules, Bootstrap, Alpine.js, ApexCharts, Vite and Node.js. Use Node.js 24 (see `.nvmrc`) and npm 10 or later. Install dependencies from the committed lockfile rather than copying node_modules.

```sh
npm ci
npm run dev
npm run lint
npm test
npm run build
npm run preview
```

The development and preview servers bind to loopback by default (ports 3000 and 4173 respectively). Vite preview is for local review, not production hosting. A static-only deployment does not provide the status API.

## Architecture

The browser schedules checks every five minutes by default; two minutes is available in Settings. The Node.js Vite middleware retrieves public vendor status information and normalises it. The 65 predefined provider entries are maintained in `src-modern/scripts/config/services.js`. Settings and up to 24 check records per service are browser-local; the proxy uses bounded in-memory caching. No central database, independent background worker or real authentication is implemented.

The proxy accepts only catalogue endpoints. New provider URLs must be reviewed and added to the shared catalogue before use. Upstream requests use HTTPS, validated and pinned public IPv4 addresses, bounded response sizes and no redirects. Providers requiring redirects or IPv6 may return unknown until their endpoints are reviewed. This is a defence-in-depth measure, not a substitute for network egress restrictions or independent security testing.

A reachable or unreachable status endpoint does not establish the underlying service's health. Unverified checks are displayed as unknown. Historical health is a sample-based indicator, not contractual uptime or an SLA measurement.

## Review status

Not approved for production. Do not expose the service publicly or deploy on sensitive BI infrastructure before security review, authentication, access control, network isolation and operational ownership are agreed. See `BI_REVIEW_NOTES.md` for changes, validation and remaining limitations.

## Bug-fix release 3.6.1

See [BUG_FIX_REPORT.md](BUG_FIX_REPORT.md) for the nine BI review fixes, validation and remaining limitations.
