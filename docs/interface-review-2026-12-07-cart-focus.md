# Consumer cart focus review, 7 December 2026

Starting at `bfe8bae`, Chromium followed the Coffee jump from the catalogue, opened Quick view for Ethiopia Rocko Mountain, added the coffee, and used browser Back to return to the earlier history entry within the catalogue. On dismissal, the cart sent focus to the header Cart button at both 390 px and 1440 px. It now returns focus to Rocko’s Quick view button. If the coffee sells out and Quick view disappears, focus moves to its product link.

From the shop, shoppers opened the Roaster’s Tasting Flight and added two packs. A controlled page restore showed the new £36 total for the two packs and kept their quantity. Closing the cart returned focus to Add to cart. A failed stock check returned focus to Try again, and the retry restored the form with quantity two. A sold-out flight moved focus to Browse in-stock coffees. A flight withdrawn from the catalogue moved focus to Shop our current coffees.

Packaged checks used Chromium and WebKit WPE. WPE passed eight cases across phone and desktop viewports. Browser Back from Checkout normally reloaded the catalogue in the local fixture. A separate fixture eligible for the back-forward cache produced a persisted return and exercised cart dismissal. Phone interactions used browser touch emulation. Physical devices and Safari were not tested.

All 61 consumer storefront tests, seven standalone shop tests and 23 retail, package and audit checks passed. Typecheck, the browser asset build and the standalone retail preview build also passed.
