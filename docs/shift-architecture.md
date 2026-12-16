# Strangers workspace rebuild

The rebuild includes the packing changes in #457 and the Royal Mail compatibility release in #458. The performance comparison uses d707ea66 as the earlier build. Preserve the current hosts, visual design, permissions and provider accounts. D1 remains the only authority for business decisions. New read tables can be rebuilt. The platform packages, optional queues and telemetry require separate infrastructure checks.

## What each request does

| Area | How the path changes | What must stay current |
| --- | --- | --- |
| Diary and shared tabs | Coalesce redraws, stagger reconnects and check the session again on resume. Preserve draft and offline behaviour. | A socket message alone never grants access. Recheck identity before showing private data after a device switch. |
| Admin Overview | Store common results under transactionally updated revisions. One builder leases a missing view. Prepare summaries near opening. Read personal and system status separately. | A late builder cannot replace a newer revision. Errors must never appear as an empty queue. |
| Rota | Batch the week snapshot, limit staff rows and reuse the calculation context. | Check published visibility, absences and administrative access. |
| Staff Orders | Reuse a bounded set of queue pages inside the current tab. Authorise each conditional read. Return unchanged or transmit the changed rows and their order. | Bind reuse to employee, session, grant, URL, day and revision. Verify the reconstructed response. Discard an invalid delta and get a full authorised page. |
| Wholesale dispatch | Bind a status operation ID to the employee and input. Save guarded state changes, operation receipt, audit and applicable invoice intent together. | Retry with the same ID. A later edit supersedes the receipt. An accepted dispatch does not establish that an external invoice was posted. |
| Payments | Load the Payment Hub entry directly. Load packing, printing and other wholesale tools when needed. | The existing QuickBooks evidence, allocations and posting rules remain authoritative. No change to how money is assigned. |
| CRM and Insights | Maintain compact order facts on insert, update and delete. Batch report reads. | Compare account, date, order totals and weights against source before rollout. |
| [Roasting Hub](roasting-hub.md) | Read demand, counts and green lots together. Commit batch logging, inventory use and audit records in one transaction. | Recount uncertain stock. Keep held output out of usable stock and enforce one release per batch. |
| Consumer and Retail | Isolate signing configuration and revalidate public editions before reuse. | A withdrawn edition must stop serving. Keep checkout and private files subject to current access. |
| Scheduled work | Claim durable slots separately for operations, accounts, delivery and maintenance. Support a queue per group. | Keep one owner for each trigger. Reconcile uncertain delivery against provider records. |

The request paths still share D1. A changed queue can require a full server read even when only a small delta crosses the network. Freshness still depends on the existing live channel and safety checks. The architecture does not require a second writer, a per-site database or a copy of private browser data in shared storage.

## Release sequence

1. Inventory the running hosts, service versions, queue consumers, secrets, authentication mode and actual database binding. Freeze a rollback build. Test backup restoration away from live services using the [export drill](backup-drill.md) and [multi-store rehearsal](recovery-rehearsal.md). Rehearse each step below against an isolated copy first.
2. Keep the verified [compatibility release](https://github.com/strangerscoffee/StrangersRepo/commit/6130a01feecf073238f714953a5878401230ec6a) **Version 2026.12.16.1105 · Build 6130a01f** available before enabling the new triggers. This compatibility change accepts a successful Royal Mail box-plan claim when D1 counts trigger writes. Verify two sealed boxes and a duplicate claim. Keep this build as the minimum rollback version while the triggers exist.
3. Use the [existing deployment procedure](../README-deploy.md). The standard Worker applies pending migrations at initialisation. If the deployment uses `STRANGERS_MANAGED_SCHEMA=1`, apply them once before routing traffic. Migration 122 installs change triggers first and skips existing facts when concurrent Workers resume an interrupted import. Check migration records in order. Never point a staging release at live stores or provider accounts.

| Migration | Verify before serving |
| --- | --- |
| 118 | Three workspace revisions exist. A committed change advances the relevant revision and a rollback does not. |
| 119 | The transfer table and expiry indexes exist. Keep the current sign-in mode. |
| 120 | Scheduler leases exist. Confirm Cron ownership and the recovery queue wiring. |
| 121 | Order command receipts exist and enforce one operation per actor and key. |
| 122 | Time the CRM backfill and measure D1 growth. Reconcile eligible order counts, pence, grams, replacements and deletions. |
| 123 | Check [Roasting Hub](roasting-hub.md) lot, batch and event tables, existing count revisions and packing triggers. Verify a hold and release against a disposable order. |

4. Verify the [Retail signing key and rotation plan](retail-publication.md). Managed deployments require an existing valid key or the configured secret. Keep the current key during this release. Check an approved edition and a withdrawn edition.
5. Start with the current staff session mode and existing provider bindings. Validate existing tabs, a cold login, grant removal, order edits, dispatch rollback, Payment Hub and Consumer. Compare normal and direct reads at matching revisions. Roll out to an internal cohort, then 10%, 50% and full traffic. Stop for any permission, identity, stale total or duplicate effect fault, or a sustained latency breach. Keep only one scheduler active.
6. After the application is stable, provision the [scheduled queues](scheduled-work.md) and test expiration, provider failure, backlog drain and retry. Treat [host-only session transfers](shared-shift-access.md) as another coordinated cutover. Changing to or from mode 2 requires draining sign-ins and rotating staff sessions and trusted devices. Running the rotation signs employees out.
7. Confirm deployed version and immutable assets on each host. Record the verified version, Worker versions, database migration level, mode flags and queue owners together.

### Build settings

| Setting | Effect |
| --- | --- |
| `STRANGERS_WORKSPACE_READ_MODE=direct` | Bypass Overview reuse and the server's queue validation shortcut. Return to `optimised` after verification. |
| `STRANGERS_WORKSPACE_METRICS=dataset_name` | Attach an Analytics Engine dataset for API latency, status, retries, sampled D1 timings and staff browser performance. See [measurement fields and queries](workspace-performance.md). |
| `STRANGERS_SCHEDULED_QUEUES=1` | Bind the four provisioned scheduled queues. Omit to use bounded direct execution. |
| `STRANGERS_SCHEDULED_PROVIDER_QUEUES=1` | With the four scheduled queues enabled, split QuickBooks, Royal Mail and reporting into [three dedicated queues](scheduled-work.md#isolate-provider-scans). Provision all three before changing the build setting. |
| `STRANGERS_STAFF_HOST_SESSIONS` | Preserve the deployed mode until a coordinated session cutover. Modes 0, 1 and 2 are described in the access guide. |

Use the [platform guide](platform-services.md) for optional host packages. Confirm each package's effective bindings. An asset build or Wrangler dry run cannot attest to remote configuration.

## Rollback and recovery

First disable the affected optimisation. For an application rollback, drain new work, preserve the current database and additive tables, and use the compatible build from step 2. Reconcile outstanding queue deliveries and any uncertain provider effects before restarting their owners. Keep the current writer fenced against competing consumers. If changing sign-in modes, complete the drain and rotation procedure above. Never restore a previous database merely to undo a code release.

After point-in-time recovery, block user traffic and provider writes. Rotate staff sessions, check buyer access, revocations and consent, and invalidate derived views before reopening. Reconcile lot changes, batch releases and physical stock. Run the following only in the recovered authority with migrations through 123, under the recovery procedure.

```sql
DELETE FROM admin_overview_views;
UPDATE workspace_revisions SET revision=lower(hex(randomblob(16))), seq=seq+1;
```

Reconcile source facts, invoices, carrier bookings, webhooks, pending work and provider references before resuming. A lost acknowledgement needs a provider check before any resend. The offline export tool covers a subset of data. Independent immutable storage, regional recovery and a five-minute loss window with one-hour restoration still require a multi-store drill.

## Capacity evidence

Measured on 16 December 2026 using Node 24.22.3, a local Wrangler Worker, emulated D1 and a loopback client sharing four CPU cores. These are synthetic API diagnostics. Each account signs in separately. The 150-account dataset includes 60 wholesale customers, 180 orders and a busy rota. Reads cover personal shifts, staff and Admin rota weeks, queue and first detail, and Admin Overview. Saves are versioned Diary handover records checked against the database. The harness also tests identity mismatch, revocation and a concurrent write with a single winner.

| Local test | Earlier build d707ea66 | Rebuild |
| --- | --- | --- |
| Paced 10, p95 read / save | No run | 101 / 164 ms over 30 seconds |
| Paced 150, p95 read / save | No run | 73 / 50 ms over one minute |
| Paced 150, p99 read / save | No run | 161 / 157 ms |
| Simultaneous 10, p95 read / save | 724 / 134 ms | 159 / 128 ms |
| Simultaneous 150, p95 read / save | 11,187 / 2,226 ms | 1,831 / 1,674 ms |
| 250 logins, proof and first read over 30 seconds | 9 rate-limit errors | 250 succeeded, p95 593 ms |

In the paced 150 run, 600 reads, 600 session proofs and 600 saves succeeded. Each person performs four of each operation per minute, scheduled independently of the other accounts. The 10-person control is a small sample. In the synchronized test, three rounds at each size gave 960 successful reads and saves on each build. The candidate also checked 144 unchanged Orders responses at 18 bytes each, excluding headers. The burst exceeds the proposed latency targets. Both runner and Worker compete for CPU. A separate paced run sharing the machine with other suites returned 1,054 / 1,079 ms p95. Check real network, browser and database timings before attributing the remaining delay to any individual component.

Other local probes measured four SQL statements with no file listing for a warm Overview, down from 43 and one listing. The first build of a cold view still took 29 statements and a listing. The dense Rota fixture read 46–56 rows per sampled employee instead of 1,534. The administrative snapshot still read all 1,534 in one batch. With 10,000 synthetic orders the median in-memory CRM query fell from 85 to 10 ms. This query comparison excludes HTTP and authentication time.

### Follow-up measurements with Roasting Hub installed

The paced 150-person run completed 600 reads, 600 session checks and 600 saves without errors in one minute. The 95th percentiles were 54, 30 and 40 ms respectively. The 99th percentiles were 309, 289 and 304 ms. Simultaneous bursts showed high variance. The same harness against fadaa34d measured p95 reads and saves of 1,698 and 1,496 ms. The two follow-up runs measured 2,803 and 1,533 ms, then 1,940 and 1,258 ms. Both read bursts were slower than that control. Repeat on separate load generators before inferring a production throughput change.

The local 250-person run completed 1,000 reads, 1,000 session checks and 1,000 saves over one minute. Median times were 14, 8 and 11 ms respectively. The 95th percentiles were 377, 369 and 379 ms. Three separate synchronised rounds completed 750 reads, 225 unchanged checks and 750 saves with 95th percentiles of 3,302, 376 and 1,769 ms. The harness verified persisted handovers, visibility, revocation, stale identity rejection and one winner for conflicting saves. This exercises the shared shift workload. It does not simulate 250 roasters logging batches.

The burst remains above target. Admin week responses accounted for about 82 MB of the 92 MB of parsed read bodies. Measure real payload sizes, main-thread rendering and D1 wait time separately on an isolated deployment before choosing how to reduce these costs. In a separate local Chromium test, changing one row in 100 Staff Orders preserved the other 99 rows. Median update and layout time across 12 runs fell from 156 to 28 ms.

### Reproduce in an isolated checkout

Use a Git checkout with Node 24 and locked dependencies. Run each benchmark separately with no other suites on the machine. The benchmark starts a disposable local server. For a historical comparison, copy the same harness into an isolated d707ea66 checkout and add `--legacy` to skip the newer queue assertions.

```sh
npm ci
npm run build
node_modules/.bin/tsc --noEmit
npm run verify:platform:packages
STRANGERS_MANAGED_SCHEMA=1 STRANGERS_WORKSPACE_METRICS=shift_lab STRANGERS_SCHEDULED_QUEUES=1 STRANGERS_SCHEDULED_PROVIDER_QUEUES=1 npm run deploy:production -- --dry-run
npm run verify:recovery
npm run benchmark:shift -- --minutes=1
npm run benchmark:shift
npm run benchmark:shift:250 -- --minutes=1
npm run benchmark:shift:250
npm run benchmark:shift:burst
```

### Required production evidence

The local tests do not certify a sustained 150-person deployment. Run full CI, a representative eight-hour shift, two times the observed peak write rate and concurrent buyer traffic in staging. The local harness accepts `--minutes=480` for extended synthetic testing. Include actual Payment Hub reads, order edits, time-clock bursts, a slow accounting provider, month-end reporting, Wi-Fi interruption, PIN changes and multiple sites in the staging exercise. Test real iOS Safari and desktop clients with cold and warm caches. Test separate connections and a shared address. Use a 15-minute shared-address window with no false throttles.

| Gate | Proposed acceptance condition |
| --- | --- |
| Warm navigation | p95 ≤100 ms to usable authorised data. Record the reuse rate. |
| Cold signed-in navigation | p75 ≤1.5 s and p95 ≤2.5 s on a mid-range phone at 70 ms latency and 5 Mbps. |
| Interactive API | For each workflow, p95 ≤250 ms and p99 ≤600 ms. |
| Durable save | p95 ≤400 ms and p99 ≤1 s. Record provider completion separately. |
| Propagation | p99 ≤2 s online. After reconnect, 99% catch up in 30 s. |
| Sustained capacity | No more than 10% p95 regression at 150 versus 10 under matching conditions. No lost saves, duplicate effects or cross-account access. |
| Availability | 99.95% monthly successful core tasks, measured by workflow. |

Consider a managed PostgreSQL trial only if traces show sustained primary contention, projected storage crosses 70% of capacity, or recovery cannot meet its objectives. Replay the same fixtures and compare versions, permissions, pence and weights. Switch one writer at a time.
