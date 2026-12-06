const { defineConfig } = require("@playwright/test");
module.exports = defineConfig({
  testMatch: "stories.spec.cjs",
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 20000,
  reporter: [
    ["line"],
    ["html", { outputFolder: "/results/report", open: "never" }],
  ],
  outputDir: "/results/test-results",
  snapshotPathTemplate: "/results/baseline/{arg}{ext}",
  expect: {
    toHaveScreenshot: { animations: "disabled", caret: "hide", scale: "css" },
  },
  use: {
    browserName: "chromium",
    baseURL: "http://127.0.0.1:16100",
    viewport: { width: 1280, height: 800 },
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    colorScheme: "light",
    serviceWorkers: "block",
  },
  webServer: {
    command: "node /suite/serve.cjs",
    url: "http://127.0.0.1:16100/index.json",
  },
});
