/**
 * Serves each build's published `storybook-static` from R2.
 *
 * Runs on its own origin, never the review app's: a PR's Storybook is untrusted code.
 * URL shape: `/<buildId>/<path>`, where `/<buildId>/` serves `index.html`.
 */

interface StorybookObject {
  body: ReadableStream;
}

interface Env {
  REVIEWS: {
    get(key: string): Promise<StorybookObject | null>;
  };
}

const root = "reviews/v1";
/** Must match the build ids accepted by the review worker (worker/index.ts). */
const buildIdPattern = /^\d+-[a-f0-9]{40}-[a-f0-9]{20}$/;
const immutable = "public, max-age=31536000, immutable";
const revalidate = "no-cache";
const shortLived = "public, max-age=3600";

const contentTypes: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
};

function text(body: string, status: number, extra?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": revalidate,
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

function notFound() {
  return text("Not found", 404);
}

/** Decodes URL path segments, refusing anything that could leave the build's prefix. */
function storybookPath(segments: string[]) {
  const decoded: string[] = [];
  for (const [index, segment] of segments.entries()) {
    // A trailing slash names a directory: serve its index.html.
    if (segment === "" && index === segments.length - 1) {
      decoded.push("index.html");
      continue;
    }
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      value === "" ||
      value === "." ||
      value === ".." ||
      /[/\\\0]/.test(value)
    ) {
      return null;
    }
    decoded.push(value);
  }
  return decoded.join("/");
}

function cacheControl(path: string, extension: string) {
  if (extension === "html" || extension === "json") return revalidate;
  const [top] = path.split("/");
  return path.includes("/") && (top === "assets" || top.startsWith("sb-"))
    ? immutable
    : shortLived;
}

export default {
  async fetch(request: Request, env: Env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return text("Method not allowed", 405, { Allow: "GET, HEAD" });
    }
    const url = new URL(request.url);
    const [, buildId, ...rest] = url.pathname.split("/");
    if (!buildId || !buildIdPattern.test(buildId)) return notFound();
    if (rest.length === 0) {
      url.pathname = `/${buildId}/`;
      return Response.redirect(url.toString(), 308);
    }
    const path = storybookPath(rest);
    if (!path) return notFound();

    try {
      const object = await env.REVIEWS.get(
        `${root}/builds/${buildId}/storybook/${path}`,
      );
      if (!object) return notFound();
      const name = path.slice(path.lastIndexOf("/") + 1);
      const dot = name.lastIndexOf(".");
      const extension = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
      const headers = {
        "Content-Type": contentTypes[extension] ?? "application/octet-stream",
        "Cache-Control": cacheControl(path, extension),
        "X-Content-Type-Options": "nosniff",
      };
      if (request.method === "HEAD") {
        await object.body.cancel();
        return new Response(null, { headers });
      }
      return new Response(object.body, { headers });
    } catch {
      return text("Storybook request failed", 500);
    }
  },
};
