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
