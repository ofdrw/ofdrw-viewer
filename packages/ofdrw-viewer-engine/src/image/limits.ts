/**
 * 图片解码共享限制。
 *
 * 与 api/types.ts 的 `DEFAULT_RESOURCE_LIMITS.maxImagePixels` 保持一致；
 * image 层不反向依赖 api，避免依赖方向倒置。
 */

/** 默认单图最大像素数。 */
export const DEFAULT_MAX_IMAGE_PIXELS = 100_000_000;

/**
 * 归一化像素上限。
 *
 * 未提供时使用默认值；0 或负数表示不限制（返回 Infinity），由宿主/浏览器
 * 决定实际可解码尺寸。
 *
 * @param value 原始上限，像素。
 * @returns 上限（可能为 Infinity）。
 */
export function normalizeMaxPixels(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_IMAGE_PIXELS;
  if (value === Infinity) return Infinity;
  if (!Number.isFinite(value)) return DEFAULT_MAX_IMAGE_PIXELS;
  if (value <= 0) return Infinity;
  return Math.floor(value);
}
