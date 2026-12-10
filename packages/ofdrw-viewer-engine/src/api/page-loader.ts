/**
 * 页面数据生产：页模型、页尺寸、模板页、资源索引与注释。
 *
 * 只负责读取与解码，不持有结果缓存；并发调用通过 `SharedLoad` 共享一次加载，
 */

import type {
  ActionInfo,
  Annotation,
  ColorSpaceDef,
  DocumentModel,
  PageModel,
  ResourceId,
  TemplateRef,
} from '../model/types';
import type { DocumentResourceIndex, ResourceIndex } from '../resource/types';
import type { ResourceStore } from '../resource/store';
import type { PageInfo } from './ui-types';
import type { ResourceLimits } from './types';
import type { OFDWarning, WarningCollector } from '../warnings';
import type { ActionDecodeContext } from '../model/action-decode';
import type { Box } from '../common/types';
import { OFDError } from '../errors';
import { throwIfAborted, wrapError } from './render-task';
import { createPageWarningHandler, createDocumentWarningHandler } from './warnings';
import { SharedLoad } from './shared-load';
import type { XmlStore } from './xml-store';
import { buildPageIndex } from '../model/navigation';
import { resourceSetToIndex } from '../resource/store';
import { decodeActions } from '../model/action-decode';
import {
  decodeAnnotations,
  decodePageContent,
  decodePageResources,
} from '../model/decode';
import { decodePageAreaXml } from '../model/page-info';
import type { PageAreaInfo } from '../model/page-info';
import { resolvePageArea, applyPageArea, isValidPageArea } from '../model/page-area';
import type { PageAreaCandidate, ResolvePageAreaInput } from '../model/page-area';
import { fatalReadError } from './read-errors';
import type { PageEntry, ReadEntryPort } from './ports';

/** 页面加载依赖。 */
export interface PageLoaderOptions {
  /** 文档模型（页表、模板表、注释索引）。 */
  document: DocumentModel;
  /** 条目读取端口（页尺寸轻量解析与条目存在性判断）。 */
  entries: ReadEntryPort;
  /** XML 读取端口。 */
  xml: Pick<XmlStore, 'read'>;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（单节点动作条数上限）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** 页级资源作用域构建。 */
  resourceStore: ResourceStore;
  /** 文档级资源索引。 */
  documentResources: DocumentResourceIndex;
  /** 注释索引读取失败原因。 */
  annotationsIndexError?: string;
  /** 页级动作收集通知。 */
  onPageActions?: (pageIndex: number, count: number) => void;
}

export class PageLoader {
  /** 页运行时并发去重。 */
  private readonly pagePending = new Map<number, SharedLoad<PageEntry>>();
  /** 页尺寸并发去重。 */
  private readonly pageInfoPending = new Map<number, SharedLoad<PageInfo>>();
  /** 模板页 Area 并发去重（键：Content.xml 包内路径）。 */
  private readonly templateAreaPending = new Map<string, SharedLoad<Box | undefined>>();
  /** 模板页模型并发去重（键：Content.xml 包内路径）。 */
  private readonly templatePending = new Map<string, SharedLoad<PageModel>>();
  /** 页资源索引并发去重（键：资源 XML 包内路径）。 */
  private readonly resourceIndexPending = new Map<string, SharedLoad<ResourceIndex>>();
  /** 注释文件并发去重（键：PageAnnot 包内路径）。 */
  private readonly annotationPending = new Map<string, SharedLoad<readonly Annotation[]>>();
  /** 页 ID → 页索引映射；动作 `Goto/Dest@PageID` 解析使用。 */
  private readonly pageIdIndex: ReadonlyMap<ResourceId, number>;
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;

  /**
   * @param options 文档模型、读取端口、资源作用域与 warning 收集器。
   */
  constructor(private readonly options: PageLoaderOptions) {
    this.pageIdIndex = buildPageIndex(options.document.pages.map((page) => page.id));
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
  }

  /**
   * 加载页面运行时；并发调用共享一次加载，结果不缓存。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；共享加载只影响本次等待。
   * @returns 页面运行时。
   * @throws OFDError 页面缺失或解码失败。
   */
  async load(pageIndex: number, signal?: AbortSignal): Promise<PageEntry> {
    const pending = this.pagePending.get(pageIndex);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<PageEntry>(this.options.closeSignal, (loadSignal) =>
      this.loadPageEntry(pageIndex, loadSignal)
        .catch((error: unknown) => {
          throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `第 ${pageIndex} 页加载失败`);
        })
        .finally(() => {
          if (this.pagePending.get(pageIndex) === load) this.pagePending.delete(pageIndex);
        }),
    );
    this.pagePending.set(pageIndex, load);
    return load.wait(signal);
  }

  /**
   * 解码单个页面模型、解析页尺寸并合并资源作用域。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；透传给容器读取。
   * @returns 页面运行时。
   */
  private async loadPageEntry(pageIndex: number, signal?: AbortSignal): Promise<PageEntry> {
    const ref = this.options.document.pages[pageIndex];
    if (!ref || !ref.loc) {
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `第 ${pageIndex} 页缺少 Content 文件`);
    }
    const pageWarning = createPageWarningHandler(this.options.warnings, pageIndex);
    const objectActions = new Map<ResourceId, readonly ActionInfo[]>();
    const pathActions = new Map<string, readonly ActionInfo[]>();
    const root = await this.options.xml.read(ref.loc, pageWarning, signal);
    let model = decodePageContent(root, ref.id, ref.loc, {
      ...this.decodeOptions(pageWarning),
      collectActions: (node, path, objectId) => {
        let owner: { kind: 'object'; pageIndex: number; objectId?: ResourceId } = {
          kind: 'object',
          pageIndex,
        };
        if (objectId !== undefined) owner = { kind: 'object', pageIndex, objectId };
        const actions = decodeActions(node, owner, this.actionDecodeContext(pageWarning));
        if (actions.length === 0) return;
        if (objectId) objectActions.set(objectId, actions);
        else pathActions.set(pathKey(path), actions);
      },
    });

    // 用文档模板表补齐 TemplateRef.loc；模板页按引用顺序解码。
    model = { ...model, templates: model.templates.map((template) => this.withTemplateLoc(template)) };
    const decodedTemplates: PageModel[] = [];
    const templateAreas: PageAreaCandidate[] = [];
    for (const template of model.templates) {
      try {
        const decoded = await this.loadTemplatePageModel(template, signal);
        decodedTemplates.push(decoded);
        templateAreas.push({ id: template.id, area: decoded.area });
      } catch (error) {
        const fatal = fatalReadError(error, this.options.isClosed(), signal);
        if (fatal) throw fatal;
        templateAreas.push({ id: template.id });
        pageWarning({
          code: 'W_UNSUPPORTED_PAINT',
          message: `模板页 ${template.id} 加载失败：${errorMessage(error)}`,
          resourceId: template.id,
        });
      }
    }

    // 页尺寸回退：页面 → 模板（按引用顺序第一个有效 Area）→ CommonData → A4。
    const areaInput: ResolvePageAreaInput = { templateAreas, onWarning: pageWarning };
    if (isValidPageArea(model.area)) areaInput.pageArea = model.area;
    const commonDataArea = this.options.document.commonData?.pageArea;
    if (commonDataArea) areaInput.commonDataArea = commonDataArea;
    const resolution = resolvePageArea(areaInput);
    model = applyPageArea(model, resolution);

    // 注释文件：DocumentModel.pageAnnotIndex 按页 ID 索引。
    const annotationFile = this.options.document.pageAnnotIndex[model.id];
    if (annotationFile) model = { ...model, annotationFile };
    if (!annotationFile && this.options.annotationsIndexError) {
      pageWarning({
        code: 'W_ANNOT_EMPTY',
        message: `注释索引 ${this.options.annotationsIndexError} 读取失败，本页注释已跳过`,
      });
    }

    // 页资源与模板资源（均按 XML/引用顺序）。
    const pageResources = await Promise.all(
      model.pageRes.map((path) => this.loadResourceIndex(path, pageWarning, signal)),
    );
    const templateResources: ResourceIndex[] = [];
    for (const template of decodedTemplates) {
      for (const path of template.pageRes) {
        templateResources.push(await this.loadResourceIndex(path, pageWarning, signal));
      }
    }
    const resources = this.options.resourceStore.createPageScope({
      page: model,
      document: this.options.documentResources,
      pageResources,
      templateResources,
      onWarning: pageWarning,
    });
    const actions = decodeActions(
      root,
      { kind: 'page', pageIndex },
      this.actionDecodeContext(pageWarning),
    );
    const onPageActions = this.options.onPageActions;
    if (actions.length > 0 && onPageActions) onPageActions(pageIndex, actions.length);
    return { model, resources, templates: decodedTemplates, actions, objectActions, pathActions };
  }

  /**
   * 取页尺寸；并发调用共享一次加载，结果不缓存。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号。
   * @returns 页尺寸信息。
   */
  async getPageInfo(pageIndex: number, signal?: AbortSignal): Promise<PageInfo> {
    const pending = this.pageInfoPending.get(pageIndex);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<PageInfo>(this.options.closeSignal, (loadSignal) =>
      this.loadPageInfo(pageIndex, loadSignal).finally(() => {
        if (this.pageInfoPending.get(pageIndex) === load) this.pageInfoPending.delete(pageIndex);
      }),
    );
    this.pageInfoPending.set(pageIndex, load);
    return load.wait(signal);
  }

  /**
   * 轻量解码页尺寸：只读 Page.xml 的 Area 与模板引用。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号。
   * @returns 页尺寸信息。
   */
  private async loadPageInfo(pageIndex: number, signal?: AbortSignal): Promise<PageInfo> {
    const pageWarning = createPageWarningHandler(this.options.warnings, pageIndex);
    const ref = this.options.document.pages[pageIndex];
    let areaInfo: PageAreaInfo = { templates: [] };
    if (!ref?.loc) {
      pageWarning({
        code: 'W_BAD_PATH',
        message: `第 ${pageIndex} 页缺少 Content 文件，页尺寸按回退链处理`,
      });
    } else {
      try {
        const bytes = await this.options.entries.read(ref.loc, pageWarning, signal);
        areaInfo = decodePageAreaXml(bytes, ref.id, pageWarning);
      } catch (error) {
        const fatal = fatalReadError(error, this.options.isClosed(), signal);
        if (fatal) throw fatal;
        pageWarning({
          code: 'W_BAD_PATH',
          message: `第 ${pageIndex} 页 Content.xml 读取失败：${errorMessage(error)}`,
        });
      }
    }

    const templateAreas: PageAreaCandidate[] = [];
    for (const reference of areaInfo.templates) {
      const template = this.withTemplateLoc(reference);
      let area: Box | undefined;
      if (template.loc) {
        area = await this.loadTemplateArea(template.loc, signal);
      }
      if (!area) {
        pageWarning({
          code: 'W_UNSUPPORTED_PAINT',
          message: `模板页 ${template.id} 无可用 Area，页尺寸继续回退`,
          resourceId: template.id,
        });
      }
      if (area) {
        templateAreas.push({ id: template.id, area });
      } else {
        templateAreas.push({ id: template.id });
      }
    }

    const areaInput: ResolvePageAreaInput = { templateAreas, onWarning: pageWarning };
    if (isValidPageArea(areaInfo.area)) areaInput.pageArea = areaInfo.area;
    const commonDataArea = this.options.document.commonData?.pageArea;
    if (commonDataArea) areaInput.commonDataArea = commonDataArea;
    const resolution = resolvePageArea(areaInput);
    let source: PageInfo['source'] = 'default';
    if (resolution.source === 'page') source = 'page';
    else if (resolution.source === 'template') source = 'template';
    throwIfAborted(signal);
    const info: PageInfo = {
      index: pageIndex,
      widthMm: resolution.size.width,
      heightMm: resolution.size.height,
      source,
    };
    if (resolution.area.x !== 0) info.xMm = resolution.area.x;
    if (resolution.area.y !== 0) info.yMm = resolution.area.y;
    return info;
  }

  /**
   * 只读取模板页 Area；并发调用共享一次加载，结果不缓存。
   *
   * @param loc 模板 Content.xml 包内路径。
   * @param signal 取消信号。
   * @returns 模板页 Area；读取失败且非致命时为 undefined。
   */
  private async loadTemplateArea(loc: string, signal?: AbortSignal): Promise<Box | undefined> {
    const pending = this.templateAreaPending.get(loc);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<Box | undefined>(this.options.closeSignal, (loadSignal) =>
      this.options.entries
        .read(loc, this.documentWarningHandler, loadSignal)
        .then((bytes) => decodePageAreaXml(bytes, '').area)
        .catch((error: unknown) => {
          const fatal = fatalReadError(error, this.options.isClosed(), loadSignal);
          if (fatal) throw fatal;
          return undefined;
        })
        .finally(() => {
          if (this.templateAreaPending.get(loc) === load) this.templateAreaPending.delete(loc);
        }),
    );
    this.templateAreaPending.set(loc, load);
    return load.wait(signal);
  }

  /**
   * 解析模板引用的内容文件路径。
   *
   * @param ref 模板引用。
   * @returns 模板 Content.xml 的包内路径；无法解析时为 undefined。
   */
  private templateContentLoc(ref: TemplateRef): string | undefined {
    if (ref.loc) return ref.loc;
    const baseLoc = this.options.document.templatePages[ref.id]?.baseLoc;
    if (!baseLoc) return undefined;
    const normalized = baseLoc.replace(/\/+$/, '');
    if (/\.xml$/i.test(normalized)) return normalized;
    let candidate = 'Content.xml';
    if (normalized) candidate = `${normalized}/Content.xml`;
    if (this.options.entries.has(normalized) && !this.options.entries.has(candidate)) {
      return normalized;
    }
    return candidate;
  }

  /**
   * 用文档模板表补齐模板引用路径。
   *
   * @param ref 页面模型中的模板引用。
   * @returns 带 `loc` 的新引用（找不到时保持原样）。
   */
  private withTemplateLoc(ref: TemplateRef): TemplateRef {
    if (ref.loc) return ref;
    const loc = this.templateContentLoc(ref);
    if (!loc) return ref;
    return { ...ref, loc };
  }

  /**
   * 解码模板页 Content.xml；并发调用共享一次加载，结果不缓存。
   *
   * @param ref 模板引用。
   * @param signal 取消信号；透传给容器读取。
   * @returns 模板页模型。
   * @throws OFDError 模板文件缺失/路径无法解析。
   */
  async loadTemplatePageModel(ref: TemplateRef, signal?: AbortSignal): Promise<PageModel> {
    const loc = this.templateContentLoc(ref);
    if (!loc) {
      return Promise.reject(new OFDError('OFD_ENTRY_NOT_FOUND', `模板页 ${ref.id} 缺少 BaseLoc`));
    }
    const pending = this.templatePending.get(loc);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<PageModel>(this.options.closeSignal, (loadSignal) =>
      (async (): Promise<PageModel> => {
        const root = await this.options.xml.read(loc, this.documentWarningHandler, loadSignal);
        const model = decodePageContent(
          root,
          ref.id,
          loc,
          this.decodeOptions(this.documentWarningHandler),
        );
        return {
          ...model,
          templates: model.templates.map((template) => this.withTemplateLoc(template)),
        };
      })()
        .catch((error: unknown) => {
          throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `模板页 ${ref.id} 解析失败`);
        })
        .finally(() => {
          if (this.templatePending.get(loc) === load) this.templatePending.delete(loc);
        }),
    );
    this.templatePending.set(loc, load);
    return load.wait(signal);
  }

  /**
   * 读取并解码一个资源 XML；并发调用共享一次加载，结果不缓存。
   *
   * @param path 资源 XML 包内路径。
   * @param onWarning warning 回调。
   * @param signal 取消信号。
   * @returns 资源索引。
   */
  private async loadResourceIndex(
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<ResourceIndex> {
    const pending = this.resourceIndexPending.get(path);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<ResourceIndex>(this.options.closeSignal, (loadSignal) =>
      (async (): Promise<ResourceIndex> => {
        const root = await this.options.xml.read(path, onWarning, loadSignal);
        const set = decodePageResources(root, path, this.decodeOptions(onWarning));
        return resourceSetToIndex(set);
      })()
        .catch((error: unknown) => {
          throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `资源文件 ${path} 解析失败`);
        })
        .finally(() => {
          if (this.resourceIndexPending.get(path) === load) this.resourceIndexPending.delete(path);
        }),
    );
    this.resourceIndexPending.set(path, load);
    return load.wait(signal);
  }

  /**
   * 加载页面注释（PageAnnot）；并发调用共享一次加载，结果不缓存。
   *
   * @param page 页面模型。
   * @param signal 取消信号；透传给容器读取。
   * @returns 注释数组；无注释时为空。
   */
  async loadAnnotations(page: PageModel, signal?: AbortSignal): Promise<readonly Annotation[]> {
    const path = page.annotationFile;
    if (!path) return [];
    const pending = this.annotationPending.get(path);
    if (pending) return pending.wait(signal);

    const pageIds = this.options.document.pages.map((ref) => ref.id);
    const load = new SharedLoad<readonly Annotation[]>(this.options.closeSignal, (loadSignal) =>
      (async (): Promise<readonly Annotation[]> => {
        const root = await this.options.xml.read(path, this.documentWarningHandler, loadSignal);
        return decodeAnnotations(
          root,
          pageIds,
          this.decodeOptions(this.documentWarningHandler),
        );
      })()
        .catch((error: unknown) => {
          throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `注释文件 ${path} 解析失败`);
        })
        .finally(() => {
          if (this.annotationPending.get(path) === load) this.annotationPending.delete(path);
        }),
    );
    this.annotationPending.set(path, load);
    return load.wait(signal);
  }

  /**
   * 清空进行中的加载（关闭时调用）。
   *
   * 关闭信号已中止底层读取；这里中止仍有等待方的共享加载并清空去重表。
   */
  clear(): void {
    abortPending(this.pagePending);
    abortPending(this.pageInfoPending);
    abortPending(this.templateAreaPending);
    abortPending(this.templatePending);
    abortPending(this.resourceIndexPending);
    abortPending(this.annotationPending);
    this.pagePending.clear();
    this.pageInfoPending.clear();
    this.templateAreaPending.clear();
    this.templatePending.clear();
    this.resourceIndexPending.clear();
    this.annotationPending.clear();
  }

  /**
   * 构造模型解码选项（颜色空间来自文档级资源索引）。
   *
   * @param onWarning warning 回调。
   * @returns 页面模型解码选项。
   */
  private decodeOptions(onWarning: (warning: OFDWarning) => void): {
    onWarning: (warning: OFDWarning) => void;
    colorSpaces: ReadonlyMap<ResourceId, ColorSpaceDef>;
    defaultColorSpaceId?: ResourceId;
  } {
    const options: {
      onWarning: (warning: OFDWarning) => void;
      colorSpaces: ReadonlyMap<ResourceId, ColorSpaceDef>;
      defaultColorSpaceId?: ResourceId;
    } = {
      onWarning,
      colorSpaces: this.options.documentResources.colorSpaces,
    };
    if (this.options.documentResources.defaultColorSpace) {
      options.defaultColorSpaceId = this.options.documentResources.defaultColorSpace;
    }
    return options;
  }

  /**
   * 构造动作解码上下文。
   *
   * @param onWarning warning 回调。
   * @returns 动作解码上下文。
   */
  private actionDecodeContext(
    onWarning: (warning: OFDWarning) => void,
  ): ActionDecodeContext {
    return {
      pageIndex: this.pageIdIndex,
      onWarning,
      maxActionsPerNode: this.options.limits.maxActionsPerNode,
      hasResource: (resourceId: ResourceId) =>
        this.options.documentResources.images.has(resourceId) ||
        this.options.documentResources.media.has(resourceId),
    };
  }
}

/** 把页内嵌套路径编码为稳定的字符串键。 */
function pathKey(path: readonly number[]): string {
  return path.join('.');
}

/** 取错误信息文本。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 中止仍在进行中的共享加载。
 *
 * @param pending 并发去重表。
 */
function abortPending<K, T>(pending: Map<K, SharedLoad<T>>): void {
  for (const load of pending.values()) load.controller.abort();
}
