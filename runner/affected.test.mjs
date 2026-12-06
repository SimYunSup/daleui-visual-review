import assert from "node:assert/strict";
import test from "node:test";
import { affectedStories } from "./affected.mjs";

const STORIES = "/virtual:/@storybook/builder-vite/storybook-stories.js";
const stats = {
  modules: [
    { id: "./src/components/Icon/Icon.tsx", reasons: [] },
    {
      id: "./src/components/Button/Button.tsx",
      reasons: [
        { moduleName: "./src/components/Button/Button.stories.tsx" },
        { moduleName: "./src/components/Card/Card.tsx" },
      ],
    },
    {
      id: "./src/components/Card/Card.tsx",
      reasons: [{ moduleName: "./src/components/Card/Card.stories.tsx" }],
    },
    {
      id: "\0./src/assets/GitHub.svg?react",
      reasons: [{ moduleName: "./src/components/Footer/Footer.tsx" }],
    },
    {
      id: "./src/components/Footer/Footer.tsx",
      reasons: [{ moduleName: "./.storybook/preview.tsx" }],
    },
    ...["Button", "Card", "Icon"].map((name) => ({
      id: `./src/components/${name}/${name}.stories.tsx`,
      reasons: [{ moduleName: STORIES }],
    })),
    { id: STORIES, reasons: [] },
  ],
};
const entries = Object.fromEntries(
  [
    ["button--primary", "Button"],
    ["button--secondary", "Button"],
    ["card--default", "Card"],
    ["icon--default", "Icon"],
  ].map(([id, name]) => [
    id,
    {
      type: "story",
      id,
      importPath: `./src/components/${name}/${name}.stories.tsx`,
    },
  ]),
);
const select = (changed, graph = stats) =>
  affectedStories({ stats: graph, entries, changed });

test("traces a changed component through importers to every dependent CSF file", () => {
  assert.deepEqual(
    select([
      "src/components/Button/Button.tsx",
      "src/components/Button/Button.test.tsx",
      "README.md",
    ]),
    {
      stories: new Set([
        "button--primary",
        "button--secondary",
        "card--default",
      ]),
    },
  );
  assert.deepEqual(select(["src/components/Card/Card.stories.tsx"]), {
    stories: new Set(["card--default"]),
  });
  assert.deepEqual(select([".github/workflows/integration.yml"]), {
    stories: new Set(),
  });
  for (const file of ["src/index.ts", "src/components/Gone/Gone.tsx"]) {
    assert.deepEqual(select([file]), { stories: new Set() }, file);
  }
});

test("captures everything when a change cannot be traced or applies to all stories", () => {
  for (const [changed, graph, reason] of [
    [["src/components/Icon/Icon.tsx"], { modules: "x" }, /missing or invalid/],
    [["src/components/Icon/Icon.tsx"], null, /missing or invalid/],
    [["src/tokens/colors.ts"], stats, /global file changed/],
    [["bun.lock"], stats, /global file changed/],
    [["vite.config.ts"], stats, /global file changed/],
    [["src/assets/GitHub.svg"], stats, /reaches Storybook config/],
  ]) {
    assert.match(select(changed, graph).reason, reason, changed[0]);
  }
});
