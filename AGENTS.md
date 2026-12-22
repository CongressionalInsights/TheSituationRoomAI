# TheSituationRoom repository guidance

## Scope and source truth

- Work inside this repository unless the task explicitly widens scope. Preserve unrelated local changes.
- Treat checked-in code, `data/feeds.json`, current workflows, generated monitor artifacts, and live endpoint readback as source truth. Memory may provide context but does not own repo policy or current feed health.
- Keep changes small, preserve required tests and attribution, and verify claims with commands or artifacts before reporting them as complete.
- Production deploys, secret or permission changes, external sends, destructive cache/data actions, and paid work require explicit authorization from the current task or an applicable standing grant.

## Standing TSR maintenance authority (November 17, 2026, Eastern time)

- For assigned routine TSR maintenance, the owner of the pinned TSR Core may use this repository’s normal branch and PR workflow, run required CI, repair in-scope CI and verification failures, and merge through native branch protection after the exact head passes all required checks. Carry covered work through normal live verification without another phase approval.
- The grant covers existing automatic GitHub Pages publication and releases to the existing Cloud Run services `situation-room-feed` and `situation-room-mcp` in project `situationroom-ai-20260112`, region `us-central1`, using existing settings and ordinary usage. It covers native, guarded restoration of captured serving traffic within the release’s limit and cleanup of verified temporary tags owned by that release.
- Bind releases to the exact reviewed source. Keep source, artifact, image, configuration, and provenance gates, verify the isolated candidate before promoting traffic, and verify canonical serving and Pages artifacts afterward as applicable. Respect existing project holds and native protections. Reconcile uncertain effects before another write and never replay a spent dispatch.
- Use existing access for routine anonymous public reads and in-scope tests. Retain evidence sufficient to validate or diagnose the result and keep credentials and private material out of shared artifacts.
- Escalate new services or resources, rights, secrets, access, material cost or scope changes, new audiences or outreach, destructive work beyond this grant, and any requested protection bypass.

## Repository map

- `public/`: client UI, configuration, assets, Leaflet styles, and `geo/us-states.geojson`.
- `data/feeds.json`: canonical feed registry and default fetch/refresh settings.
- `gcp/`: Cloud Run feed, OpenAI, OpenSky, ACLED, and MCP proxies plus the state connector.
- `server.mjs`: local UI server and feed proxy.
- `scripts/`: feed sync, cache/build, validation, and monitor tooling.
- `analysis/`: monitor reports, snapshots, Denario output, and geo/congress evidence.
- `logos/`: branding assets.

## Core workflow

- Use Node 24 from `.nvmrc`.
- Run locally with `node server.mjs`; verify `http://localhost:5173/api/feeds` and use `/api/feed?id=<feed-id>&force=1` for a targeted refresh.
- After editing `data/feeds.json`, run `node scripts/sync-feeds.mjs` and `node scripts/verify_feeds_sync.mjs` so public, feed-proxy, and MCP copies remain aligned.
- Build generated surfaces with `node scripts/build_static_cache.mjs`, `node scripts/build_denario.mjs`, and `node scripts/build_frontend.mjs` as applicable. Do not hand-edit the versioned frontend bundle when the build script owns it.
- Validate with `node scripts/verify_public.mjs`, `npm test`, and `npm run test:ui` according to scope.
- Monitor entrypoints are `npm run monitor:core`, `monitor:all`, `monitor:docs`, and `monitor:report`; inspect both `analysis/monitor/latest.json` and `.md` before patching an alert.

## Data and architecture invariants

- Feed IDs are lowercase kebab case. Keyed feeds use `requiresKey`, `keyGroup`, and server proxy routing; never put server-managed keys in `data/feeds.json` or client settings.
- For state-level feeds, keep `jurisdictionLevel`, `supportsParams`, `defaultParams`, `capabilities`, and `paramStrategy` declarative and consistent across UI, proxies, and MCP.
- Browser traffic reaches the configured Cloud Run feed proxy through `public/services/api.js`; static cache under `data/` is the fallback when proxies fail.
- MCP remains public, read-only, stateless, and parity-aligned across `catalog.sources`, `raw.fetch`, `raw.history`, `money.flows`, `signals.list`, `signals.get`, and `search.smart`.
- When a feed category, panel, or filter changes, update `public/app.js` defaults/wiring, map legend/toggles, attribution, search state, and `buildChatContext()` so UI, search, and AI briefings remain consistent.
- Keep stable panel IDs and list keys; they drive layout persistence and settings.

## Security and deployment

- Server-managed API keys live in GCP Secret Manager and are injected by deploy workflows. Client settings may hold only user-provided OpenAI keys and local preferences.
- Keep MCP dependency overrides and the MCP, ACLED, and state-connector manifests/lockfiles aligned; `scripts/test/proxy-dependencies.spec.mjs` owns these contracts. When a package or lockfile changes, run `npm audit --prefix gcp/<service> --audit-level=high` for the affected service.
- Pages deploys from non-main branches can be overwritten by the next scheduled `main` run. Verify the target branch/SHA before treating a preview as durable.
- For Feed Proxy release changes, run `node --test scripts/test/feed-release.spec.mjs`. Authorized releases use `workflow_dispatch` on `main` with the reviewed `expected_sha` matching workflow and checkout SHA and `sync_secret_versions:false`. Preserve captured secret bindings and configuration; `scripts/deploy_feed_candidate.sh` verifies the zero-traffic candidate, build provenance, and canonical serving identity/content before acceptance, with guarded rollback and release-tag cleanup.
- Deploy workflows sync feeds before proxies deploy. Feed and MCP deploys preserve sentinel findings as artifacts with `--allow-alerts`; do not erase monitor evidence merely to keep a deploy green.
- Proxy Secret Manager steps must compare before adding a version so unchanged values reuse the latest version. When changing these steps, run `node --test --test-name-pattern="proxy deploy workflows preserve an unchanged Secret Manager version" scripts/test/monitor.spec.mjs`.
- For SWPC parsing or MCP deploy safety changes, preserve the serving revision's secret bindings, validate an isolated zero-traffic candidate with `node scripts/verify_mcp_candidate.mjs <candidate-mcp-url>`, and promote only the verified revision within the task's deployment authorization. Run `node --test scripts/test/mcp-proxy.spec.mjs scripts/test/monitor.spec.mjs` for these contracts.
- For CISA KEV normalization or MCP release changes, preserve full-catalog CVE identity, provenance, and `forensicTriage` parity. Run `node --test scripts/test/mcp-proxy.spec.mjs scripts/test/verify_cisa_candidate.spec.mjs`; an authorized CISA-only release must bind the exact reviewed `expected_sha`, verify both the isolated candidate and canonical MCP endpoint with `node scripts/verify_cisa_candidate.mjs <exact-mcp-endpoint>`, require matching catalog and eligible-CVE digests plus selected identity, and restore captured traffic if promotion or parity fails.
- For MCP native source/image or release-preservation changes, run `node --test scripts/test/mcp-native-release.spec.mjs scripts/test/feed-native-build.spec.mjs scripts/test/feed-release.spec.mjs scripts/test/candidate-only.spec.mjs` plus the MCP/monitor and specialized release fixtures below. See `scripts/MCP_RELEASE.md`. MCP releases reject secret synchronization before authentication, independently verify the exact create-only native archive/build/image before image-only deployment, compare full non-image configuration and IAM policy, and require candidate/canonical `/health/build` identity. No latest-build inference, API/access repair or configuration update flags are admitted.
- For MCP release-tag or minimum-instance changes, keep the service minimum at one and isolated candidate revisions at zero, require any pre-existing serving tag to match the captured rollback revision exactly, verify the canonical endpoint after promotion, and retire only the approved old tag plus the current release's temporary smoke tag. Run `node --test --test-name-pattern="mcp proxy deploy workflow preserves the deployed secret bindings by default" scripts/test/monitor.spec.mjs`.
- For MCP metadata-only release changes, run `node --test scripts/test/verify_mcp_metadata_candidate.spec.mjs`. The provider-independent `metadata_only` exception is pinned to approved SHA `6dd6a85383a394f9d622a1aacfc3e319c1ef5250`, excludes CISA mode and secret synchronization, and requires matching candidate/canonical metadata fingerprints through `node scripts/verify_mcp_metadata_candidate.mjs <exact-mcp-endpoint>`. Later releases retain normal provider and typed-series gates; metadata verification alone does not prove provider health.
- For EIA proxy, static-cache, or public-payload changes, preserve credential-field sanitization across Feed Proxy, MCP, monitor serialization, and public verification; static publication must fail closed through the server-side Feed Proxy. Run `node --test scripts/test/feeds.spec.mjs scripts/test/mcp-proxy.spec.mjs scripts/test/monitor.spec.mjs` and `node scripts/verify_public.mjs`.
- The daily data-stream workflow checks deployed feed, MCP, and Pages surfaces and uploads `analysis/monitor/`; distinguish operational severity from reduced observation coverage.
- For EIA/BLS normalization or non-CISA MCP release changes, run `node --test --test-name-pattern="typed series release report" scripts/test/monitor.spec.mjs`. Before authorized promotion, validate the collected candidate report with `node scripts/verify_typed_series_report.mjs analysis/monitor/latest.json <exact-candidate-mcp-endpoint>`; stale/fallback data, malformed observations, insufficient list/comparison coverage, and numeric availability loss hold release. Raw and list are independent acquisitions, so this gate does not prove exact numeric equality or publication timeliness.

## Validation by change type

- Feed registry or sync: `npm test`, sync verification, `/api/feed` readback, and in-app Feed Health.
- State-connector request/adapter changes: `node --test scripts/test/state-connector.spec.mjs gcp/state-connector/test/*.spec.mjs`. For rulemaking or executive-order adapters, update `gcp/state-connector/test/adapters.spec.mjs` fixtures, sweep similar adapters for navigation/archive/duplicate-format noise, and verify provider output plus `/api/feed` and MCP `signals.list` wrappers.
- ACLED pagination changes: run the inert `node --test scripts/test/acled-pagination.spec.mjs` fixtures; discovery-probe semantics and request budgets are owned by `gcp/acled-proxy/README.md`. For ACLED deploy changes, preserve deployed secret bindings by default; manual `sync_secret_versions` requires exact credential-change authorization. Releases require `workflow_dispatch` on `main` with the full reviewed `expected_sha` matching both the workflow and checkout SHA before authentication. Run `node --test scripts/test/acled-release-guard.spec.mjs` and `node --test --test-name-pattern="acled proxy deploy workflow preserves deployed secret bindings" scripts/test/monitor.spec.mjs`.
- OpenStates `state-legislation` fallback/cache changes: `node --test scripts/test/mcp-proxy.spec.mjs scripts/test/feeds.spec.mjs`; verify query-shaped `raw.fetch` keeps `fallbackUsed:false` instead of serving the static live-cache snapshot.
- Static cache fallback/error handling: `node --test scripts/test/feeds.spec.mjs`; upstream quota/error payloads must not be published as healthy snapshots.
- GDELT Pages sampler changes: run `python3 -B -m unittest scripts.test.test_gdelt_snapshot` from the repository root. The fixtures use simulated downloads and run separately from `npm test`. The Pages workflow generates `public/data/gdelt-reports.json` with `scripts/gdelt_snapshot.py`.
- NASA FIRMS ingestion/normalization: keep the CSV helpers aligned across `scripts/`, Feed Proxy, and MCP; select the newest valid acquisitions across the full input before the 200-item cap, preserving NOAA fallback provenance and unknown timestamps. Run `node --test --test-name-pattern="FIRMS" scripts/test/feeds.spec.mjs scripts/test/mcp-proxy.spec.mjs`.
- OpenAQ transport changes: preserve the default Feed Proxy MCP route's source identity/schema checks and forced-error behavior; explicit options stay direct. MCP must keep credentials on the canonical HTTPS locations endpoint, reject redirects, and avoid snapshot fallback. Run `node --test --test-name-pattern="OpenAQ" scripts/test/feeds.spec.mjs scripts/test/mcp-proxy.spec.mjs`.
- UI/layout/theme: `npm run test:ui`, local server inspection, map interactivity, feed health, and per-panel timestamps. Keep theme changes centralized in CSS variables and `data-theme` rules.
- Monitor/data-stream changes: `npm run monitor:all` and review the canonical JSON/Markdown reports before and after.
- Volatile provider documentation in `data/feed-monitoring.json`: prefer reviewed `requiredSurfaceMarkers` over whole-page hashes. Run `node --test scripts/test/monitor.spec.mjs`; missing markers must remain `docs-contract-change` alerts while cosmetic churn stays quiet.
- Congress detail changes: run `node scripts/validate_congress_detail.mjs` against the relevant base and inspect the generated Congress evidence artifact.
- Congress.gov committee-report sorting: compare the top five citations for ascending and descending `sort=updateDate` queries before relying on ordering; matching results indicate degraded upstream sorting to monitor.
- Documentation-only operating-model edits: run a focused stale-text search and `git diff --check`.
