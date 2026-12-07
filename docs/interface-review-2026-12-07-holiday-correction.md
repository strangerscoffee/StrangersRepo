# Rota holiday award corrections, 7 December 2026

On `6396d0b`, a manager selected Pat Parttime in Holiday management, opened an existing extra-hours award and submitted a correction. While the write was pending, the manager dismissed the correction and edited the default leave-year start in Policy & limits. The successful write closed the policy form and discarded its draft. The new browser regression reproduced this against the starting revision with the real write held until the policy field had changed.

A completed correction closes its own dialog and uses Rota’s existing deferred refresh if another dialog is open. Dismissing the correction returns focus to its award button. The mobile check uses touch at 390 × 844 and confirms that the policy draft and focused field survive the success confirmation. On closing the policy form, Pat stays selected and the corrected 16-day balance appears. The desktop check at 1440 × 980 injects a write failure and confirms that retrying keeps the reason and completes the correction.

An independent check at 390 × 850 and 1280 × 850 confirmed that a validation error kept the entered reason. During the retry, the manager selected a different employee and changed the bank-holiday policy. The simulated late success preserved the later policy form and its draft.

Typecheck and the browser asset build passed. All nine accrual API and calculation checks passed. All 52 Chromium checks passed across the holiday accrual, rota leave and mobile rota leave suites with fictional fixture accounts. A focused rerun confirmed that the browser loaded the correction code from release `15598603ea3229c05599`. Physical phone and Safari checks remain outside this pass.
