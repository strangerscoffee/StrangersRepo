# Search Admin

Open **Search** in Admin or press **⌘ K** on a Mac or **Ctrl K** on Windows. Start typing a name, reference, amount or task. You do not need to choose a category first.

The opening screen shows four common searches, any pages you’ve pinned, the five hubs and Settings. Select **All pages** to browse everything. Choose **Actions** or type `>` to find tasks such as adding a shift or changing the theme.

## Find records

| Try typing | What it finds |
| --- | --- |
| `Juniper £348 15 Dec` | Invoices and live QuickBooks receipts matching the name, exact total and most recent 15 December. The footer shows which year was used. |
| `overdue invoices for Juniper over £100` | Overdue invoices above £100 for that name. |
| `payments for Juniper in November 2025` | Receipts for the month. Use `in 2025` for the whole year. |
| `unapplied receipts last week` | Receipts recorded with an unapplied balance in QuickBooks. Check the account before using credit. |
| `orders to pack today` | New and preparing orders placed today. |
| `orders for Juniper £25–£100` | Orders totalling £25 through £100 inclusive. |
| `invoice 10483` or `payment 63811` | Reference lookup. Use `payment Juniper #63811` to check both the name and the reference. |
| `tracking` followed by a parcel number | The associated wholesale order. |
| `who’s working at the café tomorrow?` | Assigned shifts at the café. |
| `open shifts next week` | Unassigned shifts in next week’s rota. |
| `shifts Rowan this month` | Rowan’s shifts in the current planner. Open a result to see the week. |
| `rota 14 Dec 2026` | The corresponding week in Admin’s rota planner. |
| `coffee:hazelnut bom` | Coffees with both clues in the catalogue, including tasting notes. |
| `batches on hold Brazil` or `lots in stock` | Matching roast batches or green lots. |

## Narrow the list

Select **Filters** (the sliders on phones) or press **Alt F** on desktop. Choose where to search and combine a site, status, date range or totals as appropriate. Choose **Apply filters** to update results. **Cancel** discards edits. You can remove one filter at a time above the results or select **Reset** to retain just the search text. The **Quick lookup** buttons in Filters work with a number you’ve already entered.

- **Dates** include both endpoints in UK time. They refer to order placement, invoice issue, receipt transaction, shift day or roast date. A complete date on its own in general search opens the rota. Use Money or Orders for transactions on that day. Shift searches without dates use the current Monday to Sunday.
- **Totals** compare full amounts in pounds, including pence. The minimum and maximum are inclusive. Typing `over £50` starts at £50.01. Typing `at least £50` includes £50.00. Search never treats an unlabelled reference as a price.
- **Site** restricts matches to records with a known matching site. Choose **All sites** for customer and transaction searches.

## Open and follow a result

Use the arrow keys and Enter, or select a result to see details and why it matched. On desktop, hovering previews a result without opening it. Escape returns from a phone preview or closes Filters before closing Search.

From a customer preview, choose **Find orders** or **Find payments & invoices**. From a staff profile result, choose this week or next week to see shifts. These are searches by name. Confirm the record in the destination before taking action. Search never links customers, changes payment allocations or publishes shifts.

## Coverage and privacy

Search shows up to eight matches from each record source. **Show more** expands just that source to 30. For complete queues, totals or reconciliation, use the relevant register. Shop results cover recent orders in the synced directory. Paste a full SC reference to look up older or guest purchases in Shop orders. A retry button means a source could not respond and matches may be missing.

Only page suggestions allow for spelling mistakes. Search never guesses which customer or financial record you meant. Shift results use current assignments, omit private staff notes and flag draft weeks or changes after publication.

Record searches use an authenticated POST request. Page and action lookups run locally. Admin keeps return navigation in memory for this tab and does not save query history to browser storage. **Hide figures** blocks amount searches, removes totals from previews, hides customer-directory and Roastery results and clears remembered searches containing amounts.
