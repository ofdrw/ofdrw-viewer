/**
 * 字体领域服务：文档字体清单、内嵌字体加载与字体面解析。
 *
 * 不依赖 `OFDDocument`；字体库与宿主字体来源由 document 注入，字节读取经
 * `ReadEntryPort`。字体库的释放由 `dispose()` 统一负责。
 */

import type { FontResource, ResourceId } from '../model/types';
import type { DocumentFontResource } from './ui-types';
import type { DocumentResourceIndex } from '../resource/types';
import type { ReadEntryPort } from './ports';
import type { WarningCollector, OFDWarning } from '../warnings';
import type { ResourceLimits } from './types';
import type { ResolvedFont } from '../font/types';
import type { FontLibrary } from '../font/provider';
import { OFDError, isOFDError } from '../errors';
import { createAbortError, throwIfAborted } from './render-task';
import { createDocumentWarningHandler } from './warnings';
import { SharedLoad } from './shared-load';
import { DisposableLruCache } from './cache';

/** 可写字体资源；用于按需省略可选字段。 */
type MutableFontResource = {
  -readonly [K in keyof DocumentFontResource]: DocumentFontResource[K];
};

/** 字体服务依赖。 */
export interface FontServiceOptions {
  /** 文档级资源索引（字体清单）。 */
  documentResources: DocumentResourceIndex;
  /** 条目读取端口（内嵌字体文件）。 */
  entries: ReadEntryPort;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxFontBytes` / `maxEntryBytes`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 现有字体库实例（内嵌字体注册与缺字回退）。 */
  library: FontLibrary;
  /** 字体字节缓存上限，byte；0 表示不限制。 */
  cacheBytes: number;
}

export class FontService {
  /** 字体字节 LRU。 */
  private readonly fontBytesCache: DisposableLruCache<string, Uint8Array>;
  /** 并发字体读取去重。 */
  private readonly fontBytesPending = new Map<string, SharedLoad<Uint8Array>>();
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;

  /**
   * @param options 资源索引、读取端口、字体库与缓存预算。
   */
  constructor(private readonly options: FontServiceOptions) {
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
    this.fontBytesCache = new DisposableLruCache<string, Uint8Array>({
      maxBytes: options.cacheBytes,
      sizeOf: (bytes) => bytes.byteLength,
    });
  }

  /**
   * 读取文档声明的字体资源清单。
   *
   * @returns 字体资源快照，按资源 ID 字符串升序；无声明时为空数组。
   */
  resources(): readonly DocumentFontResource[] {
    const result: DocumentFontResource[] = [];
    for (const font of this.options.documentResources.fonts.values()) {
      const resource: MutableFontResource = {
        id: font.id,
        fontName: font.fontName,
        charset: font.charset,
        serif: font.serif,
        bold: font.bold,
        italic: font.italic,
        fixedSize: font.fixedSize,
        documentLevel: true,
      };
      if (font.familyName !== undefined) resource.familyName = font.familyName;
      if (font.fontFile !== undefined) resource.fontFile = font.fontFile;
      result.push(resource);
    }
    result.sort(compareFontResources);
    return result;
  }

  /**
   * 加载字体面集合：内嵌字体 → FontProvider → defaultFonts → supplementaryFonts。
   *
   * 单字体失败只 warning，不影响整页；取消信号中止时以 `OFD_ABORTED` 拒绝。
   *
   * @param resources 本页引用的字体资源（已去重）。
   * @param signal 取消信号。
   * @returns 字体资源 ID → 字体面集合。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async loadFaces(
    resources: readonly FontResource[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<ResourceId, ResolvedFont>> {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
    const result = new Map<ResourceId, ResolvedFont>();
    await Promise.all(
      resources.map(async (font) => {
        if (signal?.aborted) return;
        try {
          if (font.fontFile) {
            const bytes = await this.loadBytes(font.fontFile, signal);
            if (bytes) this.options.library.registerEmbedded(font, bytes);
          }
          const faces = await this.options.library.resolve(font);
          if (faces) result.set(font.id, faces);
        } catch (error) {
          if (signal?.aborted) throw createAbortError(signal.reason);
          this.documentWarningHandler({
            code: 'W_FONT_MISSING',
            message: `字体 ${font.id}（${font.fontName}）加载失败：${errorMessage(error)}`,
            resourceId: font.id,
          });
        }
      }),
    );
    return result;
  }

  /**
   * 释放字体库与字体字节缓存（关闭时调用）；可重复调用。
   */
  dispose(): void {
    for (const load of this.fontBytesPending.values()) load.controller.abort();
    this.fontBytesPending.clear();
    this.fontBytesCache.clear();
    this.options.library.dispose();
  }

  /**
   * 读取字体文件字节；按路径 LRU + Promise 去重。
   *
   * @param path 包内路径。
   * @param signal 取消信号。
   * @returns 字体字节；文件缺失/超限时返回 null。
   */
  private async loadBytes(path: string, signal?: AbortSignal): Promise<Uint8Array | null> {
    const cached = this.fontBytesCache.get(path);
    if (cached) return cached;
    let load = this.fontBytesPending.get(path);
    if (!load) {
      load = new SharedLoad<Uint8Array>(this.options.closeSignal, (loadSignal) =>
        (async (): Promise<Uint8Array> => {
          throwIfAborted(loadSignal);
          const readUpTo = this.options.entries.readUpTo;
          let bytes: Uint8Array;
          if (readUpTo) {
            bytes = await readUpTo.call(
              this.options.entries,
              path,
              this.options.limits.maxFontBytes,
              this.documentWarningHandler,
              loadSignal,
            );
          } else {
            bytes = await this.options.entries.read(
              path,
              this.documentWarningHandler,
              loadSignal,
            );
            if (bytes.byteLength > this.options.limits.maxFontBytes) {
              throw new OFDError(
                'OFD_LIMIT_EXCEEDED',
                `字体 ${path} 大小 ${bytes.byteLength} byte 超过上限 ${this.options.limits.maxFontBytes} byte`,
              );
            }
          }
          throwIfAborted(loadSignal);
          this.fontBytesCache.set(path, bytes);
          return bytes;
        })(),
      );
      this.fontBytesPending.set(path, load);
      void load.promise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.fontBytesPending.get(path) === load) this.fontBytesPending.delete(path);
        });
    }
    try {
      return await load.wait(signal);
    } catch (error) {
      if (isOFDError(error) && error.code === 'OFD_ABORTED') throw error;
      return null;
    }
  }
}

/** 取错误信息文本。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 按资源 ID 的字符串升序比较。
 *
 * @param a 字体资源。
 * @param b 字体资源。
 * @returns 比较结果。
 */
function compareFontResources(a: DocumentFontResource, b: DocumentFontResource): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
