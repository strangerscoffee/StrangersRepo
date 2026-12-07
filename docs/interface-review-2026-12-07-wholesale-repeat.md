# Wholesale repeat orders after a location removal, 7 December 2026

The review started at `8f7f9eb` with a fictional wholesale buyer. In My account, the buyer made Market the default, removed Riverside and saved the change. My orders kept Riverside and its original address on the historical record. Order again took the buyer through the repeat basket and checkout showed Market at 3 Market Place, NR3 3AA. Riverside was absent from the checkout location picker. The account had one order until the buyer selected Place order. That action sent one three-bag order to Market and the original order kept its Riverside address.

Keep current basket and the close button originally sent the buyer back to the catalogue with focus on the account menu. The repeat dialog now opens over My orders. Keep current basket, the close button and Escape return focus to Order again on the same expanded card. Adding the repeat opens the basket and closes My orders. Dismissing a repeat started from the catalogue leaves the buyer in the catalogue.

The multi-site browser regression covers those dismissal actions and checks the removed-site checkout using touch at 390 × 844 and mouse at 1440 × 980. The main wholesale suite checks dismissal with an existing basket and then adds a repeat after a price change. The catalogue suite checks dismissal from the repeat shortcut.

An independent check loaded an older page of orders and opened a repeat from that page with one bag already in the basket. Keep current basket, the close button, and Keep current basket while Add was waiting for a catalogue response all preserved the loaded page, expanded card, focus on its Order again button, and the one-bag basket. Releasing the held response triggered no history reread or order write. All nine checks passed in Chromium at 393 × 852 and 1440 × 1000 and in WebKit WPE 26.6 at 393 × 852 with synthetic touch. Physical Safari remains untested.

The packaged browser release was `81989401e6548f3f3504`. Typecheck and the asset build passed. All 49 Chromium checks passed across the wholesale, multi-site, catalogue, customer UI and order pagination suites.
