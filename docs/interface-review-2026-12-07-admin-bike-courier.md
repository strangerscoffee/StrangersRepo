# Admin bike courier settings review, 7 December 2026

The review started at `8565cc1` and opened Admin → Wholesale → Bike courier → Edit settings on a 390 × 844 phone viewport and a 1440 × 900 desktop viewport. The fixture used fictional phone numbers and two concurrent settings edits.

- Changing the courier number while another administrator saved a template language produced a 409. Saving again sent the old version again, and recovery required discarding the draft. A conflict now loads the latest settings into an in-sheet review. Independent edits carry forward, and overlapping changes require a choice. The courier number and its consent are reviewed together. Continuing displays the merged settings, where Save settings submits them against the reviewed version.
- With a successful save response held in transit, the editor still accepted changes and closed when that response arrived, losing the later edits. Fields now stay disabled until the request finishes, with Cancel and Escape available.
- The browser regression uses real concurrent writes to exercise an independent edit followed by overlapping edits. It checks that a failed refresh can be retried, no settings are saved during review, the recipient and consent stay together, and fields lock during the final save.

Independent checks against packaged release `4b2e0067a1b3af7fb4d1` exercised the conflict and retry on phone and desktop in Chromium and WebKit. They also checked that a long template name fits the review sheet, that fields lock during a delayed save, and that a reopened editor keeps its draft when an older conflict arrives after Escape. Physical devices were outside this review.
