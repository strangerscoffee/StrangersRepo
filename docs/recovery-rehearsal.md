# Multi-store recovery rehearsal

Use [Backups & exports](../README-deploy.md#back-up) for the Admin gzip JSON. For a coordinated recovery, capture each storage service at a known point and validate the restored records and files together.

| Store | Evidence to preserve and check |
| --- | --- |
| Main D1 | Staff IDs and access state, diary privacy markers, rota and leave records, wholesale order and standing-order links, invoice and QuickBooks sequence numbers, CRM consent, message delivery attempts, and complete carrier booking and custody identities. |
| Retail D1 and product media | Customer and order records, checkout idempotency keys, order snapshots, fulfilment events, and the exact product photograph bytes behind saved SKU references. |
| FILES KV | Uploaded PDFs and catalogue photos, along with original keys, metadata and bytes. |
| Storefront editor Durable Object and its media | Published and draft revisions, photo bytes, and access controls for published and draft-only files. |
| CRM receipt Durable Object | Provider acceptance receipts and the delivery identity used to prevent duplicate submissions. |

## Rehearse a coordinated restore

1. Record the source Worker revisions, applied migrations, storage bindings and per-store recovery points. Record the affected provider companies and the changes that may fall between those recovery points. Keep exports, credentials and manifests private.
2. Restore to empty, isolated bindings. Use the corresponding version of the application and schema for each store. Keep customer traffic, schedules, queue consumers and outbound credentials disabled during verification. Compare keys, metadata and file checksums before starting the restored services.
3. Verify D1 integrity and the relevant foreign keys. Check that retail accounts, idempotency keys, order snapshots and the current fulfilment event join correctly. Confirm that the catalogue returns original media bytes. Exercise public reads of published storefront photos and access checks for draft-only photos and private employee records.
4. Within the isolated fixture, replay a previously acknowledged CRM delivery key with a synthetic provider. Confirm that the original acceptance receipt returns and submission preparations remain zero. Check that ambiguous attempts remain quarantined, consent and opt-outs are consistent, and carrier custody matches the complete booking identity, including its connection.
5. Before reopening an incident restore, reconcile post-snapshot opt-outs, staff revocations, and uncertain sends, bookings and financial submissions against authoritative records. Review the corrected state and record the incident owner's approval before reopening traffic or enabling background delivery. Replay an uncertain provider operation only after verifying the original account and the disposition of the original attempt.

## 14 December 2026 local result

The application fixture used revision `e0afe437` and the retail fixture applied ten SQL migrations from `d275899b`. It captured 31 files from quiesced local stores, removed the source, restored to an empty destination, and verified the recovered files by SHA-256 digest. Both a missing KV blob and an unrelated file under the original key blocked startup until the correct bytes were restored.

The two database integrity checks and the retail foreign-key check passed. Order records matched their idempotency and fulfilment evidence. The restored editor served the published photo, prevented its deletion and returned 404 for a draft-only photo. The provider receipt replay returned the original acceptance with zero outbound submissions. The interrupted CRM attempt retained its attempt count in `unknown`. A custody lookup matched the original carrier connection and rejected a different one.

A separate local Admin gzip JSON rehearsal recovered staff, leave, payroll, standing orders, invoice and QuickBooks sequences, payment applications and notifications, with zero outbound attempts. Both rehearsals used synthetic records in local storage. Production recovery times, retention and point-in-time restore permissions require separate verification in the deployed services.

## Run the platform fixture

Run `npm run verify:recovery` with the repository's development dependencies installed. The normal test suite repeats the drill in a temporary home directory. The command rejects arguments and accepts no external restore target. The command generates synthetic records in disposable local Miniflare storage. It installs no schedules or consumers. Its outbound handler supplies one synthetic provider acceptance and one ambiguous response before capture, then blocks provider submissions during verification. The local transport also simulates an unavailable retail catalogue.

The fixture stops the source runtime, records a SHA-256 manifest and copies its main D1, attachment KV, publication R2 and two Durable Objects into a fresh runtime. It verifies SQLite integrity, the current staff grant and suppression, and the complete carrier custody identity. Missing or substituted attachment bytes fail the file checks. The restored editor exposes the published image and keeps a draft-only image private. The restored catalogue preserves its withdrawal even with an older immutable edition present.

Before exercising the restored services, the fixture checks the complete migration ledger against this build. It requires the original retail signing identity in managed mode and verifies that a previously readable edition stays withdrawn. It clears old views, rotates workspace revisions, removes staff transfers, passkeys, challenges, wholesale sessions and password resets, and tests the original and a later staff session version against the real session and trusted-device checks.

For incident recovery, obtain the highest session version issued for each account, including after capture. Advance beyond it while traffic is blocked. Incrementing a restored version once could revive a newer revoked cookie. If issuance evidence is incomplete, keep access closed until the signing identity is safely rotated and old session and device credentials fail verification. Account for other signed links, including unsubscribe links, during key rotation.

The fixture clears a stopped scheduler owner's lease while retaining its started slot. A duplicate wake must be acknowledged without running the task. Only release actual leases after fencing old workers and reconciling provider outcomes. Repeating an order command must roll back the whole batch, including CRM totals and workspace revisions. A subsequent committed edit must advance the revisions and update the amount with delivery counted once.

The restored notification sender closes an expired claim for review. Switching back to its combined-Worker path preserves that outcome. The CRM receipt service returns the saved acceptance and holds the ambiguous delivery with zero provider submissions. The command exits nonzero with `recovery-blocked` if an assertion fails, or reports `local-recovery-verified` with its measured file count and elapsed time.

The fixture uses a local persistence copy. Recovering the deployed stores requires Cloudflare restore permissions, a compatible snapshot for each service, reconciliation of changes after capture, and the external retail owner's separate data and media recovery evidence. The fixture's combined-worker rollback exercises the saved state with both sender entry points on one database.
