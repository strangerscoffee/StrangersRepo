# Staff Pack by coffee review, 7 December 2026

The review started at `dcddeb3` with packaged assets `992d1f1c3c585fcf7f76`. A staff account with wholesale orders access opened a Preparing delivery from the Orders queue. Chromium used a touch-enabled 390 × 844 phone viewport and a 1440 × 844 desktop viewport. The fixture held the packing write while the staff member opened the delivery address and ticked the first coffee with Space.

- The tick appeared immediately. On the phone, keyboard focus fell from the checkbox to the document body. On both screens, the open Delivery address collapsed.
- In `4091fbb` with packaged assets `7d44a78e2614f3b89a8f`, the checkbox keeps focus and Tab reaches the next coffee while the save is pending. The response keeps that coffee focused, leaves the address open and persists just the first tick.
- When a later checkbox save is refused, focus moves to Reload order and the unchecked state returns. Enter reloads the order and focuses the next unchecked coffee with the address still open. When that recovery request returns a 503, the workspace shows Try again and removes the stale checklist and order dialog.

In the independent packaged review at 390 × 844 and 1440 × 900, four of eight checks exposed focus or address losses on the original package. The reviewer also moved focus to the delivery address summary while a save was pending, moved outside the checklist, and switched active orders. Each response kept the current focus and order. An open address carried forward only within the same order.

Four of six independent checks on the intermediate package exposed focus loss after using Mark all coffees as bagged with Enter. On both screens, the button became disabled and focus left it. In `83c49b7` with packaged assets `3b5248e71f8b98b26f2c`, the optimistic tick moves focus to Mark ready. A refused save moves focus from Mark ready to Reload order.

The independent review passed all 14 checks on the final package. The final package also passed both packing regressions, the slow-save and stage-transition regression, and the shared Staff and Admin desk packing and dispatch check. All 16 staff Orders API and write tests, TypeScript checking and both asset builds passed.

The device checks used Chromium viewports. Physical devices and assistive technology were outside this pass.
