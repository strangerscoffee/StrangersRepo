# Rehearse recovery from an encrypted Admin export

The offline tool accepts the current version 1 Admin JSON download and the corresponding gzip object from FILES. It checks that the export is usable, produces an encrypted file for independent storage and rehearses recovery in a disposable SQLite database. It has no network client, provider credentials, application triggers, queues or live database connection.

The Admin export contains private employee and customer data. It covers part of Strangers. A complete recovery also needs the stores, files, delivery receipts and cutover checks in the [multi-store recovery rehearsal](recovery-rehearsal.md). The tool does not provision external storage, copy archives off the machine, schedule jobs or change the existing nightly backup.

## Seal and escrow a copy

1. Use a private, encrypted workstation with Node 24. Create a new local staging directory owned by your account with mode 0700. Use a filesystem supporting hard links. Place the unmodified export in the private directory. Keep all backup files outside Git and shared or synced folders.
2. Obtain a dedicated random 32-byte binary key from approved secret storage. Keep the key in a separate security domain from the escrow account. Record a key identifier for each snapshot and retain the matching key until all copies expire. Never reuse a Worker signing key. The tool reads the binary key on standard input and refuses a terminal, passwords encoded as text with the wrong length, or a trailing newline.
3. In the repository, run the command below. Replace the example paths with private paths. Use a new destination every time.

```sh
umask 077
node scripts/backup-drill.mjs seal /private/staging/backup.json /private/staging/shift.scbk < /private/keys/escrow.key
```

The command runs the drill before encryption. It compresses the checked bytes, seals them with AES-256-GCM using a random 96-bit nonce, authenticates the format header and checks that the archive decrypts to the original JSON bytes. It publishes a complete file with owner-only permissions and refuses to replace an existing file.

4. Save the reported SHA-256, snapshot UTC time, aggregate counts, source deployment version and key identifier in a trusted independent register. Compare the UTC time against the expected recovery point. Investigate missing snapshots or surprising count changes.
5. Transfer **only the encrypted archive** to an independently administered, access-logged vault with retention protection. Download a copy to an empty private staging directory and run the drill using the digest from the independent register. Record the elapsed time, result and operator. Report a missed copy or failed drill immediately. Escrow is complete only after a successful read-back.

## Drill and recover

Use the 64-character lower-case digest from the trusted record. A digest calculated from the downloaded file alone cannot detect rollback to a different valid archive.

```sh
node scripts/backup-drill.mjs drill /private/staging/returned.scbk "$ARCHIVE_SHA256" < /private/keys/escrow.key
```

The drill authenticates the entire archive before decompression. It checks the export structure and known credential field names, document and invoice sequences, invoice arithmetic in pence, QuickBooks references, payment reservation limits and selected provider states. It stages each exported table as inert rows in memory, reads the rows back in order, checks every payload and runs SQLite integrity checks. It emits aggregate counts and writes no plaintext files. A nonzero exit means the rehearsal failed. Check the key, registered receipt, file permissions and source format before trying a separate known-good snapshot.

Only during an authorised incident recovery, use the following command to write a fresh private copy of the exact validated JSON. Quarantine this file as sensitive. The command performs all drill checks again.

```sh
node scripts/backup-drill.mjs recover /private/staging/returned.scbk "$ARCHIVE_SHA256" /private/staging/quarantine.json < /private/keys/escrow.key
```

Use an isolated recovery environment with external submissions, background consumers, cron and inbound traffic disabled. Retain original IDs, sequences and employee privacy markers. Keep unverified employee records restricted. Reconcile changed access and consent, reissue credentials, invalidate previous sessions and re-enrol passkeys. Reconcile bookings, invoices, credits, payment splits and uncertain deliveries with their original companies and providers before enabling any external work. Keep QuickBooks disconnected until reviewed. Follow the [full procedure](../README-deploy.md#back-up) for restoration and the [multi-store checks](recovery-rehearsal.md) before reopening traffic. Dispose of plaintext and temporary key material under the organisation's handling policy.

## Scope and test

The parser deliberately accepts only the exact current compact JSON layout. Review any field or table changes before admitting another format. Compressed input is limited to 32 MiB and JSON to 128 MiB. Allocate additional memory for parsed objects and the isolated SQLite copy. Credential checks catch known structured fields. Free text can still include confidential information. The source and exported data must remain protected throughout.

Run `node --test test/backup-drill.test.mjs` for a synthetic local Worker export covering a staff privacy marker, invoice, payment reservation, uncertain payment and suspended notifications. The test also checks wrong keys, archive tampering, sequence corruption, wrong company, unsafe state, credential leakage and attempted overwrite.
