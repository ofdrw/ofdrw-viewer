/**
 * ImageLoader：尺寸桶键、降采样、无画布回退、取消/关闭释放与解码失败。
 *
 * 不依赖真实图片：用假插件返回固定尺寸，画布用最小桩替代。
 */

import { describe, expect, it, vi } from 'vitest';
import type { DecodedImage } from '../../src/common/types';
import type { ImageDecoderPlugin } from '../../src/platform/image-decoder';
import type { Canvas2DLike, CanvasRenderingContext2DLike } from '../../src/renderer/types';
import type { ImageResource } from '../../src/model/types';
import type { OFDWarning } from '../../src/warnings';
import { ImageLoader, imageKeyOf } from '../../src/api/image-loader';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import { createWarningCollector } from '../../src/api/warnings';
import type { ImageLoaderOptions } from '../../src/api/image-loader';

/** 测试图片资源。 */
const RESOURCE: ImageResource = { id: '10', mediaFile: 'a.png', format: 'png' };

/** 构造指定尺寸的假插件。 */
function createPlugin(
  width = 800,
  height = 600,
  decode?: (data: Uint8Array) => Promise<DecodedImage>,
): ImageDecoderPlugin {
  return {
    format: 'png',
    decode:
      decode ??
      (async () => ({ width, height, data: { width, height }, kind: 'source' })),
  };
}

/** 构造只记录 drawImage 的画布桩。 */
function createCanvasStub(
  sizes: Array<{ width: number; height: number }>,
): (width: number, height: number) => Canvas2DLike {
  return (width: number, height: number) => {
    sizes.push({ width, height });
    const context = {
      drawImage: (): void => undefined,
    } as unknown as CanvasRenderingContext2DLike;
    return {
      width,
      height,
      getContext: () => context,
    };
  };
}

/** 构造 ImageLoader；默认读取固定字节。 */
function createLoader(options: {
  plugin?: ImageDecoderPlugin;
  createCanvas?: (width: number, height: number) => Canvas2DLike;
  onWarning?: (warning: OFDWarning) => void;
  isClosed?: () => boolean;
  closeSignal?: AbortSignal;
} = {}): ImageLoader {
  const close = new AbortController();
  const loaderOptions: ImageLoaderOptions = {
    entries: {
      read: async () => Uint8Array.from([1, 2, 3]),
      has: () => true,
    },
    warnings: createWarningCollector(options.onWarning),
    limits: { ...DEFAULT_RESOURCE_LIMITS, maxImagePixels: 0 },
    closeSignal: options.closeSignal ?? close.signal,
    isClosed: options.isClosed ?? (() => false),
    decoders: [options.plugin ?? createPlugin()],
  };
  if (options.createCanvas) loaderOptions.createCanvas = options.createCanvas;
  return new ImageLoader(loaderOptions);
}

/** 构造可观察 close 的解码结果。 */
function closableImage(closed: string[], name = 'image'): DecodedImage {
  return {
    width: 10,
    height: 10,
    kind: 'source',
    data: {
      close: (): void => {
        closed.push(name);
      },
    } as unknown as DecodedImage['data'],
  };
}

describe('ImageLoader 缓存键', () => {
  it('target 为空或非正时使用 full 键；否则按 64px 尺寸桶对齐', () => {
    expect(imageKeyOf('a.png')).toEqual({ mediaFile: 'a.png', width: 0, height: 0 });
    expect(imageKeyOf('a.png', { width: 0, height: 100 })).toEqual({
      mediaFile: 'a.png',
      width: 0,
      height: 0,
    });
    expect(imageKeyOf('a.png', { width: 100, height: 100 })).toEqual({
      mediaFile: 'a.png',
      width: 128,
      height: 128,
    });
    expect(imageKeyOf('a.png', { width: 130, height: 70 })).toEqual({
      mediaFile: 'a.png',
      width: 192,
      height: 128,
    });
  });
});

describe('ImageLoader 解码', () => {
  it('按显示尺寸降采样并返回尺寸桶键', async () => {
    const sizes: Array<{ width: number; height: number }> = [];
    const loader = createLoader({ createCanvas: createCanvasStub(sizes) });
    const result = await loader.decode({
      resource: RESOURCE,
      target: { width: 300, height: 200 },
    });
    // 300×200 → 桶 320×256；原图 800×600 按 0.4 缩放为 320×240。
    expect(result.key).toEqual({ mediaFile: 'a.png', width: 320, height: 256 });
    expect(result.image.width).toBe(320);
    expect(result.image.height).toBe(240);
    expect(sizes).toEqual([{ width: 320, height: 240 }]);
  });

  it('无 createCanvas 且环境无 OffscreenCanvas 时回退全尺寸', async () => {
    const globals = globalThis as unknown as { OffscreenCanvas?: unknown };
    const original = globals.OffscreenCanvas;
    globals.OffscreenCanvas = undefined;
    try {
      const loader = createLoader();
      const result = await loader.decode({
        resource: RESOURCE,
        target: { width: 300, height: 200 },
      });
      expect(result.image.width).toBe(800);
      expect(result.image.height).toBe(600);
      // 缓存键仍是显示尺寸桶，便于后续同尺寸复用。
      expect(result.key).toEqual({ mediaFile: 'a.png', width: 320, height: 256 });
    } finally {
      globals.OffscreenCanvas = original;
    }
  });

  it('解码期间取消：close 中间结果并抛 OFD_ABORTED', async () => {
    const closed: string[] = [];
    const image = closableImage(closed);
    let startDecode!: () => void;
    const started = new Promise<void>((resolve) => {
      startDecode = resolve;
    });
    let finishDecode!: (value: DecodedImage) => void;
    const plugin = createPlugin(10, 10, () => {
      startDecode();
      return new Promise<DecodedImage>((resolve) => {
        finishDecode = resolve;
      });
    });
    const loader = createLoader({ plugin });
    const controller = new AbortController();
    const pending = loader.decode({ resource: RESOURCE }, controller.signal);
    await started;
    controller.abort();
    finishDecode(image);
    await expect(pending).rejects.toMatchObject({ code: 'OFD_ABORTED' });
    expect(closed).toEqual(['image']);
  });

  it('解码期间 close：close 中间结果并抛 OFD_CLOSED', async () => {
    const closed: string[] = [];
    const image = closableImage(closed);
    let closedFlag = false;
    let startDecode!: () => void;
    const started = new Promise<void>((resolve) => {
      startDecode = resolve;
    });
    let finishDecode!: (value: DecodedImage) => void;
    const plugin = createPlugin(10, 10, () => {
      startDecode();
      return new Promise<DecodedImage>((resolve) => {
        finishDecode = resolve;
      });
    });
    const loader = createLoader({ plugin, isClosed: () => closedFlag });
    const pending = loader.decode({ resource: RESOURCE });
    await started;
    closedFlag = true;
    finishDecode(image);
    await expect(pending).rejects.toMatchObject({ code: 'OFD_CLOSED' });
    expect(closed).toEqual(['image']);
  });

  it('解码失败时抛错且不吞异常（warning 由 prepare 层负责）', async () => {
    const warnings: OFDWarning[] = [];
    const plugin = createPlugin(10, 10, async () => {
      throw new Error('bad image');
    });
    const loader = createLoader({
      plugin,
      onWarning: (warning) => warnings.push(warning),
    });
    await expect(loader.decode({ resource: RESOURCE })).rejects.toThrow('bad image');
    expect(warnings).toEqual([]);
  });
});

describe('ImageLoader.decodeBytes', () => {
  it('文档关闭时抛 OFD_CLOSED', async () => {
    const loader = createLoader({ isClosed: () => true });
    await expect(loader.decodeBytes(Uint8Array.from([1, 2, 3]), 'png')).rejects.toMatchObject({
      code: 'OFD_CLOSED',
    });
  });

  it('按原图尺寸解码（无 target）', async () => {
    const loader = createLoader();
    const image = await loader.decodeBytes(Uint8Array.from([1, 2, 3]), 'png');
    expect(image.width).toBe(800);
    expect(image.height).toBe(600);
  });
});
