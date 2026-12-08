# Admin standing order request review, 8 December 2026

The review started at `4aeb5e2` and followed Admin → Wholesale → Orders through the standing request panel and the desktop order queue. The local fixtures used a fictional wholesale account and controlled when the browser received real local API responses.

- Declining a request reset a draft status and dispatch day and lost edits made while the confirmation saved. The editor keeps those independent edits, the active field and its selection. The saved decision clears the draft repeat choice and leaves the order as a one-off.
- A late response could replace the current order editor with the order whose request had just been declined. The response refreshes the queue and updates only the editor instance that submitted the decision. If the order has left the visible queue, the editor reads it separately and can use the saved response if that read fails.
- An order changed on another device left the decline action stuck on the old version. **Reload latest order** keeps the draft. If both copies changed a field, the comparison shows the saved value and the draft and lets the admin choose. The success message confirms the decline.

All four new browser regressions failed on the starting revision. The full standing request browser suite, standing order and queue browser suites, standing request API suite, typecheck, browser asset build (`fc7cf3d893d5ffe7801a`) and retail preview build passed. Chromium covered a 390 × 844 touch viewport and a 1440 × 900 desktop, with the existing phone and iPad checkout and approval cases also passing.

Independent Chromium and WebKit checks covered leaving and reopening the editor, a concurrent edit to a field left untouched, and both choices when saved and draft values differed. Cancel returned focus to Reload latest order. The chosen value and the separate dispatch day draft stayed in the editor until Save order. Physical devices were outside this review.
