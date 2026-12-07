# Kitchen Diary History review, 7 December 2026

The review started at `4bf816d` with a signed-in owner and an API fixture updating the same Roastery diary day. History was opened through More at 390 × 844 and the desktop sidebar at 1440 × 844.

A live correction to a Problems & changes note removed keyboard focus from its exception row at both widths. When the correction arrived, History rebuilt every exception, so pressing Enter no longer opened the selected day. History now keeps the same row by site, date and exception type or temperature unit. If that exception clears, focus goes to its date in the calendar, or to the History heading when the date is no longer available.

The Chromium regression covers a problem note changing and then clearing while a fridge reading remains out of range on the same date. It checks that pressing Enter from the fallback opens the original diary day. A removed freezer reading on that day stays out of the exceptions. The fixture covers the last four weeks at a fixed date and uses local test records.

The independent Chromium check focused the hot temperature reading instead. It removed the neighbouring problem note, then corrected the temperature itself. At phone and desktop widths, the starting revision lost focus on both updates. The packaged fix kept focus on the temperature when the note cleared and moved focus to the date when the temperature cleared. A later correction left focus alone after the reviewer had moved to the History heading.

The More summary and the History panel also disagreed on which days counted. On the starting revision, More showed 2 of 23 days complete at Roastery while History showed 1 of 2. At Cafe, More showed 3 of 24 while History showed 3 of 4. They now use the same 28-day window ending today and apply the same opening-day, closure and diary-start rules. Tests covered an explicit start at Roastery and an automatically recorded start at Cafe, including older records, an explicit closure, and a recorded day outside the usual opening schedule. Both views showed 1 of 2 days complete at Roastery and 3 of 4 at Cafe at 390 px and 1180 px. An independent packaged check left today unsigned and verified 0 of 2 at Roastery and 2 of 4 at Cafe.

## Cleaning editor

A neighbouring check at 390 × 844 reproduced a separate save issue. When an Oven edit finished saving after the reviewer had opened Sinks and changed its cleaning method, the confirmation closed the Sinks editor and discarded that draft. Task saves now keep newer edits open, and a confirmed write stays available to the editor while the next poll catches up.

Packaged Cleaning fixtures at 390 and 1280 px cover saving a different record while the current draft stays open, preserving newer edits during a new task's initial write, and retaining the original task ID when retrying an incomplete Cafe copy. A refused local write leaves the draft ready to retry. An independent check reopened the same task before acknowledgement and verified both the first save's new title and the reopened draft's new method in the stored record.
