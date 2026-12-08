# Rota New shift review, 8 December 2026

The review started at `4aeb5e2` and followed Staff Rota → Week → New shift as an administrator. A 390 × 844 touch viewport and a 1440 × 900 desktop viewport used the local Worker and fictional staff records.

- With the open shift response held, changing **Who** replaced the pending Add button and let a second submission create another shift in the same slot. The editor locks its fields during creation and shows **Adding shift…**. Separate submissions can still schedule two people in the same slot.
- After dismissing an editor and starting a new draft, the first response could close the replacement editor. A completed create now closes only its own editor. The replacement keeps its draft, keyboard focus and selected week.
- An unavailable create left the draft on screen with no working pointer action to retry. **Check connection** reads the rota and restores the Add action. Each draft carries its own request key, so retrying after the first write succeeded returns the same shift. A recovered draft can be edited and saved if the first attempt never reached the database. If it did save, **Review saved shift** lets the admin inspect the result before editing it. A deleted shift stays deleted after a retry.
- In **By person**, opening a new shift from a person's row could create an open shift despite starting from that person's slot. **Who** and the Add action now reflect the same selection from the moment the editor opens. The admin can still choose an open shift.

The browser fixtures cover touch and keyboard, a delayed or lost response after a real local write, an unavailable attempt before a write, preselected and open assignments, intentional same-slot assignments, existing shift edits and version-checked Undo. The API fixture also checks concurrent retries, separate drafts and accounts, published week edit counts and retrying a deleted shift.

The 320 px tab-bar test could measure a detached button when the Requests badge redrew the navigation. The test now measures the current tabs in one browser operation and still checks button widths and single-line labels.
