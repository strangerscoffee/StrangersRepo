# Consumer account details review, 7 December 2026

The review started at `e59acaa` with packaged browser assets `564de4ada7a5ee080c5f`. The fixture opened My account from the consumer home page and chose Account details. Chromium ran at 390 × 844 with touch enabled and at 1440 × 900.

- Entering a new street address and collection café, opening Orders, and using browser Back triggered account verification. When that request failed, retrying as the same shopper loaded their saved address and delivery preferences, discarding the draft. Retrying as a different shopper showed their own details.
- If a profile save returned before an older account check, the account showed the successful save next to the previous name in its greeting.
- Submitting Save details with Enter disabled the form during the request. When the request failed, the form retained the edited details, but focus fell to the document body. Pressing Enter again sent no request. Tab moved to the footer home link, and Shift+Tab from there returned to Save details.
- When a keyboard user activated Try again after a failed account check, focus fell to the document body. After a successful retry, Tab reached Orders. After a signed-out response, Tab reached the sign-in email field. After another failed response, Tab skipped the restored Try again button and moved to the footer home link.

The independent packaged check on `5ce2f6d` (release `f24aa6ad434222f0bb1b`) recovered the draft address and café for the same session. A different session displayed its own address and email, and a signed-out response cleared the draft and opened sign-in. A delayed account response left the new greeting and save confirmation in place.

On `b8bfa59` (release `cac1634f1acaa47f5a88`), Save details kept focus through a failed save, and Enter retried. Enter during the first request sent no duplicate write, and the profile fields stayed disabled while saving. Moving focus to Orders while the save was pending kept focus there when the response arrived. A retry with a changed name, postcode and café sent the updated values and displayed the normalized postcode.

The final check on `4353927` (release `992d1f1c3c585fcf7f76`) kept Try again focused while verification was pending and suppressed duplicate activation. A successful check focused Saved details, and Tab reached Full name. A signed-out response focused Sign in, and Tab reached Email address. A repeated failure left Try again focused and ready for Enter. Moving focus to the header home link while verification was pending kept it there when the account returned.

The final package passed all 14 profile scenarios and all eight verification-focus scenarios across the two viewports. Six selected consumer browser regressions and both asset builds passed in the isolated checkout. The device checks used Chromium viewports, with physical devices and assistive technology outside this review.
