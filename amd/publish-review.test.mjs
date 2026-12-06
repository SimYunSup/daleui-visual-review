import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishReview, writeReview } from "./publish-review.mjs";

async function fixture(t) {
  const result = await mkdtemp(join(tmpdir(), "daleui-review-"));
  t.after(() => rm(result, { recursive: true, force: true }));
  const baseline = join(result, "baseline");
  const artifacts = join(result, "test-results", "capture-story");
  const report = join(result, "report");
  await mkdir(baseline);
  await mkdir(artifacts, { recursive: true });
  await mkdir(report);

  return {
    result,
    baseline,
    artifacts,
    report,
    async spec(story, status, variants = []) {
      const attachments = [];
      for (const variant of variants) {
        const name = `${story}-${variant}.png`;
        await writeFile(join(artifacts, name), name);
        attachments.push({
          name,
          path: `/results/test-results/capture-story/${name}`,
          contentType: "image/png",
        });
      }
      return { title: story, tests: [{ results: [{ status, attachments }] }] };
    },
    async review(specs, snapshots = new Set(), { screenshots } = {}) {
      await writeFile(
        join(result, "review-results.json"),
        JSON.stringify({ suites: [{ suites: [{ specs }] }] }),
      );
      const captured = new Set(specs.map(({ title }) => `${title}.png`));
      await writeReview({
        result,
        report,
        snapshots,
        screenshots: screenshots ?? captured,
        captured,
        pr: {
          number: 42,
          title: "컴포넌트 리뷰",
          head: { sha: "a".repeat(40) },
        },
        baseSha: "b".repeat(40),
        baseDigest: "c".repeat(64),
      });
      return JSON.parse(
        await readFile(join(report, "review-manifest.json"), "utf8"),
      );
    },
  };
}

test("archives actual, expected and diff images for changed, added, removed and errored stories", async (t) => {
  const { baseline, report, spec, review } = await fixture(t);
  const snapshots = new Set([
    "changed.png",
    "removed.png",
    "broken.png",
    "unchanged.png",
  ]);
  for (const name of [...snapshots, "added.png"]) {
    await writeFile(join(baseline, name), `baseline ${name}`);
  }
  const manifest = await review(
    [
      await spec("added", "failed", ["actual"]),
      await spec("broken", "timedOut"),
      await spec("changed", "failed", ["actual", "diff"]),
      await spec("unchanged", "passed"),
    ],
    snapshots,
  );

  assert.deepEqual(manifest.counts, {
    changed: 1,
    added: 1,
    removed: 1,
    error: 1,
    unchanged: 1,
  });
  assert.deepEqual(manifest.stories, [
    { id: "added", status: "added", images: ["actual"] },
    {
      id: "broken",
      status: "error",
      images: ["expected"],
      error: "스토리를 캡처하거나 비교하지 못했습니다.",
    },
    {
      id: "changed",
      status: "changed",
      images: ["expected", "actual", "diff"],
    },
    { id: "removed", status: "removed", images: ["expected"] },
  ]);
  for (const [story, image, contents] of [
    ["added", "actual", "added-actual.png"],
    ["broken", "expected", "baseline broken.png"],
    ["changed", "expected", "baseline changed.png"],
    ["changed", "actual", "changed-actual.png"],
    ["changed", "diff", "changed-diff.png"],
    ["removed", "expected", "baseline removed.png"],
  ]) {
    assert.equal(
      await readFile(
        join(report, "review-images", story, `${image}.png`),
        "utf8",
      ),
      contents,
    );
  }
});

test("an unstable new story with an actual attachment but no staged baseline remains an error", async (t) => {
  const { spec, review } = await fixture(t);
  const manifest = await review([await spec("unstable", "failed", ["actual"])]);
  assert.equal(manifest.counts.error, 1);
  assert.equal(manifest.counts.added, 0);
  assert.deepEqual(manifest.stories, [
    {
      id: "unstable",
      status: "error",
      images: ["actual"],
      error: "스토리를 캡처하거나 비교하지 못했습니다.",
    },
  ]);
});

test("rejects attachments outside the capture archive even if the path would resolve", async (t) => {
  const { result, spec, review } = await fixture(t);
  await writeFile(join(result, "private.png"), "not an attachment");
  const story = await spec("unsafe", "failed", ["actual"]);
  const [entry] = story.tests[0].results[0].attachments;
  for (const path of [
    "/results/private.png",
    "/results/test-results/../private.png",
  ]) {
    entry.path = path;
    await assert.rejects(review([story]), /Invalid screenshot attachment path/);
  }
});

test("uploads review assets before discovery, replaces older entries, and skips an identical publication", async (t) => {
  const { baseline, report, spec, review } = await fixture(t);
  await writeFile(join(baseline, "added.png"), "staged capture");
  const { stories, ...summary } = await review([
    await spec("added", "failed", ["actual"]),
  ]);
  const archive = new Map([
    [
      "index.json",
      JSON.stringify([
        ...Array.from({ length: 50 }, (_, index) => ({
          id: `old-${index}`,
          createdAt: "2000-01-01T00:00:00Z",
        })),
        { ...summary, title: "old title" },
        { ...summary, id: "older-capture", createdAt: "2001-01-01T00:00:00Z" },
      ]),
    ],
  ]);
  const calls = [];
  const r2 = {
    async get(key, path, options) {
      assert.deepEqual(options, { missingOk: true, prefix: "reviews/v1" });
      calls.push(`get ${key}`);
      if (!archive.has(key)) return false;
      await writeFile(path, archive.get(key));
      return true;
    },
    async put(key, path, options) {
      assert.deepEqual(options, { prefix: "reviews/v1" });
      calls.push(`put ${key}`);
      archive.set(key, await readFile(path, "utf8"));
    },
  };
  const build = `builds/${summary.id}`;
  await publishReview(r2, report);
  assert.deepEqual(calls, [
    "get index.json",
    `put ${build}/added/actual.png`,
    `put ${build}/manifest.json`,
    "put index.json",
  ]);
  assert.equal(archive.get(`${build}/added/actual.png`), "added-actual.png");
  assert.deepEqual(JSON.parse(archive.get(`${build}/manifest.json`)), {
    ...summary,
    stories,
  });
  const index = JSON.parse(archive.get("index.json"));
  assert.deepEqual(index[0], summary);
  assert.equal(index.filter((entry) => entry.pr === summary.pr).length, 1);
  assert.equal(index.length, 50);

  calls.length = 0;
  await publishReview(r2, report);
  assert.deepEqual(calls, ["get index.json"]);
});

test("stories skipped by affected capture count as unchanged without images", async (t) => {
  const { baseline, report, spec, review } = await fixture(t);
  const snapshots = new Set([
    "skipped-a.png",
    "skipped-b.png",
    "changed.png",
    "removed.png",
  ]);
  for (const name of [...snapshots, "added.png"]) {
    await writeFile(join(baseline, name), `baseline ${name}`);
  }
  const manifest = await review(
    [
      await spec("added", "failed", ["actual"]),
      await spec("changed", "failed", ["actual", "diff"]),
    ],
    snapshots,
    {
      screenshots: new Set([
        "skipped-a.png",
        "skipped-b.png",
        "changed.png",
        "added.png",
      ]),
    },
  );
  assert.deepEqual(manifest.counts, {
    changed: 1,
    added: 1,
    removed: 1,
    error: 0,
    unchanged: 2,
  });
  assert.deepEqual(
    manifest.stories.map(({ id, status }) => [id, status]),
    [
      ["added", "added"],
      ["changed", "changed"],
      ["removed", "removed"],
    ],
  );
  await assert.rejects(
    readFile(join(report, "review-images", "skipped-a", "expected.png")),
    { code: "ENOENT" },
  );
});

test("affected capture must not skip new stories or report uncaptured results", async (t) => {
  const { spec, review } = await fixture(t);
  const snapshots = new Set(["kept.png"]);
  await assert.rejects(
    review([await spec("kept", "passed")], snapshots, {
      screenshots: new Set(["kept.png", "new.png"]),
    }),
    /New story was not captured: new/,
  );
  await assert.rejects(
    review([await spec("ghost", "passed")], snapshots, {
      screenshots: new Set(["kept.png"]),
    }),
    /Captured story is not in the Storybook index: ghost/,
  );
});

function violation(id, impact = "serious") {
  return {
    id,
    impact,
    help: `${id} 도움말`,
    helpUrl: `https://dequeuniversity.com/rules/axe/4.14/${id}?application=axeAPI`,
    nodes: 2,
  };
}

async function writeA11y(result, story, violations) {
  await mkdir(join(result, "a11y"), { recursive: true });
  await writeFile(
    join(result, "a11y", `${story}.json`),
    JSON.stringify({ violations }),
  );
}

test("records axe results and flags rules the baseline capture did not report", async (t) => {
  const { result, baseline, report, spec, review } = await fixture(t);
  const snapshots = new Set([
    "changed.png",
    "clean.png",
    "regressed.png",
    "removed.png",
    "tampered.png",
    "unmeasured.png",
  ]);
  for (const name of [...snapshots, "added.png"]) {
    await writeFile(join(baseline, name), `baseline ${name}`);
  }
  await writeFile(
    join(result, "baseline-a11y.json"),
    JSON.stringify({
      changed: [violation("color-contrast")],
      clean: [violation("label")],
      regressed: [violation("color-contrast")],
      removed: [violation("label")],
    }),
  );
  await writeA11y(result, "added", [violation("label", null)]);
  await writeA11y(result, "changed", [
    violation("color-contrast"),
    violation("button-name", "critical"),
  ]);
  await writeA11y(result, "clean", [violation("label")]);
  await writeA11y(result, "regressed", [
    violation("color-contrast"),
    violation("image-alt"),
  ]);
  await writeA11y(result, "tampered", [
    { ...violation("label"), helpUrl: "javascript:alert(1)" },
  ]);

  const manifest = await review(
    [
      await spec("added", "failed", ["actual"]),
      await spec("changed", "failed", ["actual", "diff"]),
      await spec("clean", "passed"),
      await spec("regressed", "passed"),
      await spec("tampered", "failed", ["actual", "diff"]),
      await spec("unmeasured", "failed", ["actual", "diff"]),
    ],
    snapshots,
  );

  assert.deepEqual(manifest.counts, {
    changed: 3,
    added: 1,
    removed: 1,
    error: 0,
    unchanged: 2,
  });
  const stories = Object.fromEntries(
    manifest.stories.map((story) => [story.id, story]),
  );
  assert.deepEqual(Object.keys(stories), [
    "added",
    "changed",
    "regressed",
    "removed",
    "tampered",
    "unmeasured",
  ]);
  assert.deepEqual(stories.added.a11y, {
    violations: [violation("label", null)],
    newViolations: ["label"],
  });
  assert.deepEqual(stories.changed.a11y, {
    violations: [
      violation("color-contrast"),
      violation("button-name", "critical"),
    ],
    newViolations: ["button-name"],
  });
  // Visually unchanged but newly inaccessible: listed with the matching capture as its image.
  assert.deepEqual(stories.regressed, {
    id: "regressed",
    status: "unchanged",
    images: ["actual"],
    a11y: {
      violations: [violation("color-contrast"), violation("image-alt")],
      newViolations: ["image-alt"],
    },
  });
  assert.equal(
    await readFile(
      join(report, "review-images", "regressed", "actual.png"),
      "utf8",
    ),
    "baseline regressed.png",
  );
  for (const id of ["removed", "tampered", "unmeasured"]) {
    assert.equal(stories[id].a11y, undefined, id);
  }
});

test("a story without a baseline axe result counts every rule as new", async (t) => {
  const { result, baseline, spec, review } = await fixture(t);
  await writeFile(join(baseline, "kept.png"), "baseline kept.png");
  await writeA11y(result, "kept", [violation("region", "moderate")]);
  const manifest = await review(
    [await spec("kept", "passed")],
    new Set(["kept.png"]),
  );
  assert.deepEqual(manifest.stories[0].a11y.newViolations, ["region"]);
  assert.equal(manifest.counts.unchanged, 1);
});

test("publishes the build's Storybook after its images and before the manifest", async (t) => {
  const { baseline, report, spec, review } = await fixture(t);
  await writeFile(join(baseline, "added.png"), "staged capture");
  const { stories, ...summary } = await review([
    await spec("added", "failed", ["actual"]),
  ]);
  const storybook = join(report, "storybook");
  const files = {
    "index.html": "<!doctype html>",
    "iframe.html": "<!doctype html><div id=storybook-root></div>",
    "index.json": "{}",
    "assets/iframe-abc.js": "export {}",
    "assets/Pretendard.woff2": "font",
    "sb-manager/runtime.CSS": "body{}",
    "data.bin": "bytes",
  };
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(join(storybook, ...file.split("/").slice(0, -1)), {
      recursive: true,
    });
    await writeFile(join(storybook, ...file.split("/")), contents);
  }

  const archive = new Map();
  const calls = [];
  const types = new Map();
  const r2 = {
    async get(key) {
      calls.push(`get ${key}`);
      return false;
    },
    async put(key, path, { prefix, contentType, ...rest }) {
      assert.equal(prefix, "reviews/v1");
      assert.deepEqual(rest, {});
      calls.push(`put ${key}`);
      if (contentType !== undefined) types.set(key, contentType);
      archive.set(key, await readFile(path, "utf8"));
    },
  };
  await publishReview(r2, report);

  const build = `builds/${summary.id}`;
  const uploads = Object.keys(files).map(
    (file) => `${build}/storybook/${file}`,
  );
  assert.deepEqual(calls.slice(0, 2), [
    "get index.json",
    `put ${build}/added/actual.png`,
  ]);
  assert.deepEqual(
    calls.slice(2, -2).sort(),
    uploads.map((key) => `put ${key}`).sort(),
  );
  assert.deepEqual(calls.slice(-2), [
    `put ${build}/manifest.json`,
    "put index.json",
  ]);
  for (const [file, contents] of Object.entries(files)) {
    assert.equal(archive.get(`${build}/storybook/${file}`), contents);
  }
  assert.deepEqual(Object.fromEntries(types), {
    [`${build}/storybook/index.html`]: "text/html; charset=utf-8",
    [`${build}/storybook/iframe.html`]: "text/html; charset=utf-8",
    [`${build}/storybook/index.json`]: "application/json",
    [`${build}/storybook/assets/iframe-abc.js`]:
      "text/javascript; charset=utf-8",
    [`${build}/storybook/assets/Pretendard.woff2`]: "font/woff2",
    [`${build}/storybook/sb-manager/runtime.CSS`]: "text/css; charset=utf-8",
    [`${build}/storybook/data.bin`]: "application/octet-stream",
  });
  assert.deepEqual(JSON.parse(archive.get(`${build}/manifest.json`)), {
    ...summary,
    stories,
    storybook: true,
  });
  assert.deepEqual(JSON.parse(archive.get("index.json")), [summary]);
});

test("a Storybook without its entry pages is not published", async (t) => {
  const { baseline, report, spec, review } = await fixture(t);
  await writeFile(join(baseline, "added.png"), "staged capture");
  await review([await spec("added", "failed", ["actual"])]);
  await mkdir(join(report, "storybook"));
  await writeFile(join(report, "storybook", "index.html"), "");
  const calls = [];
  const r2 = {
    async get() {
      return false;
    },
    async put(key) {
      calls.push(key);
    },
  };
  await assert.rejects(
    publishReview(r2, report),
    /Storybook build is incomplete/,
  );
  assert.ok(
    !calls.some((key) => key.endsWith("manifest.json") || key === "index.json"),
  );
});
