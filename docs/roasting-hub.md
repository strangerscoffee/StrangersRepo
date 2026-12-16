# Roasting Hub

Open **Admin → Roasting Hub** or search for Roasting Hub. On a phone, use **More**. The route is `/admin#roasting`. Only administrators can read or change production records. Opening the hub does not create any records.

## Run a shift

1. In **Stock**, record available unpacked roasted coffee. Exclude held and packed coffee. Add each green lot once with its coffee, supplier, lot code and weight. Use a recount to correct a lot. Set the green charge and expected roasted yield for a batch. Counts and batch settings are shared with Wholesale Insights.
2. Check **Today** for overdue wholesale orders, missing counts, insufficient green coffee and batches awaiting review. The plan uses the London date. Choose a longer horizon in **Roast plan** and opt in to undated work if appropriate. Check the packing schedule and print a plan for the roaster. The Royal Mail collection time appears only when confirmed by the existing setup.
3. Log the actual green and roasted weights against one lot. A batch on hold consumes green coffee immediately. Release it after quality review to credit the roasted weight once. If the existing count is stale or unknown, recount before relying on remaining demand.
4. Look up a batch or lot in **Traceability**. Search covers batch code, lot code, supplier, coffee, operator and notes. Narrow the search if there are more than 100 results. A production batch identifies its green lot. Customer-level traceability would also require recording the batch used during packing.

## What the figures mean

The plan uses unpacked wholesale order lines and their saved weights. It excludes previews, skipped work and finished orders. It does not forecast retail demand or automatically purchase stock. Required roasted weight is demand less usable stock, floored at zero. Full batches are rounded up by expected yield. Green capacity is rounded down per lot before addition. For a 10 kg charge, two 5 kg lots supply zero full single-lot batches.

Changed packed weights invalidate affected counts. A packing record alone cannot prove how much coffee remains unpacked. Count again after a change or on the next London day. A conflict means another edit, a stale count or insufficient stock. Refresh and compare before re-entering an amount. After an interrupted submission, retry the unchanged form with its original request ID.

## Verification

Migration 123 adds the lot, batch, stock revision and event records to D1. The event claim, admin permission, stock checks, writes and audit entry share a transaction. Keep the ledger with Insights stock counts during recovery. Verify the export with the offline backup drill and reconcile physical counts after recovery.

Run `node --test test/roasting*.test.mjs test/backup-drill.test.mjs` with the repository browser setup. Use the disposable fixtures to exercise access, concurrent saves, replay, holds, release, packing changes and printing. See [shift architecture](shift-architecture.md) for the wider rollout checks.
