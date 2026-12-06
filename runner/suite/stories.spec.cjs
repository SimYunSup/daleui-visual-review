const {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} = require("node:fs");
const { test, expect } = require("@playwright/test");
const { entries } = JSON.parse(readFileSync("/dist/index.json", "utf8"));
const AXE = require.resolve("axe-core");
const A11Y = "/results/a11y";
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
mkdirSync(A11Y, { recursive: true });

// Accessibility results never decide the visual test; a story whose axe run fails gets no file.
async function audit(page, id) {
  try {
    await page.addScriptTag({ path: AXE });
    const violations = await page.evaluate(async () => {
      const { violations } = await window.axe.run("#storybook-root", {
        resultTypes: ["violations"],
      });
      return violations.map(({ id, impact, help, helpUrl, nodes }) => ({
        id,
        impact: impact ?? null,
        help,
        helpUrl,
        nodes: nodes.length,
      }));
    });
    writeFileSync(`${A11Y}/${id}.json`, JSON.stringify({ violations }));
  } catch (error) {
    console.warn(`axe failed for ${id}: ${error}`);
  }
}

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
    try {
      await expect(page).toHaveScreenshot(`${id}.png`);
    } finally {
      await audit(page, id);
    }
  });
}
