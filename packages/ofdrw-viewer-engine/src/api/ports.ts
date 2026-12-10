/**
 * 模块端口：模块之间只通过这些接口交互，不依赖具体实现或 OFDDocument。
 */

import type { ActionInfo, PageModel, ResourceId } from '../model/types';
import type { PageResourceScope } from '../resource/types';
import type { PreparePageLoader } from '../render/prepare';
import type { OFDWarning } from '../warnings';

/** 页面运行时：模型、资源作用域与页级动作。 */
export interface PageEntry {
  /** 页面模型；`area`/`size` 已按回退链解析。 */
  model: PageModel;
  /** 页级资源作用域（页 → 模板 → 文档）。 */
  resources: PageResourceScope;
  /** 按 `page.templates` 引用顺序成功解码的模板页。 */
  templates: PageModel[];
  /** 页级动作（`Page.xml` 的 `Actions`）；无动作时为空数组。 */
  actions: readonly ActionInfo[];
  /** 图元动作：图元 ID 键 → 动作；无 ID 图元按其页内路径登记在 `pathActions`。 */
  objectActions: ReadonlyMap<ResourceId, readonly ActionInfo[]>;
  /** 无 ID 图元的动作：页内嵌套路径（`"0.2"`）→ 动作。 */
  pathActions: ReadonlyMap<string, readonly ActionInfo[]>;
}

/** 图片缓存键：媒体文件 + 显示尺寸；宽高为 0 表示按原图解码。 */
export interface ImageCacheKey {
  /** 图片包内路径。 */
  mediaFile: string;
  /** 目标宽，设备像素（已按尺寸桶对齐）；0 表示原图。 */
  width: number;
  /** 目标高，设备像素（已按尺寸桶对齐）；0 表示原图。 */
  height: number;
}


/** 包内条目读取端口；不暴露容器实现。 */
export interface ReadEntryPort {
  /**
   * 读取包内条目。
   *
   * @param path 包内路径。
   * @param onWarning CRC/大小不一致 warning 回调。
   * @param signal 取消信号。
   * @returns 条目字节。
   */
  read(
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;

  /**
   * 判断包内条目是否存在。
   *
   * @param path 包内路径。
   * @returns 是否存在。
   */
  has(path: string): boolean;

  /**
   * 读取条目元数据；容器不支持时省略。
   *
   * @param path 包内路径。
   * @returns 条目元数据；不存在时为 undefined。
   */
  stat?(path: string): { size?: number } | undefined;

  /**
   * 按指定上限读取条目；用于超过默认 `maxEntryBytes` 的音视频。
   *
   * 省略时调用方应回退 `read`。
   *
   * @param path 包内路径。
   * @param maxBytes 读取大小上限，byte。
   * @param onWarning warning 回调。
   * @param signal 取消信号。
   * @returns 条目字节。
   */
  readUpTo?(
    path: string,
    maxBytes: number,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
}

/** 页面运行时提供者；供文本构建等模块取页数据。 */
export interface EntryProvider {
  /**
   * 取页面运行时（命中缓存或加载）。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号。
   * @returns 页面运行时。
   */
  getEntry(pageIndex: number, signal?: AbortSignal): Promise<PageEntry>;
}

/** 准备阶段加载器工厂；由 document 注入，避免模块依赖 OFDDocument。 */
export type CreatePrepareLoader = (
  signal: AbortSignal,
  pageIndex: number,
) => PreparePageLoader;
