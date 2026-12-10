/**
 * 音视频领域服务：媒体索引查询、页作用域解析与媒体内容读取。
 *
 * 不依赖 `OFDDocument`；只读文档级索引与 `ReadEntryPort`，自行缓存索引列表。
 */

import type { DocumentModel, MediaResource, ResourceId } from '../model/types';
import type { EntryProvider, ReadEntryPort } from './ports';
import type { MediaResourceQueryOptions } from './ui-types';
import type { ResourceLimits } from './types';
import type { OFDWarning, WarningCollector } from '../warnings';
import { OFDError, isOFDError } from '../errors';
import { combineAbortSignals, createAbortError, throwIfAborted } from './render-task';
import { fatalReadError } from './read-errors';
import { createDocumentWarningHandler } from './warnings';
import { normalizeResourceId } from '../model/ids';

/** 音视频单次读取的默认上限：256 MiB（256 × 1024 × 1024 byte）。 */
const DEFAULT_MEDIA_BYTES = 256 * 1024 * 1024;

/** 媒体查询依赖。 */
export interface MediaServiceOptions {
  /** 文档模型（页数）。 */
  document: DocumentModel;
  /** 条目读取端口。 */
  entries: ReadEntryPort;
  /** 页运行时提供者；用于页级资源作用域解析。 */
  entryProvider: EntryProvider;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxEntryBytes` / `maxMediaBytes` / `maxMediaResourceCount`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 文档级音视频索引。 */
  media: ReadonlyMap<ResourceId, MediaResource>;
  /** 索引首次构建完成通知；用于 `media:index:end` 事件。 */
  onIndex?: (count: number) => void;
}

export class MediaService {
  /** 媒体索引查询结果缓存；与文档同生命周期。 */
  private mediaResourcesCache: readonly MediaResource[] | undefined;
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;

  /**
   * @param options 文档模型、索引、读取端口与限制。
   */
  constructor(private readonly options: MediaServiceOptions) {
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
  }

  /**
   * 读取文档内全部音视频资源。
   *
   * @param signal 取消信号。
   * @returns 音视频资源列表；无音视频时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async list(signal?: AbortSignal): Promise<readonly MediaResource[]> {
    this.assertOpen();
    throwIfAborted(signal);
    const cached = this.mediaResourcesCache;
    if (cached) return cached;
    const limit = normalizeMediaResourceCountLimit(this.options.limits.maxMediaResourceCount);
    const collected = [...this.options.media.values()].sort((a, b) =>
      compareResourceIds(a.id, b.id),
    );
    let kept = collected;
    if (limit > 0) kept = collected.slice(0, limit);
    if (collected.length > kept.length) {
      this.documentWarningHandler({
        code: 'W_MEDIA_LIMIT',
        message: `音视频资源 ${collected.length} 个超过上限 ${limit} 个，多余声明被忽略`,
      });
    }
    const result: readonly MediaResource[] = kept.map((item) => this.fillSize(item));
    this.mediaResourcesCache = result;
    this.options.onIndex?.(result.length);
    return result;
  }

  /**
   * 按资源 ID 查找音视频资源。
   *
   * @param resourceId 资源 ID；按资源 ID 规则规范化后匹配。
   * @param options 取消信号与来源页索引。
   * @returns 音视频资源；不存在或类型不符时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async one(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions = {},
  ): Promise<MediaResource | undefined> {
    const found = await this.find(resourceId, options);
    if (!found) return undefined;
    return this.fillSize(found);
  }

  /**
   * 读取音视频资源原始字节。
   *
   * @param resourceId 资源 ID。
   * @param options 取消信号、上限覆盖与来源页索引。
   * @returns 媒体原始字节；不可用时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_PAGE_NOT_FOUND。
   */
  async data(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions = {},
  ): Promise<Uint8Array | undefined> {
    const found = await this.find(resourceId, options);
    if (!found) return undefined;
    const maxBytes = this.sizeLimit(options.maxBytes);
    const path = found.mediaFile;
    const declared = this.options.entries.stat?.(path)?.size;
    if (declared !== undefined && declared > maxBytes) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `音视频资源 ${found.id} 声明大小 ${declared} byte 超过上限 ${maxBytes} byte`,
      );
    }
    // 条目默认读取受打开时的 maxEntryBytes 限制，媒体读取需显式放宽到本次生效上限。
    let entryLimit = this.options.limits.maxEntryBytes;
    if (!Number.isFinite(entryLimit)) entryLimit = 0;
    const readMaxBytes = Math.max(maxBytes, entryLimit);
    const combined = combineAbortSignals([options.signal, this.options.closeSignal]);
    try {
      throwIfAborted(combined.signal);
      let bytes: Uint8Array;
      try {
        const readUpTo = this.options.entries.readUpTo;
        if (readUpTo) {
          bytes = await readUpTo.call(
            this.options.entries,
            path,
            readMaxBytes,
            this.documentWarningHandler,
            combined.signal,
          );
        } else {
          bytes = await this.options.entries.read(
            path,
            this.documentWarningHandler,
            combined.signal,
          );
        }
      } catch (error) {
        if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        if (combined.signal.aborted) throw createAbortError();
        // 限制/包损坏原样抛出；条目缺失归为资源不可用，warning 后返回 undefined。
        if (isOFDError(error) && error.code !== 'OFD_ENTRY_NOT_FOUND') throw error;
        this.documentWarningHandler({
          code: 'W_MEDIA_RESOURCE',
          message: `音视频资源 ${found.id} 读取失败：${path}（${errorMessage(error)}）`,
          resourceId: found.id,
          objectId: found.id,
        });
        return undefined;
      }
      if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
      throwIfAborted(combined.signal);
      if (bytes.byteLength > maxBytes) {
        throw new OFDError(
          'OFD_LIMIT_EXCEEDED',
          `音视频资源 ${found.id} 大小 ${bytes.byteLength} byte 超过上限 ${maxBytes} byte`,
        );
      }
      return bytes;
    } finally {
      combined.dispose();
    }
  }

  /**
   * 清空索引缓存（关闭时调用）。
   */
  clear(): void {
    this.mediaResourcesCache = undefined;
  }

  /**
   * 在资源作用域内查找音视频资源。
   *
   * @param resourceId 资源 ID 原文。
   * @param options 取消信号与来源页索引。
   * @returns 音视频资源；不存在或类型不符时 undefined。
   */
  private async find(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions,
  ): Promise<MediaResource | undefined> {
    this.assertOpen();
    throwIfAborted(options.signal);
    const normalizedId = normalizeResourceId(resourceId);
    if (!normalizedId) return undefined;
    const pageIndex = options.pageIndex;
    if (pageIndex !== undefined) {
      this.assertPageIndex(pageIndex);
      const entry = await this.options.entryProvider.getEntry(pageIndex, options.signal);
      this.assertOpen();
      throwIfAborted(options.signal);
      return entry.resources.getMedia(normalizedId);
    }
    const direct = this.options.media.get(normalizedId);
    if (direct) return direct;
    const fallback = await this.findInPageResources(normalizedId, options.signal);
    if (fallback) {
      this.documentWarningHandler({
        code: 'W_MEDIA_SCOPE_AMBIGUOUS',
        message: `音视频资源 ${normalizedId} 仅在页级资源中声明，未提供 pageIndex，作用域不确定`,
        resourceId: normalizedId,
      });
    }
    return fallback;
  }

  /**
   * 遍历各页资源查找音视频资源；仅在未提供页索引时作为回退使用。
   *
   * @param normalizedId 已规范化的资源 ID。
   * @param signal 取消信号。
   * @returns 第一个命中的音视频资源；各页都没有时 undefined。
   */
  private async findInPageResources(
    normalizedId: ResourceId,
    signal?: AbortSignal,
  ): Promise<MediaResource | undefined> {
    for (let index = 0; index < this.options.document.pageCount; index += 1) {
      throwIfAborted(signal);
      let entry;
      try {
        entry = await this.options.entryProvider.getEntry(index, signal);
      } catch (error) {
        const fatal = fatalReadError(error, this.options.isClosed(), signal);
        if (fatal) throw fatal;
        continue;
      }
      const found = entry.resources.getMedia(normalizedId);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * 用条目元数据补齐音视频资源大小。
   *
   * @param resource 音视频资源定义。
   * @returns 补齐 `sizeBytes`（byte）后的资源；未声明大小时原样返回。
   */
  private fillSize(resource: MediaResource): MediaResource {
    const size = this.options.entries.stat?.(resource.mediaFile)?.size;
    if (size === undefined) return resource;
    return { ...resource, sizeBytes: size };
  }

  /**
   * 单次音视频读取上限。
   *
   * @param override 调用方覆盖值，byte；省略或非法时忽略。
   * @returns 上限，byte；取配置与覆盖值的较小者。
   */
  private sizeLimit(override: number | undefined): number {
    const configured = normalizePositive(this.options.limits.maxMediaBytes, DEFAULT_MEDIA_BYTES);
    if (override === undefined) return configured;
    const requested = normalizePositive(override, configured);
    return Math.min(configured, requested);
  }

  /**
   * 校验页索引范围。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @throws OFDError `OFD_PAGE_NOT_FOUND` 当页索引越界时。
   */
  private assertPageIndex(pageIndex: number): void {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.options.document.pageCount) {
      throw new OFDError('OFD_PAGE_NOT_FOUND', `页索引越界：${pageIndex}`);
    }
  }

  /**
   * 断言文档仍打开。
   *
   * @throws OFDError `OFD_CLOSED`。
   */
  private assertOpen(): void {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
  }
}

/** 取错误信息文本。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 规范化正数限制值。
 *
 * @param value 候选值。
 * @param fallback 非法（未定义/非有限/<=0）时的回退值。
 * @returns 合法正数或回退值。
 */
function normalizePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/**
 * 规范化音视频资源条数上限。
 *
 * @param value 配置值，单位：个。
 * @returns 非负整数上限；`0` 表示不限制。
 */
function normalizeMediaResourceCountLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * 按资源 ID 的数值升序比较，非数字 ID 排在其后按文本比较。
 *
 * @param a 资源 ID。
 * @param b 资源 ID。
 * @returns 比较结果。
 */
function compareResourceIds(a: ResourceId, b: ResourceId): number {
  const left = Number(a);
  const right = Number(b);
  const leftNumeric = Number.isFinite(left);
  const rightNumeric = Number.isFinite(right);
  if (leftNumeric && rightNumeric && left !== right) return left - right;
  if (leftNumeric !== rightNumeric) {
    if (leftNumeric) return -1;
    return 1;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
