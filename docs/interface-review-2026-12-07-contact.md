# Consumer contact form review, 7 December 2026

Starting at `71decdf`, Chromium followed About → Contact in the footer at 393 × 760 and 1440 × 900. On both viewports, sending a message with the keyboard disabled the fieldset and moved focus to the document body. After the response failed, the draft was still present, but pressing Enter could no longer retry. The form now keeps the controls focusable while a send is pending. The inputs are read-only, and the submit button is marked unavailable and guarded against repeat submissions. The form restores editing and submission when the result arrives, wherever the shopper moved focus.

The browser fixture recorded the first submission and dropped its response. Repeated Enter and Space during the pending request produced one submission. After the uncertainty message appeared, an Enter retry sent the same payload and idempotency key and displayed the original reference. A subsequent send initiated with Enter from the Email field kept focus there. Pressing Tab moved focus to Subject, where it stayed after a simulated service failure. All five values remained available for editing. After editing the message, the next submission used a fresh key and displayed a new reference.

The browser fixture exercised the storefront's request payloads and retry handling. The remote support service and inbox were outside this review.
