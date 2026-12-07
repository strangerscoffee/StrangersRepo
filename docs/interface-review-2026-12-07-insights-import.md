# Admin Insights report imports, 7 December 2026

On `f5a750f`, an administrator opened Wholesale → Insights → Data & export → Import QuickBooks history and chose an Excel report, then a CSV before the workbook finished reading. On a 1280 × 900 desktop and a 390 × 844 phone, the older workbook replaced the newer preview. When the CSV was invalid, the older result also enabled Import. When the administrator closed the first dialog and chose a different file in a new dialog, the preview showed the old workbook’s 296 lines and £32,609 while the request sent the new CSV’s three rows worth £168.

The chooser now accepts parse results only for the current selection in the open dialog. The preview identifies the selected file by name, including long filenames on phone. After submission, the file control locks and every batch uses the submitted report. The regression exercises a 501-line CSV against the local Worker and checks the two request offsets, row counts, filenames and shared import ID.

An independent reviewer repeated the close-and-reopen sequence on phone and desktop and checked the request payload against the displayed CSV. A separate check held a real successful write on desktop and injected a failed write on phone. Both previously displaced the replacement file’s preview. After the fix the new file remained ready to import in each case.

A phone retry after a temporary failure opened product matching for the submitted file. An independent session-boundary check held the first response of a 501-line import after the local database write. Clearing the Admin session stopped the remaining one-line batch and kept product matching closed. The first 500 rows had already been accepted.

Typecheck, the asset build and all 20 Insights API and calculation tests passed. All nine packaged browser checks passed across Wholesale Insights and the neighboring QuickBooks accounting report suites. The phone and desktop checks loaded the Admin script from packaged release `130f29011d88fd232503`. Browser coverage used Chromium with fixture accounts and emulated phone and tablet viewports. Physical devices and Safari remain unverified.
