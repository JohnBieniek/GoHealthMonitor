# Whimsy's Warden — Go Health Monitor

A portfolio-grade availability monitor built around a bounded Go worker pool and deployed at the Cloudflare edge. It checks John Bieniek's production applications and stable beta deployments, reports status and latency, and presents the results in a responsive operational dashboard.

[![Whimsy's Warden architecture](docs/architecture.svg)](docs/architecture.md)

Production is mounted into the Whimsy site at
[`experiencewhimsy.com/warden/`](https://experiencewhimsy.com/warden/). The
standalone Worker URL remains available as an operational fallback.

## Engineering highlights

- Concurrent Go probe engine with bounded workers, cancellation, connection reuse, redirect limits, TLS minimums, and deterministic result ordering.
- Shared declarative target inventory for production and beta environments.
- Cloudflare Worker cron checks every five minutes and persists the latest snapshot in KV.
- Transition-based alerts to Whimsy when a target is down or exceeds 500 ms, with duplicate suppression in KV.
- Alert delivery failures are logged without interrupting health snapshots. Pending alerts retry after fifteen minutes, then thirty minutes, with exponential backoff capped at six hours.
- Manual edge refresh, structured logs, no-store API responses, and static assets served by Workers.
- Accessible, dependency-free dashboard with production/beta filtering.

## Run the Go monitor

```powershell
go run ./cmd/healthmon -workers 8 -timeout 8s
```

## Test and deploy

Use Node.js 24 or newer for the mocked Worker tests (native TypeScript support).

```powershell
go test ./...
npm install
npm test
npm run types
npm run check
npm run deploy
```

Production deploys from `master` with `npm run deploy`. The public beta uses
the `develop` branch and deploys independently with `npm run deploy:develop`.
The beta has its own KV namespace and no alerting cron, so it cannot duplicate
production incident email.

Production mail goes from `warden@experiencewhimsy.com` to the verified
`alerts@experiencewhimsy.com` destination. A failed send stays pending in KV;
recovered targets are removed before a retry, and only accepted sends receive
per-target alert markers. An accepted-batch receipt lets the next check finish
any interrupted marker writes without resending the batch. If all KV writes
fail after the mail provider accepts a send, delivery remains uncertain and a
later retry can duplicate it. Logs distinguish mail rejection
(`ALERT_EMAIL_SEND_FAILED`) from accepted-mail bookkeeping failures
(`ALERT_RECEIPT_WRITE_FAILED` / `ALERT_STATE_WRITE_FAILED`). Other alert-storage
failures use `ALERT_PROCESSING_FAILED`; health snapshot failures still surface.
Retry state and acceptance receipts use separate KV keys, with at most one
mutation per key per scheduled check to respect KV write limits.

Targets live in [`config/targets.json`](config/targets.json). Add stable health URLs there; avoid ephemeral deployment hashes.
