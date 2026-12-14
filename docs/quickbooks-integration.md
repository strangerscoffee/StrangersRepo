# QuickBooks Online integration

Updated 10 December 2026. **Admin → Settings → QuickBooks → Manage QuickBooks** supports separate UK/GBP Sandbox and Live connections, reviewed invoice exports, durable retry/recovery, payment observations and an explicit environment switch. It exports **issued wholesale invoices**, preserving their numbers, dates, terms and financial snapshots. Orders and baskets are not accounting records.

The default is **Sandbox**. Live invoice exports require Production credentials, a confirmed company and mappings, real Sandbox export and payment evidence, and Admin approval. Applying an existing receipt from Payment Hub has a separate approval. Complete the real UK Intuit Sandbox checks below for each approval.

## Configure the app

1. Create a QuickBooks Online app and UK/GBP sandbox in the [Intuit developer portal](https://developer.intuit.com/app/developer/homepage). Use Development credentials for Sandbox. Obtain Production access/credentials through Intuit’s current app requirements for Live; confirm the company subscription, app tier and any fees.
2. Register this **same exact HTTPS callback** in the app’s Development and Production settings:

   ```text
   https://admin.staffstrangerscoffee.com/api/admin/wholesale/quickbooks/callback
   ```

3. Complete one-time hosting setup: the owner adds **`QUICKBOOKS_TOKEN_KEY`** as a Cloudflare Worker secret. Generate an independent base64-encoded 32-byte key in a trusted terminal with `openssl rand -base64 32`, store it directly in Cloudflare, and keep a secure recovery copy. Do not reuse the app secret, a password or a session key. Keep this key outside D1, backups and the Admin form; existing configured keys must be retained.

   In **Admin → Settings → QuickBooks → Manage QuickBooks → App credentials and setup**, choose the Sandbox or Live connection and save its Intuit **client ID**, **client secret**, and optional **webhook verifier token**. Sandbox uses Development keys; Live uses Production keys. The window provides copyable redirect/webhook addresses. On the deployed Admin hostname the callback is derived automatically, so `QUICKBOOKS_REDIRECT_URI` is optional unless a hosting override is already used.

   Saved secrets are encrypted in D1 with environment/purpose-specific AES-GCM and never returned to the browser, audit logs or JSON backups. Blank secret fields retain current values. Disabling notifications explicitly also overrides an existing hosting verifier token; scheduled reconciliation remains available. Credential changes require the company to be disconnected first, invalidate that environment’s unfinished sign-ins and require a fresh Live review. Saving settings never activates Live or grants consent.

   Existing hosting variables remain supported as fallbacks: `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_PRODUCTION_CLIENT_ID`, `QUICKBOOKS_PRODUCTION_CLIENT_SECRET`, `QUICKBOOKS_SANDBOX_WEBHOOK_TOKEN`, `QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN`, and the optional `QUICKBOOKS_REDIRECT_URI`. Admin-saved fields override their hosting equivalents. **Remove saved app settings** removes these overrides and falls back to hosting settings, with explicit review and the same disconnect/version protections. Never paste credentials into chat or commit them.

4. In the Intuit developer portal, keep **Invoice** and **Payment** notifications for both environments. Under **Production**, also subscribe to **Customer**, **SalesReceipt**, **CreditMemo** and **RefundReceipt**. Include supported create, update, delete, void and customer merge events. Save the subscriptions against the matching environment and verifier token.

   ```text
   Development: https://admin.staffstrangerscoffee.com/api/quickbooks/webhook/sandbox
   Production:  https://admin.staffstrangerscoffee.com/api/quickbooks/webhook/production
   ```

   Both current CloudEvents arrays and legacy `eventNotifications` are accepted. Register the app’s actual notification format and verify deliveries in its console. Raw-body HMAC-SHA256 verification is mandatory; these service callbacks do not use employee/customer sessions.

5. In the Admin QuickBooks window, connect **Sandbox**, complete Intuit consent, check the returned company ID/name/GB/GBP and confirm its VAT registration. The entered VAT number is an admin attestation, not an Intuit registration validation. It must match the supplier registration on exported invoices.
6. In QuickBooks, enable custom transaction numbers and service dates. Use existing active Service/NonInventory sales items with active Income/OtherIncome accounts. This adapter neither creates customers nor adjusts inventory.

All provider roots are fixed in server code: Intuit OAuth, `sandbox-quickbooks.api.intuit.com` and `quickbooks.api.intuit.com`. The loopback `QUICKBOOKS_TEST_ORIGIN` override is ignored on deployed hosts; never configure it in production. No SDK, new queue binding or external tracker is required.

## Test Sandbox, then switch to Live

1. Complete Strangers invoice settings: legal supplier/address, VAT registration, price basis, rates, invoice numbering and payment instructions. Issue a local invoice from an approved customer’s saved order. Check the local PDF before exporting.
2. Open that issued invoice → **Open QuickBooks**. Explicitly map the approved business to an existing QuickBooks Customer, coffee/delivery items and each saved VAT rate/treatment. Optional QuickBooks terms must match net periods; without a term link the saved due date and terms text are still exported. Zero-rated and exempt are different treatments; compound VAT is blocked.
3. Choose **Save and preview**. Check company, number, billing/shipping address, invoice and supply dates, terms/due date, descriptions, quantities and exact net/VAT/gross totals. The preview itself is side-effect free. Tick the export review and choose **Send to Sandbox**. Sending never emails the invoice or creates a payment.
4. Compare the **actual Intuit invoice and API response** with the issued invoice. Test the price bases, zero/exempt/standard treatments, mixed rates, delivery charges, fractional VAT rounding, pack/grind descriptions, explicit/custom due dates, historical locations and supply dates that the business uses. Intuit document numbers must fit 21 characters; long numbers block instead of being truncated. Reconcile any discrepancy before proceeding.
5. Record a **partial payment in the QuickBooks sandbox**, then use the linked export’s refresh icon. Check the exact remaining amount. Record full settlement and refresh again. Verify a signed notification and scheduled catch-up too. Sandbox balances never change customer-facing invoice payment status.
6. Open **Set up Live** → **Open Live connection and mappings**. Connect and confirm the real company using Production credentials. Review mappings against its own IDs, even when numbers happen to match Sandbox. Preparing Live mappings leaves Sandbox active.
7. Complete **Live readiness**. The server requires a reviewed UK/GBP Live company, supplier VAT match, financial mappings and successful Sandbox-created/reconciled invoice plus partial/full payment evidence for that VAT registration. Review the actual test results, rounding, app requirements and fees. Approval alone does not switch modes.
8. Select **Live**, review the destination and choose **Use Live**. Review/export **one real issued invoice** first, compare it in QuickBooks and check customer visibility. Invoice exports remain explicit admin actions. Every Live invoice’s price basis, line kind, VAT percentage and zero/exempt treatment must have a corresponding successful Sandbox profile; untested profiles are blocked.

The switch controls **new exports**. Existing exports retain their environment/company forever. Existing Live payment updates continue when Sandbox is active. Mapping, company, supplier VAT or relevant financial setup changes invalidate the Live approval; an active export prevents switching mid-send. Approval also becomes invalid if the approving admin is offboarded.

## Export and payment behaviour

- Validation/queueing and processing use separate Worker invocations to stay within hosting budgets. The browser starts processing after the durable acknowledgement; scheduled recovery handles a missing follow-up. Before any Accounting API create, D1 stores a unique operation with company/environment, immutable payload, source/content hashes, original invoice, mapping revision and a stable request ID. Retries reuse the same body/request ID. A lost response is recovered by checking invoice number **and full identity**, including the original request marker, rather than issuing another invoice.
- Existing manual invoices require an explicit **Link existing invoice** review and exact financial match. This does not count as successful Sandbox create evidence. Conflicting or deleted remote records enter review; the app never automatically recreates a deleted invoice, renumbers it, edits it to match, or transfers its link to another company.
- When another customer’s QuickBooks invoice already uses the website invoice number, the export is held. Compare the website invoice with the QuickBooks record. For an eligible unpaid Live invoice that has never been sent, **Use next available number** shows the proposed number for confirmation. The corrected website invoice and export use that number and state which invoice they replace. **Review and retry original export** checks the original number again after a conflict has been resolved in QuickBooks.
- Address verification compares the billing and delivery details on the issued invoice with the linked QuickBooks invoice. It recognises structured fields and free-form lines, including a UK postcode moved into an address line. Review identifies the billing or delivery address or postcode that differs. Existing address warnings are queued for a fresh read after the upgrade. Customer imports and new invoices remove doubled commas before saving. Customer links select the QuickBooks customer for exports. Customer profiles are maintained separately in each system. [Intuit invoice address fields](https://developer.intuit.com/docs/api/accounting/invoice).
- **Export history** pages all saved operations in the selected environment, including previous companies. Paused/review operations can be reviewed and retried only against their original company. Automatic retries are bounded and honour provider throttling; repeated failures require admin review.
- Live-linked invoices display the verified QuickBooks balance and due date. A positive invoice total with zero remaining balance shows **Paid**, and an invoice originally issued at zero shows **No payment due**. An unverifiable balance shows **Balance unconfirmed** and is excluded from outstanding totals. Admin checks unconfirmed balances when the invoice opens and can refresh the balance from the invoice. Customer APIs expose only that business’s invoices, with the verified balance and checked time. Export IDs, provider diagnostics, internal payment references and Sandbox observations remain private.
- A Live export holds for review if a new or updated website payment has not been confirmed. Local payment edits are locked while a Live create is in flight or its outcome is uncertain. After linking, record or correct payments in QuickBooks. Use the reviewed Hub flow below to apply an existing receipt when enabled. Admin can review differences in the issued details or a conflicting local paid flag alongside the verified balance. The issued PDF keeps its original invoice details. A confirmed invoice void shows as **Voided** in Admin and customer invoices, with a voided PDF and zero due. A confirmed payment void shows **Payment voided** alongside the latest invoice balance. QuickBooks can remove the payment links on void, so older reversals can be attributed only when a payment link is available.
- Signed notifications are deduplicated and durably queued before acknowledgement. Workers read authoritative Invoice/Payment records; notifications themselves do not prove payment. A five-minute scheduled job processes bounded export/event work, polls Invoice CDC with overlap, and sweeps owned links after gaps and daily. Overdue CDC recovery receives priority at least every 15 minutes of scheduled opportunities so an event backlog cannot starve it. Refresh controls can request catch-up without changing environment. Out-of-order reads cannot overwrite newer revisions.
- Exports are explicit admin actions unless **Automatic invoicing** is switched on (below). Creating payments, collecting bank or card payments, issuing refunds or credit notes and deleting accounting records are handled outside the export workflow. Deleting a source order leaves issued invoices and accounting links intact. Payment synchronisation preserves the issued financial snapshot. PDFs of confirmed voided invoices retain the original amounts and show the current void status and zero due.

## Payment Hub

Open **Admin → Work → Payment Hub** on desktop or **Admin → More → Payment Hub** on a phone. **Today** shows posting and payment reviews, overdue balances and orders ready to invoice. **Invoices** keeps the issued register, batches, PDFs and reminder preview. Check QuickBooks posting and email delivery separately. **Payments** shows accounting receipts for the selected company. **Reconciliation** brings together ageing, sync coverage and scoped exports. The billing month sets the CSV date ranges. The filter narrows both CSV exports and the receipt review queue. **Save invoice snapshot** records invoice figures, unbilled dispatch counts and review notes. Use **Receipt sync coverage** and **Export receipts for month** for receipt evidence. Saved invoice links still open the same invoice. Use **Settings → QuickBooks** for connections and mappings.

### Check receipts and reserve early payments

- In **Payments → Receipt sync**, verify the company and environment, coverage dates and last successful sync. **Check for receipts** requests another bounded check. The initial scan includes older receipts and resumes across scheduled runs. After that, signed notices and overlapping scheduled checks find new or corrected receipts. Coverage advances after QuickBooks records have been read back. During a gap or outage, the last saved evidence remains visible and stale or unclear amounts enter **In review**. Use **Export receipts** to download the current company and filter selection.
- Open a receipt and check its customer, payment reference, currency and amount. **Reserve for order** uses the verified accounting customer and exact order reference or ID. The hold is capped by the confirmed unapplied amount and eligible order value. Verified excess stays available to the business. If customer ownership is unclear, use **Review match**. Choose **Confirm customer match** for Live or **Review Sandbox mappings** for Sandbox. Use **Check QuickBooks** to reread a receipt whose payment evidence needs review. Cash receipts, credit applications and reversals retain separate labels.
- A reserve is a local hold for one order. The invoice remains unsettled until QuickBooks confirms the allocation and remaining balance. A partial application leaves the rest due. **Paid** appears when QuickBooks confirms a previously positive invoice has zero remaining balance. A confirmed void or correction can release or reduce a reservation. If the original payment was applied by the bookkeeper in QuickBooks, open the reservation and choose **Check QuickBooks** to confirm the result in the Hub.
- The Hub holds collection reminders when the invoice covers a reserved order or a linked payment change or application still needs confirmation. Review the receipt and invoice, use **Check QuickBooks** where offered, and prepare a fresh reminder once the hold clears and an overdue balance is confirmed.

Exact-reference automatic reservation starts off. After agreeing the approval process and VAT treatment, open **Payments → Receipt controls → Review receipt controls**. Select **Automatically reserve receipts with a verified customer and exact order reference**, confirm the company and choose **Save receipt controls**. Clear the same setting and save to pause new automatic reservations. Manual reservations remain available to Admin for verified receipts.

### Pilot application in the UK Sandbox, then approve Live

1. Sandbox application starts off. With the reviewed UK/GBP Intuit Sandbox selected, open **Payments → Receipt controls → Review receipt controls**. Select **Allow reviewed applications in the UK Sandbox pilot**, confirm the company and choose **Save receipt controls**. Use an existing Sandbox receipt with unapplied funds, a verified customer and a reserved order covered by a linked Sandbox invoice.
2. In **Payment Hub → Payments**, open the reservation and choose **Apply payment**. Review the original receipt, invoice and proposed amount. Confirm in Intuit and the Hub that the original payment identity and prior links were preserved, the unapplied amount fell by the intended amount, and the invoice balance changed correctly. Exercise partial and excess payments, a reversal and recovery after an interrupted response. The approval gate uses a confirmed application against the real Intuit Sandbox endpoint.
3. Complete the existing Live invoice readiness review and select Live. In **Payment Hub → Payments → Receipt controls**, choose **Review Live approval**, verify the company and recorded Sandbox evidence, then confirm. Start with one reviewed receipt and inspect the result in QuickBooks. Approval is specific to the reviewed connection and current Live setup.
4. If an application stays unconfirmed, use **Check QuickBooks** on that reservation. It reads the original Payment and linked invoice to establish the outcome. Wait for the check before making another accounting change. **Pause Live application** stops new applications for the company and leaves receipt sync and recovery available. Use **Review Live approval** to resume once the company and evidence have been reviewed again.

Hosting can still provide optional company defaults through `QUICKBOOKS_AUTO_RESERVE_COMPANY` (the selected `environment:realmId`) and `QUICKBOOKS_PAYMENT_APPLICATION_SANDBOX_REALM` (the Sandbox company ID). A company setting saved in Payment Hub takes precedence, including a saved pause. Review the receipt controls again after reconnecting a company.

## Automatic wholesale customer history

In **Payment Hub → Reconciliation → QuickBooks activity → Live customer history**, turn on **Automatic history** once. An existing preview supplies the start date and its saved documents. Otherwise choose a start date. The Worker checks invoices, sales receipts, credit notes and refunds through today. It works in batches on the five-minute schedule while the sheet is closed, checks again daily, and keeps the last complete snapshot available during a retry. These are read-only checks against the connected UK company.

The open sheet refreshes from saved progress every 30 seconds. It shows the current stage, the last progress time and any scheduled retry. The Worker retries incomplete pages from their saved position. If the customer directory changes, it can reread the directory and retain staged sales. If a sale changes during an automatic capture, the Worker checks which transactions changed and rereads those documents. It keeps the original date range and creation cutoff. When it cannot verify a complete set of changes, it starts a fresh capture and continues serving the last completed snapshot. A missing scheduled check is flagged after 15 minutes.

A confirmed QuickBooks customer ID identifies the business. For other customers, the system looks for a unique whole business or trading name, or a unique verified email address. A portal customer editing their own email cannot use it to claim financial history. The first successful automatic match saves the customer ID for subsequent checks. Shared inboxes, conflicting details and ambiguous branches stay private and are checked again on future runs.

The system checks its export ledger, invoices already recorded as raised elsewhere, and the business, invoice number, date, net and gross of site invoices. A QuickBooks sale entered by hand can therefore be included or recognised as already recorded. Uploaded sales reports are checked by business, document type, reference, date and the sum of their lines. A report overlap is recorded on the single accounting transaction. File-based operational reports and accounting totals remain separate.

**Published history** shows the total checked and three outcomes. **Matched to a business**, **Already recorded** and **Withheld** add up to the total. The uploaded-report figure counts supporting evidence for matched documents. Open **Withheld** to see the reason, document count and verified net amount for each business. Credits and refunds appear as negative amounts. Unresolved owners appear under their QuickBooks customer ID. Documents with an unknown amount have a separate count. Once two automatic publications can be compared, Live customer history shows how many previously withheld documents have been released. **Check matched transactions** shows the evidence for each business link. Each page verifies the current company, snapshot and owner when opened.

When QuickBooks provides a retry time during throttling or an outage, the scheduled history reader waits until that time and its own backoff have both elapsed. During a temporary database capacity error, the sheet keeps its last verified information and offers a retry. Workers Logs records D1 capacity errors with the route and the same reference used in Admin Activity.

**Include in wholesale Insights** and **Show in wholesale customer accounts** start off. Each is an independent visibility choice. Automatic refreshes retain these choices on the same Live connection. A changed QuickBooks mapping triggers a new ownership check on the next scheduled run. Turning off automatic history stops scheduled checks and retains the last complete snapshot.

### History checks

Open **Review history checks** in Live customer history for change-feed coverage, historical customer IDs and the last completed month. Opening the checks reads the latest saved results. Checks run at 2, 17, 32 and 47 minutes past each hour, in separate Worker invocations from the existing CRM and Insights schedule. The existing QuickBooks queue distributes the verification jobs. Installations without that queue advance one saved step per invocation. Each job keeps its place between checks. With Automatic history enabled, the Worker reads signed change notifications and independently checks each supported record type for missed changes. A long gap or a truncated response schedules a complete inventory. Payments prompt checks on linked invoice balances and are excluded from sales.

For each of the six record types, the change-feed view shows when Strangers last received a signed notification, how far a successful QuickBooks check covered and the age of any outstanding changes. A quiet record type can have current catch-up coverage. The timestamps are specific to the connected company. The view flags catch-up coverage or pending changes older than 36 hours and shows when a failed check is due to retry.

A read-only historical link allows one wholesale business to have several verified QuickBooks customer IDs. Each ID has a single owner within its connection. An admin can inspect or withdraw a link. Automatic links require independent evidence from invoices or a confirmed QuickBooks merge. Shared billing details alone cannot establish a historical link. The customer used to issue new invoices is managed in Mappings.

New automatic historical links require a complete calendar month of consistent daily comparisons, current change-feed coverage and a verified closed-month sales and receivables comparison. The checks continue in the background if evidence is missing. A confirmed move, deletion or void withholds the affected sale from its former owner while the next capture catches up. Customers and Insights retain their saved visibility settings.

Month-end checks compare closing GBP sales and receivables using the same dates and accounting basis. They show the amount explained by exclusions, remaining differences, and when a comparison lacks dated evidence. The system uses the dated open items and captured invoice or credit values to check receivables. If it can establish only that the QuickBooks summaries agree, it shows their agreement and marks the local comparison incomplete. A remaining customer difference schedules a targeted read. The reports and their differences are visible to administrators. Source selection for immediate notifications is managed in Intuit. Scheduled checks also operate between webhook deliveries. [Intuit change data capture](https://developer.intuit.com/app/developer/qbo/docs/learn/explore-the-quickbooks-online-api/change-data-capture) · [Intuit Reports API](https://static.developer.intuit.com/output_html/qbo/docs/workflows/run-reports.html)

A backdated correction reopens the affected closed month for comparison. A move across month-end can affect both periods. The history checks keep the date and figures from the previous check visible while the Worker verifies the correction. Affected periods take priority. Previously unchecked months within the history period are added at up to one per hour.

## Privacy and connection safeguards

All management/export routes require a current admin under existing session, identity, Origin and write-limit guards. No accounting action reads employee hours, payroll, private contacts or onboarding information. The Accounting OAuth scope is used through fixed provider paths for accounting reads, invoice operations and reviewed applications of existing Payments.

OAuth state is hashed, single-use, ten-minute, and tied to the initiating admin/session/connection version/**environment**. Environment comes from that saved state on callback. Tokens remain server-side, encrypted with AES-GCM binding environment, realm and connection generation. Migration preserves legacy Sandbox ciphertext with its original authenticated context; legacy format is never accepted for Live. Refresh leases/token versions protect rotation and disconnect races. Disconnect clears local credentials first and attempts Intuit revocation; failure is shown safely.

Provider bodies are size/time bounded, redirects refused and errors redacted. Paged reference DTOs omit provider addresses, notes and emails. Mapping/export reads cache repeated references and have a 45-distinct-read budget; each queued operation rechecks its source, references, approval, original company and currently active admin before writing. Browser polling stops after a short interval or leaving its window. No token or accounting draft is put into browser storage.

Admin’s Accounting activity lists hand-matched invoices whose QuickBooks customer changed or could not be verified. The order stays recorded as invoiced and its balance stays private. Existing matches can recover automatically when a confirmed company link, document number, transaction date and amount agree. New matches retain the reviewed QuickBooks customer ID. Checking payment updates reads the current balance again.

During a Worker upgrade, a check from the previous version schedules fresh ownership verification. A newer invoice revision with unverified ownership puts the balance into review until an ownership-checked read catches up. Disconnecting or replacing the company also retires its cached balances.

## Storage and recovery

Migration **17** adds the encrypted `quickbooks_app_settings` table, with a separate versioned record for each environment. App credentials and verifier tokens are omitted entirely from JSON backups; after a JSON restore, re-enter them through Admin or retain the existing hosting fallback. The encryption key stays in Cloudflare.

Migration **16** is additive to shipped migration 15. It moves the existing connection/mappings into the Sandbox namespace, retires old token/nonces and creates scoped connections/mappings, environment settings, durable exports, payment observations, minimal event queue, Sandbox evidence and reconciliation checkpoints. It leaves issued invoices and invoice numbering unchanged. `quickbooks_installation.namespace` remains the stable request-ID namespace.

JSON backups preserve historical customer links and withdrawals with their original company and connection generation. Restore them only after independently verifying the original connection and owners. Derived change-feed and reporting evidence is rebuilt from QuickBooks.

JSON backups preserve company metadata, original request bodies/hashes/IDs, links, observations, verification evidence and checkpoints. Credentials, OAuth nonces, leases and Live approval stay out of the export. Restore `quickbooks.exportSequence` as the `quickbooks_exports` high-water mark, at least as high as the largest restored export ID. For older JSON, recover the original counter from a private D1 copy if available. Settings default to Sandbox and unlinked operations go into review. There is no automatic restore endpoint. A manual JSON restore must reconnect companies and reapprove Live before any export processing.

Migrations **101** and **102** add the receipt projection, sync checkpoints, reservations, application records and approval audit. JSON backups retain the reservation and application evidence, including provider and original request. An in-flight application is saved as uncertain. After restoring and reconnecting the original company, let **Receipt sync** rebuild coverage and use **Check QuickBooks** to review uncertain applications before approving new ones.

A **raw D1 export or point-in-time restore may contain credentials and active work**. Bring the restored database up to the current schema, then disconnect both modes and pause pending operations before serving it.

```sql
UPDATE quickbooks_connection
SET status='disconnected', token_data=NULL, generation=lower(hex(randomblob(16))),
    version=version+1, lease_owner=NULL, lease_until=0;
DELETE FROM quickbooks_oauth_states;
UPDATE quickbooks_connections
SET status='disconnected', token_data=NULL, generation=lower(hex(randomblob(16))),
    version=version+1, lease_owner=NULL, lease_until=0;
DELETE FROM quickbooks_auth_states;
UPDATE quickbooks_app_settings
SET data=NULL, generation=lower(hex(randomblob(16))), version=version+1;
UPDATE quickbooks_settings
SET active_environment='sandbox', live_approval=NULL, version=version+1;
UPDATE quickbooks_exports
SET state='review', lease_owner=NULL, lease_until=0, retry_at=0, version=version+1,
    last_error='Restored database: reconnect the original company and review before retrying.'
WHERE state<>'linked';
UPDATE quickbooks_events SET state='queued', lease_owner=NULL, lease_until=0;
UPDATE quickbooks_reconciliation SET lease_owner=NULL, lease_until=0;
UPDATE qb_payment_sync SET lease_owner=NULL, lease_until=0, next_at=0, retry_at=0;
UPDATE qb_payment_applications
SET status='uncertain', reason='Restored database: check the original Payment and invoice.'
WHERE status='sending';
```

Preserve the installation namespace, original ledger payloads/request IDs/company IDs, remote links, invoice snapshots and both invoice/export sequences. Do not copy a Sandbox link into Live. Reconcile each uncertain operation against its original company; recreating the ledger loses duplicate protection. Keep encryption keys outside database backups; revoke old Intuit grants after an incident and reconnect normally. Intentionally rotating the key requires disconnect/reconsent. Removing app credentials disables provider access without dropping invoice history.

## Implementation and verification

`preview.ts` validates the issued snapshot and returns a non-transmitting review candidate (`canTransmit:false`). `payload.ts` builds the international VAT payload and compares complete remote identity. `connection.ts`/`crypto.ts` handle scoped OAuth and bounded transport. `ledger.ts` handles durable create/recovery, `settings.ts` Live gates, `observations.ts` balances, and `webhooks.ts`/`jobs.ts` notification and CDC recovery. `runtimeSchema.ts` defines migration 16. `appSettings.ts` owns write-only encrypted app configuration and migration 17. `paymentReceipts.ts` and `paymentReceiptSync.ts` project verified Payments and track coverage. `paymentReservations.ts` and `paymentApplications.ts` guard reservations and reviewed application to linked invoices. Native Admin sheets and customer invoice UI use existing site themes/accessibility patterns.

```sh
npm run quickbooks:preview       # deterministic offline example, no network
npm run test:quickbooks          # pure adapter and loopback API/security cases
npm test                        # complete typecheck and API/PDF suite
npm run test:e2e                # complete browser suite, phone/iPad/desktop light/dark
```

The loopback fixture deliberately collides Sandbox/Live IDs and exercises lost responses, throttling, mismatches, partial/full balances, stale reads, signed/replayed notifications and missed-event recovery. Use the real UK Intuit Sandbox to verify VAT acceptance, the connected company and confirmed payment applications.

## Primary references

- [OAuth](https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0) and [Production app credentials](https://developer.intuit.com/app/developer/qbo/docs/get-started/get-client-id-and-client-secret).
- [Invoice API](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/most-commonly-used/invoice): international inclusive/exclusive VAT, tax detail, service dates, customers and items. Inclusive exports use net line amounts plus `TaxInclusiveAmt`; actual UK rounding requires real Sandbox review.
- [IDs and request IDs](https://static.developer.intuit.com/output_html/qbo/docs/learn/learn-basic-field-definitions.html): preserve `DocNumber` within 21 characters and reuse the same ≤50-character request ID/body after uncertainty.
- [Webhook configuration](https://static.developer.intuit.com/output_html/qbo/docs/develop/webhooks/configure-webhooks.html) and [reliability/ordering](https://static.developer.intuit.com/output_html/qbo/docs/develop/webhooks/best-practices.html): raw-body signature, environment verifier keys, replay handling and CDC recovery.
- [Partner programme](https://static.developer.intuit.com/output_html/qbo/docs/get-started/partner-faq.html) and [API limits](https://static.developer.intuit.com/output_html/qbo/docs/learn/limits-and-throttles.html): review the actual app’s access, fees and limits before the Live pilot.

Hosting limits: validation and processing have separate D1 budgets; batched work stays bounded. See [Cloudflare D1 invocation limits](https://developers.cloudflare.com/d1/platform/limits/) and [Worker subrequest limits](https://developers.cloudflare.com/workers/platform/limits/).

## Automatic invoicing (23 November 2026)

**Admin → Settings → Invoicing → Automatic invoicing** has three switches, each needing the one before:

1. **Invoice orders when they're dispatched.** Each customer order marked Dispatched after this is switched on is issued an invoice (today's date, supply date the dispatch day, the order's delivery charge, default VAT rates). Orders with matching payment terms on a tab are invoiced together when it is cleared. Tabs with different terms wait for an admin to invoice the orders individually. Customers set to "Hide prices" (Strangers' own shops) are not invoiced.
2. **Send them to QuickBooks.** Before export, the business is linked to a QuickBooks customer (its QuickBooks name from the import, else the business name; created if none exists) and each coffee and bag size to its own sales item (an item with the name used in the imported QuickBooks sales history, or "<coffee> 1kg"/"<coffee> 250g"; created if none exists, with the general coffee item's type and income account and a SKU such as `SC1004-1KG`). VAT codes, the general coffee and delivery items and payment terms are still chosen once in Mappings. The invoice is then exported exactly like a reviewed manual export, in the name of the admin who switched sending on. Live still needs the readiness review and Sandbox-tested VAT profiles; anything blocked is held with the reason.
3. **QuickBooks emails each invoice** to the current accounts email (else the current order email) once it is linked. In Sandbox, the email goes to the current supplier email in Invoice settings. The saved payment instructions appear in the customer memo on new QuickBooks invoices.

Invoice issuance, QuickBooks setup, export and email advance through separate jobs. With the QuickBooks queue configured, each stage wakes the next. The five-minute schedule also advances ready work after a missed wake-up or when the queue is unavailable.

Held items show their reason under "Waiting or needs attention" with **Try again** and **Do by hand**. Terms "To be agreed" and "Custom" have no due date, so their invoices are held before creating any QuickBooks records. **Do by hand** stops automatic processing. To resume a saved export manually, review and retry it from **Export history** in its original environment. Emailing stays a separate manual step for that retry.

Held automatic invoices with a verified number conflict can recheck the original number on their schedule. **Try again** requests the check now. **Use next available number** opens the same confirmation available from Export history for an eligible Live invoice.

For an unconfirmed email attempt, **Try again** checks QuickBooks for confirmation of the original recipient. Check the invoice's email history in QuickBooks before sending an unconfirmed email by hand.
