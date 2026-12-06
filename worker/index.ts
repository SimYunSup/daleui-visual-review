import type {
  BuildManifest,
  BuildReview,
  BuildSummary,
  ImageVariant,
  ReviewBuild,
  ReviewDecision,
  ReviewStory,
} from "../src/review";
import { accessEmail } from "./access";

interface Statement {
  bind(...values: string[]): Statement;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

interface ReviewObject {
  body: ReadableStream;
  etag: string;
  json<T>(): Promise<T>;
}

interface ReviewPutOptions {
  onlyIf: { etagMatches: string } | { etagDoesNotMatch: "*" };
  httpMetadata: { contentType: string };
}

interface Database {
  prepare(query: string): Statement;
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  REVIEWS: {
    get(key: string): Promise<ReviewObject | null>;
    put(
      key: string,
      value: string,
      options: ReviewPutOptions,
    ): Promise<{ etag: string } | null>;
  };
  /** Absent in public read-only deployments, which show no decisions or reviews. */
  DB?: Database;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUDIENCE?: string;
  /** "true" serves builds and images without sign-in and refuses every write. */
  PUBLIC_READ_ONLY?: string;
}

type ApprovedBaseline =
  | { key: string; buildId: string; at: string }
  | { removed: true; buildId: string; at: string };

interface ApprovedBaselines {
  stories: Record<string, ApprovedBaseline>;
}

const root = "reviews/v1";
const approvedRoot = "daleui/visual/v1/branches";
const approvedAttempts = 5;
const buildIdPattern = /^\d+-[a-f0-9]{40}-[a-f0-9]{20}$/;
const storyIdPattern = /^[a-z0-9_-]+$/;
const cacheControl = "private, no-store";
const headers = {
  "Cache-Control": cacheControl,
  "X-Content-Type-Options": "nosniff",
};

function json(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
) {
  return Response.json(data, {
    status,
    headers: { ...headers, ...extraHeaders },
  });
}

function notFound() {
  return json({ error: "요청한 리뷰 자료를 찾을 수 없습니다." }, 404);
}

function methodNotAllowed(allow: string) {
  return json({ error: "허용되지 않는 요청 방식입니다." }, 405, {
    Allow: allow,
  });
}

function isImageVariant(value: string | undefined): value is ImageVariant {
  return value === "expected" || value === "actual" || value === "diff";
}

async function serveAsset(request: Request, assets: Env["ASSETS"]) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed("GET, HEAD");
  }
  const assetHeaders = new Headers();
  for (const name of [
    "Accept",
    "If-None-Match",
    "If-Modified-Since",
    "If-Range",
    "Range",
    "Sec-Fetch-Mode",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) assetHeaders.set(name, value);
  }
  const response = await assets.fetch(
    new Request(request.url, {
      method: request.method,
      headers: assetHeaders,
    }),
  );
  const responseHeaders = new Headers(response.headers);
  responseHeaders.set("Cache-Control", cacheControl);
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

async function readReviews(db: Database, buildId: string) {
  const { results } = await db
    .prepare(
      'SELECT reviewer, decision, decided_at AS "at" FROM build_reviews WHERE build_id = ? ORDER BY decided_at DESC, reviewer',
    )
    .bind(buildId)
    .all<BuildReview>();
  return results;
}

async function readBuild(env: Env, manifest: BuildManifest) {
  if (!env.DB) return json({ ...manifest, decisions: {}, reviews: [] });
  const [{ results }, reviews] = await Promise.all([
    env.DB.prepare(
      'SELECT story_id, decision, reviewer, decided_at AS "at" FROM decisions WHERE build_id = ?',
    )
      .bind(manifest.id)
      .all<ReviewDecision & { story_id: string }>(),
    readReviews(env.DB, manifest.id),
  ]);
  const build: ReviewBuild = {
    ...manifest,
    decisions: Object.fromEntries(
      results.map(({ story_id, ...decision }) => [story_id, decision]),
    ),
    reviews,
  };
  return json(build);
}

async function writeApprovedBaseline(
  reviews: Env["REVIEWS"],
  manifest: BuildManifest,
  story: ReviewStory,
  entry: ApprovedBaseline | null,
) {
  const key = `${approvedRoot}/pr-${manifest.pr}/approved.json`;
  for (let attempt = 0; attempt < approvedAttempts; attempt++) {
    const object = await reviews.get(key);
    const approved: ApprovedBaselines = object
      ? await object.json<ApprovedBaselines>()
      : { stories: {} };
    if (entry) {
      approved.stories[story.id] = entry;
    } else if (approved.stories[story.id]?.buildId === manifest.id) {
      delete approved.stories[story.id];
    } else {
      return;
    }
    const written = await reviews.put(key, JSON.stringify(approved), {
      onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/json" },
    });
    if (written) return;
  }
  throw new Error(`Concurrent updates kept conflicting on ${key}`);
}

async function writeDecision(
  request: Request,
  env: Env,
  db: Database,
  manifest: BuildManifest,
  story: ReviewStory,
  reviewer: string,
) {
  let decision: unknown;
  try {
    decision = ((await request.json()) as { decision?: unknown } | null)
      ?.decision;
  } catch {
    return json({ error: "올바른 JSON을 보내 주세요." }, 400);
  }
  if (decision === null) {
    await db
      .prepare("DELETE FROM decisions WHERE build_id = ? AND story_id = ?")
      .bind(manifest.id, story.id)
      .run();
    await writeApprovedBaseline(env.REVIEWS, manifest, story, null);
    return json({ decision: null });
  }
  if (decision !== "approved" && decision !== "rejected") {
    return json({ error: "올바른 리뷰 결정을 보내 주세요." }, 400);
  }
  const value: ReviewDecision = {
    decision,
    reviewer,
    at: new Date().toISOString(),
  };
  await db
    .prepare(
      `
    INSERT INTO decisions (build_id, story_id, decision, reviewer, decided_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (build_id, story_id) DO UPDATE SET
      decision = excluded.decision, reviewer = excluded.reviewer, decided_at = excluded.decided_at
  `,
    )
    .bind(manifest.id, story.id, value.decision, value.reviewer, value.at)
    .run();
  const entry: ApprovedBaseline | null =
    value.decision !== "approved"
      ? null
      : story.images.includes("actual")
        ? {
            key: `${root}/builds/${manifest.id}/${story.id}/actual.png`,
            buildId: manifest.id,
            at: value.at,
          }
        : { removed: true, buildId: manifest.id, at: value.at };
  await writeApprovedBaseline(env.REVIEWS, manifest, story, entry);
  return json({ decision: value });
}

async function writeReview(
  request: Request,
  db: Database,
  buildId: string,
  reviewer: string,
) {
  let decision: unknown;
  try {
    decision = ((await request.json()) as { decision?: unknown } | null)
      ?.decision;
  } catch {
    return json({ error: "올바른 JSON을 보내 주세요." }, 400);
  }
  if (decision === null) {
    await db
      .prepare("DELETE FROM build_reviews WHERE build_id = ? AND reviewer = ?")
      .bind(buildId, reviewer)
      .run();
  } else if (decision === "approved" || decision === "changes_requested") {
    await db
      .prepare(
        `INSERT INTO build_reviews (build_id, reviewer, decision, decided_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (build_id, reviewer) DO UPDATE SET
           decision = excluded.decision, decided_at = excluded.decided_at`,
      )
      .bind(buildId, reviewer, decision, new Date().toISOString())
      .run();
  } else {
    return json({ error: "올바른 리뷰 결정을 보내 주세요." }, 400);
  }
  return json({ reviews: await readReviews(db, buildId) });
}

async function serveApi(
  request: Request,
  env: Env,
  url: URL,
  reviewer: string | null,
) {
  const segments = url.pathname.split("/");
  const [, , builds, id, collection, storyId, resource, variant] = segments;
  if (builds !== "builds") return notFound();
  if (segments.length === 3) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const index = await env.REVIEWS.get(`${root}/index.json`);
    return json(index ? await index.json<BuildSummary[]>() : []);
  }

  if (!id || !buildIdPattern.test(id)) return notFound();
  const isBuild = segments.length === 4;
  const isReview = collection === "review" && segments.length === 5;
  const isStory =
    collection === "stories" && storyId && storyIdPattern.test(storyId);
  const isDecision =
    isStory && resource === "decision" && segments.length === 7;
  const isImage =
    isStory &&
    resource === "images" &&
    segments.length === 8 &&
    isImageVariant(variant);
  if (!isBuild && !isReview && !isDecision && !isImage) return notFound();

  const method = isReview || isDecision ? "PUT" : "GET";
  if (request.method !== method) return methodNotAllowed(method);
  if (method === "PUT" && (!reviewer || !env.DB)) {
    return json(
      { error: "읽기 전용 배포에서는 리뷰를 남길 수 없습니다." },
      403,
    );
  }
  if (method === "PUT" && request.headers.get("Origin") !== url.origin) {
    return json(
      { error: "리뷰 결정은 같은 출처에서만 제출할 수 있습니다." },
      403,
    );
  }
  const prefix = `${root}/builds/${id}`;
  const object = await env.REVIEWS.get(`${prefix}/manifest.json`);
  if (!object) return notFound();
  const manifest = await object.json<BuildManifest>();
  if (manifest.id !== id) return notFound();
  if (isBuild) return readBuild(env, manifest);
  if (isReview) return writeReview(request, env.DB!, id, reviewer!);

  const story = manifest.stories.find((entry) => entry.id === storyId);
  if (!story) return notFound();
  if (isDecision) {
    if (
      story.status !== "changed" &&
      story.status !== "added" &&
      story.status !== "removed"
    ) {
      return json(
        { error: "이 스토리에는 리뷰 결정을 내릴 수 없습니다." },
        409,
      );
    }
    return writeDecision(request, env, env.DB!, manifest, story, reviewer!);
  }
  if (!isImage || !story.images.includes(variant)) return notFound();
  const image = await env.REVIEWS.get(`${prefix}/${storyId}/${variant}.png`);
  if (!image) return notFound();
  return new Response(image.body, {
    headers: { ...headers, "Content-Type": "image/png" },
  });
}

export default {
  async fetch(request: Request, env: Env) {
    const publicReadOnly = env.PUBLIC_READ_ONLY === "true";
    const reviewer = publicReadOnly ? null : await accessEmail(request, env);
    if (!publicReadOnly && !reviewer)
      return json({ error: "인증이 필요합니다." }, 401);
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return await serveApi(request, env, url, reviewer);
      }
      return await serveAsset(request, env.ASSETS);
    } catch {
      return json({ error: "리뷰 요청을 처리하지 못했습니다." }, 500);
    }
  },
};
