import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import type { BuildManifest, BuildSummary } from "../src/review";
import worker from "./index";

type Env = Parameters<typeof worker.fetch>[1];

const origin = "https://review.example.test";
const team = "review-worker-test.cloudflareaccess.com";
const issuer = `https://${team}`;
const audience = "review-app";
const reviewer = "reviewer@example.test";
const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const kid = "access-signing-key";
const first = `42-${"a".repeat(40)}-${"b".repeat(20)}`;
const second = `42-${"a".repeat(40)}-${"c".repeat(20)}`;
const indexKey = "reviews/v1/index.json";
const prefix = `reviews/v1/builds/${first}`;
const build = `/api/builds/${first}`;
const reviewPath = `${build}/review`;
const decisionPath = `${build}/stories/button--default/decision`;
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const summary: BuildSummary = {
  id: first,
  pr: 42,
  title: "버튼 변경",
  sha: "a".repeat(40),
  baseline: "b".repeat(40),
  createdAt: "2026-01-01T00:00:00.000Z",
  counts: { changed: 1, added: 1, removed: 1, error: 1, unchanged: 2 },
};
const manifest: BuildManifest = {
  ...summary,
  stories: [
    { id: "button--default", status: "changed", images: ["actual", "diff"] },
    { id: "button--added", status: "added", images: ["actual"] },
    { id: "button--removed", status: "removed", images: ["expected"] },
    { id: "button--error", status: "error", images: [], error: "실행 실패" },
  ],
};

let privateKey: CryptoKey;
let token: string;
let migrations: string[];
let restoreFetch: (() => void) | undefined;
const databases: Database[] = [];

function segment(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function sign(claims = {}, header = {}) {
  const payload = segment({
    iss: issuer,
    aud: [audience],
    exp: Math.floor(Date.now() / 1000) + 3600,
    type: "app",
    email: reviewer,
    ...claims,
  });
  const input = `${segment({ alg: "RS256", kid, ...header })}.${payload}`;
  const signature = await crypto.subtle.sign(
    rsa,
    privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

beforeAll(async () => {
  migrations = await Promise.all(
    ["0001_decisions.sql", "0002_build_reviews.sql"].map((name) =>
      readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"),
    ),
  );
  const keys = await crypto.subtle.generateKey(
    { ...rsa, modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1) },
    true,
    ["sign", "verify"],
  );
  privateKey = keys.privateKey;
  token = await sign();
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const fetchKeys = spyOn(globalThis, "fetch").mockImplementation(
    async (url, options) => {
      if (url !== `${issuer}/cdn-cgi/access/certs`) {
        throw new Error("Unexpected signing-key URL");
      }
      const headers = new Headers(options?.headers);
      for (const name of [
        "Cookie",
        "Authorization",
        "Cf-Access-Jwt-Assertion",
      ]) {
        expect(headers.has(name)).toBe(false);
      }
      expect(options?.redirect).toBe("error");
      return Response.json({
        keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
      });
    },
  );
  restoreFetch = () => fetchKeys.mockRestore();
});

afterAll(() => restoreFetch?.());
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function fixture() {
  const database = new Database(":memory:");
  databases.push(database);
  for (const migration of migrations) database.run(migration);
  const objects = new Map<string, unknown>([
    [`${prefix}/manifest.json`, manifest],
    [`reviews/v1/builds/${second}/manifest.json`, { ...manifest, id: second }],
    [`${prefix}/button--default/actual.png`, png],
    [`${prefix}/button--default/expected.png`, png],
    [`${prefix}/not-in-manifest/actual.png`, png],
  ]);
  const etags = new Map<string, string>();
  let version = 0;
  const assets: Request[] = [];
  const env: Env = {
    ACCESS_AUDIENCE: audience,
    ACCESS_TEAM_DOMAIN: team,
    ASSETS: {
      async fetch(request) {
        assets.push(request);
        return new Response("review app", {
          headers: { "Cache-Control": "public, max-age=3600" },
        });
      },
    },
    REVIEWS: {
      async get(key) {
        const value = objects.get(key);
        if (value === undefined) return null;
        return {
          body: new Blob([
            value instanceof Uint8Array ? value : JSON.stringify(value),
          ]).stream(),
          etag: etags.get(key) ?? "initial",
          async json<T>() {
            return structuredClone(value) as T;
          },
        };
      },
      async put(key, value, { onlyIf }) {
        const current = objects.has(key)
          ? (etags.get(key) ?? "initial")
          : undefined;
        const allowed =
          "etagMatches" in onlyIf
            ? current === onlyIf.etagMatches
            : current === undefined;
        if (!allowed) return null;
        const etag = `etag-${++version}`;
        objects.set(key, JSON.parse(value));
        etags.set(key, etag);
        return { etag };
      },
    },
    DB: {
      prepare(sql) {
        function bind(...values: string[]) {
          return {
            bind,
            async all<T>() {
              return {
                results: database.query<T, string[]>(sql).all(...values),
              };
            },
            async run() {
              database.query(sql).run(...values);
            },
          };
        }
        return bind();
      },
    },
  };
  function request(path: string, options?: RequestInit, assertion = token) {
    const headers = new Headers(options?.headers);
    if (assertion) headers.set("Cf-Access-Jwt-Assertion", assertion);
    return worker.fetch(
      new Request(`${origin}${path}`, { ...options, headers }),
      env,
    );
  }
  return { request, assets, env, objects, database };
}

function put(decision: unknown, source: string | null = origin): RequestInit {
  return {
    method: "PUT",
    headers:
      source === null
        ? { "Content-Type": "application/json" }
        : { Origin: source, "Content-Type": "application/json" },
    body: JSON.stringify({ decision, reviewer: "forged@example.test" }),
  };
}

test("누락된 설정, 위조된 서명, 잘못된 Access 클레임은 자산과 API에 접근할 수 없다", async () => {
  const { request, assets, env } = fixture();
  const [header, , signature] = token.split(".");
  const forged = `${header}.${segment({
    iss: issuer,
    aud: [audience],
    exp: Math.floor(Date.now() / 1000) + 3600,
    type: "app",
    email: "forged@example.test",
  })}.${signature}`;
  for (const assertion of [
    "",
    "malformed",
    forged,
    await sign({ iss: "https://attacker.cloudflareaccess.com" }),
    await sign({ aud: ["different-app"] }),
    await sign({ exp: 0 }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 3600 }),
    await sign({ email: undefined }),
    await sign({ email_verified: false }),
    await sign({ type: "org" }),
    await sign({}, { alg: "none" }),
    await sign({}, { kid: "different-key" }),
  ]) {
    expect((await request("/", undefined, assertion)).status).toBe(401);
    expect((await request("/api/builds", undefined, assertion)).status).toBe(
      401,
    );
  }
  delete env.ACCESS_AUDIENCE;
  expect((await request("/api/builds")).status).toBe(401);
  env.ACCESS_AUDIENCE = audience;
  delete env.ACCESS_TEAM_DOMAIN;
  expect((await request("/")).status).toBe(401);
  env.ACCESS_TEAM_DOMAIN = `https://${team}.evil.example`;
  expect((await request("/")).status).toBe(401);
  expect(assets).toHaveLength(0);
});

test("인증된 자산 응답은 캐시하지 않고 자격 증명을 자산이나 키 서비스에 넘기지 않는다", async () => {
  const { request, assets, env } = fixture();
  env.ACCESS_TEAM_DOMAIN = issuer;
  const response = await request("/", {
    headers: {
      Cookie: "CF_Authorization=private",
      Authorization: "Bearer private",
    },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("review app");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(assets[0].headers.get("Cookie")).toBeNull();
  expect(assets[0].headers.get("Authorization")).toBeNull();
  expect(assets[0].headers.get("Cf-Access-Jwt-Assertion")).toBeNull();
});

test("목록은 비어 있을 수 있고 매니페스트에 등록된 이미지 종류만 내려 준다", async () => {
  const { request, objects, assets } = fixture();
  const empty = await request("/api/builds");
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual([]);
  objects.set(indexKey, [summary]);
  expect(await (await request("/api/builds")).json()).toEqual([summary]);

  const images = `${build}/stories/button--default/images`;
  const image = await request(`${images}/actual`);
  expect(image.status).toBe(200);
  expect(image.headers.get("Content-Type")).toBe("image/png");
  expect(image.headers.get("Cache-Control")).toBe("private, no-store");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(png);
  for (const path of [
    `${images}/expected`,
    `${images}/diff`,
    `${images}/actual/extra`,
    `${images}/unsupported`,
    `${build}/stories/not-in-manifest/images/actual`,
    `${build}/stories/%2foutside/images/actual`,
    `/api/builds/invalid/stories/button--default/images/actual`,
    `/api/builds/99-${"d".repeat(40)}-${"e".repeat(20)}`,
    "/api/unsupported",
  ]) {
    expect((await request(path)).status).toBe(404);
  }
  expect(assets).toHaveLength(0);
});

test("교차 출처 및 실행 오류 스토리 요청은 리뷰 결정을 남기지 않는다", async () => {
  const { request } = fixture();
  for (const source of ["https://outside.example.test", "null", null]) {
    expect((await request(decisionPath, put("approved", source))).status).toBe(
      403,
    );
  }
  expect(
    (await request(`${build}/stories/button--error/decision`, put("approved")))
      .status,
  ).toBe(409);
  expect(
    (await request(`${build}/stories/missing/decision`, put("approved")))
      .status,
  ).toBe(404);
  expect((await request(decisionPath, put("maybe"))).status).toBe(400);
  expect(
    (await request(decisionPath, { ...put(null), body: "{" })).status,
  ).toBe(400);
  expect((await (await request(build)).json()).decisions).toEqual({});
});

test("리뷰 결정을 덮어쓰거나 지워도 다른 스토리와 빌드의 결정은 유지한다", async () => {
  const { request } = fixture();
  const added = `${build}/stories/button--added/decision`;
  const removed = `${build}/stories/button--removed/decision`;
  const secondBuild = `/api/builds/${second}`;
  const secondDecision = `${secondBuild}/stories/button--default/decision`;
  for (const path of [decisionPath, added, removed, secondDecision]) {
    expect((await request(path, put("approved"))).status).toBe(200);
  }
  const nextReviewer = "other@example.test";
  const replacement = await request(
    decisionPath,
    put("rejected"),
    await sign({ email: nextReviewer }),
  );
  const updated = (await replacement.json()).decision;
  expect(updated).toMatchObject({
    decision: "rejected",
    reviewer: nextReviewer,
    at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
  });
  const { decisions } = await (await request(build)).json();
  expect(decisions["button--default"]).toEqual(updated);
  expect(decisions["button--added"].reviewer).toBe(reviewer);
  expect(await (await request(decisionPath, put(null))).json()).toEqual({
    decision: null,
  });
  const remaining = (await (await request(build)).json()).decisions;
  expect(Object.keys(remaining).sort()).toEqual([
    "button--added",
    "button--removed",
  ]);
  const otherBuild = await (await request(secondBuild)).json();
  expect(otherBuild.decisions["button--default"].decision).toBe("approved");
});

test("빌드 리뷰는 인증된 같은 출처의 유효한 요청만 기록한다", async () => {
  const { request } = fixture();
  expect((await request(reviewPath, put("approved"), "")).status).toBe(401);
  for (const source of ["https://outside.example.test", "null", null]) {
    expect((await request(reviewPath, put("approved", source))).status).toBe(
      403,
    );
  }
  for (const invalid of [undefined, "rejected", true]) {
    expect((await request(reviewPath, put(invalid))).status).toBe(400);
  }
  expect((await request(reviewPath, { ...put(null), body: "{" })).status).toBe(
    400,
  );
  const missing = `/api/builds/99-${"d".repeat(40)}-${"e".repeat(20)}/review`;
  expect((await request(missing, put("approved"))).status).toBe(404);
  expect((await (await request(build)).json()).reviews).toEqual([]);
});

test("빌드 리뷰는 최신순으로 표시되며 작성자의 현재 빌드 리뷰만 바꾼다", async () => {
  const { request, database } = fixture();
  const other = {
    reviewer: "forged@example.test",
    decision: "approved",
    at: "2000-01-01T00:00:00.000Z",
  };
  database
    .query(
      "INSERT INTO build_reviews (build_id, reviewer, decision, decided_at) VALUES (?, ?, ?, ?)",
    )
    .run(first, other.reviewer, other.decision, other.at);
  const otherBuild = `/api/builds/${second}`;
  expect((await request(`${otherBuild}/review`, put("approved"))).status).toBe(
    200,
  );
  const created = await request(reviewPath, put("approved"));
  expect(created.status).toBe(200);
  expect((await created.json()).reviews).toEqual([
    { reviewer, decision: "approved", at: expect.any(String) },
    other,
  ]);

  const updated = await request(reviewPath, put("changes_requested"));
  expect(updated.status).toBe(200);
  const expected = [
    { reviewer, decision: "changes_requested", at: expect.any(String) },
    other,
  ];
  expect((await updated.json()).reviews).toEqual(expected);
  expect((await (await request(build)).json()).reviews).toEqual(expected);

  const cleared = await request(reviewPath, put(null));
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({ reviews: [other] });
  expect((await (await request(build)).json()).reviews).toEqual([other]);
  expect((await (await request(otherBuild)).json()).reviews).toEqual([
    { reviewer, decision: "approved", at: expect.any(String) },
  ]);
});

const approvedKey = "daleui/visual/v1/branches/pr-42/approved.json";
const otherApproval = {
  key: `reviews/v1/builds/${second}/button--other/actual.png`,
  buildId: second,
  at: "2000-01-01T00:00:00.000Z",
};

test("스토리 승인은 PR의 승인 기준 이미지를 기록하고 다른 스토리의 승인은 유지한다", async () => {
  const { request, objects } = fixture();
  objects.set(approvedKey, { stories: { "button--other": otherApproval } });
  for (const story of ["button--default", "button--added", "button--removed"]) {
    const response = await request(
      `${build}/stories/${story}/decision`,
      put("approved"),
    );
    expect(response.status).toBe(200);
  }
  const at = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  expect(objects.get(approvedKey)).toEqual({
    stories: {
      "button--other": otherApproval,
      "button--default": {
        key: `${prefix}/button--default/actual.png`,
        buildId: first,
        at,
      },
      "button--added": {
        key: `${prefix}/button--added/actual.png`,
        buildId: first,
        at,
      },
      "button--removed": { removed: true, buildId: first, at },
    },
  });
});

test("거절이나 초기화는 해당 빌드의 승인 기준만 지운다", async () => {
  const { request, objects } = fixture();
  const added = `${build}/stories/button--added/decision`;
  const secondDecision = `/api/builds/${second}/stories/button--default/decision`;
  objects.set(approvedKey, { stories: { "button--other": otherApproval } });
  expect((await request(decisionPath, put("approved"))).status).toBe(200);
  expect((await request(added, put("approved"))).status).toBe(200);

  expect(await (await request(decisionPath, put("rejected"))).json()).toEqual({
    decision: expect.objectContaining({ decision: "rejected" }),
  });
  expect(await (await request(added, put(null))).json()).toEqual({
    decision: null,
  });
  expect(objects.get(approvedKey)).toEqual({
    stories: { "button--other": otherApproval },
  });

  expect((await request(secondDecision, put("approved"))).status).toBe(200);
  expect((await request(decisionPath, put("rejected"))).status).toBe(200);
  expect(
    (objects.get(approvedKey) as { stories: Record<string, unknown> }).stories[
      "button--default"
    ],
  ).toMatchObject({
    key: `reviews/v1/builds/${second}/button--default/actual.png`,
    buildId: second,
  });
});

test("동시에 바뀐 승인 기준 파일은 다시 읽어 병합한다", async () => {
  const { request, objects, env } = fixture();
  const putApproved = env.REVIEWS.put;
  let raced = false;
  env.REVIEWS.put = async (key, value, options) => {
    if (!raced) {
      raced = true;
      await putApproved(
        key,
        JSON.stringify({ stories: { "button--other": otherApproval } }),
        { ...options, onlyIf: { etagDoesNotMatch: "*" } },
      );
    }
    return putApproved(key, value, options);
  };
  expect((await request(decisionPath, put("approved"))).status).toBe(200);
  expect(objects.get(approvedKey)).toEqual({
    stories: {
      "button--other": otherApproval,
      "button--default": {
        key: `${prefix}/button--default/actual.png`,
        buildId: first,
        at: expect.any(String),
      },
    },
  });
});

test("공개 읽기 전용 배포는 로그인 없이 조회만 허용하고 모든 쓰기를 거부한다", async () => {
  const { request, env } = fixture();
  env.PUBLIC_READ_ONLY = "true";
  delete env.DB;
  expect((await request("/", undefined, "")).status).toBe(200);
  expect((await request("/api/builds", undefined, "")).status).toBe(200);
  const response = await request(build, undefined, "");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ decisions: {}, reviews: [] });
  for (const path of [decisionPath, reviewPath]) {
    expect((await request(path, put("approved"), "")).status).toBe(403);
  }
});
