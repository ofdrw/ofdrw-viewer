/**
 * ExportService：旋转回退、画布像素上限、编码器缺失与调度登记。
 *
 * 渲染与画布用最小桩，不构造完整文档。
 */

import { describe, expect, it } from 'vitest';
import { ExportService } from '../../src/api/export-service';
import type { ExportServiceOptions } from '../../src/api/export-service';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import type { ResourceLimits, PageImageExportOptions } from '../../src/api/types';
import type { Canvas2DLike, CanvasRenderingContext2DLike } from '../../src/renderer/types';
import type { DocumentModel } from '../../src/model/types';
import type { OFDWarning } from '../../src/warnings';
import { createWarningCollector } from '../../src/api/warnings';
import { isOFDError } from '../../src/errors';

/** 构造导出画布桩。 */
function fakeCanvas(width: number, height: number): {
  canvas: Canvas2DLike;
  context: CanvasRenderingContext2DLike;
  calls: string[];
} {
  const calls: string[] = [];
  const context = {
    fillStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    setTransform: (): void => {
      calls.push('setTransform');
    },
    clearRect: (): void => {
      calls.push('clearRect');
    },
    fillRect: (): void => {
      calls.push('fillRect');
    },
    save: (): void => {
      calls.push('save');
    },
    restore: (): void => {
      calls.push('restore');
    },
    translate: (): void => {
      calls.push('translate');
    },
    rotate: (): void => {
      calls.push('rotate');
    },
    drawImage: (): void => {
      calls.push('drawImage');
    },
  } as unknown as CanvasRenderingContext2DLike;
  const canvas = {
    width,
    height,
    getContext: () => context,
  } as unknown as Canvas2DLike;
  return { canvas, context, calls };
}

/** 构造服务与调用记录。 */
function createService(options: {
  limits?: Partial<ResourceLimits>;
  isClosed?: () => boolean;
  encodeImage?: ExportServiceOptions['encodeImage'];
  withNativeEncoder?: boolean;
} = {}): {
  service: ExportService;
  warnings: OFDWarning[];
  renderCalls: number[];
  controllers: AbortController[];
} {
  const close = new AbortController();
  const warnings: OFDWarning[] = [];
  const renderCalls: number[] = [];
  const controllers: AbortController[] = [];
  const serviceOptions: ExportServiceOptions = {
    document: { pageCount: 1 } as DocumentModel,
    warnings: createWarningCollector((warning) => warnings.push(warning)),
    limits: { ...DEFAULT_RESOURCE_LIMITS, ...(options.limits ?? {}) },
    closeSignal: close.signal,
    isClosed: options.isClosed ?? (() => false),
    createCanvas: (width, height) => {
      const stub = fakeCanvas(width, height);
      if (options.withNativeEncoder) {
        const source = stub.canvas as unknown as {
          convertToBlob?: () => Promise<Blob>;
        };
        source.convertToBlob = async () => new Blob([Uint8Array.from([7, 8])], { type: 'image/png' });
      }
      return stub.canvas;
    },
    onTrack: () => undefined,
    addController: (controller) => {
      controllers.push(controller);
    },
    removeController: (controller) => {
      const index = controllers.indexOf(controller);
      if (index >= 0) controllers.splice(index, 1);
    },
    render: async (pageIndex) => {
      renderCalls.push(pageIndex);
    },
  };
  if (options.encodeImage) serviceOptions.encodeImage = options.encodeImage;
  const service = new ExportService(serviceOptions);
  return { service, warnings, renderCalls, controllers };
}

/** 取错误码。 */
function errorCode(error: unknown): string | undefined {
  if (isOFDError(error)) return error.code;
  return undefined;
}

const PAGE_SIZE = { width: 100, height: 100 };
const ENCODE_IMAGE: ExportServiceOptions['encodeImage'] = async () =>
  Uint8Array.from([1, 2, 3]);

describe('ExportService', () => {
  it('按默认 DPI 导出 png，并登记/移除取消器', async () => {
    const { service, renderCalls, controllers } = createService({ encodeImage: ENCODE_IMAGE });
    const result = await service.exportPage(0, PAGE_SIZE, {});
    expect(result.mime).toBe('image/png');
    expect(result.dpi).toBe(96);
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    expect(result.data).toEqual(Uint8Array.from([1, 2, 3]));
    expect(renderCalls).toEqual([0]);
    expect(controllers).toEqual([]);
  });

  it('非法旋转 warning 后回退 0；90 度交换宽高', async () => {
    const { service, warnings } = createService({ encodeImage: ENCODE_IMAGE });
    const pageSize = { width: 100, height: 50 };
    const fallback = await service.exportPage(0, pageSize, {
      rotation: 45 as PageImageExportOptions['rotation'],
    });
    expect(warnings.some((warning) => warning.code === 'W_BAD_NUMBER')).toBe(true);
    expect(fallback.width).toBeGreaterThan(fallback.height);

    const rotated = await service.exportPage(0, pageSize, { rotation: 90 });
    expect(rotated.width).toBe(fallback.height);
    expect(rotated.height).toBe(fallback.width);
  });

  it('输出像素超过 maxCanvasPixels 时抛 OFD_CANVAS_TOO_LARGE', async () => {
    const { service } = createService({ limits: { maxCanvasPixels: 100 } });
    const error = await service.exportPage(0, PAGE_SIZE, {}).catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_CANVAS_TOO_LARGE');
  });

  it('缺少编码器时抛 OFD_RENDERER_UNSUPPORTED；原生 convertToBlob 可用', async () => {
    const { service } = createService();
    const error = await service.exportPage(0, PAGE_SIZE, {}).catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_RENDERER_UNSUPPORTED');

    const native = createService({ withNativeEncoder: true });
    const result = await native.service.exportPage(0, PAGE_SIZE, {});
    expect(result.data).toEqual(Uint8Array.from([7, 8]));
  });

  it('关闭或页索引越界时不进入渲染', async () => {
    const closed = createService({ isClosed: () => true, encodeImage: ENCODE_IMAGE });
    const closedError = await (async () => closed.service.exportPage(0, PAGE_SIZE, {}))().catch(
      (caught: unknown) => caught,
    );
    expect(errorCode(closedError)).toBe('OFD_CLOSED');
    expect(closed.renderCalls).toEqual([]);

    const outOfRange = createService({ encodeImage: ENCODE_IMAGE });
    const rangeError = await (async () => outOfRange.service.exportPage(1, PAGE_SIZE, {}))().catch(
      (caught: unknown) => caught,
    );
    expect(errorCode(rangeError)).toBe('OFD_PAGE_NOT_FOUND');
  });
});
