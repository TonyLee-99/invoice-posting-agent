import { expect, test } from "@playwright/test";
import path from "node:path";

const IMG = path.resolve(import.meta.dirname, "../../../docs/img");

test("review queue: an edit changes the content hash, approval binds the new hash, worker posts, posted invoice is read-only", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("queue")).toBeVisible();
  // The clerk corrects the invoice; four-eyes means a different person (the approver) approves it.
  await page.getByTestId("acting-as").locator("select").selectOption("clerk");
  await expect(page.getByTestId("queue")).toBeVisible();
  await page.getByRole("button", { name: /needs review/i }).click();
  const first = page.locator("[data-testid^=row-]").first();
  await first.click();
  await expect(page.getByTestId("status")).toHaveText(/NEEDS REVIEW/);
  await expect(page.getByTestId("edited-dueDate")).toContainText("maria.ap"); // a person's value is marked, not scored
  await page.waitForTimeout(1200); // let the document render for the screenshot
  await page.screenshot({ path: `${IMG}/review-queue.png` });

  // Edit a field: approval binding means the content hash changes and a fresh approval is required.
  const hashBefore = await page.locator(".hash").textContent();
  await page.getByTestId("field-dueDate").fill("2027-01-15");
  await page.getByTestId("save").click();
  await expect(page.locator(".hash")).not.toHaveText(hashBefore ?? "");
  await expect(page.getByTestId("status")).toHaveText(/NEEDS REVIEW/);

  // The seeded demo has maria.ap (approver) correcting this invoice earlier: four-eyes covers every edit, not only
  // the latest one, so she is refused even though the clerk edited after her. The controller, who edited nothing, approves.
  await page.getByTestId("acting-as").locator("select").selectOption("approver");
  await expect(page.getByTestId("status")).toHaveText(/NEEDS REVIEW/);
  await page.getByTestId("approve").click();
  await expect(page.getByTestId("error")).toContainText(/you edited this invoice/);
  await expect(page.getByTestId("status")).toHaveText(/NEEDS REVIEW/);
  await page.getByTestId("acting-as").locator("select").selectOption("controller");
  await expect(page.getByTestId("status")).toHaveText(/NEEDS REVIEW/);
  await page.getByTestId("approve").click();
  await expect(page.getByTestId("status")).toHaveText(/APPROVED|POSTING|POSTED/);
  // The worker loop posts it to the QBO emulator within a few seconds.
  for (let i = 0; i < 20; i++) {
    await page.reload();
    if (/POSTED/.test((await page.getByTestId("status").textContent()) ?? "")) break;
    await page.waitForTimeout(1000);
  }
  await expect(page.getByTestId("status")).toHaveText(/POSTED/);
  await expect(page.getByTestId("posting")).toContainText("QBO Bill");
  await expect(page.getByTestId("field-dueDate")).toBeDisabled(); // corrections after posting happen in the ledger
  await page.screenshot({ path: `${IMG}/posted-detail.png` });

  await page.getByRole("link", { name: "Audit log" }).first().click();
  await expect(page.getByTestId("audit-table")).toContainText("rematch after edit");
  await page.screenshot({ path: `${IMG}/audit-log.png` });
});

test("recovery queue shows the manually keyed duplicate with its evidence", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^recovery/i }).click();
  const rows = page.locator("[data-testid^=row-]");
  await expect(rows.first()).toBeVisible(); // the demo always seeds one manually keyed duplicate
  await rows.first().click();
  await expect(page.getByTestId("posting")).toContainText("recovery");
  await page.screenshot({ path: `${IMG}/recovery.png` });
});
