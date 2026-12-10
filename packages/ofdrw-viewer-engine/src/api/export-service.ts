/**
 * 导出领域服务：整页图片导出、旋转、背景与编码。
 *
 * 不依赖 `OFDDocument`；页面渲染通过注入的 `render` 回调完成，活动任务与取消器
 * 由 document 的调度器登记。导出使用独立离屏画布，不经过宿主主 Canvas。
 */

import type { Canvas2DLike, CanvasRenderingContext2DLike } from '../renderer/types';
import type { DocumentModel, PageSize } from '../model/types';
import type { WarningCollector, OFDWarning } from '../warnings';
import type {
  CanvasImageEncodeSource,
  EncodeImage,
  PageImageExportOptions,
  PageImageFormat,
  PageImageMime,
  PageImageResult,
  PageRenderParameters,
  ResourceLimits,
} from './types';
import { OFDError } from '../errors';
import { combineAbortSignals, throwIfAborted, wrapError } from './render-task';
import { createPageWarningHandler } from './warnings';
import { getPageViewport } from './viewport';
import { H5CanvasFactory } from '../renderer/canvas2d';

/** 页面图片导出默认 DPI。 */
const DEFAULT_EXPORT_DPI = 96;

/** 页面图片导出 JPEG/WebP 默认质量。 */
const DEFAULT_EXPORT_QUALITY = 0.92;

/** 导出旋转角度；与公开类型一致。 */
type ExportRotation = 0 | 90 | 180 | 270;

/** 导出服务依赖。 */
export interface ExportServiceOptions {
  /** 文档模型（页数校验）。 */
  document: DocumentModel;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxCanvasPixels`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 导出画布工厂；缺省由运行环境提供（`OffscreenCanvas`/DOM canvas）。 */
  createCanvas?: (width: number, height: number) => Canvas2DLike;
  /** 宿主图片编码钩子；缺省使用浏览器 Canvas 原生编码。 */
  encodeImage?: EncodeImage;
  /** 追踪活动任务（由文档的调度器负责）。 */
  onTrack: (promise: Promise<unknown>) => void;
  /** 登记活动取消器（由文档的调度器负责）。 */
  addController: (controller: AbortController) => void;
  /** 移除活动取消器（由文档的调度器负责）。 */
  removeController: (controller: AbortController) => void;
  /** 页面渲染回调；由 document 注入 `renderPage`。 */
  render: (
    pageIndex: number,
    params: PageRenderParameters,
    signal: AbortSignal,
  ) => Promise<void>;
}

export class ExportService {
  /**
   * @param options 文档模型、资源限制、编码器与渲染回调。
   */
  constructor(private readonly options: ExportServiceOptions) {}

  /**
   * 导出整页图片（被 `OFDPage.exportImage` 调用）。
   *
   * @param pageIndex 页索引。
   * @param pageSize 页尺寸，单位 mm。
   * @param options 导出参数。
   * @returns 编码后的图片结果。
   */
  exportPage(
    pageIndex: number,
    pageSize: PageSize,
    options: PageImageExportOptions,
  ): Promise<PageImageResult> {
    this.assertOpen();
    this.assertPageIndex(pageIndex);
    const controller = new AbortController();
    this.options.addController(controller);
    const combined = combineAbortSignals([
      options?.signal,
      controller.signal,
      this.options.closeSignal,
    ]);
    const run = (async (): Promise<PageImageResult> => {
      try {
        return await this.runExportPage(pageIndex, pageSize, options, combined.signal);
      } catch (error) {
        // close 与导出竞争时以 OFD_CLOSED 结束，不返回编码结果。
        if (this.options.isClosed()) {
          throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        }
        throw error;
      } finally {
        combined.dispose();
        this.options.removeController(controller);
      }
    })();
    this.options.onTrack(run);
    return run;
  }

  /**
   * 执行整页导出：创建画布、填背景、渲染并编码。
   *
   * @param pageIndex 页索引。
   * @param pageSize 页尺寸，单位 mm。
   * @param options 导出参数。
   * @param signal 合并后的取消信号。
   * @returns 编码后的图片结果。
   */
  private async runExportPage(
    pageIndex: number,
    pageSize: PageSize,
    options: PageImageExportOptions,
    signal: AbortSignal,
  ): Promise<PageImageResult> {
    this.assertActive(signal);
    const exportOptions = options ?? {};
    const dpi = normalizeExportDpi(exportOptions.dpi);
    const format = normalizeExportFormat(exportOptions.format);
    const quality = normalizeExportQuality(exportOptions.quality, format);
    const rotation = this.resolveRotation(pageIndex, exportOptions.rotation);
    const viewport = getPageViewport(pageSize, { dpi });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const swapped = rotation === 90 || rotation === 270;
    let outputWidth = width;
    let outputHeight = height;
    if (swapped) {
      outputWidth = height;
      outputHeight = width;
    }
    if (
      this.options.limits.maxCanvasPixels > 0 &&
      outputWidth * outputHeight > this.options.limits.maxCanvasPixels
    ) {
      throw new OFDError(
        'OFD_CANVAS_TOO_LARGE',
        `导出画布 ${outputWidth}×${outputHeight} 超过画布像素上限 ${this.options.limits.maxCanvasPixels}`,
      );
    }

    const source = this.createSurface(width, height);
    const background = resolveExportBackground(source.context, exportOptions.background, format);
    fillExportBackground(source.context, width, height, background);

    // 导出过滤只来自本次导出选项：不记忆页面最近一次 render 用的过滤。
    const contentFilter = exportOptions.contentFilter;
    const renderParams: PageRenderParameters = {
      canvasContext: source.context,
      viewport: { width: viewport.width, height: viewport.height, dpi },
      signal,
    };
    if (contentFilter !== undefined) renderParams.contentFilter = contentFilter;
    await this.options.render(pageIndex, renderParams, signal);
    this.assertActive(signal);

    let finalCanvas = source.canvas;
    if (rotation !== 0) {
      // 先绘制到原始方向画布，再旋转换向到输出画布；背景在旋转后重新铺满，避免角部黑边。
      const rotated = this.createSurface(outputWidth, outputHeight);
      fillExportBackground(rotated.context, outputWidth, outputHeight, background);
      rotated.context.save();
      applyExportRotation(rotated.context, rotation, outputWidth, outputHeight);
      rotated.context.drawImage(source.canvas, 0, 0, width, height);
      rotated.context.restore();
      this.assertActive(signal);
      finalCanvas = rotated.canvas;
    }

    const data = await this.encodeCanvas(finalCanvas, format, quality);
    this.assertActive(signal);
    return {
      data,
      mime: mimeOfPageImageFormat(format),
      width: outputWidth,
      height: outputHeight,
      dpi,
    };
  }

  /**
   * 解析导出旋转；非法值 warning 后回退 0。
   *
   * @param pageIndex 页索引。
   * @param rotation 调用方旋转值。
   * @returns 0/90/180/270。
   */
  private resolveRotation(
    pageIndex: number,
    rotation: PageImageExportOptions['rotation'],
  ): ExportRotation {
    if (rotation === undefined) return 0;
    if (rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270) {
      return rotation;
    }
    createPageWarningHandler(this.options.warnings, pageIndex)({
      code: 'W_BAD_NUMBER',
      message: `导出旋转 ${String(rotation)} 非法，已回退 0`,
      // 使用独立 objectId，避免与页面解析阶段的 W_BAD_NUMBER 去重。
      objectId: 'exportImage.rotation',
    });
    return 0;
  }

  /**
   * 创建并校验导出画布。
   *
   * @param width 画布宽，设备像素。
   * @param height 画布高，设备像素。
   * @returns 画布与 2D 上下文。
   * @throws OFDError 创建失败或尺寸不符。
   */
  private createSurface(
    width: number,
    height: number,
  ): { canvas: Canvas2DLike; context: CanvasRenderingContext2DLike } {
    let entry: { canvas: Canvas2DLike; context: CanvasRenderingContext2DLike };
    try {
      let factoryOptions: {
        createCanvas?: (width: number, height: number) => Canvas2DLike;
      } = {};
      if (this.options.createCanvas) {
        factoryOptions = { createCanvas: this.options.createCanvas };
      }
      const factory = new H5CanvasFactory(factoryOptions);
      entry = factory.create(width, height);
    } catch (error) {
      throw wrapError(error, 'OFD_RENDERER_UNSUPPORTED', '页面图片导出创建画布失败');
    }
    const { canvas } = entry;
    if (canvas.width !== width || canvas.height !== height) {
      throw new OFDError(
        'OFD_CANVAS_SIZE_MISMATCH',
        `导出画布尺寸 ${canvas.width}×${canvas.height} 与请求 ${width}×${height} 不符`,
      );
    }
    return entry;
  }

  /**
   * 编码整页画布：优先取宿主 encodeImage，其次浏览器 Canvas 原生入口。
   *
   * @param canvas 已绘制的整页画布。
   * @param format 输出格式。
   * @param quality 规范化后的质量；PNG 固定为 1。
   * @returns 非空编码字节。
   */
  private async encodeCanvas(
    canvas: Canvas2DLike,
    format: PageImageFormat,
    quality: number,
  ): Promise<Uint8Array> {
    const source = canvas as CanvasImageEncodeSource;
    const mime = mimeOfPageImageFormat(format);
    const encodeImage = this.options.encodeImage;
    if (encodeImage) {
      try {
        return ensureEncodedBytes(
          await encodeImage(source, format, quality),
          'encodeImage 返回无效图片',
        );
      } catch (error) {
        throw encodeExportError('页面图片编码失败', error);
      }
    }
    if (typeof source.convertToBlob === 'function') {
      try {
        const blob = await source.convertToBlob({ type: mime, quality });
        return await blobToBytes(blob);
      } catch (error) {
        throw encodeExportError('convertToBlob 编码失败', error);
      }
    }
    if (typeof source.toBlob === 'function') {
      try {
        const blob = await new Promise<Blob | null>((resolve, reject) => {
          try {
            source.toBlob!((value) => resolve(value), mime, quality);
          } catch (error) {
            reject(error);
          }
        });
        return await blobToBytes(blob);
      } catch (error) {
        throw encodeExportError('toBlob 编码失败', error);
      }
    }
    throw encodeExportError('页面图片导出缺少编码器：请注入 OFDOpenOptions.encodeImage');
  }

  /**
   * 断言导出仍可继续；close 优先于取消上报 OFD_CLOSED。
   *
   * @param signal 合并后的取消信号。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private assertActive(signal: AbortSignal): void {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
  }

  /**
   * 断言文档仍打开。
   *
   * @throws OFDError `OFD_CLOSED`。
   */
  private assertOpen(): void {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
  }

  /**
   * 校验页索引范围。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @throws OFDError `OFD_PAGE_NOT_FOUND` 当页索引越界时。
   */
  private assertPageIndex(pageIndex: number): void {
    if (
      !Number.isInteger(pageIndex) ||
      pageIndex < 0 ||
      pageIndex >= this.options.document.pageCount
    ) {
      throw new OFDError('OFD_PAGE_NOT_FOUND', `页索引越界：${pageIndex}`);
    }
  }
}

/**
 * 取错误消息。
 *
 * @param error 任意错误。
 * @returns 可读消息。
 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 规范化导出 DPI。
 *
 * @param dpi 调用方 DPI。
 * @returns 有效 DPI；非有限或 <=0 回退 96。
 */
function normalizeExportDpi(dpi: number | undefined): number {
  if (dpi === undefined || !Number.isFinite(dpi) || dpi <= 0) return DEFAULT_EXPORT_DPI;
  return dpi;
}

/**
 * 规范化导出格式；缺省 png，未知格式报不支持。
 *
 * @param format 调用方格式。
 * @returns 受支持的格式。
 */
function normalizeExportFormat(format: PageImageFormat | undefined): PageImageFormat {
  if (format === undefined) return 'png';
  if (format === 'png' || format === 'jpeg' || format === 'webp') return format;
  throw new OFDError('OFD_RENDERER_UNSUPPORTED', `不支持的页面图片格式：${String(format)}`);
}

/**
 * 规范化 JPEG/WebP 质量。
 *
 * @param quality 调用方质量，0..1。
 * @param format 输出格式；PNG 固定 1。
 * @returns 0..1 的质量；非法值回退 0.92。
 */
function normalizeExportQuality(
  quality: number | undefined,
  format: PageImageFormat,
): number {
  if (format === 'png') return 1;
  if (quality === undefined || !Number.isFinite(quality)) return DEFAULT_EXPORT_QUALITY;
  return Math.min(1, Math.max(0, quality));
}

/**
 * 在导出画布上应用旋转；调用方负责 save/restore。
 *
 * @param context 输出画布上下文。
 * @param rotation 旋转角度，顺时针。
 * @param width 输出宽，设备像素。
 * @param height 输出高，设备像素。
 */
function applyExportRotation(
  context: CanvasRenderingContext2DLike,
  rotation: Exclude<ExportRotation, 0>,
  width: number,
  height: number,
): void {
  switch (rotation) {
    case 90:
      context.translate(width, 0);
      context.rotate(Math.PI / 2);
      break;
    case 180:
      context.translate(width, height);
      context.rotate(Math.PI);
      break;
    case 270:
      context.translate(0, height);
      context.rotate(-Math.PI / 2);
      break;
  }
}

/**
 * 重置导出画布状态并填充背景；`null` 表示保持透明。
 *
 * @param context 画布上下文。
 * @param width 画布宽，设备像素。
 * @param height 画布高，设备像素。
 * @param background CSS 背景色或 null。
 */
function fillExportBackground(
  context: CanvasRenderingContext2DLike,
  width: number,
  height: number,
  background: string | null,
): void {
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalAlpha = 1;
  context.globalCompositeOperation = 'source-over';
  context.clearRect(0, 0, width, height);
  if (background !== null) {
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
  }
}

/**
 * 页面图片格式对应的 MIME。
 *
 * @param format 输出格式。
 * @returns MIME 类型。
 */
function mimeOfPageImageFormat(format: PageImageFormat): PageImageMime {
  switch (format) {
    case 'png':
      return 'image/png';
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
  }
}

/**
 * 解析导出背景：默认白底；PNG null 透明，JPEG/WebP null 视为白底。
 *
 * @param context 导出画布上下文，用于 CSS 颜色有效性探测。
 * @param background 请求的背景色。
 * @param format 输出格式。
 * @returns CSS 颜色字符串；null 表示保持透明。
 */
function resolveExportBackground(
  context: CanvasRenderingContext2DLike,
  background: string | null | undefined,
  format: PageImageFormat,
): string | null {
  if (background === null) {
    if (format === 'png') return null;
    return '#ffffff';
  }
  if (typeof background !== 'string' || background.trim() === '') return '#ffffff';
  if (isCssColor(context, background)) return background;
  return '#ffffff';
}

/**
 * 探测 Canvas 是否接受某个 CSS 颜色；避免无效值沿用旧 fillStyle。
 *
 * Canvas 对非法 fillStyle 赋值会保留旧值；用两个哨兵颜色可区分“非法”与
 * “颜色本身恰好等于哨兵”。
 *
 * @param context 画布上下文。
 * @param value CSS 颜色。
 * @returns 是否接受该颜色。
 */
function isCssColor(context: CanvasRenderingContext2DLike, value: string): boolean {
  const first = '#010203';
  const second = '#040506';
  try {
    context.fillStyle = first;
    context.fillStyle = value;
    if (normalizeFillStyle(context.fillStyle) !== first) return true;
    context.fillStyle = second;
    context.fillStyle = value;
    return normalizeFillStyle(context.fillStyle) !== second;
  } catch {
    return false;
  }
}

/**
 * 归一化 fillStyle 的字符串形式。
 *
 * @param value 原始 fillStyle。
 * @returns 小写去空白字符串；非字符串返回空串。
 */
function normalizeFillStyle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

/**
 * 校验编码器结果为非空 Uint8Array。
 *
 * @param value 编码器返回值。
 * @param message 失败消息。
 * @returns 原字节。
 */
function ensureEncodedBytes(value: unknown, message: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) {
    throw new OFDError('OFD_RENDERER_UNSUPPORTED', message);
  }
  return value;
}

/**
 * 读取 Blob 字节；非 Blob 或空结果统一报不支持。
 *
 * @param blob 编码器返回的 Blob。
 * @returns 非空字节。
 */
async function blobToBytes(blob: Blob | null): Promise<Uint8Array> {
  if (!blob || typeof (blob as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
    throw new OFDError('OFD_RENDERER_UNSUPPORTED', '编码器未返回有效 Blob');
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return ensureEncodedBytes(bytes, '编码器返回空图片');
}

/**
 * 构造编码阶段错误；保留原始 cause。
 *
 * @param message 错误消息。
 * @param cause 原始错误。
 * @returns OFDError。
 */
function encodeExportError(message: string, cause?: unknown): OFDError {
  if (cause === undefined) return new OFDError('OFD_RENDERER_UNSUPPORTED', message);
  return new OFDError('OFD_RENDERER_UNSUPPORTED', `${message}：${errorMessage(cause)}`, { cause });
}
