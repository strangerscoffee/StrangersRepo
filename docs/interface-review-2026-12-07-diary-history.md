# Kitchen Diary History review, 7 December 2026

The review started at `4bf816d` with a signed-in owner and an API fixture updating the same Roastery diary day. History was opened through More at 390 × 844 and the desktop sidebar at 1440 × 844.

A live correction to a Problems & changes note removed keyboard focus from its exception row at both widths. When the correction arrived, History rebuilt every exception, so pressing Enter no longer opened the selected day. History now keeps the same row by site, date and exception type or temperature unit. If that exception clears, focus goes to its date in the calendar, or to the History heading when the date is no longer available.

The Chromium regression covers a problem note changing and then clearing while a fridge reading remains out of range on the same date. It checks that pressing Enter from the fallback opens the original diary day. A removed freezer reading on that day stays out of the exceptions. The fixture covers the last four weeks at a fixed date and uses local test records.
