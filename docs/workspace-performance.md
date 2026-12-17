# Workspace performance monitoring

The [deployment settings](shift-architecture.md#build-settings) accept `STRANGERS_WORKSPACE_METRICS` in the managed production deploy script. Set it to a dedicated Analytics Engine dataset, for example `strangers_workspace`, in the deployment environment. Check the generated Worker configuration for the `WORKSPACE_METRICS` binding. A build using plain Wrangler and the base configuration does not add this binding automatically. Leave it unset to skip automatic collection. Removing the binding stops ingestion and turns off automatic browser observation on the next staff session check. Neither change requires a database migration.

Use a dataset separate from the [five front Workers](platform-services.md#front-worker-measurements). Compare the two by UTC interval. Keep the release version, traffic mix, tab counts and time of day with each comparison. Record before and after samples for morning sign-in, order dispatch and closing time. Treat a missing series as unavailable until an authorised test has appeared.

## In-tab Admin checks

Open **Reliability and deployment → Services → Speed in this tab**. Automatic timing follows the staff metrics setting. With automatic collection disabled, choose **Start timing** for a local check. Work as usual, then use **Run checks** to refresh the readings. Do Not Track and Global Privacy Control disable timing. The local sample history contains durations only and clears on stop, reload or sign-out. The controls leave deployment telemetry settings unchanged.

Document load is a single browser measurement. Each page change measures time to a successful view mount. Successful protected API reads and writes measure time to response headers. Each series retains up to 40 foreground durations. The median uses the latest 20 or fewer samples. The 95th percentile appears after 20. The [performance targets](shift-architecture.md#required-production-evidence) guide the warnings. With 40 samples, a warning also flags a p95 more than 10% above the previous 20 when it exceeds the target. Compare similar work on another device before attributing an increase to a release.

## Worker and database

For recognised API routes, `index1` is a fixed route class, `blob1` the operation and `blob2` the reuse result. `double1` is elapsed time in milliseconds up to the response, `double2` the HTTP status, and `double3` the read retry flag. Diary query, get, profiles and poll POSTs count as reads. No URL, request body, SQL, identifier, search term or order amount is sent.

About one in ten eligible signed-in staff operations also measures D1 after schema readiness and identity verification. Each sample stays within one request, including its retry. Use only API points with `double4 > 0` for D1 analysis. The fields include completed work recorded by the time the response is returned. Scheduled work, sign-in and customer flows are outside this D1 sample.

| Field | Meaning |
| --- | --- |
| double4 | D1 round trips, counting an entire batch once |
| double5 | Statements submitted, including each member of a batch |
| double6 | Total elapsed milliseconds across the calls, which may overlap |
| double7 | Statements with D1 SQL execution timing available |
| double8 | SQL execution milliseconds for the statements counted in double7 |
| double9 | Rejected D1 calls |

The SQL figure omits `first()`, `raw()` and responses without SQL metadata. Do not subtract it from elapsed time to estimate network latency. Count D1 failures alongside HTTP failures since a retried request can still succeed. Run these queries in Analytics Engine with the deployed dataset name.

```sql
SELECT index1, blob1, double2 AS status,
       SUM(_sample_interval) AS requests,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms,
       SUM(double3 * _sample_interval) AS retries
FROM strangers_workspace
WHERE timestamp >= NOW() - INTERVAL '1' HOUR AND index1 != 'browser'
GROUP BY index1, blob1, double2
```

```sql
SELECT index1, blob1,
       SUM(_sample_interval) AS sampled_requests,
       quantileExactWeighted(0.95)(double6, _sample_interval) AS p95_db_sum_ms,
       SUM(double4 * _sample_interval) / SUM(_sample_interval) AS calls_per_sample,
       SUM(double9 * _sample_interval) AS failed_db_calls
FROM strangers_workspace
WHERE timestamp >= NOW() - INTERVAL '1' HOUR AND index1 != 'browser' AND double4 > 0
GROUP BY index1, blob1
```

## Staff browsers

The server enables measurement on a successful authenticated staff identity check. A tab attaches a numeric sample to an existing same-origin identity check when it has observations. It sends at most one sample a minute, without another request, an identifier or persistent browser storage. It respects Global Privacy Control and Do Not Track and discards pending measurements on sign-out. Signed-out pages and customer sessions do not opt in. Public checkout keeps its existing separate consent controls.

Browser observations have `index1 = 'browser'`, `blob1` set to admin, diary, orders or rota, and `blob2 = 'v1'`. The first four doubles are milliseconds rounded up to 8 ms, capped at 60 seconds. Zero denotes unavailable timing. The final three are counts capped at 255. The server rejects malformed samples. Use these figures as advisory, since a browser can misreport them and a closed tab may never send its final observations.

| Field | Meaning |
| --- | --- |
| double1 | Document navigation to load completion, once per page |
| double2 | First contentful paint, once per page where supported |
| double3 | Slowest Event Timing interaction of at least 16 ms in the interval |
| double4 | Longest protected API fetch to response headers in the interval |
| double5 | Protected API responses and network failures, excluding cancellations |
| double6 | HTTP 4xx, 5xx and network failures among those requests |
| double7 | Uncaught errors and unhandled promise rejections |

```sql
SELECT blob1, SUM(_sample_interval) AS page_loads,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_load_ms
FROM strangers_workspace
WHERE timestamp >= NOW() - INTERVAL '1' HOUR AND index1 = 'browser' AND double1 > 0
GROUP BY blob1
```

For interaction delays, replace both uses of `double1` in this query with `double3`. This measures the 95th percentile of interval maxima among supported browsers that observed interactions. It cannot establish an individual interaction percentile or an availability guarantee. Compare slow interactions with stable API and D1 times before investigating browser rendering.

## Verification

Run `node --experimental-strip-types --test test/workspace-metrics.test.mjs` and the headless browser test `node --test test/workspace-metrics.e2e.test.mjs`. After enabling the binding, check that a signed-out proof lacks the enablement header, an authorised proof includes it, and a subsequent active tab sends only numeric timing buckets. Confirm the points reached the intended dataset and compare request volume and Worker CPU against an equivalent interval before expanding coverage. Analytics Engine sampling weights do not correct for short visits or the separate application-level database sample.
