# Admin customer follow-ups review, 7 December 2026

The review started at `3c4aff5` and followed a signed-in administrator from Customers → Follow-ups to a wholesale account while working through overdue invoices. The local fixture used an overdue invoice and standing order for the same account and nine pending wholesale applications.

- Selecting Billing and Ready, opening the account, and using its Follow-ups link restored Billing but reset the status to All statuses on the starting revision. The queue now records both selections in the current history entry and passes them through the account link. The account's Follow-ups link, browser Back, and direct links restore the same filters.
- When the queue had more pending applications than it could list, All pending applications remained visible under Applications and Held. The link now follows the same filters as the Ready applications. It appears under Applications and Ready when there are more applications and is hidden under Billing.

Chromium verified the fixture at 390 × 844 with touch enabled and at 1440 × 980. The phone check used the account's Follow-ups link and the desktop check used browser Back. All three Customers navigation browser checks passed with packaged asset release `564de4ada7a5ee080c5f`. The three follow-ups API checks, typecheck, browser asset build and retail preview build passed. Physical devices remain untested.

An independent Chromium pass against the same packaged assets used 390 × 844 and 1440 × 900 viewports, nine applications, and standing orders in Ready, Held and Upcoming. It verified browser Back and Forward, the account's Follow-ups link, clearing the filters, entering the queue from navigation again, and visibility of All pending applications under matching filters.
