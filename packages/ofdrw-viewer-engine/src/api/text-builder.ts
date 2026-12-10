/**
 * 文本数据生产：按页准备结果收集文本 mm 布局。
 *
 * 只负责构建，不持有结果缓存；并发调用通过 waiter 共享一次构建，最后一个 waiter
 * 离开或文档关闭时中止。结果缓存由 `document` 写入 `PageStore`。
 */

import type { PreparedPageBundle, PreparePageLoader } from '../render/prepare';
import type { TextPageMm } from '../render/text-content';
import type { PageContentFilter } from '../render/content-filter';
import type { OFDWarning, WarningCollector } from '../warnings';
import type { EntryProvider } from './ports';
import { OFDError } from '../errors';
import { combineAbortSignals, throwIfAborted } from './render-task';
import { createPageWarningHandler } from './warnings';
import { waitForAbort } from './shared-load';
import { DEFAULT_DPI } from './viewport';
import { preparePage } from '../render/prepare';
import { collectTextPageMm } from '../render/text-content';

/** 文本构建配置；缓存键由本模块的 `textCacheKey` 生成。 */
export interface TextBuildConfig {
  layerOrder: 'document' | 'type';
  includeChars: boolean;
  includeAnnotations: boolean;
  includeInvisible: boolean;
  maxTextItems: number;
  maxTextChars: number;
  /**
   * 本次文本收集的内容过滤配置；不传表示全部绘制。
   *
   * 不做文档级默认、不与打开选项合并，每次调用独立。
   */
  contentFilter?: PageContentFilter;
  /** 规范化后的过滤稳定签名；过滤不同的文本结果不能复用同一缓存。 */
  contentFilterKey: string;
}

/** 进行中的文本构建；多个调用方共享同一 promise。 */
interface TextPending {
  /** 共享构建 promise。 */
  readonly promise: Promise<TextPageMm>;
  /** 构建内部取消器；无等待方或 close 时中止。 */
  readonly controller: AbortController;
  /** 当前等待方数量。 */
  waiters: number;
}

/** 文本构建依赖。 */
export interface TextBuilderOptions {
  /** 页面运行时提供者；保证页模型已加载。 */
  entryProvider: EntryProvider;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 取 prepare bundle（可能已缓存）。 */
  getBundle: (pageIndex: number) => { dpi: number; bundle: PreparedPageBundle } | undefined;
  /** 构造 prepare 加载器。 */
  createLoader: (signal: AbortSignal, pageIndex: number) => PreparePageLoader;
  /** 图片缺 CTM 时是否严格按 identity 1×1 绘制。 */
  strictImageCtm: boolean;
  /** 追踪活动任务（由文档的调度器负责）。 */
  onTrack: (promise: Promise<unknown>) => void;
}

export class TextBuilder {
  /** 进行中的共享构建；键为文本缓存键。 */
  private readonly pending = new Map<string, TextPending>();

  /**
   * @param options 页面运行时、prepare 依赖与 warning 收集器。
   */
  constructor(private readonly options: TextBuilderOptions) {}

  /**
   * 构建文本 mm 布局；并发调用共享一次构建。
   *
   * @param pageIndex 页索引。
   * @param config 规范化后的文本配置（含缓存键）。
   * @param signal 调用方取消信号；只影响本次等待。
   * @returns 文本 mm 布局。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / 构建失败。
   */
  async build(
    pageIndex: number,
    config: TextBuildConfig,
    signal?: AbortSignal,
  ): Promise<TextPageMm> {
    const key = textCacheKey(pageIndex, config);
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.start(pageIndex, key, config);
      this.pending.set(key, pending);
    }
    pending.waiters += 1;
    try {
      return await waitForAbort(pending.promise, signal);
    } finally {
      pending.waiters -= 1;
      if (pending.waiters <= 0) {
        // 最后一个 waiter 离开：中止无人等待的构建，并允许下一次调用重新开始。
        pending.controller.abort();
        if (this.pending.get(key) === pending) this.pending.delete(key);
      }
    }
  }

  /**
   * 清空进行中的构建（关闭时调用）；底层构建随关闭信号中止。
   */
  clear(): void {
    for (const pending of this.pending.values()) pending.controller.abort();
    this.pending.clear();
  }

  /**
   * 启动共享文本构建；只在 close/无 waiter 时中止，调用方取消不污染其他 waiter。
   *
   * @param pageIndex 页索引。
   * @param key 文本缓存键（不含 dpi）。
   * @param config 规范化后的文本选项。
   * @returns 可等待的构建句柄。
   */
  private start(pageIndex: number, key: string, config: TextBuildConfig): TextPending {
    const controller = new AbortController();
    const combined = combineAbortSignals([controller.signal, this.options.closeSignal]);
    const pageWarning = createPageWarningHandler(this.options.warnings, pageIndex);
    const onWarning = (code: string, message: string, objectId?: string): void => {
      const warning: OFDWarning = { code, message };
      if (objectId !== undefined) warning.objectId = objectId;
      pageWarning(warning);
    };
    const promise = (async (): Promise<TextPageMm> => {
      try {
        const entry = await this.options.entryProvider.getEntry(pageIndex);
        this.assertActive(combined.signal);
        const prepared = this.options.getBundle(pageIndex);
        let bundle: PreparedPageBundle;
        if (prepared && prepared.dpi === DEFAULT_DPI) {
          bundle = prepared.bundle;
        } else {
          bundle = await preparePage({
            page: entry.model,
            resources: entry.resources,
            loader: this.options.createLoader(combined.signal, pageIndex),
            dpi: DEFAULT_DPI,
            strictImageCtm: this.options.strictImageCtm,
            signal: combined.signal,
            onWarning: pageWarning,
          });
        }
        this.assertActive(combined.signal);
        const textOptions: NonNullable<Parameters<typeof collectTextPageMm>[1]> = {
          layerOrder: config.layerOrder,
          includeChars: config.includeChars,
          includeAnnotations: config.includeAnnotations,
          includeInvisible: config.includeInvisible,
          maxTextItems: config.maxTextItems,
          maxTextChars: config.maxTextChars,
          pageIndex,
          signal: combined.signal,
          onWarning,
        };
        if (config.contentFilter !== undefined) textOptions.contentFilter = config.contentFilter;
        const pageMm = collectTextPageMm(bundle, textOptions);
        this.assertActive(combined.signal);
        return pageMm;
      } catch (error) {
        if (this.options.isClosed()) {
          throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        }
        throw error;
      } finally {
        combined.dispose();
      }
    })();
    const pending: TextPending = { promise, controller, waiters: 0 };
    this.options.onTrack(promise);
    void promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.pending.get(key) === pending) this.pending.delete(key);
      });
    return pending;
  }

  /**
   * 构建进行中检查：close 优先于取消。
   *
   * @param signal 合并后的取消信号。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private assertActive(signal: AbortSignal): void {
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
  }
}

/**
 * 构造文本 mm 缓存键；不包含 dpi。
 *
 * 内容过滤签名（`all`/`none`/层与注释白名单）参与键，过滤变化时不能复用旧布局，
 * 否则会出现“画面上隐藏了正文，文本层仍能选中正文”。
 *
 * @param pageIndex 页索引。
 * @param config 规范化文本选项。
 * @returns 缓存键。
 */
export function textCacheKey(pageIndex: number, config: TextBuildConfig): string {
  return [
    pageIndex,
    config.layerOrder,
    Number(config.includeChars),
    Number(config.includeAnnotations),
    Number(config.includeInvisible),
    config.maxTextItems,
    config.maxTextChars,
    config.contentFilterKey,
  ].join('\u0000');
}
