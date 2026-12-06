const { existsSync, readFileSync } = require("node:fs");
const { test, expect } = require("@playwright/test");
const { entries } = JSON.parse(readFileSync("/dist/index.json", "utf8"));
// The poller lists the stories a PR can affect; without the list every story is captured.
const only = existsSync("/results/only.json")
  ? new Set(JSON.parse(readFileSync("/results/only.json", "utf8")))
  : undefined;
const stories = Object.values(entries).filter(
  (entry) => entry.type === "story" && (!only || only.has(entry.id)),
);
if (!stories.length) throw new Error("Storybook contains no stories");
if (only && stories.length !== only.size)
  throw new Error("Story filter names unknown stories");
for (const { id } of stories) {
  test(id, async ({ page }) => {
    const response = await page.goto(
      `/iframe.html?id=${encodeURIComponent(id)}&viewMode=story`,
    );
    expect(response?.ok(), "Storybook frame loaded").toBe(true);
    const body = page.locator("body");
    await expect(body).toHaveClass(/\bsb-show-main\b/);
    await expect(page.locator("#storybook-root")).toBeAttached();
    await page.evaluate(() => document.fonts.ready);
    await expect(page).toHaveScreenshot(`${id}.png`);
  });
}
