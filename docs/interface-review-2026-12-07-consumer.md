# Consumer coffee finder review, 7 December 2026

The review started at `c99b0f4`. Chromium followed About → Find my coffee through desktop navigation at 1440 × 900 and the mobile menu at 393 × 760. All catalogue changes and cart actions used local browser fixtures.

- Choosing Decaf before any flavour, going back to Brew and continuing reset caffeine to Regular on both viewports. The finder now keeps each valid answer when it changes. Find my match stays disabled until the flavour and caffeine questions are answered.
- While a restored page was waiting on its stock refresh, activating Add on the £15 Decaf match immediately wrote that variant to the cart. This happened before both the £18 price change and the sold-out response. Add now opens the existing cancellable stock check when availability is unknown. The refreshed match displays the new price or the no-match state. Adding at the new price requires another activation.
- A refresh that completes while the result is still open updates the match and keeps focus on the same control when it survives. If the focused result control disappears, focus moves to Change answers. The phone recheck also covered switching from Cafetière to Espresso with Half caff already chosen, and pressing Escape while stock was loading. Escape restored focus to Menu and the late response left the drawer closed.

Automated tests cover the answer sequence at both widths, stale Add on changed price and sold-out responses, focus on a repriced result after a background refresh, and stock retry cancellation. The shopper can open Coffee details with the suggested grind selected on the product page.

The exported branded storefront passed the retry, caffeine and product-details checks in Chromium and WebKit WPE at both widths. In these runs, browser Back from a product reopened the storefront page with the drawer closed. Chromium ran with its back-forward cache disabled. The Browser Back follow-up below covers restoration when a browser loads a new document.

The consumer storefront and standalone preview suites passed all 54 browser tests. The retail, packaging and editor model suites passed all 37 tests. Typecheck, the browser asset build, the standalone retail preview build and the 125-file branded export also passed.

## Browser Back follow-up

Starting at `fe5e3dd`, Browser Back from Coffee details reopened About with the finder closed when the browser loaded a new document. Returning through Chromium’s back-forward cache kept the original drawer in memory. The finder now records the answers and selected product on the originating history entry when opening product details in the same tab. Browser Back consumes that state, checks current stock, and restores focus to that product’s link or to Change answers when the product has dropped out of the match.

Chromium tests at 393 × 760 and 1440 × 900 exercised two consecutive returns, a failed stock check followed by retry, current prices, the suggested grind, focus after dismissal, and closed state after a reload or a manual revisit. A separate Chromium check at 393 × 852 confirmed a genuine cached return after an alternative coffee was withdrawn. The revised match omitted the coffee, focus moved to Change answers, and Escape returned focus to Menu.

The exported branded storefront returned to the match with current stock and product-link focus at both widths in Chromium and WebKit WPE. The Chromium export checks exercised both a fresh document and a cached return. A desktop Ctrl+click opened the product in a new tab and left the originating entry unmarked.

An injected server-rendered stock snapshot exposed a second return case. After the live check failed, dismissing and reopening the finder accepted that old snapshot. A fresh check now discards the document snapshot, so reopening after a failure checks availability again and offers retry if that check also fails.
