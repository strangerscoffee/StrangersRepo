# Design notes

Design conventions for Strangers Admin, Payment Hub and Staff workspaces. Use the shared styles for new controls and panels in the Kitchen Diary, Rota, Staff Wholesale and staff sign-in.

## Shared workspace controls

Use the roles and tokens in [workspace-theme.css](../public/shared/workspace-theme.css). The same light and dark surfaces, muted labels, accent and selection colours apply at phone and desktop widths.

| Token | Workspace use |
| --- | --- |
| `--workspace-control-min` | 44px minimum target for ordinary actions and standalone icon controls |
| `--workspace-radius-control` | 10px corners for boxed buttons, action chips, menu items and fields |
| `--workspace-gap` | 8px gap between adjacent actions |
| `--workspace-panel-gap` | 12px between sections and panels |
| `--workspace-inset` | 16px inside panels and windows, with additional device safe-area space where needed |
| `--workspace-title-font`, `--workspace-section-font`, `--workspace-control-font`, `--workspace-badge-font` | 23px page titles, 15px panel headings, 13px button labels and 12px status labels |

Use equal columns and stretch adjacent action buttons to the same height. Allow labels to wrap. Stack the group at a width where the labels or 44px targets cannot fit side by side. Keep a wider primary action on its own row when the task calls for a clear next step.

Underlined navigation and unboxed links stay flat. Use separators for record rows, text or icons alongside status colours, and the shared search field frame. Keep the reading and keyboard order consistent when a layout stacks. A sheet keeps its title and actions accessible while long content scrolls, and closing it returns focus to the originating control.

## Layout

- **Phones and iPads in portrait** (under 1024 px) use a compact masthead and bottom navigation for **Today**, **Week**, **Records** and **More**. Records and More are searchable directories. Opening a section gives a back link to its directory.
- **iPads in landscape and computers** (1024 px and up): a sidebar with the site button, every section the person can open (grouped Diary, Records, Management) and the account button at the bottom.
- Sections a person's role can't open aren't shown; the Worker refuses them anyway.
- `html` has scroll padding so anything scrolled into view (a focused field, an opened form) stays clear of the top bar and tab bar.

## Patterns

- **Today** leads with a progress bar (Temps, Opening, Closing, Sign off) and anything overdue at the site (two reminders at most; any more fold under one "N more overdue" row, so the day's checks stay near the top), then one card per part of the day. On a phone in the morning, Closing checks start folded until the opening checks are done or it's 2pm. A card is open while it has something to do and collapses to a one-line summary when done; tapping its header opens or closes it.
- **Shop notes & handover** puts a checklist's title and items before its Add checklist button in both visual and keyboard order. On phones the Note/Checklist switch and Add button fill the composer. On wider screens a plain note still has an inline Add note button.
- **Sign-off** signs as the signed-in person, so nobody types a name. The big "Sign off as …" button appears once everything is done and floats above the tab bar until you reach it. With gaps, "Sign off anyway" needs a note under Problems first.
- **Temperatures** turn green or red as they're typed, with a tick or warning. An out-of-range reading shows what to do and a button that starts the Problems note.
- **List sections** (cleaning, extra checks, allergens, suppliers, contacts, staff training) list items as rows that open in place for details, history and Edit. Their add/edit form stays closed until someone taps **Add …** in the page heading or **Edit** on a row; it closes on save or Cancel.
- **Quick actions sit on the row**: Done on a cleaning job, a call button on a contact or supplier, "Trained today" on a training topic.
- **Wide-only views**: the full allergen chart and the admin staff training chart need the width, so they only show from 1024 px; phones get the lists.
- **Undo instead of "are you sure"**: Done on a job and Tick all show a toast with **Undo** for seven seconds. It stays available while its button has keyboard focus or the pointer is over it. Sign-off has its own Undo. Deleting still asks twice (tap Remove, then confirm).
- **The Add button** in the heading opens a section's form, starts a document directly, or shows a short menu when there's a choice (HACCP plan or risk assessment).
- **Records and More rows show live status** (what's overdue, the last result, how many items), so people can see where to go without opening each section. Their keyboard focus ring sits inside the card edge so it remains visible on the first and last rows.
- **Maintenance** assignment and completion controls stack edge-to-edge on compact phones, while retaining inline fields and actions on desktop.
- **Intros** are two lines on phones; tapping shows the rest.
- **Offline**: a small amber label under the top bar ("Offline · 2 changes waiting") appears only while there's no connection or queued changes are saving; "Back online. All changes saved." confirms when they've gone.
- **Quick switching** uses a 4-digit PIN pad in a bottom sheet (`public/pinpad.js`), with large keys, dots for progress, a shake and message on a wrong PIN, and keyboard support. In short landscape windows the prompt sits beside the keypad so the bottom row stays within reach. Holding a digit key enters it once.
- **Status colours**: green done or in range, amber part done or due, red missed, overdue or out of range. Status is never colour alone: each also has text or an icon.

## The rota

The rota (`public/rota/`) shares the system typography, materials, sidebar, phone tabs and sheets. Capability is separated: admins use the full **Week** planner, employee **Requests**, **Hours** and contracts/availability editors. Staff and managers use **My shifts**, safe **Open shifts**, their own requests and **When I can work**. Managers also keep business site opening/minimum-cover settings; this never exposes employee planning.

- **Admin planner**: Monday-to-Sunday site/person grids, publication status, draft checks, staffing cover and employee contract/overtime bars. The publish sheet previews recipient counts before emailing. Day/shift sheets can amend actual hours with a reason while preserving the plan. These views, candidate eligibility, workforce totals and CSV export are admin-only.
- **My shifts**: the employee’s own published assignments, week strip, next shift/calendar action, own hours/contract, availability, leave and request states. Nonadmins have no Everyone/colleague rota or co-worker list. Draft assignments are not shown. Overtime/shortfall styling applies only to their own information.
- **Open opportunities**: business site, date, planned times, break and job, with private former-employee identities, notes and actual data removed. Employees may claim an opportunity or request general cover/cancel for their own shift. Cross-person cover and private request decisions belong to admins. A declined prospective taker receives no other employee’s assigned-shift snapshot.
- **Settings**: managers and admins may change business opening times, weekday variations and minimum cover. Employee contracts and availability are admin-only. Everyone reads their own availability and email preferences; manager Monday-summary settings control business information only.
- Site/person colours accompany visible labels; a colour must not expose a hidden colleague. Every private list/count, empty state, accessibility label, calendar and sheet obeys the same scope as the server.
- Offline or suspended pages cover private content until the expected stable account ID and role have been verified. Identity changes clear cached private lists/editors. Private training/contact/onboarding saves require an online verified session; operational queues continue, while older private queues remain owner-bound and held for authorized recovery.

While an admin drags a shift, the planner shows how the destination affects cover and overtime. Dropping a shift that leaves a staffing gap, worsens an existing gap or adds overtime opens a review with the original and proposed assignments. Other drops save immediately. In the shift editor, the same preview appears beside the save button. Moving between weeks checks both weeks. Cover uses each site's opening hours and the time each assigned person will actually be there.

The Diary day/week and Rota week/holiday date switchers share the same controls. Their track fills the available heading width in phone and tablet layouts below 1024 px and stays compact beside the heading on desktop.

In Review or Record absence, the Who else is off calendar pairs colour with matching dot and exclamation markers and a legend on compact phones. Wider calendars keep the existing words and the selected-day details remain available at all widths.

The designs it was built from are in `docs/rota-designs/`.

## The admin section

Admin uses a sidebar from 1024 px and a compact masthead with bottom navigation below that width. Find a page opens from the sidebar, phone masthead, Ctrl+K or Command+K. It searches page destinations and routes through the usual navigation and draft checks.
- **Overview** leads with Needs attention, wholesale queues and approvals. A compact summary links to dispatch, overdue invoices and pending approvals. Planning and site diary checks sit beside the queues on wide layouts and below them on phones.
- **People** offers Clear search when there are no search matches, keeping the selected role filter and returning focus to the search field. It opens a person in place: account actions in one row (Switch off apart, in red), then three cards of equal height, Account, Rota and Kitchen Diary, side by side from 900 px and stacked below.
- **Sites** uses aligned, full-width Setup and Rota actions within expanded cards on phones; desktop keeps the compact wrapping layout.
- **Activity** uses an underlined rail for event types above the search and date fields. Details appear beside the feed from 1150 px and in a sheet on smaller screens. Closing the sheet returns keyboard focus to the event that opened it.
- Lists wrap their text rather than cut it off. Anything that can't be undone asks in a sheet first; a temporary password is shown once, in a sheet, with a copy button.

## Employee-private diary screens

Training is labelled **Your training** for staff and managers; it contains only records linked to their stable account. Admins can choose/review the owner and see all records, including unlinked legacy imports. Matching display names never link records. Contacts/onboarding editors show an admin-controlled **Shared business information** or **Private employee record** classification and, where private, an employee owner. Legacy unverified fields are shown for review, not presented as trusted ownership. Nonadmins cannot change classification or transfer ownership.

EHO inspection mode retains shared food-safety records. Its training section and PDF explicitly state the own-record scope for nonadmins and omit workforce counts or “staff fully trained” claims. Admin packs retain the complete training section. Stale private training/onboarding records are filtered again at export. In-memory private editor/list content is cleared when sign-in is invalidated or ownership changes.

## Motion

Short and purposeful, and all of it is off with Reduce Motion:
- A section slides up slightly as it opens; cards, rows and forms ease open.
- Buttons, rows and tabs press down slightly when tapped.
- A tick, or a card's badge, pops once when it becomes done (on this device or another), not on every refresh.
- The toast rises above the tab bar; the sign-off button rises into place when the day is ready.

## Files

No build step: each page loads plain scripts in order. The diary's logic is in `public/diary/` (classic scripts sharing one global scope: `core.js` first, then one file per area, `start.js` last), the rota's in `public/rota/rota.js`, the admin section's in `public/admin/admin.js`; `public/shared/core.js` (loaded first on the diary, rota and admin pages) holds what they share: the element and icon builders, toasts, Europe/London dates and the sign-in and session checks.

## Styles

The Diary loads these foundations and its feature styles:

1. `public/app.css`: base styles: tokens, panels, form fields, tables and the editors for HACCP plans, EHO inspections and onboarding documents.
2. `public/theme.css`: the Liquid Glass theme: colour tokens for light and dark, glass materials, buttons, fields, checklists, and the accessibility settings below.
3. `public/ui.css`: the app layout: top bar, tab bar, sidebar, sheets and menus, page heading, section cards, list rows, Today, Week and the Records and More sections.
4. `public/shared/workspace-theme.css`: shared surfaces, typography, control shapes, action gaps and panel insets for the signed-in workspaces and staff sign-in.

## Shared look for every site

The look all the sites are moving to is written in one place, `scripts/design/source.mjs`: colours, type sizes, corners, spacing and speeds, each with what it's for. It starts from the blue wholesale look.

- `npm run design` makes `public/shared/tokens.css`, `src/design/colours.ts` (solid light colours for emails and PDFs) and `public/shared/pdf-colours.js` (the PDF ones again, for PDFs made in the browser). Commit them with the source; don't edit them. `npm run design:check` and `test/design-source.test.mjs` fail when they're out of date.
- The build refuses words under 4.5 to 1 on anything they're listed on, and control borders and focus rings under 3 to 1, in light, dark and more contrast. Text on the page is checked over the soft corner colours too. Add a pair in the source for every new combination.
- Every name starts `--sc-`, and everything is in `@layer reset, tokens, parts, layout, site`, so older rules win until they're deleted.
- `data-site="shop"`, `trade`, `staff` or `admin` sets eleven values for how a site feels (`--sc-text-size`, `--sc-control-size` and so on). Put it on `<html>` to have the browser follow light and dark too. The Kitchen Diary already uses `data-site` for its four branches, so select on the exact value, never `[data-site]`.
- Text sizes are written in rem, so larger text set in the browser makes them all larger. Three sizes are worked out from the site's own (`--sc-lead-size`, `--sc-figure-size`, `--sc-page-title-size`): a page heading is 42px on the shop and wholesale (32px on a phone), 30px on staff pages and 24px in Admin.
- The same build makes `public/admin/parts-look.js`, the names, uses and lowest contrast scores that the Shared parts page shows.
- **Emails**: every email is built from `src/email/blocks.ts` (page, heading, button, status, note, tables, footer) in `emailColours`: tables, inline styles, system fonts and no pictures (customer messages keep their logo and photo). They fit a 320px phone, read with pictures off, and give each filled box its own word colour, so apps that darken emails keep them readable. Use a part before writing markup.
- **PDFs**: invoices, statements, credit notes and receipts (`src/financePdf.ts`) and the diary's allergen and inspection PDFs (`public/pdf.js`) use `pdfColours`. Opening an issued invoice again changes only its colours.
- **Printed sheets** (packing sheets, bag totals, roast plans) use `tokens.css`, loaded with `media="print"` so it never touches the screen. Tick boxes and signing lines take the words' colour, and nothing depends on colour.
- `test/paper-words.test.mjs` compares every word, link, figure and page of made-up emails and PDFs with a saved fingerprint; its heading says how to save a new one when words are meant to change.

### Shared parts

`public/shared/parts.css` and `public/shared/parts.js` are the pieces every site will be made of. The wholesale ordering site is the first made of them (release 1.3). Admin's private Shared parts page shows them all. Loading them on an older page changes nothing on it.

- See every part in Admin → account menu → Shared parts (`/admin#parts`, admins only): each one for all four sites, in light and dark, with every colour, its name and its contrast score, and whole pages at phone, iPad and desktop width. The page is `public/admin/parts.js` and `parts.css`, loaded only when it's opened. Add new parts there.
- Load `tokens.css`, `parts.css`, `/shared/core.js`, then `/shared/parts.js`. Put `class="sc-page"` on a page made of the parts, or `class="sc-ui"` round one piece of an older page.
- A page with its own scripts for a part can use the look alone: `class="sc-stepper"` round its own buttons and number, `sc-menu-list` on a browser popover (`role="menuitemradio"` gives the chosen one a tick) and `sc-sheet` on its own `<dialog>` (`data-kind="glass"`, and `data-scroll="all"` to keep the head and foot in reach while the rest scrolls). `sc-fold` is a `<details>`, `data-kind="boxes"` a choice inside a form, and `data-plain` a short coloured note.
- The parts that move are `<sc-stepper>`, `<sc-tabs>`, `<sc-menu>` and `<sc-sheet>`. They work in plain HTML, `SC.el()` or Admin's `html`, can be redrawn at any time, and clean up after themselves. `parts.js` says how to write each one.
- `SCParts` holds the helpers: `html` and `put` (escaped), `icon`, `money` (whole pence), `day`, `time` and `when` (UK time), `sheet`, `confirm`, `toast`, `busy` and `problem`. An element goes in through `put()`, never inside `html`.
- Everything tapped is at least 44px on touch screens on every site, Admin included, and fields are at least 16px there.
- A field or number box marked `aria-invalid="true"` gets a red border, as well as the message beside it. The keyboard ring still shows round it.
- Fields you can type in are white (or the dark surface). Only one that can't be changed is sunk. An inset panel is glass on the page, sunk inside a panel or window, and plain inside another inset. Plain buttons use the text colour in notices and bars. These keep every pair of colours one the build has checked, so don't work round them.
- The bars that stay in view set `scroll-padding`, so the keyboard never lands behind one. On a very short screen, such as a page at 400%, they scroll away with the page.
- Browsers without container queries (iPhones before iOS 16) get the phone's layout at every width.

### Rearranging a shop page

Every word, link and photo an admin can edit in the shop preview has a fixed name (`data-edit`), and saved edits follow the name. Keep it on the element when moving, wrapping or restyling. `docs/shop-editor.md` covers adding, renaming and removing places.
- The wholesale address serves `tokens.css`, `parts.css` and `parts.js` before sign-in (`WHOLESALE_SHARED` in `src/index.ts`). The shop's own file list doesn't have them yet.
- `test/shared-parts.e2e.test.mjs` tries each part by keyboard and touch, made all three ways, under a stricter content policy than any site has.

## Keeping the look tidy

- `npm run styles` (also part of `npm test`) stops new one-off styles: colours, text sizes, corners and shadows written straight into `public/` instead of using the shared values, plus anything purple. What's there today is listed in `scripts/style-exceptions.json`: each file's values and how often it has them. None can be added or swapped for another, and `calc()` may only nudge a shared size (2px for text and shadows, 8px for corners). When you've tidied some, the check asks you to run `npm run styles:lower`, which can only lower the numbers. It compares the list with main's, so test.yml fetches two commits. `npm run styles -- --start` writes the first list and is refused once main has one. `node scripts/check-styles.mjs --list <file>` shows each one with its line. Drawings of bags, Norwich and the roaster are listed there as artwork, with the reason, because they stay.
- The same check keeps a list of the server files that use the wholesale orders table directly (`scripts/wholesale-order-files.json`). It can only get shorter: new code asks one of those files instead.

## Before and after pictures

`npm run pictures -- before` photographs the main pages as they were on main, `after` as they are in your files, and `compare` writes a report showing what moved, with every changed point in red. It ends with an error when anything changed. Take the pictures around any change to shared styles.

- It covers wholesale, the shop, staff orders, the rota, the diary, staff sign-in and Admin, on a phone, an iPad and a desktop, light and dark. `npm run pictures -- list` names every page. A full set takes several minutes, so choose part of it: `--site shop,rota`, `--page wholesale/review`, `--size phone`, `--mode dark`.
- The site runs on your machine with made-up records and a clock that stands still at 10:20 on Tuesday 10 November 2026. Outside services are answered locally. Two runs of the same version give the same pictures, so any difference is real. Only a colour one step out of 256 away is let through, because nobody can see it.
- Pictures are saved in `strangers-pictures` beside the project, or wherever `--out` says, and never inside it.
- Add new pages to `scripts/pictures/pages.mjs`, and the records they need to `scripts/pictures/seed.mjs`. Never use real people or prices from real orders there.

## Responsive controls

- Size wholesale packing summaries, collection handovers, and Settings exports using the space in their panel. A desktop sidebar can leave these controls with as little space as a phone. Packing quantities keep their units and labels when the table reflows.
- Staff sign-in, setup and password reset place validation beside the field that needs attention. Correcting the field clears the error and preserves its usual hint. Errors returned by the service stay with the form.
- The HACCP and risk editors keep their full table inside a named, keyboard-scrollable region. Adding a row moves focus to its first field. Removing a row moves focus to the next available row or the Add row button.
- On the consumer preview, tabbing past the mobile menu dismisses it. Refreshing checkout totals keeps keyboard focus on the order summary or checkout action when that control is still available.

## Accessibility

- Every tap target is at least 44 pt on touch screens; text fields use 16 px text so iPhones don't zoom in.
- **Reduce Transparency** (iOS Settings → Accessibility) makes every glass surface solid, **Increase Contrast** firms up edges and text, and **Reduce Motion** removes animation.
- Full dark mode follows the device setting.
- Status pills and text pass WCAG AA contrast in light and dark.
- The diary content is a `<main>` landmark, the page is marked British English, and the site sheet, account menu and section cards use the matching ARIA roles and states (`dialog`, `menu`, `aria-expanded`, `aria-current`).
- Blur is GPU work. It's fine on recent iPhones and iPads; on an old kitchen tablet that feels slow, turning on Reduce Transparency switches it off.

## Wholesale

The customer pages (`public/wholesale/index.html`, `signin.html`, `terms.html` and `privacy.html`) load `/shared/tokens.css`, `/shared/parts.css` and `wholesale.css`, and the ordering page `catalogue.css` too. They don't load `theme.css`: its rules sit outside the layers, so they'd win over every part. `wholesale.css` and `catalogue.css` hold only this site's layout, all in `@layer site` and written with `--sc-` values. Anything in that layer wins over a part however short its selector is, so name classes there, never bare elements such as `button` or `h3`. The classes without `sc-` are for that layout, the page's scripts and the tests.

Wholesale management is a native admin page (**Wholesale** in the sidebar and the mobile tab bar), using the existing Liquid Glass theme, escaped templates and sheets. It has Orders, Customers and Coffee catalogue views, preview-status filters, search, shared D1 records and version-checked forms. The customer ordering app at `PREVIEW_HOST` (`strangerscoffee.trade`, with the legacy ordering hostname retained for basket and pending checkout recovery) is made of the shared parts (`tokens.css` and `parts.css`, `data-site="trade"` on `<html>`), with system typography, shared canvas/colours/materials, translucent navigation and cards, rounded controls and native-style sheets, with customer registration/sign-in, business details, order history and baskets per identity. Registration waits for admin approval. Wholesale sessions are isolated from staff sessions; both apps use the shared server-corrected UK clock. Customer checkout creates orders for the team to prepare; staff preview orders are labelled separately. The marketing introduction is removed and product images preserve their aspect ratio while filling the photo frame.

Coffee catalogue uses native sheets to add/edit details, categories, bag prices and separate Visible/In stock controls. Its photo gallery shows complete thumbnails with Remove, upload and Restore original controls; photo changes save immediately while other form edits stay in place. The customer gallery fills each fixed frame with centred `object-fit:cover`, cropping edges where needed, provides previous/next controls and shows a placeholder when empty. Out-of-stock cards stay visible with disabled ordering; hidden coffees leave the catalogue. Unavailable basket lines remain removable, and review refreshes prices and availability before confirmation.

Payment terms and customer-facing instructions are set in the customer editor. Customers see current terms read-only in Business details and checkout. Receipts, order history and native admin order details show the terms captured with the order. A terms change while checkout is open asks the customer to review again. Customer approval's Save and review sign-in action saves edited business details and terms before opening account review. Staff preview orders are labelled and excluded from the dashboard's preparation totals.

The existing ordering address is retained; both apps use the name Wholesale without Beta badges. The customer help card and ordering-guide window are removed. Customer cards form one vertical column on phones with large frame-filling photos, one horizontal card per row on smaller desktops, and two horizontal cards per row from 1600 px. Glass, dark mode, safe-area insets, Reduce Transparency, Increase Contrast and Reduce Motion follow the shared design. Retail-shopping links are removed from coffee titles. Admin Wholesale uses the same needs-attention rows, section headings, grouped lists, search, flat buttons, status pills and spaced sheets as the other sections. Search and Load more operate on server pages; full-database stats exclude staff tests. Uploaded-photo deletion asks for confirmation. A pending checkout locks its submitted details and offers Check submitted order / Retry same order until confirmed or rejected.

Wholesale order history uses compact summary cards with text status, an accessible progress strip and native expandable details. Cancelled orders show a cancellation callout without completed steps. The history sheet has Refresh orders, loaded/total count and Load earlier orders. Repeat ordering has a separate confirmation sheet with current price/quantity totals, skipped items and explicit basket-preservation copy. A changed catalogue or basket needs a second review before bags are added.

Admin order rows form a work queue with references, delivery preferences and next-status buttons outside the detail button. On phones, Dispatch date and Delivery method are visibly labelled and aligned, with a full-width status control below them. Packing sheets lead with the frozen order summary and separate quantities, bag sizes and grinds before contact/delivery/terms. Focus starts at the sheet title. Inline errors include Reload orders; busy states block duplicate actions and focus returns to the next available action without interrupting another open sheet. A background refresh preserves a concurrent-edit error and keeps its next-status action disabled until the admin explicitly reloads or saves a correction.

Delete order is an admin action in the order details sheet. A separate confirmation identifies the order/business and subtotal and explains removal from histories without changing payments. Cancel preserves the editing draft; busy and version-conflict states prevent duplicate or unseen removals. The destructive control uses native warning styling and 44 px targets.

Customer navigation contains the signed-in business and account/sign-out controls in the header. Empty baskets hide zero badges and show concise selection guidance; populated counts use plain bag labels. The compact footer uses one 65 px row with the Strangers mark, Help (email), Terms, Privacy and Website links below a subtle divider, without a card or duplicate navigation. It retains 44 px targets, the shared light/dark colours and safe-area spacing; Orders lives in the account menu on every screen, including owned invoices and existing email deep links. Bag weight and bean/grind choices use anchored native popovers with immediate price/selection updates; delivery-location changes retain their explicit confirmation dialog. Every customer dialog reserves a separate sticky close-control toolbar, keeping prices and text below it. Approved business names are read-only; Business details saves each location as its window is saved (adding, changing, removing or choosing the default), with anything else changed there, and asks before closing with unsaved changes; native Admin customer sheets stage named location edits before a version-checked save. Checkout shows the chosen location/address, and saved orders keep that snapshot.

The wholesale desktop workspace can use up to 1680 px of the available main pane. Orders, Customers and Coffee catalogue live in an expandable Wholesale sidebar group. The Wholesale label opens Orders; its separate chevron expands or collapses the group without changing the current view or filters. Orders pairs its title with only the open-order and preparation totals, above a full-width work queue. Other sections retain a compact grouped overview capped at 1120 px. Search, filters, result counts and records belong to one grouped list panel. At narrower desktop widths, order search and status filters use separate rows; wider screens place them beside each other. Empty lists show a short explanation and filtered empty results offer Clear filters, resetting both search and the section filter. Order totals retain their column alignment when no next action exists. Phones and tablets retain the scrolling section controls and single-column forms. Resizing moves only navigation, preserving the selected section and any open editor draft without reloading the workspace.

Customer editors widen to grouped columns with pinned title/close and Save/Cancel controls; phone forms remain single-column. Payment terms, default location and customer status use native in-app choice sheets that preserve drafts, version, focus and scroll on cancellation. Pending account reviews appear beside Customers as a count/action only when needed; the old attention section is removed. Customer account windows group contact/address/locations/settings and retain a separate Save footer. Long desktop baskets scroll their item list while totals and Review remain reachable.

Customer-account Support history appends earlier pages without replacing existing entries. Its focused pager stays in place while loading or retrying and moves to the first newly loaded entry only if the user has not moved focus.

Payment Hub has its own Admin sidebar entry and appears under More on phones. Today, Invoices, Payments and Reconciliation use the Admin view picker on phones. Desktop pairs the register and selected record. Returning from phone detail restores the search, filter and list position. Saved invoice links open the same invoice. Supplier settings are explicit and editable; incomplete setup directs admins to required fields. Invoice review separates the editable draft from calculated VAT preview and explicit issuance. Issued invoices show protected PDF access and separate manual payment recording. My orders offers customer-owned invoices with outstanding/overdue summaries, terms, due dates and paid status, with its title, close control and tabs outside the scrolling content. All invoice windows follow shared materials, 44 px actions, keyboard focus, scrolling and phone/desktop layouts. Invoice PDFs use the existing Strangers vector logo, website blue/navy palette and clear payment/totals grouping on a white A4 page; long content retains running branding and page numbers.


Wholesale uses a compact sticky header with the Strangers mark, cart and a contact-name greeting (Hi, Will). The verified customer contact appears in the desktop button and account popover, with the business underneath; a blank contact uses Hi. Staff previews use the signed-in staff name. Contact saves refresh the greeting, and identity invalidation clears its visible text and accessible label. Long desktop greetings truncate visually and retain the full accessible name. The mobile row is 64 px tall. The visible header name is Strangers Wholesale on every screen size, with no secondary subtitle. The footer says Strangers Coffee Company. Phones keep the My orders action inside the account menu, keeping the brand, cart and account entirely inside the 64 px row. Desktop also reaches Orders & invoices through the account menu, matching the compact approved header. The native account popover on every screen contains the signed-in business, Orders, Business details, Sign out and permitted staff Admin access. It supports arrows, Escape and light-dismiss and closes before dialogs and identity changes. The cart opens a native basket window with its item list scrolling independently of totals and Review; the catalogue can use the full page width. Resizing preserves drafts without changing the account or cart. Confirmed cart cleanup and same-identity tab reconciliation preserve unrelated newer baskets and uncertain checkout payloads.

Desktop places category pills at the left of the catalogue toolbar and expandable search, global 250 g / 1 kg control and sorting at the right. Search expands from its icon, focuses the input and clears/collapses on Escape or its close control. Phones retain full-width search and their compact heading/size/sort and category rows. The same controls move across the breakpoint while preserving search text, focus and selected variants. The last owned noncancelled order appears as a Last order shortcut with bag count and date; Order again opens the existing current-price confirmation before anything is added. Product weight/grind menus use the shared themed material, keyboard radio-menu navigation and reduced-motion support. Single-size products retain their restriction, and customer-specific grinds, private coffees, hidden prices and unavailable basket warnings keep the existing checks. Add provides short confirmation feedback without submitting an order.

Quick dispatch uses a native sheet with an optional tracking URL, guarded submit/cancel/reload behavior and version checks. The order editor can add, edit or clear tracking. Customer history uses a safe external Track delivery action for dispatched delivery orders.

At phone widths, the customer catalogue places Coffee and its count beside the global bag-size selector and icon-only sort button, then a full-width search and scrollable category pills. The duplicate Wholesale heading stays available to assistive technology. These are the same controls as desktop, moved in keyboard/reading order at the breakpoint so search drafts and product choices survive resizing. Product photos fill their rounded frames without letterboxing. Larger opaque themed photo labels remain readable over artwork. Every customer switch (coffee type, bag size, My orders tabs) uses the same sunk track with a raised chip and accent text for the chosen option (the shared `sc-choice`).

Customer catalogue sorting uses an animated themed dropdown attached to the sort button, with native popover light-dismiss, Escape and keyboard navigation. It offers catalogue order and ascending/descending selected-pack prices. Sorting moves existing cards, retaining quantities, grind, images and pack choices; a pack-price change updates their order. Category/search filters compose with sorting. The icon-only sort button replaces catalogue refresh beside the coffee count. Order-history and invoice refresh actions use labelled 44 px icons with busy-state rotation, duplicate-request guards and reduced-motion support.

Admin coffee editors include draft grind names, availability toggles, removal and Add grind option. Changes save with the coffee using its version. The customer grind popover shows only enabled choices for that coffee; labels are inserted as text. Configured baskets retain disabled or retired variants with an unavailable explanation and block new checkout until reviewed. Renaming retires a choice ID; historical orders, packing lists and invoices retain their saved labels.


QuickBooks connection and mapping controls live under Admin Settings. Linked invoice reviews and the receipt register live in Payment Hub. QuickBooks uses native Admin sheets with escaped templates, pinned headings, close controls and footers, and responsive two-column desktop forms. The Sandbox/Live segmented control selects the destination for new exports after a destination review; viewing the other connection is a separate setup action and leaves the active mode unchanged. Live readiness shows server checks and explicit review before activation. Company, environment and invoice identity are visible on every export review/history/detail.

Reference pickers page active customers, sales items, VAT codes and terms; Back/Escape restores the parent draft/scroll, and changing a reference resets its review checkbox. Saving mappings opens a side-effect-free invoice review. Only server-ready reviews offer Send to Sandbox/Live. Saved operations show pending/linked/review/paused states, original company, retry information, balances and checked time. Original-request retry and existing-invoice adoption use dedicated review windows. Icon refresh controls have 44px targets, busy spin and reduced-motion support; short polling ends on leaving the window. Confirmations appear inline in the native window rather than covering pinned action buttons. Credentials and raw provider errors never enter the browser.

Customer invoice cards show part-paid remaining amounts and payment checked time. Mismatched accounting status asks the customer to confirm with Strangers rather than presenting an uncertain balance as verified. Summary totals identify saved balances under review. Live-linked Admin records direct payment creation and corrections to QuickBooks. The Hub can reserve verified receipts and apply them to linked invoices after approval. The existing local payment form remains for unlinked invoices. Light/dark phone, iPad and desktop layouts use shared materials and keyboard conventions.

QuickBooks → App credentials and setup uses the existing native wide sheet: client ID, write-only client secret and optional webhook verifier for the selected Sandbox/Live connection; a second column provides copyable Intuit redirect/webhook addresses. On phones sections stack inside the scrolling body with pinned title/actions. Saved secret inputs are always empty, no draft enters browser storage, and a missing hosting encryption key gives one-time setup guidance. Auth credentials are locked until the environment is disconnected; removing overrides has a separate confirmation.

### Customer sign-in and recovery

The approved login and recovery pages use a shared 408 px panel, smaller centred Strangers logo, visible Welcome back / Reset your password headings, short copy and 50 px primary actions. Recovery and Back to sign-in links are centred. Password fields offer labelled Show/Hide controls and keep native password-manager hints; leaving a mode or restoring a page masks revealed passwords. New-account requests sit below a quiet divider, with Help and Terms and Strangers Coffee Company outside the panel. The recovery confirmation stays conditional for both matching and unknown accounts and explains the one-hour link expiry. Failed requests preserve the entered identifier, busy states prevent duplicates, and a cancelled link check cannot repaint a later view. Registration, invitation and temporary-password forms reuse the layout and their existing auth endpoints. The shared palette, neutral keyboard focus, touch sizes and reduced-motion/transparency rules remain.

## Branded loading

The shared sign-in shield uses the full Strangers logo and a small indeterminate progress line, with light/dark and reduced-motion support. Retry is shown only after a verification failure. Its critical privacy-hide CSS remains inline so a missing stylesheet cannot expose private content. After sign-in verification, the wholesale catalogue uses product-shaped skeletons while its data loads. Staff pages preload the logo.


Wholesale order packing lines use the approved rota-style hue stripe and soft labelled pill: blue Whole bean, purple Fine, teal Medium and orange Coarse. Custom/retired saved labels remain escaped and receive a deterministic hue. Decaf is a separate neutral label. Multiple-grind filters hide only rows, keep all order totals and form drafts, and reset to All grinds on reopening. Small screens put prices beneath preparation details. New orders snapshot grind hints and Decaf classification; old orders use only saved labels/IDs for safe fallbacks.

## Staff wholesale fulfilment

The separate view-only `/orders` screen follows the shared Liquid Glass theme and Strangers branding. The diary sidebar and More menu show Wholesale orders only for granted employees or admins. Search, status chips and an icon refresh lead to a compact list; order details use a native dialog with pinned title/close and Done footer. The shared Admin packing helper and stylesheet retain the same grind stripes, labelled pills, bag quantities and separate neutral Decaf tag.

Overdue accounts show a red text-and-icon warning in the list and order details, directing staff to an admin before fulfilment. Uncertain accounting status uses a separate amber review warning. Colour never replaces text. Staff receive no payment edit, price, invoice or order mutation controls. Phone/tablet/desktop and light/dark layouts retain 44 px controls, keyboard focus and reduced-motion refresh states. Private content is shielded before fresh focus/restore verification.


### Holidays and absence

Rota Holidays is a primary staff destination on mobile and desktop. It shows current-year available/used/booked/pending days, explicit allowance details, a month calendar and the employee’s own history. The calendar uses the shared theme and accessible day controls; narrow screens scroll the calendar region without overflowing the page. Approved annual-leave names/dates are the only colleague data permitted here; sickness, other absence types, private notes and balances stay owner/admin-only.

Admin Holiday management groups employee-year setup, requests, private history, blackouts and policy/capacity controls. Native themed sheets preserve drafts on validation/conflict errors. Half-day requests require actual absence times. Allowances and changes are reviewed/versioned; credited bank holidays release an already included day, with audited corrections. Historical time off remains private until explicitly classified, and opening-used reconciliation prevents charging it twice. See [leave management](leave-management.md).

Custom coffees have their own Wholesale section in the desktop submenu and mobile section list. It shows customer assignments and unassigned private drafts, with the existing coffee editor controlling customer visibility. General catalogue listings exclude custom coffees. Removing the final selected customer keeps a marked custom coffee private; only explicitly choosing general visibility makes it available to all approved customers.

Wholesale motion adapts the free Transitions.dev [Menu dropdown](https://transitions.dev/transitions/menu-dropdown/) and [Modal open/close](https://transitions.dev/transitions/modal-open-close/) recipes (Copyright 2026 Jakub Antalik / Transitions.dev; [use terms](https://github.com/Jakubantalik/transitions.dev/blob/main/LICENSE)). The filter grows from its actual top/bottom anchor, with 250 ms entry and 150 ms exit using cubic-bezier(.22,1,.36,1). The native order-history dialog uses a short fade/rise and panel reveal. Only opacity/transform move; requests start immediately and native focus/dismissal behaviour remains. Reduced motion disables movement, and session locks stop decorative exits immediately. The menus, windows and speeds are the shared parts'.


### Shared motion and data loading

The theme owns 250 ms opening / 150 ms closing with cubic-bezier(.22,1,.36,1), adapted from the free public Transitions.dev recipes above. Native dialogs retain browser focus, Escape and modal semantics; fade/translation keep every control at its full touch-target size throughout entry. Manual sheets/popovers, disclosures, busy controls and toasts use short matching reveals; manual privacy dismissal remains synchronous. `SC.reveal` runs only on navigation or first results, never on every live update, and cancels when reduced motion is enabled or session/permission verification hides the page. Avoid animating blur, height or whole live lists.

`SC.skeleton` provides labelled, noninteractive list, product and calendar geometry; decorative shapes are hidden from assistive technology and contain no previous account's data. Admin and rota track request generations so a late response cannot replace a newer loading state. The diary waits for each section's actual first snapshots, including valid empty results, and keeps controls inert until they arrive; site changes restart readiness, while longer history and live refreshes retain content. Snapshot failure replaces the shimmer with a useful error and a later successful snapshot recovers. Catalogue, order/invoice history, staff order/customer/tab lists, packing totals and people/business pickers show the same placeholders. Printing omits placeholders. Reduced motion removes the sweep; contrast, transparency and forced colours use shared materials. The branded authentication shield remains separate and its critical hide rules stay inline.


Focus feedback uses neutral keyboard-only outlines on interactive controls. Clicks and taps suppress those outlines through the shared input-modality helper; programmatically focused page containers never receive a large focus border. Text fields use a neutral active border/fill instead of blue halos, including compound choices, file pickers and switches. Account icons keep their subtle focus fill without an outer ring. Selected dates/options, brand colours and validation-error indicators remain distinct from focus feedback.

Desktop quantity and Add controls share a constrained row that ends flush with the weight/grind selector. Narrower layouts preserve full touch targets without overflowing the card.

The approved wholesale polish uses quieter neutral card borders and shadows, 18 px card padding, smaller consistent photo labels and softer supporting type. Desktop retains the horizontal photo/details cards and aligned ordering row; phones use large frame-filling photos, with weight/grind, price and Add below. The header gains only a soft shadow after scrolling, without resizing. Successful Add keeps the brand-colour button and briefly shows a check beside Added, with a small basket-count pulse; it never submits checkout. Reduced motion disables the movement, session invalidation cancels the pulse, and higher contrast/transparency preferences retain stronger borders and solid surfaces. Existing search, filters, private-coffee labels, unavailable states and native focus/menus remain.

### One name and one look for each thing (22 December 2026)

The ordering site calls each thing by one name: **bag** (never pack), **basket** until it's placed and **order** after, **My orders** (tabs Orders, Upcoming, Invoices; the title never changes), **Delivery** or **Collect from the Roastery**, **Received** for a new order, **Order total**, **Order again**. Saved values (`New`, `Roastery collection`) are unchanged: only their labels differ (`deliveryName`, `coffeeName`, `shortOrder` in `public/wholesale/wholesale.js`). Past dates read "22 Dec 2026"; a day something is due reads "Friday 25 December". Orders show a short number (`WS-F3827F`); the full one is in Order details.

Every pop-up has its title (22 px) in the bar beside the close button. Anything that expands shows + and −. Red is for removing and skipping. ↗ only marks links that leave the page. "In stock" isn't shown; Out of stock is.

Up to 1100 px, a bar at the bottom shows the basket (bags, weight, total), View basket, and progress to the minimum order, then to free delivery (no delivery line when collecting, with free delivery, or with prices hidden). The review keeps the total and Place order in view, with the terms note and anything stopping the order beside it. The confirmation offers View my orders, and closing it goes back to the coffee.

## Daily Admin overview

Overview leads with one actionable operational alert; additional alerts expand below it. Wholesale, site checks, pending reviews and next-week planning appear once each, in a bounded two-column desktop layout and one column on phones. Rows are full touch targets with explicit labels and neutral borders. Completed sites show a tick and signed-off text; future deadlines stay quiet and overdue checks enter the alert list. Unknown deadlines retain their task description. System & accounts is collapsed by default and retains its open state during refresh; legacy setup/account/email notices and test actions remain available there. All private data is cleared by the existing identity guard. The snapshot refreshes on change and once a minute while visible, without refreshing over a sheet/editor.

## Forecast evidence

Insights separates completed sales, this week's partial sales and future predictions in the chart, with grouped legend labels that wrap on phones. The partial week is displayed but excluded from model training. Models are compared at rolling historical cutoffs with no future observations available to their selection. Seasonal factors are shrunk towards recent sales and require matching prior-year observations; repeating cycles need sustained regular evidence. Every future total is the sum of the per-coffee predictions.

Ranges are estimates from past forecast errors, never advertised as guaranteed 80% coverage. Thin histories are labelled limited. Historical mean absolute error is shown in kg per weekly target, with model names available on coffee headings. Saved sales remain unchanged, including real bulk orders; only the forecast fit can limit their influence. The existing manual roast-stock and batch controls still operate on the forecast.

### Staff order recovery

An uncertain staff submission opens a compact recovery window with business/bag summary, Check submitted order and Keep for later. The original payload stays frozen across closing/reloading and only the verified original account can recover it. Close if unplaced requires an inline confirmation: it recovers any saved order or safely closes the unused request ID before a corrected new order can be reviewed. A confirmed removed order can be acknowledged before beginning a new one. No editable duplicate draft or fresh UUID is offered while the outcome is uncertain. Standard light/dark, touch targets, session shield and keyboard focus rules apply. The roast table labels its residual forecast as Additional expected and explains that later dispatches are excluded.

## Wholesale operational recovery

A paused standing delivery appears in the Orders tools with a business-specific Review action; the customer history gives a generic contact-Strangers message. The action searches the exact order and opens its existing versioned editor. Order alerts adds notification counts and separate known-failure and uncertain-delivery controls. The latter opens an inline confirmation explaining possible duplicates. Refreshing delivery status updates only that section and preserves unsaved notification settings. Controls wrap within the existing phone/iPad sheet in light and dark themes.

Email health is opened from Order alerts and covers both wholesale and staff mail for admins. It distinguishes provider acceptance from recipient-server delivery, shows permanent failures and suppressions, and provides copyable DMARC/webhook setup plus read-only DNS checks. Long addresses/records wrap inside the phone/iPad sheet in both themes. Returning to alerts preserves unsaved settings; identity invalidation clears the draft and pending modal response token. No inbox-placement claim is inferred from a delivery acknowledgement.

Rota sheets use inset headers/content, zero-minimum form tracks and bounded native date/time controls. Narrow leave forms stack dates and actions; half days show one date and explicit hours. Editing invalidates pending previews. Admin Requests shows the absence type, dates and private note with a full-width mobile Review request action; decline remains inside the existing reviewed/versioned absence flow. Shift pickup/cover actions wrap into touch-sized rows. Empty queues explain what appears there.

## Consumer shop: bag scenes

Each coffee's bag stands in its own illustrated scene (`public/consumer-preview/assets/bag-scenes.js`, colours and movement in `norwich-shop.css`), with its three tasting notes in front (`note-drawings.js`, also used by the Tasting profile panel). The blends and Cherry Bomb carry their own printed label artwork (`printedLabels` in `norwich-shop.js`); other coffees use the standard label.

- Scenes are drawn on a 400 by 320 stage. The bag covers x 110 to 290 and stands on y 296; the background continues above y 0 for taller frames.
- Colours are custom properties with a light and a dark value. The shop's content policy refuses inline styles, so scene markup uses classes and SVG attributes only.
- The bag lands once in each place it's shown. After that only `scene-loop` parts move, only on screen, and nothing moves when motion is paused or reduced.
- Thumbnails and basket lines show the scene without the tasting notes.
- To add a coffee: a scene and its colours, a drawing for any new note, and an entry in `labelArt`. A test fails if a coffee in the catalogue has no scene or a note has no drawing. A note a merchant types keeps the plain line drawing.
