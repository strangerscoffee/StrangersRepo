# Deploying and running the Kitchen Diary

**Wholesale:** customers register at **https://strangerscoffee.trade** and wait for admin approval. Manage registrations, customer accounts and orders in **Admin → Wholesale** at `https://admin.staffstrangerscoffee.com/#wholesale`. Wholesale credentials are separate from staff credentials. No new secret or external identity provider is required. See [docs/wholesale.md](docs/wholesale.md).

The customer domain and `www.strangerscoffee.trade` are Worker custom domains declared in `wrangler.jsonc`; `www` redirects to the bare address. Deploying requires the purchased zone to be active in the same Cloudflare account as the Worker, with no conflicting DNS record on these names. Cloudflare provisions the custom-domain DNS records and TLS certificates. The staff, rota and Admin domains stay separate; QuickBooks OAuth/webhook URLs stay on Admin.

The consumer preview at `https://preview.staffstrangerscoffee.com/` serves retail only. Wholesale customers use their existing credentials at `https://strangerscoffee.trade/`, where their accounts, saved orders, catalogue and invoices remain available. Sessions, browser baskets and pending checkout payloads from the former preview address stay with that origin. Staff sign in on the staff domain and open `https://staffstrangerscoffee.com/wholesale/`.

The branded consumer storefront is maintained in `public/consumer-preview/`. The packaging command verifies the current storefront inventory and can export it for local review. Consumer accounts, order snapshots, tracking and the support inbox use a separate retail database. Deploy additive retail database migrations and the signed retail service before releasing storefront and Consumer Admin changes through the normal GitHub workflow. Keep catalogue additions and the shared cart-pricing rules in sync with the retail service build.

Consumer checkout records test payments and fulfilment. A real payment gateway, order email sender and carrier integration require dedicated retail configuration. Staff can review test orders, pack them, record tracking and reply to preview support messages in **Admin → Consumer (Preview)**.

**Consumer products.** Open **Admin → Consumer (Preview) → Products** or `#consumer/products`. Saving a product updates the retail catalogue and checkout together. Removing one archives it. The **Removed** filter lets an admin restore it, and orders retain the name, options and price recorded at purchase. Product changes are independent of the site editor’s draft and publish workflow.

Release the separate consumer order service with migrations `0008_retail_catalogue` and `0009_retail_product_photos` before releasing the dashboard and storefront Worker. Existing bundled products and stock settings are read in place. The migrations belong to the consumer service database.

**Consumer site editor.** Open **Admin → Consumer (Preview) → Site editor** or use `#consumer/editor`. Choose a page or shopper flow. Click or tap a heading to type on the page, a linked button to change its label or destination, or a photo to replace it or edit its alternative text. Click a section’s background to adjust its width or a widget’s background to change its arrangement. Keyboard users can select **Choose an element** above the preview to reach the same controls.

Use **Done** to finish editing an element or **Escape** to cancel that edit. **Save draft** saves your work. **Publish** shows a comparison with the live design before applying it to `preview.staffstrangerscoffee.com`. **Versions** restores a previous publication to the draft for review and republication.

**Page layout.** Select the background of a section or widget to move it, insert a widget or template beside it, or duplicate an eligible widget. Desktop editors can drag to a highlighted gap. Set **Apply layout to** to **Mobile only** to change phone order, spacing, alignment or photo treatment independently. Mobile overrides apply at viewport widths up to 760 CSS pixels. Clear an override to inherit the shared layout again. Adding a widget adds its content to both sizes.

**Consumer SEO.** Select a page or a product in the Site editor and open **SEO**. A saved product also has an **Edit SEO** button in **Consumer (Preview) → Products**. Search and sharing previews use the same defaults as the storefront. Use `{product}` in product-template text to insert each coffee’s name. An individual product can override the template. Publish a draft to change the HTML title, description, canonical address or sharing card. Product pages include structured product details. The preview domain continues to send `noindex, nofollow` even when a page is marked for indexing at launch.

Storefront drafts, published designs and uploaded photos live in the Worker’s dedicated SQLite-backed `CONSUMER_EDITOR` Durable Object. The normal Wrangler release applies the additional object migration. The Worker serves a photo publicly only while the published design references it. Removing a photo from a page takes effect when that draft is published. The media library keeps files used by the current draft or a retained version, so restoring any of the last 20 publications brings its photos back. Canvas previews of accounts and orders use sample records. The retail service continues to own product availability, order totals, authentication and fulfilment.


The site is one Cloudflare Worker serving the diary's pages and the API they talk to. It runs at **https://staffstrangerscoffee.com**, and the staff rota, from the same Worker, at **https://rota.staffstrangerscoffee.com**. **Every push to `main` redeploys it automatically** (Cloudflare Workers Builds).

### Private Admin and Staff branch reviews

On the connected Worker, open **Settings → Build** and set the **Preview command** to `npm run preview:worker`. Older projects using `wrangler versions upload` require Cloudflare’s one-time **Set up Worker Previews** switch. The script runs the pinned `wrangler preview` against the branch and preserves Cloudflare’s pull request reporting. Leave the optional dashboard **Build command** empty when using the repository’s Wrangler build hook. The verified Preview command builds its own assets before upload. Direct branch uploads stop at the Wrangler build hook until they use the verified path. [Cloudflare branch build settings](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/) [Build command and Wrangler configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

Run `npm run preview:worker -- --check` from a feature branch with the intended build identity to read account configuration without uploading. It checks the live storage bindings, review resources and hostname. If GitHub reports only a build ID, open that ID in the Cloudflare dashboard and check the first failure and the configured Preview command. A build that stops before running a command may need its repository connection or selected build token checked. [Cloudflare build logs and troubleshooting](https://developers.cloudflare.com/workers/ci-cd/builds/troubleshoot/)

For local, read-only diagnostics, run `npm run preview:diagnose -- BUILD_UUID` with `CLOUDFLARE_ACCOUNT_ID` and a user-owned `CLOUDFLARE_BUILDS_READ_TOKEN` authorised to read [Workers Builds logs](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#get-build-logs). Use the UUID from the GitHub check. Keep this token out of branch CI. This command requests only that build’s logs and prints a fixed troubleshooting hint without exposing raw logs. It cannot upload a Worker or change settings.

Preview uploads and sign-in requests run once. The verifier retries transient reads up to twice, including a new hostname still returning HTTP 404, and allows a short delay for the previous deployment to leave the read API. A competing branch commit, denied access, live storage or an unexpected redirect still stops the build.

Configure these account resources once.

- In the Worker’s **Preview base configuration**, bind a dedicated review D1 database as `DB` and a dedicated review KV namespace as `FILES`. Use fictional records. An empty review database needs its own randomly generated `SETUP_CODE` secret for the first reviewer to create an Admin login at `/signin`. Subsequent reviewers sign in with review accounts. Previews sharing these storage resources share their test data. [Preview resources and isolation](https://developers.cloudflare.com/workers/previews/resources/)
- Protect the review hostname with Cloudflare Access. For a separate review Worker, enable its `workers.dev` **Preview** URL. The script identifies the live Worker through the actual `staffstrangerscoffee.com` domain binding, including when a separate review Worker hosts the branch. For a review hosted by the production Worker, configure a dedicated preview-only custom hostname outside `staffstrangerscoffee.com` in the Wrangler-managed routes, using `custom_domain: true`, `enabled: false`, and `previews_enabled: true`. Set `STRANGERS_PREVIEW_HOST_SUFFIX` to that review hostname. The shared staff sign-in domain sends session cookies to its subdomains. The production Worker has its `workers.dev` and version URLs disabled. [Cloudflare Preview domains](https://developers.cloudflare.com/workers/previews/custom-domains/)
- The command uses the existing Wrangler build identity. Outside Workers Builds, select the intended parent with `STRANGERS_PREVIEW_WORKER_NAME`. If the identity can access several accounts, set the non-secret `CLOUDFLARE_ACCOUNT_ID` build variable. It reads the live binding IDs and rejects shared D1 or KV, extra preview secrets and unsafe routes before publishing. Preview-only configuration supplies isolated Durable Objects and host-local staff sign-in. Cloudflare does not run the production cron schedule on native Previews. [Cloudflare configuration](https://developers.cloudflare.com/workers/previews/configuration/)

Each successful review build reports the branch’s **Admin** link. The diary is at `/` and the rota is at `/rota/` on the same origin. The check validates Cloudflare’s deployment tag against the branch commit and verifies both the branch URL and the immutable deployment URL. A private Access challenge is reported separately from an application smoke test. The application smoke test expects a signed-out, host-local identity and HTTP 401 from Admin QuickBooks history.

For a signed-in smoke test, create a fictional Admin in the review database and set **preview-only** build secrets `STRANGERS_PREVIEW_FIXTURE_USERNAME` and `STRANGERS_PREVIEW_FIXTURE_PASSWORD` on trusted branch builds. For a Cloudflare Access service-auth policy, supply the review-scoped `STRANGERS_PREVIEW_ACCESS_CLIENT_ID` and `STRANGERS_PREVIEW_ACCESS_CLIENT_SECRET` as well. The test signs in on the verified deployment URL, opens Admin and Rota, and ends that session. Credentials and session cookies are excluded from output. The same sign-in journey runs against an ephemeral local Worker in `test/worker-branch-preview.test.mjs`.

| Path | What it is |
|---|---|
| `public/index.html`, `public/diary/` | The diary: markup, and its page logic as classic scripts loaded in order by `index.html` (`core.js` first, `start.js` last; see CLAUDE.md). |
| `public/shared/core.js` | Helpers all three apps share (`window.SC`): building elements, icons, toasts, Europe/London dates, going to sign-in, the session check when Safari brings a page back, watching for changes from other devices. |
| `public/app.css`, `public/theme.css`, `public/ui.css` | Styles: base layout, the Liquid Glass theme (colours, materials, dark mode, accessibility settings), then the app layout (bars, sidebar, cards, lists). See `docs/design.md`. |
| `public/claude-shim.js` | The page's data connection: `window.claude.use("db" \| "user" \| "assets")` backed by the API, with live updates by polling. The name dates from when the page ran inside Claude; see `docs/runtime-api.md`. |
| `public/signin.html`, `public/signin.js` | Sign-in, choosing a new password, changing a password, first-admin setup and admin password recovery. |
| `public/admin/` | The admin section: `index.html`, `admin.js` (talks to `/api/admin/*` and `/api/rota/*` with fetch) and `admin.css`, on top of `theme.css`. Served at `/` on the admin address and at `/admin` on the diary's when there's no admin address (local dev). |
| `public/icon-*.png`, `public/manifest.webmanifest` | Home Screen icon and app settings. |
| `public/pdf.js` | Makes PDFs on the device (allergen matrix, EHO inspection records): Helvetica text, tables and the logo, no libraries. |
| `public/pinpad.js` | The 4-digit PIN pad for quick switching, used by the diary, the rota and the sign-in page. |
| `public/rota/` | The staff rota app: `index.html`, `rota.js` (talks to `/api/rota/*` with fetch, like `admin/admin.js`) and `rota.css`, on top of the diary's styles. Served at `/` on the rota's address and at `/rota/` everywhere (for local development). |
| `src/` | The Worker: `index.ts` (routing, security headers and the nightly job), `access.ts` (who can reach what: access control, roles and write rate limiting, in one place), `auth.ts` (sign-in, sessions and quick switching), `admin.ts` (admin API), `backup.ts` (nightly backups), `docs.ts` (the db API), `assets.ts` (PDFs), `paths.ts` (allowed document paths), `schema.ts` (database tables, created automatically), `rota/` (the rota API: shifts, publishing, checks, suggestions, requests, hours; `rota/index.ts` is its router, `rota/routes/` its handlers by area), `hosts.ts` (which app each hostname serves). |
| `.github/workflows/test.yml`, `scripts/test-suite.mjs`, `.github/annotate.mjs` | Four checks share every test on each pull request and merge to `main`. Source size and a fixed startup cost balance the files. Reproduce a shard locally with `STRANGERS_TEST_SHARD=1/4 npm test` or `STRANGERS_TEST_SHARD=1/4 npm run test:e2e`. Omit the variable for the whole suite. |
| `test/admin-assets.e2e.test.mjs` | Cold visits to six Admin pages have separate limits for distinct script and stylesheet files, source bytes and gzip bytes. Run `node --test --test-name-pattern='cold Admin visits' test/admin-assets.e2e.test.mjs` for a per-page report. |
| `.github/workflows/automerge.yml` | Squash-merges each pull request into `main` by itself once Tests passes. |
| `test/` | `api.test.mjs`, `migration.test.mjs` and `rota.test.mjs` (the API and the rota's hostname, against `wrangler dev`), `e2e.test.mjs` (the diary in a browser, phone-sized), `rota.e2e.test.mjs` (the rota in a browser, phone and iPad) and `pdf.e2e.test.mjs` (the EHO records and allergen matrix PDFs with very long content: no text off the page or over other text) `readonly.e2e.test.mjs` (what staff see read-only: no stray "null", no Undo sign-off) and `today.e2e.test.mjs` (Today on a phone: reminders fold, closing checks wait in the morning). |
| `docs/rota-designs/` | The rota's screen designs (PNG and HTML), for reference. |

Data lives in a D1 database (`kitchen-diary`); allergen PDFs and uploaded catalogue photos use the existing `FILES` KV namespace. Cloudflare creates both on the first deploy and the Worker creates its own tables, so there are no ids to copy and no migrations to run. The only required secret is the **setup code**.

## Check the release package

The asset build checks the files referenced by the selected release and the Admin shell before replacing the previous output. Missing, empty or unlisted dependencies stop packaging. The manifest records the file count and up to eight earlier retained browser builds with their Git revisions and UTC versions. An archived build may never have reached production.

Use **Admin → Reliability and deployment → Releases** to compare the open tab, browser build and Worker version, check migration and file evidence, and inspect earlier changes in GitHub. A Worker timestamp records upload time. Confirm the active deployment separately before recovery. Use the existing protected change workflow for a revert and verify the deployed revision afterwards.

## Report the deployed version

After deploying Strangers to production, every deployer, including every AI assistant, must include the verified release in their final update. Use `Version YYYY.MM.DD.HHMM · Build abcdef12`, exactly as shown in **Admin → Settings → About Strangers**.

For the exact merged revision, copy the release line from the successful **Strangers deployment publisher** check or the **Verified live production release** section of its GitHub Actions job summary. Report the new version as live only after Cloudflare Workers Builds succeeds for that revision and the required production checks, including the live release marker, pass.

If the successful verification output lacks the release line, use the Git committer timestamp of the exact SHA confirmed by both Workers Builds and the live release marker. Convert that timestamp to UTC and format it to the minute as `YYYY.MM.DD.HHMM`. Use the first eight lowercase hexadecimal characters of the same SHA for the build. Never guess the value from the deploy time, a local or publisher commit, a PR number, or a browser asset ID.

If deployment or verification is pending or fails, report its status, the blocker if known, and the relevant PR or run. Include the last confirmed live version if known and label it as such.

## First deployment (in the Cloudflare dashboard, no terminal)

`staffstrangerscoffee.com` must be a domain (zone) in the Cloudflare account you use, with its nameservers pointing at Cloudflare. The site is served at `staffstrangerscoffee.com`; `www.staffstrangerscoffee.com` redirects there.

1. **Free up the addresses.** If another Worker already uses `staffstrangerscoffee.com` or `www.staffstrangerscoffee.com`, open it under **Workers & Pages → that Worker → Settings → Domains & Routes** and remove the domain. If the zone already has A, AAAA or CNAME records for either name (for example a parked page from the registrar), delete them under **DNS → Records**, or the deploy can't add its own.
2. **Connect the repo.** **Workers & Pages → Create → Import a repository**, connect GitHub and pick `StrangersRepo`.
   - Project name: `strangers-kitchen-diary` (it must match `name` in `wrangler.jsonc`).
   - Build command: leave empty to use the build command in `wrangler.jsonc`. Deploy command: `npx wrangler deploy`.
   - Click **Deploy**. Cloudflare creates the database, the PDF store and the address.
3. **Add the setup code.** In the Worker: **Settings → Variables and Secrets → Add**, type **Secret**, name `SETUP_CODE`, value a long random string (32+ characters). It must be a runtime secret, not a build variable. Keep it somewhere safe.
4. **Create the first admin.** Open the site. With no accounts yet it shows "Set up the first admin": enter your name, a username, a password and the setup code.

## Changing the site

Shared motion and skeleton loading run entirely in the existing theme and shared browser helpers. Admin, rota/holidays, diary records, customer catalogue/history/invoices and staff fulfilment use neutral placeholders for first data loads. Background refreshes retain their content and drafts. The Strangers sign-in shield remains immediate and branded; reduced motion stops shimmer and page reveals, and identity/permission locks cancel decorative exits. No new service, dependency, secret, migration or setup is required.

The wholesale filter and order-history window use locally served motion adapted from the free Transitions.dev dropdown and modal examples. Native popover/dialog controls retain focus, Escape and session verification; reduced-motion and identity locks suppress decorative motion. No external runtime library, account, API key or new setup is required.

Worker initialization caches completed schema readiness and resolved session-signing keys per database, never a pending promise created by another request. An interrupted cold request cannot trap later page/API loads. Existing persisted signing keys and database migrations are retained; this fix requires a normal redeploy and no setup or credential changes.

**Custom coffees:** Admin → Wholesale → Custom coffees manages products for selected customers. Existing white-label assignments appear here automatically. New custom coffees start hidden and remain private when no customers are selected; access is enforced for catalogue responses, new orders and uploaded photos. General coffees remain in Coffee catalogue. These settings use the existing versioned catalogue records; no new migration, secret or setup is required.

The customer catalogue uses a compact Strangers Wholesale/cart/account header. Phones keep My orders inside the account menu; desktops also have a direct shortcut. All mobile controls stay inside the 64 px header, and the global bag-size control retains its accessible label without extra visible text. The footer uses Strangers Coffee Company. The verified contact-name greeting replaces My account, updates after contact saves, and clears on identity loss. Frame-filling product photos and readable photo labels lead vertical phone cards and horizontal desktop cards; edges may crop to fit. Category filters use a clear segmented track and accent selection. Bag weight and bean/grind use native animated dropdowns. Desktop search expands from its icon beside the weight selector and sort control; mobile keeps full-width search. The cart opens a native basket window, and Order again opens the existing current-price confirmation. Drafts, custom coffees, configured grinds, hidden prices and uncertain checkout recovery retain their existing safeguards. Search and choices survive resizing. Focus feedback is neutral and keyboard-only through the shared local input-modality helper. No service, dependency, database migration, secret or configuration change is required.

Edit the files in `public/` (or `src/` for the API), run the tests, and open a pull request. Once Tests passes, squash-merge it into `main`; Cloudflare deploys that commit. The deploy takes about a minute. If a deploy fails, the build log is in the Cloudflare dashboard under the Worker → **Deployments**, and GitHub shows a red cross next to the commit. If a deploy sits as "queued" for more than a few minutes, press **Retry build** on it in the Worker's **Deployments** (or **Builds**) tab; any later merge to `main` also starts a fresh build that includes every earlier change.

**Browser install on GitHub.** The Tests check installs Chromium with its system packages; if GitHub's runner can't reach Ubuntu's package servers, it gives up after 3 minutes and uses the libraries the runner already has (a warning on the check says so). The browser tests still have to pass.

**Tests on GitHub.** Every pull request, and every merge to `main`, runs the typecheck, the API tests and the browser test (the "Tests" check). If one fails, its error message is shown as an annotation on the check. Cloudflare deploys whatever reaches `main`, so the safe way to change the site is a branch and a pull request, merged once Tests is green. That's a rule on `main` (GitHub → the repo → **Settings → Rules → Rulesets**: "Tests must pass", requiring the **test** status check).

**Auto-merge.** Every pull request into `main` is squash-merged by itself as soon as Tests passes (`.github/workflows/automerge.yml`), then Cloudflare deploys it, so there's nothing to press. If Tests fails, the pull request stays open with a red cross until it's fixed. To hold a change back, open it as a **draft** pull request (or "Convert to draft" on an open one): drafts aren't merged until they're marked "Ready for review". Auto-merge needs **Settings → General → Allow auto-merge** switched on (it is), and squash merging allowed.

## The rota's address

The rota is served by the same Worker on its own hostname, set in `wrangler.jsonc`: the var `ROTA_HOST` (`rota.staffstrangerscoffee.com`) and a third custom-domain route for it, after the diary's two. On deploy, Cloudflare creates the `rota` DNS record and its certificate in the `staffstrangerscoffee.com` zone (it has to be in the same Cloudflare account, as it is for the diary; if a `rota` record already exists, delete it first, as for the diary's own addresses). Nothing about the diary's address changes.

On `ROTA_HOST`, `/` is the rota app; the sign-in page, `/api/auth/*`, `/api/rota/*` and the shared styles work as on the diary; diary pages redirect to `/` and the diary's data API (`/api/db/*`, `/api/assets*`, `/_blob/*`) returns 404. Sign-in is shared: the session cookie is set on the whole domain (`COOKIE_DOMAIN` in `wrangler.jsonc`, `staffstrangerscoffee.com`), so signing in, switching person or signing out on either address does the same on both. There is one sign-in page (**Staff Login**) on the diary's address: `/signin` on the rota redirects there with `next=` as a full link back (`unifiedSignin` in `src/hosts.ts`), and the sign-in page only follows `next=` to its own paths or https subdomains. Migration 14 invalidates all pre-cutover staff sessions and trusted quick-switch devices. A fresh password sign-in establishes the current shared session; `GET /api/auth/me` is read-only and does not move or revive an old session. Locally there's no second hostname: the rota is at `http://localhost:8787/rota/` (`wrangler dev` sends every request as the first route's hostname, `staffstrangerscoffee.com`, which is why the tests start a second server with `--var ROTA_HOST:staffstrangerscoffee.com` to test the rota's own address).

## The admin section's address

The admin section is served by the same Worker on its own hostname: the var `ADMIN_HOST` (`admin.staffstrangerscoffee.com`) and a fourth custom-domain route in `wrangler.jsonc`. On deploy, Cloudflare creates the `admin` DNS record and its certificate in the `staffstrangerscoffee.com` zone, as for the rota (delete an existing `admin` record first). It's admins only: anyone else who opens it goes back to the diary, and its API returns 403. `/admin` on the diary forwards there. Sign-in is shared, so admins are already signed in.

Locally there's no second hostname: `npm run dev` passes `--var ADMIN_HOST:` (empty), so the section is at `http://localhost:8787/admin`, and the tests do the same (`test/harness.mjs`). `test/admin.test.mjs` starts a server with `ADMIN_HOST` set to test the address itself.

## Staff and Admin passkeys

The existing HTTPS staff sign-in origin (`staffstrangerscoffee.com`, configured by `COOKIE_DOMAIN`) handles WebAuthn. Admin and Rota send people there and return them to the workspace they opened. A passkey issues the usual role-checked staff session. Password sign-in is still available, and the existing trusted-device rules govern quick PIN switching.

Migration 53 adds the credential and short-lived challenge tables in D1. Existing staff can enrol from their account menu after signing in. The local passkey tests use a virtual authenticator on `localhost` with `STAFF_PASSKEYS_LOCAL=1` in their isolated Worker configuration.

## Live updates

Open pages are told the moment something changes through one Cloudflare Durable Object (`LiveHub`, `src/live.ts`, declared in `wrangler.jsonc`). Cloudflare creates it on the first deploy; nothing to set up. It's within the Workers Free plan (Durable Objects: 100,000 requests a day; each open page and each change is one), and it saves far more Worker requests than it uses, since idle pages no longer ask every few seconds. If it's ever unavailable, pages quietly go back to asking every few seconds.

## Rota emails (Resend)

The rota emails people their shifts when a week is published, when their shifts change, and when a cover, pick-up or time off is decided (`src/email/`). Nothing is sent until this is set up:

1. Create a free account at resend.com, add the domain `staffstrangerscoffee.com` and use **Auto configure** to add its DNS records in Cloudflare (SPF and DKIM, so emails don't land in spam). This is a DNS change, the host's to make.
2. Create an API key with sending access to that domain.
3. In the Worker: **Settings → Variables and Secrets → Add**, type **Secret**, name `RESEND_API_KEY`, the key as its value.
4. In the admin section, add your own email address (People → you → Edit), then Overview → Rota emails → **Send me a test email**. Add everyone else's addresses the same way.

Managers and admins with an address can receive a summary every Monday at 07:30 for their chosen sites. Managers receive business food-safety information only; employee planning, requests, leave and training aggregates are admin-only. Personal shift/decision emails and calendar files contain only the recipient’s permitted information, without co-worker assignments. Emails come from `Strangers Rota <rota@staffstrangerscoffee.com>` (`EMAIL_FROM` changes the business sender); no employee account address is used as a shared Reply-To. At most 100 are sent a day (`EMAIL_DAILY_LIMIT`). Delete the sending secret to stop emails.

**New wholesale order emails.** With the same Resend key, every new customer order is emailed to sales@strangerscoffee.com from orders@staffstrangerscoffee.com (no mailbox needed: Resend sends for any address on the verified domain). Change who gets them, switch them off or send a test in Admin → Settings → **Wholesale notifications** → **Manage notifications**. Replies go to the customer. The email's **Open the order** button opens it on the staff Wholesale orders page, so anyone with wholesale orders access can use it.

## Royal Mail for wholesale dispatch

The packed weight starts on an estimate: the coffee, about 15 g overfill and the empty bag (18 g for 250 g, 40 g for 1 kg) for each bag, plus about 500 g for the box, paper and tape. Weigh the sealed parcel and change it if needed. The figures are in `parcelEstimate` (`public/shared/wholesale-preparation.js`).

Open a delivery order in Staff or Admin, check the customer’s packing instructions and tick off the coffee. When the bags are ready, review the sealed weight and address, request postage and print the label. For supported Royal Mail parcels, the first verified physical scan records dispatch and attaches tracking to the wholesale order. Separate couriers and roastery collections use their own fulfilment actions.

For a delivery in more than one box, choose **Pack in multiple boxes** in Staff or Admin. Record each box’s contents and sealed weight. A box can weigh up to 30 kg. Saving the plan is free. Review and request each box’s postage separately under the configured service. Each box has its own Click & Drop order reference, label and tracking. Actual goods values belong to the boxes containing them. The wholesale order and invoice remain order-wide. Print one label per box. The order records dispatch after Royal Mail scans every box. Customers can follow each box from their order history.

**Review label request** checks the delivery and billing details that will go to Click & Drop, along with the packed weight and order totals. It uses the customer’s confirmed production billing address where available and falls back to the delivery address. Admin can correct the billing details for this postage request. Staff see the action needed for a billing problem without seeing the customer’s billing address. Rechecking a request does not purchase postage.

**Admin → Wholesale → Royal Mail** shows which carrier settings are configured and controls new bookings. Bookings start off. Once the Click & Drop key and service are configured, an admin can turn them on. Switching off stops new requests before they are sent. Existing labels, tracking and manual dispatch stay available, and requests already sent to Royal Mail can finish.

Open **Staff → Wholesale → Dispatch** or **Admin → Wholesale → Royal Mail** for the shared dispatch queue. It lists active deliveries by dispatch date. Filter by packing, weighing, printing, tracking or issues. Once the labels are downloaded, set the parcels aside for collection and choose **Done**. The **To prepare** queue shows the remaining orders needing packing, weighing or printing. Labelled parcels stay under **Awaiting scan** while Royal Mail tracks them. Sender pre-advice keeps the order Ready. The matching physical event triggers the usual dispatch notification when enabled. **Shipping settings** in Admin contains the booking switch and the Click & Drop connection.

**Admin → Wholesale → Royal Mail → Labels** lists generated labels for current and dispatched delivery orders. Search by customer, order reference or tracking number. Select a label to preview the original carrier PDF. Printing or downloading retrieves that existing label and records its first download. Previewing leaves the dispatch queue unchanged. Reprints use the same booking. An amended order or a carrier identity mismatch must be reviewed from the order’s shipping details before its label can be used. Older bookings without a saved service omit it; their original order date is used when the booking time is unavailable.

**Admin → Wholesale → Royal Mail → Delivery issues** lists unresolved postage, missed cutoffs, overdue first scans, tracking problems and carrier-reported delivery exceptions by parcel. Strangers checks the Royal Mail public tracking page for eligible downloaded labels on the current booking account. A parcel first seen as Delivered without a qualifying earlier observation appears as **Dispatch needs review**. Staff can inspect the matched parcel. An admin can verify the handover and use the existing manual dispatch action. Opening the list reads saved observations.

Open **Setup checks** in Admin before enabling a carrier or when investigating a rejection. **Run carrier checks** reads Click & Drop shipping accounts, checks the saved service for a Great Britain postcode and sealed weight, and checks a label PDF using an eligible existing wholesale shipment. A single shipping account can leave its name blank. With multiple accounts, enter the exact shipping account name from Click & Drop. The setup screen records the result and time separately for each check. The label check stays unverified until an eligible sample is available. [Click & Drop API](https://api.parcel.royalmail.com/doc/v1/click-and-drop-api-v1.yaml)

Confirm the service register against the account agreement. Inspect a printed label for the trading name, return address, paper format and readable barcode. Record the agreed collection site, carrier and cutoff. At the end of a dispatch day, reconcile the parcels handed over with the manifest, account for any parcels left on the bench, and record the proof of handover. Manifest confirmation is for the current UK day. [Service registers](https://help.parcel.royalmail.com/hc/en-gb/articles/360009283914-Service-Register-codes) · [End-of-day manifests](https://help.parcel.royalmail.com/hc/en-gb/articles/115001509134-How-to-manifest-your-orders-end-of-day)

Use **Check a packed box** to compare its sealed weight and three outside measurements with the confirmed contract limits. For Parcelforce express24 service NDB, the checker also recognises the published 30 kg limit and the 150 cm or 220 litre surcharge thresholds. [Parcelforce express24](https://www.parcelforce.com/business-parcels/uk-parcel-delivery/express24)

Both screens use the structured delivery destination from the order snapshot. An admin can correct it for this parcel and, in a separate address-book action, choose to update the customer's delivery location for future orders. Existing orders keep their original snapshot.

On a rejected label, Admin can choose **Check service for this parcel** to check the configured service against the current postcode and sealed weight without buying postage. Click & Drop may require the shipping account name when several accounts are connected. It does not confirm service-register eligibility through the service list. For new rejections the parcel view identifies the affected fields and Royal Mail error code when supplied. Older stored generic messages contain no field diagnostics.

Admin and Staff share one postage reservation per wholesale order in D1. When someone confirms a label, the Worker claims the order and records the outbound attempt before contacting Click & Drop. A second click or a request from another device sees the same reservation. Orders with a recorded label use the existing shipment. A failed reference check from an earlier release can go straight back to parcel review when the local record proves no postage request was sent and contains no evidence of a booking.

For a label bought directly in Click & Drop, choose **Link existing booking** in Admin before requesting postage through the dashboard. Enter the numeric Royal Mail order number. The order is reserved locally while the Worker verifies that number against the wholesale reference. Check the parcel and tracking number before using the linked label. The local reservation covers purchases made through the dashboard and bookings that an admin has reported.

**Admin → Wholesale → Royal Mail → Labels** shows outstanding postage requests separately from generated labels. Open the order to see when postage was requested and last checked. The recovery time shows when the request becomes eligible for the five-minute queue. For new inconclusive receipts the dashboard shows the counts returned by Click & Drop and any recognised error codes or field names. Later checks preserve that evidence. A temporary error keeps the order reserved. **Check label request** can recover an accepted order or report what Click & Drop could confirm. The five-minute job makes up to four automatic attempts. After that, Admin can still check or link an existing booking. Recovery only reads carrier records.

In **Admin → Wholesale → Order details**, the **Royal Mail shipping** panel prepares postage for one packed parcel within Great Britain. Review the recipient, delivery address and sealed parcel weight before booking. The packing desk shows label readiness and the latest carrier scan. Verified carrier scans complete tracked Royal Mail deliveries. The dispatch email uses the confirmed parcel links and label address when available. Existing invoicing rules apply when the order reaches Dispatched.

Employees with **Wholesale orders access** can also request a label from the staff packing desk. The staff flow uses the delivery address saved on the order and the service enabled by Admin. It checks the account before booking and downloading the PDF. Staff see a short reason for a hold. Admin manages the underlying invoices, credentials, address corrections and shipment verification.

An account on hold or with an overdue balance needs review even if this order is paid. An order on before-dispatch terms needs a confirmed settlement covering that order. Standard credit terms allow a delivery while payment is within terms. Custom or unspecified terms need settlement evidence or Admin review. The account’s Hide prices and Never invoice settings do not establish payment. Unresolved payment evidence, including a positive invoice marked as billed elsewhere without a verified balance, goes to Admin for review. When QuickBooks supplies the settlement needed to clear a prepayment order, its balance must have been checked within the past 24 hours. Admin can refresh that invoice’s balance and staff can check the order again.

- In **Click & Drop**, save the API key and verified booking service for your account. Add the service register code and shipping account name if your account requires them. Integrated label download requires an Online Business Account. [Click & Drop API](https://help.parcel.royalmail.com/hc/en-gb/articles/360011462338-Integrating-with-the-Click-Drop-API)
- The Strangers tracker uses Cloudflare Browser Run to read Royal Mail’s public status for the exact parcel. Open a shipping review in Staff or Admin to see the latest saved status and when it was checked. An open review updates as the scheduled Worker saves results. **Refresh tracking** requests an eligible check through the scheduled queue. Timing depends on queue capacity, parcel retry times and shared cooldowns. **Check shipment** verifies the Click & Drop booking. To read Royal Mail’s own tracking directly, select **Track with Royal Mail** in Staff or **Track on Royal Mail** in Admin. To pause scheduled polling, release with `WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING` set to `no` or use `STRANGERS_ENABLE_PUBLIC_TRACKING=0 npm run deploy:production`. [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/quick-actions/)
- In Admin **Shipping settings**, the **Strangers parcel tracking** card reports setup problems and active cooldowns. It shows the last attempted check and the last matching result from the past seven days for the current Click & Drop connection. Select **View tracked parcels** to see individual outcomes and next-check timing. Search by complete order number or tracking reference. **Reload** reads saved results. **Check history** lists the times and outcomes of recorded attempts, and **Track on Royal Mail** opens the carrier page directly. The list shows up to 90 days of downloaded labels for the active booking account. Older parcels can show the last check the previous Worker retained.
- Production checks up to six due parcels every five minutes. Pending handover checks normally become due again in 30 minutes. Parcels already moving normally become due again in two hours, for up to 90 days or until delivery. Enter the usual UK handover time in **Setup checks → Collection or drop-off → Handover cut-off**. For two hours after that time, the queue prioritises due parcels labelled before collection and reserves capacity for parcels already moving. Without a confirmed time it serves the oldest due parcels in both groups.
- An interrupted parcel check becomes eligible again at the next scheduled run after its two-minute lease expires. Individual failures get a per-parcel delay. Three distinct parcels showing the same read failure within an hour trigger a shared cooldown and a recovery check. Carrier restrictions and Cloudflare quotas have separate cooldowns and respect explicit retry instructions. **Monitor usage** in the tracking comparison shows today's recorded tracker usage and the previous seven UTC dates with recorded checks. Use Cloudflare's Browser Run dashboard for account-wide usage. Set `WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE` to `standard` in `wrangler.jsonc` to restore three checks every 15 minutes. [Cloudflare limits](https://developers.cloudflare.com/browser-run/limits/)
- In **Setup checks**, sample known parcels from five actual collection days and record the matching carrier status from the **Tracking** column in Click & Drop. The comparison reports missed custody and delivery, disputed dispatches, and delays when an actual scan time is available. A manifest alone cannot establish when Royal Mail received a parcel. [Royal Mail’s Tracking column](https://help.parcel.royalmail.com/hc/en-gb/articles/360000677034-Tracking-the-progress-of-your-mail)
- A live public status of **We’ve got it** matched to the current booking records Royal Mail possession at the time Strangers observed it. When the acceptance status passes between checks, **Ready for Delivery** or **Delivered** can establish possession if the monitor previously saw **We’re expecting it** on that same booking. Once every current box has a receipt, the existing dispatch and invoice workflow runs. An unreadable or ambiguous page leaves the order open for a later check or an admin’s existing manual dispatch action.
- After dispatch, wholesale order history and the staff and admin order lists show **Delivered** when Royal Mail confirms delivery of every current parcel. A split delivery shows the count, for example **1 of 2 boxes delivered**. Recording delivery updates the tracking display. Invoicing still runs at dispatch.
- Admin credential entry derives a separate Royal Mail encryption key from the existing Worker secret `QUICKBOOKS_TOKEN_KEY`. The Worker uses the existing Click & Drop settings until an admin saves a booking connection. Saved booking credentials are write-only and excluded from JSON backups. Replacing the hosting key requires re-entering booking credentials encrypted with the previous key.
- Use **Check label request** after an unconfirmed booking. If a recorded shipment needs verification, compare the reference, destination and parcel details in Click & Drop before entering its tracking number and verifying the existing shipment. When Click & Drop has booked the order but cannot generate its label, the shipping panel shows the label issue. Correct the existing booking in Click & Drop, then choose **Check shipment**. Downloads and shipment checks verify its saved Royal Mail ID against the wholesale order reference. Use Click & Drop to finish, cancel or reset postage. The dispatch form also accepts a link from a different courier for a parcel sent separately.

A purchase can be retried when the local record confirms Click & Drop rejected it before creating postage. A duplicate-reference response, conflicting counts, a response naming a different order, or an unreadable response leaves the purchase unconfirmed. Recovery looks up the original reference before any further postage decision.

## New wholesale orders in Slack

Every new customer order can be posted to a Slack channel (Strangers uses #C0CH4KT2BS6): the business name, the bags by coffee, size and grind, collection or delivery, any customer comments, and a link to the staff Wholesale orders page. No prices or contact details. Orders placed between 07:45 and 16:45 UK time (Sunday 10:00 to 15:30) are posted straight away; anything earlier or later is held and posted when those hours next start: 07:50, or 10:00 on a Sunday (the 5-minute cron sends it). Nothing is posted until this is set up, once:

1. Go to api.slack.com/apps → **Create New App** → **From scratch**, name it "Wholesale orders", workspace Strangers Coffee. (Free; a Slack admin may need to approve it.)
2. In the app: **Incoming Webhooks** → switch on → **Add New Webhook to Workspace** → pick the orders channel → **Allow**. Copy the webhook URL (it starts `https://hooks.slack.com/services/`). Treat it like a password: anyone with it can post in that channel.
3. In the Worker: **Settings → Variables and Secrets → Add**, type **Secret**, name `SLACK_ORDERS_WEBHOOK_URL`, the URL as its value. Deploy.
4. Admin → Settings → **Wholesale notifications** → **Manage notifications** → **Send a test to Slack**.

Delete the secret to stop the posts. If Slack refuses a post, it's tried again every 5 minutes, up to six times, and then Admin's Overview says so.

## Email orders (Gmail → Cloudflare Email Routing → Workers AI)

Customers' order emails to sales@strangerscoffee.com become drafts on the staff orders page's **Email** tab
(`src/emailOrders/`). Nothing is ordered until someone places the draft through "New order for a customer". Setup, once:

1. **Receiving address (Cloudflare, free).** Dashboard → the `staffstrangerscoffee.com` zone → Email → Email Routing.
   Turn it on for a **subdomain**, such as `in.staffstrangerscoffee.com` (Cloudflare adds that subdomain's MX and SPF
   records; the main domain's mail is untouched). Then Routing rules → Create address: a custom address on that
   subdomain, such as `orders-7k2m@in.staffstrangerscoffee.com` (a hard-to-guess name keeps spam away), action
   **Send to a Worker**, this Worker.
2. **Switch it on (staff orders page → Email → Settings, admins).** Enter the same address under Receiving address,
   tick Email orders on, leave Trial on, and save. Until it's on, only Gmail's confirmation (below) is kept.
3. **Gmail forwarding.** In the sales@ Gmail: Settings → Forwarding and POP/IMAP → Add a forwarding address → the
   receiving address. Gmail emails a confirmation code to it: it shows on the Email tab (admins only) within a minute.
   Enter the code in Gmail, then choose "Forward a copy of incoming mail to …" and **keep Gmail's copy in the Inbox**
   (forwarding doesn't mark anything as read).
4. **Workers AI** needs nothing more: the `ai` binding in `wrangler.jsonc` connects it on deploy. The free allowance is
   10,000 neurons a day (reset 00:00 UTC); the Daily AI limit in Settings (default 8,000) stops before it, and an email
   past the limit waits as "needs attention" to be entered by hand. Each email costs about 100.
5. **Slack** uses the orders channel's existing `SLACK_ORDERS_WEBHOOK_URL`, in shop hours like new orders.

Only mail from an existing customer's order or accounts email, or an address an admin approved in Settings, is read;
everything else is ignored before the AI sees it (sender and subject kept 14 days, under Recently ignored). The trial
keeps drafts from being placed: staff enter email orders by hand as usual and each draft shows whether it matches.
Untick Trial in Settings when the drafts have been right for a week.

## Daily diary reminders in Slack

The Cafe, ASG and the Roastery each get two messages a day in their own channel, saying what's still to do in the Kitchen Diary at that site: today's opening and closing checks, fridge and freezer temperatures and the day's sign-off; the last open day if it wasn't signed off; the end-of-week checks and sign-off (last week if it wasn't signed off, and this week on its last open day); and any overdue cleaning, extra checks, fire safety checks or 4-weekly review. Nothing is sent on a day the site is closed. Times (UK):

| Site | Channel | Secret | Monday–Friday | Saturday | Sunday |
|---|---|---|---|---|---|
| Cafe | #cafe-internal | `SLACK_CAFE_WEBHOOK_URL` | 9:00 and 17:00 | 9:00 and 17:00 | 9:00 and 15:30 |
| ASG | #asg-internal | `SLACK_ASG_WEBHOOK_URL` | 8:15 and 16:30 | 9:00 and 17:00 | 10:45 and 16:00 |
| Roastery | #roastery-internal | `SLACK_ROASTERY_WEBHOOK_URL` | 9:00 and 17:00 | 9:00 and 17:00 | 10:45 and 16:00 |

The times are in `src/slackDiaryText.ts` (`SLACK_DIARY_TIMES`). To set up each channel, once:

1. In the same Slack app as the order posts (api.slack.com/apps → your app; or create one, "Kitchen Diary"): **Incoming Webhooks** → **Add New Webhook to Workspace** → pick the site's channel → **Allow**. Copy the URL (it starts `https://hooks.slack.com/services/`). Each channel has its own URL; treat it like a password.
2. In the Worker: **Settings → Variables and Secrets → Add**, type **Secret**, the name from the table, the URL as its value. Deploy.
3. Admin → Sites → the site's card → **Send a test morning message**.

Delete a secret to stop that site's messages. If Slack refuses a message, the Worker retries every five minutes for up to three attempts within its 45-minute window. If delivery is uncertain, Admin Overview asks you to check the site's Slack channel. Preparation errors leave the reminder eligible for the next run.

## Reviewed QuickBooks history for Customers and Insights

Admins can open **Settings → QuickBooks → Live customer history** and choose a date range using the existing confirmed UK company connection. The Worker reads invoices, sales receipts, credit notes and refund receipts in resumable batches. It checks signed line amounts against each document total less VAT. The review lists transactions eligible for each business, exact customer IDs and reasons for exclusions.

Confirm the wholesale business ID and Live QuickBooks customer ID in the review. Reporting links have their own storage and version, independent of invoice export mappings. Conflicting identities, unsupported financial values and invoices already represented on the website stay out of the report. A disconnected or changed company requires a fresh review.

Publishing stores a dated snapshot and starts both visibility switches off. **Insights** shows accounting periods and coffee volumes with verified pack mappings. **Customers** shows historical sales, credits and observed invoice balances under whole-account Billing & delivery, subject to the existing CRM ledger control. Reread the period and publish a new review to refresh it. Existing order-based reporting, statement balances and CSV imports have their own stated sources.

## Wholesale Insights and QuickBooks sales history

Admin → Wholesale → **Insights** shows sales, coffee volumes, customers, an 8-week forecast and next week's roast plan from the site's customer orders. To add past years (and a seasonal forecast), import your QuickBooks sales once; no QuickBooks connection is needed:

1. In QuickBooks: **Reports** → **Sales by Product/Service Detail** (or Sales by Customer Detail), choose the dates, run it, then **Export** → **Export to Excel** (or CSV).
2. Insights → **Import QuickBooks history** → choose the file → **Import**. Large files go up in parts; importing the same report again adds nothing twice.
3. Check **QuickBooks products**: which coffee and bag size each product is (anything else, such as delivery, as Not coffee).

History is used up to the first site order unless changed under the roast plan's batch button, so orders later sent to QuickBooks from the site aren't counted twice. Remove an imported file from QuickBooks products → Imported files.

## Change the setup code

In the Worker: **Settings → Variables and Secrets**, edit `SETUP_CODE`. It takes effect immediately and only affects creating the first admin and the "Admin? Forgotten password" recovery. Existing accounts and sessions are unaffected. (`SYNC_TOKEN`, the secret's name before the Claude sync was removed, is still accepted if `SETUP_CODE` isn't set.)

## Back up

The website backs up nightly at 03:17 UTC into KV, keeping the last 30 copies. Only admins can create, list or download backups in **Backups & exports**. Each JSON contains documents, account metadata, rota and leave records, and wholesale records including standing-order history. Staff passwords, PINs, sessions, passkey credentials and pending challenges stay out of the export. Issue new staff passwords and have staff enroll their passkeys again after restoring staff accounts from JSON. Documents retain their `seq` and `employee_privacy_version`, and top-level `documentSequence` records `meta.seq`. Backups contain private employee information and must remain admin-controlled.

When restoring JSON, restore each document’s path/data, `seq` and `employee_privacy_version` together, and restore `meta.seq` from `documentSequence` without setting it below the restored row sequences. Preserve stable account IDs so `ownerUserId` still identifies the same employee. A protected row is verified only when `employee_privacy_version === seq`; missing/unknown old metadata must remain unverified and admin-only until reviewed. Do not copy a marker onto changed JSON or infer ownership from names. Restore through the validated API for reviewed records, or use a controlled database restore that preserves this complete metadata. For a full database copy from a terminal:

```sh
npx wrangler d1 export kitchen-diary --remote --output backup-$(date +%F).sql
```

Keep backups private: they contain the whole diary, including staff names. D1 also keeps point-in-time history (7 days on the free plan, 30 on paid): `npx wrangler d1 time-travel restore kitchen-diary --timestamp=<ISO time>`. Allergen PDFs and uploaded catalogue photos live in KV and aren't in the JSON or SQL export; keep the originals. Wholesale catalogue records include image references, not image bytes. After restoring to an empty KV namespace, reupload missing photos in Admin → Wholesale → Coffee catalogue. Bundled source photos remain in the repository.

A raw D1 restore can bring back passkeys revoked since the snapshot. Before resuming staff traffic, clear `staff_passkey_challenges` and `staff_passkeys` when present, review staff account status against changes since the snapshot, and ask staff to enroll again.

Rehearse recovery against an isolated database with schedules, queue consumers and provider credentials disabled. Preserve order IDs, removed orders and standing-order links, plus the invoice and [QuickBooks export](docs/quickbooks-integration.md#storage-and-recovery) sequences. Check ledger records against the original provider accounts before resuming sends. The JSON contains wholesale Slack order keys and delivery history. Preserve acknowledged posts and hold unacknowledged posts in `unknown` for review. Use the provider channel or the private D1 recovery copy to review message content before sending a replacement. The JSON omits Slack bodies and active claims.

Follow the [multi-store recovery rehearsal](docs/recovery-rehearsal.md) to verify the database, file and provider evidence together. Recover complete CRM delivery state, bike-courier history and Royal Mail booking and handover evidence through the private D1 recovery copy. Verify carrier bookings and physical handovers before rebooking or dispatching anything from a partial export. Recover the storefront editor Durable Object and the separate retail service database and media store on their own timelines. Check restored files, protected employee records and pending provider operations before putting any recovered service back into use.

## Run it locally (for code changes)

Needs Node.js 20 or later.

```sh
npm install
cp .dev.vars.example .dev.vars     # a local-only setup code
npm run dev                        # http://localhost:8787
npm test                           # typecheck + API and rota tests (loads src/hosts.ts directly, so Node 22.6 or later)
npm run test:e2e                   # browser test; needs Playwright: npm i -D playwright && npx playwright install chromium
```

To deploy from a terminal instead of from GitHub: `npx wrangler login`, then `npm run deploy`.

## Staging (dev.staffstrangerscoffee.com)

A private copy of the whole site for trying changes before they go live. It's a separate Worker, `strangers-staging`, with its own database, files and live updates. It holds made-up data only and can't reach live data, customers or any provider.

The owner's step-by-step guide is [docs/staging.md](docs/staging.md): using it, going live and going back. `npm run go-live:check` reports whether the branch is ready to go live. It only looks: going live is still a pull request into `main`, after the owner says yes.

| What it is | Address |
|---|---|
| Diary, and Staff Login (`/signin`) | `dev.staffstrangerscoffee.com` |
| Staff orders | `dev.staffstrangerscoffee.com/orders` |
| Rota | `dev.staffstrangerscoffee.com/rota/` |
| Admin | `dev.staffstrangerscoffee.com/admin` |
| Wholesale | `dev.staffstrangerscoffee.com/wholesale/` |
| Shop | `dev.staffstrangerscoffee.com/shop/` |

- **One address.** Staging sets no `ROTA_HOST`, `ADMIN_HOST`, `PREVIEW_HOST` or `LEGACY_PREVIEW_HOST`, so the site serves everything at one address by itself, as in local development. Only the shop needs help: `src/staging.ts` puts its pages under `/shop/` (`<html data-shop-base="/shop">` tells its scripts), and its code, pictures and APIs keep their usual paths. A shop page opened without `/shop` is sent there. In the shop's scripts, read the page's path through `shopPath` and put `shopBase` before a shop page to go to, both from `product-paths.js`. Any other hostname gets a 404.
- **Live keeps separate addresses.** What depends on them, such as links and sign-in between sites, can't be seen on staging. The automatic tests cover it.

- **The build decides.** `scripts/deploy-staging.mjs` makes the settings from `wrangler.jsonc` each time and sets the build constant `STRANGERS_STAGING`, which only `src/staging.ts` reads. No variable or secret can turn staging behaviour on in the live Worker.
- **Nothing is sent.** Calls to outside hosts are refused (`ALLOWED_HOSTS` in `src/staging.ts` is empty). Emails are saved instead: read them at `/staging/outbox`. There are no scheduled runs: an admin runs the jobs from `/staging/jobs`.
- **Sample data.** `/staging/data` fills an empty staging site with made-up people, businesses and records, all with staging's own password. It starts by itself after the first sign-in. If it was cut short, whatever page that admin opens next leads back to it, and it carries on. If it stopped at a problem, staging can be opened as it is. Anyone past the sign-in form can read who to sign in as there. **Start again** clears everything except the built-in admin and accounts made by hand, then fills it afresh. The records are in `src/stagingSeed*.ts`. When a migration adds a table that starts with a row of its own, add the table to `KEEP` in `src/stagingSeed.ts` (`staging-data.test.mjs` says when).
- **Links to the live site.** On staging's pages, a link or form that leads to a live Strangers address (`strangerscoffee.com`, `strangerscoffee.trade`, `staffstrangerscoffee.com`) leads to the same place on staging instead (`stagingLink` in `src/staging.ts`). A page script that writes such a link itself must use the `data-shop-origin` or `data-admin-origin` attribute on `<html>`, which only staging has. Gift cards, sold only on the current online shop, can't be bought there.
- **One login.** Every page asks for the username `strangers` and one password, and that signs the person in as staging's built-in admin too (`src/stagingLogin.ts`), made if missing and put right at each sign-in. The device stays in for 30 days. There's no setup or recovery on staging; the live site's are unchanged. `staging-login.json` holds only the password's salt and hash, because the repository is public. Anyone with the password can use staging. `npm run staging:login -- <file outside the repository>` makes a new one, which shuts out the old one and its devices once deployed. Each connection gets 30 wrong tries in 15 minutes, and everyone together 5,000: high enough that nobody can easily use it up to keep the owner out, and far too few to guess the password. Without a good hash the deploy is refused, and a site without one stays closed.
- **Sign-ins are staging's own.** Its cookies start with `dev_`, and live ones sent by the browser are dropped. Wholesale customers and shop accounts are separate from staff sign-ins, as on live: sign in at `/wholesale/signin` as one of the made-up businesses. `strangers` gets the staff preview at `/wholesale/`, and a business signed in on the same device comes first there. Shop accounts, orders and enquiries are kept by an outside service, so those steps say it's unavailable. Its coffees come from there too, so staging shows the range built into the shop's pages (`readConsumerCatalogue` in `src/consumerCatalogue.ts`).

The live project (`strangersrepo` in Cloudflare) deploys it, with no second project and no secrets. Its branch builds run `scripts/worker-branch-preview.mjs`. For `claude/dazzling-gauss-7jzj6o` only (`STAGING_BRANCH` in `scripts/deploy-staging.mjs`), that deploys `strangers-staging` instead of a branch preview. Every other branch gets its usual preview, and `main` is refused.

That build is set up for the live Worker, and Wrangler in a build moves a custom domain that belongs to another Worker without asking. So the script:

- gives Wrangler only a listed few settings, without `WRANGLER_CI_OVERRIDE_NAME` and `WRANGLER_CI_MATCH_TAG`, which name the live Worker
- checks the name, address and stores against the live ones, then the exact config, arguments and settings again just before Wrangler runs
- asks Cloudflare who has the address and what the live Worker's database and files are, before building and again before deploying. If anything belongs to another Worker, or a read fails, it stops

The first run makes the Worker, its database, its file store and the address. The live project's token needs, in Cloudflare's words (check): Account **Workers Scripts** Edit, **Workers KV Storage** Edit and **D1** Edit, and Zone **Workers Routes** Edit. D1 is the one Cloudflare's standard token leaves out: add it to that same token (My Profile → API Tokens). Afterwards the script waits up to about four minutes for the address to show the new version. If it doesn't answer yet, usually because a new certificate isn't ready, it says so and the run still passes.

With Cloudflare's usual branch command (`npx wrangler versions upload`) it works too: Wrangler first runs the `build` command in `wrangler.jsonc`, and for staging's branch `scripts/build-assets.mjs` runs the same `npm run preview:worker` script, then always stops with an error so that Wrangler never uploads the branch to the live Worker. Cloudflare then shows the build as failed even when its log says STAGING IS READY. Setting **Preview command** to `npm run preview:worker` (`strangersrepo` → Settings → Build) gives a green tick instead.

`npm run deploy:staging` does the same from a computer signed in to Wrangler. `-- --print` shows the settings and `-- --dry-run` builds without deploying. Tests: `staging-config.test.mjs`, `staging.test.mjs`, `staging-data.test.mjs`, `staging.e2e.test.mjs`, `staging-data.e2e.test.mjs`, and for the shop under `/shop`, `shop-base.test.mjs` and `shop-base.e2e.test.mjs`.

## Limits and costs

Everything fits Cloudflare's free tier, with no card needed. One thing to watch: each open diary tab checks for changes every 5 seconds while visible (every 30 seconds in the background), and each check is a Worker request. The free tier allows 100,000 requests a day, roughly eight tablets showing the diary for 12 hours. Beyond that, either move to Workers Paid ($5/month) or slow the polling in `public/claude-shim.js` (`VISIBLE_MS`). KV's free tier allows 1,000 PDF uploads a day and 1 GB of PDFs.

Writes are limited to 600 per IP address per 15 minutes (`WRITE_LIMIT_PER_15_MIN` in `wrangler.jsonc`), set high enough for several staff behind one shop Wi-Fi.

## Accounts

- **Adding people.** Account menu → **Admin** → **Add person**: their name (as it should appear on records), a username (suggested from the name), their role, and a temporary password, or leave it blank to have one created. Give them the username and temporary password in person; they choose their own password when they first sign in. If they've recorded entries under a name before, use exactly that name to keep their history together.
- **Changing a password.** Anyone can: account menu → **Change password**.
- **Forgotten password.** In Admin → People, open the person and set or create a temporary password. That signs them out everywhere and clears their quick PIN and registered passkeys. Switching off a staff account also removes its registered passkeys.
- **Quick PINs.** Staff and managers set their own (account menu → Set a quick PIN; 4 digits, not repeated or running digits). Switching with a PIN only works on a device someone has signed in on with a password in the last 180 days; elsewhere the list of names is empty. Wrong PINs count towards the same 5-tries lock as passwords. The Admin page shows who has one.
- **Locked out.** Five wrong passwords lock an account for 10 minutes (and each IP is limited to 30 failed attempts per 15 minutes). An admin can **Unlock** it straight away.
- **Someone leaves.** In Admin → People, open them → **Switch off**. They can't sign in, and their records stay.
- **The only admin forgot their password.** On the sign-in page, choose "Admin? Forgotten password" and use the setup code.

Authentication is centralized in `authorize()` (`src/access.ts`), with account/session handling in `src/auth.ts`. Employee authorization also lives in `src/employeePrivacy.ts` and `src/rota/privacy.ts`: only admins or the employee may read private information; manager business permissions do not grant employee administration. Protected get/query/poll/conflict responses and all exports must enforce this on the server. Admin account/team endpoints provide stable IDs for reviewing ownership, including inactive accounts.

## Employee privacy rollout and recovery

Migration 14 runs automatically and adds nullable `docs.employee_privacy_version`. It increments the document change counter and every staff account’s `users.session_ver` once, atomically with the migration claim. Existing sessions and trusted quick-switch devices then require a fresh password sign-in. Existing passwords, password/PIN hashes, business/employee records and browser offline queues are not deleted. Wholesale credentials/sessions remain separate. `GET /api/auth/me` is read-only and must not reset this cutover or silently reauthorize an old session.

Existing JSON ownership/classification claims predate validation and are not trusted. Admins review training and link `ownerUserId` to the correct stable `users.id`; contacts/onboarding must also be classified `shared-business` or `employee`. The server stamps verification only on validated writes. Unreviewed legacy records remain admin-only. Review copies at every relevant site; changing a display name never transfers ownership.

Shared-device clients verify the expected stable account ID and role, including after focus, tab resume and auth changes. An expired, changed or unverifiable session covers private UI, clears private in-memory state and stops unsafe queue replay. Business diary work retains its ordinary offline queue. New private `staff`/`contacts`/`onboarding` writes are online-only and must not create new plaintext local queue entries. Existing unsent queues are preserved, bound to their original owner and quarantined from automatic replay; do not delete user work as a privacy reset. Legacy queue values are not encrypted: someone with DevTools access to the same browser profile can inspect its local storage. Use separate browser/OS profiles where that threat must be excluded. See [the employee privacy audit](docs/employee-privacy-audit.md) for the residual limits. No new secret, hostname or DNS change is required for this rollout.

## Wholesale accounts and ordering

The existing `PREVIEW_HOST` custom domain serves wholesale ordering, its customer sign-in and registration page. Staff use the Staff sign-in link to reach the existing staff login; wholesale customer cookies never sign anyone into the diary, rota or Admin. Deployment uses the normal PR/Cloudflare workflow and needs no additional secrets or DNS changes.

Migration 12 creates isolated wholesale account and session tables and an order lookup index. Migration 28 creates the password-reset table and index automatically on both new and upgraded databases. The customer sign-in page emails one-time, one-hour recovery links using the existing Resend setup; reset tokens stay out of backups. The normal API and browser test commands include the reset journeys. No manual migration is required. Account metadata and approval state are backed up; passwords and sessions are not. A restored wholesale account needs an admin password reset.

Customer sign-in and recovery share the approved compact panel: a smaller logo, visible heading, centred recovery/back links, Show/Hide password controls, and a Help/Terms footer labelled Strangers Coffee Company. Recovery moves to a generic confirmation that never reveals account existence; retries preserve the identifier and prevent duplicate requests. Registration, invitations, temporary-password changes and reset links keep the existing APIs. Credentials stay in form memory, password visibility resets on navigation/page restore, and forms stay disabled until their script initializes. No new migration, dependency, secret or setup is required for this layout update.

Review requests under **Admin → Wholesale → Customers → the customer → Review sign-in**. Set Approved and allow sign-in to activate the account. Manage sign-in also disables accounts or resets/unlocks their passwords. Customers with temporary passwords choose their own on first sign-in. Approval does not automatically send an email; contact the customer directly.

Under **Coffee catalogue**, add or edit coffees, descriptions, categories, three bag prices, visibility and stock availability. Save a new coffee before adding photos. Uploads and removals save immediately; JPEG, PNG and WebP are supported, up to six photos per coffee and 5 MB each. Original source photos can be restored after removal. Existing source prices are retail references until an admin sets the agreed wholesale prices.

Under **Customers**, set payment terms and customer-facing instructions. Choices are To be agreed, Before dispatch, 7/14/30/60 days from invoice, or Custom with instructions. Existing accounts default to To be agreed. Customers can read these terms but only admins can change them. Each order keeps the terms agreed at checkout; changing a customer's terms requires a new checkout review. This records the agreement without collecting payment. VAT invoices are reviewed and issued separately in Wholesale → Invoicing.

Catalogue and payment-term fields use the existing versioned JSON records; photos use the existing KV binding. This release adds no schema migration, secret, service or DNS change.

For local development, use `npm run dev -- --var PREVIEW_HOST:` and open `/wholesale/`, `/wholesale/signin` or `/admin#wholesale`. Run both test suites before publishing. Source prices remain retail reference prices until edited by an admin; payment and fulfilment integrations remain manual.

Wholesale browser assets now ship from `public/wholesale/` at `/wholesale/`. Old `/wholesale-preview/` pages retain their queries when redirected, and old asset URLs resolve to the same deployed files for cached tabs. The client module graph is data-free and loads after session expiry; its catalogue still requires an authenticated API response. The source-price snapshot lives only under `src/wholesale/`. Keep the existing basket/pending-request storage keys, cookies, database names and host variables. This path change requires no migration, secret, DNS or service setup.

The approved desktop/mobile polish is confined to the customer catalogue CSS and its local feedback: lighter cards, tighter spacing, quieter labels, a scroll-only header shadow and Added/check/count confirmation. It uses the shared theme and existing live catalogue; no demo data, new service, migration or setup is needed. Motion respects reduced-motion and session shielding. Standard API/browser suites and phone/iPad light/dark checks remain required before publishing.

Wholesale uses `strangerscoffee.trade` (`PREVIEW_HOST`). Staff ordering is available on the staff domain at `/wholesale/`. Customer and admin interfaces use the name Wholesale without Beta badges. The shared look (`/shared/tokens.css`, `/shared/parts.css`) is available on the ordering host, including at sign-in. Checkout persists an unresolved submitted request in browser storage per identity before sending. Keep that storage until its receipt is confirmed. Payment collection and fulfilment remain with the team. Admins can issue invoices in the app under the recorded terms.

The follow-up wholesale UX update uses the same routes, accounts and schema. Customer order history loads 200 owned records per page with an explicit earlier-orders action. Repeat baskets require confirmation at current prices and preserve existing choices. Admin quick-status controls update only the saved status through the existing versioned API; they never trigger shipping, invoicing or payment. Conflicts require refreshing the order before another quick update.

Admin order removal uses optional JSON metadata in the existing table and needs no migration. Backup exports retain removed records for audit/idempotency; the normal UI and order queries hide them. Removal does not change external payments or shipping.

Saved wholesale locations and defaults use optional JSON fields in existing customer/order records; no migration, secret or hostname change is required. Legacy primary addresses and already-submitted request hashes remain compatible. The approved business name is admin-controlled; new checkout clients send the selected location ID.

## Wholesale invoicing

Eligible wholesale customers can use **My orders → Invoices → Download statement PDF**. The download is scoped to the signed-in business. It includes open invoices, balances under review and invoices issued since the start of the current UK month. Turning off customer invoices or hiding prices prevents access. Excluding an account from billing disables new statements while retaining access to previously issued invoices where permitted.

**Due by today** includes overdue invoices. Undated and unconfirmed balances are excluded from this figure. A matched payment awaiting allocation can trigger a warning without changing the invoice balance. Admin downloads require the current reviewed account or location. A change to invoice evidence or the matched incoming receipt requires fresh review. Location statements exclude invoices shared between locations.

Strangers generates the invoice, statement and retail order PDFs locally. The VAT invoice retains its original amounts after payment. Voids show zero due and omit payment instructions. QuickBooks generates its own emailed invoice attachments independently.

Migration 13 creates versioned supplier settings and immutable invoice/payment records in the existing D1 database. It runs automatically; do not edit shipped migrations 11 or 12. No additional service, secret or hostname is required. Backups include supplier settings, invoice sequence, issued snapshots and payment metadata. Retain those records when restoring so numbers are never reused.

In **Admin → Wholesale → Invoicing → Invoice settings**, enter the legal supplier name/address, VAT registration number, rates, whether catalogue prices include VAT, default coffee/delivery rates, numbering prefix/first number and payment instructions. Save incomplete setup as a draft; invoices require completed and confirmed settings. Do not guess VAT rates or registrations. The first number cannot change after an invoice has been issued.

Open a real customer order and choose **Open invoice**. Review billing/supply dates, bill-to details, VAT rates and optional delivery charge, then preview and explicitly issue. Drafts allocate no number; exact retries recover the same issued invoice. Payment terms come from the saved order, and net periods calculate the due date. Issued records/PDF financial content are immutable; later customer/settings/order edits and order deletion do not remove them. Record payment separately with a date/reference; this updates status only, without moving money. Customers view their own invoices, amounts due and PDFs in My orders. No automatic email, payment collection or credit-note generation is added.


Customers open tracking from their own dispatched delivery orders. Royal Mail attaches its confirmed parcel references automatically. Use the separate courier action when dispatching through another provider. Mobile Admin now has a direct Wholesale tab and Sites under More. Confirmed checkout clears the submitted basket while preserving uncertain recovery and newer different baskets.


## QuickBooks Online: Sandbox and Live

**Wholesale → Invoicing → QuickBooks** provides separate UK/GBP connections, reviewed invoice exports, payment balances and a Sandbox/Live switch. Additive migration 16 moves the shipped Sandbox connection into scoped storage and adds a durable export ledger, observations, signed-event queue and recovery checkpoints in existing D1. The default is Sandbox. Live requires Production app credentials, confirmed company/mappings, successful Sandbox export plus partial/full payment evidence, and a final admin review. Deployment does not activate Live.

The owner sets the independent `QUICKBOOKS_TOKEN_KEY` once as a Cloudflare secret. Admins then manage separate Development/Production client IDs, write-only client secrets and webhook verifier tokens in **QuickBooks → App credentials and setup**. The page provides copyable URLs; the callback defaults to the Admin address. Migration 17 stores these app settings encrypted, excluding them from JSON backups. Existing hosting credentials remain supported as fallbacks. Follow [QuickBooks setup and recovery](docs/quickbooks-integration.md). The five-minute cron processes bounded export/payment work and recovers missed notifications through CDC and owned-invoice sweeps; existing nightly/weekly jobs are unchanged. No new DNS, queue binding or SDK is needed. Intuit app access, company subscription and any fees must be checked separately. Local tests use a loopback simulator; complete actual UK Sandbox VAT/date/rounding acceptance before enabling Live.

Existing Live payment observations continue while Sandbox is active. Exports retain their original company/request ID and do not send emails or collect money. Customers see only their own Live-linked balances; PDFs keep the issued financial snapshot. JSON backups exclude credentials/nonces/leases/Live approval and pause unlinked exports. Raw D1 restores need the disconnect/pause SQL in the guide before traffic resumes; preserve the namespace, frozen operations and remote links for duplicate protection.

### Payment register projection rollout

Migration 108 adds register indexes and a read projection in D1. Migration 109 adds QuickBooks financial health checks. The projection stays passive through migration and enables its revision triggers on the first eligible register read from the new Worker. Use a full cutover for this release. For a gradual rollout alongside a Worker that predates the register projection, pause the projection before sending any requests to the new version and resume it after all traffic has switched.

Run this on the application's D1 database before routing traffic back to a Worker that predates the register projection. Older versions rely on D1 change counts that include trigger writes.

```sql
UPDATE qb_payment_register_revision SET activation=0 WHERE environment='' AND realm_id='';
```

The register reads live evidence while paused. Once all traffic returns to a compatible Worker, resume the projection with:

```sql
UPDATE qb_payment_register_revision SET activation=1 WHERE environment='' AND realm_id='';
```

The next eligible read activates a new revision and rebuilds only the page and totals it needs. Existing projected results from the previous activation are ignored.


## Page loading

The mobile wholesale header is one 64 px row with Coffee/Orders, cart and a native account popover. Existing account/sign-out actions and staff preview Admin access stay available in that menu; desktop retains inline controls. No migration or configuration is required.

The wholesale footer is a compact logo/Terms/Website row using the existing theme. Terms still opens its native window; My orders and email links use the header action. No migration or configuration is required.

The Strangers logo is centred on wholesale sign-in and registration screens, using the same existing image and light/dark styling.

The staff order status filters and print/selection actions share one desktop row, including selection mode. Narrower layouts wrap the actions; desktop filters scroll horizontally when needed, with 44 px action targets.

Maintenance completion notes retain their text and focus during live list refreshes, so Mark as done saves the typed note. Drafts remain in the current page and follow its existing session clearing; no new browser storage is used.

The shared page loader uses the Strangers logo and lightweight, uncached identity checks. First-load metadata and fresh proof remain separate; network failures retry the same protected startup and the retry action resumes it. No configuration or migration is needed. Phone/iPad/desktop light/dark loader, recovery, request-coalescing and privacy regressions are in `test/loader.e2e.test.mjs` and `test/identity.e2e.test.mjs`.


Admin wholesale preparation labels use saved order metadata and the shared light/dark theme. New line snapshots add optional grind-purpose and Decaf fields without a migration. Branding image/icon failures retry once with a fresh URL; a persistent failure is quietly recorded, while script and stylesheet failures retain their visible error cards.

## Staff order dashboard

`/orders` is served on the existing staff domain; no new domain, credentials or service is required. Migration 18 creates `staff_order_access` automatically, with no grants for existing nonadmin accounts. Admins already have access. After deployment, use **Admin → People → employee → Wholesale orders access** to enable or revoke it, and refresh the employee's diary to update navigation. The staff orders API checks current access on every request; revocation takes effect without ending the employee's ordinary diary session. The staff page rechecks on focus and refreshes while visible.

Staff with that access can prepare and pack an order, follow its dispatch journey, edit its internal note and tracking link, **Print new orders**, **Select to print**, see **Bags to process**, and open a read-only **Customers** tab (contact and delivery details only). They never see prices, invoices, payment terms or the minimum-order setting, and can't delete orders or change customers.

JSON backups include grant metadata as `staffOrderAccess`, keyed by stable `users.id`. Restore only reviewed grants to the same stable employee IDs; omitting an old backup's missing grant table leaves nonadmins denied. Do not infer grants from names or roles. Existing private employee-data restrictions remain independent.

HTML responses, including Staff Login, are private/no-store and omit conditional validators because the Worker transforms asset fingerprints. Returning browsers receive current script URLs; fingerprinted scripts/styles keep their one-year cache.

## Security review

The [13 November security/privacy review](docs/security-privacy-review-2026-11-13.md) records application access boundaries, encryption and deployment limitations. Customer ordering uses the shared fresh-identity shield and expected-ordering headers. Private downloads are no-store. HTTPS cross-app writes trust the configured staff hostnames (`COOKIE_DOMAIN`, `ADMIN_HOST` and `ROTA_HOST`). The retail preview is outside this trust list. D1/KV encryption at rest is automatic. QuickBooks keeps its separate application encryption key. Keep hosting account membership, two-factor authentication and exported backups under independent review.

The root `/favicon.ico` is a real icon using the existing Strangers artwork and is served signed out on every app host. Logo/favicon element recovery is limited to one fresh retry, including the customer sign-in logo. Persistent image failures remain quiet reports; scripts/styles and app-attributed errors remain visible. The specific browser autofill message “Could not find identifiable element” is ignored only when it has no app-owned frame. Historical Activity reports are retained. Rota email actions use a wrapping flex layout with a consistent gap.

## Holidays and absence management

Rota → Holidays gives employees their own balances, requests and the approved annual-leave team calendar. Admins use Manage leave for individual days-based allowances, explicit carry-over, blackout/capacity rules and private absence types. Migration 24 is automatic and preserves existing time off as unclassified. Requests start disabled until an admin configures the policy and employee years; no entitlement or Who’s Off balance is invented. The default leave year starts 1 April and is editable, including 6 April.

[Setup, bank-holiday days in lieu, reconciliation and privacy](docs/leave-management.md) explains the source-of-truth switch. Inclusive bank-holiday days are reserved and released when an admin confirms they were worked; the same entitlement is never granted twice. No new secret, DNS change or external HR subscription is needed.

## Daily Admin overview

The Overview uses the existing authenticated admin endpoint and shared theme. Customer-order queues exclude staff previews and deleted records, and aggregate all matching records beyond the first page. Invoices reuse existing manual/Live accounting balances; uncertain balances are marked for review. Annual leave is separated from legacy/other absences. Site deadlines use saved weekday opening/closing hours (no assumed times), with only published unassigned shifts shown as live cover. Set site hours in Rota settings to enable deadline labels. Find routine notices in Settings → Wholesale announcement, and rota email tests in Settings → Staff notifications. A missing completed backup older than 36 hours and server errors within the last hour are surfaced as alerts. This release adds no migration, service, secret, DNS or dependency.

**Due today** links to customer orders with a saved dispatch date of today in London. Orders without a scheduled date still appear in the wider fulfilment queues. Use the Wholesale section picker on phones or the sidebar on desktop. Section links use `/admin#wholesale/orders`, `/admin#wholesale/invoices` and the equivalent routes for other sections. The Settings shortcut on the order queue opens the Settings directory filtered to wholesale, including announcements and order notifications. Insights separates Roast plan, Forecast and Sales. The forecast and roast calculations use the same inputs as before. Activity dates use London calendar days and error references are searchable under Errors.

## Forecast model comparison

The forecast engine can compare recent averages, damped trends, an outlier-resistant fit, intermittent ordering and a repeating order pattern using the existing weekly records. It evaluates at most 16 historical origins and bounded leads, using only outcomes observable at each cutoff; model switches require a measured improvement in root mean squared error over the fallback. This targets expected volume instead of rewarding zero predictions for occasional sellers. No dependency, service, secret, new import, migration or configuration is needed. Model fits use a bounded two-year window.

Each coffee starts at its first positive recorded sale; pre-launch calendar zeros do not become its trading history. Forecast lead lengths use actual week dates, including the unfinished-week gap. Total predicted grams equal the sum of the coffee predictions. Estimated ranges use historical prediction errors from the same bottom-up process, with a limited-history fallback. Insights labels the current week as partial and keeps it out of training, reports historical test error and avoids an unverified 80% coverage claim.

Existing report totals, imports, saved orders, invoice records, source cutover and open-order/stock/batch planning rules remain in place. Unknown import coverage and ambiguous accounting/order matches cannot be inferred by the statistical model. The normal API/browser suites and phone/iPad light/dark checks remain required before publication.

## Production audit corrections — 15 November 2026

This release fixes customer-specific legacy catalogue/photo access, standing-order stock checks and failure recovery, staff order duplicate recovery, invoice/amendment concurrency, actual-hours concurrency, monthly payroll reconciliation, roast dispatch timing and spreadsheet-safe CSV exports. No migration, dependency, secret, DNS or service change is required.

Monthly overtime still uses weekly contract thresholds but is assigned to the dates worked. Calendar-month worked hours now equal basic plus overtime, including month boundaries. Saved shifts, issued invoices and payments are not rewritten. Re-download payroll CSVs when reviewing historic month boundaries. The rota's actual-hours form sends the reviewed revision; a stale or old cached editor must reload before saving.

The existing five-minute cron can recover up to three closed standing runs with missing next deliveries per invocation, including older dangling claims. It preserves the claimed ID where present and never recreates existing or deleted child records. Healthy orders are unaffected. Future dispatches are excluded from next week's roast demand; already booked next-week volume is reconciled with the forecast.

Staff order recovery persists the original, identity-bound business payload before sending. After a lost response or reload, Check submitted order retrieves only that staff member's owned receipt, or retries exactly the same request. Closing the window retains recovery. Close if unplaced recovers any saved order or atomically reserves the unused UUID, allowing a corrected new order without a delayed duplicate; it never cancels an existing order. Browser storage failure prevents submission; user-controlled browser-profile storage is not encryption. Other accounts cannot automatically replay or see that attempt through the app. Live release verification uses reads only.

## Wholesale delivery recovery (migration 30)

A normal deploy automatically appends migration 30; no new secret, service or dependency is needed. Dispatch emails now use a durable D1 event committed in the same transaction as the order status. The five-minute cron retries temporary failures, using the same Resend idempotency key and bounded sending leases. A sent timestamp means provider acceptance, rather than mailbox delivery.

Admin → Settings → Wholesale notifications → Manage notifications shows queued, failed and uncertain dispatch emails and Slack posts. Known failures can be retried. Uncertain sends require checking whether they arrived and explicitly accepting the possible duplicate before retrying. Slack webhooks have no idempotency facility, so interrupted Slack attempts pause for review. Old Slack sent markers are preserved: the previous schema cannot distinguish a genuinely acknowledged send from an interrupted claim. They are not automatically replayed. Legacy dispatch failures identifiable in the audit log have a separate explicit review action.

Standing deliveries check current business eligibility, coffee visibility, stock, pack and grind before a new run is priced. Unavailable next deliveries retain the closed run and show an admin review notice plus a generic customer message. Correct the catalogue/account and save the closed standing order again, or untick its standing schedule to stop it. The bounded repair job also retries eligible runs after a short backoff.

Backups now capture all table reads in one D1 batch transaction, retaining matching leave charges, absences, invoice numbering and document sequence/privacy metadata. Dispatch events are included; unsent events export as uncertain with no active lease, requiring delivery review after any manual restore. PDF/photo uploads cancel unknown-length streams at their existing 20/5 MiB limits.

Admin asset recovery serves implementation-only JS/CSS independently of session/database health, while pages, APIs, photos and source-price snapshots remain protected. The ordered Admin bootstrap retries failed network script loads once and stops dependants after a persistent failure; stylesheets also retry once. This fixes expired/cached Safari startup and prevents missing-core `SC` cascades. Existing fingerprint/cache behavior is retained. No new secret, migration, DNS or service is required.

To test the compact Admin browser assets locally, run `STRANGERS_ADMIN_ASSET_MINIFICATION=1 npm run build`. A release build with the same setting selects minified first-party scripts and styles for Admin, including its copies of shared assets. An unset setting selects the standard profile. Both use immutable URLs and remain available to existing tabs through the release retention window.

## Email inbox placement and feedback (migration 31)

Wholesale messages use `Strangers Wholesale <orders@staffstrangerscoffee.com>` with an optional `ORDER_EMAIL_FROM` override. Customer emails resolve the current order address. Before sending or retrying dispatch mail, the Worker checks the order status and the customer email preference. If the address changed after an unconfirmed attempt, Admin must review delivery before retrying. Sign-in links use the current order address and expire when that address changes.

Admin → Settings → Wholesale notifications → Manage notifications → Email health shows provider acceptance separately from delivery to the receiving mail server, delays, bounces, complaints and suppression. Delivery never proves inbox placement. Opening health and returning preserves unsaved alert settings. Only admins can read message metadata, including staff recipients. No email body, reset/invitation/unsubscribe link or provider credential is persisted in the new feedback tables.

Resend feedback setup:
1. Add `https://admin.staffstrangerscoffee.com/api/email/resend-webhook` in Resend → Webhooks. Select `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`, `suppression.added` and `suppression.removed`.
2. Store its full signing secret in the existing Cloudflare Worker as the **secret** `RESEND_WEBHOOK_SECRET`. Never put it in git, a public variable, chat, an email or a backup. An unset/invalid secret leaves feedback disabled.
3. Keep open/click tracking disabled in the Resend sending-domain settings for operational mail.
4. Verify a received Gmail/Outlook message's original headers for aligned SPF, DKIM and DMARC. Published DNS and provider acceptance are separate from this check. No real test mail is sent automatically.

The host selected `sales@strangerscoffee.com` for DMARC aggregate reports. Add these TXT records (initial monitoring policy):

| DNS zone | Full record name | Value |
| --- | --- | --- |
| `staffstrangerscoffee.com` | `_dmarc.staffstrangerscoffee.com` | `v=DMARC1; p=none; rua=mailto:sales@strangerscoffee.com;` |
| `strangerscoffee.com` | `staffstrangerscoffee.com._report._dmarc.strangerscoffee.com` | `v=DMARC1;` |

Publish the second record with the authoritative DNS provider for `strangerscoffee.com`. `EMAIL_DMARC_REPORT_TO` can override the reporting inbox and changes which receiving domain must publish the authorization. **Email health → Check published DNS** checks the sending policy, reporting address, external authorisation, Resend DKIM and bounce-domain SPF.

Callbacks verify the raw bytes using Svix HMAC-SHA256, header freshness and event-ID deduplication before storage. Invalid requests do not initialize or query D1. Events arriving before the send acknowledgement are retained for later correlation; failure/complaint states cannot be downgraded by older delivery events. Suppression updates use event time, not arrival order, and a replay cannot mutate them. Verified hard bounces, complaints and provider suppression block future sends locally; only verified provider removal clears the block. Resend's own suppression list remains authoritative. Active suppression is retained in backups alongside minimal metadata/events; the signing secret stays outside D1/backups.

Migration 37 records staff rota publication, Monday summary and holiday reminder jobs before sending. The existing five-minute cron retries temporary failures. Holiday history distinguishes a queued or failed attempt from Resend acceptance. Email health shows weekly totals for pending staff email and Activity identifies failures. Backups keep staff job metadata for review after a restore.

Rota mobile leave and Requests refinement (17 November 2026): sheet content/date controls stay inset and scroll within the available viewport. Half-day dates stay synchronized, and stale previews cannot re-enable submission after edits. Time-off decisions open the existing protected review before approve/decline; queue cards identify the absence type and dates. No API, migration, secret, dependency or DNS change. Standard tests plus phone/iPad light/dark layout and decision flows are required before deploy.

## Public retail preview

The public preview is at `https://preview.staffstrangerscoffee.com/`. Older `/shop/` page links forward to the storefront. The retail account and checkout routes are isolated from staff and wholesale. Wholesale sessions, order drafts and browser storage are never imported into retail.

Edit the production storefront in `public/consumer-preview`. Account, cart and availability files live alongside the other storefront assets. The shared Worker handles the retail API, account and checkout routes.

Run `npm run package:branded-retail` to verify the storefront inventory. The production asset build runs the same check. For new storefront files, add them to Git or mark them with `git add -N`. After adding, removing or renaming files, run `npm run package:branded-retail -- --update-manifest` and include the manifest in the change.

For local review, run `npm run package:branded-retail -- --out /tmp/strangers-storefront-review`. Choose a new directory with an existing parent outside the repository. The export copies the storefront files and manifest byte for byte. For account and checkout flows, use the shared Worker and its retail APIs. Historical `--dist` and `--revision` imports are retired.

The [standalone retail preview guide](docs/retail-dev-preview.md) covers the older local shop and its Instagram feed.

## Shop sales from Zettle (migration 128)

The shops' Zettle (PayPal Point of Sale) sales are read with a read-only API key. The host creates it at my.zettle.com → Integrations → API keys with only the read purchases permission (`READ:PURCHASE`), then adds two Worker secrets in Cloudflare (Workers & Pages → strangersrepo → Settings → Variables and secrets, type Secret): `ZETTLE_CLIENT_ID` and `ZETTLE_API_KEY`. Without them nothing is read. The five-minute job loads sales from 1 January 2025 twelve days at a time, then re-reads the last four days each hour. To stop it, delete either secret or the key in Zettle. Admin → Wholesale → Insights → Shop sales shows progress, each shop's role and the product checks.

Categories on Shop sales (23 Dec 2026) come from the Zettle product library, which needs the key to read products too: make a new key with both Purchases (read) and Products (read) (`READ:PURCHASE READ:PRODUCT`), replace `ZETTLE_API_KEY` in Cloudflare with it (the client ID that comes with it replaces `ZETTLE_CLIENT_ID` if it differs), then delete the old key in Zettle. Until then the page says the key can't read products and sales still load.
