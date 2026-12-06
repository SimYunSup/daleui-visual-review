export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Capture {
  image: HTMLImageElement;
  /** 배경이 아닌 픽셀의 경계. `null`은 빈 이미지, `undefined`는 분석 실패를 뜻합니다. */
  bounds: Rect | null | undefined;
}

/** 배경색(왼쪽 위 픽셀)과 채널별로 이 값보다 크게 다르면 콘텐츠로 봅니다. */
const tolerance = 8;
const cacheLimit = 24;
const cache = new Map<string, Promise<Capture>>();

function contentBounds(image: HTMLImageElement): Rect | null | undefined {
  const { naturalWidth: width, naturalHeight: height } = image;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return undefined;
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, width, height).data;
    const [r, g, b, a] = data;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        if (
          Math.abs(data[i] - r) > tolerance ||
          Math.abs(data[i + 1] - g) > tolerance ||
          Math.abs(data[i + 2] - b) > tolerance ||
          Math.abs(data[i + 3] - a) > tolerance
        ) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }
    return maxX < 0
      ? null
      : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  } catch {
    return undefined;
  }
}

/** 이미지를 불러와 디코딩하고 콘텐츠 경계를 계산합니다. 최근 결과는 캐시합니다. */
export function loadCapture(src: string): Promise<Capture> {
  const cached = cache.get(src);
  if (cached) {
    cache.delete(src);
    cache.set(src, cached);
    return cached;
  }
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  const entry = image
    .decode()
    .then(() => ({ image, bounds: contentBounds(image) }));
  entry.catch(() => {
    if (cache.get(src) === entry) cache.delete(src);
  });
  cache.set(src, entry);
  if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  return entry;
}

/**
 * 모든 캡처의 콘텐츠 경계를 합친 영역에 여백을 더해 반환합니다.
 * 경계를 계산하지 못한 캡처가 있거나 모두 비어 있으면 전체 이미지를 반환합니다.
 */
export function cropRect(captures: Capture[], padding: number): Rect | null {
  if (captures.length === 0) return null;
  const width = Math.max(...captures.map(({ image }) => image.naturalWidth));
  const height = Math.max(...captures.map(({ image }) => image.naturalHeight));
  const full = { x: 0, y: 0, width, height };
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (const { bounds } of captures) {
    if (bounds === undefined) return full;
    if (!bounds) continue;
    left = Math.min(left, bounds.x);
    top = Math.min(top, bounds.y);
    right = Math.max(right, bounds.x + bounds.width);
    bottom = Math.max(bottom, bounds.y + bounds.height);
  }
  if (right <= left || bottom <= top) return full;
  const x = Math.max(0, left - padding);
  const y = Math.max(0, top - padding);
  return {
    x,
    y,
    width: Math.min(width, right + padding) - x,
    height: Math.min(height, bottom + padding) - y,
  };
}
