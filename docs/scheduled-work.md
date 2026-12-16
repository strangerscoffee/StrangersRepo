# Background work and provider recovery

The existing Cron Triggers still select the jobs. Migration 120 adds a small D1 table named `scheduled_work`. Each group has one row for its latest requested slot. CRM refresh and automation share a group so automation still follows a successful refresh. The existing provider outboxes, business rules, audit trails and `scheduled_job_health` remain authoritative.

## Execution

Cron writes the requested slots before publishing any wake-ups. A later tick replaces a waiting scan, preserving an active lease. A worker claims one group immediately before starting it. It normally matches the exact cron slot. After two minutes in the queue, an older signal for the same group and cron may collect the latest pending slot from D1. Only a newer, unstarted slot can be claimed after the lease ends. The worker re-evaluates enabled jobs using current settings. Health and lease release commit in a D1 batch. A delayed completion can release only its own lease.

| Queue suffix | Work |
| --- | --- |
| operations | Standing orders, Royal Mail and courier checks |
| accounts | Receipts, automatic invoices, batches and payment reconciliation |
| delivery | Customer, staff and CRM messages, Slack, reminders and summaries |
| maintenance | Historical accounting, CRM refresh and automation, Insights, backups and retention |

With the existing configuration each of the four groups runs independently in the Cron invocation. Each group runs one job at a time. The concurrency limit applies per invocation. With separate queues, each worker invocation handles one group member, or the CRM pair. Each queue has one active consumer at most. Independent queues isolate execution and provider waits. All still share the same D1 database. Ordinary five-minute transient retries remain limited to one additional attempt for eligible jobs.

## Enable independent queues

1. Apply the release migrations in the normal deployment process and verify the job health screen with the existing configuration.
2. Provision the four queues and the recovery queue below in the correct Cloudflare account. Reuse the recovery queue if it exists. Do not attach another consumer to any of the four scheduled queues.
3. Set the **build environment** variable `STRANGERS_SCHEDULED_QUEUES=1` for the production script. Existing provider-specific queue and Worker switches are independent. For example, preserve the current deployment environment and check the proposed bundle using `STRANGERS_SCHEDULED_QUEUES=1 npm run deploy:production -- --dry-run`.
4. Verify all four producer bindings and the four single-message consumers. Use the existing release process. For the separate platform architecture, preserve these bindings and Cron Triggers on the authority Worker alone.
5. Check both schedule health and the provider outboxes across two cycles. Track queue age, the oldest due row and errors. Verify nightly and weekly runs on their own schedule. Remove the build flag and redeploy to return to direct bounded execution. Retain the table and allow outstanding deliveries to drain under their existing slot guards.

| Producer binding | Queue |
| --- | --- |
| SCHEDULED_OPERATIONS_QUEUE | strangers-scheduled-operations |
| SCHEDULED_ACCOUNTS_QUEUE | strangers-scheduled-accounts |
| SCHEDULED_DELIVERY_QUEUE | strangers-scheduled-delivery |
| SCHEDULED_MAINTENANCE_QUEUE | strangers-scheduled-maintenance |
| Dead letters | strangers-integration-recovery |

## Interrupted work

- If a publish fails, the same D1 claim protects direct fallback and late delivery. The five-minute maintenance check also republishes unclaimed signals aged two to thirty minutes. Older signals expire. Repeated scans collapse into the most recent slot.
- D1 or queue infrastructure failures use up to three queue retries. A worker advances the started slot before running any task. Losing the health write or an acknowledgement cannot replay a started scan. A lease left behind by a crashed worker expires after sixteen minutes.
- A task failure is reported through the existing job health and Activity paths. Provider-level recovery still uses the durable source record. A completed scheduler run alone cannot prove delivery. For an uncertain provider outcome, inspect the original reference in the existing recovery screen before taking action. Reconcile externally before any manual resend.
- A crash between claim and execution can skip the scan. The next regular tick checks durable work. A missed one-off backup or summary needs operator review if stale. On database recovery keep provider delivery paused until scheduler rows, outboxes, consent and external receipts have been reconciled. Never replay a recovery queue blindly.

For an operational check, the following read-only query shows pending scans and outstanding leases without customer data. Times are UTC milliseconds.

```sql
SELECT id, slot, issued_at, started_slot, lease_until
FROM scheduled_work
WHERE started_slot < slot OR owner IS NOT NULL
ORDER BY issued_at;
```

Run `node --test test/scheduled-work.test.mjs test/scheduled-job-health.test.mjs` to exercise coalescing, stale messages, leased recovery, lane isolation and outcome storage using disposable SQLite databases.
