import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chown,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { affectedStories } from "./affected.mjs";
import {
  publishReview,
  readA11y,
  storybookFiles,
  writeReview,
} from "./publish-review.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = "DaleStudy/daleui";
const REMOTE = `https://github.com/${REPO}.git`;
const API = `https://api.github.com/repos/${REPO}`;
const NODE =
  "node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc";
const CAPTURE = "daleui-visual-capture:playwright-1.63.0-axe-4.14.1";
const PREFIX = "daleui/visual/v1";
const MIRROR = join(ROOT, "source.git");
const GIT = ["git", "--git-dir", MIRROR];
const LIMITS = [
  "--security-opt",
  "no-new-privileges",
  "--cap-drop",
  "ALL",
  "--memory",
  "3g",
  "--cpus",
  "2",
  "--pids-limit",
  "256",
];
const UI_PATH =
  /^(?:(?:src\/(?:components|examples|tokens|styles)|\.storybook)\/|.*\.stories\.|(?:src\/(?:preset\.ts|index\.css)|panda\.config\.ts|postcss\.config\.cjs|chromatic\.config\.json|package\.json|bun\.lock)$)/s;
const PNG_NAME = /^[A-Za-z0-9_-]+\.png$/;
// Baseline ZIP entry holding the main capture's per-story axe results.
const A11Y_ENTRY = "a11y.json";
const STORY_ID = /^[a-z0-9_-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REVIEW_PREFIX = "reviews/v1";

function start(args, { seconds, stdio, cwd, env }) {
  const child = spawn(args[0], args.slice(1), {
    stdio,
    cwd,
    env,
    timeout: seconds * 1000,
    killSignal: "SIGKILL",
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) reject(new Error(`${args[0]} terminated by ${signal}`));
      else resolve(code);
    });
  });
  return { child, done };
}

async function run(
  args,
  { seconds = 90, capture = false, allowFailure = false, input, cwd, env } = {},
) {
  const { child, done } = start(args, {
    seconds,
    cwd,
    env,
    stdio: [
      input === undefined ? "ignore" : "pipe",
      capture ? "pipe" : "inherit",
      capture ? "pipe" : "inherit",
    ],
  });
  let stdout = "",
    stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  let written;
  if (input !== undefined) {
    written = new Promise((resolve, reject) => {
      child.stdin.once("error", reject);
      child.stdin.end(input, resolve);
    });
  }
  const [code] = await Promise.all([done, written]);
  if (code && !allowFailure)
    throw new Error(
      `${args[0]} exited ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
    );
  return { code, stdout, stderr };
}

async function output(...args) {
  return (await run(args, { capture: true })).stdout.trim();
}

function checkedSha(sha) {
  if (typeof sha !== "string" || !SHA.test(sha))
    throw new Error("Unexpected GitHub SHA");
  return sha;
}

async function mainSha() {
  return checkedSha(
    (await output("git", "ls-remote", REMOTE, "refs/heads/main")).split(
      /\s+/,
    )[0],
  );
}

// The PR's test merge commit (PR changes applied to main) when GitHub has it for the current
// main; null while GitHub is recomputing it or the PR conflicts with main. Capturing the head
// alone would report every main commit missing from a stale branch as a visual change.
async function mergeSha(number, base) {
  const ref = `refs/pull/${number}/merge`;
  const [sha] = (await output("git", "ls-remote", REMOTE, ref)).split(/\s+/);
  if (!sha) return null;
  if (!(await isDirectory(MIRROR)))
    await run(["git", "init", "--bare", MIRROR], { seconds: 30 });
  await run([...GIT, "fetch", "--no-tags", "--depth=2", REMOTE, ref], {
    seconds: 120,
  });
  const parent = await output(...GIT, "rev-parse", `${checkedSha(sha)}^1`);
  return parent === base ? sha : null;
}

// Paths the PR's merge commit changes relative to main. Diffing two trees needs no merge base,
// so a depth-1 fetch of each commit suffices. --no-renames reports both sides of a rename.
async function changedFiles(base, merge) {
  await run(
    [
      ...GIT,
      "fetch",
      "--no-tags",
      "--depth=1",
      REMOTE,
      checkedSha(base),
      checkedSha(merge),
    ],
    { seconds: 120 },
  );
  const { stdout } = await run(
    [...GIT, "diff", "--name-only", "--no-renames", "-z", base, merge],
    { capture: true },
  );
  return stdout.split("\0").filter(Boolean);
}

async function* github(path) {
  let url = API + path;
  while (url) {
    const response = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "daleui-visual-poll",
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`GitHub returned ${response.status} for ${url}`);
    yield await response.json();
    url = response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1];
  }
}

async function* matchingPrs() {
  for await (const page of github("/pulls?state=open&base=main&per_page=100")) {
    for (const pr of page) {
      if (pr.head.repo?.full_name === REPO) yield pr;
    }
  }
}

async function changedUi(pr) {
  if (pr.labels.some((label) => label.name === "ui")) return true;
  for await (const page of github(`/pulls/${pr.number}/files?per_page=100`)) {
    if (
      page.some(
        (file) =>
          UI_PATH.test(file.filename) ||
          UI_PATH.test(file.previous_filename ?? ""),
      )
    )
      return true;
  }
  return false;
}

async function withTemp(action) {
  const path = await mkdtemp(join(ROOT, "tmp-"));
  try {
    return await action(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

async function exists(path, predicate) {
  try {
    const info = await stat(path);
    return predicate(info);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const isFile = (path) => exists(path, (info) => info.isFile());
const isDirectory = (path) => exists(path, (info) => info.isDirectory());
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function extractGit(sha, work) {
  const archive = start([...GIT, "archive", sha], {
    seconds: 45,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const tar = start(["tar", "-x", "-C", work], {
    seconds: 45,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const results = await Promise.allSettled([
    archive.done,
    tar.done,
    pipeline(archive.child.stdout, tar.child.stdin),
  ]);
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected") throw result.reason;
    if (result.value)
      throw new Error(
        `${i === 0 ? "git archive" : "tar"} exited ${result.value}`,
      );
  }
}

function builder(work, network, command) {
  return run(
    [
      "docker",
      "run",
      "--rm",
      "--network",
      network,
      ...LIMITS,
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=512m",
      "--user",
      "1000:1000",
      "-e",
      "HOME=/tmp",
      "-e",
      "CI=1",
      "-e",
      "STORYBOOK_DISABLE_TELEMETRY=1",
      "-v",
      `${work}:/work:Z`,
      "-w",
      "/work",
      NODE,
      "sh",
      "-ec",
      command,
    ],
    { seconds: 720 },
  );
}

async function withStorybook(sha, action, { stats = false } = {}) {
  checkedSha(sha);
  if (!(await isDirectory(MIRROR)))
    await run(["git", "init", "--bare", MIRROR], { seconds: 30 });
  await run([...GIT, "fetch", "--no-tags", "--depth=1", REMOTE, sha], {
    seconds: 120,
  });
  return withTemp(async (tmp) => {
    const work = join(tmp, "work");
    await mkdir(work);
    await extractGit(sha, work);
    await run(["chown", "-R", "1000:1000", work], { seconds: 45 });
    await builder(
      work,
      "bridge",
      "mkdir -p .build-tmp; export BUN_INSTALL_CACHE_DIR=/work/.build-cache TMPDIR=/work/.build-tmp; npm install --ignore-scripts --prefix /work/.builder @oven/bun-linux-x64@1.3.14; .builder/node_modules/@oven/bun-linux-x64/bin/bun install --frozen-lockfile --ignore-scripts",
    );
    await builder(
      work,
      "none",
      `export PATH="/work/.builder/node_modules/@oven/bun-linux-x64/bin:$PATH"; bun run panda codegen; bun run build-storybook${stats ? " --stats-json" : ""}`,
    );
    return action(join(work, "storybook-static"));
  });
}

function sameNames(a, b) {
  if (a.size !== b.size) return false;
  for (const name of a) if (!b.has(name)) return false;
  return true;
}

async function baselineNames(result) {
  const entries = await readdir(join(result, "baseline"), {
    withFileTypes: true,
  });
  const names = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || !PNG_NAME.test(entry.name))
      throw new Error(`Invalid baseline entry: ${JSON.stringify(entry.name)}`);
    names.add(entry.name);
  }
  return names;
}

// `select(dist, entries, stories)` narrows a PR capture to the returned screenshot names;
// without it (baselines) every story is captured. PR captures keep their Storybook in the report
// for publication.
function capture(sha, result, mode, image, select) {
  return withStorybook(
    sha,
    async (dist) => {
      const { entries } = await readJson(join(dist, "index.json"));
      const stories = new Set();
      for (const entry of Object.values(entries)) {
        if (entry.type === "story") stories.add(`${entry.id}.png`);
      }
      const captured = select ? await select(dist, entries, stories) : stories;
      if (!captured.size && stories.size) {
        // Nothing a change can reach: report every story unchanged without starting Playwright.
        await mkdir(join(result, "report"));
        await writeFile(
          join(result, "review-results.json"),
          JSON.stringify({ suites: [] }),
        );
        await keepStorybook(dist, join(result, "report", "storybook"));
        return { code: null, stories, captured };
      }
      if (captured.size < stories.size) {
        await writeFile(
          join(result, "only.json"),
          JSON.stringify([...captured].map((name) => name.slice(0, -4))),
        );
      }
      const code = await playwright(dist, result, mode, image);
      if (
        mode === "all" &&
        (code ||
          !stories.size ||
          !sameNames(await baselineNames(result), stories))
      ) {
        throw new Error("Incomplete baseline; not published");
      }
      if (!(await isFile(join(result, "report", "index.html"))))
        throw new Error("Playwright did not produce a report");
      if (select)
        await keepStorybook(dist, join(result, "report", "storybook"));
      return { code, stories, captured };
    },
    { stats: Boolean(select) },
  );
}

// Copies the published part of a built Storybook: regular files only, without build stats.
async function keepStorybook(dist, target) {
  for (const file of await storybookFiles(dist)) {
    if (file === "preview-stats.json") continue;
    const parts = file.split("/");
    await mkdir(join(target, ...parts.slice(0, -1)), { recursive: true });
    await copyFile(join(dist, ...parts), join(target, ...parts));
  }
}

async function playwright(dist, result, mode, image) {
  await run(["chown", "-R", "1000:1000", result], { seconds: 30 });
  const extraEnv =
    mode === "missing"
      ? [
          "-e",
          "PLAYWRIGHT_HTML_OUTPUT_DIR=/results/report",
          "-e",
          "PLAYWRIGHT_HTML_OPEN=never",
          "-e",
          "PLAYWRIGHT_JSON_OUTPUT_FILE=/results/review-results.json",
        ]
      : [];
  const reporters = mode === "missing" ? ["--reporter=line,html,json"] : [];
  const { code } = await run(
    [
      "docker",
      "run",
      "--rm",
      "--network",
      "none",
      ...LIMITS,
      "--shm-size",
      "256m",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=512m",
      "-e",
      "CI=1",
      "-e",
      "HOME=/tmp",
      ...extraEnv,
      "-v",
      `${dist}:/dist:ro,Z`,
      "-v",
      `${result}:/results:Z`,
      image,
      "node",
      "node_modules/@playwright/test/cli.js",
      "test",
      `--update-snapshots=${mode}`,
      ...reporters,
    ],
    { seconds: 720, allowFailure: true },
  );
  return code;
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

class R2 {
  constructor({ bucket, account }) {
    this.bucket = bucket;
    this.account = account;
  }

  get(key, path, options) {
    return this.call("get", key, path, options);
  }
  put(key, path, options) {
    return this.call("put", key, path, options);
  }

  async call(
    op,
    key,
    path,
    { missingOk = false, prefix = PREFIX, contentType } = {},
  ) {
    const downloading = op === "get";
    const directory = dirname(path);
    const stage = downloading
      ? join(directory, `.${basename(path)}.part`)
      : path;
    await chown(directory, 1000, 1000);
    if (!downloading) await chown(stage, 1000, 1000);
    try {
      const { code, stderr } = await run(
        [
          "docker",
          "run",
          "--rm",
          "--user",
          "1000:1000",
          "--security-opt",
          "no-new-privileges",
          "--cap-drop",
          "ALL",
          "-e",
          "HOME=/cli",
          "-e",
          "WRANGLER_SEND_METRICS=false",
          "-e",
          `CLOUDFLARE_ACCOUNT_ID=${this.account}`,
          "-v",
          `${join(ROOT, ".wrangler-session")}:/cli:z`,
          "-v",
          `${dirname(path)}:/io:Z`,
          "-w",
          "/cli",
          NODE,
          "./node_modules/.bin/wrangler",
          "r2",
          "object",
          op,
          `${this.bucket}/${prefix}/${key}`,
          ...(contentType ? ["--content-type", contentType] : []),
          "--remote",
          "--file",
          `/io/${basename(stage)}`,
        ],
        { seconds: 180, capture: true, allowFailure: true },
      );
      if (code) {
        if (
          downloading &&
          missingOk &&
          stderr.includes("The specified key does not exist.")
        )
          return false;
        throw new Error(`R2 ${op}-object failed: ${stderr.trim()}`);
      }
      if (downloading) await rename(stage, path);
      return true;
    } finally {
      if (downloading) await rm(stage, { force: true });
    }
  }
}

function zipEnvironment() {
  const env = { ...process.env, LC_ALL: "C" };
  for (const key of ["ZIPOPT", "UNZIP", "UNZIPOPT", "ZIPINFO", "ZIPINFOOPT"])
    delete env[key];
  return env;
}

async function pack(result, archive) {
  const names = [...(await baselineNames(result))].sort();
  const env = zipEnvironment();
  await run(["zip", "-0", "-q", archive, "-@"], {
    input: `${names.join("\n")}\n`,
    cwd: join(result, "baseline"),
    env,
  });
  const a11y = await readA11y(join(result, "a11y"));
  const missing = names.filter((name) => !a11y.has(name.slice(0, -4))).length;
  if (missing) console.log(`Baseline: ${missing} story(s) without axe results`);
  await writeFile(
    join(result, A11Y_ENTRY),
    JSON.stringify(
      Object.fromEntries([...a11y].sort(([a], [b]) => (a < b ? -1 : 1))),
    ),
  );
  await run(["zip", "-0", "-q", archive, A11Y_ENTRY], { cwd: result, env });
}

async function unpack(archive, result) {
  const env = zipEnvironment();
  const { stdout: listing } = await run(["unzip", "-Z1", archive], {
    capture: true,
    env,
  });
  const { stdout: summary } = await run(["unzip", "-Z", "-t", archive], {
    capture: true,
    env,
  });
  const names = listing.replace(/\n$/, "").split("\n");
  const expected = new Set(names);
  // Check the archive entry count independently so a newline in a name cannot masquerade as two valid names.
  const count = Number(summary.match(/^\s*(\d+) files?,/)?.[1]);
  if (
    names.length !== count ||
    expected.size !== count ||
    names.some((name) => name !== A11Y_ENTRY && !PNG_NAME.test(name))
  ) {
    throw new Error("Invalid baseline ZIP entries");
  }
  const baseline = join(result, "baseline");
  await mkdir(baseline);
  await run(["unzip", "-q", archive, "-d", baseline], { env });
  // Baseline axe results move out of the image directory to where writeReview reads them.
  if (expected.delete(A11Y_ENTRY))
    await rename(
      join(baseline, A11Y_ENTRY),
      join(result, "baseline-a11y.json"),
    );
  if (!sameNames(expected, await baselineNames(result)))
    throw new Error("Baseline ZIP extraction mismatch");
  return expected;
}

const APPROVED_KEY =
  /^reviews\/v1\/(builds\/[1-9]\d*-[0-9a-f]{40}-[0-9a-f]{20}\/([a-z0-9_-]+)\/actual\.png)$/;

// Overlay the PR's approved snapshots (maintained by the review Worker) on the main baseline so
// approved stories compare against the last approved capture. Mutates `snapshots`.
async function applyApproved(r2, number, tmp, result, snapshots) {
  const path = join(tmp, "approved.json");
  const key = `branches/pr-${number}/approved.json`;
  if (!(await r2.get(key, path, { missingOk: true }))) return 0;
  const { stories } = await readJson(path);
  if (!stories || typeof stories !== "object" || Array.isArray(stories))
    throw new Error(`Invalid approved baselines for PR #${number}`);
  const baseline = join(result, "baseline");
  let applied = 0;
  for (const [id, entry] of Object.entries(stories)) {
    const name = `${id}.png`;
    if (!STORY_ID.test(id) || !entry || typeof entry !== "object")
      throw new Error(`Invalid approved baseline: ${JSON.stringify(id)}`);
    if (entry.removed === true) {
      await rm(join(baseline, name), { force: true });
      snapshots.delete(name);
    } else {
      const match =
        typeof entry.key === "string" ? APPROVED_KEY.exec(entry.key) : null;
      if (match?.[2] !== id)
        throw new Error(`Invalid approved baseline key for story ${id}`);
      await r2.get(match[1], join(baseline, name), { prefix: REVIEW_PREFIX });
      snapshots.add(name);
    }
    applied++;
  }
  return applied;
}

async function previewStats(dist) {
  try {
    return await readJson(join(dist, "preview-stats.json"));
  } catch {
    return undefined;
  }
}

async function prReport(
  pr,
  merge,
  baseline,
  baseSha,
  baseDigest,
  target,
  image,
  r2,
) {
  if (await isFile(join(target, "result.json"))) return;
  await withTemp(async (tmp) => {
    const result = join(tmp, "result");
    await mkdir(result);
    const snapshots = await unpack(baseline, result);
    const approved = r2
      ? await applyApproved(r2, pr.number, tmp, result, snapshots)
      : 0;
    console.log(`PR #${pr.number}: applied ${approved} approved baseline(s)`);
    const changed = await changedFiles(baseSha, merge);
    let affected = null;
    let fullReason;
    const { code, stories, captured } = await capture(
      merge,
      result,
      "missing",
      image,
      async (dist, entries, all) => {
        const selection = affectedStories({
          stats: await previewStats(dist),
          entries,
          changed,
        });
        if (selection.reason) {
          fullReason = selection.reason;
          return all;
        }
        affected = selection.stories.size;
        // New stories have no baseline to compare against, so they are always captured.
        return new Set(
          [...all].filter(
            (name) =>
              selection.stories.has(name.slice(0, -4)) || !snapshots.has(name),
          ),
        );
      },
    );
    console.log(
      `PR #${pr.number}: captured ${captured.size}/${stories.size} stories (${
        fullReason
          ? `all: ${fullReason}`
          : `affected ${affected} from ${changed.length} changed file(s)`
      })`,
    );
    const report = join(result, "report");
    await writeFile(
      join(report, "result.json"),
      `${JSON.stringify(
        {
          pr: pr.number,
          sha: pr.head.sha,
          merge,
          baseline: baseSha,
          playwrightExitCode: code,
          stories: stories.size,
          captured: captured.size,
          affected,
          captureAllReason: fullReason ?? null,
          approvedBaselines: approved,
          changedFiles: changed,
          addedStories: [...stories]
            .filter((name) => !snapshots.has(name))
            .sort(),
          removedStories: [...snapshots]
            .filter((name) => !stories.has(name))
            .sort(),
        },
        null,
        2,
      )}\n`,
    );
    await writeReview({
      result,
      report,
      pr,
      baseSha,
      baseDigest,
      snapshots,
      screenshots: stories,
      captured,
    });
    await mkdir(dirname(target), { recursive: true });
    await rename(report, target);
    console.log(`PR #${pr.number} exit=${code}: ${target}`);
  });
}

async function readManifest(path) {
  const manifest = await readJson(path);
  if (
    !manifest ||
    typeof manifest !== "object" ||
    Object.keys(manifest).length !== 3 ||
    typeof manifest.sha !== "string" ||
    !SHA.test(manifest.sha) ||
    typeof manifest.engine !== "string" ||
    !SHA256.test(manifest.engine) ||
    typeof manifest.sha256 !== "string" ||
    !SHA256.test(manifest.sha256)
  ) {
    throw new Error("Invalid R2 baseline manifest");
  }
  return manifest;
}

function baselineKey({ sha, engine, sha256 }) {
  return `baselines/${sha}/${engine}/${sha256}.zip`;
}

async function downloadBaseline(r2, manifest, archive) {
  await r2.get(baselineKey(manifest), archive);
  if ((await digest(archive)) !== manifest.sha256)
    throw new Error("R2 baseline checksum mismatch");
}

async function verifyBaseline(r2, pointer, archive, expected) {
  await r2.get("latest.json", pointer);
  const manifest = await readManifest(pointer);
  if (
    expected &&
    (manifest.sha !== expected.sha ||
      manifest.engine !== expected.engine ||
      manifest.sha256 !== expected.sha256)
  ) {
    throw new Error("R2 baseline manifest read-back mismatch");
  }
  await downloadBaseline(r2, manifest, archive);
  console.log(
    `R2 manifest and baseline ZIP read-back verified: ${manifest.sha}`,
  );
}

async function captureImage() {
  const image = await output(
    "docker",
    "image",
    "inspect",
    "-f",
    "{{.Id}}",
    CAPTURE,
  );
  if (!image.startsWith("sha256:") || !SHA256.test(image.slice(7)))
    throw new Error("Invalid capture image ID");
  return image;
}

async function previousVerification(path) {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function production(r2, work, pointer, archive) {
  const remoteId = `${r2.account}/${r2.bucket}`;
  const verification = join(ROOT, "r2-verified");
  const needsVerification =
    (await previousVerification(verification)) !== remoteId;
  const sha = await mainSha();
  const image = await captureImage();
  const engine = image.slice(7);
  const hasBase = await r2.get("latest.json", pointer, { missingOk: true });
  let manifest = hasBase ? await readManifest(pointer) : undefined;
  let hasArchive = false;
  if (manifest?.sha !== sha || manifest.engine !== engine) {
    const result = join(work, "result");
    await mkdir(result);
    await capture(sha, result, "all", image);
    await pack(result, archive);
    hasArchive = true;
    manifest = { sha, engine, sha256: await digest(archive) };
    if ((await mainSha()) !== sha) return;
    await r2.put(baselineKey(manifest), archive);
    await writeFile(pointer, JSON.stringify(manifest));
    await r2.put("latest.json", pointer);
    console.log(`Published baseline ${sha}`);
  }
  if (needsVerification) {
    await verifyBaseline(r2, pointer, archive, manifest);
    hasArchive = true;
    await writeFile(verification, `${remoteId}\n`);
  }
  for await (const pr of matchingPrs()) {
    if (!(await changedUi(pr))) continue;
    const merge = await mergeSha(pr.number, sha);
    if (!merge) {
      console.log(`PR #${pr.number}: waiting for a merge commit on ${sha}`);
      continue;
    }
    // The merge commit pins both the PR head and main; the digest pins the baseline images.
    const target = join(
      ROOT,
      "reports",
      String(pr.number),
      `${merge}-${manifest.sha256.slice(0, 20)}`,
    );
    const published = join(target, "review-published");
    if (await isFile(published)) continue;
    if (!(await isFile(join(target, "review-manifest.json")))) {
      if (!hasArchive) await downloadBaseline(r2, manifest, archive);
      await prReport(
        pr,
        merge,
        archive,
        sha,
        manifest.sha256,
        target,
        image,
        r2,
      );
    }
    await publishReview(r2, target);
    await writeFile(published, "");
    // R2 now holds the published Storybook; the local copy is only needed until then.
    await rm(join(target, "storybook"), { recursive: true, force: true });
    break;
  }
}

async function localCheck(number) {
  const sha = await mainSha();
  let pr;
  for await (const candidate of matchingPrs()) {
    if (candidate.number === number) {
      pr = candidate;
      break;
    }
  }
  if (!pr) throw new Error(`No open same-repo PR #${number} targeting main`);
  checkedSha(pr.head.sha);
  const merge = await mergeSha(number, sha);
  if (!merge) throw new Error(`PR #${number} has no merge commit on ${sha}`);
  const image = await captureImage();
  await withTemp(async (work) => {
    const result = join(work, "result");
    await mkdir(result);
    await capture(sha, result, "all", image);
    const archive = join(work, "baseline.zip");
    await pack(result, archive);
    const target = join(
      ROOT,
      "reports",
      "local-verification",
      `${number}-${merge}`,
    );
    await prReport(
      pr,
      merge,
      archive,
      sha,
      await digest(archive),
      target,
      image,
    );
    process.stdout.write(await readFile(join(target, "result.json"), "utf8"));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const locked = args[0] === "--locked";
  if (locked) args.shift();
  const local =
    args.length === 2 &&
    args[0] === "--local-check" &&
    /^[1-9]\d*$/.test(args[1]) &&
    Number.isSafeInteger(Number(args[1]));
  const verify = args.length === 1 && args[0] === "--verify-r2";
  if (args.length && !local && !verify)
    throw new Error("Usage: poll.mjs [--local-check PR_NUMBER | --verify-r2]");
  if (!locked) {
    const { code } = await run(
      [
        "flock",
        "-n",
        "-F",
        join(ROOT, "poll.lock"),
        process.execPath,
        SCRIPT,
        "--locked",
        ...args,
      ],
      { seconds: 0, allowFailure: true },
    );
    process.exitCode = code;
  } else if (local) {
    await localCheck(Number(args[1]));
  } else {
    const r2 = new R2(await readJson(join(ROOT, "wrangler-r2.json")));
    await withTemp(async (work) => {
      const pointer = join(work, "latest.json");
      const archive = join(work, "baseline.zip");
      if (verify) await verifyBaseline(r2, pointer, archive);
      else await production(r2, work, pointer, archive);
    });
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
