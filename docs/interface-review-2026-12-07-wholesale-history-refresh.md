# Wholesale buyer history refresh review, 7 December 2026

The review started at `19f6e904` and followed a signed-in wholesale buyer from My orders through Invoices, Load earlier invoices and Refresh invoices. It used local fixtures with separate first and earlier pages. Before the fix, Refresh fetched only the first page, replaced the visible list and dropped invoices that the buyer had loaded.

Refresh now follows the current cursors to the previously loaded page depth and replaces the cards, totals and paging cursor together. A failed earlier-page request leaves the last loaded view available. A successful refresh shows current payment states and removes rows absent from the refreshed pages. If the focused invoice remains in the refreshed view, its disclosure and reading position stay in place. If it disappears, focus returns to the Invoices tab.

The buyer's invoice access is checked before a multi-page refresh becomes visible. An account change or withdrawn access clears the loaded invoices and balance summary. The browser checks cover a second-page failure and successful retry at 320 and 1440 pixels, plus an account switch with a different business's invoice or an empty later page and a permission change after the later page arrives.

In Order history, Refresh orders also discarded previously loaded pages and could move keyboard focus off an order that was still available. Refresh now reads the previously loaded depth and retains the buyer’s place when the card remains in view. If an accepted standing delivery change arrives during the read, the confirmed change stays visible and the buyer can refresh again from the same loaded history.

The five new invoice checks and the Order history refresh regression passed in Chromium against browser assets `55e474a47bd4656c0109`. The local packaged buyer page referenced that release and its wholesale script contained both refresh changes. All 15 invoice API and PDF checks passed. Independent Chromium fixtures also exercised both histories at 320 and 1440 pixels.
