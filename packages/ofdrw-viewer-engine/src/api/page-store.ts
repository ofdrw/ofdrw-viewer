/**
 * 页面资源存储：页运行时、页尺寸、图片、prepare bundle、文本与按路径共享缓存。
 *
 * 只保存页面数据并执行页窗口/图片预算淘汰；页面数据加载由 `PageLoader`、
 * 图片解码由 `ImageLoader`、文本构建由 `TextBuilder` 负责，缓存写入与淘汰由
 * `document` 编排。
 */

import { DisposableLruCache } from './cache';
import type { PreparedPageBundle } from '../render/prepare';
import type { TextPageMm } from '../render/text-content';
import type { DecodedImage } from '../common/types';
import type { ImageCacheKey, PageEntry } from './ports';

/** 页面运行时缓存条目；携带页索引用于淘汰时同步统计。 */
interface CachedPage {
  /** 页索引。 */
  pageIndex: number;
  /** 页面运行时。 */
  entry: PageEntry;
}

/** 页面存储依赖。 */
export interface PageStoreOptions {
  /** 统一页窗口，页；0 表示不限制。 */
  pageWindow: number;
  /** 解码图片软预算，byte；文档级总量，0 表示不限制。 */
  imageBytes: number;
  /** 释放图片时的回调；默认关闭 `ImageBitmap` 等平台资源。 */
  disposeImage?: (image: DecodedImage) => void;
}

export class PageStore {
  /** 页面运行时缓存；条目数受统一页窗口限制。 */
  private readonly pageCache: DisposableLruCache<number, CachedPage>;

  /** 解码图片缓存；预算由本类按页裁剪。 */
  private readonly imageCache: DisposableLruCache<string, DecodedImage>;
  /** 每页已缓存图片：媒体文件 → 规范化缓存键。 */
  private readonly pageKeys = new Map<number, Map<string, string>>();
  /** 每页图片占用的估算字节数（含未进缓存的图），byte。 */
  private readonly pageBytes = new Map<number, number>();
  /** 每页图片最近使用序号。 */
  private readonly pageLastUsed = new Map<number, number>();
  /** 单条超过预算、未进入缓存的图片：媒体文件 → 图片；随页释放。 */
  private readonly uncached = new Map<number, Map<string, DecodedImage>>();
  /**
   * 被替换但尚未释放的旧图：页 → 媒体文件 → 图片列表。
   *
   * pinned 页上的替换不立即关闭旧图（进行中的绘制可能仍引用），延迟到 unpin/释放。
   */
  private readonly retired = new Map<number, Map<string, DecodedImage[]>>();
  /** 使用中页的 pin 计数；pinned 页不随窗口/预算淘汰。 */
  private readonly pinned = new Map<number, number>();
  /** prepare 结果；按页窗口保留。 */
  private readonly bundles = new Map<number, { dpi: number; bundle: PreparedPageBundle }>();
  /** prepare 结果最近使用序号。 */
  private readonly bundleLastUsed = new Map<number, number>();
  /** 解码图片预算，byte；0 表示不限制。 */
  private readonly imageBudget: number;
  /** prepare 页窗口上限，页；0 表示不限制。 */
  private readonly bundleLimit: number;
  private pageClock = 0;
  private bundleClock = 0;
  /** 文本 mm 缓存；按配置/页索引缓存，不含 dpi。 */
  private readonly textCache: DisposableLruCache<string, TextPageMm>;
  /** 每页文本缓存键；统一页窗口释放时按页清理。 */
  private readonly textKeysByPage = new Map<number, Set<string>>();

  /**
   * @param options 读取依赖与预算。
   */
  constructor(private readonly options: PageStoreOptions) {
    const windowSize = normalizeWindow(options.pageWindow);
    this.pageCache = new DisposableLruCache<number, CachedPage>({
      maxEntries: windowSize,
      sizeOf: () => 1,
    });
    this.imageBudget = options.imageBytes;
    this.bundleLimit = windowSize;
    this.imageCache = new DisposableLruCache<string, DecodedImage>({
      // 预算由本类按页裁剪：缓存自身不自动淘汰，避免淘汰正在使用的图片。
      maxBytes: 0,
      sizeOf: (image) => image.width * image.height * 4,
      dispose: (image) => this.disposeImage(image),
    });
    this.textCache = new DisposableLruCache<string, TextPageMm>({
      maxEntries: windowSize,
      sizeOf: () => 1,
      dispose: (text) => this.pruneTextKeys(text.pageIndex),
    });
  }

  /**
   * 取页面运行时缓存。
   *
   * @param pageIndex 页索引。
   * @returns 页面运行时；未缓存时为 undefined。
   */
  getEntry(pageIndex: number): PageEntry | undefined {
    return this.pageCache.get(pageIndex)?.entry;
  }

  /**
   * 写入页面运行时；同页覆盖。
   *
   * @param pageIndex 页索引。
   * @param entry 页面运行时。
   */
  setEntry(pageIndex: number, entry: PageEntry): void {
    this.pageCache.set(pageIndex, { pageIndex, entry });
  }

  /**
   * 取图片（页 + 媒体文件 + 显示尺寸）；命中时刷新该页最近使用序号。
   *
   * @param pageIndex 页索引；-1 表示不归属任何页。
   * @param key 图片缓存键。
   * @returns 解码图片；未缓存时为 undefined。
   */
  getImage(pageIndex: number, key: ImageCacheKey): DecodedImage | undefined {
    const cached = this.imageCache.get(sharedImageKey(pageIndex, key));
    if (!cached) return undefined;
    this.touchPage(pageIndex);
    return cached;
  }

  /**
   * 写入图片。
   *
   * 同一页同一媒体文件只保留最新尺寸：写入时替换并关闭旧图（含未进缓存的图），
   * 同时使该页 bundle 失效（显示列表会持有旧解码结果）。
   *
   * @param pageIndex 页索引；-1 表示不归属任何页。
   * @param key 图片缓存键。
   * @param image 解码图片；所有权转移给本存储。
   */
  setImage(pageIndex: number, key: ImageCacheKey, image: DecodedImage): void {
    const normalized = sharedImageKey(pageIndex, key);
    const keys = this.pageKeys.get(pageIndex) ?? new Map<string, string>();
    const previous = keys.get(key.mediaFile);
    if (previous !== undefined && previous !== normalized) {
      this.retireImage(pageIndex, key.mediaFile, previous);
      keys.delete(key.mediaFile);
    }
    this.dropUncached(pageIndex, key.mediaFile);
    const singleOverBudget = this.imageBudget > 0 && decodedImageBytes(image) > this.imageBudget;
    if (singleOverBudget) {
      // 单条超过文档级预算：不进入缓存，由所属页持有并在页淘汰/关闭时释放。
      let images = this.uncached.get(pageIndex);
      if (!images) {
        images = new Map<string, DecodedImage>();
        this.uncached.set(pageIndex, images);
      }
      images.set(key.mediaFile, image);
    } else {
      this.imageCache.set(normalized, image);
      keys.set(key.mediaFile, normalized);
      this.pageKeys.set(pageIndex, keys);
    }
    // 任何图片写入都可能让已有显示列表引用旧解码结果，必须丢弃 bundle。
    this.invalidateBundle(pageIndex);
    this.pageBytes.set(pageIndex, this.recountPageBytes(pageIndex));
    this.touchPage(pageIndex);
    this.trim();
  }

  /**
   * 标记一页正在使用；pinned 页不随页窗口/图片预算淘汰。
   *
   * @param pageIndex 页索引。
   */
  pinPage(pageIndex: number): void {
    this.pinned.set(pageIndex, (this.pinned.get(pageIndex) ?? 0) + 1);
  }

  /**
   * 解除一页的使用标记；与 `pinPage` 成对调用。
   *
   * @param pageIndex 页索引。
   */
  unpinPage(pageIndex: number): void {
    const count = this.pinned.get(pageIndex);
    if (count === undefined) return;
    if (count <= 1) {
      this.pinned.delete(pageIndex);
      this.closeRetired(pageIndex);
      return;
    }
    this.pinned.set(pageIndex, count - 1);
  }

  /**
   * 取一页已准备的 bundle。
   *
   * @param pageIndex 页索引。
   * @returns bundle 与准备时 DPI；未准备时为 undefined。
   */
  getBundle(pageIndex: number): { dpi: number; bundle: PreparedPageBundle } | undefined {
    const bundle = this.bundles.get(pageIndex);
    if (!bundle) return undefined;
    // 正在查看的页即使图片久未解码，也不应因图片预算被裁剪。
    this.touchPage(pageIndex);
    return bundle;
  }

  /**
   * 刷新 bundle 页窗口的最近使用序号。
   *
   * @param pageIndex 页索引。
   */
  touchBundle(pageIndex: number): void {
    if (!this.bundles.has(pageIndex)) return;
    this.bundleClock += 1;
    this.bundleLastUsed.set(pageIndex, this.bundleClock);
  }

  /**
   * 记录 prepare 结果并执行页窗口淘汰。
   *
   * 淘汰顺序固定为「先删除 bundle 与最近使用记录，再 releasePage」，并基于快照
   * 迭代；pinned 页不淘汰。
   *
   * @param pageIndex 页索引。
   * @param dpi 准备时使用的输出精度，单位 DPI。
   * @param bundle 准备产物。
   */
  setBundle(pageIndex: number, dpi: number, bundle: PreparedPageBundle): void {
    this.bundles.set(pageIndex, { dpi, bundle });
    this.bundleClock += 1;
    this.bundleLastUsed.set(pageIndex, this.bundleClock);
    if (this.bundleLimit <= 0) return;
    if (this.bundles.size <= this.bundleLimit) return;
    const candidates = [...this.bundleLastUsed.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([page]) => page);
    for (const page of candidates) {
      if (this.bundles.size <= this.bundleLimit) return;
      if (this.isPinned(page)) continue;
      this.bundles.delete(page);
      this.bundleLastUsed.delete(page);
      this.releasePage(page);
    }
  }

  /**
   * 丢弃一页已准备的 bundle（不释放该页图片）。
   *
   * 用于同页图片尺寸变化后强制重新准备，避免复用持有旧解码结果的显示列表。
   *
   * @param pageIndex 页索引。
   */
  invalidateBundle(pageIndex: number): void {
    this.bundles.delete(pageIndex);
    this.bundleLastUsed.delete(pageIndex);
  }

  /**
   * 释放一页的全部资源：页运行时、页尺寸、图片、bundle 与文本。
   *
   * pinned 页被跳过；调用方在渲染/准备/文本使用期间应保持 pin。
   *
   * @param pageIndex 页索引。
   */
  releasePage(pageIndex: number): void {
    if (this.isPinned(pageIndex)) return;
    // 统一页窗口：页模型、页尺寸、文本、图片与 prepare 结果一起释放。
    this.closeRetired(pageIndex);
    this.pageCache.delete(pageIndex);
    const textKeys = this.textKeysByPage.get(pageIndex);
    if (textKeys) {
      for (const key of [...textKeys]) this.textCache.delete(key);
      this.textKeysByPage.delete(pageIndex);
    }
    const keys = this.pageKeys.get(pageIndex);
    if (keys) {
      for (const key of keys.values()) this.imageCache.delete(key);
      this.pageKeys.delete(pageIndex);
    }
    const uncached = this.uncached.get(pageIndex);
    if (uncached) {
      for (const image of uncached.values()) this.disposeImage(image);
      this.uncached.delete(pageIndex);
    }
    this.bundles.delete(pageIndex);
    this.bundleLastUsed.delete(pageIndex);
    this.pageBytes.delete(pageIndex);
    this.pageLastUsed.delete(pageIndex);
  }

  /**
   * 处理被替换的缓存图片。
   *
   * pinned 页不立即关闭：用 `take` 从缓存移除并登记到 retired，待 unpin/释放时关闭；
   * 非 pinned 页保持原有的删除即释放。
   *
   * @param pageIndex 页索引。
   * @param mediaFile 媒体文件包内路径。
   * @param cacheKey 旧图片的规范化缓存键。
   */
  private retireImage(pageIndex: number, mediaFile: string, cacheKey: string): void {
    if (!this.isPinned(pageIndex)) {
      this.imageCache.delete(cacheKey);
      return;
    }
    const image = this.imageCache.take(cacheKey);
    if (image) this.addRetired(pageIndex, mediaFile, image);
  }

  /**
   * 登记一张延迟释放的旧图。
   *
   * @param pageIndex 页索引。
   * @param mediaFile 媒体文件包内路径。
   * @param image 旧图片。
   */
  private addRetired(pageIndex: number, mediaFile: string, image: DecodedImage): void {
    let media = this.retired.get(pageIndex);
    if (!media) {
      media = new Map<string, DecodedImage[]>();
      this.retired.set(pageIndex, media);
    }
    let images = media.get(mediaFile);
    if (!images) {
      images = [];
      media.set(mediaFile, images);
    }
    images.push(image);
  }

  /**
   * 关闭并清空一页全部延迟释放的旧图。
   *
   * @param pageIndex 页索引。
   */
  private closeRetired(pageIndex: number): void {
    const media = this.retired.get(pageIndex);
    if (!media) return;
    for (const images of media.values()) {
      for (const image of images) this.disposeImage(image);
    }
    this.retired.delete(pageIndex);
  }

  /**
   * 丢弃某页某媒体文件未进缓存的图片（若有）并关闭。
   *
   * @param pageIndex 页索引。
   * @param mediaFile 媒体文件包内路径。
   */
  private dropUncached(pageIndex: number, mediaFile: string): void {
    const images = this.uncached.get(pageIndex);
    if (!images) return;
    const image = images.get(mediaFile);
    if (!image) return;
    if (this.isPinned(pageIndex)) this.addRetired(pageIndex, mediaFile, image);
    else this.disposeImage(image);
    images.delete(mediaFile);
    if (images.size === 0) this.uncached.delete(pageIndex);
  }

  /**
   * 一页是否正在使用（pin 计数 > 0）。
   *
   * @param pageIndex 页索引。
   * @returns 是否 pinned。
   */
  private isPinned(pageIndex: number): boolean {
    return this.pinned.has(pageIndex);
  }

  /**
   * 刷新一页图片的最近使用序号。
   *
   * @param pageIndex 页索引。
   */
  private touchPage(pageIndex: number): void {
    if (pageIndex < 0) return;
    this.pageClock += 1;
    this.pageLastUsed.set(pageIndex, this.pageClock);
  }

  /**
   * 按图片预算裁剪：只淘汰页窗口外且未 pinned 的页，整页释放。
   *
   * 页窗口为 0（不限制）或图片预算为 0（不限制）时不裁剪，只在 `clear()` 释放。
   */
  private trim(): void {
    if (this.imageBudget <= 0) return;
    if (this.bundleLimit <= 0) return;
    let total = this.totalBytes();
    if (total <= this.imageBudget) return;
    const windowPages = new Set(this.recentPages(this.bundleLimit));
    const candidates = [...this.pageBytes.keys()]
      .filter((page) => !windowPages.has(page) && !this.isPinned(page))
      .sort((a, b) => (this.pageLastUsed.get(a) ?? 0) - (this.pageLastUsed.get(b) ?? 0));
    for (const page of candidates) {
      this.releasePage(page);
      total = this.totalBytes();
      if (total <= this.imageBudget) return;
    }
  }

  /**
   * 取最近使用的页索引。
   *
   * @param limit 页数上限。
   * @returns 按最近使用从新到旧的页索引。
   */
  private recentPages(limit: number): number[] {
    if (limit <= 0) return [];
    return [...this.pageLastUsed.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([page]) => page);
  }

  /**
   * 计算一页当前占用的图片字节数，byte。
   *
   * @param pageIndex 页索引。
   * @returns 估算字节数。
   */
  private recountPageBytes(pageIndex: number): number {
    let total = 0;
    const keys = this.pageKeys.get(pageIndex);
    if (keys) {
      for (const key of keys.values()) {
        const image = this.imageCache.peek(key);
        if (image) total += decodedImageBytes(image);
      }
    }
    const uncached = this.uncached.get(pageIndex);
    if (uncached) {
      for (const image of uncached.values()) {
        total += decodedImageBytes(image);
      }
    }
    return total;
  }

  /**
   * 全部页图片占用字节数，byte。
   *
   * @returns 估算字节数。
   */
  private totalBytes(): number {
    let total = 0;
    for (const bytes of this.pageBytes.values()) total += bytes;
    return total;
  }

  /**
   * 取文本 mm 缓存。
   *
   * @param pageIndex 页索引。
   * @param key 文本缓存键（含页索引与过滤签名）。
   * @returns 文本 mm 布局；未缓存时为 undefined。
   */
  getText(pageIndex: number, key: string): TextPageMm | undefined {
    void pageIndex;
    return this.textCache.get(key);
  }

  /**
   * 写入文本 mm 缓存；同页同键覆盖。
   *
   * @param pageIndex 页索引。
   * @param key 文本缓存键（含页索引与过滤签名）。
   * @param text 文本 mm 布局。
   */
  setText(pageIndex: number, key: string, text: TextPageMm): void {
    this.textCache.set(key, text);
    const keys = this.textKeysByPage.get(pageIndex) ?? new Set<string>();
    keys.add(key);
    this.textKeysByPage.set(pageIndex, keys);
  }

  /**
   * 清理一页已不在文本缓存中的键记录。
   *
   * @param pageIndex 页索引。
   */
  private pruneTextKeys(pageIndex: number): void {
    const keys = this.textKeysByPage.get(pageIndex);
    if (!keys) return;
    for (const key of [...keys]) {
      if (!this.textCache.has(key)) keys.delete(key);
    }
    if (keys.size === 0) this.textKeysByPage.delete(pageIndex);
  }

  /**
   * 释放图片持有的平台资源；优先使用宿主注入的 `disposeImage`。
   *
   * @param image 解码结果。
   */
  private disposeImage(image: DecodedImage): void {
    const dispose = this.options.disposeImage;
    if (dispose) {
      dispose(image);
      return;
    }
    closeDecodedImage(image);
  }

  /** 清空全部页面资源。 */
  clear(): void {
    this.pinned.clear();
    const pages = new Set<number>([
      ...this.pageKeys.keys(),
      ...this.uncached.keys(),
      ...this.bundles.keys(),
      ...this.textKeysByPage.keys(),
    ]);
    for (const page of pages) this.releasePage(page);
    for (const page of [...this.retired.keys()]) this.closeRetired(page);
    this.pageCache.clear();
    this.imageCache.clear();
    this.textCache.clear();
    this.textKeysByPage.clear();
    this.bundles.clear();
    this.bundleLastUsed.clear();
    this.pageBytes.clear();
    this.pageLastUsed.clear();
    this.pageKeys.clear();
    this.uncached.clear();
    this.retired.clear();
  }
}

/**
 * 归一化统一页窗口。
 *
 * @param value 页数；非法值按 5 处理。
 * @returns 页数上限；0 表示不限制。
 */
function normalizeWindow(value: number): number {
  if (!Number.isFinite(value)) return 5;
  if (value <= 0) return 0;
  return Math.floor(value);
}

/**
 * 关闭解码结果持有的平台资源。
 *
 * @param image 解码结果。
 */
function closeDecodedImage(image: DecodedImage): void {
  const close = (image.data as { close?: () => void }).close;
  if (typeof close !== 'function') return;
  try {
    close.call(image.data);
  } catch {
    // close 失败不影响释放流程。
  }
}

/**
 * 估算解码结果的像素字节数，byte。
 *
 * @param image 解码结果。
 * @returns 估算字节数。
 */
function decodedImageBytes(image: DecodedImage): number {
  return image.width * image.height * 4;
}


/**
 * 把页索引与图片键规范化为内部缓存键。
 *
 * @param pageIndex 页索引；-1 表示不归属任何页。
 * @param key 图片缓存键。
 * @returns 内部缓存键：`pageIndex|mediaFile|width x height`。
 */
function sharedImageKey(pageIndex: number, key: ImageCacheKey): string {
  return `${pageIndex}|${key.mediaFile}|${key.width}x${key.height}`;
}
