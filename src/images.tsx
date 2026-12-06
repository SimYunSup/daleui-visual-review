import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Icon, Link, Spinner, Text } from "daleui";
import { css, cx } from "../styled-system/css";
import { type Capture, type Rect, cropRect, loadCapture } from "./crop";
import type { ImageVariant } from "./review";

/** 화면 너비가 넉넉해도 캡처 1픽셀을 CSS 2픽셀보다 크게 키우지 않습니다. */
const maxScale = 2;
/** 콘텐츠 경계 바깥으로 남길 여백(캡처 픽셀) */
const cropPadding = 24;
const variantOrder = ["expected", "actual", "diff"] as const;

const variantLabels = {
  expected: "기준",
  actual: "현재",
  diff: "차이",
} satisfies Record<ImageVariant, string>;

export type ImageSources = Partial<Record<ImageVariant, string>>;

function useCaptures(srcs: string[], attempt: number) {
  const key = srcs.join("\n");
  const [result, setResult] = useState<{
    key: string;
    attempt: number;
    captures: (Capture | null)[];
  }>();

  useEffect(() => {
    if (!key) return;
    let active = true;
    Promise.allSettled(key.split("\n").map(loadCapture)).then((results) => {
      if (active) {
        setResult({
          key,
          attempt,
          captures: results.map((item) =>
            item.status === "fulfilled" ? item.value : null,
          ),
        });
      }
    });
    return () => {
      active = false;
    };
  }, [key, attempt]);

  return key && result?.key === key && result.attempt === attempt
    ? result.captures
    : undefined;
}

/**
 * 스토리의 모든 이미지에서 콘텐츠가 있는 영역을 찾아 같은 영역으로 잘라 보여줍니다.
 * `show`에 지정한 이미지만 표시하지만, 잘라낼 영역은 제공된 모든 이미지를 기준으로 계산합니다.
 */
export function StoryImages({
  sources,
  show,
  label,
}: {
  sources: ImageSources;
  show: ImageVariant[];
  label: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const variants = variantOrder.filter((variant) => sources[variant]);
  const captures = useCaptures(
    variants.map((variant) => sources[variant]!),
    attempt,
  );
  const rect = useMemo(
    () =>
      captures &&
      cropRect(
        captures.filter((capture) => capture !== null),
        cropPadding,
      ),
    [captures],
  );

  if (!captures) {
    return (
      <div className={cx(surface, placeholder)} role="status">
        <Spinner size="sm" label={null} />
        <Text size="sm">이미지를 불러오는 중입니다.</Text>
      </div>
    );
  }

  return (
    <div className={show.length > 1 ? pair : undefined}>
      {show.map((variant) => {
        const src = sources[variant];
        const capture = captures[variants.indexOf(variant)];
        const name = `${label} ${variantLabels[variant]} 이미지`;
        return (
          <figure key={variant} className={figure}>
            <figcaption className={caption}>
              <Text size="sm" weight="semibold">
                {variantLabels[variant]}
              </Text>
              {src && (
                <Link
                  href={src}
                  external
                  size="sm"
                  aria-label={`${name} 원본 보기 (새 탭)`}
                  className={inline}
                >
                  원본 보기{" "}
                  <Icon name="externalLink" size="xs" aria-hidden="true" />
                </Link>
              )}
            </figcaption>
            {capture && rect ? (
              <div className={surface}>
                <CropCanvas image={capture.image} rect={rect} label={name} />
              </div>
            ) : (
              <div className={cx(surface, placeholder)}>
                <Text size="sm" tone="danger" role="alert">
                  이미지를 불러오지 못했습니다.
                </Text>
                <Button
                  size="sm"
                  variant="outline"
                  tone="neutral"
                  onClick={() => setAttempt((current) => current + 1)}
                >
                  다시 시도
                </Button>
              </div>
            )}
          </figure>
        );
      })}
    </div>
  );
}

/**
 * 잘라낸 영역을 사용 가능한 너비에 맞춰 키워 그립니다(최대 2배).
 * 캔버스 해상도를 기기 픽셀 비율에 맞춰 흐려지지 않게 하고, 2배 이상 확대될 때는 픽셀을 그대로 키웁니다.
 */
function CropCanvas({
  image,
  rect,
  label,
  contain = false,
}: {
  image: HTMLImageElement;
  rect: Rect;
  label: string;
  /** 너비뿐 아니라 높이에도 맞춥니다(썸네일). */
  contain?: boolean;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // 그리기 전에 화면이 칠해지면 깜빡임 모드에서 이미지를 바꿀 때마다 빈 캔버스가 비칩니다.
  useLayoutEffect(() => {
    const frame = frameRef.current!;
    const canvas = canvasRef.current!;
    const draw = () => {
      const available = frame.clientWidth;
      if (!available) return;
      const scale = Math.min(
        maxScale,
        available / rect.width,
        contain ? frame.clientHeight / rect.height : Infinity,
      );
      const ratio = window.devicePixelRatio || 1;
      const width = rect.width * scale;
      const height = rect.height * scale;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      canvas.dataset.upscaled = String(scale > 1);
      const context = canvas.getContext("2d");
      if (!context) return;
      context.imageSmoothingEnabled = scale * ratio < 2;
      context.imageSmoothingQuality = "high";
      context.drawImage(
        image,
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [image, rect, contain]);

  return (
    <div ref={frameRef} className={contain ? containFrame : frameStyle}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={label}
        className={canvasStyle}
      />
    </div>
  );
}

/** 화면에 가까워지면 이미지를 불러와 콘텐츠 영역만 잘라 상자에 맞춰 보여줍니다. */
export function Thumbnail({ src, label }: { src: string; label: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const captures = useCaptures(visible ? [src] : [], 0);
  const capture = captures?.[0];
  const rect = useMemo(
    () => capture && cropRect([capture], cropPadding),
    [capture],
  );

  useEffect(() => {
    const box = boxRef.current!;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={boxRef} className={thumbBox}>
      {capture && rect ? (
        <CropCanvas image={capture.image} rect={rect} label={label} contain />
      ) : captures ? (
        <Text size="sm">이미지를 불러오지 못했습니다.</Text>
      ) : (
        visible && <Spinner size="sm" label={null} />
      )}
    </div>
  );
}

const inline = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "4",
});
const pair = css({
  display: "grid",
  gridTemplateColumns: {
    base: "minmax(0, 1fr)",
    md: "repeat(2, minmax(0, 1fr))",
  },
  gap: "16",
  alignItems: "start",
});
const figure = css({ display: "grid", gap: "8", minWidth: 0 });
const caption = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "8",
});
const surface = css({
  minWidth: 0,
  p: { base: "8", md: "16" },
  bg: "bg.neutral.hover",
  borderRadius: "md",
});
const placeholder = css({
  display: "grid",
  placeItems: "center",
  alignContent: "center",
  gap: "8",
  minHeight: "16rem",
  textAlign: "center",
});
const frameStyle = css({ width: "100%", minWidth: 0 });
const containFrame = css({
  position: "absolute",
  inset: "8",
  display: "grid",
  placeItems: "center",
  overflow: "hidden",
});
const thumbBox = css({
  position: "relative",
  display: "grid",
  placeItems: "center",
  aspectRatio: "4 / 3",
  minWidth: 0,
  p: "8",
  bg: "bg.neutral.hover",
  borderRadius: "md",
  overflow: "hidden",
  textAlign: "center",
});
const canvasStyle = css({
  display: "block",
  maxWidth: "100%",
  mx: "auto",
  bg: "bg.neutral",
  outline: "neutral",
  '&[data-upscaled="true"]': { imageRendering: "pixelated" },
});
