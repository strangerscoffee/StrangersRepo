# Production release and background jobs

## Releases

When the workflow update is published with workflow-write access, Tests will run typechecking and API coverage alongside three browser shards. The required `test` check passes once every shard and the API job succeed. A separate production smoke check waits for the Cloudflare Workers build on the merged commit, then verifies release markers, public assets and sign-in boundaries. It uses read-only requests.

Publish releases through the existing Strangers publisher. A change to `.github/workflows/test.yml` requires GitHub workflow-write access as well as repository write access.

## Database cutover

Use the Cloudflare Workers Builds deploy command `npm run deploy:production` to apply migrations before the production Worker starts. Enable it by setting these values in the Workers Builds environment.

| Value | Purpose |
| --- | --- |
| `STRANGERS_MANAGED_SCHEMA=1` | Applies migrations during deployment and switches the Worker to a read-only readiness check |
| `CLOUDFLARE_ACCOUNT_ID` | Identifies the production Cloudflare account |
| `STRANGERS_D1_DATABASE_ID` | Identifies the existing `kitchen-diary` database and binds it to the deployed Worker |
| `STRANGERS_D1_MIGRATION_TOKEN` | A Cloudflare API credential with D1 Edit access to the account |

The release command builds and checks the Worker first, applies the existing migrations to the specified database, confirms the expected schema, then deploys. A Worker started with deployment-managed migrations returns a retryable 503 if the schema is incomplete. Local fixtures and legacy builds can still initialise missing migrations. Additive migrations let the preceding Worker run while a new one is released. Retain old columns and tables until they are outside the rollback window.

`npm run migrations:apply` applies the same migrations separately if the hosting setup already has a migration step. `npm run deploy:production -- --dry-run` builds without applying remote migrations or deploying.

## Browser assets and Admin reporting

Production builds publish content-addressed JavaScript and CSS for the current and preceding commits. A build needs Git history for both commits. An approved rollback should use a build with the needed asset versions or confirm the current and older shells in open tabs. Legacy asset paths remain available for tabs opened before the transition.

The Admin Overview reads dispatch-date and status totals maintained in the same D1 writes as order changes. Insights stores derived weekly sales, forecasts and roast plans for the current London date. Orders, catalogue entries, imports, mappings and forecasting settings invalidate those results. The scheduled reporting job warms the shared view, and the first request after a change can calculate it immediately. Advance the Insights cache namespace when changing the report model or shape. The invoice and order records remain authoritative.

An admin can rebuild the trade shadow with `POST /api/admin/reporting/trade-shadow` and verify it with `GET` on the same endpoint. It compares London order creation dates, bags, grams, and saved total pence against the source orders. It also checks the existing operations report's status, dispatch date, and grams for each order and compares its stored status-by-dispatch-date totals. All comparisons use the current reporting revision. A stale snapshot must be rebuilt before verification. The check supports up to 5,000 active orders and 50,000 orders in source history, and rebuilds update only the shadow snapshot.

## Independent integration queues

Create the following queues in the production Cloudflare account.

- `strangers-dispatch-email`
- `strangers-slack-orders`
- `strangers-quickbooks`
- `strangers-integration-recovery` for messages that exhaust retries

Set `STRANGERS_ENABLE_QUEUES=1` alongside the Cloudflare deploy command above. Each provider has an independent consumer. The queues carry references to durable work only. Existing state and lease rules control sending, retries and the handling of uncertain delivery. The five-minute scheduled sweep recovers due database records if a wake-up is missed. The notification settings show how long the oldest due dispatch email or Slack post has been waiting.

After enabling the queues, confirm the bindings on the deployed Worker and observe test deliveries from the normal provider test or sandbox flows. For rollback, recover the durable outbox and accounting states before replaying dead-letter messages.

## Private provider workers

The separate Worker configurations have service-binding entry points and disable public hosts and preview URLs. The main Worker uses its existing cron triggers and delegates through the enabled bindings. The private workers have no cron triggers. The Admin System health page reports each bound worker's readiness and Cloudflare version alongside the scheduled job outcomes.

| Worker configuration | Opt-in production build variable | Work and bindings |
| --- | --- | --- |
| `wrangler.royal-mail-tracking.jsonc` | `STRANGERS_ROYAL_MAIL_TRACKING_WORKER=1` | Reads the public tracking page via Browser Run and returns a bounded observation. The Worker has no booking credentials or database binding. |
| `wrangler.dispatch-email.jsonc` | `STRANGERS_DISPATCH_EMAIL_WORKER=1` | Processes wholesale email intents through the existing guarded sender. Use the current Trade D1 database and Resend setup. |
| `wrangler.slack-orders.jsonc` | `STRANGERS_SLACK_ORDERS_WORKER=1` | Processes wholesale order posts through the existing Slack sender. Use the current Trade D1 database and `SLACK_ORDERS_WEBHOOK_URL`. |

Each opt-in adds a service binding through `scripts/deploy-production.mjs`. The main Worker keeps the native Browser Run and in-process notification paths available when the respective opt-in is unset. With an opt-in active, a failed private call remains visible as a failed browser read or recovery sweep. The next eligible run uses the same durable state.

The Royal Mail Worker accepts only a normalized tracking reference and the existing choice of browser flow. The main Worker still owns reference selection, browser pacing, provider restrictions, receipt recording, booking reconciliation and dispatch. The local fallback uses the same parser. Confirm parity on current and replaced bookings before enabling it on live traffic.

### Stage wholesale queues

1. Check the combined Worker's actual consumers in Cloudflare. Identify the intended account, D1 database ID, queues and secrets for the selected notification worker. Rehearse with separate resources and synthetic recipients. Use the current sender settings, provider secret and daily email limit for dispatch email. Other email workloads still use the main Worker and share their delivery records.
2. Bring up the selected private worker with the shared schema already current. For a service-binding-only rehearsal, omit its `queues` section from the staged copy of the config. Verify the version and readiness in Admin after enabling its binding. Readiness checks database schema and provider configuration. It does not send a provider request.
3. When moving queue ownership, let in-flight deliveries settle and detach the old consumer before attaching the corresponding private Worker. The queue keeps its existing producer name and dead-letter queue. If `STRANGERS_ENABLE_QUEUES=1` is enabled, the main release continues to configure the producer and omits the isolated consumer. Confirm the actual attachment in Cloudflare before leaving the cutover.
4. Check the oldest waiting email and Slack post in the notification settings. Ensure the five-minute job succeeds and compare provider acceptance with saved delivery state. A missed wake-up leaves work in D1 for the sweep. For an interrupted Slack post, the saved claim escalates to review. For email, an eligible retry keeps the same provider key within its safe interval, and an older unconfirmed claim escalates to review.
5. To roll back, drain the private consumer and detach it before restoring the combined Worker's consumer. Unset the related opt-in and use the same database, provider settings and intent records. Review uncertain delivery in Admin before replaying anything from the dead-letter queue.

The combined Worker records wholesale notification intents when their binding is present. A private worker or provider outage can delay delivery while the saved work waits for recovery. Order alerts show the selected owner's readiness. Direct Admin test sends and the email flows outside the wholesale outbox use the main Worker's credentials.

The dedicated queue configs refer to the existing database by name. Pin the verified account and D1 ID in the deployment configuration when preparing the cutover. The combined Worker continues to own QuickBooks, booking recovery, customer and staff email outside the wholesale outbox, and the other existing jobs.
