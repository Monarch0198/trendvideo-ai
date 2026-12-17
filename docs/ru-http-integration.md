> **Актуальный этап PR №14** — [закрытый стенд Node 24, Docker, миграции и восстановление](amvera-stage.md). Ниже сохранены исходные условия и результаты предыдущего этапа. Стенд и диагностика диска — отдельные сборки.

# Local HTTP integration: stage 2 (not deployable)

This branch now has the static asset binding, non-overlapping scheduler and loopback-only synthetic HTTP harness. The Worker and all seven migrations are unchanged. The new runtime requires an explicitly supplied fake provider, an explicitly supplied initializer, and an isolated memory or temporary fixture database. It cannot be used to serve public traffic. No secrets from process.env are read; no real outbound provider request is made by the test harness.

## Evidence

Local Node 22.16.0 run: node --test tests/offline-http-runtime.test.mjs server/http-boundary.test.mjs — 11/11 pass (6 new fixtures + 5 existing HTTP-boundary checks). Exact hashes of the existing adapter and harness matched GitHub, and exact new tested file hashes were checked at upload. Tests exercise actual local sockets and SQLite using a small injected synthetic Worker, NOT the complete application. SQLite experimental warning in Node 22 expected.

Added tests/worker-http-smoke.test.mjs, which imports the real Worker and applies the legacy fixture plus all seven migration files, serves actual public assets, issues a synthetic test invoice, verifies local signatures, repeated callback, cookie recovery, no-store, scheduler cleanup and foreign-key check. This new integration test has NOT been executed in the local environment because the complete private repository is not available in the container. Run in Codex from the PR branch. No browser/payment URL navigation or actual network calls.

## Next single Codex verification

Check out spike/ru-sqlite-runtime at the current PR head in a sandbox. Run Node 24, then:

    node --test tests/sqlite-d1.test.mjs tests/node-worker-harness.test.mjs server/http-boundary.test.mjs tests/offline-http-runtime.test.mjs probes/amvera-sqlite/probe.test.mjs tests/worker-http-smoke.test.mjs
    TRENDVIDEO_TEST_RUNTIME=sqlite node --test tests/generation.test.cjs
    python3 tests/check_migrations.py

Run the original Miniflare regression as documented in tests/README.md when dependencies are available. Compare assertions and failure modes; never weaken tests to get PASS. The migration comments note D1 meta.changes can include trigger effects, whereas the prototype returns direct SQLite changes; specifically inspect affected call sites and concurrency/rollback behavior. No production deployment, data, secrets, or real external requests. No Amvera project yet. Report exact commands, counts and limitations. Fix only confirmed defects in the PR branch and re-run.

## Remaining blockers before a public server

- Full real Worker compatibility, browser/HTTPS tests and real Amvera disk guarantees remain unverified. Separate storage diagnostic is not a production server.
- 10 MB body bound needs a matching client strategy for two maximum base64 photos and JSON overhead, plus endpoint-specific limits and ingress validation. Current HTTP module drops spoofable forwarding headers and uses unknown IP bucket for support. Need trusted ingress contract for production IPs, real ingress timeouts, connection limits and rate limits.
- Add actual production startup/shutdown, safe migration journal, file persistence, single writer, backup/restore and independent failure tests only after choosing supported database storage. No automatic replay of ambiguous paid tasks. Keep the existing price table, authorization and atomic finance checks.
- Full Russian placement and legal checks (cross-border providers, notifications, NPD, updated documents) still required, plus Robokassa approval and external connectivity checks. Never use real data in diagnostics. Do not merge to main, change DNS, purchase or deploy without agreed release gate.
