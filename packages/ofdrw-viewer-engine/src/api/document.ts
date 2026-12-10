/**
 * OFD 文档公共入口（对应设计方案 15.1 / 16）。
 *
 * 打开阶段只读 OFD.xml / Document.xml / 页树 / 文档资源索引与注释索引，不加载页面
 * 内容或字体/图片二进制；`getPage` 按需解码页面模型与页级资源；`render` 通过
 * `preparePage`（异步 I/O）与 `drawPage`（同步绘制）完成渲染。
 *
 * 缓存与生命周期：
 * - XML 读取与解析由 `XmlStore` 管理；字体字节按 `CacheOptions` 预算 LRU；
 * - 页面数据（页模型、页尺寸、模板页、资源索引、注释）由 `PageLoader` 生产，
 *   并发调用共享一次加载；结果缓存由本文档写入 `PageStore`；
 * - 页面资源（模型、图片、prepare bundle、文本 mm）
 *   由 `PageStore` 统一管理：按页归属、按页释放，图片预算只做软上限，
 *   不淘汰当前页/相邻页正在使用的图片；
 * - 同一 Canvas 串行、活动任务追踪与关闭取消由 `RenderScheduler` 管理；
 * - 同 key 的加载用 `SharedLoad` 去重，避免并发重复解析；
 * - 同一 Canvas 的渲染通过 Promise 链串行，不同 Canvas 互不阻塞；
 * - 所有包内内容都经 `VirtualContainer` 读取（默认 ZIP 容器或宿主注入的明文容器）；
 * - `close()` 幂等：先中止渲染/读取并等待，再关闭自有容器，最后释放渲染器、
 *   字体与图片句柄；宿主借用的容器不由 engine 关闭。
 */

import type { FontInput, FontProvider } from '../platform/font-provider';
import type { FontAliasTable } from '../font/aliases';
import type { ImageDecoderPlugin } from '../platform/image-decoder';
import type { VirtualContainer } from '../platform/virtual-container';
import type { DecodedImage, ImageDecodeTarget, Viewport } from '../common/types';
import type {
  ActionEvent,
  ActionInfo,
  ActionOwner,
  DocumentModel,
  DocInfo,
  ImageResource,
  MediaResource,
  PageModel,
  ResourceId,
  SealImage,
  TemplateRef,
} from '../model/types';
import type { DocumentResourceIndex, PageResourceScope } from '../resource/types';
import type { Canvas2DLike, CanvasRenderingContext2DLike, Renderer } from '../renderer/types';
import type { OFDWarning, WarningCollector } from '../warnings';
import type {
  CacheOptions,
  EncodeImage,
  OFDOpenFromContainerOptions,
  OFDOpenOptions,
  PageRenderParameters,
  ResourceLimits,
} from './types';
import type { OFDPage } from './page';
import type { PageEventContext, PageRenderOperation } from './page';
import type {
  OFDAbortCause,
  OFDAddEventListenerOptions,
  OFDEventHandler,
  OFDEventName,
} from './events';
import type {
  AttachmentInfo,
  AttachmentOperationOptions,
  AttachmentSink,
  BookmarkItem,
  CommonDataSummary,
  DocumentFontResource,
  DocumentFontResourcesOptions,
  DocumentMetadata,
  DocumentPageArea,
  DocumentPermissions,
  MediaResourceQueryOptions,
  OFDDocumentApi,
  OutlineNode,
  PageInfo,
  PageInfoOptions,
  ObjectActionTarget,
  OfdPackageInfo,
  PagePrepareOptions,
  SignatureEntryInfo,
  SignedValueFile,
  TextContent,
  TextContentOptions,
} from './ui-types';
import type { OfdRootInfo } from '../model/decode';
import type { PageAreaCandidate } from '../model/page-area';
import type { PageAreaInfo } from '../model/page-info';

import { DEFAULT_CACHE_OPTIONS, DEFAULT_RESOURCE_LIMITS } from './types';
import { OFDPage as OFDPageClass } from './page';
import { OFDEventBus as OFDEventBusClass, OFDInternalEventDispatcher } from './events';
import { combineAbortSignals, createAbortError, throwIfAborted, wrapError } from './render-task';
import { SharedLoad, waitForAbort } from './shared-load';
import { PageStore } from './page-store';
import { PageLoader } from './page-loader';
import { TextBuilder, textCacheKey } from './text-builder';
import type { TextBuildConfig } from './text-builder';
import { AttachmentService } from './attachment-service';
import { MediaService } from './media-service';
import { SignatureService, VectorSealError } from './signature-service';
import { ActionService } from './action-service';
import { ExportService } from './export-service';
import { FontService } from './font-service';
import type { FontServiceOptions } from './font-service';
import type { ExportServiceOptions } from './export-service';
import { ImageLoader, closeDecodedImage, imageKeyOf } from './image-loader';
import type { ImageCacheKey, PageEntry, ReadEntryPort } from './ports';
import { RenderScheduler } from './render-scheduler';
import { XmlStore } from './xml-store';
import { DEFAULT_DPI } from './viewport';
import { openZipVirtualContainer } from './container';
import {
  createWarningCollector,
  createDocumentWarningHandler,
  createPageWarningHandler,
} from './warnings';
import { isOFDError, OFDError, toOFDError } from '../errors';
import { dirnameOf } from '../container/path';
import { normalizeResourceId } from '../model/ids';
import { parseXml } from '../xml/parser';
import type { XmlNode } from '../xml/types';
import {
  decodeAnnotationsIndex,
  decodeDocument,
  decodeOfdRoot,
  decodePageResources,
} from '../model/decode';
import { decodeActions } from '../model/action-decode';
import type { ActionGeometryEntry } from './geometry';
import { buildPageIndex } from '../model/navigation';
import { signatureIndexCandidates } from '../model/signature';
import {
  buildDocumentResourceIndex,
  ResourceStore,
} from '../resource/store';
import type { ResourceDefinitionSet } from '../model/types';
import { FontLibrary } from '../font/provider';
import { H5Canvas2DRenderer, H5CanvasFactory } from '../renderer/canvas2d';
import { preparePage } from '../render/prepare';
import type {
  PreparedPageBundle,
  PreparePageLoader,
  SignatureStampSource,
} from '../render/prepare';
import { drawPage } from '../render/page';
import { toTextPagePx } from '../render/text-content';
import { resolveContentFilter } from '../render/content-filter';
import type { PageContentFilter } from '../render/content-filter';

/** Canvas 尺寸比较容差，避免浮点 viewport 与整数 canvas 的舍入误差。 */
const CANVAS_SIZE_EPSILON = 1e-6;

/** 矢量 OFD 印章离屏渲染的目标 DPI；上限由 maxImagePixels/maxCanvasPixels 收敛。 */
const VECTOR_SEAL_DPI = 300;

/** 文本内容默认文本项上限。 */
const DEFAULT_TEXT_MAX_ITEMS = 20_000;

/** 文本内容默认字符上限。 */
const DEFAULT_TEXT_MAX_CHARS = 500_000;




/** XML 缓存条目；同时记录估算字节数用于预算淘汰。 */
interface XmlCacheEntry {
  /** 解析后的 XML 树。 */
  node: XmlNode;
  /** 估算内存，byte（UTF-16 文本约 2× 原始字节）。 */
  bytes: number;
}

/** `OFDDocument` 构造输入（仅内部使用）。 */
interface DocumentInit {
  /** 文档内容容器；所有包内读取统一经此接口。 */
  container: VirtualContainer;
  /** 容器是否由 engine 拥有；借用容器在 close 时只清引用。 */
  ownsContainer: boolean;
  document: DocumentModel;
  /** 打开时解析的文档属性缓存；close 后不可再取。 */
  metadata: DocumentMetadata;
  /** 打开时解析的权限声明缓存；close 后不可再取。 */
  permissions: DocumentPermissions;
  limits: ResourceLimits;
  cacheOptions: CacheOptions;
  warnings: WarningCollector;
  renderer: Renderer;
  imageDecoders: readonly ImageDecoderPlugin[];
  strictImageCtm: boolean;
  layerOrder: 'document' | 'type';
  documentResources: DocumentResourceIndex;
  fontLibrary: FontLibrary;
  /** Signs/Signatures.xml 包内路径；文档无签章索引时缺省。 */
  signatureIndexPath?: string;
  /** Document 声明但读取失败的 Annotations 索引路径；用于页级 warning。 */
  annotationsIndexError?: string;
  /** 宿主临时画布工厂；供矢量 OFD 章与内部 H5 渲染器复用。 */
  createCanvas?: (width: number, height: number) => Canvas2DLike;
  /** 文档级导出画布工厂；仅来自 `OFDOpenOptions.createCanvas`。 */
  exportCanvas?: (width: number, height: number) => Canvas2DLike;
  /** 页面图片编码钩子；仅来自 `OFDOpenOptions.encodeImage`。 */
  encodeImage?: EncodeImage;
  /** 宿主字体提供者；矢量章独立打开内嵌 OFD 时继承。 */
  fontProvider?: FontProvider;
  /** 宿主导入的默认字体；矢量章独立打开内嵌 OFD 时继承。 */
  defaultFonts?: readonly FontInput[];
  /** 宿主补充字体；矢量章独立打开内嵌 OFD 时继承。 */
  supplementaryFonts?: readonly FontInput[];
  /** 宿主扩展字体别名组；矢量章独立打开内嵌 OFD 时继承。 */
  aliases?: FontAliasTable;
  /** 本文档使用的事件总线：注入时与宿主对象相同，否则由 engine 创建。 */
  eventBus: OFDEventBusClass;
  /** 内部事件派发器；与打开阶段共享同一操作号计数。 */
  dispatcher: OFDInternalEventDispatcher;
}

/**
 * 读取并解析一个 XML 条目。
 *
 * @param container 文档容器。
 * @param path 包内路径。
 * @param maxBytes XML 大小上限，byte。
 * @param onWarning CRC/大小不一致等 warning 回调。
 * @param signal 打开取消信号；透传给容器读取。
 * @returns 解析后的 XML 根节点。
 */
async function readXmlEntry(
  container: VirtualContainer,
  path: string,
  maxBytes: number,
  onWarning: (warning: OFDWarning) => void,
  signal?: AbortSignal,
): Promise<XmlNode> {
  const bytes = await container.read(path, {
    maxBytes,
    onWarning,
    ...(signal ? { signal } : {}),
  });
  return parseXml(bytes);
}

/**
 * 读取打开阶段必需的 XML；条目缺失映射为 `OFD_INVALID_PACKAGE`。
 *
 * 容器已关闭等错误保持原错误码（`OFD_CLOSED`/`OFD_LIMIT_EXCEEDED` 等）。
 *
 * @param container 文档容器。
 * @param path 包内路径。
 * @param maxBytes XML 大小上限，byte。
 * @param onWarning warning 回调。
 * @param signal 打开取消信号；透传给容器读取。
 * @returns 解析后的 XML 根节点。
 * @throws OFDError 条目缺失/容器已关闭/超限/XML 非法时。
 */
async function readRequiredXmlEntry(
  container: VirtualContainer,
  path: string,
  maxBytes: number,
  onWarning: (warning: OFDWarning) => void,
  signal?: AbortSignal,
): Promise<XmlNode> {
  try {
    return await readXmlEntry(container, path, maxBytes, onWarning, signal);
  } catch (error) {
    if (isOFDError(error) && error.code === 'OFD_ENTRY_NOT_FOUND') {
      throw new OFDError('OFD_INVALID_PACKAGE', `OFD 包缺少必需条目：${path}`, { cause: error });
    }
    throw error;
  }
}

/**
 * 已打开的 OFD 文档。
 *
 * 生命周期：`OFDDocument.open()` → `getPage()` → `close()`；`close()` 可重复调用，
 * 关闭后 `getPage`/`render` 以 `OFD_CLOSED` 拒绝。
 */
export class OFDDocument {
  /** 页数，打开后立即固定。 */
  readonly pageCount: number;
  /**
   * 本文档使用的事件总线。
   *
   * `open()` 注入 `eventBus` 时与注入对象相同；省略时由 engine 创建。
   * `document:close:end` 之后不再派发任何事件。
   */
  readonly events: OFDEventBusClass;

  /** 事件派发器；与打开阶段共享操作号计数。 */
  private readonly dispatcher: OFDInternalEventDispatcher;
  /** 已返回给宿主的页面句柄；关闭时清理页面过滤监听器。 */
  private readonly pageHandles = new Set<OFDPage>();

  private container: VirtualContainer | undefined;
  /** 容器是否由 engine 拥有；借用容器在 close 时只清引用。 */
  private readonly ownsContainer: boolean;
  private readonly document: DocumentModel;
  private readonly metadata: DocumentMetadata;
  private readonly permissions: DocumentPermissions;
  private readonly limits: ResourceLimits;
  private readonly warnings: WarningCollector;
  private readonly renderer: Renderer;
  private readonly imageDecoders: readonly ImageDecoderPlugin[];
  private readonly strictImageCtm: boolean;
  private readonly layerOrder: 'document' | 'type';
  private readonly resourceStore: ResourceStore;
  private readonly documentResources: DocumentResourceIndex;
  /** 字体领域服务：清单、内嵌字体加载与字体面解析。 */
  private readonly fontService: FontService;
  private readonly documentWarningHandler: (warning: OFDWarning) => void;
  /** Signs/Signatures.xml 包内路径；无签章索引时 undefined，loader 不注册签章方法。 */
  private readonly signatureIndexPath: string | undefined;
  /** Document 声明但读取失败的 Annotations 索引路径；无失败时为 undefined。 */
  private readonly annotationsIndexError: string | undefined;
  /** 宿主临时画布工厂；未注入时矢量章使用浏览器默认工厂。 */
  private readonly createCanvas: ((width: number, height: number) => Canvas2DLike) | undefined;
  /** 导出领域服务：整页图片导出与编码。 */
  private readonly exportService: ExportService;
  /** 宿主字体提供者；供矢量章嵌套文档继承。 */
  private readonly fontProvider: FontProvider | undefined;
  /** 宿主导入的默认字体；供矢量章嵌套文档继承。 */
  private readonly defaultFonts: readonly FontInput[] | undefined;
  /** 宿主补充字体；供矢量章嵌套文档继承。 */
  private readonly supplementaryFonts: readonly FontInput[] | undefined;
  /** 宿主扩展字体别名组；供矢量章嵌套文档继承。 */
  private readonly fontAliases: FontAliasTable | undefined;
  /** 是否允许加载签章；矢量章嵌套文档关闭，避免递归。 */
  private signatureLoading = true;

  /** XML 读取与解析缓存。 */
  private readonly xml: XmlStore;
  /** 页面资源：模型、图片、prepare bundle、模板/资源索引/注释。 */
  private readonly pages: PageStore;
  /** 页面数据加载：页模型、页尺寸、模板页、资源索引与注释。 */
  private readonly pageLoader: PageLoader;
  /** 图片解码：按显示尺寸读取/解码并给出缓存键。 */
  private readonly imageLoader: ImageLoader;
  /** 并发图片解码去重（键：页索引 + 图片缓存键）。 */
  private readonly imagePending = new Map<string, SharedLoad<DecodedImage>>();
  /** 文本数据构建：mm 布局收集与并发共享。 */
  private readonly textBuilder: TextBuilder;
  /** prepare 并发去重。 */
  private readonly preparePending = new Map<number, Promise<PreparedPageBundle>>();
  /** 签章领域服务：索引、SignedValue 与位图 Seal。 */
  private readonly signatureService: SignatureService;
  /** 动作领域服务：动作/几何查询。 */
  private readonly actionService: ActionService;
  /** 矢量章（OFD/zip Seal）解码缓存；按 SealImage.cacheKey（缺省实例）去重。 */
  private readonly vectorSealPromises = new Map<string | SealImage, Promise<DecodedImage>>();
  /** 本文档解码出的矢量章图片，关闭时释放画布。 */
  private readonly vectorSealImages = new Set<DecodedImage>();
  /** 附件领域服务：索引、元信息与内容读取。 */
  private readonly attachmentService: AttachmentService;
  /** 音视频领域服务：索引查询、页作用域解析与内容读取。 */
  private readonly mediaService: MediaService;

  /** 页 ID → 页索引映射；动作 `Goto/Dest@PageID` 解析使用。 */
  private readonly pageIdIndex: ReadonlyMap<ResourceId, number>;

  /** 渲染调度：同一 Canvas 串行与活动任务追踪。 */
  private readonly scheduler = new RenderScheduler();
  /** 文档级取消器；close 时中止，供所有渲染合并。 */
  private readonly closeController = new AbortController();

  private closed = false;

  /**
   * @param init 已完成的打开结果与运行时依赖。
   */
  private constructor(init: DocumentInit) {
    this.container = init.container;
    this.ownsContainer = init.ownsContainer;
    this.events = init.eventBus;
    this.dispatcher = init.dispatcher;
    this.document = init.document;
    this.metadata = init.metadata;
    this.permissions = init.permissions;
    this.limits = init.limits;
    this.warnings = init.warnings;
    this.renderer = init.renderer;
    this.imageDecoders = init.imageDecoders;
    this.strictImageCtm = init.strictImageCtm;
    this.layerOrder = init.layerOrder;
    this.documentResources = init.documentResources;
    this.resourceStore = new ResourceStore(init.documentResources);
    this.documentWarningHandler = createDocumentWarningHandler(init.warnings);
    this.signatureIndexPath = init.signatureIndexPath;
    this.annotationsIndexError = init.annotationsIndexError;
    this.createCanvas = init.createCanvas;
    this.fontProvider = init.fontProvider;
    this.defaultFonts = init.defaultFonts;
    this.supplementaryFonts = init.supplementaryFonts;
    this.fontAliases = init.aliases;
    this.pageCount = init.document.pageCount;
    this.pageIdIndex = buildPageIndex(init.document.pages.map((page) => page.id));
    this.xml = new XmlStore({
      read: (path, onWarning, signal) =>
        this.containerOrThrow().read(path, {
          maxBytes: init.limits.maxXmlBytes,
          onWarning,
          signal,
        }),
      closeSignal: this.closeController.signal,
      maxBytes: init.cacheOptions.xmlBytes,
    });
    const entries: ReadEntryPort = {
      read: (path, onWarning, signal) =>
        this.containerOrThrow().read(path, {
          maxBytes: init.limits.maxEntryBytes,
          onWarning,
          signal,
        }),
      has: (path) => this.containerOrThrow().has(path),
      stat: (path) => this.containerOrThrow().stat(path),
      readUpTo: (path, maxBytes, onWarning, signal) =>
        this.containerOrThrow().read(path, { maxBytes, onWarning, signal }),
    };
    this.imageLoader = new ImageLoader({
      entries,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      decoders: init.imageDecoders,
      ...(init.createCanvas ? { createCanvas: init.createCanvas } : {}),
    });
    this.pages = new PageStore({
      pageWindow: init.cacheOptions.pageWindow,
      imageBytes: init.cacheOptions.imageBytes,
    });
    this.textBuilder = new TextBuilder({
      entryProvider: { getEntry: (pageIndex, signal) => this.getPageEntry(pageIndex, signal) },
      warnings: init.warnings,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      getBundle: (pageIndex) => this.pages.getBundle(pageIndex),
      createLoader: (signal, pageIndex) => this.createLoader(signal, pageIndex),
      strictImageCtm: init.strictImageCtm,
      onTrack: (promise) => this.scheduler.track(promise),
    });
    this.pageLoader = new PageLoader({
      document: init.document,
      entries,
      xml: this.xml,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      resourceStore: this.resourceStore,
      documentResources: init.documentResources,
      annotationsIndexError: init.annotationsIndexError,
      onPageActions: (pageIndex, count) => {
        this.dispatcher.emit('action:page:end', { pageIndex, count });
      },
    });
    this.attachmentService = new AttachmentService({
      document: init.document,
      entries,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
    });
    this.mediaService = new MediaService({
      document: init.document,
      entries,
      entryProvider: {
        getEntry: (pageIndex, signal) => this.getPageEntry(pageIndex, signal),
      },
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      media: init.documentResources.media,
      onIndex: (count) => {
        this.dispatcher.emit('media:index:end', { count });
      },
    });
    this.signatureService = new SignatureService({
      document: init.document,
      entries,
      xml: this.xml,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      signatureIndexPath: init.signatureIndexPath,
      decodeSealImage: (bytes, format) => this.imageLoader.decodeBytes(bytes, format),
    });
    this.actionService = new ActionService({
      document: init.document,
      entryProvider: {
        getEntry: (pageIndex, signal) => this.getPageEntry(pageIndex, signal),
      },
      pageIdIndex: this.pageIdIndex,
    });
    const exportOptions: ExportServiceOptions = {
      document: init.document,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      onTrack: (promise) => this.scheduler.track(promise),
      addController: (controller) => this.scheduler.addController(controller),
      removeController: (controller) => this.scheduler.removeController(controller),
      render: (pageIndex, params, signal) => this.renderPage(pageIndex, params, signal),
    };
    if (init.exportCanvas) exportOptions.createCanvas = init.exportCanvas;
    if (init.encodeImage) exportOptions.encodeImage = init.encodeImage;
    this.exportService = new ExportService(exportOptions);
    const fontOptions: FontServiceOptions = {
      documentResources: init.documentResources,
      entries,
      warnings: init.warnings,
      limits: init.limits,
      closeSignal: this.closeController.signal,
      isClosed: () => this.closed,
      library: init.fontLibrary,
      cacheBytes: init.cacheOptions.fontBytes,
    };
    this.fontService = new FontService(fontOptions);
  }

  /**
   * 打开 OFD 文档。
   *
   * 来源/容器规则：
   * - 未注入容器时 `source` 必填，engine 创建并拥有默认 ZIP 容器；
   * - `container` 为宿主借用，engine 只读取、不关闭；
   * - `containerFactory` 由 engine 调用并拥有返回的容器，需要 `source`；
   * - 容器取出的内容按明文处理，`encrypted=true` 时提示使用 crypto 解密。
   *
   * 重载保持「无容器时 source 必填」的既有调用类型：默认 ZIP 与容器工厂走
   * `OFDOpenOptions`，纯容器打开走 `OFDOpenFromContainerOptions`。
   *
   * 事件语义：
   * - 入口参数校验失败（缺少来源、container/containerFactory 互斥）不进入
   *   操作生命周期，不派发任何事件；
   * - `document:open:start` 在容器打开前同步派发，`document:open:end` 在
   *   Promise resolve 前派发；
   * - 打开失败派发 `document:open:error`，`signal` 取消派发
   *   `document:open:abort(cause='caller')`。
   *
   * @param options 来源/容器、资源限制、字体/图片插件、渲染器与 warning 回调。
   * @returns 文档实例。
   * @throws OFDError 包结构/XML/资源限制/加密文档/取消错误。
   */
  static open(options: OFDOpenOptions): Promise<OFDDocument>;
  static open(options: OFDOpenFromContainerOptions): Promise<OFDDocument>;
  static async open(
    options: OFDOpenOptions | OFDOpenFromContainerOptions,
  ): Promise<OFDDocument> {
    // 入口校验失败不进入操作生命周期：不派发 start，也不派发终止事件。
    if (!options) {
      throw new OFDError('OFD_INVALID_PACKAGE', 'OFDDocument.open 缺少 source 或 container');
    }
    const providedContainer = options.container;
    const providedFactory =
      'containerFactory' in options ? options.containerFactory : undefined;
    if (providedContainer !== undefined && providedFactory !== undefined) {
      throw new OFDError(
        'OFD_INVALID_PACKAGE',
        'OFDOpenOptions.container 与 containerFactory 不能同时提供',
      );
    }
    if (!providedContainer && !providedFactory && !options.source) {
      throw new OFDError(
        'OFD_INVALID_PACKAGE',
        'OFDDocument.open 缺少 source（或注入 container/containerFactory）',
      );
    }

    const eventBus = options.eventBus ?? new OFDEventBusClass();
    const dispatcher = new OFDInternalEventDispatcher(eventBus);
    const operationId = dispatcher.allocateOperationId();
    const startedAt = Date.now();
    const signal = options.signal;
    const viaContainer = providedContainer !== undefined || providedFactory !== undefined;

    // start 必须在任何异步打开动作之前同步派发，宿主据此启动全屏 loading。
    dispatcher.emit('document:open:start', {
      operationId,
      sourceKind: options.source?.kind ?? 'custom',
      documentIndex: options.documentIndex ?? 0,
      viaContainer,
    });

    const limits: ResourceLimits = { ...DEFAULT_RESOURCE_LIMITS, ...(options.limits ?? {}) };
    const cacheOptions: CacheOptions = {
      ...DEFAULT_CACHE_OPTIONS,
      ...(options.cache ?? {}),
      pageWindow: resolvePageWindow(options.cache),
    };
    const warnings = createWarningCollector(options.onWarning);
    const onWarning = createDocumentWarningHandler(warnings);
    let openedContainer: VirtualContainer | undefined;
    let ownsContainer = false;

    try {
      // ---- 容器获取 ----
      // 不把 signal 直接交给外部容器工厂；先等待结果，再在 catch 中统一清理，
      // 避免取消后迟到的容器泄漏。waitForAbort 保证即使底层 I/O 不响应 signal，
      // open() 也会及时以取消结束。
      const acquisition = (async (): Promise<{
        container: VirtualContainer;
        owned: boolean;
      }> => {
        if (providedContainer) {
          // 宿主借用：engine 不打开 source，也不负责关闭容器。
          return { container: providedContainer, owned: false };
        }
        if (providedFactory) {
          if (!options.source) {
            throw new OFDError('OFD_INVALID_PACKAGE', 'OFDOpenOptions.containerFactory 需要提供 source');
          }
          return { container: await providedFactory(options.source), owned: true };
        }
        if (!options.source) {
          throw new OFDError(
            'OFD_INVALID_PACKAGE',
            'OFDDocument.open 缺少 source（或注入 container/containerFactory）',
          );
        }
        const container = await openZipVirtualContainer(
          options.source,
          options.limits ? { limits: options.limits } : {},
        );
        return { container, owned: true };
      })();

      let acquired: { container: VirtualContainer; owned: boolean };
      try {
        acquired = await waitForAbort(acquisition, signal);
      } catch (error) {
        if (signal?.aborted) {
          // 取消后底层获取可能稍后成功；engine 负责关闭该自有容器。
          void acquisition.then(
            async (late) => {
              if (!late.owned) return;
              try {
                await late.container.close();
              } catch {
                // 迟到的容器关闭失败不影响取消结论。
              }
            },
            () => undefined,
          );
          throw createAbortError(signal.reason);
        }
        throw error;
      }
      openedContainer = acquired.container;
      ownsContainer = acquired.owned;
      const container: VirtualContainer = openedContainer;
      if (container.encrypted) {
        throw new OFDError(
          'OFD_ENCRYPTED',
          '文档已加密，请先使用 @ofdrw/ofdrw-viewer-crypto 解密并以明文容器打开',
        );
      }

      // ---- 解析与构造 ----
      // 单独包装为 promise，用 waitForAbort 保证取消及时生效；底层容器读取同时
      // 透传 signal，正常情况下会尽快自行终止。
      const build = async (): Promise<DocumentInit> => {
        let annotationsIndexError: string | undefined;

        // 1) OFD.xml → DocRoot（支持多文档包）。
        const ofdRoot = await readRequiredXmlEntry(
          container,
          'OFD.xml',
          limits.maxXmlBytes,
          onWarning,
          signal,
        );
        throwIfAborted(signal);
        const rootInfo = decodeOfdRoot(ofdRoot, { onWarning });
        const documentIndex = options.documentIndex ?? 0;
        let docRoot: string;
        if (!Number.isInteger(documentIndex) || documentIndex < 0) {
          throw new OFDError('OFD_INVALID_PACKAGE', `documentIndex 非法：${documentIndex}`);
        }
        if (rootInfo.docRoots.length > 0) {
          if (documentIndex >= rootInfo.docRoots.length) {
            throw new OFDError(
              'OFD_INVALID_PACKAGE',
              `documentIndex ${documentIndex} 超出文档数量 ${rootInfo.docRoots.length}`,
            );
          }
          docRoot = rootInfo.docRoots[documentIndex] as string;
        } else if (documentIndex === 0 && container.has('Document.xml')) {
          // 少数简化包把 DocRoot 留空；Document.xml 位于包根。
          docRoot = '';
        } else {
          throw new OFDError('OFD_INVALID_PACKAGE', 'OFD.xml 缺少有效 DocRoot');
        }

        // 2) Document.xml → 页树与 CommonData。
        // 标准 OFD.xml 的 DocRoot 是 Document.xml 文件路径；兼容写成目录的实现/简化包。
        const normalizedRoot = docRoot.replace(/\\/g, '/').replace(/\/+$/, '');
        const documentPath = normalizedRoot === ''
          ? 'Document.xml'
          : /\.xml$/i.test(normalizedRoot)
            ? normalizedRoot
            : `${normalizedRoot}/Document.xml`;
        const documentNode = await readRequiredXmlEntry(
          container,
          documentPath,
          limits.maxXmlBytes,
          onWarning,
          signal,
        );
        throwIfAborted(signal);
        let document = decodeDocument(documentNode, documentPath, { onWarning });

        // 3) 文档级注释索引（DocumentModel.pageAnnotIndex）。
        if (document.annotationsFile) {
          try {
            const annotationsIndexNode = await readXmlEntry(
              container,
              document.annotationsFile,
              limits.maxXmlBytes,
              onWarning,
              signal,
            );
            const index = decodeAnnotationsIndex(
              annotationsIndexNode,
              dirnameOf(document.annotationsFile),
              { onWarning },
            );
            document = { ...document, pageAnnotIndex: index.pageAnnotIndex };
          } catch (error) {
            // 取消/关闭不得被 warning 回退吞掉。
            const fatal = fatalReadError(error, false, signal);
            if (fatal) throw fatal;
            annotationsIndexError = document.annotationsFile;
            onWarning({
              code: 'W_ANNOT_EMPTY',
              message: `注释索引 ${document.annotationsFile} 解析失败：${errorMessage(error)}`,
            });
          }
        }
        throwIfAborted(signal);

        // 4) 文档级资源索引（PublicRes + DocumentRes）。
        const publicRes = document.commonData?.publicRes ?? [];
        const documentRes = document.commonData?.documentRes ?? [];
        const sets: ResourceDefinitionSet[] = [];
        for (const path of [...publicRes, ...documentRes]) {
          try {
            const rootNode = await readXmlEntry(
              container,
              path,
              limits.maxXmlBytes,
              onWarning,
              signal,
            );
            sets.push(decodePageResources(rootNode, path, { onWarning }));
          } catch (error) {
            const fatal = fatalReadError(error, false, signal);
            if (fatal) throw fatal;
            onWarning({
              code: 'W_BAD_NUMBER',
              message: `资源文件 ${path} 解析失败：${errorMessage(error)}`,
            });
            sets.push(emptyResourceSet());
          }
          throwIfAborted(signal);
        }
        const documentResources = buildDocumentResourceIndex({
          publicRes,
          documentRes,
          sets,
          ...(document.commonData?.defaultColorSpaceId
            ? { defaultColorSpace: document.commonData.defaultColorSpaceId }
            : {}),
          onWarning,
        });

        // 5) 字体库：内嵌字体按需注册，provider/default/supplementary 由宿主注入。
        const fontLibrary = new FontLibrary({
          ...(options.fontProvider ? { fontProvider: options.fontProvider } : {}),
          ...(options.defaultFonts ? { defaultFonts: options.defaultFonts } : {}),
          ...(options.supplementaryFonts
            ? { supplementaryFonts: options.supplementaryFonts }
            : {}),
          ...(options.aliases ? { aliases: options.aliases } : {}),
          onWarning: (code, message, context) => {
            const warning: OFDWarning = { code, message };
            if (context?.resourceId !== undefined) warning.resourceId = context.resourceId;
            onWarning(warning);
          },
          maxFontBytes: limits.maxFontBytes,
        });

        const renderer: Renderer =
          options.renderer ??
          new H5Canvas2DRenderer(
            options.createCanvas ? { createCanvas: options.createCanvas } : undefined,
          );
        // 兼容旧宿主：显式 H5 渲染器已注入的 createCanvas 继续作为矢量章工厂。
        const createCanvas = options.createCanvas ?? createCanvasFromRenderer(renderer);
        const signaturePath = signatureIndexCandidates(documentPath).find((path) =>
          container.has(path),
        );
        const metadata: DocumentMetadata = {
          version: rootInfo.version,
          pageCount: document.pageCount,
          packageSize: container.packageSize,
          ...metadataFromDocInfo(rootInfo.docInfos[documentIndex]),
          ...(rootInfo.docType ? { docType: rootInfo.docType } : {}),
          ...(document.header ? { documentHeader: document.header } : {}),
          packageInfo: packageInfoOf(rootInfo, documentIndex, docRoot),
          ...commonDataSummaryOf(document),
        };
        throwIfAborted(signal);
        return {
          container,
          ownsContainer,
          eventBus,
          dispatcher,
          document,
          metadata,
          permissions: document.permissions,
          limits,
          cacheOptions,
          warnings,
          renderer,
          imageDecoders: options.imageDecoders ?? [],
          strictImageCtm: options.strictImageCtm ?? true,
          layerOrder: options.layerOrder ?? 'type',
          documentResources,
          fontLibrary,
          ...(signaturePath ? { signatureIndexPath: signaturePath } : {}),
          ...(annotationsIndexError ? { annotationsIndexError } : {}),
          ...(createCanvas ? { createCanvas } : {}),
          ...(options.createCanvas ? { exportCanvas: options.createCanvas } : {}),
          ...(options.encodeImage ? { encodeImage: options.encodeImage } : {}),
          ...(options.fontProvider ? { fontProvider: options.fontProvider } : {}),
          ...(options.defaultFonts ? { defaultFonts: options.defaultFonts } : {}),
          ...(options.supplementaryFonts
            ? { supplementaryFonts: options.supplementaryFonts }
            : {}),
          ...(options.aliases ? { aliases: options.aliases } : {}),
        };
      };

      const init = await waitForAbort(build(), signal);
      const openedDocument = new OFDDocument(init);
      // end 在 open() Promise resolve 前同步派发；此时文档已可用。
      dispatcher.emit('document:open:end', {
        operationId,
        pageCount: init.metadata.pageCount,
        version: init.metadata.version,
        packageSize: init.container.packageSize,
        durationMs: Date.now() - startedAt,
      });
      return openedDocument;
    } catch (error) {
      // 打开失败时只释放 engine 自有的容器；借用容器保持宿主所有权。
      if (openedContainer && ownsContainer) {
        try {
          await openedContainer.close();
        } catch {
          // 容器关闭失败不覆盖打开失败原因。
        }
      }
      const durationMs = Date.now() - startedAt;
      if (signal?.aborted) {
        dispatcher.emit('document:open:abort', {
          operationId,
          cause: 'caller',
          ...(signal.reason !== undefined ? { reason: signal.reason } : {}),
          durationMs,
        });
        throw createAbortError(signal.reason);
      }
      if (isOFDError(error) && error.code === 'OFD_ABORTED') {
        dispatcher.emit('document:open:abort', {
          operationId,
          cause: 'caller',
          ...(error.cause !== undefined ? { reason: error.cause } : {}),
          durationMs,
        });
        throw error;
      }
      const openError = wrapError(error, 'OFD_INVALID_PACKAGE', '打开 OFD 失败');
      dispatcher.emit('document:open:error', {
        operationId,
        error: openError,
        durationMs,
      });
      throw openError;
    }
  }

  /**
   * 订阅文档生命周期事件。
   *
   * @param type 事件名。
   * @param handler 监听器。
   * @returns 退订函数；可重复调用。
   */
  on<K extends OFDEventName>(type: K, handler: OFDEventHandler<K>): () => void {
    return this.events.on(type, handler);
  }

  /**
   * 订阅一次文档生命周期事件。
   *
   * @param type 事件名。
   * @param handler 监听器。
   * @returns 退订函数；可重复调用。
   */
  once<K extends OFDEventName>(type: K, handler: OFDEventHandler<K>): () => void {
    return this.events.once(type, handler);
  }

  /**
   * 退订文档生命周期事件；同一回调的多次注册全部移除。
   *
   * @param type 事件名。
   * @param handler 监听器。
   */
  off<K extends OFDEventName>(type: K, handler: OFDEventHandler<K>): void {
    this.events.off(type, handler);
  }

  /**
   * DOM 风格订阅文档生命周期事件；支持 `once`/`signal`。
   *
   * @param type 事件名。
   * @param handler 监听器。
   * @param options once 与 signal 选项。
   */
  addEventListener<K extends OFDEventName>(
    type: K,
    handler: OFDEventHandler<K>,
    options: OFDAddEventListenerOptions = {},
  ): void {
    this.events.addEventListener(type, handler, options);
  }

  /**
   * DOM 风格退订文档生命周期事件；与 `off` 等价。
   *
   * @param type 事件名。
   * @param handler 监听器。
   */
  removeEventListener<K extends OFDEventName>(type: K, handler: OFDEventHandler<K>): void {
    this.events.removeEventListener(type, handler);
  }

  /**
   * 创建页面事件上下文；页面监听器直接挂到文档总线并按 `pageIndex` 过滤。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @returns 页面事件与同步入口校验运行时。
   */
  private createPageEventContext(pageIndex: number): PageEventContext {
    return {
      events: this.events,
      dispatcher: this.dispatcher,
      validateRender: (params) => {
        this.assertOpen();
        this.validateRenderParams(pageIndex, params);
      },
    };
  }

  /**
   * 根据关闭/取消状态归类终止事件；真正失败返回 undefined。
   *
   * 文档关闭优先于调用方取消；`OFD_ABORTED` 只作为取消处理，不会被当成 error。
   *
   * @param signal 调用方取消信号。
   * @param error 原始错误。
   * @returns abort 载荷；非取消场景为 undefined。
   */
  private resolveAbort(
    signal: AbortSignal | undefined,
    error: unknown,
  ): { cause: OFDAbortCause; reason?: unknown } | undefined {
    if (this.closed) {
      const reason = this.closeController.signal.reason;
      return { cause: 'close', ...(reason !== undefined ? { reason } : {}) };
    }
    if (signal?.aborted) {
      return {
        cause: 'caller',
        ...(signal.reason !== undefined ? { reason: signal.reason } : {}),
      };
    }
    if (isOFDError(error) && error.code === 'OFD_ABORTED') {
      return {
        cause: 'caller',
        ...(error.cause !== undefined ? { reason: error.cause } : {}),
      };
    }
    return undefined;
  }

  /**
   * 按需加载指定页；索引从 0 开始。
   *
   * 事件语义（§2.3）：入口校验失败（文档已关闭、页索引越界、signal 已中止）
   * 不进入操作生命周期；校验通过后同步派发 `page:load:start`，页面句柄创建
   * 完成后、Promise resolve 前派发 `page:load:end`；取消派发
   * `page:load:abort`，真实失败派发 `page:load:error`。
   *
   * @param pageIndex 页索引。
   * @param options 取消信号；只影响本次等待，不中止共享页面加载。
   * @returns 页面实例（页尺寸已解析）。
   * @throws OFDError 页码越界/文档已关闭/取消/页面解码失败。
   */
  async getPage(
    pageIndex: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<OFDPage> {
    this.assertOpen();
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.pageCount) {
      throw new OFDError(
        'OFD_PAGE_NOT_FOUND',
        `页码越界：${pageIndex}（页数 ${this.pageCount}）`,
      );
    }
    const signal = options.signal;
    // 入口已取消视为校验失败，不进入操作生命周期。
    throwIfAborted(signal);

    const operationId = this.dispatcher.allocateOperationId();
    const startedAt = Date.now();
    this.dispatcher.emit('page:load:start', { operationId, pageIndex });

    const run = (async (): Promise<OFDPage> => {
      try {
        const entry = await this.getPageEntry(pageIndex, signal);
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
        throwIfAborted(signal);
        const page = new OFDPageClass(
          pageIndex,
          entry.model.size,
          (params, taskSignal, operation) =>
            this.renderPage(pageIndex, params, taskSignal, operation),
          (exportOptions) => this.exportService.exportPage(pageIndex, entry.model.size, exportOptions),
          (prepareOptions) => this.preparePageIndex(pageIndex, prepareOptions),
          (textOptions) => this.loadTextContent(pageIndex, textOptions),
          this.createPageEventContext(pageIndex),
        );
        this.pageHandles.add(page);
        // end 在 Promise resolve 前派发，宿主可在此之前隐藏 loading。
        this.dispatcher.emit('page:load:end', {
          operationId,
          pageIndex,
          widthMm: entry.model.size.width,
          heightMm: entry.model.size.height,
          durationMs: Date.now() - startedAt,
        });
        return page;
      } catch (error) {
        const abort = this.resolveAbort(signal, error);
        if (abort) {
          this.dispatcher.emit('page:load:abort', {
            operationId,
            pageIndex,
            cause: abort.cause,
            ...(abort.reason !== undefined ? { reason: abort.reason } : {}),
            durationMs: Date.now() - startedAt,
          });
          // 调用方取消统一以 OFD_ABORTED 拒绝；文档关闭保留原有 OFD_CLOSED/
          // OFD_ABORTED 语义，但终止事件始终是 abort。
          if (abort.cause === 'caller') throw createAbortError(signal?.reason);
          throw error;
        }
        const loadError = toOFDError(
          error,
          'OFD_ENTRY_NOT_FOUND',
          `第 ${pageIndex} 页加载失败`,
        );
        this.dispatcher.emit('page:load:error', {
          operationId,
          pageIndex,
          error: loadError,
          durationMs: Date.now() - startedAt,
        });
        throw loadError;
      }
    })();
    // close() 需要等待 getPage 的终止事件派发完成，保证 abort 早于 close:end。
    this.scheduler.track(run);
    return run;
  }

  /**
   * 读取文档声明的字体资源清单。
   *
   * 只返回 `DocumentRes.xml` / `PublicRes.xml` 中已解析的字体声明：不加载页面、不解析
   * 字体、不访问容器，因此结果只反映「文档声明了什么」，不反映运行时实际用到了哪些
   * 字体或回退到了哪个字体。页面级 `PageRes.xml` 的声明不进入清单。
   *
   * 顺序按资源 ID 的字符串升序（`'10'` 排在 `'2'` 前），与 `Map` 键的稳定顺序一致，
   * 不受 `PublicRes`/`DocumentRes` 书写次序影响；每次调用返回新数组，调用方修改不影响
   * 后续调用。
   *
   * @param options 取消信号；已中止时以 `OFD_ABORTED` 拒绝。
   * @returns 字体资源快照数组；文档没有字体声明时为空数组。
   * @throws {OFDError} `OFD_CLOSED`（文档已关闭）或 `OFD_ABORTED`（信号已中止）。
   */
  async getFontResources(
    options: DocumentFontResourcesOptions = {},
  ): Promise<readonly DocumentFontResource[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.fontService.resources();
  }

  /**
   * 批量读取页尺寸信息，不构建 display list、不解码字体/图片。
   *
   * 支持分片与取消；返回连续页、按索引升序。页尺寸与 `getPage(index).getSize()`
   * 使用同一 Area/模板/CommonData 回退链。结果按页缓存到 `close()`。
   *
   * @param options 起始页、页数与取消信号。
   * @returns 页信息数组；越界时为空数组或截断到实际页数。
   * @throws OFDError 取消或文档已关闭。
   */
  async getPageInfos(options: PageInfoOptions = {}): Promise<readonly PageInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    const total = this.pageCount;
    const start = normalizeInfoStart(options.start, total);
    const count = normalizeInfoCount(options.count, total - start);
    if (start < 0 || start >= total || count <= 0) return [];

    const controller = new AbortController();
    this.scheduler.addController(controller);
    const combined = combineAbortSignals([
      options.signal,
      controller.signal,
      this.closeController.signal,
    ]);
    const run = (async (): Promise<readonly PageInfo[]> => {
      const infos: PageInfo[] = [];
      try {
        const end = Math.min(total, start + count);
        // 分小批并发读取，兼顾 1000 页性能与取消响应；不跨页并发全部 I/O。
        const batchSize = 128;
        for (let from = start; from < end; from += batchSize) {
          this.assertInfoActive(combined.signal);
          const to = Math.min(end, from + batchSize);
          const batch = await Promise.all(
            Array.from({ length: to - from }, (_, offset) =>
              this.getPageInfo(from + offset, combined.signal),
            ),
          );
          this.assertInfoActive(combined.signal);
          infos.push(...batch);
        }
        return infos;
      } catch (error) {
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        throw error;
      } finally {
        combined.dispose();
        this.scheduler.removeController(controller);
      }
    })();
    this.scheduler.track(run);
    return run;
  }

  /**
   * 取页面运行时：命中存储则返回，否则由 PageLoader 加载并写入存储。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；只影响本次等待。
   * @returns 页面运行时。
   * @throws OFDError 页面缺失、解码失败或取消/关闭。
   */
  private async getPageEntry(pageIndex: number, signal?: AbortSignal): Promise<PageEntry> {
    const cached = this.pages.getEntry(pageIndex);
    if (cached) return cached;
    const entry = await this.pageLoader.load(pageIndex, signal);
    // await 之后写 store 前复查：close 后不再写入缓存。
    this.assertOpen();
    throwIfAborted(signal);
    this.pages.setEntry(pageIndex, entry);
    return entry;
  }

  /**
   * 取页尺寸：命中存储则返回，否则由 PageLoader 轻量解析并写入存储。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；只影响本次等待。
   * @returns 页尺寸信息。
   * @throws OFDError 取消或文档已关闭。
   */
  private async getPageInfo(pageIndex: number, signal?: AbortSignal): Promise<PageInfo> {
    const info = await this.pageLoader.getPageInfo(pageIndex, signal);
    this.assertOpen();
    throwIfAborted(signal);
    return info;
  }

  /**
   * 取图片：PageStore 命中则返回；否则解码并写入 PageStore。
   *
   * 并发调用共享一次解码；调用方 signal 只影响本次等待，close 会中止共享解码。
   *
   * @param pageIndex 页索引；-1 表示不归属任何页。
   * @param resource 图片资源元数据。
   * @param target 显示尺寸目标，设备像素；缺省按原图解码。
   * @param signal 取消信号。
   * @returns 解码图片；所有权归 PageStore。
   * @throws OFDError 取消、关闭或解码失败。
   */
  private decodeImage(
    pageIndex: number,
    resource: ImageResource,
    target: ImageDecodeTarget | undefined,
    signal: AbortSignal,
  ): Promise<DecodedImage> {
    this.assertOpen();
    const key = imageKeyOf(resource.mediaFile, target);
    const cached = this.pages.getImage(pageIndex, key);
    if (cached) return Promise.resolve(cached);
    const pendingKey = imagePendingKey(pageIndex, key);
    const pending = this.imagePending.get(pendingKey);
    if (pending) return pending.wait(signal);
    const load = new SharedLoad<DecodedImage>(this.closeController.signal, (loadSignal) =>
      (async (): Promise<DecodedImage> => {
        const result = await this.imageLoader.decode({ resource, target }, loadSignal);
        if (this.closed || loadSignal.aborted) {
          closeDecodedImage(result.image);
          if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
          throw createAbortError(loadSignal.reason);
        }
        this.pages.setImage(pageIndex, result.key, result.image);
        return result.image;
      })(),
    );
    this.imagePending.set(pendingKey, load);
    void load.promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.imagePending.get(pendingKey) === load) this.imagePending.delete(pendingKey);
      });
    return load.wait(signal);
  }

  /**
   * 预取一页：复用 preparePage 并缓存 bundle。
   *
   * 已准备或正在准备时复用；不创建 canvas。caller 的 signal 只影响本次等待，
   * 不取消共享准备流程；close 会中止共享流程。
   *
   * @param pageIndex 页索引。
   * @param options 取消信号。
   * @throws OFDError 取消、文档已关闭或准备失败。
   */
  private async preparePageIndex(
    pageIndex: number,
    options: PagePrepareOptions,
  ): Promise<void> {
    this.assertOpen();
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.pageCount) {
      throw new OFDError(
        'OFD_PAGE_NOT_FOUND',
        `页码越界：${pageIndex}（页数 ${this.pageCount}）`,
      );
    }
    throwIfAborted(options.signal);
    const prepared = this.pages.getBundle(pageIndex);
    if (prepared && prepared.dpi === DEFAULT_DPI) {
      throwIfAborted(options.signal);
      return;
    }

    let pending = this.preparePending.get(pageIndex);
    if (!pending) {
      pending = this.runPreparePage(pageIndex);
      this.preparePending.set(pageIndex, pending);
      void pending
        .catch(() => undefined)
        .finally(() => {
          if (this.preparePending.get(pageIndex) === pending) {
            this.preparePending.delete(pageIndex);
          }
        });
    }
    await waitForAbort(pending, options.signal);
  }

  /**
   * 执行页面准备；共享流程只受 close 控制，单个调用方取消不污染缓存。
   *
   * @param pageIndex 页索引。
   * @returns 准备好的页面 bundle。
   * @throws OFDError 关闭或准备失败。
   */
  private async runPreparePage(pageIndex: number): Promise<PreparedPageBundle> {
    const controller = new AbortController();
    this.scheduler.addController(controller);
    const combined = combineAbortSignals([controller.signal, this.closeController.signal]);
    const run = (async (): Promise<PreparedPageBundle> => {
      this.pages.pinPage(pageIndex);
      try {
        throwIfAborted(combined.signal);
        const entry = await this.getPageEntry(pageIndex, combined.signal);
        throwIfAborted(combined.signal);
        const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
        const bundle = await preparePage({
          page: entry.model,
          resources: entry.resources,
          loader: this.createLoader(combined.signal, pageIndex),
          dpi: DEFAULT_DPI,
          strictImageCtm: this.strictImageCtm,
          signal: combined.signal,
          onWarning: pageWarning,
        });
        throwIfAborted(combined.signal);
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
        this.pages.setBundle(pageIndex, DEFAULT_DPI, bundle);
        return bundle;
      } catch (error) {
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        throw error;
      } finally {
        this.pages.unpinPage(pageIndex);
        combined.dispose();
        this.scheduler.removeController(controller);
      }
    })();
    this.scheduler.track(run);
    return run;
  }

  /**
   * 读取指定页文本内容：mm 缓存 + 共享构建 + 调用方独立取消 + dpi 输出换算。
   *
   * @param pageIndex 页索引。
   * @param options 公开文本选项。
   * @returns px 坐标文本内容。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private async loadTextContent(
    pageIndex: number,
    options: TextContentOptions,
  ): Promise<TextContent> {
    this.assertOpen();
    throwIfAborted(options.signal);
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.pageCount) {
      throw new OFDError(
        'OFD_PAGE_NOT_FOUND',
        `页码越界：${pageIndex}（页数 ${this.pageCount}）`,
      );
    }
    const dpi = normalizeTextDpi(options.dpi);
    // 只规范化本次调用的过滤：引擎不保存“当前过滤”，也不与打开选项合并。
    const contentFilter = options.contentFilter;
    const config: TextBuildConfig = {
      layerOrder: options.layerOrder ?? this.layerOrder,
      includeChars: options.includeChars ?? true,
      includeAnnotations: options.includeAnnotations ?? false,
      includeInvisible: options.includeInvisible ?? false,
      maxTextItems: normalizeTextLimit(options.maxTextItems, DEFAULT_TEXT_MAX_ITEMS),
      maxTextChars: normalizeTextLimit(options.maxTextChars, DEFAULT_TEXT_MAX_CHARS),
      contentFilterKey: resolveContentFilter(contentFilter).key,
      ...(contentFilter !== undefined ? { contentFilter } : {}),
    };
    const key = textCacheKey(pageIndex, config);
    const cached = this.pages.getText(pageIndex, key);
    if (cached) return toTextPagePx(cached, dpi);

    this.pages.pinPage(pageIndex);
    try {
      const pageMm = await this.textBuilder.build(pageIndex, config, options.signal);
      // await 之后写缓存前复查：close 后不再写入 store。
      if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
      throwIfAborted(options.signal);
      this.pages.setText(pageIndex, key, pageMm);
      return toTextPagePx(pageMm, dpi);
    } catch (error) {
      if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
      throw error;
    } finally {
      this.pages.unpinPage(pageIndex);
    }
  }

  /**
   * getPageInfos 进行中检查：close 优先于取消。
   *
   * @param signal 合并后的取消信号。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private assertInfoActive(signal: AbortSignal): void {
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
  }

  /**
   * 读取文档大纲；打开阶段已解析并缓存，不加载页面内容。
   *
   * @param options 取消信号。
   * @returns 大纲树；无大纲返回空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getOutline(options: { signal?: AbortSignal } = {}): Promise<readonly OutlineNode[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.document.outlines ?? [];
  }

  /**
   * 读取文档书签；打开阶段已解析并缓存，不加载页面内容。
   *
   * @param options 取消信号。
   * @returns 书签列表；无书签返回空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getBookmarks(options: { signal?: AbortSignal } = {}): Promise<readonly BookmarkItem[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.document.bookmarks ?? [];
  }

  /**
   * 读取文档属性；打开阶段解析 OFD.xml/DocInfo 并缓存。
   *
   * @param options 取消信号。
   * @returns OFD 版本、页数、包大小与 DocInfo 字段。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getMetadata(options: { signal?: AbortSignal } = {}): Promise<DocumentMetadata> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.metadata;
  }

  /**
   * 读取文档权限声明；打开阶段已解析并缓存，不加载页面内容。
   *
   * 仅返回声明值，不执行 DRM 强制；缺省字段按 OFD 规范回退为允许。
   *
   * @param options 取消信号。
   * @returns 权限声明；无 Permissions 时返回默认全 true。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getPermissions(options: { signal?: AbortSignal } = {}): Promise<DocumentPermissions> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.permissions;
  }

  /**
   * 读取附件元信息；首次调用按需解析 Attachments.xml 并缓存到 close。
   *
   * 只读取附件索引，不读取附件内容；无 Attachments.xml 时返回空数组。
   * 条目字段非法时 warning 后跳过/回退，不阻断其他条目。
   *
   * @param options 取消信号。
   * @returns 附件元信息，保持 XML 顺序。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getAttachments(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly AttachmentInfo[]> {
    const run = this.attachmentService.list(options.signal);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 按名称精确查找附件元信息。
   *
   * 名称按 XML 原文（已去前后空白）比较，大小写敏感；重名时返回第一个并上报
   * `W_DUPLICATE_RESOURCE`。无附件或未匹配时返回 undefined，不上报 warning。
   *
   * @param name 附件名称（Attachment@Name）。
   * @param options 取消信号。
   * @returns 第一个同名附件元信息；未找到时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getAttachmentByName(
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AttachmentInfo | undefined> {
    return this.attachmentService.byName(name, options.signal);
  }

  /**
   * 按格式筛选附件元信息；格式比较大小写不敏感。
   *
   * 只匹配声明了 `format` 的条目，未声明格式的条目不会命中；返回顺序保持 XML 顺序。
   *
   * @param format 附件格式，例如 `PDF`；空串返回空数组。
   * @param options 取消信号。
   * @returns 匹配的附件元信息。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getAttachmentsByFormat(
    format: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly AttachmentInfo[]> {
    return this.attachmentService.byFormat(format, options.signal);
  }

  /**
   * 读取附件声明的大小。
   *
   * 只读取 Attachments.xml 中的 `Size`（已换算为 byte），不读取附件内容；
   * 未声明大小或附件 ID 不存在时返回 undefined。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param options 取消信号。
   * @returns 附件大小，byte；未声明或不存在时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED。
   */
  async getAttachmentSize(
    attachmentId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<number | undefined> {
    return this.attachmentService.size(attachmentId, options.signal);
  }

  /**
   * 流式写出附件内容，边读边回调，不返回整块字节。
   *
   * 行为约定：
   * - `sink` 收到的 chunk 顺序严格等于包内字节顺序，每块非空；
   * - 单附件大小上限取 `limits.maxAttachmentBytes`（未配置回退 `maxEntryBytes`），
   *   超限抛 `OFD_LIMIT_EXCEEDED` 且不返回部分数据；
   * - `sink` 抛错时原样向上抛出，引擎不再继续读取，已写入字节不回滚；
   * - 未声明附件或 ID 不存在时上报 `W_ATTACHMENT_RESOURCE` 并返回 0。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param sink 分块写出回调；可同步或异步。
   * @param options 取消信号与可选的单块字节数（byte，默认 65536）。
   * @returns 写入字节总数，byte；附件不可用时 0。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE；sink 自身错误。
   */
  async saveAttachment(
    attachmentId: string,
    sink: AttachmentSink,
    options: AttachmentOperationOptions = {},
  ): Promise<number> {
    const run = this.attachmentService.save(attachmentId, sink, options);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 读取附件原始字节；不解析附件内容。
   *
   * 未声明 Attachments 或附件 ID 不存在时返回 undefined。声明了附件但文件缺失/
   * 读取失败时 warning 并返回 undefined；资源限制/包损坏错误原样抛出。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param options 取消信号。
   * @returns 附件原始字节；不可用时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE。
   */
  async getAttachmentData(
    attachmentId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Uint8Array | undefined> {
    const run = this.attachmentService.read(attachmentId, options.signal);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 读取文档内全部音视频资源（`MultiMedia` 中 `Type` 为 `Audio`/`Video`）。
   *
   * 只读资源索引，不读取媒体内容、零内容 IO；结果按资源 ID 数值升序并缓存到 `close()`。
   * 资源索引在 `open()` 阶段建立（与图片/字体同一份索引），因此本方法不额外读取 XML。
   * 条数超过 `limits.maxMediaResourceCount` 时忽略多余声明并上报 `W_MEDIA_LIMIT`。
   *
   * @param options 取消信号。
   * @returns 音视频资源列表；无音视频时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getMediaResources(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly MediaResource[]> {
    const run = this.mediaService.list(options.signal);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 按资源 ID 查找音视频资源。
   *
   * 只读资源索引，不读内容；`options.pageIndex` 用于页级 `PageRes` 作用域解析。
   * 无页上下文且只在页级资源中命中时上报 `W_MEDIA_SCOPE_AMBIGUOUS`。
   * 资源存在但类型是图片时返回 undefined（不抛错）。
   *
   * @param resourceId 资源 ID；按资源 ID 规则规范化后匹配。
   * @param options 取消信号与来源页索引。
   * @returns 音视频资源；不存在或类型不符时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async getMediaResource(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions = {},
  ): Promise<MediaResource | undefined> {
    return this.mediaService.one(resourceId, options);
  }

  /**
   * 读取音视频资源原始字节。
   *
   * 读取前按容器 `stat()` 的声明大小（byte）预检，超过 `limits.maxMediaBytes`（或
   * `options.maxBytes`，取较小者）直接抛 `OFD_LIMIT_EXCEEDED`，不返回部分数据。
   * 资源不存在或类型是图片时返回 undefined（不抛错）；包内文件缺失时上报
   * `W_MEDIA_RESOURCE` 并返回 undefined。字节不缓存，归调用方所有。
   *
   * @param resourceId 资源 ID。
   * @param options 取消信号、上限覆盖与来源页索引。
   * @returns 媒体原始字节；不可用时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_PAGE_NOT_FOUND。
   */
  async getMediaData(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions = {},
  ): Promise<Uint8Array | undefined> {
    const run = this.mediaService.data(resourceId, options);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 校验页索引范围。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @throws OFDError `OFD_PAGE_NOT_FOUND` 当页索引越界时。
   */
  private assertPageIndex(pageIndex: number): void {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= this.pageCount) {
      throw new OFDError('OFD_PAGE_NOT_FOUND', `页索引越界：${pageIndex}`);
    }
  }

  /**
   * 判断资源 ID 是否为图片资源（`MultiMedia` 的 `Type=Image`）。
   *
   * 只查资源索引，不读取条目内容；音视频 ID 与不存在的 ID 均返回 false。
   * `options.pageIndex` 用于页级 `PageRes` 作用域解析。
   *
   * @param resourceId 资源 ID（十进制字符串）。
   * @param options 取消信号与来源页索引。
   * @returns 是图片资源返回 true；非图片或 ID 不存在返回 false。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async hasImageResource(
    resourceId: ResourceId,
    options: MediaResourceQueryOptions = {},
  ): Promise<boolean> {
    this.assertOpen();
    throwIfAborted(options.signal);
    const normalizedId = normalizeResourceId(resourceId);
    if (!normalizedId) return false;
    const pageIndex = options.pageIndex;
    if (pageIndex !== undefined) {
      this.assertPageIndex(pageIndex);
      const entry = await this.getPageEntry(pageIndex, options.signal);
      this.assertOpen();
      throwIfAborted(options.signal);
      return entry.resources.images.has(normalizedId);
    }
    return this.documentResources.images.has(normalizedId);
  }

  /**
   * 读取文档级动作（`Document.xml` 的 `Actions`）。
   *
   * 打开阶段已解析并缓存，同步返回、零 IO；无动作时返回空数组。
   *
   * @returns 动作列表，保持 XML 顺序。
   */
  getDocumentActions(): readonly ActionInfo[] {
    return this.actionService.documentActions();
  }

  /**
   * 读取页级动作（`Page.xml` 的 `Actions`）；按需加载 `Page.xml` 并按页缓存。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param options 取消信号。
   * @returns 页级动作；无动作时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async getPageActions(
    pageIndex: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly ActionInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.actionService.pageActions(pageIndex, options.signal);
  }

  /**
   * 读取图元动作。
   *
   * `target` 为 `{ objectId }` 时按图元 `ID` 精确定位；为 `{ path }` 时按页内嵌套路径
   * 定位无 ID 图元（路径为图层内逐级子节点下标，与 `PageBlock` 嵌套一致）。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param target 图元定位参数。
   * @param options 取消信号。
   * @returns 图元动作；未命中时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async getObjectActions(
    pageIndex: number,
    target: ObjectActionTarget,
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly ActionInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.actionService.objectActions(pageIndex, target, options.signal);
  }

  /**
   * 读取大纲节点动作。
   *
   * 大纲在打开阶段已解析；`path` 为从根开始的逐级下标（如 `[0, 2]`）。
   *
   * @param path 大纲节点路径。
   * @param options 取消信号。
   * @returns 节点动作；节点不存在或无动作时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getOutlineActions(
    path: readonly number[],
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly ActionInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.actionService.outlineActions(path, options.signal);
  }

  /**
   * 取某页全部「可定位」的动作及其页面像素几何，供宿主一次性构建命中表。
   *
   * 只返回能定位的动作：图元动作（`Boundary`/`CTM` 取自页模型，零额外 IO）与带
   * `Region` 的页面级动作；文档级动作与无 `Region` 的页面级动作不在结果中。
   * 返回顺序为页级动作在前（XML 顺序），其后图元按绘制序（层序 `Background → Body →
   * Foreground → Custom`，层内按 XML 顺序）；命中时应反向遍历（后绘制者在上）。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param options `dpi` 输出精度（单位 DPI，默认 96）与取消信号。
   * @returns 动作与几何列表；无可定位动作时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async getPageActionGeometries(
    pageIndex: number,
    options: { dpi?: number; signal?: AbortSignal } = {},
  ): Promise<readonly ActionGeometryEntry[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.actionService.pageActionGeometries(pageIndex, options);
  }

  /**
   * 取本页某事件可触发的全部动作（含页级与图元动作），供宿主一次性建表。
   *
   * @param pageIndex 页索引，从 0 开始。
   * @param event 动作事件。
   * @param options 取消信号。
   * @returns 动作列表：先页级、后图元（按图元 ID 与页内路径的首次出现顺序）。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  async getPageActionsByEvent(
    pageIndex: number,
    event: ActionEvent,
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly ActionInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    return this.actionService.pageActionsByEvent(pageIndex, event, options.signal);
  }

  /**
   * 读取签章 XML 元数据；按 Signatures.xml 顺序返回并缓存到 close。
   *
   * 只读取 Signatures.xml / Signature.xml；不读取 Seal.esl 或 SignedValue.dat，
   * 不解析 ASN.1/证书/签名值。单个 Signature.xml 损坏时 warning 后跳过。
   *
   * @param options 取消信号。
   * @returns 签章条目；无签章索引或索引损坏时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async getSignatureEntries(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly SignatureEntryInfo[]> {
    this.assertOpen();
    throwIfAborted(options.signal);
    const run = this.signatureService.entries(options.signal);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 读取 SignedValue.dat 原始字节；不解析内容、不读取 Seal.esl。
   *
   * 未声明 SignedValue 时返回 undefined 且不 warning；声明但读取失败时
   * warning W_SIGNATURE_RESOURCE 并返回 undefined。每次调用重新读取，不缓存大文件。
   *
   * @param signatureId 签章 ID。
   * @param options 取消信号。
   * @returns 原始字节与包内路径；未声明或读取失败时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE。
   */
  async getSignedValue(
    signatureId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SignedValueFile | undefined> {
    this.assertOpen();
    throwIfAborted(options.signal);
    const run = this.signatureService.signedValue(signatureId, options.signal);
    this.scheduler.track(run);
    return run;
  }

  /**
   * 关闭文档并释放全部缓存与句柄；可重复调用。
   *
   * 事件顺序（§3.8.2）：
   * `document:close:start` → 活动操作 `abort(cause='close')` →
   * 等待全部活动操作 settle → 释放资源 → `document:close:end`。
   * `close:end` 之后不再派发任何事件；第二次 `close()` 不派发事件。
   *
   * 进行中的渲染/导出/页信息/准备/文本/取页会先被中止；`close()` 不向调用方抛错。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const operationId = this.dispatcher.allocateOperationId();
    const startedAt = Date.now();
    // 先派发 close:start，再中止活动操作；宿主据此停止 loading 计时并拒绝新操作。
    this.dispatcher.emit('document:close:start', { operationId });
    const abortedOperations = this.scheduler.size;
    this.closeController.abort();
    this.scheduler.abortControllers();
    // 等待已开始的渲染结束（取消后通常在下一个对象/I/O 边界退出）。
    await this.scheduler.settle();

    // 关闭顺序：先容器，再渲染器/字体/图片；借用容器只清引用。
    const container = this.container;
    this.container = undefined;
    if (this.ownsContainer && container) {
      try {
        await container.close();
      } catch {
        // 容器关闭失败不阻塞后续释放。
      }
    }
    try {
      this.renderer.close();
    } catch {
      // 渲染器释放失败不阻塞关闭。
    }
    this.fontService.dispose();
    this.pageLoader.clear();
    this.textBuilder.clear();
    this.pages.clear();
    this.imagePending.clear();
    this.xml.clear();
    this.signatureService.clear();
    for (const image of this.vectorSealImages) {
      const close = (image.data as { close?: () => void }).close;
      if (typeof close === 'function') {
        try {
          close.call(image.data);
        } catch {
          // 矢量章画布释放失败不影响关闭流程。
        }
      }
    }
    this.vectorSealImages.clear();
    this.vectorSealPromises.clear();
    this.attachmentService.clear();
    this.mediaService.clear();
    this.preparePending.clear();

    // close:end 是本文档的最后一帧事件；随后静默并清理页面过滤监听器。
    this.dispatcher.emit('document:close:end', {
      operationId,
      durationMs: Date.now() - startedAt,
      abortedOperations,
    });
    this.dispatcher.mute();
    for (const page of this.pageHandles) page.dispose();
    this.pageHandles.clear();
  }

  /**
   * 断言文档仍打开。
   *
   * @throws OFDError code=OFD_CLOSED。
   */
  private assertOpen(): void {
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
  }

  /**
   * 取当前容器；关闭后统一抛 `OFD_CLOSED`。
   *
   * `close()` 会清空 `container` 引用；读取路径先经本方法取非空容器，避免
   * 借用容器在关闭后仍被文档对象持有。
   *
   * @returns 当前虚拟容器。
   * @throws OFDError OFD_CLOSED 文档已关闭或容器已释放时。
   */
  private containerOrThrow(): VirtualContainer {
    this.assertOpen();
    const container = this.container;
    if (!container) throw new OFDError('OFD_CLOSED', '文档已关闭');
    return container;
  }

  /**
   * 渲染一页（被 `OFDPage.render` 调用）。
   *
   * 校验 viewport/canvas 后进入该 Canvas 的 Promise 链：准备阶段异步加载资源，
   * 绘制阶段同步执行；取消信号同时合并宿主 signal、任务 cancel 与 close。
   *
   * 事件：活动操作内的 `end`/`error`/`abort` 在本 Promise settle 前派发，
   * 保证 `task.promise` resolve/reject 时宿主已收到终止事件。导出路径不传
   * `operation`，因此不会派发 `page:render:*`。
   *
   * @param pageIndex 页索引。
   * @param params 宿主渲染参数。
   * @param taskSignal 渲染任务取消信号。
   * @param operation 渲染操作事件上下文；导出等内部渲染为 undefined。
   */
  private async renderPage(
    pageIndex: number,
    params: PageRenderParameters,
    taskSignal: AbortSignal,
    operation?: PageRenderOperation,
  ): Promise<void> {
    const canvas = params.canvasContext.canvas;
    const controller = new AbortController();
    this.scheduler.addController(controller);
    const combined = combineAbortSignals([taskSignal, controller.signal, this.closeController.signal]);

    const run = (async (): Promise<void> => {
      this.pages.pinPage(pageIndex);
      try {
        this.assertOpen();
        this.validateRenderParams(pageIndex, params);
        throwIfAborted(combined.signal);
        const entry = await this.getPageEntry(pageIndex, combined.signal);
        throwIfAborted(combined.signal);
        const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
        const prepared = this.pages.getBundle(pageIndex);
        if (prepared && prepared.dpi === params.viewport.dpi) {
          this.pages.touchBundle(pageIndex);
        }
        const bundle =
          prepared && prepared.dpi === params.viewport.dpi
            ? prepared.bundle
            : await preparePage({
                page: entry.model,
                resources: entry.resources,
                loader: this.createLoader(combined.signal, pageIndex),
                dpi: params.viewport.dpi,
                strictImageCtm: this.strictImageCtm,
                signal: combined.signal,
                onWarning: pageWarning,
              });
        throwIfAborted(combined.signal);
        drawPage(bundle, this.renderer, params.canvasContext, params.viewport, {
          layerOrder: this.layerOrder,
          strictImageCtm: this.strictImageCtm,
          signal: combined.signal,
          onWarning: pageWarning,
          pageIndex,
          ...(params.contentFilter !== undefined ? { contentFilter: params.contentFilter } : {}),
        });
        throwIfAborted(combined.signal);
        if (operation) {
          this.dispatcher.emit('page:render:end', {
            operationId: operation.operationId,
            pageIndex,
            durationMs: Date.now() - operation.startedAt,
          });
        }
      } catch (error) {
        const renderError = wrapError(
          error,
          'OFD_RENDERER_UNSUPPORTED',
          `第 ${pageIndex} 页渲染失败`,
        );
        if (operation) {
          const abort = this.resolveRenderAbort(taskSignal, combined.signal, error);
          if (abort) {
            this.dispatcher.emit('page:render:abort', {
              operationId: operation.operationId,
              pageIndex,
              cause: abort.cause,
              ...(abort.reason !== undefined ? { reason: abort.reason } : {}),
              durationMs: Date.now() - operation.startedAt,
            });
            // abort 事件与 Promise 语义保持一致：取消一律以 OFD_ABORTED 拒绝，
            // 不把取消包装成渲染错误（error 只表示真正失败）。
            throw createAbortError(abort.reason);
          } else {
            this.dispatcher.emit('page:render:error', {
              operationId: operation.operationId,
              pageIndex,
              error: renderError,
              durationMs: Date.now() - operation.startedAt,
            });
          }
        }
        throw renderError;
      } finally {
        this.pages.unpinPage(pageIndex);
        combined.dispose();
        this.scheduler.removeController(controller);
      }
    })();

    await this.scheduler.enqueue(canvas, () => run);
  }

  /**
   * 归类渲染中止来源；真正失败返回 undefined。
   *
   * `taskSignal` 包含宿主 signal 与 `RenderTask.cancel()`；文档关闭则统一
   * 归类为 `cause='close'`，即使渲染内部先抛出 `OFD_ABORTED`。
   *
   * @param taskSignal 渲染任务取消信号。
   * @param workSignal 合并后的内部工作信号。
   * @param error 原始错误。
   * @returns abort 载荷；非取消场景为 undefined。
   */
  private resolveRenderAbort(
    taskSignal: AbortSignal,
    workSignal: AbortSignal,
    error: unknown,
  ): { cause: OFDAbortCause; reason?: unknown } | undefined {
    if (this.closed) {
      const reason = this.closeController.signal.reason;
      return { cause: 'close', ...(reason !== undefined ? { reason } : {}) };
    }
    if (taskSignal.aborted) {
      return {
        cause: 'caller',
        ...(taskSignal.reason !== undefined ? { reason: taskSignal.reason } : {}),
      };
    }
    if (workSignal.aborted) {
      return {
        cause: 'caller',
        ...(workSignal.reason !== undefined ? { reason: workSignal.reason } : {}),
      };
    }
    if (isOFDError(error) && error.code === 'OFD_ABORTED') {
      return {
        cause: 'caller',
        ...(error.cause !== undefined ? { reason: error.cause } : {}),
      };
    }
    return undefined;
  }

  /**
   * 校验渲染参数：viewport 合法性、Canvas 像素上限与 Canvas 宽高。
   *
   * @param pageIndex 页索引（用于错误信息）。
   * @param params 渲染参数。
   * @throws OFDError OFD_CANVAS_SIZE_MISMATCH / OFD_CANVAS_TOO_LARGE / OFD_RENDERER_UNSUPPORTED。
   */
  private validateRenderParams(pageIndex: number, params: PageRenderParameters): void {
    const viewport: Viewport | undefined = params?.viewport;
    if (
      !viewport ||
      !Number.isFinite(viewport.width) ||
      !Number.isFinite(viewport.height) ||
      viewport.width <= 0 ||
      viewport.height <= 0 ||
      !Number.isFinite(viewport.dpi) ||
      viewport.dpi <= 0
    ) {
      throw new OFDError(
        'OFD_CANVAS_SIZE_MISMATCH',
        `第 ${pageIndex} 页 viewport 非法：${JSON.stringify(viewport)}`,
      );
    }
    // 画布像素预算由调用方负责：阅读器等上层在选 DPI 时已按自身上限收敛，引擎只做
    // 参数合法性与 Canvas 宽高校验。宿主需要兜底时显式设置 `limits.maxCanvasPixels`。
    if (this.limits.maxCanvasPixels > 0) {
      const pixels = viewport.width * viewport.height;
      if (pixels > this.limits.maxCanvasPixels) {
        throw new OFDError(
          'OFD_CANVAS_TOO_LARGE',
          `viewport ${Math.ceil(viewport.width)}×${Math.ceil(viewport.height)} 超过画布像素上限 ${this.limits.maxCanvasPixels}`,
        );
      }
    }
    const context: CanvasRenderingContext2DLike | undefined = params.canvasContext;
    const canvas: Canvas2DLike | undefined = context?.canvas;
    if (!context || !canvas) {
      throw new OFDError('OFD_RENDERER_UNSUPPORTED', 'render 需要有效的 CanvasRenderingContext2DLike');
    }
    if (!Number.isFinite(canvas.width) || !Number.isFinite(canvas.height)) {
      throw new OFDError('OFD_RENDERER_UNSUPPORTED', 'Canvas 宽高不是有效数值');
    }
    if (
      canvas.width + CANVAS_SIZE_EPSILON < viewport.width ||
      canvas.height + CANVAS_SIZE_EPSILON < viewport.height
    ) {
      throw new OFDError(
        'OFD_CANVAS_SIZE_MISMATCH',
        `Canvas 尺寸 ${canvas.width}×${canvas.height} 小于 viewport ${viewport.width}×${viewport.height}；请按 getViewport 设置 canvas.width/height`,
      );
    }
  }

  /**
   * 构造准备阶段 loader。
   *
   * @param signal 取消信号，用于准备阶段 I/O 前后检查。
   * @param pageIndex 当前页索引，用于签章按页过滤。
   * @returns loader 实现；无 Signatures.xml 时不注册签章方法，避免额外调用。
   */
  private createLoader(signal: AbortSignal, pageIndex: number): PreparePageLoader {
    // 签章重采样画布优先用文档级工厂；宿主只注入 H5 渲染器时退回渲染器的 createCanvas。
    const resampleCanvas = this.createCanvas ?? createCanvasFromRenderer(this.renderer);
    // 印章输出尺寸画布按实例缓存复用：同一渲染流程内复用同一块画布，避免 Node 画布（Skia）
    // 反复新建同尺寸画布时图片过滤退化为最近邻，二值掩码章的细笔画随之被压淡。
    const sealScratch = new Map<string, Canvas2DLike>();
    const resampleSurface = resampleCanvas
      ? (width: number, height: number): Canvas2DLike => {
          const key = `${width}x${height}`;
          const cached = sealScratch.get(key);
          if (cached) return cached;
          const canvas = resampleCanvas(width, height);
          sealScratch.set(key, canvas);
          return canvas;
        }
      : undefined;
    return {
      loadFontFaces: async (resources) => {
        throwIfAborted(signal);
        return this.fontService.loadFaces(resources, signal);
      },
      decodeImage: async (resource, target) => {
        throwIfAborted(signal);
        return this.decodeImage(pageIndex, resource, target, signal);
      },
      loadTemplatePage: async (ref) => {
        throwIfAborted(signal);
        return this.pageLoader.loadTemplatePageModel(ref, signal);
      },
      loadAnnotations: async (page) => {
        throwIfAborted(signal);
        return this.pageLoader.loadAnnotations(page, signal);
      },
      ...(this.signatureIndexPath && this.signatureLoading
        ? {
            loadSignatureStamps: async (page: PageModel) => {
              throwIfAborted(signal);
              void page;
              return this.loadSignatureStamps(pageIndex, signal);
            },
            decodeSeal: async (seal: SealImage) => {
              throwIfAborted(signal);
              return this.decodeSealImage(seal);
            },
            // 签章印章先在目标精度重采样一次再贴图，避免细笔画掩码章被页面缩放压浅。
            ...(resampleSurface
              ? {
                  createResampleRenderer: () =>
                    new H5Canvas2DRenderer({ createCanvas: resampleSurface }),
                }
              : {}),
          }
        : {}),
    };
  }

  /**
   * 取当前页的签章戳记与 Seal 元数据。
   *
   * 只读取已缓存的文档签章集合，不重复解析 XML/Seal.esl。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；透传给容器读取。
   * @returns 当前页签章戳记；无签章时为 []。
   */
  private async loadSignatureStamps(
    pageIndex: number,
    signal?: AbortSignal,
  ): Promise<readonly SignatureStampSource[]> {
    const bundle = await this.signatureService.bundle(signal);
    if (!bundle) return [];
    const result: SignatureStampSource[] = [];
    for (const signature of bundle.signatures) {
      for (const stamp of signature.stamps) {
        if (stamp.pageIndex !== pageIndex) continue;
        result.push({
          signatureId: signature.id,
          stamp,
          ...(signature.seal ? { seal: signature.seal } : {}),
        });
      }
    }
    return result;
  }

  /**
   * 解码签章图片：位图交给 `SignatureService`，矢量章转交本类的矢量渲染路径。
   *
   * @param seal Seal 图片元数据。
   * @returns 解码后的图片。
   * @throws OFDError 位图解码失败或矢量章渲染失败时。
   */
  private async decodeSealImage(seal: SealImage): Promise<DecodedImage> {
    try {
      return await this.signatureService.sealImage(seal);
    } catch (error) {
      if (error instanceof VectorSealError) return this.decodeVectorSealCached(seal);
      throw error;
    }
  }

  /**
   * 解码矢量章并按 Seal 缓存结果，避免骑缝章逐页重复渲染嵌套 OFD。
   *
   * @param seal Seal 图片元数据。
   * @returns 渲染结果；所有权归本类，关闭时释放画布。
   */
  private decodeVectorSealCached(seal: SealImage): Promise<DecodedImage> {
    const cacheKey = seal.cacheKey ?? seal;
    const cached = this.vectorSealPromises.get(cacheKey);
    if (cached) return cached;
    const promise = this.decodeVectorSeal(seal)
      .then((decoded) => {
        this.vectorSealImages.add(decoded);
        return decoded;
      })
      .catch((error: unknown) => {
        this.vectorSealPromises.delete(cacheKey);
        throw error;
      });
    this.vectorSealPromises.set(cacheKey, promise);
    return promise;
  }

  /**
   * 把 type=ofd 的内嵌 ZIP 作为独立 OFD 打开，渲染首页到离屏 canvas。
   *
   * 嵌套文档关闭签章加载，保证矢量章内部不再递归解析签章；使用独立 H5
   * 渲染器与画布，不污染父页 Canvas 状态。
   *
   * @param seal 矢量印章元数据；data 为内嵌 OFD ZIP。
   * @returns 首页渲染结果，宽度/高度单位为像素。
   * @throws OFDError ZIP/OFD 无效、无页面或画布不可用时。
   */
  private async decodeVectorSeal(seal: SealImage): Promise<DecodedImage> {
    if (!isZipData(seal.data)) {
      throw new OFDError('OFD_INVALID_PACKAGE', '矢量印章 picture.type=ofd 但数据不是 ZIP');
    }
    const nested = await OFDDocument.open({
      source: { kind: 'arraybuffer', data: seal.data },
      renderer: new H5Canvas2DRenderer(
        this.createCanvas ? { createCanvas: this.createCanvas } : undefined,
      ),
      ...(this.createCanvas ? { createCanvas: this.createCanvas } : {}),
      imageDecoders: [...this.imageDecoders],
      limits: this.limits,
      onWarning: this.documentWarningHandler,
      ...(this.fontProvider ? { fontProvider: this.fontProvider } : {}),
      ...(this.defaultFonts ? { defaultFonts: [...this.defaultFonts] } : {}),
      ...(this.supplementaryFonts ? { supplementaryFonts: [...this.supplementaryFonts] } : {}),
      ...(this.fontAliases ? { aliases: this.fontAliases } : {}),
    });
    nested.disableSignatureLoading();
    try {
      if (nested.pageCount < 1) {
        throw new OFDError('OFD_INVALID_PACKAGE', '矢量印章 OFD 没有页面');
      }
      const page = await nested.getPage(0);
      let dpi = VECTOR_SEAL_DPI;
      let width = 1;
      let height = 1;
      const pixelLimit = this.vectorSealPixelLimit();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const viewport = page.getViewport({ dpi });
        width = Math.max(1, Math.ceil(viewport.width));
        height = Math.max(1, Math.ceil(viewport.height));
        if (pixelLimit <= 0 || width * height <= pixelLimit) break;
        dpi *= Math.sqrt(pixelLimit / (width * height)) * 0.999;
      }
      if (pixelLimit > 0 && width * height > pixelLimit) {
        throw new OFDError(
          'OFD_LIMIT_EXCEEDED',
          `矢量印章 ${width}×${height} 超过像素上限 ${pixelLimit}`,
        );
      }
      const factory = new H5CanvasFactory(
        this.createCanvas ? { createCanvas: this.createCanvas } : {},
      );
      const { canvas, context } = factory.create(width, height);
      context.clearRect(0, 0, width, height);
      await page.render({
        canvasContext: context,
        viewport: { width, height, dpi },
      }).promise;
      return { width, height, data: canvas, kind: 'source' };
    } finally {
      await nested.close();
    }
  }

  /**
   * 矢量印章可用像素上限：同时受图片上限与嵌套页面画布上限约束。
   *
   * @returns 最大像素数；0 表示不限制。
   */
  private vectorSealPixelLimit(): number {
    const limits = [this.limits.maxImagePixels, this.limits.maxCanvasPixels].filter(
      (value) => value > 0,
    );
    return limits.length > 0 ? Math.min(...limits) : 0;
  }

  /** 关闭当前文档的签章加载，供矢量章嵌套文档防止递归。 */
  private disableSignatureLoading(): void {
    this.signatureLoading = false;
    this.signatureService.disable();
  }
}

/**
 * UI API 类型声明合并。
 *
 * 方法实现由后续任务落到 `OFDDocument`；本任务只冻结签名，不改变现有行为。
 */
export interface OFDDocument extends OFDDocumentApi {}

/**
 * 规范化文本输出 DPI；非有限/非正值回退 96。
 *
 * @param dpi 调用方 DPI。
 * @returns 有效 DPI。
 */
function normalizeTextDpi(dpi: number | undefined): number {
  return typeof dpi === 'number' && Number.isFinite(dpi) && dpi > 0 ? dpi : DEFAULT_DPI;
}

/**
 * 规范化文本限制；非整数/负数回退默认，0 表示不限。
 *
 * @param value 调用方限制。
 * @param fallback 默认限制。
 * @returns 非负整数限制。
 */
function normalizeTextLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 构造并发图片解码去重键：页索引 + 图片缓存键。
 *
 * @param pageIndex 页索引；-1 表示不归属任何页。
 * @param key 图片缓存键。
 * @returns 去重键。
 */
function imagePendingKey(pageIndex: number, key: ImageCacheKey): string {
  return `${pageIndex}|${key.mediaFile}|${key.width}x${key.height}`;
}

/**
 * 规范化 getPageInfos 的 start；负数返回 -1 表示空结果。
 *
 * @param start 原始起始页索引，从 0 开始。
 * @param pageCount 总页数。
 * @returns 可用的起始索引；-1 表示越界。
 */
function normalizeInfoStart(start: number | undefined, pageCount: number): number {
  if (start === undefined || !Number.isFinite(start)) return 0;
  const value = Math.trunc(start);
  if (value < 0) return -1;
  return Math.min(value, pageCount);
}

/**
 * 规范化 getPageInfos 的 count；默认剩余全部，非法/负数按 0 处理。
 *
 * @param count 原始返回页数。
 * @param remaining 从 start 到文档末尾的剩余页数。
 * @returns 实际请求页数。
 */
function normalizeInfoCount(count: number | undefined, remaining: number): number {
  if (remaining <= 0) return 0;
  if (count === undefined || !Number.isFinite(count)) return remaining;
  return Math.min(Math.max(0, Math.trunc(count)), remaining);
}

/**
 * 判断读取错误是否为取消/关闭等“终止性”错误。
 *
 * 页面尺寸、模板、附件、签章等路径会在读取失败时 warning 后回退；但取消与
 * 关闭必须上抛，不能被回退逻辑吞掉。返回非 undefined 时调用方应抛出该错误。
 *
 * @param error 原始错误。
 * @param closed 文档是否已关闭。
 * @param signal 本次读取的取消信号。
 * @returns 应上抛的 OFDError；可回退时为 undefined。
 */
function fatalReadError(
  error: unknown,
  closed: boolean,
  signal?: AbortSignal,
): OFDError | undefined {
  if (closed) return new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
  if (signal?.aborted) return createAbortError(signal.reason);
  if (isOFDError(error) && (error.code === 'OFD_ABORTED' || error.code === 'OFD_CLOSED')) {
    return error;
  }
  return undefined;
}

/**
 * 组装包级结构信息。
 *
 * @param rootInfo OFD.xml 解析结果。
 * @param documentIndex 选中文档索引。
 * @param docRoot 选中文档根目录，包内绝对路径。
 * @returns 包级结构信息；MaxUnitID 未声明时省略。
 */
function packageInfoOf(
  rootInfo: OfdRootInfo,
  documentIndex: number,
  docRoot: string,
): OfdPackageInfo {
  const maxUnitId = rootInfo.maxUnitIds[documentIndex];
  return {
    docRoot,
    ...(maxUnitId !== undefined ? { maxUnitId } : {}),
    docBodyCount: rootInfo.docBodyCount,
  };
}

/**
 * 把模型 CommonData 映射为公共摘要。
 *
 * @param document 已解码文档模型。
 * @returns 摘要字段；全部缺失时返回空对象（不写入 metadata）。
 */
function commonDataSummaryOf(document: DocumentModel): { commonData?: CommonDataSummary } {
  const commonData = document.commonData;
  if (!commonData) return {};
  const summary: CommonDataSummary = {};
  const pageArea: DocumentPageArea = {
    ...(commonData.pageArea ? { physicalBox: commonData.pageArea } : {}),
  };
  if (document.header?.pageArea) {
    if (document.header.pageArea.applicationBox) {
      pageArea.applicationBox = document.header.pageArea.applicationBox;
    }
    if (document.header.pageArea.bleedBox) pageArea.bleedBox = document.header.pageArea.bleedBox;
  }
  if (Object.keys(pageArea).length > 0) summary.pageArea = pageArea;
  if (commonData.defaultColorSpaceId) {
    summary.defaultColorSpaceId = commonData.defaultColorSpaceId;
  }
  if (document.version) summary.documentVersion = document.version;
  const dataDir = document.header?.documentRes?.[0]
    ? dirnameOf(document.header.documentRes[0])
    : undefined;
  if (dataDir) summary.dataDir = dataDir;
  return Object.keys(summary).length > 0 ? { commonData: summary } : {};
}

/**
 * 把模型 DocInfo 映射为公共 DocumentMetadata 的可选字段。
 *
 * @param info 已解码 DocInfo；无 DocInfo 时为 undefined。
 * @returns 仅包含存在字段的对象。
 */
function metadataFromDocInfo(info: DocInfo | undefined): Partial<DocumentMetadata> {
  if (!info) return {};
  const result: Partial<DocumentMetadata> = {};
  if (info.title) result.title = info.title;
  if (info.author) result.author = info.author;
  if (info.subject) result.subject = info.subject;
  if (info.abstract) result.abstract = info.abstract;
  if (info.creationDate) result.creationDate = info.creationDate;
  if (info.modDate) result.modDate = info.modDate;
  if (info.creator) result.creator = info.creator;
  if (info.creatorVersion) result.creatorVersion = info.creatorVersion;
  if (info.keywords) result.keywords = info.keywords;
  if (info.docId) result.docId = info.docId;
  if (info.customData) result.customData = info.customData;
  if (info.docUsage) result.docUsage = info.docUsage;
  return result;
}

/**
 * 空的资源定义集合；用于单个资源 XML 解析失败时保持集合顺序。
 *
 * @returns 空集合。
 */
function emptyResourceSet(): ResourceDefinitionSet {
  return {
    fonts: [],
    images: [],
    media: [],
    drawParams: [],
    compositeGraphicUnits: [],
    colorSpaces: [],
    patterns: new Map(),
  };
}

/**
 * 取错误消息。
 *
 * @param error 任意错误。
 * @returns 可读消息。
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 从显式 H5 渲染器提取 createCanvas，兼容 t56 之前只传 renderer 的宿主。
 *
 * @param renderer 宿主渲染器。
 * @returns 画布工厂；非 H5 或未注入时 undefined。
 */
function createCanvasFromRenderer(
  renderer: Renderer,
): ((width: number, height: number) => Canvas2DLike) | undefined {
  if (!(renderer instanceof H5Canvas2DRenderer)) return undefined;
  const options = (
    renderer as unknown as {
      options?: { createCanvas?: (width: number, height: number) => Canvas2DLike };
    }
  ).options;
  return options?.createCanvas;
}

/** 判断字节是否为 ZIP 头（PK\x03\x04 / PK\x05\x06 / PK\x07\x08）。 */
function isZipData(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b;
}

/**
 * 解析统一页窗口。
 *
 * 优先使用新配置 `pageWindow`；未提供时取旧配置
 * `pageModels` / `textPages` / `preparedPages` 中显式值的最小值，保持兼容。
 *
 * @param cache 宿主覆盖的缓存配置。
 * @returns 页数；0 表示不限制。
 */
function resolvePageWindow(cache: Partial<CacheOptions> | undefined): number {
  if (!cache) return DEFAULT_CACHE_OPTIONS.pageWindow;
  if (cache.pageWindow !== undefined) return normalizePageWindow(cache.pageWindow);
  const legacy: number[] = [];
  for (const value of [cache.pageModels, cache.textPages, cache.preparedPages]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      legacy.push(value);
    }
  }
  if (legacy.length === 0) return DEFAULT_CACHE_OPTIONS.pageWindow;
  return normalizePageWindow(Math.min(...legacy));
}

/**
 * 归一化页面窗口。
 *
 * @param value 页数；非法值按默认值处理。
 * @returns 页数；0 表示不限制。
 */
function normalizePageWindow(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CACHE_OPTIONS.pageWindow;
  if (value <= 0) return 0;
  return Math.floor(value);
}
