import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Button,
  Heading,
  Icon,
  Link,
  Select,
  Spinner,
  Tag,
  type TagProps,
  Text,
} from "daleui";
import { css, cx } from "../styled-system/css";
import { A11yPanel } from "./a11y";
import { loadCapture } from "./crop";
import { type ImageSources, StoryImages, Thumbnail } from "./images";
import type {
  BuildReview,
  BuildReviewDecision,
  BuildSummary,
  Decision,
  ImageVariant,
  ReviewBuild,
  ReviewDecision,
  ReviewStory,
  StoryStatus,
} from "./review";
import { type StoryName, groupStories, storyName } from "./stories";

type Tone = NonNullable<TagProps["tone"]>;

const statuses = {
  changed: { label: "변경", tone: "warning" },
  added: { label: "추가", tone: "success" },
  removed: { label: "삭제", tone: "danger" },
  error: { label: "오류", tone: "danger" },
  unchanged: { label: "변경 없음", tone: "neutral" },
} satisfies Record<StoryStatus, { label: string; tone: Tone }>;
const decisionLabels = { approved: "승인", rejected: "반려" };
const reviewLabels = { approved: "승인", changes_requested: "변경 요청" };
/** PR-level UI Review actions are built but stay disabled until reviewer sign-in is wired up. */
const reviewActionsEnabled = false;
const dateTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "short",
});

const readOnly = import.meta.env.VITE_READ_ONLY === "true";
/** 빌드별 Storybook을 올린 별도 출처. PR Storybook은 신뢰할 수 없는 코드라 리뷰 앱과 출처를 나눕니다. */
const storybookOrigin: string | undefined =
  import.meta.env.VITE_STORYBOOK_ORIGIN?.replace(/\/+$/, "") || undefined;
/** 깜빡임 모드에서 기준과 현재 이미지를 바꾸는 간격(ms) */
const strobeInterval = 700;
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
type View = "test" | "review";
type CompareMode = "pair" | "diff" | "strobe";
type StrobeVariant = "expected" | "actual";
type StatusTone = "success" | "warning" | "danger";
type StatusIcon = "check" | "x" | "eye";

interface Selection {
  build: string | null;
  story: string | null;
  view: View;
}

type Go = (selection: Selection) => void;
type FollowLink = (
  event: MouseEvent<HTMLAnchorElement>,
  selection: Selection,
) => void;

type LoadResult<T> =
  | { state: "ready"; data: T; startedAt: number }
  | { state: "error"; status: number | undefined };

interface Change<T> {
  saved?: { value: T; at: number };
  saving?: boolean;
  error?: string;
}

/** 판정을 저장하고 성공 여부를 반환합니다. */
type SaveDecision = (
  buildId: string,
  storyId: string,
  decision: Decision | null,
) => Promise<boolean>;
type SaveReview = (
  buildId: string,
  decision: BuildReviewDecision | null,
) => void;

interface StoryItem {
  story: ReviewStory;
  name: StoryName;
}

class RequestError extends Error {
  constructor(readonly status: number) {
    super();
  }
}

function readSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  return {
    build: params.get("build") || null,
    story: params.get("story") || null,
    view:
      params.get("view") === "review" && !params.has("story")
        ? "review"
        : "test",
  };
}

function selectionHref({ build, story, view }: Selection) {
  const url = new URL(window.location.href);
  for (const [name, value] of [
    ["build", build],
    ["story", story],
    ["view", view === "review" ? view : null],
  ] as const) {
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function buildPath(buildId: string) {
  return `/api/builds/${encodeURIComponent(buildId)}`;
}

function storyPath(buildId: string, storyId: string) {
  return `${buildPath(buildId)}/stories/${encodeURIComponent(storyId)}`;
}

async function requestJson<T>(url: string, options: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, cache: "no-store" });
  if (!response.ok) throw new RequestError(response.status);
  if (
    response.redirected &&
    !response.headers.get("content-type")?.includes("application/json")
  ) {
    throw new RequestError(401);
  }
  return response.json();
}

function failureMessage(status: number | undefined, fallback: string) {
  if (status === 401 || status === 403) {
    return "접근 권한을 확인해 주세요. 로그인 세션이 만료되었다면 페이지를 새로고침해 주세요.";
  }
  return fallback;
}

function useResource<T>(url: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    url: string;
    attempt: number;
    value: LoadResult<T>;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    const startedAt = performance.now();
    requestJson<T>(url, { signal: controller.signal }).then(
      (data) => {
        if (!controller.signal.aborted) {
          setResult({
            url,
            attempt,
            value: { state: "ready", data, startedAt },
          });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({
            url,
            attempt,
            value: {
              state: "error",
              status: error instanceof RequestError ? error.status : undefined,
            },
          });
        }
      },
    );
    return () => controller.abort();
  }, [url, attempt]);

  return {
    result:
      result?.url === url && result.attempt === attempt
        ? result.value
        : undefined,
    retry: () => setAttempt((current) => current + 1),
  };
}

function imageSources(buildId: string, story: ReviewStory): ImageSources {
  const path = storyPath(buildId, story.id);
  return Object.fromEntries(
    story.images.map((variant) => [variant, `${path}/images/${variant}`]),
  );
}

/** 시각적 변경이 아닌 스토리(렌더링 실패, 접근성 위반만 생긴 스토리)에는 판정을 내리지 않습니다. */
function isDecidable({ status }: ReviewStory) {
  return status === "changed" || status === "added" || status === "removed";
}

function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function useReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(reducedMotionQuery).matches,
  );
}

export default function App() {
  const [selection, setSelection] = useState(readSelection);
  const [changes, setChanges] = useState<
    Record<string, Change<ReviewDecision | null>>
  >({});
  const [reviewChanges, setReviewChanges] = useState<
    Record<string, Change<BuildReview[]>>
  >({});
  const [expanded, setExpanded] = useState(false);
  const builds = useResource<BuildSummary[]>("/api/builds");
  const buildList = builds.result?.state === "ready" ? builds.result.data : [];
  const buildId = selection.build ?? buildList[0]?.id;
  const fullWidth = expanded && selection.view === "test";

  useEffect(() => {
    const onPopState = () => setSelection(readSelection());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const go: Go = (next) => {
    const href = selectionHref(next);
    const { pathname, search, hash } = window.location;
    if (href !== `${pathname}${search}${hash}`) {
      window.history.pushState(null, "", href);
      setSelection(next);
    }
  };

  const followLink: FollowLink = (event, next) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    go(next);
  };

  const saveDecision: SaveDecision = async (id, storyId, decision) => {
    if (readOnly) return false;
    const path = storyPath(id, storyId);
    if (changes[path]?.saving) return false;
    setChanges((current) => ({
      ...current,
      [path]: { saved: current[path]?.saved, saving: true },
    }));
    try {
      const result = await requestJson<{ decision: ReviewDecision | null }>(
        `${path}/decision`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision }),
        },
      );
      const at = performance.now();
      setChanges((current) => ({
        ...current,
        [path]: { saved: { value: result.decision, at } },
      }));
      return true;
    } catch (error) {
      setChanges((current) => ({
        ...current,
        [path]: {
          saved: current[path]?.saved,
          error: failureMessage(
            error instanceof RequestError ? error.status : undefined,
            "판정을 저장하지 못했습니다. 다시 시도해 주세요.",
          ),
        },
      }));
      return false;
    }
  };

  const saveReview: SaveReview = async (id, decision) => {
    if (readOnly || reviewChanges[id]?.saving) return;
    setReviewChanges((current) => ({
      ...current,
      [id]: { saved: current[id]?.saved, saving: true },
    }));
    try {
      const result = await requestJson<{ reviews: BuildReview[] }>(
        `${buildPath(id)}/review`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision }),
        },
      );
      const at = performance.now();
      setReviewChanges((current) => ({
        ...current,
        [id]: { saved: { value: result.reviews, at } },
      }));
    } catch (error) {
      setReviewChanges((current) => ({
        ...current,
        [id]: {
          saved: current[id]?.saved,
          error: failureMessage(
            error instanceof RequestError ? error.status : undefined,
            "리뷰를 저장하지 못했습니다. 다시 시도해 주세요.",
          ),
        },
      }));
    }
  };

  return (
    <>
      <header className={topBar}>
        <Text as="p" weight="semibold" className={brand}>
          <Icon name="palette" size="sm" tone="brand" aria-hidden="true" />
          DaleUI 시각적 테스트
        </Text>
        <div className={switcher}>
          {!builds.result ? (
            <Loading>PR 목록을 불러오는 중입니다.</Loading>
          ) : builds.result.state === "error" ? (
            <div className={inline}>
              <Text size="sm" tone="danger" role="alert">
                {failureMessage(
                  builds.result.status,
                  "PR 목록을 불러오지 못했습니다.",
                )}
              </Text>
              <Button
                size="sm"
                variant="outline"
                tone="neutral"
                onClick={builds.retry}
              >
                다시 시도
              </Button>
            </div>
          ) : (
            buildList.length > 0 && (
              <Select
                aria-label="PR 선택"
                placeholder="PR 선택"
                value={
                  buildList.some(({ id }) => id === buildId) ? buildId : ""
                }
                onChange={(event) => {
                  if (event.target.value)
                    go({
                      build: event.target.value,
                      story: null,
                      view: selection.view,
                    });
                }}
              >
                {buildList.map((build) => (
                  <option key={build.id} value={build.id}>
                    #{build.pr} {build.title}
                    {buildList.some(
                      ({ id, pr }) => pr === build.pr && id !== build.id,
                    )
                      ? ` · ${build.sha.slice(0, 7)}`
                      : ""}
                  </option>
                ))}
              </Select>
            )
          )}
        </div>
      </header>

      <main className={cx(content, fullWidth && contentFull)}>
        {buildId ? (
          <BuildWorkspace
            key={buildId}
            buildId={buildId}
            storyId={selection.story}
            view={selection.view}
            changes={changes}
            reviewChange={reviewChanges[buildId]}
            go={go}
            followLink={followLink}
            saveDecision={saveDecision}
            saveReview={saveReview}
            expanded={fullWidth}
            setExpanded={setExpanded}
          />
        ) : (
          builds.result?.state === "ready" && (
            <Empty title="아직 등록된 빌드가 없습니다">
              PR에서 시각적 테스트가 끝나면 여기에 표시됩니다.
            </Empty>
          )
        )}
      </main>
    </>
  );
}

function Loading({ children }: { children: ReactNode }) {
  return (
    <p className={inline} role="status">
      <Spinner size="sm" label={null} />
      <Text size="sm">{children}</Text>
    </p>
  );
}

function LoadError({
  retry,
  children,
}: {
  retry: () => void;
  children: ReactNode;
}) {
  return (
    <div className={notice}>
      <Text as="p" tone="danger" role="alert">
        {children}
      </Text>
      <Button variant="outline" tone="neutral" size="sm" onClick={retry}>
        다시 시도
      </Button>
    </div>
  );
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={notice}>
      <Heading level={2} size={5}>
        {title}
      </Heading>
      <Text as="p" size="sm">
        {children}
      </Text>
    </div>
  );
}

function BuildWorkspace({
  buildId,
  storyId,
  view,
  changes,
  reviewChange,
  go,
  followLink,
  saveDecision,
  saveReview,
  expanded,
  setExpanded,
}: {
  buildId: string;
  storyId: string | null;
  view: View;
  changes: Readonly<Record<string, Change<ReviewDecision | null>>>;
  reviewChange: Change<BuildReview[]> | undefined;
  go: Go;
  followLink: FollowLink;
  saveDecision: SaveDecision;
  saveReview: SaveReview;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  const { result, retry } = useResource<ReviewBuild>(buildPath(buildId));

  if (!result) return <Loading>빌드를 불러오는 중입니다.</Loading>;
  if (result.state === "error") {
    return (
      <LoadError retry={retry}>
        {failureMessage(
          result.status,
          result.status === 400 || result.status === 404
            ? "이 빌드를 찾을 수 없습니다. 위에서 다른 PR을 선택해 주세요."
            : "빌드를 불러오지 못했습니다.",
        )}
      </LoadError>
    );
  }

  const build = result.data;
  // A GET that started before an in-flight save may still return the old value.
  const getDecision = (id: string) => {
    const saved = changes[storyPath(build.id, id)]?.saved;
    return saved && saved.at >= result.startedAt
      ? saved.value
      : (build.decisions[id] ?? null);
  };
  const reviews =
    reviewChange?.saved && reviewChange.saved.at >= result.startedAt
      ? reviewChange.saved.value
      : build.reviews;

  const { changed, added, removed, unchanged, error } = build.counts;
  const passed = changed + added + unchanged;
  const errorItems = build.stories
    .filter(({ status }) => status === "error")
    .map((story) => ({ story, name: storyName(story.id) }));
  // 시각적으로는 같지만 접근성 위반이 새로 생겨 목록에 오른 스토리
  const a11yItems = build.stories
    .filter(({ status }) => status === "unchanged")
    .map((story) => ({ story, name: storyName(story.id) }));
  const groups = groupStories(build.stories.filter(isDecidable));
  const changeItems = groups.flatMap(({ stories }) => stories);
  const newViolations = build.stories.reduce(
    (sum, { a11y }) => sum + (a11y?.newViolations.length ?? 0),
    0,
  );
  const a11ySentence = newViolations
    ? `접근성 위반 ${newViolations}건이 새로 생겼습니다.`
    : "";
  const decisions = changeItems.map(
    ({ story }) => getDecision(story.id)?.decision,
  );
  const approved = decisions.filter((value) => value === "approved").length;
  const rejected = decisions.filter((value) => value === "rejected").length;
  const undecided = decisions.length - approved - rejected;
  const pending = changeItems.length;
  const changesRequested = reviews.some(
    ({ decision }) => decision === "changes_requested",
  );
  const reviewApproved = reviews.some(
    ({ decision }) => decision === "approved",
  );

  const test: { tone: StatusTone; icon: StatusIcon; text: string } = error
    ? { tone: "danger", icon: "x", text: `실패 ${error}건` }
    : rejected
      ? { tone: "danger", icon: "x", text: `반려 ${rejected}건` }
      : undecided
        ? { tone: "warning", icon: "eye", text: `승인 대기 ${undecided}건` }
        : { tone: "success", icon: "check", text: "통과" };
  const testDetail = error
    ? `${passed + error}개 중 ${passed}개 렌더링 성공`
    : pending
      ? approved === pending
        ? `변경 ${pending}건 모두 승인`
        : `변경 ${pending}건 중 ${approved}건 승인`
      : `${passed}개 스토리 모두 동일`;
  const review: { tone: StatusTone; icon: StatusIcon; text: string } =
    changesRequested
      ? { tone: "danger", icon: "x", text: "변경 요청됨" }
      : reviewApproved
        ? { tone: "success", icon: "check", text: "승인됨" }
        : pending
          ? { tone: "warning", icon: "eye", text: "리뷰 대기" }
          : { tone: "success", icon: "check", text: "변경 없음" };
  const reviewDetail = reviews.length
    ? `리뷰어 ${reviews.length}명`
    : pending
      ? (
          [
            ["변경", changed],
            ["추가", added],
            ["삭제", removed],
          ] as const
        )
          .filter(([, count]) => count > 0)
          .map(([label, count]) => `${label} ${count}`)
          .join(" · ")
      : "검토할 변경이 없습니다";

  const testClauses: (readonly [string, string])[] = [];
  if (error)
    testClauses.push([
      `${error}개 스토리가 렌더링에 실패했고`,
      `${error}개 스토리가 렌더링에 실패했습니다`,
    ]);
  if (rejected)
    testClauses.push([
      `변경 ${rejected}건이 반려되었고`,
      `변경 ${rejected}건이 반려되었습니다`,
    ]);
  if (undecided)
    testClauses.push([
      `시각적 변경 ${undecided}건이 승인을 기다리고`,
      `시각적 변경 ${undecided}건이 승인을 기다립니다`,
    ]);
  if (!testClauses.length)
    testClauses.push(
      pending
        ? ["", `시각적 변경 ${pending}건이 모두 승인되었습니다`]
        : newViolations
          ? ["", "시각적 변경은 없습니다"]
          : ["", "모든 스토리가 통과했고 시각적 변경이 없습니다"],
    );
  const verdict = readOnly
    ? [
        error ? `${error}개 스토리가 렌더링에 실패했습니다.` : "",
        pending
          ? `시각적 변경점 ${pending}건이 있습니다.`
          : error
            ? ""
            : newViolations
              ? "시각적 변경점은 없습니다."
              : "모든 스토리가 통과했고 시각적 변경점이 없습니다.",
        a11ySentence,
      ]
        .filter(Boolean)
        .join(" ")
    : [
        // 각 조각은 [연결형("~고"), 종결형]이며 마지막 조각만 종결형으로 씁니다.
        `${testClauses
          .map(([joined, final], index) =>
            index === testClauses.length - 1 ? final : joined,
          )
          .join(" ")}.`,
        a11ySentence,
        changesRequested
          ? "PR 리뷰에서 변경이 요청되었습니다."
          : reviewApproved
            ? "PR 리뷰에서 승인되었습니다."
            : pending
              ? "PR 리뷰를 기다리고 있습니다."
              : "",
      ]
        .filter(Boolean)
        .join(" ");

  return (
    <div className={stack}>
      {!expanded && (
        <>
          <header className={prHeader}>
            <Heading level={1} size={3} className={prTitle}>
              <span className={prNumber}>#{build.pr}</span> {build.title}
            </Heading>
            <p className={meta}>
              <span>
                <code title={`기준 커밋 ${build.baseline}`}>
                  {build.baseline.slice(0, 7)}
                </code>{" "}
                →{" "}
                <code title={`비교 커밋 ${build.sha}`}>
                  {build.sha.slice(0, 7)}
                </code>
              </span>
              <time dateTime={build.createdAt}>
                {dateTime.format(new Date(build.createdAt))}
              </time>
              <Link
                href={`https://github.com/DaleStudy/daleui/pull/${build.pr}`}
                external
                size="sm"
                aria-label={`GitHub에서 PR #${build.pr} 보기 (새 탭)`}
                className={inline}
              >
                GitHub <Icon name="externalLink" size="xs" aria-hidden="true" />
              </Link>
              {storybookOrigin && build.storybook && (
                <Link
                  href={`${storybookOrigin}/${build.id}/`}
                  external
                  size="sm"
                  aria-label="이 빌드의 Storybook 보기 (새 탭)"
                  className={inline}
                >
                  Storybook{" "}
                  <Icon name="externalLink" size="xs" aria-hidden="true" />
                </Link>
              )}
            </p>
            <p className={verdictStyle}>{verdict}</p>
            {readOnly && (
              <p className={meta}>
                승인·리뷰 기능은 로그인 연동 후 추가될 예정입니다.
              </p>
            )}
          </header>

          {!readOnly && (
            <nav className={cards} aria-label="결과 보기">
              <StatusCard
                title="UI Test"
                {...test}
                detail={testDetail}
                selection={{
                  build: build.id,
                  story: view === "test" ? storyId : null,
                  view: "test",
                }}
                active={view === "test"}
                followLink={followLink}
              />
              <StatusCard
                title="UI Review"
                {...review}
                detail={reviewDetail}
                selection={{ build: build.id, story: null, view: "review" }}
                active={view === "review"}
                followLink={followLink}
              />
            </nav>
          )}
        </>
      )}

      {view === "review" && !readOnly ? (
        <ReviewTab
          build={build}
          groups={groups}
          reviews={reviews}
          change={reviewChange}
          getDecision={getDecision}
          followLink={followLink}
          save={(decision) => saveReview(build.id, decision)}
        />
      ) : errorItems.length + changeItems.length + a11yItems.length === 0 ? (
        <Empty title="모든 스토리가 통과했습니다">
          {passed}개 스토리가 기준 이미지와 같습니다.
        </Empty>
      ) : (
        <TestTab
          build={build}
          errorItems={errorItems}
          groups={groups}
          a11yItems={a11yItems}
          storyId={storyId}
          getDecision={getDecision}
          changes={changes}
          go={go}
          followLink={followLink}
          saveDecision={saveDecision}
          expanded={expanded}
          setExpanded={setExpanded}
        />
      )}
    </div>
  );
}

function StatusCard({
  title,
  tone,
  icon,
  text,
  detail,
  selection,
  active,
  followLink,
}: {
  title: string;
  tone: StatusTone;
  icon: StatusIcon;
  text: string;
  detail: string;
  selection: Selection;
  active: boolean;
  followLink: FollowLink;
}) {
  return (
    <a
      href={selectionHref(selection)}
      className={card}
      aria-current={active ? "page" : undefined}
      onClick={(event) => followLink(event, selection)}
    >
      <Text size="sm" weight="semibold">
        {title}
      </Text>
      <span className={cardStatus}>
        <Icon name={icon} tone={tone} size="lg" aria-hidden="true" />
        <Text tone={tone} weight="bold">
          {text}
        </Text>
      </span>
      <Text size="sm">{detail}</Text>
    </a>
  );
}

function DecisionMark({ decision }: { decision: Decision | undefined }) {
  return decision ? (
    <Icon
      name={decision === "approved" ? "check" : "x"}
      tone={decision === "approved" ? "success" : "danger"}
      size="sm"
      aria-hidden="true"
    />
  ) : null;
}

function TestTab({
  build,
  errorItems,
  groups,
  a11yItems,
  storyId,
  getDecision,
  changes,
  go,
  followLink,
  saveDecision,
  expanded,
  setExpanded,
}: {
  build: ReviewBuild;
  errorItems: StoryItem[];
  groups: { key: string; label: string; stories: StoryItem[] }[];
  a11yItems: StoryItem[];
  storyId: string | null;
  getDecision: (id: string) => ReviewDecision | null;
  changes: Readonly<Record<string, Change<ReviewDecision | null>>>;
  go: Go;
  followLink: FollowLink;
  saveDecision: SaveDecision;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  const listRef = useRef<HTMLElement>(null);
  const [bulk, setBulk] = useState<{ done: number; total: number }>();
  const sections = [
    ...(errorItems.length
      ? [{ key: "errors", label: "렌더링 실패", stories: errorItems }]
      : []),
    ...groups,
    ...(a11yItems.length
      ? [{ key: "a11y", label: "접근성 위반", stories: a11yItems }]
      : []),
  ];
  const ordered = sections.flatMap(({ stories }) => stories);
  const index = storyId
    ? ordered.findIndex(({ story }) => story.id === storyId)
    : 0;
  const current = ordered[index];
  const previous = ordered[index - 1]?.story;
  const next = ordered[index + 1]?.story;
  const undecided = ordered
    .filter(({ story }) => isDecidable(story) && !getDecision(story.id))
    .map(({ story }) => story.id);

  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !item) return;
    const bounds = list.getBoundingClientRect();
    const itemBounds = item.getBoundingClientRect();
    if (itemBounds.top < bounds.top)
      list.scrollTop -= bounds.top - itemBounds.top;
    else if (itemBounds.bottom > bounds.bottom)
      list.scrollTop += itemBounds.bottom - bounds.bottom;
  }, [current?.story.id, expanded]);

  useEffect(() => {
    const timer = setTimeout(() => {
      for (const story of [next, previous]) {
        // 이웃 스토리를 미리 불러와 이동하자마자 보이게 합니다.
        if (story)
          for (const src of Object.values(imageSources(build.id, story)))
            void loadCapture(src);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [build.id, next, previous]);

  const select = (story: ReviewStory) =>
    go({ build: build.id, story: story.id, view: "test" });

  async function approveAll() {
    if (bulk) return;
    const ids = undecided;
    setBulk({ done: 0, total: ids.length });
    for (const [done, id] of ids.entries()) {
      if (!(await saveDecision(build.id, id, "approved"))) break;
      setBulk({ done: done + 1, total: ids.length });
    }
    setBulk(undefined);
  }

  return (
    <div className={expanded ? undefined : testGrid}>
      {!expanded && (
        <div className={sidebar}>
          {!readOnly && (undecided.length > 0 || bulk) && (
            <div className={inline} aria-live="polite">
              <Button
                size="sm"
                variant="outline"
                aria-disabled={!!bulk}
                className={action}
                onClick={approveAll}
              >
                {bulk ? (
                  <>
                    <Spinner size="sm" label={null} />
                    승인 중 {bulk.done}/{bulk.total}
                  </>
                ) : (
                  <>
                    <Icon name="check" size="sm" aria-hidden="true" />
                    남은 변경 모두 승인 ({undecided.length})
                  </>
                )}
              </Button>
            </div>
          )}
          <nav ref={listRef} className={storyNav} aria-label="스토리 목록">
            {sections.map((section) => (
              <section key={section.key} className={groupStyle}>
                <h2 className={groupTitle}>
                  {section.label}
                  <span className={groupCount}>{section.stories.length}</span>
                </h2>
                <ul className={storyList}>
                  {section.stories.map(({ story, name }) => {
                    const decision = getDecision(story.id)?.decision;
                    const newA11y = story.a11y?.newViolations.length ?? 0;
                    const selection = {
                      build: build.id,
                      story: story.id,
                      view: "test" as const,
                    };
                    return (
                      <li key={story.id}>
                        <a
                          href={selectionHref(selection)}
                          className={storyLink}
                          aria-current={
                            story.id === current?.story.id ? "page" : undefined
                          }
                          title={story.id}
                          onClick={(event) => followLink(event, selection)}
                        >
                          <span
                            className={cx(
                              dot,
                              dotTones[statuses[story.status].tone],
                            )}
                            aria-hidden="true"
                          />
                          <span className={storyLinkName}>
                            {story.status === "error" ||
                            story.status === "unchanged"
                              ? name.full
                              : name.name}
                          </span>
                          <span className={srOnly}>
                            {statuses[story.status].label}
                            {decision && `, ${decisionLabels[decision]}`}
                            {newA11y > 0 && `, 새 접근성 위반 ${newA11y}건`}
                          </span>
                          {newA11y > 0 && (
                            <Icon
                              name="circleAlert"
                              tone="danger"
                              size="sm"
                              aria-hidden="true"
                            />
                          )}
                          <DecisionMark decision={decision} />
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </nav>
        </div>
      )}
      {current ? (
        <StoryViewer
          buildId={build.id}
          story={current.story}
          name={current.name.full}
          storybookUrl={
            storybookOrigin &&
            build.storybook &&
            current.story.status !== "removed"
              ? `${storybookOrigin}/${build.id}/?path=/story/${encodeURIComponent(current.story.id)}`
              : undefined
          }
          position={index + 1}
          total={ordered.length}
          onPrevious={previous && (() => select(previous))}
          onNext={next && (() => select(next))}
          decision={getDecision(current.story.id)}
          change={changes[storyPath(build.id, current.story.id)]}
          save={(decision) =>
            void saveDecision(build.id, current.story.id, decision)
          }
          locked={!!bulk}
          expanded={expanded}
          setExpanded={setExpanded}
        />
      ) : (
        <div className={notice}>
          <Heading level={2} size={5}>
            스토리를 찾을 수 없습니다
          </Heading>
          <Text as="p" size="sm">
            이 빌드에 없는 스토리입니다.{" "}
            <a
              href={selectionHref({
                build: build.id,
                story: ordered[0].story.id,
                view: "test",
              })}
              className={textLink}
              onClick={(event) =>
                followLink(event, {
                  build: build.id,
                  story: ordered[0].story.id,
                  view: "test",
                })
              }
            >
              첫 번째 스토리부터 보기
            </a>
          </Text>
        </div>
      )}
    </div>
  );
}

function StoryViewer({
  buildId,
  story,
  name,
  storybookUrl,
  position,
  total,
  onPrevious,
  onNext,
  decision,
  change,
  save,
  locked,
  expanded,
  setExpanded,
}: {
  buildId: string;
  story: ReviewStory;
  name: string;
  /** 이 스토리를 연 빌드 Storybook 주소. 올리지 않았거나 현재 빌드에 없는 스토리면 없습니다. */
  storybookUrl: string | undefined;
  position: number;
  total: number;
  onPrevious: (() => void) | undefined;
  onNext: (() => void) | undefined;
  decision: ReviewDecision | null;
  change: Change<ReviewDecision | null> | undefined;
  save: (decision: Decision | null) => void;
  /** 일괄 승인 중에는 개별 판정을 막습니다. */
  locked: boolean;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  const articleRef = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<CompareMode>("pair");
  const [strobeShown, setStrobeShown] = useState<StrobeVariant>("expected");
  const [strobePaused, setStrobePaused] = useState(false);
  const reducedMotion = useReducedMotion();
  const busy = (change?.saving ?? false) || locked;
  const failed = story.status === "error";
  const decidable = isDecidable(story);
  const hasDiff = story.images.includes("diff");
  const canStrobe =
    story.status === "changed" &&
    story.images.includes("expected") &&
    story.images.includes("actual");
  const strobing = mode === "strobe" && canStrobe;
  // 움직임 줄이기를 켠 사용자에게는 자동으로 바꾸지 않고 직접 전환하게 합니다.
  const autoFlip = strobing && !strobePaused && !reducedMotion;
  const show: ImageVariant[] =
    story.status === "added" || story.status === "unchanged"
      ? story.images.filter((variant) => variant === "actual")
      : story.status === "removed"
        ? ["expected"]
        : mode === "diff" && hasDiff
          ? ["diff"]
          : strobing
            ? [strobeShown]
            : (["expected", "actual"] as const).filter((variant) =>
                story.images.includes(variant),
              );
  const flipStrobe = () =>
    setStrobeShown((shown) => (shown === "expected" ? "actual" : "expected"));

  useEffect(() => {
    if (!autoFlip) return;
    const timer = setInterval(flipStrobe, strobeInterval);
    return () => clearInterval(timer);
  }, [autoFlip, story.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select") !== null))
      )
        return;
      const action =
        event.key === "ArrowLeft" || event.key.toLowerCase() === "k"
          ? onPrevious
          : event.key === "ArrowRight" || event.key.toLowerCase() === "j"
            ? onNext
            : event.key === "Escape" && expanded
              ? () => setExpanded(false)
              : event.key === " " &&
                  strobing &&
                  // 버튼과 링크에서는 스페이스가 그 컨트롤을 누릅니다.
                  !(
                    target instanceof HTMLElement &&
                    target.closest("button, a, [role='button']") !== null
                  )
                ? reducedMotion
                  ? flipStrobe
                  : () => setStrobePaused((paused) => !paused)
                : undefined;
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onPrevious, onNext, expanded, setExpanded, strobing, reducedMotion]);

  useEffect(() => {
    const article = articleRef.current;
    if (article && article.getBoundingClientRect().top < 0)
      article.scrollIntoView({ block: "start" });
  }, [story.id]);

  return (
    <article ref={articleRef} className={viewer} aria-labelledby="story-title">
      <header className={viewerHeader}>
        <div className={viewerRow}>
          <div className={nameBlock}>
            <div className={inline}>
              <Tag tone={statuses[story.status].tone}>
                {statuses[story.status].label}
              </Tag>
              <Heading level={2} size={5} id="story-title" className={wrapText}>
                {name}
              </Heading>
            </div>
            <div className={inline}>
              <code className={rawId}>{story.id}</code>
              {storybookUrl && (
                <Link
                  href={storybookUrl}
                  external
                  size="sm"
                  aria-label={`${name} Storybook에서 열기 (새 탭)`}
                  className={inline}
                >
                  Storybook에서 열기{" "}
                  <Icon name="externalLink" size="xs" aria-hidden="true" />
                </Link>
              )}
            </div>
          </div>
          <div className={inline} role="group" aria-label="스토리 이동">
            <Text size="sm" aria-live="polite" className={positionText}>
              {position} / {total}
            </Text>
            <Button
              size="sm"
              variant="outline"
              tone="neutral"
              disabled={!onPrevious}
              aria-keyshortcuts="ArrowLeft K"
              onClick={onPrevious}
            >
              <Icon name="chevronLeft" size="sm" aria-hidden="true" />
              이전
            </Button>
            <Button
              size="sm"
              variant="outline"
              tone="neutral"
              disabled={!onNext}
              aria-keyshortcuts="ArrowRight J"
              onClick={onNext}
            >
              다음
              <Icon name="chevronRight" size="sm" aria-hidden="true" />
            </Button>
          </div>
        </div>
        {!failed && (
          <div className={viewerRow}>
            <div className={inline}>
              {story.status === "changed" && (
                <div className={segmented} role="group" aria-label="비교 방식">
                  <Button
                    size="sm"
                    variant={mode === "pair" ? "solid" : "ghost"}
                    tone={mode === "pair" ? "brand" : "neutral"}
                    aria-pressed={mode === "pair"}
                    onClick={() => setMode("pair")}
                  >
                    나란히
                  </Button>
                  <Button
                    size="sm"
                    variant={mode === "diff" ? "solid" : "ghost"}
                    tone={mode === "diff" ? "brand" : "neutral"}
                    aria-pressed={mode === "diff"}
                    disabled={!hasDiff}
                    title={hasDiff ? undefined : "차이 이미지가 없습니다"}
                    onClick={() => setMode("diff")}
                  >
                    차이
                  </Button>
                  <Button
                    size="sm"
                    variant={mode === "strobe" ? "solid" : "ghost"}
                    tone={mode === "strobe" ? "brand" : "neutral"}
                    aria-pressed={mode === "strobe"}
                    disabled={!canStrobe}
                    title={
                      canStrobe
                        ? "기준과 현재 이미지를 같은 자리에서 번갈아 보여줍니다"
                        : "기준·현재 이미지가 모두 있어야 합니다"
                    }
                    onClick={() => setMode("strobe")}
                  >
                    깜빡임
                  </Button>
                </div>
              )}
              {strobing && (
                <div className={inline} role="group" aria-label="깜빡임 제어">
                  <span aria-live={autoFlip ? "off" : "polite"}>
                    <Tag tone={strobeShown === "expected" ? "neutral" : "info"}>
                      {strobeShown === "expected" ? "기준" : "현재"} 표시 중
                    </Tag>
                  </span>
                  {!reducedMotion && (
                    <Button
                      size="sm"
                      variant="outline"
                      tone="neutral"
                      aria-keyshortcuts="Space"
                      onClick={() => setStrobePaused(!strobePaused)}
                    >
                      {strobePaused ? "재생" : "일시정지"}
                    </Button>
                  )}
                  {!autoFlip && (
                    <Button
                      size="sm"
                      variant="outline"
                      tone="neutral"
                      aria-keyshortcuts={reducedMotion ? "Space" : undefined}
                      onClick={flipStrobe}
                    >
                      {strobeShown === "expected" ? "현재 보기" : "기준 보기"}
                    </Button>
                  )}
                </div>
              )}
              <Button
                size="sm"
                variant="ghost"
                tone="neutral"
                aria-pressed={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? "전체 화면 끝내기" : "전체 화면"}
              </Button>
            </div>
            <div className={inline}>
              {!readOnly && decidable && (
                <span className={inline} role="status">
                  {change?.saving ? (
                    <>
                      <Spinner label={null} size="sm" />
                      <Text size="sm">저장 중</Text>
                    </>
                  ) : decision ? (
                    <>
                      <DecisionMark decision={decision.decision} />
                      <Text
                        size="sm"
                        title={dateTime.format(new Date(decision.at))}
                      >
                        {decision.reviewer} ·{" "}
                        {decisionLabels[decision.decision]}
                      </Text>
                    </>
                  ) : (
                    <Text size="sm">승인 대기</Text>
                  )}
                </span>
              )}
              {!readOnly && decidable && (
                <div className={inline} role="group" aria-label="스토리 판정">
                  <Button
                    size="sm"
                    variant={
                      decision?.decision === "approved" ? "solid" : "outline"
                    }
                    aria-pressed={decision?.decision === "approved"}
                    aria-disabled={busy}
                    className={action}
                    onClick={() => {
                      if (!busy) save("approved");
                    }}
                  >
                    승인
                  </Button>
                  <Button
                    size="sm"
                    tone="danger"
                    variant={
                      decision?.decision === "rejected" ? "solid" : "outline"
                    }
                    aria-pressed={decision?.decision === "rejected"}
                    aria-disabled={busy}
                    className={action}
                    onClick={() => {
                      if (!busy) save("rejected");
                    }}
                  >
                    반려
                  </Button>
                  <Button
                    size="sm"
                    tone="neutral"
                    variant="ghost"
                    aria-disabled={busy || !decision}
                    className={action}
                    onClick={() => {
                      if (!busy && decision) save(null);
                    }}
                  >
                    초기화
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
        {change?.error && (
          <Text as="p" size="sm" tone="danger" role="alert">
            {change.error}
          </Text>
        )}
      </header>
      {failed ? (
        <div className={errorBox}>
          <Text as="p" weight="semibold" tone="danger">
            렌더링에 실패해 스크린샷을 만들지 못했습니다.
          </Text>
          <pre className={errorText}>
            {story.error ?? "오류 메시지가 없습니다."}
          </pre>
        </div>
      ) : (
        <>
          {story.status !== "changed" && (
            <p className={note}>
              <Icon name="info" size="sm" tone="info" aria-hidden="true" />
              <Text size="sm">
                {story.status === "added"
                  ? "새로 추가된 스토리입니다. 비교할 기준 이미지가 없어 현재 이미지만 표시합니다."
                  : story.status === "removed"
                    ? "삭제된 스토리입니다. 현재 빌드에는 없어 기준 이미지만 표시합니다."
                    : show.length
                      ? "시각적 변경은 없지만 접근성 위반이 새로 생긴 스토리입니다. 현재 이미지만 표시합니다."
                      : "시각적 변경은 없지만 접근성 위반이 새로 생긴 스토리입니다. 이 스토리의 이미지는 저장되지 않았습니다."}
              </Text>
            </p>
          )}
          {/* 접근성 위반만 생긴 스토리는 위반 목록이 핵심이라 이미지보다 먼저 보여줍니다. */}
          {story.status === "unchanged" && story.a11y && (
            <A11yPanel a11y={story.a11y} />
          )}
          {show.length > 0 && (
            <StoryImages
              key={story.id}
              sources={imageSources(buildId, story)}
              show={show}
              label={name}
            />
          )}
          {story.status !== "unchanged" && story.a11y && (
            <A11yPanel a11y={story.a11y} />
          )}
        </>
      )}
    </article>
  );
}

function ReviewTab({
  build,
  groups,
  reviews,
  change,
  getDecision,
  followLink,
  save,
}: {
  build: ReviewBuild;
  groups: { key: string; label: string; stories: StoryItem[] }[];
  reviews: BuildReview[];
  change: Change<BuildReview[]> | undefined;
  getDecision: (id: string) => ReviewDecision | null;
  followLink: FollowLink;
  save: (decision: BuildReviewDecision | null) => void;
}) {
  const saving = change?.saving ?? false;

  return (
    <div className={reviewGrid}>
      <aside className={reviewPanel} aria-labelledby="review-panel-title">
        <Heading level={2} size={5} id="review-panel-title">
          PR 리뷰
        </Heading>
        {reviews.length === 0 ? (
          <Text as="p" size="sm">
            아직 리뷰가 없습니다.
          </Text>
        ) : (
          <ul className={reviewerList}>
            {reviews.map((item) => (
              <li key={item.reviewer} className={reviewerRow}>
                <Icon
                  name={item.decision === "approved" ? "check" : "x"}
                  tone={item.decision === "approved" ? "success" : "danger"}
                  size="sm"
                  aria-hidden="true"
                />
                <div className={nameBlock}>
                  <Text size="sm" weight="semibold" className={wrapText}>
                    {item.reviewer}
                  </Text>
                  <Text size="sm">
                    {reviewLabels[item.decision]} ·{" "}
                    <time dateTime={item.at}>
                      {dateTime.format(new Date(item.at))}
                    </time>
                  </Text>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className={reviewActions}>
          <div className={inline} role="group" aria-label="PR 리뷰 남기기">
            <Button
              size="sm"
              disabled={!reviewActionsEnabled || readOnly || saving}
              className={action}
              onClick={() => save("approved")}
            >
              승인
            </Button>
            <Button
              size="sm"
              tone="danger"
              variant="outline"
              disabled={!reviewActionsEnabled || readOnly || saving}
              className={action}
              onClick={() => save("changes_requested")}
            >
              변경 요청
            </Button>
            {reviews.length > 0 && (
              <Button
                size="sm"
                tone="neutral"
                variant="ghost"
                disabled={!reviewActionsEnabled || readOnly || saving}
                className={action}
                onClick={() => save(null)}
              >
                내 리뷰 철회
              </Button>
            )}
          </div>
          {!reviewActionsEnabled && (
            <Text as="p" size="sm">
              PR 리뷰 승인·변경 요청은 로그인 연동 후 활성화됩니다.
            </Text>
          )}
          {saving && <Loading>리뷰를 저장하는 중입니다.</Loading>}
          {change?.error && (
            <Text as="p" size="sm" tone="danger" role="alert">
              {change.error}
            </Text>
          )}
        </div>
      </aside>

      <section className={stack} aria-label="시각적 변경">
        {groups.length === 0 ? (
          <Empty title="검토할 시각적 변경이 없습니다">
            기준 이미지와 비교해 달라지거나 추가·삭제된 스토리가 없습니다.
          </Empty>
        ) : (
          groups.map((group) => (
            <section key={group.key} className={thumbGroup}>
              <h2 className={groupTitle}>
                {group.label}
                <span className={groupCount}>{group.stories.length}</span>
              </h2>
              <ul className={thumbGrid}>
                {group.stories.map(({ story, name }) => {
                  const decision = getDecision(story.id)?.decision;
                  const variant =
                    story.status === "removed" ? "expected" : "actual";
                  const src = imageSources(build.id, story)[variant];
                  const selection = {
                    build: build.id,
                    story: story.id,
                    view: "test" as const,
                  };
                  return (
                    <li key={story.id}>
                      <a
                        href={selectionHref(selection)}
                        className={thumbCard}
                        title={story.id}
                        onClick={(event) => followLink(event, selection)}
                      >
                        {src ? (
                          <Thumbnail src={src} label={name.full} />
                        ) : (
                          <span className={thumbMissing}>이미지 없음</span>
                        )}
                        <span className={thumbMeta}>
                          <span
                            className={cx(
                              dot,
                              dotTones[statuses[story.status].tone],
                            )}
                            aria-hidden="true"
                          />
                          <span className={storyLinkName}>{name.name}</span>
                          <span className={srOnly}>
                            {statuses[story.status].label}
                            {decision && `, ${decisionLabels[decision]}`}
                          </span>
                          <DecisionMark decision={decision} />
                        </span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </section>
    </div>
  );
}

const focusRing = {
  outlineColor: "border.brand.focus",
  outlineStyle: "solid",
  outlineWidth: "lg",
  outlineOffset: "2",
} as const;

const topBar = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12",
  px: { base: "16", md: "24" },
  py: "12",
  bg: "bg.neutral",
  borderBottom: "neutral",
});
const brand = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "8",
  whiteSpace: "nowrap",
});
const switcher = css({
  width: { base: "100%", sm: "24rem" },
  minWidth: 0,
});
const content = css({
  maxWidth: "80rem",
  mx: "auto",
  px: { base: "16", md: "24" },
  py: { base: "20", md: "32" },
});
const contentFull = css({ maxWidth: "none" });
const stack = css({
  display: "grid",
  gap: { base: "20", md: "24" },
  alignContent: "start",
  minWidth: 0,
});
const inline = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "8",
  minWidth: 0,
});
const notice = css({
  display: "grid",
  gap: "8",
  justifyItems: "start",
  py: "32",
  wordBreak: "keep-all",
});
const wrapText = css({ overflowWrap: "anywhere" });
const prHeader = css({ display: "grid", gap: "8", minWidth: 0 });
const prTitle = css({ overflowWrap: "anywhere", wordBreak: "keep-all" });
const prNumber = css({ color: "fg.neutral" });
const meta = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  columnGap: "16",
  rowGap: "4",
  textStyle: "body.sm",
  color: "fg.neutral",
});
const verdictStyle = css({
  mt: "8",
  textStyle: "body.lg",
  fontWeight: "semibold",
  color: "fg.neutral.active",
  wordBreak: "keep-all",
});
const cards = css({
  display: "grid",
  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  gap: { base: "8", md: "16" },
});
const card = css({
  display: "grid",
  gap: "8",
  alignContent: "start",
  minWidth: 0,
  p: { base: "12", md: "20" },
  bg: "bg.neutral",
  border: "neutral",
  borderRadius: "lg",
  wordBreak: "keep-all",
  overflowWrap: "anywhere",
  transition: "background-color 0.15s, border-color 0.15s",
  _hover: { bg: "bg.neutral.hover" },
  "&[aria-current]": {
    borderColor: "border.brand",
    boxShadow: "inset 0 0 0 1px {colors.border.brand}",
  },
  _focusVisible: focusRing,
});
const cardStatus = css({
  display: "flex",
  alignItems: "center",
  gap: "8",
  fontSize: { base: "md", md: "xl" },
});
const nameBlock = css({ display: "grid", gap: "4", minWidth: 0 });
const rawId = css({
  textStyle: "caption",
  color: "fg.neutral",
  fontFamily: "mono",
  overflowWrap: "anywhere",
});
const textLink = css({
  textStyle: "body.sm",
  fontWeight: "semibold",
  color: "fg.brand",
  _hover: { textDecoration: "underline" },
  _focusVisible: focusRing,
});
const testGrid = css({
  display: "grid",
  gridTemplateColumns: {
    base: "minmax(0, 1fr)",
    lg: "minmax(0, 15rem) minmax(0, 1fr)",
  },
  gap: { base: "16", lg: "24" },
  alignItems: "start",
});
const sidebar = css({
  display: "grid",
  gap: "8",
  minWidth: 0,
  position: { lg: "sticky" },
  top: "16",
});
const storyNav = css({
  display: "grid",
  gap: "16",
  maxHeight: { base: "14rem", lg: "calc(100dvh - 6rem)" },
  overflowY: "auto",
  p: "8",
  border: "neutral",
  borderRadius: "md",
});
const groupStyle = css({ display: "grid", gap: "4" });
const groupTitle = css({
  display: "flex",
  justifyContent: "space-between",
  gap: "8",
  px: "8",
  textStyle: "caption",
  fontWeight: "semibold",
  color: "fg.neutral",
  overflowWrap: "anywhere",
});
const groupCount = css({ fontWeight: "normal" });
const storyList = css({ display: "grid", gap: "2", listStyle: "none" });
const storyLink = css({
  display: "flex",
  alignItems: "center",
  gap: "8",
  px: "8",
  py: "4",
  borderRadius: "sm",
  textStyle: "body.sm",
  color: "fg.neutral.active",
  _hover: { bg: "bg.neutral.hover" },
  "&[aria-current]": { bg: "bg.brand", fontWeight: "semibold" },
  _focusVisible: focusRing,
});
const storyLinkName = css({ flex: "1", minWidth: 0, overflowWrap: "anywhere" });
const dot = css({
  flexShrink: 0,
  width: "0.5rem",
  height: "0.5rem",
  borderRadius: "full",
});
const dotTones: Record<Tone, string> = {
  brand: css({ bg: "bgSolid.brand" }),
  neutral: css({ bg: "bgSolid.neutral" }),
  success: css({ bg: "bgSolid.success" }),
  warning: css({ bg: "bgSolid.warning" }),
  danger: css({ bg: "bgSolid.danger" }),
  info: css({ bg: "bgSolid.info" }),
};
const srOnly = css({ srOnly: true });
const viewer = css({
  display: "grid",
  gap: "16",
  alignContent: "start",
  minWidth: 0,
  scrollMarginTop: "16",
});
const viewerHeader = css({
  display: "grid",
  gap: "12",
  py: "12",
  bg: "appBg",
  borderBottom: "neutral",
  position: { md: "sticky" },
  top: "0",
  zIndex: 1,
});
const viewerRow = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12",
  minWidth: 0,
});
const positionText = css({
  fontVariantNumeric: "tabular-nums",
  color: "fg.neutral",
  px: "4",
});
const segmented = css({
  display: "inline-flex",
  gap: "2",
  p: "2",
  border: "neutral",
  borderRadius: "md",
});
const action = css({
  '&[aria-disabled="true"]': { opacity: 0.65, cursor: "not-allowed" },
});
const note = css({
  display: "flex",
  alignItems: "start",
  gap: "8",
  p: "12",
  bg: "bg.info",
  borderRadius: "md",
  wordBreak: "keep-all",
});
const errorBox = css({
  display: "grid",
  gap: "12",
  p: "16",
  bg: "bg.danger",
  border: "danger",
  borderRadius: "md",
  minWidth: 0,
});
const errorText = css({
  textStyle: "code",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});
const reviewGrid = css({
  display: "grid",
  gridTemplateColumns: {
    base: "minmax(0, 1fr)",
    lg: "minmax(0, 1fr) minmax(0, 18rem)",
  },
  gap: { base: "20", lg: "32" },
  alignItems: "start",
});
const reviewPanel = css({
  display: "grid",
  gap: "12",
  p: "16",
  border: "neutral",
  borderRadius: "lg",
  minWidth: 0,
  position: { lg: "sticky" },
  top: "16",
  order: { lg: 2 },
});
const reviewerList = css({ display: "grid", gap: "12", listStyle: "none" });
const reviewerRow = css({
  display: "flex",
  alignItems: "start",
  gap: "8",
  minWidth: 0,
});
const reviewActions = css({
  display: "grid",
  gap: "8",
  pt: "12",
  borderTop: "neutral",
});
const thumbGroup = css({ display: "grid", gap: "8" });
const thumbGrid = css({
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 11rem), 1fr))",
  gap: "12",
  listStyle: "none",
});
const thumbCard = css({
  display: "grid",
  gap: "8",
  p: "8",
  border: "neutral",
  borderRadius: "md",
  minWidth: 0,
  _hover: { bg: "bg.neutral.hover", borderColor: "border.neutral.hover" },
  _focusVisible: focusRing,
});
const thumbMeta = css({
  display: "flex",
  alignItems: "center",
  gap: "8",
  textStyle: "body.sm",
  color: "fg.neutral.active",
  minWidth: 0,
});
const thumbMissing = css({
  display: "grid",
  placeItems: "center",
  aspectRatio: "4 / 3",
  bg: "bg.neutral.hover",
  borderRadius: "md",
  textStyle: "body.sm",
  color: "fg.neutral",
});
