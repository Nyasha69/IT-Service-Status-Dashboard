# BI technical review notes

## Changes to the supplied source

- Extracted the existing 65-service catalogue into a shared configuration module; retained service IDs, labels and endpoints.
- Restricted proxy targets to catalogue URLs, restricted HTTPS destinations, blocked non-public IPv4 DNS results, pinned the resolved address for TLS requests and disabled redirects. Limited response bodies to 2 MiB; bounded cache and in-flight work. Added request method and input validation.
- Removed direct browser fallback requests. Endpoint reachability and proxy failure now result in unknown rather than misleading service availability claims. Included unknown status in the aggregate header and donut chart; excluded unknown observations from sampled uptime calculations.
- Set default polling to five minutes with a two-minute option. Old 30/60-second preferences are normalised to five minutes. Corrected stale default-service count messages and added URL validation.
- Added a finally block so polling state is released on errors. Removed a redundant dynamic import and formatted JavaScript. Extended lint coverage to the proxy, configuration and tests.
- Set local-only server defaults and disabled permissive development CORS. Marked package private and replaced upstream package publishing metadata with internal project metadata.
- Removed generated bundles, installed dependencies, unrelated template screenshots, outdated template instructions, mock authentication test and unrelated publishing automation from the handover. Preserved original MIT licence and upstream changelog.

## Validation performed

On Node.js 22.16.0 using the dependencies included in the original archive: five Node tests passed (catalogue integrity, URL policy, IP policy, polling normalisation, middleware rejection); ESLint passed; Vite production build succeeded. Because ZIP extraction converted npm executable links to regular files, lint and build were invoked directly using their installed JavaScript entry points. The final archive does not contain node_modules; use npm ci. A fresh dependency installation and online vulnerability audit were not verified. Build warning: ApexCharts bundle approximately 749 kB minified; no attempt was made to conceal the warning.

## Remaining review items

- Live provider integrations, browser interactions, DNS pinning against real endpoints, redirect compatibility and end-to-end behaviour have not been tested. The 65 entries are configurations, not verified integrations.
- No corporate authentication, RBAC, central database, independent polling worker, central audit log or production application server. Browser polling continues only while an application instance is running.
- Egress firewall and isolation, request rate limiting, provider-specific status interpretation, handling of stale or ambiguous vendor data, persistence and load testing require further work. Local loopback and URL policy are not proof of production security.
- Existing provider parsers are retained and need validation against current vendor responses. The HTTPS-only and IPv4-only policy may affect some providers; reviewed endpoint updates may be necessary.
- Application and infrastructure ownership remain to be agreed between GTS and BI.
