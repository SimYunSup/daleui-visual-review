import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import { isDeepStrictEqual } from "node:util";

const PREFIX = "reviews/v1";
const ATTACHMENT_ROOT = "/results/test-results/";
const INVALID_STORY_ID_CHAR = /[^a-z0-9_-]/u;
const A11Y_RULE = /^[a-z0-9-]{1,100}$/u;
const A11Y_IMPACTS = new Set(["minor", "moderate", "serious", "critical"]);
const A11Y_HELP_URL = /^https:\/\/dequeuniversity\.com\/[!#-~]{0,500}$/u;
const A11Y_MAX_BYTES = 1 << 20;
const STORYBOOK_SEGMENT = /^[\w@+~.-]{1,200}$/u;
const STORYBOOK_MAX_FILES = 1000;
const STORYBOOK_UPLOADS = 4;
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

// axe results come from a page running PR code, so only well-formed fields pass through.
function a11yViolations(value) {
  if (!Array.isArray(value) || value.length > 500) return undefined;
  const seen = new Set();
  const list = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !A11Y_RULE.test(item.id) ||
      seen.has(item.id) ||
      !(item.impact === null || A11Y_IMPACTS.has(item.impact)) ||
      typeof item.help !== "string" ||
      item.help.length > 1000 ||
      typeof item.helpUrl !== "string" ||
      !A11Y_HELP_URL.test(item.helpUrl) ||
      !Number.isSafeInteger(item.nodes) ||
      item.nodes < 0
    ) {
      return undefined;
    }
    seen.add(item.id);
    const { id, impact, help, helpUrl, nodes } = item;
    list.push({ id, impact, help, helpUrl, nodes });
  }
  return list;
}

// Per-story axe results the capture suite writes as `<dir>/<story>.json`. A story whose axe run
// failed, or whose result is malformed, has no entry: it was not measured.
export async function readA11y(dir) {
  const records = new Map();
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return records;
    throw error;
  }
  for (const entry of entries) {
    const id = entry.name.slice(0, -5);
    if (
      !entry.isFile() ||
      extname(entry.name) !== ".json" ||
      !id ||
      INVALID_STORY_ID_CHAR.test(id)
    ) {
      continue;
    }
    const path = join(dir, entry.name);
    let violations;
    if ((await stat(path)).size <= A11Y_MAX_BYTES) {
      try {
        violations = a11yViolations((await readJson(path)).violations);
      } catch {}
    }
    if (violations) records.set(id, violations);
    else console.warn(`Ignoring invalid accessibility result: ${id}`);
  }
  return records;
}

// The baseline archive's `{ [story]: violations }` written from `readA11y` of the main capture.
export async function readBaselineA11y(path) {
  const records = new Map();
  try {
    if (!(await lstat(path)).isFile())
      throw new Error("Invalid baseline accessibility results");
  } catch (error) {
    if (error.code === "ENOENT") return records;
    throw error;
  }
  const value = await readJson(path);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid baseline accessibility results");
  for (const [id, list] of Object.entries(value)) {
    const violations = a11yViolations(list);
    if (!id || INVALID_STORY_ID_CHAR.test(id) || !violations)
      throw new Error("Invalid baseline accessibility results");
    records.set(id, violations);
  }
  return records;
}

// Relative POSIX paths of the regular files in a built Storybook. The build ran PR code, so
// symlinks are never followed (they could point at host files) and names must be plain.
export async function storybookFiles(root) {
  const files = [];
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!STORYBOOK_SEGMENT.test(entry.name))
        throw new Error(`Invalid Storybook file name: ${prefix}${entry.name}`);
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.isFile()) {
        files.push(`${prefix}${entry.name}`);
        if (files.length > STORYBOOK_MAX_FILES)
          throw new Error("Storybook has too many files");
      }
    }
  }
  await walk(root, "");
  return files.sort();
}

// Runs `action(item, slot)` over `items` with at most `limit` in flight; `slot` is stable per
// lane so each lane can own a scratch directory. Stops starting work after the first failure.
async function eachLimit(items, limit, action) {
  let next = 0;
  let failed = false;
  const lanes = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, async (_, slot) => {
      while (!failed && next < items.length) {
        try {
          await action(items[next++], slot);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  const rejected = lanes.find((lane) => lane.status === "rejected");
  if (rejected) throw rejected.reason;
}

async function exists(path, predicate) {
  try {
    return predicate(await stat(path));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const isFile = (path) => exists(path, (info) => info.isFile());
const isDirectory = (path) => exists(path, (info) => info.isDirectory());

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
  const measured = await readA11y(join(result, "a11y"));
  const baselineA11y = await readBaselineA11y(
    join(result, "baseline-a11y.json"),
  );

  // A rule is new unless the baseline capture of the same story reported it; a story without a
  // baseline measurement counts every rule as new.
  function a11y(story) {
    const violations = measured.get(story);
    if (!violations) return undefined;
    const known = new Set(
      before.has(story)
        ? (baselineA11y.get(story) ?? []).map(({ id }) => id)
        : [],
    );
    const newViolations = violations
      .map(({ id }) => id)
      .filter((id) => !known.has(id));
    return { violations, newViolations };
  }

  async function save(id, status, variants, accessibility) {
    counts[status]++;
    const entry = { id, status, images: [] };
    if (accessibility) entry.a11y = accessibility;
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
      // A visually unchanged story is listed only for accessibility regressions; its passing
      // capture matched the staged baseline, which stands in as the current screenshot.
      const accessibility = a11y(story);
      if (accessibility?.newViolations.length) {
        await save(story, "unchanged", { actual: staged }, accessibility);
      } else {
        counts.unchanged++;
      }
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
    await save(story, status, { expected, actual, diff }, a11y(story));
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

    const storybook = join(report, "storybook");
    const published = await isDirectory(storybook);
    if (published) {
      const files = await storybookFiles(storybook);
      if (!files.includes("index.html") || !files.includes("iframe.html"))
        throw new Error("Storybook build is incomplete");
      // Each lane stages through its own directory: R2 uploads mount it into a container.
      const lanes = [];
      for (let slot = 0; slot < STORYBOOK_UPLOADS; slot++) {
        lanes.push(join(work, `storybook-${slot}`));
        await mkdir(lanes[slot]);
      }
      const upload = async (file, slot) => {
        const staged = join(lanes[slot], basename(file));
        await copyFile(join(storybook, ...file.split("/")), staged);
        await r2.put(`${build}/storybook/${file}`, staged, {
          ...options,
          contentType:
            CONTENT_TYPES[extname(file).toLowerCase()] ??
            "application/octet-stream",
        });
        await rm(staged);
      };
      // One upload first so concurrent CLI runs start from a settled credential session.
      await upload(files[0], 0);
      await eachLimit(files.slice(1), STORYBOOK_UPLOADS, upload);
    }

    const manifest = join(work, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        ...summary,
        stories,
        ...(published && { storybook: true }),
      }),
    );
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
