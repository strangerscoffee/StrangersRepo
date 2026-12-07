# Staff checklist handover review, 7 December 2026

The review started at `cfe86af` with a staff account on Today. At 390 × 844 and 1440 × 900, the reviewer opened Shop notes & handover, chose Edit on a checklist and selected “milk” backward in the “Oat milk cartons” draft. An update to a separate delivery note moved the caret to the end of the draft. When the reviewer focused Add item or Done before the update, the redraw also cleared the draft and moved focus.

The checklist editor now carries the draft and its selection through a redraw of the same checklist. If the draft input, Add item or Done had focus, that control regains focus without scrolling. The draft stays with the open checklist when focus is elsewhere.

The existing checklist browser suite exercises the live updates from a separate signed-in account. It checks the selection bounds and direction, focus on Done and Add item, and submission with one press of Enter after the update. The suite also covers normal creation, renaming, removal, ticking and clearing.
