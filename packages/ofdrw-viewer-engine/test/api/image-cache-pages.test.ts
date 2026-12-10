/**
 * 图片缓存按页归属：单图超预算不自我淘汰、页窗口淘汰不误伤、按显示尺寸降采样。
 *
 * 这些用例覆盖 issue #1 的根因：`ImageBitmap` 被 LRU 淘汰后仍被页面引用，
 * 绘制时报 “The image source is detached”。
 */

import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { DecodedImage } from '../../src/common/types';
import type { OFDWarning } from '../../src/warnings';
import type { Renderer } from '../../src/renderer/types';
import type { XmlElementSpec } from '../fixtures/xml';
import {
  buildFixtureOfd,
  createTestRenderer,
  openTestDocument,
  renderPage,
} from './helpers';

/** 生成指定尺寸的纯色 PNG。 */
function createPngOfSize(width: number, height: number): Uint8Array {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#3366cc';
  context.fillRect(0, 0, width, height);
  return new Uint8Array(canvas.toBuffer('image/png'));
}

/** 构造图片对象；`scaleMm` 为单位正方形映射到的毫米边长。 */
function imageObject(id: number, resourceId: number, scaleMm: number): XmlElementSpec {
  return {
    name: 'ofd:ImageObject',
    attrs: {
      ID: id,
      Boundary: `10 10 ${scaleMm} ${scaleMm}`,
      ResourceID: resourceId,
      CTM: `${scaleMm} 0 0 ${scaleMm} 0 0`,
    },
  };
}

/** 构造 N 页、每页引用同一张图片资源的 OFD 包。 */
function buildPagesOfd(pageCount: number, png: Uint8Array): Uint8Array {
  return buildFixtureOfd({
    pages: Array.from({ length: pageCount }, (_, index) => ({
      id: index + 1,
      widthMm: 100,
      heightMm: 100,
      objects: [imageObject(10 + index, 10, 100)],
    })),
    publicRes: [
      {
        path: 'Doc_0/Res/Res.xml',
        children: [
          {
            name: 'ofd:MultiMedias',
            children: [
              {
                name: 'ofd:MultiMedia',
                attrs: { ID: 10, Type: 'Image', Format: 'PNG' },
                children: [{ name: 'ofd:MediaFile', children: ['image.png'] }],
              },
            ],
          },
        ],
      },
    ],
    extraEntries: [{ name: 'Doc_0/Res/image.png', data: png }],
  });
}

/** 记录 `createImage` 入参的渲染器。 */
function trackCreateImage(): {
  renderer: Renderer;
  sizes: Array<{ width: number; height: number }>;
} {
  const inner = createTestRenderer();
  const sizes: Array<{ width: number; height: number }> = [];
  const renderer = new Proxy(inner, {
    get(target, property, receiver) {
      if (property === 'createImage') {
        return (image: DecodedImage) => {
          sizes.push({ width: image.width, height: image.height });
          return target.createImage(image);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Renderer;
  return { renderer, sizes };
}

/** 收集 warning。 */
function collector(): {
  warnings: OFDWarning[];
  onWarning: (warning: OFDWarning) => void;
} {
  const warnings: OFDWarning[] = [];
  return { warnings, onWarning: (warning) => warnings.push(warning) };
}

describe('图片缓存按页归属', () => {
  it('按显示尺寸降采样，不按原图像素解码', async () => {
    const { renderer, sizes } = trackCreateImage();
    const doc = await openTestDocument(buildPagesOfd(1, createPngOfSize(1600, 1600)), {
      renderer,
    });
    try {
      const page = await doc.getPage(0);
      await renderPage(page, { dpi: 96 });
      expect(sizes.length).toBeGreaterThan(0);
      // 100mm 在 96dpi 下约 378px，乘以安全系数与尺寸桶后仍远小于原图 1600px。
      expect(Math.max(...sizes.map((size) => size.width))).toBeLessThan(800);
    } finally {
      await doc.close();
    }
  });

  it('单图超过图片预算时仍能渲染，不因自我淘汰而失败', async () => {
    const { warnings, onWarning } = collector();
    const doc = await openTestDocument(buildPagesOfd(1, createPngOfSize(256, 256)), {
      onWarning,
      cache: { imageBytes: 1 },
    });
    try {
      const page = await doc.getPage(0);
      await renderPage(page);
      expect(warnings.filter((warning) => warning.code === 'W_UNSUPPORTED_PAINT')).toHaveLength(0);
    } finally {
      await doc.close();
    }
  });

  it('同页缩放（DPI 变化）后回到原 DPI 仍可绘制', async () => {
    const { warnings, onWarning } = collector();
    const doc = await openTestDocument(buildPagesOfd(1, createPngOfSize(900, 900)), {
      onWarning,
    });
    try {
      const page = await doc.getPage(0);
      await page.prepare();
      await renderPage(page, { dpi: 96 });
      // 高 DPI 渲染会以更大尺寸重新解码同页图片，旧尺寸版本被替换释放。
      await renderPage(page, { dpi: 192 });
      // 回到 96 DPI：旧 bundle 持有可能已被释放的图片，必须重新准备而不是复用。
      await renderPage(page, { dpi: 96 });
      expect(warnings.filter((warning) => warning.code === 'W_UNSUPPORTED_PAINT')).toHaveLength(0);
    } finally {
      await doc.close();
    }
  });

  it('统一页窗口可通过 cache.pageWindow 配置', async () => {
    const { warnings, onWarning } = collector();
    const doc = await openTestDocument(buildPagesOfd(3, createPngOfSize(400, 400)), {
      onWarning,
      cache: { pageWindow: 1 },
    });
    try {
      for (let index = 0; index < 3; index += 1) {
        const page = await doc.getPage(index);
        await renderPage(page);
      }
      // 窗口为 1 页：回到第一页时模型/图片已被释放，应能重新加载并绘制。
      const first = await doc.getPage(0);
      await renderPage(first);
      expect(warnings.filter((warning) => warning.code === 'W_UNSUPPORTED_PAINT')).toHaveLength(0);
    } finally {
      await doc.close();
    }
  });

  it('多页大图交替渲染后回滚页面仍可绘制', async () => {
    const { warnings, onWarning } = collector();
    const doc = await openTestDocument(buildPagesOfd(6, createPngOfSize(800, 800)), {
      onWarning,
      cache: { imageBytes: 4 * 1024 * 1024 },
    });
    try {
      for (let round = 0; round < 2; round += 1) {
        for (let index = 0; index < 6; index += 1) {
          const page = await doc.getPage(index);
          await renderPage(page);
        }
      }
      expect(warnings.filter((warning) => warning.code === 'W_UNSUPPORTED_PAINT')).toHaveLength(0);
    } finally {
      await doc.close();
    }
  });
});
