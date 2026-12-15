# Strangers application Workers

Five host-specific front Workers pass requests to versioned private entrypoints in one application Worker. The application Worker retains the existing route handlers, identity checks, assets, D1 database, KV files, Durable Objects, queue consumer and scheduled jobs. Each front Worker bundles its host policy and only binds the services it needs. It can be packaged independently.

| Front Worker | Host | Private entrypoints |
| --- | --- | --- |
| Staff | `staffstrangerscoffee.com`, `www.staffstrangerscoffee.com` | Core, Workforce, Trade, Consumer |
| Rota | `rota.staffstrangerscoffee.com` | Core, Workforce |
| Admin | `admin.staffstrangerscoffee.com` | Core, Workforce, Trade, CRM, Consumer |
| Trade | `strangerscoffee.trade`, `www.strangerscoffee.trade` | Trade |
| Consumer preview | `preview.staffstrangerscoffee.com` | Consumer |

`PlatformCoreV1` serves employee identity, Kitchen Diary, shared live updates, cross-feature administration and the Resend callback. `WorkforceV1` owns the Rota route family, employee and site administration, and emailed workforce preferences. `TradeV1` owns buyer sessions, order and invoice operations, the staff packing desk, QuickBooks and the signed WhatsApp callback. `CrmV1` owns Admin CRM routes and customer unsubscribe. `ConsumerV1` serves the branded preview and the Admin consumer editor. CRM account actions and Admin reports can still read or invoke domain code in the application Worker. These entrypoints define request ownership while the data stays in the existing store.

The front Worker's own URL determines routing. It passes the original headers and body, leaves redirects for the browser, and returns WebSocket upgrades intact. The private entrypoint checks the route family and canonical host again before calling the application. By default, shared staff sign-in still covers Diary, Rota and Admin, and passkeys stay on the staff host. Buyer cookies stay host-only. Consumer requests keep their separate cookie and Origin checks. Admin maintains the configured Resend, QuickBooks and WhatsApp callback addresses. The gateway rejects cross-surface API calls and ambiguous encoded paths before application lookup. For supported legacy document URLs, the application still determines the redirect and carries forward the query.

The application Worker serves the independent browser asset graphs and retained release paths through the existing asset authorization and cache rules. Fronts carry no private asset copy. Buyer-specific media, receipts, employee records and checkout still use their existing authenticated handlers. Order creation, deduplication, invoice changes and follow-up work use the same Trade transaction. A broken binding produces a 503 at the front. The client can use the existing request ID and saved order history to recover from an uncertain checkout.

## Isolated verification

Run the combined host routing and application checks from the repository root. The ephemeral Miniflare fixture uses synthetic users and orders. It covers shared and origin-bound sign-in, grant checks, passkey enrollment and assertion verification, CRM isolation, the live connection, buyer approval, checkout replay, an Admin update to the same order, and consumer browsing during a provider failure.

```sh
npm run verify:platform
```

Package the six offline Workers with `npm run verify:platform:packages`. Wrangler uses `--dry-run` and removes temporary configs and bundles when it finishes. Use `npm run verify:platform:packages -- --out-dir /path/to/lab` to keep them. Add `--assets-dir /path/to/built/public` to check a complete built asset tree. The default reads the checkout’s `public` directory. For configuration files alone, run `node scripts/platform-worker-configs.mjs --out-dir /path/to/lab` and add `--host-sessions` to select origin-bound sessions.

Run `npm run verify:platform:browser` to check Chromium’s actual cookie and WebAuthn behavior. With Playwright available locally, install its Chromium browser with `npx playwright install chromium` or set `CHROMIUM_PATH` to an installed Chromium executable. Playwright can be added locally with `npm install --no-save --package-lock=false playwright`. The optional test uses one virtual passkey across the three employee hosts and verifies that Consumer requests carry no employee cookies. Browser requests stay inside the local fixture.

| Configuration | Employee session mode | Resources and routing |
| --- | --- | --- |
| Offline lab | Shared staff cookies by default | Local D1, KV and Durable Objects, placeholder IDs, outbound fetches blocked, no schedules or queues |
| Offline lab with `--host-sessions` | Origin-bound employee cookies | Same isolated resources, both modes exercised by `verify:platform` |
| Reviewed target using `--target-config` | Shared by default, origin-bound when `STAFF_HOST_SESSIONS` is `"1"` in the supplied authority config | Existing resource IDs, class migrations, queue and cron settings recorded for review, route registration disabled |

The live Squarespace storefront is outside these host mappings.

## Origin-bound employee sessions

With the option enabled, Staff, Admin and Rota each sign in on their own address. A device can use the same enrolled passkey at all three addresses. The relying party remains `staffstrangerscoffee.com` and the server verifies each challenge against the exact origin that created it. Password fallback uses the same employee account. Quick PIN switching requires password-based device trust on that host. Staff sign-in and passkey routes stay outside Trade and Consumer.

New employee session and trusted-device cookies use the `__Host-` prefix and an origin-bound signature. Signing in or out expires legacy cookies in the active browser. Current account roles, grants, logout revocation and account deactivation still use the existing D1 checks. Signing out ends the local session. A password change or account revocation applies across employee hosts. Existing shared cookies stop authenticating immediately when the flag is enabled. Retain this mode in any route rollback after activation to keep dormant legacy cookies from becoming eligible again.

## Package against a provisioned environment

Use a reviewed, effective top-level Wrangler config for the existing application Worker. Supply the actual Worker name and account, explicit `DB` and `FILES` resource identifiers, the existing Durable Object classes and migration history, canonical host variables and the environment's approved queue, cron and provider bindings. Secrets remain in the environment's secret storage. The generator uses the supplied assets directory and retains the exact authority Worker name, because Durable Object identity and existing secrets depend on it.

```sh
platform_target=$(mktemp -d)
node scripts/platform-worker-configs.mjs \
  --out-dir "$platform_target" \
  --target-config /path/to/reviewed-effective-wrangler.jsonc \
  --assets-dir /path/to/built/public \
  --package-target
```

The command writes `target-plan.json` for configuration review. With `--package-target`, it creates temporary Wrangler inputs, runs `deploy --dry-run` for each Worker and removes those inputs after packaging. Omit `--package-target` to generate the plan only. The nested plan cannot be passed directly to Wrangler. Route registration, `workers.dev` and preview URLs are disabled in every package. The existing deployment configuration remains the normal entrypoint. Review the production deployment and version checks separately before any Cloudflare change.

Before real traffic can move, verify provisioned resources, provider settings, callback and passkey behavior, retained assets and current consumer withdrawal state in an isolated environment. The DNS and custom-domain handover must keep a single writer using the current store and leave scheduled jobs and consumers active once. Switching the authority's default fetch to a private entrypoint affects any existing route still pointed at it. Rehearse the order of domain and service-binding changes and the route rollback before moving a host. Physical Trade, Workforce and CRM data separation and a live domain handover are outside this package.

## Front Worker measurements

Append `--metrics-dataset strangers_platform_http` to a reviewed target command to give the five front Workers a shared Analytics Engine binding. The binding is optional and the offline configurations omit it. Regenerate the reviewed target without the flag to turn it off. Individual front configs can also omit `FRONT_METRICS`. Validate the result locally with `npm run verify:platform`, which uses a simulated dataset for the Rota handshake and a test sink for the record layout and failure behavior.

Each enabled front writes one point per returned response. The fields are the surface as `index1`, owning private entrypoint or front as `blob1`, broad route class as `blob2`, HTTP status group as `blob3`, and elapsed milliseconds as `double1`. Entries cover edge redirects and rejections as well as application responses. The recorded time ends when the front obtains a response. For an upgrade this covers the handshake. A response served without I/O can register zero milliseconds on the Workers clock. Streaming time, browser rendering, business outcomes and provider response times need other evidence. The recorder sends only these fixed labels and the elapsed duration, and schedules the write separately from the response.

For a baseline, record the tested build and UTC interval, then run the same synthetic journeys before and after a change using the same host, route classes and mix of cold and warm requests. Use Analytics Engine's sampling weights when comparing request counts and mean elapsed time. The following query uses a dataset named `strangers_platform_http`.

```sql
SELECT index1 AS surface, blob1 AS owner, blob2 AS route_class, blob3 AS result,
       SUM(_sample_interval) AS requests,
       SUM(double1 * _sample_interval) / SUM(_sample_interval) AS mean_ms
FROM strangers_platform_http
WHERE timestamp >= NOW() - INTERVAL '1' HOUR
GROUP BY index1, blob1, blob2, blob3
```

For each surface, owner and route class, divide the 5xx request count by the sum across result groups for the server failure rate. Compare 4xx separately since routine sign-in and authorization can produce them. Compare matched intervals and keep request counts with each result. An absent point can indicate a failed binding or a request that never returned a response. Static asset requests also consume points, so estimate volume from the front request count and check the account's Analytics Engine usage and sampling before enabling an extended measurement window.
