# Dashboard bug-fix report — 3.6.1

Scope: all nine findings supplied for the BI review build. Changes build on the previously cleaned source archive; original archive is unchanged.

| Finding | Correction | Verification |
|---|---|---|
| Concurrent requests turn services gray | Browser batches reduced from 15 to 6. Server queues distinct approved URL/filter combinations with 24 active checks, deduplicates identical checks and caches results. Transient transport failures retain the last known result with a stale indicator; no false history entry is recorded. | Queue test: 65 tasks, peak 24, all completed. No real multi-user load test. |
| Storage writes freeze dashboard | Safe storage helpers handle blocked access and quota failures; chart-update events continue even when history cannot persist. Session settings remain usable; warning shown for monitoring persistence failures. Sidebar and theme also use guarded storage. | Simulated blocked storage and quota failure test. Browser chart rendering not tested. |
| Polling continues after exit | Pagehide clears interval and aborts client fetches; pending batches stop. Back/forward cache restoration restarts monitoring. Server checks already submitted may finish for other clients. | Source inspection and build; browser navigation test pending. |
| Re-added shared services lose filter | Resolve catalogue identity using name plus endpoint, preserve original ID/filter, migrate matching saved entries, reject ambiguous scopes. Planet DDS never falls back to unscoped product data. | Denticon/Cloud 9 and unmatched-filter regression tests. |
| Theme controls disagree | Shared reactive Alpine theme state and a single ThemeManager for header and settings; system theme respected until explicit selection. | Mock DOM theme manager test; interactive browser test pending. |
| Slack/Google errors trigger extra checks | Dedicated status feeds return explicit unknown on failure without generic probes. | Simulated rejected and empty vendor responses. |
| Fractional 3CX regions | Count parsed region sections, independently of component-cell count. | Odd-cell HTML fixture: 5 components, 2 regions. |
| Overview fallback is 60 seconds | Overview uses the shared 300,000 ms default; settings retain two- or five-minute intervals. | Existing polling normalisation test and source inspection. |
| Unused template code | Remove demo Alpine registrations, fake data generators, quick-add mock, demo notifications and dead /users route from main.js. | ESLint and build. |

## Validation
- Node.js 22.16.0, original archive dependencies: 11 automated tests passed (5 existing and 6 added).
- ESLint passed; Vite build passed using installed CLI entry points. The source ZIP had flattened npm executable symlinks, so direct Node invocation was used instead of npm run build. Use npm ci on a fresh checkout.
- Existing ApexCharts bundle warning remains (approximately 749 kB minified).
- No live provider requests, browser end-to-end tests, production load tests, fresh npm install or vulnerability audit performed.

## Decisions and remaining limitations
- Server concurrency 24 and browser concurrency 6 are conservative initial settings, not benchmarked capacity. Browser request timeout increased to 120 seconds to allow queued checks. A slow provider may delay a batch; overlapping polls in one tab are prevented.
- Only catalogue-approved endpoint/filter pairs may be queried, keeping the queue's distinct keys bounded. Shared endpoints require the catalogue service name on re-add. Existing custom aliases without an identifiable product may need removal and re-addition.
- A stale result is not a verified current status. Initial failed checks remain unknown; genuine upstream errors can still report unknown.
- Browser cancellation stops client requests and further batches; shared server work already queued or started may complete. The application still uses browser-driven monitoring and localStorage, rather than a central worker/database.
- Existing production readiness gaps (authentication, RBAC, shared storage, standalone backend and deployment review) remain outside this bug-fix scope.
