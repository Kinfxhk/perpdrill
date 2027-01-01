import { expect, test } from "@playwright/test";

test("opens setup even when the browser blocks access to local storage", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
  });
  await page.goto("/");
  await expect(page.locator("#setup-market")).toBeVisible();
});

test("the ticket previews cross margin and the selected close fraction's fee", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("perpdrill.lang", "en");
    localStorage.setItem("perpdrill.setup", JSON.stringify({ seed: 42 }));
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Start backtest", exact: true }).click();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const ticket = page.locator(".workspace > .ticket");
  await ticket.getByRole("button", { name: "Cross", exact: true }).click();
  const risk = ticket.locator(".ticket-pin .quote-row");
  const preview = await risk.allTextContents();
  await ticket.getByRole("button", { name: "Buy / Long", exact: true }).click();
  await expect(risk).toHaveText(preview);
  // At 25% power, 10x leverage and 25 bps impact, free cash keeps 99% of the cushion.
  await expect(ticket.getByRole("meter")).toHaveAttribute("aria-valuenow", "99");
  await ticket.getByRole("group", { name: "Close fraction" }).getByText("25%").click();
  // Quarter of $2,500 / (1/10 + 0.0005) notional, adjusted for both fills, at 5 bps.
  await expect(ticket.locator(".quote-row").filter({ hasText: "Est. Fee" })).toContainText("3.09");
});

test("cancelling one limit preserves its working and filled same-bar siblings", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("perpdrill.lang", "en");
    localStorage.setItem("perpdrill.setup", JSON.stringify({ seed: 42, rulesMode: "none" }));
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Start backtest", exact: true }).click();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const ticket = page.locator(".workspace > .ticket");
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  for (const price of ["100000", "1", "2"]) {
    await ticket.locator("#order-price").fill(price);
    await ticket.getByRole("button", { name: "Place order" }).click();
  }
  const orders = ticket.locator(".order-row");
  await expect(orders).toHaveCount(3);
  await orders.last().getByRole("button", { name: "Cancel" }).click();
  await expect(orders).toHaveCount(2);

  // Only the first limit is marketable at the next open.
  await page.getByRole("button", { name: "Step forward" }).click();
  const add = ticket.getByRole("button", { name: "Add", exact: true });
  await expect(add).toBeVisible();
  await page.getByRole("button", { name: "Open orders (1)" }).click();
  await page.locator(".blotter").getByRole("button", { name: "Cancel" }).click();
  await expect(orders).toHaveCount(0);
  await expect(add).toBeVisible();
});
