// Preview orders are available to admins through the Any status filter.
export async function showAllOrderStatuses(page) {
  await page.getByRole("heading", { name: "Order queue", exact: true }).waitFor();
  const selector = page.getByRole("combobox", { name: "Order status", exact: true });
  if (await selector.isVisible()) await selector.selectOption("all");
  else await page.locator('[data-act="wh-status"][data-id="all"]').click();
}
