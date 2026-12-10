/**
 * 图片数据生产：按显示尺寸解码包内图片，返回解码结果与缓存键。
 *
 * 不持有缓存；缓存写入与淘汰由 `document` 编排 `PageStore`。并发去重由调用方
 * （`document`）负责，本模块只做读取、解码与降采样。
 */

import type { DecodedImage, ImageDecodeTarget } from '../common/types';
import type { Canvas2DLike } from '../renderer/types';
import type { ImageResource } from '../model/types';
import type { ImageDecoderPlugin } from '../platform/image-decoder';
import type { OFDWarning, WarningCollector } from '../warnings';
import type { ResourceLimits } from './types';
import { OFDError } from '../errors';
import { createAbortError } from './render-task';
import { createDocumentWarningHandler } from './warnings';
import { detectImageFormat, readImageSize, resolveImageDecoder } from '../image/format';
import type { ImageCacheKey, ReadEntryPort } from './ports';

/** 浏览器原生可解码的图片格式。 */
const BROWSER_NATIVE_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif', 'bmp']);

/** 图片尺寸桶大小，像素；同一桶内复用一次解码结果。 */
const IMAGE_SIZE_BUCKET_PX = 64;

/** 页面图片解码依赖。 */
export interface ImageLoaderOptions {
  /** 条目读取端口。 */
  entries: ReadEntryPort;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxImagePixels`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 宿主注入的图片解码器。 */
  decoders: readonly ImageDecoderPlugin[];
  /** 临时画布工厂；未提供时使用 `OffscreenCanvas`。 */
  createCanvas?: (width: number, height: number) => Canvas2DLike;
}

/** 一次图片解码请求。 */
export interface ImageDecodeRequest {
  /** 图片资源元数据。 */
  resource: ImageResource;
  /** 显示尺寸目标，设备像素；缺省按原图解码。 */
  target?: ImageDecodeTarget;
}

/** 解码结果与缓存键。 */
export interface ImageDecodeResult {
  /** 解码结果。 */
  image: DecodedImage;
  /** 缓存键（尺寸桶已对齐）。 */
  key: ImageCacheKey;
}

export class ImageLoader {
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;

  /**
   * @param options 读取端口、warnings 与解码器。
   */
  constructor(private readonly options: ImageLoaderOptions) {
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
  }

  /**
   * 读取并解码一张图片；按显示尺寸降采样。
   *
   * @param request 图片资源与显示尺寸目标。
   * @param signal 取消信号；透传给条目读取，并在解码后复查。
   * @returns 解码结果与缓存键。
   * @throws OFDError 文档关闭、取消或读取/解码失败时。
   */
  async decode(request: ImageDecodeRequest, signal?: AbortSignal): Promise<ImageDecodeResult> {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    const { resource, target } = request;
    const bytes = await this.options.entries.read(
      resource.mediaFile,
      this.documentWarningHandler,
      signal,
    );
    let format = resource.format;
    if (format === 'unknown') format = detectImageFormat(bytes, resource.mediaFile);
    const image = await this.decodeWithTarget(bytes, format, target);
    // 解码不可中止：返回后若已取消/关闭，立即释放，避免图片泄漏。
    if (this.options.isClosed()) {
      closeDecodedImage(image);
      throw new OFDError('OFD_CLOSED', '文档已关闭');
    }
    if (signal?.aborted || this.options.closeSignal.aborted) {
      closeDecodedImage(image);
      throw createAbortError(signal?.reason);
    }
    return { image, key: imageKeyOf(resource.mediaFile, target) };
  }

  /**
   * 直接解码一段图片字节（签章等不经容器的路径）。
   *
   * @param bytes 图片字节。
   * @param format 图片格式。
   * @returns 解码结果。
   * @throws OFDError 缺少解码器或解码结果非法时。
   */
  async decodeBytes(bytes: Uint8Array, format: string): Promise<DecodedImage> {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    return this.decodeWithTarget(bytes, format, undefined);
  }

  /**
   * 按显示尺寸目标解码图片字节。
   *
   * 不按原图像素拒绝：超大图按显示尺寸降采样，实际可解码上限由浏览器/插件决定。
   *
   * @param bytes 图片字节。
   * @param format 图片格式。
   * @param target 显示尺寸目标，设备像素；缺省不降采样。
   * @returns 解码结果。
   */
  private async decodeWithTarget(
    bytes: Uint8Array,
    format: string,
    target?: ImageDecodeTarget,
  ): Promise<DecodedImage> {
    const header = readImageSize(bytes, format as ImageResource['format']);
    const resize = resolveDecodeSize(header, target);
    const plugin = await resolveImageDecoder(format, this.options.decoders, {
      maxPixels: this.options.limits.maxImagePixels,
      onWarning: this.documentWarningHandler,
    });
    if (plugin) {
      const decoded = await plugin.decode(bytes);
      return this.fitDecodedImage(assertDecodedImage(decoded, format), resize);
    }
    if (BROWSER_NATIVE_FORMATS.has(format.toLowerCase())) {
      const decoded = await this.decodeWithBrowser(bytes, format, resize);
      // 浏览器可能忽略 resize 选项：这里再兜底裁一次。
      if (decoded) return this.fitDecodedImage(assertDecodedImage(decoded, format), resize);
    }
    throw new OFDError('OFD_IMAGE_DECODE', `缺少 ${format} 图片解码器（当前环境无原生解码能力）`);
  }

  /**
   * 把解码结果裁到目标尺寸；无画布能力时返回原图。
   *
   * @param image 解码结果。
   * @param resize 目标尺寸，设备像素；缺省表示不裁剪。
   * @returns 裁剪后的解码结果。
   */
  private fitDecodedImage(
    image: DecodedImage,
    resize: { width: number; height: number } | undefined,
  ): DecodedImage {
    if (!resize) return image;
    if (image.width <= resize.width && image.height <= resize.height) return image;
    const scale = Math.min(resize.width / image.width, resize.height / image.height);
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    return this.downscaleDecoded(image, width, height);
  }

  /**
   * 把解码结果缩放到目标尺寸。
   *
   * 优先用宿主注入的 `createCanvas`，其次 `OffscreenCanvas`；两者都不可用时
   * 返回原图（宿主仍可绘制，只是内存未收敛）。
   *
   * @param image 解码结果。
   * @param width 目标宽，像素。
   * @param height 目标高，像素。
   * @returns 缩放后的解码结果。
   */
  private downscaleDecoded(image: DecodedImage, width: number, height: number): DecodedImage {
    const canvas = this.options.createCanvas?.(width, height) ?? createOffscreenCanvas(width, height);
    if (!canvas) return image;
    const context = canvas.getContext('2d');
    if (!context) return image;
    try {
      if (isPixelData(image.data)) {
        const source =
          this.options.createCanvas?.(image.width, image.height) ??
          createOffscreenCanvas(image.width, image.height);
        if (!source) return image;
        const sourceContext = source.getContext('2d');
        if (
          !sourceContext ||
          typeof sourceContext.createImageData !== 'function' ||
          typeof sourceContext.putImageData !== 'function' ||
          typeof context.drawImage !== 'function'
        ) {
          return image;
        }
        const imageData = sourceContext.createImageData(image.width, image.height);
        imageData.data.set(image.data.data.subarray(0, imageData.data.length));
        sourceContext.putImageData(imageData, 0, 0);
        context.drawImage(source, 0, 0, width, height);
      } else if (typeof context.drawImage === 'function') {
        context.drawImage(image.data, 0, 0, width, height);
      } else {
        return image;
      }
      closeDecodedImage(image);
      return { width, height, data: canvas, kind: 'source' };
    } catch {
      return image;
    }
  }

  /**
   * 浏览器原生图片解码：优先 `createImageBitmap`，回退 `HTMLImageElement`。
   *
   * @param bytes 图片字节。
   * @param format 图片格式。
   * @param resize 目标尺寸，设备像素。
   * @returns 解码结果；环境不支持时返回 null。
   */
  private async decodeWithBrowser(
    bytes: Uint8Array,
    format: string,
    resize?: { width: number; height: number },
  ): Promise<DecodedImage | null> {
    const globals = globalThis as unknown as BrowserImageGlobals;
    // 复制为独立 ArrayBuffer 视图，满足 BlobPart 对非共享缓冲的要求。
    const copy = new Uint8Array(bytes);
    const blob = new Blob([copy], { type: mimeTypeOf(format) });

    if (typeof globals.createImageBitmap === 'function') {
      try {
        let decodeOptions: {
          resizeWidth: number;
          resizeHeight: number;
          resizeQuality: 'medium';
        } | undefined;
        if (resize) {
          decodeOptions = {
            resizeWidth: resize.width,
            resizeHeight: resize.height,
            resizeQuality: 'medium',
          };
        }
        const bitmap = await globals.createImageBitmap(blob, decodeOptions);
        if (bitmap.width > 0 && bitmap.height > 0) {
          return { width: bitmap.width, height: bitmap.height, data: bitmap, kind: 'source' };
        }
      } catch {
        // 继续尝试 HTMLImageElement。
      }
    }

    const documentApi = globals.document;
    const urlApi = globals.URL;
    let image: BrowserImageElement | null = null;
    if (globals.Image) image = new globals.Image();
    else if (documentApi) image = documentApi.createElement('img');
    if (!image || !urlApi) return null;

    const objectUrl = urlApi.createObjectURL(blob);
    try {
      const loaded = new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = (event) => reject(event ?? new Error('图片加载失败'));
      });
      image.src = objectUrl;
      await loaded;
      let width = image.naturalWidth;
      if (!(width > 0)) width = image.width;
      let height = image.naturalHeight;
      if (!(height > 0)) height = image.height;
      if (!(width > 0) || !(height > 0)) return null;
      return { width, height, data: image, kind: 'source' };
    } catch {
      return null;
    } finally {
      if (typeof urlApi.revokeObjectURL === 'function') urlApi.revokeObjectURL(objectUrl);
    }
  }
}

/**
 * 构造图片缓存键：媒体文件 + 显示尺寸桶。
 *
 * 宽高为 0 表示按原图解码；`document` 与 `ImageLoader` 共用本函数，保证写键与
 * 查键一致。
 *
 * @param mediaFile 图片包内路径。
 * @param target 显示尺寸目标，设备像素；缺省表示原图。
 * @returns 缓存键。
 */
export function imageKeyOf(mediaFile: string, target?: ImageDecodeTarget): ImageCacheKey {
  if (!target || target.width <= 0 || target.height <= 0) {
    return { mediaFile, width: 0, height: 0 };
  }
  return {
    mediaFile,
    width: bucketSize(target.width),
    height: bucketSize(target.height),
  };
}

/**
 * 关闭解码结果持有的平台资源。
 *
 * @param image 解码结果。
 */
export function closeDecodedImage(image: DecodedImage): void {
  const close = (image.data as { close?: () => void }).close;
  if (typeof close !== 'function') return;
  try {
    close.call(image.data);
  } catch {
    // close 失败不影响释放流程。
  }
}

/** 浏览器 HTMLImageElement 的最小结构。 */
interface BrowserImageElement {
  naturalWidth: number;
  naturalHeight: number;
  width: number;
  height: number;
  src: string;
  onload: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

/** 浏览器原生图片解码所需的最小全局接口。 */
interface BrowserImageGlobals {
  createImageBitmap?: (
    source: Blob,
    options?: { resizeWidth?: number; resizeHeight?: number; resizeQuality?: 'low' | 'medium' | 'high' },
  ) => Promise<{
    width: number;
    height: number;
  }>;
  document?: {
    createElement(tag: 'img'): BrowserImageElement;
  };
  Image?: new () => BrowserImageElement;
  URL?: {
    createObjectURL(blob: Blob): string;
    revokeObjectURL(url: string): void;
  };
}

/**
 * 校验解码结果尺寸。
 *
 * @param decoded 解码结果。
 * @param format 图片格式。
 * @returns 原解码结果。
 * @throws OFDError 尺寸非法时。
 */
function assertDecodedImage(decoded: DecodedImage, format: string): DecodedImage {
  const { width, height } = decoded;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new OFDError('OFD_IMAGE_DECODE', `${format} 图片解码结果尺寸非法：${width} × ${height}`);
  }
  return decoded;
}

/**
 * 把目标像素向上对齐到尺寸桶。
 *
 * @param value 目标像素。
 * @returns 对齐后的像素。
 */
function bucketSize(value: number): number {
  const px = Math.max(1, Math.ceil(value));
  return Math.ceil(px / IMAGE_SIZE_BUCKET_PX) * IMAGE_SIZE_BUCKET_PX;
}

/**
 * 计算实际解码尺寸。
 *
 * @param header 原图头部尺寸；未知时为 null。
 * @param target 显示尺寸目标，设备像素。
 * @returns 解码尺寸；无需降采样时返回 undefined。
 */
function resolveDecodeSize(
  header: { width: number; height: number } | null,
  target?: ImageDecodeTarget,
): { width: number; height: number } | undefined {
  if (!target || target.width <= 0 || target.height <= 0) return undefined;
  const width = bucketSize(target.width);
  const height = bucketSize(target.height);
  if (!header || header.width <= 0 || header.height <= 0) return { width, height };
  const scale = Math.min(1, width / header.width, height / header.height);
  if (scale >= 1) return undefined;
  return {
    width: Math.max(1, Math.round(header.width * scale)),
    height: Math.max(1, Math.round(header.height * scale)),
  };
}

/**
 * 判断值是否为 RGBA 像素数据。
 *
 * @param value 待判断值。
 * @returns 是否为 `ImageDataLike`。
 */
function isPixelData(
  value: unknown,
): value is { width: number; height: number; data: Uint8ClampedArray } {
  if (!value || typeof value !== 'object') return false;
  return (value as { data?: unknown }).data instanceof Uint8ClampedArray;
}

/**
 * 创建离屏画布；环境不支持时返回 undefined。
 *
 * @param width 宽，像素。
 * @param height 高，像素。
 * @returns 画布或 undefined。
 */
function createOffscreenCanvas(width: number, height: number): Canvas2DLike | undefined {
  const globals = globalThis as unknown as {
    OffscreenCanvas?: new (w: number, h: number) => Canvas2DLike;
  };
  if (typeof globals.OffscreenCanvas !== 'function') return undefined;
  try {
    return new globals.OffscreenCanvas(width, height);
  } catch {
    return undefined;
  }
}

/**
 * 图片格式对应的 MIME 类型。
 *
 * @param format 图片格式。
 * @returns MIME 类型。
 */
function mimeTypeOf(format: string): string {
  const normalized = format.toLowerCase();
  if (normalized === 'jpg' || normalized === 'jpeg') return 'image/jpeg';
  if (normalized === 'png') return 'image/png';
  if (normalized === 'gif') return 'image/gif';
  if (normalized === 'bmp') return 'image/bmp';
  if (normalized === 'webp') return 'image/webp';
  if (normalized === 'tiff' || normalized === 'tif') return 'image/tiff';
  return 'application/octet-stream';
}
