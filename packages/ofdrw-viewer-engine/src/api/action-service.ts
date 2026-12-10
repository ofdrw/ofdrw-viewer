/**
 * 动作领域服务：文档/页/图元/大纲动作查询与页面几何。
 *
 * 动作解码已在 `PageLoader` 的 `PageEntry` 内完成；本服务只做查询，不解析 XML、
 * 不重复解码，也不依赖 `OFDDocument`。
 */

import type { ActionEvent, ActionInfo, DocumentModel, ResourceId } from '../model/types';
import type { ObjectActionTarget, OutlineNode } from './ui-types';
import type { ActionGeometryEntry } from './geometry';
import type { EntryProvider, PageEntry } from './ports';
import { throwIfAborted } from './render-task';
import { OFDError } from '../errors';
import { normalizeResourceId } from '../model/ids';
import { collectPageActionGeometries } from './geometry';

/** 动作查询依赖。 */
export interface ActionServiceOptions {
  /** 文档模型（文档级动作、大纲与页数）。 */
  document: DocumentModel;
  /** 页面运行时提供者（页级动作来自 PageEntry）。 */
  entryProvider: EntryProvider;
  /**
   * 页 ID → 页索引映射。
   *
   * 动作解码（`Goto/Dest@PageID` 解析）由 `PageLoader` 使用该索引；查询服务保留
   * 该依赖以与解码上下文保持一致，查询本身不消费它。
   */
  pageIdIndex: ReadonlyMap<ResourceId, number>;
}

export class ActionService {
  /**
   * @param options 文档模型与页面运行时提供者。
   */
  constructor(private readonly options: ActionServiceOptions) {}

  /**
   * 读取文档级动作（`Document.xml` 的 `Actions`）。
   *
   * @returns 动作列表，保持 XML 顺序；无动作时为空数组。
   */
  documentActions(): readonly ActionInfo[] {
    return this.options.document.actions ?? [];
  }

  /**
   * 读取页级动作（`Page.xml` 的 `Actions`）。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param signal 取消信号。
   * @returns 页级动作；无动作时为空数组。
   * @throws OFDError OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async pageActions(pageIndex: number, signal?: AbortSignal): Promise<readonly ActionInfo[]> {
    const entry = await this.getEntry(pageIndex, signal);
    return entry.actions;
  }

  /**
   * 读取图元动作。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param target `{ objectId }` 按图元 ID 定位；`{ path }` 按页内嵌套路径定位。
   * @param signal 取消信号。
   * @returns 图元动作；未命中时为空数组。
   * @throws OFDError OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async objectActions(
    pageIndex: number,
    target: ObjectActionTarget,
    signal?: AbortSignal,
  ): Promise<readonly ActionInfo[]> {
    const entry = await this.getEntry(pageIndex, signal);
    if ('objectId' in target) {
      const objectId = normalizeResourceId(target.objectId);
      if (!objectId) return [];
      return entry.objectActions.get(objectId) ?? [];
    }
    return entry.pathActions.get(pathKey(target.path)) ?? [];
  }

  /**
   * 读取大纲节点动作。
   *
   * @param path 从根开始的逐级下标（如 `[0, 2]`）。
   * @param signal 取消信号。
   * @returns 节点动作；节点不存在或无动作时为空数组。
   * @throws OFDError OFD_ABORTED。
   */
  async outlineActions(path: readonly number[], signal?: AbortSignal): Promise<readonly ActionInfo[]> {
    throwIfAborted(signal);
    let nodes: readonly OutlineNode[] = this.options.document.outlines ?? [];
    let node: OutlineNode | undefined;
    for (const index of path) {
      node = nodes[index];
      if (!node) return [];
      nodes = node.children;
    }
    return node?.actions ?? [];
  }

  /**
   * 取某页全部可定位动作及其页面像素几何。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param options `dpi` 输出精度（单位 DPI，默认 96）与取消信号。
   * @returns 动作与几何列表；无可定位动作时为空数组。
   * @throws OFDError OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async pageActionGeometries(
    pageIndex: number,
    options: { dpi?: number; signal?: AbortSignal } = {},
  ): Promise<readonly ActionGeometryEntry[]> {
    const entry = await this.getEntry(pageIndex, options.signal);
    return collectPageActionGeometries(
      entry.model,
      entry.actions,
      entry.objectActions,
      entry.pathActions,
      options.dpi,
    );
  }

  /**
   * 取本页某事件可触发的全部动作（含页级与图元动作）。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param event 动作事件。
   * @param signal 取消信号。
   * @returns 动作列表：先页级、后图元（按图元 ID 与页内路径的首次出现顺序）。
   * @throws OFDError OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async pageActionsByEvent(
    pageIndex: number,
    event: ActionEvent,
    signal?: AbortSignal,
  ): Promise<readonly ActionInfo[]> {
    const entry = await this.getEntry(pageIndex, signal);
    const result: ActionInfo[] = entry.actions.filter((action) => action.event === event);
    for (const group of entry.objectActions.values()) {
      for (const action of group) {
        if (action.event === event) result.push(action);
      }
    }
    for (const group of entry.pathActions.values()) {
      for (const action of group) {
        if (action.event === event) result.push(action);
      }
    }
    return result;
  }

  /**
   * 取页面运行时并做入口校验。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param signal 取消信号。
   * @returns 页面运行时。
   * @throws OFDError OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  private async getEntry(pageIndex: number, signal?: AbortSignal): Promise<PageEntry> {
    throwIfAborted(signal);
    this.assertPageIndex(pageIndex);
    const entry = await this.options.entryProvider.getEntry(pageIndex, signal);
    throwIfAborted(signal);
    return entry;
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

/** 把页内嵌套路径编码为稳定的字符串键。 */
function pathKey(path: readonly number[]): string {
  return path.join('.');
}
