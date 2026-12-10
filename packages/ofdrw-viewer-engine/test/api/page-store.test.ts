/**
 * PageStore 纯存储语义：图片键复用、预算/窗口淘汰、pin 保护、文本与共享缓存。
 *
 * 这些用例不依赖 OFD 包、容器、图片解码器或文本构建，只验证存储层行为。
 */

import { describe, expect, it } from 'vitest';
import type { DecodedImage } from '../../src/common/types';
import { PageStore } from '../../src/api/page-store';
import type { PageStoreOptions } from '../../src/api/page-store';
import type { ImageCacheKey, PageEntry } from '../../src/api/ports';
import type { TextPageMm } from '../../src/render/text-content';

/** 构造图片缓存键。 */
function keyOf(mediaFile: string, width = 0, height = 0): ImageCacheKey {
  return { mediaFile, width, height };
}

/** 构造可观察 close 的假图片。 */
function fakeImage(name: string, closed: string[], width = 4, height = 4): DecodedImage {
  return {
    width,
    height,
    kind: 'source',
    data: {
      close: (): void => {
        closed.push(name);
      },
    } as unknown as DecodedImage['data'],
  };
}

/** 构造只用于存储层测试的 PageStore。 */
function createStore(options: {
  pageWindow?: number;
  imageBytes?: number;
  disposeImage?: (image: DecodedImage) => void;
} = {}): PageStore {
  const storeOptions: PageStoreOptions = {
    pageWindow: options.pageWindow ?? 5,
    imageBytes: options.imageBytes ?? 0,
  };
  if (options.disposeImage !== undefined) storeOptions.disposeImage = options.disposeImage;
  return new PageStore(storeOptions);
}

/** 构造最小的文本 mm 结果。 */
function fakeText(pageIndex: number): TextPageMm {
  return {
    pageIndex,
    pageWidthMm: 100,
    pageHeightMm: 100,
    items: [],
    itemCount: 0,
    charCount: 0,
    truncated: { items: false, chars: false },
  };
}

describe('PageStore 图片缓存', () => {
  it('不同对象实例的相同键复用同一解码结果', () => {
    const store = createStore();
    const image = fakeImage('a', []);
    store.setImage(0, keyOf('a.png'), image);
    expect(store.getImage(0, keyOf('a.png'))).toBe(image);
    expect(store.getImage(1, keyOf('a.png'))).toBeUndefined();
    expect(store.getImage(0, keyOf('a.png', 320, 256))).toBeUndefined();
  });

  it('单条超预算图片替换时关闭旧图；页释放时关闭未缓存图', () => {
    const closed: string[] = [];
    const store = createStore({ imageBytes: 1 });
    const first = fakeImage('first', closed);
    const second = fakeImage('second', closed);
    store.setImage(0, keyOf('a.png'), first);
    // 未进缓存：读缓存不命中。
    expect(store.getImage(0, keyOf('a.png'))).toBeUndefined();
    store.setImage(0, keyOf('a.png'), second);
    expect(closed).toEqual(['first']);
    store.releasePage(0);
    expect(closed).toEqual(['first', 'second']);
  });

  it('pageWindow=0 时不裁剪，只在 clear() 释放', () => {
    const closed: string[] = [];
    const store = createStore({ pageWindow: 0, imageBytes: 64 });
    for (let page = 0; page < 4; page += 1) {
      store.setImage(page, keyOf(`${page}.png`), fakeImage(`p${page}`, closed));
    }
    for (let page = 0; page < 4; page += 1) {
      expect(store.getImage(page, keyOf(`${page}.png`))).toBeDefined();
    }
    store.clear();
    expect(closed).toEqual(['p0', 'p1', 'p2', 'p3']);
  });

  it('读命中刷新最近使用顺序，预算裁剪只淘汰窗口外页', () => {
    const store = createStore({ pageWindow: 2, imageBytes: 64 });
    const image1 = fakeImage('p1', []);
    store.setImage(0, keyOf('0.png'), fakeImage('p0', []));
    store.setImage(1, keyOf('1.png'), image1);
    store.setImage(2, keyOf('2.png'), fakeImage('p2', []));
    // 窗口 [2,1]：0 页在窗口外，被整页释放。
    expect(store.getImage(0, keyOf('0.png'))).toBeUndefined();
    // 命中 1 页刷新 recency，使其进入最新窗口。
    expect(store.getImage(1, keyOf('1.png'))).toBe(image1);
    store.setImage(3, keyOf('3.png'), fakeImage('p3', []));
    // 窗口 [3,1]：2 页被淘汰，1 页保留。
    expect(store.getImage(1, keyOf('1.png'))).toBe(image1);
    expect(store.getImage(2, keyOf('2.png'))).toBeUndefined();
  });

  it('pinned 页替换旧图时延迟释放，unpin 后关闭', () => {
    const disposed: DecodedImage[] = [];
    const store = createStore({
      disposeImage: (image) => {
        disposed.push(image);
      },
    });
    const oldImage = fakeImage('old', [], 4, 4);
    const newImage = fakeImage('new', [], 8, 8);
    store.setImage(0, keyOf('a.png'), oldImage);
    store.pinPage(0);
    // 同页同媒体不同尺寸：旧图从缓存移除但不 close。
    store.setImage(0, keyOf('a.png', 320, 256), newImage);
    expect(disposed).toEqual([]);
    expect(store.getImage(0, keyOf('a.png'))).toBeUndefined();
    expect(store.getImage(0, keyOf('a.png', 320, 256))).toBe(newImage);
    store.unpinPage(0);
    expect(disposed).toEqual([oldImage]);
    // 释放页时关闭当前图。
    store.releasePage(0);
    expect(disposed).toEqual([oldImage, newImage]);
  });

  it('非 pinned 页替换旧图立即释放', () => {
    const disposed: DecodedImage[] = [];
    const store = createStore({
      disposeImage: (image) => {
        disposed.push(image);
      },
    });
    const oldImage = fakeImage('old', [], 4, 4);
    const newImage = fakeImage('new', [], 8, 8);
    store.setImage(0, keyOf('a.png'), oldImage);
    store.setImage(0, keyOf('a.png', 320, 256), newImage);
    expect(disposed).toEqual([oldImage]);
  });

  it('pin 保护使页不随窗口/预算淘汰，unpin 后恢复', () => {
    const store = createStore({ pageWindow: 1, imageBytes: 64 });
    const pinned = fakeImage('pinned', []);
    store.setImage(0, keyOf('0.png'), pinned);
    store.pinPage(0);
    store.setImage(1, keyOf('1.png'), fakeImage('p1', []));
    expect(store.getImage(0, keyOf('0.png'))).toBe(pinned);
    store.unpinPage(0);
    store.setImage(2, keyOf('2.png'), fakeImage('p2', []));
    expect(store.getImage(0, keyOf('0.png'))).toBeUndefined();
    expect(store.getImage(1, keyOf('1.png'))).toBeUndefined();
  });
});

describe('PageStore 文本与统计', () => {
  it('getText/setText 按页缓存，releasePage 释放该页文本', () => {
    const store = createStore();
    const text = fakeText(0);
    store.setText(0, 'k0', text);
    expect(store.getText(0, 'k0')).toBe(text);
    // 缓存键由调用方带上页索引；未写入的键不命中。
    expect(store.getText(0, 'k1')).toBeUndefined();
    store.releasePage(0);
    expect(store.getText(0, 'k0')).toBeUndefined();
  });

  it('文本缓存被页窗口淘汰时清理该页文本', () => {
    const store = createStore({ pageWindow: 1 });
    store.setText(0, 'k0', fakeText(0));
    store.setText(1, 'k1', fakeText(1));
    // 窗口为 1：第 0 页文本被淘汰。
    expect(store.getText(0, 'k0')).toBeUndefined();
    expect(store.getText(1, 'k1')).toBeDefined();
  });

  it('宿主 disposeImage 优先于默认释放', () => {
    const disposed: DecodedImage[] = [];
    const store = createStore({
      disposeImage: (image) => {
        disposed.push(image);
      },
    });
    const image = fakeImage('custom', []);
    store.setImage(0, keyOf('a.png'), image);
    store.releasePage(0);
    expect(disposed).toEqual([image]);
  });
});
