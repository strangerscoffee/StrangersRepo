---
name: interface-review-loop
description: Run a repeatable desktop and mobile interface audit of the Strangers staff, admin, wholesale and consumer sites. Use when asked to keep finding, reproducing and fixing workflow issues.
---

# Strangers interface review loop

Use GPT-6.2 Astra to coordinate and review ongoing interface work, and GPT-6.2 Sol to implement code changes.

1. **Look.** Check the current branch, its recent commits and the last review. Pick a workflow or state with little recent coverage. Follow a real task from its normal entry point on a phone and a desktop. Different reviewers can cover independent sites in parallel.
2. **Check.** Use the existing browser fixtures and sample accounts. Record the user's action, the actual outcome and the expected outcome. For an intermittent problem, control the order of responses in the fixture and reproduce the failure on the starting revision. For a visual improvement, capture the affected viewport and interaction state.
3. **Fix or upgrade.** Change the component that owns the behavior. Preserve the user's current record, edits and keyboard position where appropriate. Add a regression to the relevant existing suite when it would have caught the defect.
4. **Look again.** Give another reviewer the workflow and expected behavior. Have them vary one condition that could invalidate the first fix, such as switching records before a save returns, reopening a page after the catalogue changes, or retrying after a failed read. Reproduce and repair any new finding, then repeat this step.
5. **Verify and continue.** Run the affected suites, typecheck and build the affected sites. Exercise the packaged UI. Record the verified fixes, coverage and remaining gaps in the review so the next pass can start with a different workflow. A clean probe is a valid result. Keep review changes on the working branch until deployment is requested.

When deploying a reviewed change, follow the [deployment version reporting requirements](../../../README-deploy.md#report-the-deployed-version) and include the verified live version and build in the final update.

## Where to start

| Workflow | Existing browser coverage |
| --- | --- |
| Staff shifts and holiday awards | `test/holiday-accrual.e2e.test.mjs` |
| Kitchen Diary checks and history | `test/diary-prove-save.e2e.test.mjs`, `test/diary-demand.e2e.test.mjs` |
| Staff order preparation and dispatch | `test/staff-orders.e2e.test.mjs` |
| Admin settings and customers | `test/admin-settings.e2e.test.mjs`, `test/customers-navigation.e2e.test.mjs` |
| Wholesale basket and account | `test/wholesale-basket-collection.e2e.test.mjs`, `test/wholesale-invoice-pagination.e2e.test.mjs` |
| Consumer shop, account and checkout | `test/consumer-storefront.e2e.test.mjs`, `test/public-shop.e2e.test.mjs` |

Run a focused file with `node --test test/<file>.e2e.test.mjs` in the repo's configured Node and Playwright environment. The build commands are `npm run build` and `npm run build:retail-preview`. If an existing local build masks a source edit, compare the served asset with the edited file and test in an isolated checkout or rebuild.
