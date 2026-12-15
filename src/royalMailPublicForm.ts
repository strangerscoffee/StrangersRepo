interface PublicFormInput {
  url: string;
  tracker: string;
  trackingNumber: string;
  selectors: { reference: string; statusIcon: string; statusHeading: string; postcode: string; gate: string };
  viewport: { width: number; height: number };
  timeoutMs: number;
}

/** Cloudflare Browser Run receives a self-contained function. Result evidence is checked by the Worker. */
export function royalMailPublicFormScript(input: PublicFormInput): string {
  return `async ({ page }) => {\nconst input = ${JSON.stringify(input)};\n` + String.raw`
    const { url, tracker, trackingNumber, selectors, viewport, timeoutMs } = input;
    const deadline = Date.now() + timeoutMs;
    const formSelector = "#rml_track_and_trace form.track-and-trace-form";
    const fieldSelector = "input#barcode-input[type=text]";
    const buttonSelector = "button#submit[type=submit]";
    const cookieBannerSelector = "#truste-consent-track #truste-consent-content";
    const declineSelector = "#truste-consent-track button#truste-consent-required";
    const allowed = new Set([url, tracker, tracker + "#/"]);
    const origin = new URL(tracker).origin;
    const blockedTitle = /access denied|just a moment|pardon our interruption|verify (?:you|your)|are you (?:a )?(?:robot|human)|captcha|security check/i;
    const area = [selectors.reference, selectors.statusIcon, selectors.postcode, selectors.gate, selectors.statusHeading];
    let navigation = { status: 0, headers: {} };
    let redirecting = false;
    let restriction;

    await page.setViewportSize(viewport);
    page.on("response", response => {
      const responseUrl = new URL(response.url());
      const request = response.request();
      const onCarrier = responseUrl.origin === origin;
      let mainDocument = false;
      if (onCarrier && request.isNavigationRequest()) {
        try { mainDocument = request.frame() === page.mainFrame(); } catch { /* No page frame for this response. */ }
      }
      const trackingFetch = onCarrier && /track|parcel/i.test(responseUrl.pathname) &&
        ["xhr", "fetch"].includes(request.resourceType());
      if (!mainDocument && !trackingFetch) return;
      const status = response.status();
      const responseHeaders = response.headers();
      const headers = Object.fromEntries(["retry-after", "cf-mitigated"]
        .filter(name => responseHeaders[name]).map(name => [name, responseHeaders[name]]));
      if (mainDocument) {
        navigation = { status, headers };
        redirecting = [301, 302, 303, 307, 308].includes(status) && !!responseHeaders.location;
      }
      if ([401, 403, 429, 451].includes(status) || (status === 503 && headers["retry-after"]) ||
          headers["cf-mitigated"] === "challenge") restriction ??= { status, headers };
    });

    const snapshot = async () => {
      const view = await page.evaluate(({ area, formSelector, fieldSelector, buttonSelector, cookieBannerSelector, declineSelector }) => {
        function box(element) {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          const visible = rect.width > 0 && rect.height > 0 && element.getClientRects().length > 0 &&
            style.visibility === "visible" && style.opacity !== "0" &&
            (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true);
          return { width: visible ? rect.width : 0, height: visible ? rect.height : 0, left: rect.left, top: rect.top };
        }
        const shown = element => element && box(element).width > 0;
        function bounded(value) {
          if (value.length > 256) throw new Error("Ambiguous tracking view");
          return value;
        }
        const result = area.map((selector, index) => {
          const matches = document.querySelectorAll(selector);
          if (matches.length > 6) throw new Error("Ambiguous tracking view");
          return { selector, results: Array.from(matches, element => ({
            ...box(element),
            text: index === 0 || index === 4 ? bounded((element.innerText ?? element.textContent ?? "").trim()) : "",
            attributes: index === 1 && element.hasAttribute("alt")
              ? [{ name: "alt", value: bounded(element.getAttribute("alt")) }] : [],
          })) };
        });
        const forms = document.querySelectorAll(formSelector);
        const form = forms.length === 1 ? forms[0] : null;
        const fields = form?.querySelectorAll(fieldSelector);
        const buttons = form?.querySelectorAll(buttonSelector);
        const field = fields?.length === 1 ? fields[0] : null;
        const button = buttons?.length === 1 ? buttons[0] : null;
        const label = field?.labels?.length === 1 ? field.labels[0] : null;
        const target = button?.getAttribute("formtarget") ?? form?.getAttribute("target");
        const action = button?.getAttribute("formaction") ?? form?.getAttribute("action");
        let samePage = !action;
        if (action) {
          try {
            const destination = new URL(action, window.location.href);
            samePage = destination.origin === window.location.origin && destination.pathname === window.location.pathname;
          } catch { /* An unrecognized action is never used. */ }
        }
        const normalized = value => (value || "").replace(/\s+/g, " ").trim();
        const recognized = !!form && shown(field) && shown(button) && shown(label) && field.form === form &&
          button.form === form && form.contains(label) && (!target || target === "_self") && samePage &&
          /^(?:your )?reference number\s*\*?$/i.test(normalized(label.textContent)) &&
          normalized(button.textContent).toLowerCase() === "track your delivery";
        const enabled = element => !element.matches(":disabled") && element.getAttribute("aria-disabled") !== "true";
        const banners = Array.from(document.querySelectorAll(cookieBannerSelector)).filter(shown);
        const declines = document.querySelectorAll(declineSelector);
        const decline = declines.length === 1 ? declines[0] : null;
        const canDecline = banners.length === 1 && shown(decline) && enabled(decline) &&
          banners[0].closest("#truste-consent-track") === decline.closest("#truste-consent-track") &&
          normalized(decline.textContent) === "Decline all";
        return { url: window.location.href, title: bounded(document.title), result,
          fieldValue: recognized && enabled(field) && !field.readOnly ? bounded(field.value) : null,
          submitEnabled: recognized && enabled(button), banner: banners.length ? canDecline ? "decline" : "blocked" : "none" };
      }, { area, formSelector, fieldSelector, buttonSelector, cookieBannerSelector, declineSelector }).catch(() => null);
      return view ?? { url: page.url(), title: "", result: [], fieldValue: null, submitEnabled: false, banner: "blocked" };
    };

    const nodes = (view, selector) => view.result.find(row => row.selector === selector)?.results ?? [];
    const visible = items => items.some(node => node.width > 0 && node.height > 0);
    const hasReference = view => visible(nodes(view, selectors.reference));
    const resultVisible = view => !redirecting && hasReference(view) &&
      (nodes(view, selectors.statusIcon).some(node => visible([node]) && node.attributes[0]?.value?.trim()) ||
       nodes(view, selectors.statusHeading).some(node => visible([node]) && node.text));
    const cannotProceed = view => !allowed.has(view.url) || !!restriction || (navigation.status !== 200 && !redirecting) ||
      blockedTitle.test(view.title) || visible(nodes(view, selectors.postcode)) ||
      nodes(view, selectors.gate).some(frame =>
        Math.min(viewport.width, frame.left + frame.width) - Math.max(0, frame.left) >= 200 &&
        Math.min(viewport.height, frame.top + frame.height) - Math.max(0, frame.top) >= 70);
    const eligible = view => view.fieldValue === "" || view.fieldValue === trackingNumber;
    const done = view => cannotProceed(view) || resultVisible(view);
    const finish = view => ({ success: true, result: view.result,
      meta: { ...(restriction ?? navigation), finalUrl: view.url, title: view.title } });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeLeft(deadline, 15000) }).catch(() => null);
    const formDeadline = Math.min(deadline - 12000, Date.now() + 12000);
    const directResultDeadline = Date.now() + 6500;
    const canAct = view => !redirecting && !cannotProceed(view) && !hasReference(view) && eligible(view) &&
      (view.url !== url || Date.now() >= directResultDeadline);
    const canDecline = view => canAct(view) && view.banner === "decline";
    const canFill = view => canAct(view) && view.banner === "none" && view.fieldValue === "";
    const canSubmit = view => canAct(view) && view.banner === "none" && view.fieldValue === trackingNumber && view.submitEnabled;
    let declined = false;
    let filled = false;
    let view = await snapshot();
    while (!done(view) && !hasReference(view) && Date.now() < formDeadline) {
      if (!declined && canDecline(view)) {
        // Only use the carrier's ordinary optional-cookie preference.
        const decline = await readyControl(declineSelector, view.url, canDecline);
        if (decline) {
          declined = true;
          await decline.click({ timeout: timeLeft(formDeadline, 1000) }).catch(() => {});
        }
      } else if (!filled && canFill(view)) {
        const field = await readyControl(formSelector + " " + fieldSelector, view.url, canFill);
        if (field) {
          filled = await field.fill(trackingNumber, { timeout: timeLeft(formDeadline, 1000) }).then(() => true, () => false);
        }
      } else if (canSubmit(view)) {
        const submit = await readyControl(formSelector + " " + buttonSelector, view.url, canSubmit);
        if (submit) {
          // Even a failed click can have dispatched a request. Observe the result once.
          await submit.click({ timeout: timeLeft(formDeadline, 1500) }).catch(() => {});
          return waitForResult();
        }
      }
      view = await nextSnapshot(formDeadline);
    }
    if (!done(view) && hasReference(view)) return waitForResult();
    return finish(view);

    async function readyControl(selector, expectedUrl, allowedAction) {
      try {
        // Trial checks actionability without sending a click. Hold the element across the recheck
        // so a navigation cannot retarget the action to a new document.
        const documentResponse = navigation;
        const control = await page.locator(selector).elementHandle({ timeout: timeLeft(formDeadline, 500) });
        await control.click({ trial: true, timeout: timeLeft(formDeadline, 500) });
        const current = await snapshot();
        if (current.url !== expectedUrl || !allowedAction(current)) return;
        const stillOnPage = await control.evaluate((element, url) =>
          element.isConnected && element.ownerDocument.location.href === url, expectedUrl);
        if (stillOnPage && navigation === documentResponse && !restriction && Date.now() < formDeadline) return control;
      } catch { /* The control may have been replaced or temporarily covered. */ }
    }

    async function waitForResult() {
      const end = Math.min(deadline, Date.now() + 15000);
      let latest = await snapshot();
      while (!done(latest) && Date.now() < end) latest = await nextSnapshot(end);
      return finish(latest);
    }

    function timeLeft(end, max) {
      return Math.max(1, Math.min(max, end - Date.now()));
    }

    async function nextSnapshot(end) {
      await new Promise(resolve => setTimeout(resolve, timeLeft(end, 250)));
      return snapshot();
    }
  }`;
}
