import { expect, test, type Page } from "@playwright/test";

async function checkToolbars(page: Page, panes: number) {
  await expect(page.locator(".chart-toolbar")).toBeVisible();
  await expect(page.locator(".replay-controls")).toBeVisible();
  await expect(page.locator(".chart-pane")).toHaveCount(panes);
  await expect(page.locator(".pane-toolbar")).toHaveCount(panes);
  await expect(page.locator(".chart-svg")).toHaveCount(panes);
  const issues = await page.evaluate(() => {
    const errors: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) errors.push("root overflow");
    for (const bar of document.querySelectorAll(
      ".chart-toolbar, .pane-toolbar, .replay-controls",
    )) {
      const bounds = bar.getBoundingClientRect();
      const items = Array.from(bar.children).filter((item) => item.getClientRects().length > 0);
      if (!items.length) errors.push(bar.className + " is empty");
      for (const [index, item] of items.entries()) {
        const rect = item.getBoundingClientRect();
        const label = bar.className + " " + item.className;
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          rect.left < Math.max(0, bounds.left) - 0.5 ||
          rect.right > Math.min(innerWidth, bounds.right) + 0.5 ||
          rect.top < Math.max(0, bounds.top) - 0.5 ||
          rect.bottom > Math.min(innerHeight, bounds.bottom) + 0.5
        )
          errors.push(label + " outside toolbar or viewport");
        if (item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1)
          errors.push(
            `${label} clipped (${item.scrollWidth}×${item.scrollHeight} in ${item.clientWidth}×${item.clientHeight})`,
          );
        for (const sibling of items.slice(index + 1)) {
          const other = sibling.getBoundingClientRect();
          if (
            rect.left < other.right &&
            rect.right > other.left &&
            rect.top < other.bottom &&
            rect.bottom > other.top
          )
            errors.push(label + " overlaps " + sibling.className);
        }
      }
    }
    return errors;
  });
  expect.soft(issues).toEqual([]);
}

for (const [locale, lang] of [
  ["en", "en"],
  ["zh-HK", "zh-Hant"],
] as const) {
  test.describe(locale, () => {
    test.use({ locale });
    for (const [width, height] of [
      [1280, 800],
      [1366, 768],
      [1440, 900],
      [320, 568],
      [390, 844],
      [844, 390],
    ] as const) {
      test(`fits single and split chart toolbars at ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.addInitScript(
          (language) => localStorage.setItem("perpdrill.lang", language),
          lang,
        );
        await page.goto("/");
        await expect(page.locator("html")).toHaveAttribute("lang", lang);
        expect
          .soft(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          .toBe(true);
        await page.locator("#setup-seed").fill("4294967295");
        await page.locator(".setup-start").click();
        await page.locator(".replay-controls button").first().click();
        await expect(page.locator(".split-toggle")).toBeVisible();
        await checkToolbars(page, 1);
        await page.locator(".split-toggle").click();
        await checkToolbars(page, 2);
      });
    }
  });
}
