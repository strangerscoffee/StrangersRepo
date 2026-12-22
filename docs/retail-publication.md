# Retail preview editions

The preview site can serve the currently published design from a private R2 bucket. Anonymous shoppers can also use a recent catalogue edition when the signed Retail Demo catalogue read fails. Checkout, account, receipts, support, collection hours and order APIs use their existing live services. Storefront HTML and catalogue responses use `no-store` and the Worker reads current publication state directly from R2. Editions are filed by the fixed names in [the shop editor](shop-editor.md); one made before names existed still opens.

## Isolated configuration

Bind a private R2 bucket as `RETAIL_PUBLICATION` to the Worker that owns the Consumer admin and retail handlers. Use a separate bucket for each environment. Keep public bucket endpoints disabled. Leave the binding unset for the existing online-only behavior.

The bucket enables the design edition. Set `RETAIL_CATALOGUE_SNAPSHOT` to a unique generation such as `preview-20261215-a` to enable catalogue editions. The value accepts 8–60 lower-case letters, digits and hyphens and starts with a letter or digit. Before enabling or rotating a generation, confirm with the Retail Demo owner that every catalogue writer goes through the interlocked Admin routes. This includes direct control interfaces, imports, automatic changes to listed availability and any old application versions. If any writer bypasses those routes, leave catalogue editions disabled until there is an independently current withdrawal source or all writers share the interlock. Enable the generation together on the reader and every writer. Use a fresh generation after any interruption to writer coverage.

Keep design and catalogue `current.json` objects outside R2 lifecycle expiry. The `editions/` objects are private history and can use a retention rule. The admin actions always build a new edition from the current source. Retained objects are for inspection. Preserve older immutable browser asset releases according to the storefront release policy.

## Independent service signing

The consumer handler can sign Retail Demo requests without opening the employee database. Bind `RETAIL_SERVICE_SIGNING_KEY` as a **secret** on the application authority only. Keep it out of public front Workers, assets, source control, plain configuration and logs. Its value is the existing JSON key record with a `privateKey` P-256 signing JWK and `clientSalt` of 32 random bytes encoded as unpadded base64url. Use separate keys for each environment.

1. For the first cutover preserve the existing Retail Demo trust relationship. Use a protected secret transfer to copy the existing `retail_service_v1` record, including its client salt. Compare the public JWK from `/consumer-auth/service-key` before and after the change. Verify a live catalogue read without the display parameter and an authenticated test action in an isolated environment.
2. For rotation, coordinate the Retail verifier's accepted public key and the signing secret. During a staged switch the verifier needs to accept both public keys. If it supports only one key, pause writes and switch them together. Retain the previous approved secret for rollback until verification is complete. Preserve the salt unless a separate change to client rate-limit identities is intended.
3. Roll back with the matching approved secret and verifier. Removing the binding switches back to the legacy D1 key, which may be older or absent. Retire obsolete keys after the rollback window and protect historical backups. A malformed or empty secret fails closed. The Worker never substitutes the legacy key in that case.

With no secret binding, the Worker reads an existing D1 key directly. A deployment with `SCHEMA_DEPLOY_ONLY=1` and neither key returns unavailable for signed calls. This prevents silent key replacement after a restore. Local test databases retain the original first-use bootstrap.

## Read budgets

R2 checks the current edition on every eligible read. A warm Worker can reuse one small validated design and one catalogue per bucket when R2 confirms the same ETag and object version. Missing or withdrawn editions, a timeout, or an unavailable bucket disallow reuse. The display path gives the live catalogue 1.6 seconds including key access, then allows one second for the anonymous fallback. A design lookup has a one-second R2 budget before the existing editor path. These limits apply to each individual source read. Account pages, basket checks, checkout, order writes, media and receipts retain their live checks.

## Admin operations

Open **Consumer (Preview) → Products → Retail editions** on the Admin site. The panel appears when design or catalogue editions are configured. It shows each enabled edition’s status and last verified time when available. Review the live product list before publishing a catalogue fallback. Use **Refresh edition status** to check a change made in another tab. The panel stays available when the product list fails to load, so an administrator can withdraw an existing fallback during an outage.

The API uses the existing administrator session on the configured Admin host and requires that host's exact `Origin` on writes. `GET /api/admin/consumer/publication` lists status for each enabled edition. Individual endpoints are under `/api/admin/consumer/publication/`.

| Request | Effect |
| --- | --- |
| `GET design` or `GET catalogue` | Reports `unpublished`, `writing`, `active`, `withdrawn` or `expired`. Active results include the publication ID, timestamps and editor revision where applicable. |
| `POST design` | Creates an edition from the current published editor revision. Use this to bootstrap an existing release. Subsequent editor publishes update the edition automatically. Publishing switches the edition after the editor accepts the revision. |
| `POST catalogue` | Checks the current signed public catalogue and builds an edition from the listed and available products. Approve the current range in the Admin product view before publishing. |
| `DELETE design` or `DELETE catalogue` | Disables the active edition immediately. Design uses the online editor again. Catalogue reads use the live service and fail when it is unavailable. |
| `POST design/reconcile` or `POST catalogue/reconcile` | Takes `{"id":"<writing status ID>"}` after an operator has confirmed the source change is finished. Clears the interrupted publication to `withdrawn`. A new publish is a separate request. |

Catalogue eligibility ends 15 minutes after the source check began. Listings and product details use live data when it is reachable within the display request's budget. During fallback, the browser labels the range and prevents additions from the edition. Checkout and the basket use live verification, and an unavailable catalogue leaves saved selections intact. While the fallback page is open and visible, the browser rechecks every 30 seconds. When the edition expires, the browser removes its cards and detail content even if the next request has failed. Already delivered copies can remain in a screenshot or in a browser that stops executing scripts.

Any Admin product create, edit, archive or restore withdraws the entire fallback catalogue before the change reaches the retail service. A new publication then checks the current eligible range. This means fallback can be unavailable between product edits and republishes. Publication and product writes compare the R2 object ETag, so a writer cannot replace an edition after another change invalidated it. If the service response leaves the write outcome ambiguous, the `writing` state blocks both fallback and republishing until reconciliation. In **Retail editions**, copy the pending change ID and identify the original operation in the editor or Retail Demo owner’s records. Confirm with the owner that the original operation has finished and verify the currently published design or product state. Then send the matching `POST design/reconcile` or `POST catalogue/reconcile` with that ID, using the authenticated Admin API. Refresh edition status and confirm **Withdrawn** before deciding whether to publish a new edition. Leave the record pending if the operation’s outcome is still uncertain. A missing, invalid or unavailable active catalogue produces the existing unavailable response.

An interrupted editor publication uses the live editor reader. An editor save can complete even if creating its optional R2 edition fails. The successful editor response then includes `x-retail-design-edition: unavailable`. Check `GET design` and publish the current editor revision once the bucket is healthy. If the binding was detached while the editor changed, use a new bucket or withdraw the previous active design before reattaching it to public readers.

Editorial pages and catalogue fields move through this path. Uploaded editor and product images retain the existing access checks and source dependencies. A referenced remote image can therefore be unavailable while the associated public content is usable. Use the existing editor publish workflow to withdraw previously approved editorial references and editor media.

## Local verification

Run the publication and existing editor, product gateway and cart tests with local Miniflare resources.

```sh
node --test test/retail-isolation.test.mjs test/retail-publication.test.mjs test/consumer-editor-store.test.mjs test/consumer-products-gateway.test.mjs test/consumer-cart-store.test.mjs
```

The publication fixture exercises an editor outage with zero editor requests for an anonymous custom page, direct and signed-in product reads, the separate online-only order call, age expiry, a concurrent product mutation, an ambiguous write, and a withdrawn product URL. The sources return synthetic records. The fixture routes all outbound requests to local synthetic handlers.

A separate Chromium check against the current built asset graph rendered the synthetic fallback shelf and detail, showed the fallback notice and kept purchase controls unavailable. The checkout catalogue request returned 503 from the synthetic live service and kept the two saved items. Expiry removed the fallback shelf from the open browser tab. The browser reported zero uncaught JavaScript errors. With both sources returning 503, the About, Coffee and custom page documents made zero editor calls. The product document made one live catalogue request before serving the active edition. These observations describe the local fixture.
