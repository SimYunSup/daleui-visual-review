import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

const PREFIX = "reviews/v1";
const ATTACHMENT_ROOT = "/results/test-results/";
const INVALID_STORY_ID_CHAR = /[^a-z0-9_-]/u;

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function storyIds(filenames) {
  const ids = new Set();
  for (const filename of filenames) {
    const id = filename.slice(0, -4);
    if (extname(filename) !== ".png" || INVALID_STORY_ID_CHAR.test(id)) {
      throw new Error("Invalid Storybook story ID");
    }
    ids.add(id);
  }
  return ids;
}

function collectSpecs(sections, specs) {
  for (const section of sections) {
    for (const spec of section.specs ?? []) {
      if (specs.has(spec.title))
        throw new Error(`Duplicate Playwright story: ${spec.title}`);
      specs.set(spec.title, spec);
    }
    collectSpecs(section.suites ?? [], specs);
  }
}

async function attachment(attempt, variant, root) {
  const entry = attempt?.attachments?.find(
    (entry) =>
      entry.contentType === "image/png" &&
      entry.name.endsWith(`-${variant}.png`) &&
      entry.path,
  );
  if (!entry) return undefined;

  const parts = entry.path.slice(ATTACHMENT_ROOT.length).split("/");
  if (
    !entry.path.startsWith(ATTACHMENT_ROOT) ||
    parts.some(
      (part) =>
        !part || part === "." || part === ".." || /[\\:\u0000]/u.test(part),
    )
  ) {
    throw new Error("Invalid screenshot attachment path");
  }
  const path = await realpath(join(root, ...parts));
  const local = relative(root, path);
  if (
    !local ||
    isAbsolute(local) ||
    local === ".." ||
    local.startsWith(`..${sep}`)
  ) {
    throw new Error("Invalid screenshot attachment path");
  }
  return path;
}

// `captured` lists the screenshots Playwright ran (default: every story). Uncaptured stories
// must already have a baseline: the poller skips only stories no change can reach.
export async function writeReview({
  result,
  report,
  pr,
  baseSha,
  baseDigest,
  snapshots,
  screenshots,
  captured = screenshots,
}) {
  const run = await readJson(join(result, "review-results.json"));
  const before = storyIds(snapshots);
  const current = storyIds(screenshots);
  const tested = storyIds(captured);
  for (const story of tested) {
    if (!current.has(story))
      throw new Error(`Captured story is not in the Storybook index: ${story}`);
  }
  for (const story of current) {
    if (!tested.has(story) && !before.has(story))
      throw new Error(`New story was not captured: ${story}`);
  }
  const specs = new Map();
  collectSpecs(run.suites, specs);
  if (
    specs.size !== tested.size ||
    [...tested].some((story) => !specs.has(story))
  ) {
    throw new Error("Playwright result set does not match captured stories");
  }

  const baseline = join(result, "baseline");
  const artifacts = join(await realpath(result), "test-results");
  const counts = { changed: 0, added: 0, removed: 0, error: 0, unchanged: 0 };
  const stories = [];

  async function save(id, status, variants) {
    counts[status]++;
    const entry = { id, status, images: [] };
    if (status === "error")
      entry.error = "스토리를 캡처하거나 비교하지 못했습니다.";
    const dest = join(report, "review-images", id);
    for (const [name, source] of Object.entries(variants)) {
      if (source === undefined) continue;
      if (!entry.images.length) await mkdir(dest, { recursive: true });
      await copyFile(source, join(dest, `${name}.png`));
      entry.images.push(name);
    }
    stories.push(entry);
  }

  for (const story of [...new Set([...before, ...current])].sort()) {
    const staged = join(baseline, `${story}.png`);
    const expected = before.has(story) ? staged : undefined;
    if (!current.has(story)) {
      await save(story, "removed", { expected });
      continue;
    }
    if (!tested.has(story)) {
      counts.unchanged++;
      continue;
    }
    const { tests } = specs.get(story);
    if (tests.length !== 1)
      throw new Error(`Expected one Playwright test for story: ${story}`);
    const attempt = tests[0].results.at(-1);
    if (expected !== undefined && attempt?.status === "passed") {
      counts.unchanged++;
      continue;
    }
    const actual = await attachment(attempt, "actual", artifacts);
    const diff = await attachment(attempt, "diff", artifacts);
    let status = "error";
    if (attempt?.status === "failed" && actual !== undefined) {
      // Missing mode fails the first comparison but writes a baseline for a stable capture.
      if (expected === undefined && (await isFile(staged))) {
        status = "added";
      } else if (expected !== undefined && diff !== undefined) {
        status = "changed";
      }
    }
    await save(story, status, { expected, actual, diff });
  }

  const sha = pr.head.sha;
  const manifest = {
    id: `${pr.number}-${sha}-${baseDigest.slice(0, 20)}`,
    pr: pr.number,
    title: pr.title,
    sha,
    baseline: baseSha,
    createdAt: new Date().toISOString(),
    counts,
    stories,
  };
  await writeFile(
    join(report, "review-manifest.json"),
    JSON.stringify(manifest),
  );
}

export async function publishReview(r2, report) {
  const manifestPath = join(report, "review-manifest.json");
  const { stories, ...summary } = await readJson(manifestPath);
  const build = `builds/${summary.id}`;
  const options = { prefix: PREFIX };
  const work = await mkdtemp(join(dirname(report), ".review-"));
  try {
    const index = join(work, "index.json");
    const entries = (await r2.get("index.json", index, {
      ...options,
      missingOk: true,
    }))
      ? await readJson(index)
      : [];
    if (entries.some((entry) => isDeepStrictEqual(entry, summary))) return;

    const snapshot = join(work, "snapshot.png");
    for (const story of stories) {
      for (const variant of story.images) {
        await copyFile(
          join(report, "review-images", story.id, `${variant}.png`),
          snapshot,
        );
        await r2.put(`${build}/${story.id}/${variant}.png`, snapshot, options);
      }
    }
    const manifest = join(work, "manifest.json");
    await copyFile(manifestPath, manifest);
    await r2.put(`${build}/manifest.json`, manifest, options);

    // One entry per PR: a newer capture of the same PR replaces the older one.
    const updated = entries.filter(
      (entry) => entry.id !== summary.id && entry.pr !== summary.pr,
    );
    updated.push(summary);
    updated.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    await writeFile(index, JSON.stringify(updated.slice(0, 50)));
    await r2.put("index.json", index, options);
    console.log(`Published Cloudflare review ${summary.id}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
