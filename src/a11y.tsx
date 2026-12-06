import { Heading, Icon, Link, Tag, type TagProps, Text } from "daleui";
import { css } from "../styled-system/css";
import type { A11yViolation, StoryA11y } from "./review";

type Impact = NonNullable<A11yViolation["impact"]>;
type Tone = NonNullable<TagProps["tone"]>;

/** axe 영향도. 순서가 곧 심각한 순서입니다. */
const impacts = {
  critical: { label: "치명적", tone: "danger" },
  serious: { label: "심각", tone: "warning" },
  moderate: { label: "보통", tone: "info" },
  minor: { label: "경미", tone: "neutral" },
} satisfies Record<Impact, { label: string; tone: Tone }>;
const impactOrder = Object.keys(impacts);
const unknownImpact = { label: "영향도 미상", tone: "neutral" } as const;

/** 스토리의 axe 검사 결과. 기준 빌드에 없던 위반을 먼저, 그다음 심각한 순서로 보여줍니다. */
export function A11yPanel({ a11y }: { a11y: StoryA11y }) {
  const fresh = new Set(a11y.newViolations);
  const rank = ({ impact }: A11yViolation) =>
    impact ? impactOrder.indexOf(impact) : impactOrder.length;
  const violations = [...a11y.violations].sort(
    (a, b) =>
      Number(fresh.has(b.id)) - Number(fresh.has(a.id)) || rank(a) - rank(b),
  );
  const newCount = violations.filter(({ id }) => fresh.has(id)).length;

  return (
    <section className={panel} aria-labelledby="a11y-title">
      <div className={header}>
        <Heading level={3} size={5} id="a11y-title">
          접근성 검사
        </Heading>
        <Text size="sm" tone={newCount ? "danger" : undefined}>
          {violations.length
            ? `위반 ${violations.length}건${newCount ? ` · 새 위반 ${newCount}건` : ""}`
            : "위반 없음"}
        </Text>
      </div>
      {violations.length === 0 ? (
        <Text as="p" size="sm">
          axe 검사에서 접근성 위반을 찾지 못했습니다.
        </Text>
      ) : (
        <ul className={list}>
          {violations.map((violation) => {
            const impact = violation.impact
              ? impacts[violation.impact]
              : unknownImpact;
            return (
              <li key={violation.id} className={item}>
                <div className={tags}>
                  {fresh.has(violation.id) && <Tag tone="danger">새 위반</Tag>}
                  <Tag tone={impact.tone}>{impact.label}</Tag>
                </div>
                <div className={body}>
                  <Link
                    href={violation.helpUrl}
                    external
                    size="sm"
                    aria-label={`${violation.help} 규칙 설명 보기 (새 탭)`}
                    className={helpLink}
                  >
                    {violation.help}{" "}
                    <Icon name="externalLink" size="xs" aria-hidden="true" />
                  </Link>
                  <Text size="sm">
                    <code className={ruleId}>{violation.id}</code> · 요소{" "}
                    {violation.nodes}개
                  </Text>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const panel = css({
  display: "grid",
  gap: "12",
  p: "16",
  border: "neutral",
  borderRadius: "md",
  minWidth: 0,
});
const header = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "8",
});
const list = css({ display: "grid", gap: "12", listStyle: "none" });
const item = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "start",
  gap: "8",
  minWidth: 0,
  "& + &": { pt: "12", borderTop: "neutral" },
});
const tags = css({ display: "flex", flexWrap: "wrap", gap: "4" });
const body = css({ display: "grid", gap: "2", flex: "1", minWidth: "12rem" });
const helpLink = css({ overflowWrap: "anywhere" });
const ruleId = css({ fontFamily: "mono" });
