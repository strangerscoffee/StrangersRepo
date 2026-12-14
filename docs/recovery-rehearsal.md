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
