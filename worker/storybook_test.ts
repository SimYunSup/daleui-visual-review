import { expect, test } from "bun:test";
import worker from "./storybook";

type Env = Parameters<typeof worker.fetch>[1];

const origin = "https://storybook.example.test";
const build = `42-${"a".repeat(40)}-${"b".repeat(20)}`;
const prefix = `reviews/v1/builds/${build}/storybook`;

function fixture() {
  const objects = new Map<string, string>([
    [`${prefix}/index.html`, "<!doctype html>manager"],
    [`${prefix}/iframe.html`, "<!doctype html>preview"],
    [`${prefix}/index.json`, '{"v":5}'],
    [`${prefix}/assets/Button-abc123.js`, "export {}"],
    [`${prefix}/sb-manager/runtime.js`, "manager()"],
    [`${prefix}/favicon.svg`, "<svg/>"],
    [`${prefix}/assets/font.woff2`, "font"],
    [`${prefix}/assets/한글 이름.png`, "png"],
    [`reviews/v1/builds/${build}/manifest.json`, "{}"],
    [`reviews/v1/index.json`, "[]"],
  ]);
  const reads: string[] = [];
  const env: Env = {
    REVIEWS: {
      async get(key) {
        reads.push(key);
        const value = objects.get(key);
        return value === undefined
          ? null
          : { body: new Blob([value]).stream() };
      },
    },
  };
  const request = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${origin}${path}`, init), env);
  return { request, reads };
}

test("빌드 루트는 index.html을, 하위 경로는 같은 빌드의 Storybook 파일을 돌려준다", async () => {
  const { request } = fixture();
  const index = await request(`/${build}/`);
  expect(index.status).toBe(200);
  expect(await index.text()).toBe("<!doctype html>manager");
  expect(index.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(index.headers.get("Cache-Control")).toBe("no-cache");
  expect(index.headers.get("X-Content-Type-Options")).toBe("nosniff");

  const iframe = await request(`/${build}/iframe.html?id=button--default`);
  expect(await iframe.text()).toBe("<!doctype html>preview");

  const manifest = await request(`/${build}/index.json`);
  expect(manifest.headers.get("Content-Type")).toBe(
    "application/json; charset=utf-8",
  );
  expect(manifest.headers.get("Cache-Control")).toBe("no-cache");

  const encoded = await request(
    `/${build}/assets/${encodeURIComponent("한글 이름.png")}`,
  );
  expect(encoded.status).toBe(200);
  expect(encoded.headers.get("Content-Type")).toBe("image/png");
});

test("해시된 자산은 오래 캐시하고 그 밖의 파일은 짧게 캐시한다", async () => {
  const { request } = fixture();
  for (const [path, type] of [
    ["assets/Button-abc123.js", "text/javascript; charset=utf-8"],
    ["sb-manager/runtime.js", "text/javascript; charset=utf-8"],
    ["assets/font.woff2", "font/woff2"],
  ]) {
    const response = await request(`/${build}/${path}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(type);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    );
  }
  const favicon = await request(`/${build}/favicon.svg`);
  expect(favicon.headers.get("Content-Type")).toBe("image/svg+xml");
  expect(favicon.headers.get("Cache-Control")).toBe("public, max-age=3600");
});

test("슬래시 없는 빌드 경로는 빌드 루트로 보낸다", async () => {
  const { request } = fixture();
  const response = await request(`/${build}?path=/story/button--default`);
  expect(response.status).toBe(308);
  expect(response.headers.get("Location")).toBe(
    `${origin}/${build}/?path=/story/button--default`,
  );
});

test("HEAD는 본문 없이 같은 헤더를 돌려주고 쓰기 요청은 거부한다", async () => {
  const { request } = fixture();
  const head = await request(`/${build}/index.html`, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(await head.text()).toBe("");
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await request(`/${build}/index.html`, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
  }
});

test("잘못된 빌드 아이디와 빌드 밖으로 나가는 경로는 R2를 읽지 않고 404를 돌려준다", async () => {
  const { request, reads } = fixture();
  for (const path of [
    "/",
    "/favicon.ico",
    `/42-${"a".repeat(40)}/`,
    `/${build.toUpperCase()}/`,
    `/${build}/%2e%2e/manifest.json`,
    `/${build}/assets/%2E%2E/%2E%2E/manifest.json`,
    `/${build}/..%2fmanifest.json`,
    `/${build}/assets%2f..%2f..%2fmanifest.json`,
    `/${build}/assets%5c..%5cindex.html`,
    `/${build}/assets//index.html`,
    `/${build}/%E0%A4%A`,
    `/${build}/index.html%00`,
  ]) {
    const response = await request(path);
    expect(response.status).toBe(404);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  }
  expect(reads).toHaveLength(0);
  expect((await request(`/${build}/missing.js`)).status).toBe(404);
  expect(reads).toEqual([`${prefix}/missing.js`]);
});
