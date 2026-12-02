/**
 * OFD 文档公共入口（对应设计方案 15.1 / 16）。
 *
 * 打开阶段只读 OFD.xml / Document.xml / 页树 / 文档资源索引与注释索引，不加载页面
 * 内容或字体/图片二进制；`getPage` 按需解码页面模型与页级资源；`render` 通过
 * `preparePage`（异步 I/O）与 `drawPage`（同步绘制）完成渲染。
 *
 * 缓存与生命周期：
 * - XML / 字体字节 / 解码图片 / 页面模型分别按 `CacheOptions` 预算 LRU；
 * - 同 key 的加载用 `Map<key, Promise>` 去重，避免并发重复解析；
 * - 同一 Canvas 的渲染通过 Promise 链串行，不同 Canvas 互不阻塞；
 * - 所有包内内容都经 `VirtualContainer` 读取（默认 ZIP 容器或宿主注入的明文容器）；
 * - `close()` 幂等：先中止渲染/读取并等待，再关闭自有容器，最后释放渲染器、
 *   字体与图片句柄；宿主借用的容器不由 engine 关闭。
 */

import type { FontInput, FontProvider } from '../platform/font-provider';
import type { FontAliasTable } from '../font/aliases';
import type { ImageDecoderPlugin } from '../platform/image-decoder';
import type { VirtualContainer } from '../platform/virtual-container';
import type { Box, DecodedImage, Viewport } from '../common/types';
import type {
  ActionEvent,
  ActionInfo,
  ActionOwner,
  Annotation,
  AttachmentModel,
  ColorSpaceDef,
  DocumentModel,
  DocInfo,
  FontResource,
  ImageResource,
  MediaResource,
  PageModel,
  PageSize,
  ResourceId,
  SealImage,
  SignatureBundle,
  SignatureModel,
  TemplateRef,
} from '../model/types';
import type { DocumentResourceIndex, PageResourceScope, ResourceIndex } from '../resource/types';
import type { Canvas2DLike, CanvasRenderingContext2DLike, Renderer } from '../renderer/types';
import type { OFDWarning, WarningCollector } from '../warnings';
import type {
  CacheOptions,
  CanvasImageEncodeSource,
  EncodeImage,
  OFDOpenFromContainerOptions,
  OFDOpenOptions,
  PageImageExportOptions,
  PageImageFormat,
  PageImageMime,
  PageImageResult,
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
  SignatureStampInfo,
  SignedValueFile,
  TextContent,
  TextContentOptions,
} from './ui-types';
import type { ResolvedFont } from '../font/types';
import type { OfdRootInfo } from '../model/decode';
import type { PageAreaCandidate } from '../model/page-area';
import { decodePageAreaXml } from '../model/page-info';
import type { PageAreaInfo } from '../model/page-info';

import { DEFAULT_CACHE_OPTIONS, DEFAULT_RESOURCE_LIMITS } from './types';
import { OFDPage as OFDPageClass } from './page';
import { OFDEventBus as OFDEventBusClass, OFDInternalEventDispatcher } from './events';
import { combineAbortSignals, createAbortError, throwIfAborted, wrapError } from './render-task';
import { DEFAULT_DPI, getPageViewport } from './viewport';
import { openZipVirtualContainer } from './container';
import {
  createWarningCollector,
  createDocumentWarningHandler,
  createPageWarningHandler,
} from './warnings';
import { DisposableLruCache } from './cache';
import { isOFDError, OFDError, toOFDError } from '../errors';
import { dirnameOf } from '../container/path';
import { normalizeResourceId } from '../model/ids';
import { parseXml } from '../xml/parser';
import type { XmlNode } from '../xml/types';
import {
  decodeAnnotations,
  decodeAnnotationsIndex,
  decodeDocument,
  decodeOfdRoot,
  decodePageContent,
  decodePageResources,
} from '../model/decode';
import { resolvePageArea, applyPageArea, isValidPageArea } from '../model/page-area';
import { decodeAttachments } from '../model/attachments';
import { decodeActions } from '../model/action-decode';
import { collectPageActionGeometries } from './geometry';
import type { ActionGeometryEntry } from './geometry';
import type { ActionDecodeContext } from '../model/action-decode';
import { buildPageIndex } from '../model/navigation';
import {
  decodeSignature,
  decodeSignatureBundle,
  decodeSignaturesIndex,
  signatureIndexCandidates,
} from '../model/signature';
import {
  buildDocumentResourceIndex,
  ResourceStore,
  resourceSetToIndex,
} from '../resource/store';
import type { ResourceDefinitionSet } from '../model/types';
import { FontLibrary } from '../font/provider';
import {
  detectImageFormat,
  isWithinImagePixelLimit,
  readImageSize,
  resolveImageDecoder,
} from '../image/format';
import { H5Canvas2DRenderer, H5CanvasFactory } from '../renderer/canvas2d';
import { preparePage } from '../render/prepare';
import type {
  PreparedPageBundle,
  PreparePageLoader,
  SignatureStampSource,
} from '../render/prepare';
import { drawPage } from '../render/page';
import { collectTextPageMm, toTextPagePx } from '../render/text-content';
import type { TextPageMm } from '../render/text-content';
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

/** 页面图片导出默认 DPI。 */
const DEFAULT_EXPORT_DPI = 96;

/** 页面图片导出 JPEG/WebP 默认质量。 */
const DEFAULT_EXPORT_QUALITY = 0.92;

/** 页面级运行时：模型、资源作用域与按引用顺序解码的模板页。 */
interface PageEntry {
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

/** 文本 mm 缓存的规范化配置；不含 dpi。 */
interface TextBuildConfig {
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
  /** 共享构建结果（mm）。 */
  promise: Promise<TextPageMm>;
  /** 无 waiter 时取消构建。 */
  controller: AbortController;
  /** 当前等待方数量。 */
  waiters: number;
}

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
 * 校验解码结果尺寸与像素上限。
 *
 * @param decoded 解码结果。
 * @param maxPixels 单图像素上限。
 * @param format 图片格式。
 * @returns 原解码结果。
 * @throws OFDError 尺寸非法或超限时。
 */
function assertDecodedImage(decoded: DecodedImage, maxPixels: number, format: string): DecodedImage {
  const { width, height } = decoded;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new OFDError('OFD_IMAGE_DECODE', `${format} 图片解码结果尺寸非法：${width} × ${height}`);
  }
  if (!isWithinImagePixelLimit(width, height, maxPixels)) {
    throw new OFDError(
      'OFD_LIMIT_EXCEEDED',
      `${format} 图片 ${width}×${height} 超过像素上限 ${maxPixels}`,
    );
  }
  return decoded;
}

/** 浏览器 HTMLImageElement 的最小结构。 */
interface BrowserImageElement {
  naturalWidth: number;
  naturalHeight: number;
  width: number;
  height: number;
  src: string;
  onload: (() => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

/** 浏览器原生图片解码所需的最小全局接口。 */
interface BrowserImageGlobals {
  createImageBitmap?: (source: Blob) => Promise<{
    width: number;
    height: number;
  }>;
  document?: {
    createElement(tag: 'img'): BrowserImageElement;
  };
  Image?: new () => BrowserImageElement;
  URL?: {
    createObjectURL(blob: Blob): string;
    revokeObjectURL(url: string): void;
  };
}

/** 图片格式到 MIME 类型。 */
function mimeTypeOf(format: string): string {
  switch (format.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    default:
      return 'application/octet-stream';
  }
}

/** 浏览器原生可解码的格式（无宿主插件时的兜底）。 */
const BROWSER_NATIVE_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'gif', 'bmp']);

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
  private readonly fontLibrary: FontLibrary;
  private readonly documentWarningHandler: (warning: OFDWarning) => void;
  /** Signs/Signatures.xml 包内路径；无签章索引时 undefined，loader 不注册签章方法。 */
  private readonly signatureIndexPath: string | undefined;
  /** Document 声明但读取失败的 Annotations 索引路径；无失败时为 undefined。 */
  private readonly annotationsIndexError: string | undefined;
  /** 宿主临时画布工厂；未注入时矢量章使用浏览器默认工厂。 */
  private readonly createCanvas: ((width: number, height: number) => Canvas2DLike) | undefined;
  /** 文档级导出画布工厂；严格使用 `OFDOpenOptions.createCanvas`。 */
  private readonly exportCanvas: ((width: number, height: number) => Canvas2DLike) | undefined;
  /** 页面图片编码钩子；未注入时使用浏览器 Canvas 原生编码。 */
  private readonly encodeImage: EncodeImage | undefined;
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

  /** 已解析 XML 的 LRU（键：包内路径）。 */
  private readonly xmlCache: DisposableLruCache<string, XmlCacheEntry>;
  /** 并发 XML 读取去重。 */
  private readonly xmlPending = new Map<string, SharedLoad<XmlNode>>();
  /** 字体字节 LRU。 */
  private readonly fontBytesCache: DisposableLruCache<string, Uint8Array>;
  /** 并发字体读取去重。 */
  private readonly fontBytesPending = new Map<string, SharedLoad<Uint8Array>>();
  /** 解码图片 LRU；淘汰/关闭时释放 ImageBitmap。 */
  private readonly imageCache: DisposableLruCache<string, DecodedImage>;
  /** 并发图片解码去重。 */
  private readonly imagePending = new Map<string, SharedLoad<DecodedImage>>();
  /** 页面模型缓存；值包含资源作用域，条目数受 `cache.pageModels` 限制。 */
  private readonly pageCache: DisposableLruCache<number, SharedLoad<PageEntry>>;
  /** 并发页面加载去重。 */
  private readonly pagePending = new Map<number, SharedLoad<PageEntry>>();
  /** getPageInfos 页尺寸缓存；按页索引。 */
  private readonly pageInfoCache = new Map<number, PageInfo>();
  /** getPageInfos 并发去重。 */
  private readonly pageInfoPending = new Map<number, SharedLoad<PageInfo>>();
  /** 模板页 Area 缓存（键：Content.xml 包内路径）；只用于页尺寸回退。 */
  private readonly templateAreaCache = new Map<string, SharedLoad<Box | undefined>>();
  /** prepare 已完成的 bundle；当前每页保留一个 DPI。 */
  private readonly preparedBundles = new Map<number, { dpi: number; bundle: PreparedPageBundle }>();
  /** prepare 并发去重。 */
  private readonly preparePending = new Map<number, Promise<PreparedPageBundle>>();
  /** 文本 mm 缓存；按配置/页索引 LRU，不含 dpi。 */
  private readonly textCache: DisposableLruCache<string, TextPageMm>;
  /** 文本构建并发去重。 */
  private readonly textPending = new Map<string, TextPending>();
  /** 模板页模型缓存（键：Content.xml 包内路径）。 */
  private readonly templateCache = new Map<string, SharedLoad<PageModel>>();
  /** 页资源索引缓存（键：资源 XML 包内路径）。 */
  private readonly resourceIndexCache = new Map<string, SharedLoad<ResourceIndex>>();
  /** 注释文件缓存（键：PageAnnot 包内路径）。 */
  private readonly annotationCache = new Map<string, SharedLoad<readonly Annotation[]>>();
  /** 文档级签章集合缓存；无 Signatures.xml 时为已解析的 undefined。 */
  private signatureBundlePromise: SharedLoad<SignatureBundle | undefined> | undefined;
  /** 公开签章 XML 条目缓存；只含 XML 元数据，不读取 Seal/SignedValue。 */
  private signatureEntriesCache: readonly SignatureEntryInfo[] | undefined;
  /** 公开签章条目并发加载去重。 */
  private signatureEntriesPending: SharedLoad<readonly SignatureEntryInfo[]> | undefined;
  /** 按 SealImage.cacheKey（缺省实例）缓存印章解码结果，避免骑缝章逐页重复解码。 */
  private readonly signatureSealPromises = new Map<string | SealImage, Promise<DecodedImage>>();
  /** 本文档解码出的印章图片，关闭时释放 ImageBitmap。 */
  private readonly signatureSealImages = new Set<DecodedImage>();
  /** Attachments.xml 解码结果缓存；无附件时为已解析的空数组。 */
  private mediaResourcesCache: readonly MediaResource[] | undefined;

  /** 页 ID → 页索引映射；动作 `Goto/Dest@PageID` 解析使用。 */
  private readonly pageIdIndex: ReadonlyMap<ResourceId, number>;

  private attachmentsCache: readonly AttachmentModel[] | undefined;
  /** 公开附件元信息缓存；与 attachmentsCache 对应。 */
  private attachmentsInfoCache: readonly AttachmentInfo[] | undefined;
  /** 公开附件并发加载去重。 */
  private attachmentsPending: SharedLoad<readonly AttachmentModel[]> | undefined;

  /** 每个 Canvas 的渲染 Promise 链；同一 Canvas 串行。 */
  private readonly canvasChains = new WeakMap<Canvas2DLike, Promise<void>>();
  /** 进行中的渲染/导出 promise（close 时等待）。 */
  private readonly activeRuns = new Set<Promise<unknown>>();
  /** 进行中渲染的内部取消器（close 时中止）。 */
  private readonly activeControllers = new Set<AbortController>();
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
    this.fontLibrary = init.fontLibrary;
    this.documentWarningHandler = createDocumentWarningHandler(init.warnings);
    this.signatureIndexPath = init.signatureIndexPath;
    this.annotationsIndexError = init.annotationsIndexError;
    this.createCanvas = init.createCanvas;
    this.exportCanvas = init.exportCanvas;
    this.encodeImage = init.encodeImage;
    this.fontProvider = init.fontProvider;
    this.defaultFonts = init.defaultFonts;
    this.supplementaryFonts = init.supplementaryFonts;
    this.fontAliases = init.aliases;
    this.pageCount = init.document.pageCount;
    this.pageIdIndex = buildPageIndex(init.document.pages.map((page) => page.id));
    this.xmlCache = new DisposableLruCache<string, XmlCacheEntry>({
      maxBytes: init.cacheOptions.xmlBytes,
      sizeOf: (entry) => entry.bytes,
    });
    this.fontBytesCache = new DisposableLruCache<string, Uint8Array>({
      maxBytes: init.cacheOptions.fontBytes,
      sizeOf: (bytes) => bytes.byteLength,
    });
    this.imageCache = new DisposableLruCache<string, DecodedImage>({
      maxBytes: init.cacheOptions.imageBytes,
      sizeOf: (image) => image.width * image.height * 4,
      dispose: (image) => {
        const close = (image.data as { close?: () => void }).close;
        if (typeof close === 'function') {
          try {
            close.call(image.data);
          } catch {
            // ImageBitmap.close 失败不影响关闭流程。
          }
        }
      },
    });
    this.pageCache = new DisposableLruCache<number, SharedLoad<PageEntry>>({
      maxEntries: init.cacheOptions.pageModels,
      sizeOf: () => 1,
    });
    const textPages = init.cacheOptions.textPages;
    this.textCache = new DisposableLruCache<string, TextPageMm>({
      maxEntries:
        typeof textPages === 'number' && Number.isFinite(textPages)
          ? Math.max(0, Math.floor(textPages))
          : 4,
      sizeOf: () => 1,
    });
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
    const cacheOptions: CacheOptions = { ...DEFAULT_CACHE_OPTIONS, ...(options.cache ?? {}) };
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
          (exportOptions) => this.exportPage(pageIndex, entry.model.size, exportOptions),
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
    this.trackActiveRun(run);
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
    const result: DocumentFontResource[] = [];
    for (const font of this.documentResources.fonts.values()) {
      result.push({
        id: font.id,
        fontName: font.fontName,
        // 可选字段缺失时省略，保证 `'familyName' in resource === false`。
        ...(font.familyName !== undefined ? { familyName: font.familyName } : {}),
        charset: font.charset,
        serif: font.serif,
        bold: font.bold,
        italic: font.italic,
        fixedSize: font.fixedSize,
        ...(font.fontFile !== undefined ? { fontFile: font.fontFile } : {}),
        documentLevel: true,
      });
    }
    result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return result;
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
    this.activeControllers.add(controller);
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
        this.activeControllers.delete(controller);
      }
    })();
    this.trackActiveRun(run);
    return run;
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
    const prepared = this.preparedBundles.get(pageIndex);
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
    this.activeControllers.add(controller);
    const combined = combineAbortSignals([controller.signal, this.closeController.signal]);
    const run = (async (): Promise<PreparedPageBundle> => {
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
        this.preparedBundles.set(pageIndex, { dpi: DEFAULT_DPI, bundle });
        return bundle;
      } catch (error) {
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        throw error;
      } finally {
        combined.dispose();
        this.activeControllers.delete(controller);
      }
    })();
    this.trackActiveRun(run);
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
    const cached = this.textCache.get(key);
    if (cached) return toTextPagePx(cached, dpi);

    let pending = this.textPending.get(key);
    if (!pending) {
      pending = this.startTextBuild(pageIndex, key, config);
      this.textPending.set(key, pending);
    }
    pending.waiters += 1;
    try {
      const pageMm = await waitForAbort(pending.promise, options.signal);
      return toTextPagePx(pageMm, dpi);
    } finally {
      pending.waiters -= 1;
      if (pending.waiters <= 0) {
        // 最后一个 waiter 离开：中止无人等待的构建，并允许下一次调用重新开始。
        pending.controller.abort();
        if (this.textPending.get(key) === pending) this.textPending.delete(key);
      }
    }
  }

  /**
   * 启动共享文本构建；只在 close/无 waiter 时中止，调用方取消不污染其他 waiter。
   *
   * @param pageIndex 页索引。
   * @param key 文本 mm 缓存键（不含 dpi）。
   * @param config 规范化后的文本选项。
   * @returns 可等待的构建句柄。
   */
  private startTextBuild(pageIndex: number, key: string, config: TextBuildConfig): TextPending {
    const controller = new AbortController();
    const combined = combineAbortSignals([controller.signal, this.closeController.signal]);
    const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
    const onWarning = (code: string, message: string, objectId?: string): void => {
      const warning: OFDWarning = { code, message };
      if (objectId !== undefined) warning.objectId = objectId;
      pageWarning(warning);
    };
    const promise = (async (): Promise<TextPageMm> => {
      try {
        const entry = await this.getPageEntry(pageIndex);
        this.assertTextActive(combined.signal);
        const prepared = this.preparedBundles.get(pageIndex);
        const bundle: PreparedPageBundle =
          prepared && prepared.dpi === DEFAULT_DPI
            ? prepared.bundle
            : await preparePage({
                page: entry.model,
                resources: entry.resources,
                loader: this.createLoader(combined.signal, pageIndex),
                dpi: DEFAULT_DPI,
                strictImageCtm: this.strictImageCtm,
                signal: combined.signal,
                onWarning: pageWarning,
              });
        this.assertTextActive(combined.signal);
        const pageMm = collectTextPageMm(bundle, {
          layerOrder: config.layerOrder,
          includeChars: config.includeChars,
          includeAnnotations: config.includeAnnotations,
          includeInvisible: config.includeInvisible,
          maxTextItems: config.maxTextItems,
          maxTextChars: config.maxTextChars,
          ...(config.contentFilter !== undefined ? { contentFilter: config.contentFilter } : {}),
          pageIndex,
          signal: combined.signal,
          onWarning,
        });
        this.assertTextActive(combined.signal);
        this.textCache.set(key, pageMm);
        return pageMm;
      } catch (error) {
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        throw error;
      } finally {
        combined.dispose();
      }
    })();
    const pending: TextPending = { promise, controller, waiters: 0 };
    this.trackActiveRun(promise);
    void promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.textPending.get(key) === pending) this.textPending.delete(key);
      });
    return pending;
  }

  /**
   * 文本构建进行中检查：close 优先于取消。
   *
   * @param signal 合并后的取消信号。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private assertTextActive(signal: AbortSignal): void {
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
  }

  /**
   * 读取单页尺寸信息；按页缓存并合并并发请求。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；共享加载只影响本次等待。
   * @returns 页信息。
   */
  private getPageInfo(pageIndex: number, signal?: AbortSignal): Promise<PageInfo> {
    const cached = this.pageInfoCache.get(pageIndex);
    if (cached) return Promise.resolve(cached);
    const pending = this.pageInfoPending.get(pageIndex);
    if (pending) return pending.wait(signal);
    const load = new SharedLoad<PageInfo>(this.closeController.signal, (loadSignal) =>
      this.loadPageInfo(pageIndex, loadSignal)
        .then((info) => {
          this.pageInfoCache.set(pageIndex, info);
          return info;
        })
        .finally(() => {
          this.pageInfoPending.delete(pageIndex);
        }),
    );
    this.pageInfoPending.set(pageIndex, load);
    return load.wait(signal);
  }

  /**
   * 轻量解码页尺寸：只读 Page.xml 的 Area 与模板引用。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；透传给容器读取。
   * @returns 页信息；缺页/非法 Area 时 warning 并使用回退尺寸。
   */
  private async loadPageInfo(pageIndex: number, signal?: AbortSignal): Promise<PageInfo> {
    const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
    const ref = this.document.pages[pageIndex];
    let areaInfo: PageAreaInfo = { templates: [] };
    if (!ref?.loc) {
      pageWarning({
        code: 'W_BAD_PATH',
        message: `第 ${pageIndex} 页缺少 Content 文件，页尺寸按回退链处理`,
      });
    } else {
      try {
        const bytes = await this.containerOrThrow().read(ref.loc, {
          maxBytes: this.limits.maxXmlBytes,
          onWarning: pageWarning,
          ...(signal ? { signal } : {}),
        });
        areaInfo = decodePageAreaXml(bytes, ref.id, pageWarning);
      } catch (error) {
        const fatal = fatalReadError(error, this.closed, signal);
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
      templateAreas.push({ id: template.id, ...(area ? { area } : {}) });
    }

    const resolution = resolvePageArea({
      // 缺失/非正 Area 不参与候选，避免在模板/CommonData 回退成功时误报；
      // 只有整条回退链都失败（A4）才由 resolvePageArea 统一提示。
      ...(isValidPageArea(areaInfo.area) ? { pageArea: areaInfo.area } : {}),
      templateAreas,
      ...(this.document.commonData?.pageArea
        ? { commonDataArea: this.document.commonData.pageArea }
        : {}),
      onWarning: pageWarning,
    });
    const source =
      resolution.source === 'page'
        ? 'page'
        : resolution.source === 'template'
          ? 'template'
          : 'default';
    throwIfAborted(signal);
    return {
      index: pageIndex,
      widthMm: resolution.size.width,
      heightMm: resolution.size.height,
      ...(resolution.area.x !== 0 ? { xMm: resolution.area.x } : {}),
      ...(resolution.area.y !== 0 ? { yMm: resolution.area.y } : {}),
      source,
    };
  }

  /**
   * 只读取模板页 Area；按模板 Content.xml 路径缓存。
   *
   * @param loc 模板 Content.xml 包内路径。
   * @param signal 取消信号；透传给容器读取。
   * @returns Area；读取/解析失败时为 undefined。
   */
  private loadTemplateArea(loc: string, signal?: AbortSignal): Promise<Box | undefined> {
    const cached = this.templateAreaCache.get(loc);
    if (cached) return cached.wait(signal);
    const load = new SharedLoad<Box | undefined>(this.closeController.signal, (loadSignal) =>
      this.containerOrThrow()
        .read(loc, {
          maxBytes: this.limits.maxXmlBytes,
          onWarning: this.documentWarningHandler,
          signal: loadSignal,
        })
        .then((bytes) => decodePageAreaXml(bytes, '').area)
        .catch((error: unknown) => {
          const fatal = fatalReadError(error, this.closed, loadSignal);
          if (fatal) {
            this.templateAreaCache.delete(loc);
            throw fatal;
          }
          return undefined;
        }),
    );
    this.templateAreaCache.set(loc, load);
    return load.wait(signal);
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
   * 把 promise 加入 close 等待集合，并在完成后移除。
   *
   * @param run 进行中的异步任务。
   */
  private trackActiveRun<T>(run: Promise<T>): void {
    this.activeRuns.add(run);
    // 直接在首个 reaction 中移除：保证调用方 await 该操作后，close() 不再把它
    // 计入 abortedOperations（.finally 会晚一个微任务）。
    void run.then(
      () => {
        this.activeRuns.delete(run);
      },
      () => {
        this.activeRuns.delete(run);
      },
    );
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
    this.assertOpen();
    throwIfAborted(options.signal);
    const cached = this.attachmentsInfoCache;
    if (cached) return cached;
    const models = await this.getAttachmentModels(options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
    if (this.attachmentsInfoCache) return this.attachmentsInfoCache;
    const infos = models.map(toAttachmentInfo);
    this.attachmentsInfoCache = infos;
    return infos;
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
    this.assertOpen();
    throwIfAborted(options.signal);
    const infos = await this.getAttachments(options);
    this.assertOpen();
    throwIfAborted(options.signal);
    const matches = infos.filter((item) => item.name === name);
    if (matches.length > 1) {
      this.documentWarningHandler({
        code: 'W_DUPLICATE_RESOURCE',
        message: `附件名称重复：${JSON.stringify(name)}，返回第一个`,
        resourceId: matches[0]?.id ?? '',
      });
    }
    return matches[0];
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
    this.assertOpen();
    throwIfAborted(options.signal);
    const target = format.trim().toLowerCase();
    if (!target) return [];
    const infos = await this.getAttachments(options);
    this.assertOpen();
    throwIfAborted(options.signal);
    return infos.filter(
      (item) => item.format !== undefined && item.format.trim().toLowerCase() === target,
    );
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
    const entry = await this.findAttachment(attachmentId, options);
    if (!entry || entry.size === undefined) return undefined;
    this.assertAttachmentSizeWithinLimit(entry);
    return entry.size;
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
    const entry = await this.findAttachment(attachmentId, options);
    if (!entry) return 0;
    this.assertAttachmentSizeWithinLimit(entry);
    const maxBytes = Math.min(this.limits.maxEntryBytes, this.attachmentSizeLimit());
    const path = this.resolveAttachmentPath(entry);
    if (!path) return 0;
    const signal = options.signal;
    const combined = combineAbortSignals([signal, this.closeController.signal]);
    const run = this.streamAttachmentBytes(
      entry,
      path,
      sink,
      options.chunkSize,
      maxBytes,
      combined.signal,
    );
    this.trackActiveRun(run);
    try {
      return await run;
    } finally {
      combined.dispose();
    }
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
    const entry = await this.findAttachment(attachmentId, options);
    if (!entry) return undefined;
    this.assertAttachmentSizeWithinLimit(entry);
    const path = this.resolveAttachmentPath(entry);
    if (!path) return undefined;
    const maxBytes = Math.min(this.limits.maxEntryBytes, this.attachmentSizeLimit());
    const combined = combineAbortSignals([options.signal, this.closeController.signal]);
    const run = (async (): Promise<Uint8Array | undefined> => {
      try {
        throwIfAborted(combined.signal);
        let bytes: Uint8Array;
        try {
          bytes = await this.containerOrThrow().read(path, {
            maxBytes,
            onWarning: this.documentWarningHandler,
            signal: combined.signal,
          });
        } catch (error) {
          if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
          if (combined.signal.aborted) throw createAbortError();
          if (isOFDError(error) && error.code !== 'OFD_ENTRY_NOT_FOUND') throw error;
          this.documentWarningHandler({
            code: 'W_ATTACHMENT_RESOURCE',
            message: `附件 ${entry.id} 读取失败：${path}（${errorMessage(error)}）`,
            resourceId: entry.id,
            objectId: entry.id,
          });
          return undefined;
        }
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
        throwIfAborted(combined.signal);
        return bytes;
      } finally {
        combined.dispose();
      }
    })();
    this.trackActiveRun(run);
    return run;
  }

  /**
   * 查找附件模型。
   *
   * 未声明 Attachments 时直接返回 undefined 且不 warning；声明了索引但 ID 找不到时
   * 上报 `W_ATTACHMENT_RESOURCE`。
   *
   * @param attachmentId 附件 ID 原文。
   * @param options 取消信号。
   * @returns 附件模型；不可用时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private async findAttachment(
    attachmentId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AttachmentModel | undefined> {
    this.assertOpen();
    throwIfAborted(options.signal);
    if (!this.document.attachmentsFile) return undefined;
    const normalizedId = normalizeResourceId(attachmentId);
    const models = await this.getAttachmentModels(options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
    const entry = models.find((item) => item.id === normalizedId);
    if (!entry) {
      this.documentWarningHandler({
        code: 'W_ATTACHMENT_RESOURCE',
        message: `附件 ${JSON.stringify(attachmentId)} 不存在`,
        objectId: normalizedId || attachmentId,
      });
      return undefined;
    }
    return entry;
  }

  /**
   * 解析附件内容的包内路径。
   *
   * @param entry 附件模型。
   * @returns 包内路径；未声明 FileLoc 时 warning 并返回 undefined。
   */
  private resolveAttachmentPath(entry: AttachmentModel): string | undefined {
    const path = entry.fileLoc;
    if (path) return path;
    this.documentWarningHandler({
      code: 'W_ATTACHMENT_RESOURCE',
      message: `附件 ${entry.id} 未声明可用的 FileLoc`,
      resourceId: entry.id,
      objectId: entry.id,
    });
    return undefined;
  }

  /**
   * 单附件大小上限。
   *
   * @returns 上限，byte；`limits.maxAttachmentBytes` 未配置或非法时回退 `maxEntryBytes`。
   */
  private attachmentSizeLimit(): number {
    const configured = this.limits.maxAttachmentBytes;
    if (configured === undefined || !Number.isFinite(configured) || configured <= 0) {
      return this.limits.maxEntryBytes;
    }
    return configured;
  }

  /**
   * 按声明大小（byte）校验是否超过单附件上限；超限抛错，不读取内容。
   *
   * @param entry 附件模型。
   * @throws OFDError `OFD_LIMIT_EXCEEDED` 当声明大小超过上限时。
   */
  private assertAttachmentSizeWithinLimit(entry: AttachmentModel): void {
    if (entry.size === undefined) return;
    const limit = this.attachmentSizeLimit();
    if (entry.size > limit) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `附件 ${entry.id} 声明大小 ${entry.size} byte 超过上限 ${limit} byte`,
      );
    }
  }

  /**
   * 读取附件内容并按块回调写出。
   *
   * 容器只提供整块读取时，在内存中按 `chunkSize` 切分后顺序回调，避免调用方同时
   * 持有解码副本与容器副本；sink 抛错立即中止。
   *
   * @param entry 附件模型。
   * @param path 附件内容包内路径。
   * @param sink 分块写出回调。
   * @param chunkSize 单块字节数；非法值回退默认值。
   * @param maxBytes 读取大小上限，byte。
   * @param signal 合并后的取消信号。
   * @returns 写入字节总数，byte。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE；sink 自身错误。
   */
  private async streamAttachmentBytes(
    entry: AttachmentModel,
    path: string,
    sink: AttachmentSink,
    chunkSize: number | undefined,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<number> {
    throwIfAborted(signal);
    let bytes: Uint8Array;
    try {
      bytes = await this.containerOrThrow().read(path, {
        maxBytes,
        onWarning: this.documentWarningHandler,
        signal,
      });
    } catch (error) {
      if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
      if (signal.aborted) throw createAbortError();
      if (isOFDError(error) && error.code === 'OFD_ENTRY_NOT_FOUND') {
        this.documentWarningHandler({
          code: 'W_ATTACHMENT_RESOURCE',
          message: `附件 ${entry.id} 读取失败：${path}（${errorMessage(error)}）`,
          resourceId: entry.id,
          objectId: entry.id,
        });
        return 0;
      }
      throw error;
    }
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
    if (bytes.byteLength > maxBytes) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `附件 ${entry.id} 大小 ${bytes.byteLength} byte 超过上限 ${maxBytes} byte`,
      );
    }
    const size = normalizeAttachmentChunkSize(chunkSize);
    let written = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += size) {
      throwIfAborted(signal);
      const chunk = bytes.subarray(offset, Math.min(offset + size, bytes.byteLength));
      await sink(chunk);
      written += chunk.byteLength;
    }
    return written;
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
    this.assertOpen();
    throwIfAborted(options.signal);
    const cached = this.mediaResourcesCache;
    if (cached) return cached;
    const limit = normalizeMediaResourceCountLimit(this.limits.maxMediaResourceCount);
    const collected = [...this.documentResources.media.values()].sort((a, b) =>
      compareResourceIds(a.id, b.id),
    );
    const kept = limit > 0 ? collected.slice(0, limit) : collected;
    if (collected.length > kept.length) {
      this.documentWarningHandler({
        code: 'W_MEDIA_LIMIT',
        message: `音视频资源 ${collected.length} 个超过上限 ${limit} 个，多余声明被忽略`,
      });
    }
    const result: readonly MediaResource[] = kept.map((item) => fillMediaSize(item, this.container));
    this.mediaResourcesCache = result;
    this.dispatcher.emit('media:index:end', { count: result.length });
    return result;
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
    const found = await this.findMediaResource(resourceId, options);
    return found ? fillMediaSize(found, this.container) : undefined;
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
    const found = await this.findMediaResource(resourceId, options);
    if (!found) return undefined;
    const maxBytes = this.mediaSizeLimit(options.maxBytes);
    const path = found.mediaFile;
    const container = this.containerOrThrow();
    const declared = container.stat(path)?.size;
    if (declared !== undefined && declared > maxBytes) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `音视频资源 ${found.id} 声明大小 ${declared} byte 超过上限 ${maxBytes} byte`,
      );
    }
    // 容器读取同时受打开时的 maxEntryBytes 限制，媒体读取需显式放宽到本次生效上限。
    const readMaxBytes = Math.max(
      maxBytes,
      Number.isFinite(this.limits.maxEntryBytes) ? this.limits.maxEntryBytes : 0,
    );
    const combined = combineAbortSignals([options.signal, this.closeController.signal]);
    const run = (async (): Promise<Uint8Array | undefined> => {
      try {
        throwIfAborted(combined.signal);
        let bytes: Uint8Array;
        try {
          bytes = await container.read(path, {
            maxBytes: readMaxBytes,
            onWarning: this.documentWarningHandler,
            signal: combined.signal,
          });
        } catch (error) {
          if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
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
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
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
    })();
    this.trackActiveRun(run);
    return run;
  }

  /**
   * 在资源作用域内查找音视频资源。
   *
   * 查找顺序：给定 `pageIndex` 时为「页级 → 模板级 → 文档级」；未给定页索引时先查
   * 「文档 → 公共」，未命中再回退到任意页资源并上报 `W_MEDIA_SCOPE_AMBIGUOUS`。
   *
   * @param resourceId 资源 ID 原文。
   * @param options 取消信号与来源页索引。
   * @returns 音视频资源；不存在或类型不符时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_PAGE_NOT_FOUND。
   */
  private async findMediaResource(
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
      const entry = await this.getPageEntry(pageIndex, options.signal);
      this.assertOpen();
      throwIfAborted(options.signal);
      return entry.resources.getMedia(normalizedId);
    }
    const direct = this.documentResources.media.get(normalizedId);
    if (direct) return direct;
    const fallback = await this.findMediaInPageResources(normalizedId, options.signal);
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
   * @throws OFDError OFD_ABORTED / OFD_CLOSED。
   */
  private async findMediaInPageResources(
    normalizedId: ResourceId,
    signal?: AbortSignal,
  ): Promise<MediaResource | undefined> {
    for (let index = 0; index < this.pageCount; index += 1) {
      throwIfAborted(signal);
      let entry: PageEntry;
      try {
        entry = await this.getPageEntry(index, signal);
      } catch (error) {
        const fatal = fatalReadError(error, this.closed, signal);
        if (fatal) throw fatal;
        continue;
      }
      const found = entry.resources.getMedia(normalizedId);
      if (found) return found;
    }
    return undefined;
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
   * 单次音视频读取上限。
   *
   * @param override 调用方覆盖值，byte；省略或非法时忽略。
   * @returns 上限，byte；`maxMediaBytes` 未配置或非法时回退 256 MiB，取与覆盖值的较小者。
   */
  private mediaSizeLimit(override: number | undefined): number {
    const configured = normalizePositive(this.limits.maxMediaBytes, DEFAULT_MEDIA_BYTES);
    if (override === undefined) return configured;
    const requested = normalizePositive(override, configured);
    return Math.min(configured, requested);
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
    return this.document.actions ?? [];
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
    this.assertPageIndex(pageIndex);
    const entry = await this.getPageEntry(pageIndex, options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
    return entry.actions;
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
    this.assertPageIndex(pageIndex);
    const entry = await this.getPageEntry(pageIndex, options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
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
    let nodes: readonly OutlineNode[] = this.document.outlines ?? [];
    let node: OutlineNode | undefined;
    for (const index of path) {
      node = nodes[index];
      if (!node) return [];
      nodes = node.children;
    }
    return node?.actions ?? [];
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
    this.assertPageIndex(pageIndex);
    const entry = await this.getPageEntry(pageIndex, options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
    return collectPageActionGeometries(
      entry.model,
      entry.actions,
      entry.objectActions,
      entry.pathActions,
      options.dpi,
    );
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
    const pageActions = await this.getPageActions(pageIndex, options);
    const entry = await this.getPageEntry(pageIndex, options.signal);
    this.assertOpen();
    throwIfAborted(options.signal);
    const result: ActionInfo[] = pageActions.filter((action) => action.event === event);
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
   * 构造动作解码上下文。
   *
   * 资源存在性按文档级索引校验（页级声明在页面解码阶段已并入页作用域，且此处的
   * 校验只用于「引用的资源缺失」提示，不承担作用域解析）。
   *
   * @param onWarning warning 回调。
   * @returns 动作解码上下文。
   */
  private actionDecodeContext(onWarning: (warning: OFDWarning) => void): ActionDecodeContext {
    return {
      pageIndex: this.pageIdIndex,
      onWarning,
      maxActionsPerNode: normalizeActionsPerNode(this.limits.maxActionsPerNode),
      hasResource: (resourceId: ResourceId) =>
        this.documentResources.images.has(resourceId) ||
        this.documentResources.media.has(resourceId),
    };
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
    const cached = this.signatureEntriesCache;
    if (cached) return cached;
    if (!this.signatureIndexPath) {
      this.signatureEntriesCache = [];
      return [];
    }
    let pending = this.signatureEntriesPending;
    if (!pending) {
      pending = new SharedLoad<readonly SignatureEntryInfo[]>(
        this.closeController.signal,
        (loadSignal) => this.loadSignatureEntries(loadSignal),
      );
      this.signatureEntriesPending = pending;
      this.trackActiveRun(pending.promise);
      void pending.promise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.signatureEntriesPending === pending) this.signatureEntriesPending = undefined;
        });
    }
    return pending.wait(options.signal);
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
    const entries = await this.getSignatureEntries(options);
    this.assertOpen();
    throwIfAborted(options.signal);
    const normalizedId = normalizeResourceId(signatureId);
    const entry = entries.find((item) => item.id === normalizedId);
    if (!entry || !entry.hasSignedValue || !entry.signedValuePath) return undefined;
    const path = entry.signedValuePath;
    const combined = combineAbortSignals([options.signal, this.closeController.signal]);
    const run = (async (): Promise<SignedValueFile | undefined> => {
      try {
        throwIfAborted(combined.signal);
        let bytes: Uint8Array;
        try {
          bytes = await this.readSignatureFile(path, combined.signal);
        } catch (error) {
          if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
          if (combined.signal.aborted) throw createAbortError();
          if (
            isOFDError(error) &&
            (error.code === 'OFD_LIMIT_EXCEEDED' || error.code === 'OFD_INVALID_PACKAGE')
          ) {
            throw error;
          }
          this.documentWarningHandler({
            code: 'W_SIGNATURE_RESOURCE',
            message: `签章 ${entry.id} 的 SignedValue 读取失败：${path}（${errorMessage(error)}）`,
            resourceId: entry.id,
            objectId: entry.id,
          });
          return undefined;
        }
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
        throwIfAborted(combined.signal);
        return { signatureId: entry.id, path, data: bytes, byteLength: bytes.byteLength };
      } finally {
        combined.dispose();
      }
    })();
    this.trackActiveRun(run);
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
    const abortedOperations = this.activeRuns.size;
    this.closeController.abort();
    for (const controller of this.activeControllers) controller.abort();
    // 等待已开始的渲染结束（取消后通常在下一个对象/I/O 边界退出）。
    await Promise.allSettled([...this.activeRuns]);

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
    this.fontLibrary.dispose();
    this.xmlCache.clear();
    this.xmlPending.clear();
    this.fontBytesCache.clear();
    this.fontBytesPending.clear();
    this.imageCache.clear();
    this.imagePending.clear();
    this.signatureSealPromises.clear();
    for (const image of this.signatureSealImages) {
      const close = (image.data as { close?: () => void }).close;
      if (typeof close === 'function') {
        try {
          close.call(image.data);
        } catch {
          // 印章 ImageBitmap.close 失败不影响关闭流程。
        }
      }
    }
    this.signatureSealImages.clear();
    this.signatureBundlePromise = undefined;
    this.signatureEntriesCache = undefined;
    this.signatureEntriesPending = undefined;
    this.attachmentsCache = undefined;
    this.attachmentsInfoCache = undefined;
    this.attachmentsPending = undefined;
    this.pageCache.clear();
    this.pagePending.clear();
    this.pageInfoCache.clear();
    this.pageInfoPending.clear();
    this.templateAreaCache.clear();
    this.preparedBundles.clear();
    this.preparePending.clear();
    this.textCache.clear();
    this.textPending.clear();
    this.templateCache.clear();
    this.resourceIndexCache.clear();
    this.annotationCache.clear();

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
    const previous = this.canvasChains.get(canvas) ?? Promise.resolve();
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const combined = combineAbortSignals([taskSignal, controller.signal, this.closeController.signal]);

    const run = (async (): Promise<void> => {
      try {
        this.assertOpen();
        this.validateRenderParams(pageIndex, params);
        throwIfAborted(combined.signal);
        const entry = await this.getPageEntry(pageIndex, combined.signal);
        throwIfAborted(combined.signal);
        const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
        const prepared = this.preparedBundles.get(pageIndex);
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
        combined.dispose();
        this.activeControllers.delete(controller);
      }
    })();

    // 同一 Canvas 串行：前一个任务失败也继续执行后一个（失败由各自 promise 承担）。
    const chain = previous.catch(() => undefined).then(() => run);
    this.canvasChains.set(canvas, chain);
    this.activeRuns.add(chain);
    // 在首个 reaction 中移除活动记录，close() 的 abortedOperations 不把已完成
    // 的渲染算作被中止；同时清理该 Canvas 的链引用。
    const releaseChain = (): void => {
      this.activeRuns.delete(chain);
      if (this.canvasChains.get(canvas) === chain) this.canvasChains.delete(canvas);
    };
    void chain.then(releaseChain, releaseChain);
    await chain;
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
   * 导出整页图片（被 `OFDPage.exportImage` 调用）。
   *
   * 导出使用独立的离屏画布与页面渲染管线，不经过宿主主 Canvas；导出期间
   * 注册到 activeRuns，`close()` 会中止并等待本次导出结束。
   *
   * @param pageIndex 页索引。
   * @param pageSize 页尺寸，单位 mm。
   * @param options 导出参数。
   * @returns 编码后的图片结果。
   */
  private exportPage(
    pageIndex: number,
    pageSize: PageSize,
    options: PageImageExportOptions,
  ): Promise<PageImageResult> {
    this.assertOpen();
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const combined = combineAbortSignals([
      options?.signal,
      controller.signal,
      this.closeController.signal,
    ]);
    const run = (async (): Promise<PageImageResult> => {
      try {
        return await this.runExportPage(pageIndex, pageSize, options, combined.signal);
      } catch (error) {
        // close 与导出竞争时以 OFD_CLOSED 结束，不返回编码结果。
        if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
        throw error;
      } finally {
        combined.dispose();
        this.activeControllers.delete(controller);
      }
    })();
    this.activeRuns.add(run);
    void run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.activeRuns.delete(run);
    });
    return run;
  }

  /**
   * 执行整页导出：创建画布、填背景、渲染并编码。
   *
   * @param pageIndex 页索引。
   * @param pageSize 页尺寸，单位 mm。
   * @param options 导出参数。
   * @param signal 合并后的取消信号。
   * @returns 编码后的图片结果。
   */
  private async runExportPage(
    pageIndex: number,
    pageSize: PageSize,
    options: PageImageExportOptions,
    signal: AbortSignal,
  ): Promise<PageImageResult> {
    this.assertExportActive(signal);
    const exportOptions = options ?? {};
    const dpi = normalizeExportDpi(exportOptions.dpi);
    const format = normalizeExportFormat(exportOptions.format);
    const quality = normalizeExportQuality(exportOptions.quality, format);
    const rotation = this.resolveExportRotation(pageIndex, exportOptions.rotation);
    const viewport = getPageViewport(pageSize, { dpi });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const swapped = rotation === 90 || rotation === 270;
    const outputWidth = swapped ? height : width;
    const outputHeight = swapped ? width : height;
    if (
      this.limits.maxCanvasPixels > 0 &&
      outputWidth * outputHeight > this.limits.maxCanvasPixels
    ) {
      throw new OFDError(
        'OFD_CANVAS_TOO_LARGE',
        `导出画布 ${outputWidth}×${outputHeight} 超过画布像素上限 ${this.limits.maxCanvasPixels}`,
      );
    }

    const source = this.createExportSurface(width, height);
    const background = resolveExportBackground(source.context, exportOptions.background, format);
    fillExportBackground(source.context, width, height, background);

    // 导出过滤只来自本次导出选项：不记忆页面最近一次 render 用的过滤。
    const contentFilter = exportOptions.contentFilter;
    await this.renderPage(
      pageIndex,
      {
        canvasContext: source.context,
        viewport: { width: viewport.width, height: viewport.height, dpi },
        ...(contentFilter !== undefined ? { contentFilter } : {}),
        signal,
      },
      signal,
    );
    this.assertExportActive(signal);

    let finalCanvas = source.canvas;
    if (rotation !== 0) {
      // 先绘制到原始方向画布，再旋转换向到输出画布；背景在旋转后重新铺满，避免角部黑边。
      const rotated = this.createExportSurface(outputWidth, outputHeight);
      fillExportBackground(rotated.context, outputWidth, outputHeight, background);
      rotated.context.save();
      applyExportRotation(
        rotated.context,
        rotation,
        outputWidth,
        outputHeight,
      );
      rotated.context.drawImage(source.canvas, 0, 0, width, height);
      rotated.context.restore();
      this.assertExportActive(signal);
      finalCanvas = rotated.canvas;
    }

    const data = await this.encodeExportCanvas(finalCanvas, format, quality);
    this.assertExportActive(signal);
    return {
      data,
      mime: mimeOfPageImageFormat(format),
      width: outputWidth,
      height: outputHeight,
      dpi,
    };
  }

  /**
   * 解析导出旋转；非法值 warning 后回退 0。
   *
   * @param pageIndex 页索引。
   * @param rotation 调用方旋转值。
   * @returns 0/90/180/270。
   */
  private resolveExportRotation(
    pageIndex: number,
    rotation: PageImageExportOptions['rotation'],
  ): ExportRotation {
    if (rotation === undefined) return 0;
    if (rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270) {
      return rotation;
    }
    createPageWarningHandler(this.warnings, pageIndex)({
      code: 'W_BAD_NUMBER',
      message: `导出旋转 ${String(rotation)} 非法，已回退 0`,
      // 使用独立 objectId，避免与页面解析阶段的 W_BAD_NUMBER 去重。
      objectId: 'exportImage.rotation',
    });
    return 0;
  }

  /**
   * 创建并校验导出画布。
   *
   * @param width 画布宽，设备像素。
   * @param height 画布高，设备像素。
   * @returns 画布与 2D 上下文。
   * @throws OFDError 创建失败或尺寸不符。
   */
  private createExportSurface(
    width: number,
    height: number,
  ): { canvas: Canvas2DLike; context: CanvasRenderingContext2DLike } {
    let entry: { canvas: Canvas2DLike; context: CanvasRenderingContext2DLike };
    try {
      const factory = new H5CanvasFactory(
        this.exportCanvas ? { createCanvas: this.exportCanvas } : {},
      );
      entry = factory.create(width, height);
    } catch (error) {
      throw wrapError(error, 'OFD_RENDERER_UNSUPPORTED', '页面图片导出创建画布失败');
    }
    const { canvas } = entry;
    if (canvas.width !== width || canvas.height !== height) {
      throw new OFDError(
        'OFD_CANVAS_SIZE_MISMATCH',
        `导出画布尺寸 ${canvas.width}×${canvas.height} 与请求 ${width}×${height} 不符`,
      );
    }
    return entry;
  }

  /**
   * 编码整页画布：优先取文档级 encodeImage，其次浏览器 Canvas 原生入口。
   *
   * @param canvas 已绘制的整页画布。
   * @param format 输出格式。
   * @param quality 规范化后的质量；PNG 固定为 1。
   * @returns 非空编码字节。
   */
  private async encodeExportCanvas(
    canvas: Canvas2DLike,
    format: PageImageFormat,
    quality: number,
  ): Promise<Uint8Array> {
    const source = canvas as CanvasImageEncodeSource;
    const mime = mimeOfPageImageFormat(format);
    if (this.encodeImage) {
      try {
        return ensureEncodedBytes(
          await this.encodeImage(source, format, quality),
          'encodeImage 返回无效图片',
        );
      } catch (error) {
        throw encodeExportError('页面图片编码失败', error);
      }
    }
    if (typeof source.convertToBlob === 'function') {
      try {
        const blob = await source.convertToBlob({ type: mime, quality });
        return await blobToBytes(blob);
      } catch (error) {
        throw encodeExportError('convertToBlob 编码失败', error);
      }
    }
    if (typeof source.toBlob === 'function') {
      try {
        const blob = await new Promise<Blob | null>((resolve, reject) => {
          try {
            source.toBlob!((value) => resolve(value), mime, quality);
          } catch (error) {
            reject(error);
          }
        });
        return await blobToBytes(blob);
      } catch (error) {
        throw encodeExportError('toBlob 编码失败', error);
      }
    }
    throw encodeExportError('页面图片导出缺少编码器：请注入 OFDOpenOptions.encodeImage');
  }

  /**
   * 断言导出仍可继续；close 优先于取消上报 OFD_CLOSED。
   *
   * @param signal 合并后的取消信号。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private assertExportActive(signal: AbortSignal): void {
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
    throwIfAborted(signal);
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
        return this.loadFontFaces(resources, signal);
      },
      decodeImage: async (resource) => {
        throwIfAborted(signal);
        return this.decodeImage(resource, signal);
      },
      loadTemplatePage: async (ref) => {
        throwIfAborted(signal);
        return this.loadTemplatePageModel(ref, signal);
      },
      loadAnnotations: async (page) => {
        throwIfAborted(signal);
        return this.loadAnnotations(page, signal);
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
              return this.decodeSeal(seal);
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
   * 加载页级资源作用域与模板页。
   *
   * @param pageIndex 页索引。
   * @param signal 取消信号；共享加载只影响本次等待。
   * @returns 页面运行时。
   */
  private async getPageEntry(pageIndex: number, signal?: AbortSignal): Promise<PageEntry> {
    const cached = this.pageCache.get(pageIndex);
    if (cached) return cached.wait(signal);
    const pending = this.pagePending.get(pageIndex);
    if (pending) return pending.wait(signal);

    const load = new SharedLoad<PageEntry>(this.closeController.signal, (loadSignal) =>
      this.loadPageEntry(pageIndex, loadSignal)
        .catch((error: unknown) => {
          this.pageCache.delete(pageIndex);
          throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `第 ${pageIndex} 页加载失败`);
        })
        .finally(() => {
          this.pagePending.delete(pageIndex);
        }),
    );
    this.pagePending.set(pageIndex, load);
    this.pageCache.set(pageIndex, load);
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
    const ref = this.document.pages[pageIndex];
    if (!ref || !ref.loc) {
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `第 ${pageIndex} 页缺少 Content 文件`);
    }
    const pageWarning = createPageWarningHandler(this.warnings, pageIndex);
    const objectActions = new Map<ResourceId, readonly ActionInfo[]>();
    const pathActions = new Map<string, readonly ActionInfo[]>();
    const root = await this.readXml(ref.loc, pageWarning, signal);
    let model = decodePageContent(root, ref.id, ref.loc, {
      ...this.decodeOptions(pageWarning),
      collectActions: (node, path, objectId) => {
        const actions = decodeActions(
          node,
          objectId ? { kind: 'object', pageIndex, objectId } : { kind: 'object', pageIndex },
          this.actionDecodeContext(pageWarning),
        );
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
        const fatal = fatalReadError(error, this.closed, signal);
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
    const resolution = resolvePageArea({
      // 与 getPageInfos 同一口径：仅有效页 Area 参与回退，缺失/非正不提前 warning。
      ...(isValidPageArea(model.area) ? { pageArea: model.area } : {}),
      templateAreas,
      ...(this.document.commonData?.pageArea
        ? { commonDataArea: this.document.commonData.pageArea }
        : {}),
      onWarning: pageWarning,
    });
    model = applyPageArea(model, resolution);

    // 注释文件：DocumentModel.pageAnnotIndex 按页 ID 索引。
    const annotationFile = this.document.pageAnnotIndex[model.id];
    if (annotationFile) model = { ...model, annotationFile };
    if (!annotationFile && this.annotationsIndexError) {
      pageWarning({
        code: 'W_ANNOT_EMPTY',
        message: `注释索引 ${this.annotationsIndexError} 读取失败，本页注释已跳过`,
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
    const resources = this.resourceStore.createPageScope({
      page: model,
      document: this.documentResources,
      pageResources,
      templateResources,
      onWarning: pageWarning,
    });
    const actions = decodeActions(
      root,
      { kind: 'page', pageIndex },
      this.actionDecodeContext(pageWarning),
    );
    if (actions.length > 0) {
      this.dispatcher.emit('action:page:end', { pageIndex, count: actions.length });
    }
    return { model, resources, templates: decodedTemplates, actions, objectActions, pathActions };
  }

  /**
   * 解析模板引用的内容文件路径。
   *
   * 文档模板表（TemplatePage/BaseLoc）可能指向目录（标准写法）或直接指向 XML；
   * 先按目录拼 `Content.xml`，不存在时回退到 BaseLoc 本身。
   *
   * @param ref 模板引用。
   * @returns 模板 Content.xml 的包内路径；无法解析时为 undefined。
   */
  private templateContentLoc(ref: TemplateRef): string | undefined {
    if (ref.loc) return ref.loc;
    const baseLoc = this.document.templatePages[ref.id]?.baseLoc;
    if (!baseLoc) return undefined;
    const normalized = baseLoc.replace(/\/+$/, '');
    if (/\.xml$/i.test(normalized)) return normalized;
    const candidate = normalized ? `${normalized}/Content.xml` : 'Content.xml';
    const container = this.containerOrThrow();
    if (container.has(normalized) && !container.has(candidate)) return normalized;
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
    return loc ? { ...ref, loc } : ref;
  }

  /**
   * 解码模板页 Content.xml；按路径缓存。
   *
   * @param ref 模板引用。
   * @param signal 取消信号；透传给容器读取。
   * @returns 模板页模型。
   * @throws OFD_ENTRY_NOT_FOUND 模板文件缺失/路径无法解析。
   */
  private loadTemplatePageModel(ref: TemplateRef, signal?: AbortSignal): Promise<PageModel> {
    const loc = this.templateContentLoc(ref);
    if (!loc) {
      return Promise.reject(
        new OFDError('OFD_ENTRY_NOT_FOUND', `模板页 ${ref.id} 缺少 BaseLoc`),
      );
    }
    const cached = this.templateCache.get(loc);
    if (cached) return cached.wait(signal);
    const load = new SharedLoad<PageModel>(this.closeController.signal, (loadSignal) =>
      (async (): Promise<PageModel> => {
        const root = await this.readXml(loc, this.documentWarningHandler, loadSignal);
        const model = decodePageContent(root, ref.id, loc, this.decodeOptions(this.documentWarningHandler));
        return { ...model, templates: model.templates.map((template) => this.withTemplateLoc(template)) };
      })().catch((error: unknown) => {
        this.templateCache.delete(loc);
        throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `模板页 ${ref.id} 解析失败`);
      }),
    );
    this.templateCache.set(loc, load);
    return load.wait(signal);
  }

  /**
   * 读取并解码一个资源 XML；按路径缓存索引。
   *
   * @param path 资源 XML 包内路径。
   * @param onWarning warning 回调。
   * @param signal 取消信号；透传给容器读取。
   * @returns 资源索引。
   */
  private loadResourceIndex(
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<ResourceIndex> {
    const cached = this.resourceIndexCache.get(path);
    if (cached) return cached.wait(signal);
    const load = new SharedLoad<ResourceIndex>(this.closeController.signal, (loadSignal) =>
      (async (): Promise<ResourceIndex> => {
        const root = await this.readXml(path, onWarning, loadSignal);
        const set = decodePageResources(root, path, this.decodeOptions(onWarning));
        return resourceSetToIndex(set);
      })().catch((error: unknown) => {
        this.resourceIndexCache.delete(path);
        throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `资源文件 ${path} 解析失败`);
      }),
    );
    this.resourceIndexCache.set(path, load);
    return load.wait(signal);
  }

  /**
   * 加载页面注释（PageAnnot）；按文件路径缓存。
   *
   * @param page 页面模型。
   * @param signal 取消信号；透传给容器读取。
   * @returns 注释数组；无注释时为空。
   */
  private loadAnnotations(page: PageModel, signal?: AbortSignal): Promise<readonly Annotation[]> {
    const path = page.annotationFile;
    if (!path) return Promise.resolve([]);
    const cached = this.annotationCache.get(path);
    if (cached) return cached.wait(signal);
    const pageIds = this.document.pages.map((ref) => ref.id);
    const load = new SharedLoad<readonly Annotation[]>(this.closeController.signal, (loadSignal) =>
      (async (): Promise<readonly Annotation[]> => {
        const root = await this.readXml(path, this.documentWarningHandler, loadSignal);
        return decodeAnnotations(root, pageIds, this.decodeOptions(this.documentWarningHandler));
      })().catch((error: unknown) => {
        this.annotationCache.delete(path);
        throw wrapError(error, 'OFD_ENTRY_NOT_FOUND', `注释文件 ${path} 解析失败`);
      }),
    );
    this.annotationCache.set(path, load);
    return load.wait(signal);
  }

  /**
   * 获取附件模型；无 Attachments.xml 时缓存空数组，多个调用方共享加载。
   *
   * @param signal 调用方取消信号；只影响本次等待，不取消共享加载。
   * @returns 附件模型，保持 XML 顺序。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private async getAttachmentModels(
    signal?: AbortSignal,
  ): Promise<readonly AttachmentModel[]> {
    const cached = this.attachmentsCache;
    if (cached) return cached;
    if (!this.document.attachmentsFile) {
      this.attachmentsCache = [];
      return [];
    }
    let pending = this.attachmentsPending;
    if (!pending) {
      pending = new SharedLoad<readonly AttachmentModel[]>(this.closeController.signal, (loadSignal) =>
        this.loadAttachments(loadSignal),
      );
      this.attachmentsPending = pending;
      this.trackActiveRun(pending.promise);
      void pending.promise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.attachmentsPending === pending) this.attachmentsPending = undefined;
        });
    }
    return pending.wait(signal);
  }

  /**
   * 读取并解析 Attachments.xml；索引缺失/损坏只 warning 并返回空数组。
   *
   * @param signal 取消信号；透传给容器读取。
   * @returns 附件模型；无附件或读取失败时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private async loadAttachments(signal?: AbortSignal): Promise<readonly AttachmentModel[]> {
    const path = this.document.attachmentsFile;
    if (!path) return [];
    let root: XmlNode;
    try {
      root = await this.readXml(path, this.documentWarningHandler, signal);
    } catch (error) {
      const fatal = fatalReadError(error, this.closed, signal);
      if (fatal) throw fatal;
      this.documentWarningHandler({
        code: 'W_ATTACHMENT_RESOURCE',
        message: `附件索引 ${path} 加载失败：${errorMessage(error)}`,
        objectId: path,
      });
      this.attachmentsCache = [];
      return [];
    }
    if (this.closed) throw new OFDError('OFD_CLOSED', '文档已关闭');
    const result = decodeAttachments(root, path, {
      onWarning: this.documentWarningHandler,
    });
    this.attachmentsCache = result;
    return result;
  }

  /**
   * 加载公开签章 XML 条目；只读 XML，不触发 Seal/SignedValue 解码。
   *
   * 索引读取失败时 warning 后返回空；单条 Signature.xml 失败时跳过该条。
   * 结果在成功时写入 `signatureEntriesCache`，由 close 清理。
   *
   * @param signal 取消信号；透传给容器读取。
   * @returns 按 Signatures.xml 顺序的签章条目。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  private async loadSignatureEntries(signal?: AbortSignal): Promise<readonly SignatureEntryInfo[]> {
    const indexFilePath = this.signatureIndexPath;
    if (!indexFilePath) return [];
    this.assertOpen();
    let indexRoot: XmlNode;
    try {
      indexRoot = await this.readXml(indexFilePath, this.documentWarningHandler, signal);
    } catch (error) {
      const fatal = fatalReadError(error, this.closed, signal);
      if (fatal) throw fatal;
      this.documentWarningHandler({
        code: 'W_BAD_NUMBER',
        message: `签章索引 ${indexFilePath} 加载失败：${errorMessage(error)}`,
        objectId: indexFilePath,
      });
      this.signatureEntriesCache = [];
      return [];
    }
    this.assertOpen();
    const entries = decodeSignaturesIndex(indexRoot, indexFilePath, {
      onWarning: this.documentWarningHandler,
    });
    const pageIds = this.document.pages.map((page) => page.id);
    const result: SignatureEntryInfo[] = [];
    for (const entry of entries) {
      this.assertOpen();
      let model: SignatureModel;
      try {
        const bytes = await this.readSignatureFile(entry.baseLoc, signal);
        this.assertOpen();
        model = decodeSignature(parseXml(bytes), entry.baseLoc, {
          id: entry.id,
          type: entry.type,
          pageIds,
          onWarning: this.documentWarningHandler,
        });
      } catch (error) {
        const fatal = fatalReadError(error, this.closed, signal);
        if (fatal) throw fatal;
        this.documentWarningHandler({
          code: 'W_BAD_NUMBER',
          message: `Signature ${entry.id} 读取/解析失败：${errorMessage(error)}`,
          objectId: entry.id,
          resourceId: entry.id,
        });
        continue;
      }
      const stamps: SignatureStampInfo[] = model.stamps.map((stamp) => {
        const info: SignatureStampInfo = {
          pageId: stamp.pageId,
          boundary: { ...stamp.boundary },
        };
        if (stamp.id !== undefined) info.id = stamp.id;
        if (stamp.pageIndex !== undefined) info.pageIndex = stamp.pageIndex;
        if (stamp.clip) info.clip = { ...stamp.clip };
        return info;
      });
      const info: SignatureEntryInfo = {
        id: model.id,
        type: model.type,
        baseLoc: model.baseLoc,
        references: model.references.map((reference) => ({ fileRef: reference.fileRef })),
        stamps,
        hasSignedValue: model.hasSignedValue,
      };
      if (model.provider) info.provider = { ...model.provider };
      if (model.signatureDateTime !== undefined) info.signatureDateTime = model.signatureDateTime;
      if (model.signedValuePath !== undefined) info.signedValuePath = model.signedValuePath;
      result.push(info);
    }
    this.signatureEntriesCache = result;
    return result;
  }

  /**
   * 加载文档签章集合；按文档缓存，无 Signatures.xml 时返回 undefined。
   *
   * 索引/Signature 损坏只 warning 并返回 undefined，不阻断页面打开或渲染。
   *
   * @param signal 取消信号；透传给容器读取。
   * @returns 签章集合；无签章或加载失败时为 undefined。
   */
  private getSignatureBundle(signal?: AbortSignal): Promise<SignatureBundle | undefined> {
    if (!this.signatureIndexPath || !this.signatureLoading) return Promise.resolve(undefined);
    if (this.signatureBundlePromise) return this.signatureBundlePromise.wait(signal);
    const indexFilePath = this.signatureIndexPath;
    const pageIds = this.document.pages.map((ref) => ref.id);
    const load = new SharedLoad<SignatureBundle | undefined>(
      this.closeController.signal,
      (loadSignal) =>
        (async (): Promise<SignatureBundle> => {
          const root = await this.readXml(indexFilePath, this.documentWarningHandler, loadSignal);
          return decodeSignatureBundle(
            {
              index: root,
              indexFilePath,
              pageIds,
              readFile: (path) => this.readSignatureFile(path, loadSignal),
            },
            { onWarning: this.documentWarningHandler, pageIds },
          );
        })().catch((error: unknown) => {
          const fatal = fatalReadError(error, this.closed, loadSignal);
          if (fatal) {
            this.signatureBundlePromise = undefined;
            throw fatal;
          }
          this.documentWarningHandler({
            code: 'W_BAD_NUMBER',
            message: `签章索引 ${indexFilePath} 加载失败：${errorMessage(error)}`,
          });
          return undefined;
        }),
      // 签章集合是文档级共享数据：某一轮页面渲染取消后继续加载，避免取消途中
      // 把缺少 Seal 的半成品集合写入缓存。
      { abortWhenUnused: false },
    );
    this.signatureBundlePromise = load;
    return load.wait(signal);
  }

  /**
   * 读取签章相关条目：Signature.xml 受 XML 上限约束，Seal.esl 受条目上限约束。
   *
   * @param path 包内路径。
   * @param signal 取消信号；透传给容器读取。
   * @returns 条目字节。
   */
  private readSignatureFile(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    const maxBytes = /\.xml$/i.test(path) ? this.limits.maxXmlBytes : this.limits.maxEntryBytes;
    return this.containerOrThrow().read(path, {
      maxBytes,
      onWarning: this.documentWarningHandler,
      ...(signal ? { signal } : {}),
    });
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
    const bundle = await this.getSignatureBundle(signal);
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
   * 解码 Seal.esl/SignedValue 中的印章：位图走图片解码，type=ofd 的内嵌 ZIP
   * 作为独立 OFD 渲染首页到离屏 canvas；按 SealImage 实例缓存。
   *
   * @param seal Seal 图片元数据。
   * @returns 解码后的图片；矢量章为 canvas source。
   * @throws OFDError 无可用解码器/像素超限/矢量 ZIP 无效/渲染失败时。
   */
  private decodeSeal(seal: SealImage): Promise<DecodedImage> {
    const cacheKey = seal.cacheKey ?? seal;
    const cached = this.signatureSealPromises.get(cacheKey);
    if (cached) return cached;
    const declared = normalizeSealFormat(seal.type) || detectImageFormat(seal.data, 'Seal.esl');
    const promise = this.decodeSealBytes(seal, declared, true)
      .then((decoded) => {
        this.signatureSealImages.add(decoded);
        return decoded;
      })
      .catch((error: unknown) => {
        this.signatureSealPromises.delete(cacheKey);
        throw error;
      });
    this.signatureSealPromises.set(cacheKey, promise);
    return promise;
  }

  /**
   * 按指定格式解码签章图片；插件失败且声明格式与魔术字节不符时按魔术字节重试一次。
   *
   * @param seal 签章图片元数据。
   * @param format 本次使用的格式（小写）。
   * @param allowRetry 是否允许按魔术字节纠偏重试。
   * @returns 解码结果。
   */
  private async decodeSealBytes(
    seal: SealImage,
    format: string,
    allowRetry: boolean,
  ): Promise<DecodedImage> {
    if (format === 'ofd' || isZipData(seal.data)) return this.decodeVectorSeal(seal);
    try {
      return await this.decodeImageBytes(seal.data, format);
    } catch (error) {
      const detected = detectImageFormat(seal.data, 'Seal.esl');
      if (!allowRetry || detected === 'unknown' || detected === format) {
        throw error;
      }
      this.warnings.warn(
        'W_IMAGE_DECODE',
        `签章图片按 ${format} 解码失败，改按魔术字节识别为 ${detected} 重试`,
      );
      return this.decodeSealBytes(seal, detected, false);
    }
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
  }

  /**
   * 加载字体面集合：内嵌字体 → FontProvider → defaultFonts → supplementaryFonts。
   *
   * 单字体失败只 warning，不影响整页。
   *
   * @param resources 本页引用的字体资源（已去重）。
   * @param signal 取消信号。
   * @returns 字体资源 ID → 字体面集合。
   */
  private async loadFontFaces(
    resources: readonly FontResource[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ResourceId, ResolvedFont>> {
    const result = new Map<ResourceId, ResolvedFont>();
    await Promise.all(
      resources.map(async (font) => {
        if (signal.aborted) return;
        try {
          if (font.fontFile) {
            const bytes = await this.loadFontBytes(font.fontFile, signal);
            if (bytes) this.fontLibrary.registerEmbedded(font, bytes);
          }
          const faces = await this.fontLibrary.resolve(font);
          if (faces) result.set(font.id, faces);
        } catch (error) {
          if (signal.aborted) throw createAbortError(signal.reason);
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
   * 读取字体文件字节；按路径 LRU + Promise 去重。
   *
   * @param path 包内路径。
   * @param signal 取消信号。
   * @returns 字体字节；文件缺失/超限时返回 null。
   */
  private async loadFontBytes(path: string, signal: AbortSignal): Promise<Uint8Array | null> {
    const cached = this.fontBytesCache.get(path);
    if (cached) return cached;
    let load = this.fontBytesPending.get(path);
    if (!load) {
      load = new SharedLoad<Uint8Array>(this.closeController.signal, (loadSignal) => (async (): Promise<Uint8Array> => {
        throwIfAborted(loadSignal);
        const bytes = await this.containerOrThrow().read(path, {
          maxBytes: this.limits.maxFontBytes,
          onWarning: this.documentWarningHandler,
          signal: loadSignal,
        });
        throwIfAborted(loadSignal);
        this.fontBytesCache.set(path, bytes);
        return bytes;
      })());
      this.fontBytesPending.set(path, load);
      void load.promise.then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        this.fontBytesPending.delete(path);
      });
    }
    try {
      return await load.wait(signal);
    } catch (error) {
      if (error instanceof OFDError && error.code === 'OFD_ABORTED') throw error;
      return null;
    }
  }

  /**
   * 解码图片资源；按包内路径 LRU + Promise 去重。
   *
   * @param resource 图片资源元数据。
   * @param signal 取消信号；透传给容器读取。
   * @returns 解码结果。
   * @throws OFDError 读取/解码失败或超限时（prepare 捕获后 warning 跳过）。
   */
  private async decodeImage(resource: ImageResource, signal?: AbortSignal): Promise<DecodedImage> {
    this.assertOpen();
    const cached = this.imageCache.get(resource.mediaFile);
    if (cached) return cached;
    const pending = this.imagePending.get(resource.mediaFile);
    if (pending) return pending.wait(signal);
    const load = new SharedLoad<DecodedImage>(this.closeController.signal, (loadSignal) => (async (): Promise<DecodedImage> => {
      const bytes = await this.containerOrThrow().read(resource.mediaFile, {
        maxBytes: this.limits.maxEntryBytes,
        onWarning: this.documentWarningHandler,
        signal: loadSignal,
      });
      const format =
        resource.format !== 'unknown'
          ? resource.format
          : detectImageFormat(bytes, resource.mediaFile);
      const decoded = await this.decodeImageBytes(bytes, format);
      this.imageCache.set(resource.mediaFile, decoded);
      return decoded;
    })());
    this.imagePending.set(resource.mediaFile, load);
    void load.promise.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.imagePending.delete(resource.mediaFile);
    });
    return load.wait(signal);
  }

  /**
   * 用宿主插件/内置解码器/浏览器原生能力解码图片。
   *
   * @param bytes 图片字节。
   * @param format 图片格式。
   * @returns 解码结果。
   * @throws OFDError 无解码器、像素超限或解码失败时。
   */
  private async decodeImageBytes(bytes: Uint8Array, format: string): Promise<DecodedImage> {
    const header = readImageSize(bytes, format as ImageResource['format']);
    if (header && !isWithinImagePixelLimit(header.width, header.height, this.limits.maxImagePixels)) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `${format} 图片 ${header.width}×${header.height} 超过像素上限 ${this.limits.maxImagePixels}`,
      );
    }

    const plugin = await resolveImageDecoder(format, this.imageDecoders, {
      maxPixels: this.limits.maxImagePixels,
      onWarning: this.documentWarningHandler,
    });
    if (plugin) {
      const decoded = await plugin.decode(bytes);
      return assertDecodedImage(decoded, this.limits.maxImagePixels, format);
    }

    if (BROWSER_NATIVE_FORMATS.has(format.toLowerCase())) {
      const decoded = await this.decodeWithBrowser(bytes, format);
      if (decoded) return assertDecodedImage(decoded, this.limits.maxImagePixels, format);
    }
    throw new OFDError('OFD_IMAGE_DECODE', `缺少 ${format} 图片解码器（当前环境无原生解码能力）`);
  }

  /**
   * 浏览器原生图片解码：优先 `createImageBitmap`，回退 `HTMLImageElement`。
   *
   * 仅在浏览器/Worker 环境可用；Node 测试必须注入 `ImageDecoderPlugin`。
   *
   * @param bytes 图片字节。
   * @param format 图片格式。
   * @returns 解码结果；环境不支持时返回 null。
   */
  private async decodeWithBrowser(bytes: Uint8Array, format: string): Promise<DecodedImage | null> {
    const globals = globalThis as unknown as BrowserImageGlobals;
    // 复制为独立 ArrayBuffer 视图，满足 BlobPart 对非共享缓冲的要求。
    const copy = new Uint8Array(bytes);
    const blob = new Blob([copy], { type: mimeTypeOf(format) });

    if (typeof globals.createImageBitmap === 'function') {
      try {
        const bitmap = await globals.createImageBitmap(blob);
        if (bitmap.width > 0 && bitmap.height > 0) {
          return { width: bitmap.width, height: bitmap.height, data: bitmap, kind: 'source' };
        }
      } catch {
        // 继续尝试 HTMLImageElement。
      }
    }

    const documentApi = globals.document;
    const urlApi = globals.URL;
    let image: BrowserImageElement | null = null;
    if (globals.Image) image = new globals.Image();
    else if (documentApi) image = documentApi.createElement('img');
    if (!image || !urlApi) return null;

    const objectUrl = urlApi.createObjectURL(blob);
    try {
      const loaded = new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = (event) => reject(event ?? new Error('图片加载失败'));
      });
      image.src = objectUrl;
      await loaded;
      const width = image.naturalWidth > 0 ? image.naturalWidth : image.width;
      const height = image.naturalHeight > 0 ? image.naturalHeight : image.height;
      if (!(width > 0) || !(height > 0)) return null;
      return { width, height, data: image, kind: 'source' };
    } catch {
      return null;
    } finally {
      urlApi.revokeObjectURL(objectUrl);
    }
  }

  /**
   * 读取 XML（LRU + 并发去重）。
   *
   * @param path 包内路径。
   * @param onWarning CRC/大小不一致 warning 回调。
   * @param signal 取消信号；透传给容器读取。
   * @returns XML 根节点。
   */
  private async readXml(
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<XmlNode> {
    const cached = this.xmlCache.get(path);
    if (cached) return cached.node;
    const pending = this.xmlPending.get(path);
    if (pending) return pending.wait(signal);
    const load = new SharedLoad<XmlNode>(this.closeController.signal, (loadSignal) => (async (): Promise<XmlNode> => {
      const bytes = await this.containerOrThrow().read(path, {
        maxBytes: this.limits.maxXmlBytes,
        onWarning,
        signal: loadSignal,
      });
      const node = parseXml(bytes);
      this.xmlCache.set(path, { node, bytes: bytes.byteLength * 2 });
      return node;
    })());
    this.xmlPending.set(path, load);
    void load.promise.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.xmlPending.delete(path);
    });
    return load.wait(signal);
  }

  /**
   * 构造模型解码选项（颜色空间来自文档级资源索引）。
   *
   * @param onWarning warning 回调。
   * @returns 解码选项。
   */
  private decodeOptions(onWarning: (warning: OFDWarning) => void): {
    onWarning: (warning: OFDWarning) => void;
    colorSpaces: ReadonlyMap<ResourceId, ColorSpaceDef>;
    defaultColorSpaceId?: ResourceId;
  } {
    return {
      onWarning,
      colorSpaces: this.documentResources.colorSpaces,
      ...(this.documentResources.defaultColorSpace
        ? { defaultColorSpaceId: this.documentResources.defaultColorSpace }
        : {}),
    };
  }
}

/**
 * 把页内嵌套路径编码为稳定的字符串键。
 *
 * @param path 从 0 开始的下标序列。
 * @returns 以 `.` 连接的路径键，例如 `0.2.1`。
 */
function pathKey(path: readonly number[]): string {
  return path.join('.');
}

/**
 * 规范化单节点动作条数上限。
 *
 * @param value 配置值，单位：个。
 * @returns 非负整数上限；未配置或非法时返回 undefined（不限制）。
 */
function normalizeActionsPerNode(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/** 音视频单次读取的默认上限：256 MiB（256 × 1024 × 1024 byte）。 */
const DEFAULT_MEDIA_BYTES = 256 * 1024 * 1024;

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
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 用容器中声明的条目大小补齐音视频资源大小。
 *
 * @param resource 音视频资源定义。
 * @param container 当前容器；已关闭时为 undefined，此时原样返回。
 * @returns 补齐 `sizeBytes`（byte）后的资源；容器未声明大小时原样返回。
 */
function fillMediaSize(resource: MediaResource, container: VirtualContainer | undefined): MediaResource {
  const size = container?.stat(resource.mediaFile)?.size;
  if (size === undefined) return resource;
  return { ...resource, sizeBytes: size };
}

/** 附件流式写出的默认单块字节数：64 KiB。 */
const DEFAULT_ATTACHMENT_CHUNK_BYTES = 64 * 1024;

/**
 * 规范化附件分块大小。
 *
 * @param chunkSize 调用方请求的单块字节数，byte。
 * @returns 合法正整数值；未提供或非法时返回默认 64 KiB。
 */
function normalizeAttachmentChunkSize(chunkSize: number | undefined): number {
  if (chunkSize === undefined || !Number.isInteger(chunkSize) || chunkSize <= 0) {
    return DEFAULT_ATTACHMENT_CHUNK_BYTES;
  }
  return chunkSize;
}

/**
 * 把附件模型转换为公开 API 类型，隐藏包内 FileLoc。
 *
 * @param model 附件模型。
 * @returns 公开附件元信息。
 */
function toAttachmentInfo(model: AttachmentModel): AttachmentInfo {
  const info: AttachmentInfo = {
    id: model.id,
    name: model.name,
    visible: model.visible,
    usage: model.usage,
  };
  if (model.format !== undefined) info.format = model.format;
  if (model.size !== undefined) info.size = model.size;
  if (model.creationDate !== undefined) info.creationDate = model.creationDate;
  if (model.modDate !== undefined) info.modDate = model.modDate;
  if (model.description !== undefined) info.description = model.description;
  if (model.submissionDate !== undefined) info.submissionDate = model.submissionDate;
  if (model.isEncrypted !== undefined) info.isEncrypted = model.isEncrypted;
  const contentType = resolveAttachmentContentType(model);
  if (contentType !== undefined) info.contentType = contentType;
  return info;
}

/** 常见附件格式到 MIME 类型的映射；键为小写格式名。 */
const ATTACHMENT_MIME_BY_FORMAT: Readonly<Record<string, string>> = Object.freeze({
  pdf: 'application/pdf',
  txt: 'text/plain',
  xml: 'application/xml',
  json: 'application/json',
  xmlofd: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  csv: 'text/csv',
  zip: 'application/zip',
  ofd: 'application/ofd',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});

/**
 * 解析附件 MIME 类型。
 *
 * 优先使用 `Attachment@ContentType`；未声明时按 `format` 查表推断；
 * 两者都不可用时返回 undefined（省略该字段）。
 *
 * @param model 附件模型。
 * @returns MIME 类型；无法确定时 undefined。
 */
function resolveAttachmentContentType(model: AttachmentModel): string | undefined {
  if (model.contentType !== undefined) return model.contentType;
  const format = model.format?.trim().toLowerCase().replace(/^\./, '');
  if (!format) return undefined;
  return ATTACHMENT_MIME_BY_FORMAT[format];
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
 * 构造文本 mm 缓存键；不包含 dpi。
 *
 * 内容过滤签名（`all`/`none`/层与注释白名单）参与键，过滤变化时不能复用旧布局，
 * 否则会出现“画面上隐藏了正文，文本层仍能选中正文”。
 *
 * @param pageIndex 页索引。
 * @param config 规范化文本选项。
 * @returns 缓存键。
 */
function textCacheKey(pageIndex: number, config: TextBuildConfig): string {
  return [
    pageIndex,
    config.layerOrder,
    config.includeChars ? 1 : 0,
    config.includeAnnotations ? 1 : 0,
    config.includeInvisible ? 1 : 0,
    config.maxTextItems,
    config.maxTextChars,
    config.contentFilterKey,
  ].join('\u0000');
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
 * 共享加载选项。
 */
interface SharedLoadOptions {
  /**
   * 最后一个等待方取消时是否中止底层加载；默认 true。
   *
   * 文档级元数据（如签章集合）设为 false：调用方取消只结束本次等待，后台加载
   * 继续完成并缓存，避免取消途中留下半成品或让下一次渲染再次失败。
   */
  readonly abortWhenUnused?: boolean;
}

/**
 * 共享加载：底层读取只受 close/内部 controller 控制，调用方 signal 只影响本次等待。
 *
 * 多个调用方共享同一 promise；仅当最后一个等待方取消且加载尚未完成时，才中止
 * 底层读取，避免单个调用方取消误伤其他调用方。
 */
class SharedLoad<T> {
  /** 内部取消控制器；只由 close 或“最后一个等待方取消”触发。 */
  readonly controller = new AbortController();
  private waiters = 0;
  private settled = false;
  /** 最后一个等待方取消时是否中止底层加载。 */
  private readonly abortWhenUnused: boolean;
  /** 底层加载 promise（共享）。 */
  readonly promise: Promise<T>;

  /**
   * @param closeSignal 文档关闭信号。
   * @param start 启动底层加载；接收内部 signal，不得使用调用方 signal。
   * @param options 共享加载选项。
   */
  constructor(
    closeSignal: AbortSignal,
    start: (signal: AbortSignal) => Promise<T>,
    options: SharedLoadOptions = {},
  ) {
    this.abortWhenUnused = options.abortWhenUnused ?? true;
    const onClose = (): void => this.controller.abort(closeSignal.reason);
    if (closeSignal.aborted) this.controller.abort(closeSignal.reason);
    else closeSignal.addEventListener('abort', onClose, { once: true });
    this.promise = start(this.controller.signal).finally(() => {
      this.settled = true;
      closeSignal.removeEventListener('abort', onClose);
    });
  }

  /**
   * 等待本次加载；调用方 signal 只取消本次等待。
   *
   * @param signal 调用方取消信号。
   * @returns 加载结果。
   * @throws OFDError 取消时 OFD_ABORTED；加载失败时原始错误。
   */
  wait(signal?: AbortSignal): Promise<T> {
    this.waiters += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.waiters -= 1;
      if (this.abortWhenUnused && this.waiters === 0 && !this.settled) this.controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        release();
      } else {
        signal.addEventListener('abort', release, { once: true });
      }
    }
    return waitForAbort(this.promise, signal).finally(() => {
      signal?.removeEventListener('abort', release);
      release();
    });
  }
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
 * 等待 promise，同时让单个调用方的 signal 只影响本次等待。
 *
 * @param promise 共享准备流程。
 * @param signal 调用方取消信号。
 * @returns promise 结果。
 * @throws OFDError signal 中止时 OFD_ABORTED。
 */
function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError(signal.reason));
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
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

/** 规范化导出 DPI；非有限或 <=0 回退 96。 */
function normalizeExportDpi(dpi: number | undefined): number {
  return dpi !== undefined && Number.isFinite(dpi) && dpi > 0 ? dpi : DEFAULT_EXPORT_DPI;
}

/** 规范化导出格式；缺省 png，未知格式报不支持。 */
function normalizeExportFormat(format: PageImageFormat | undefined): PageImageFormat {
  if (format === undefined) return 'png';
  if (format === 'png' || format === 'jpeg' || format === 'webp') return format;
  throw new OFDError('OFD_RENDERER_UNSUPPORTED', `不支持的页面图片格式：${String(format)}`);
}

/** 规范化 JPEG/WebP 质量；非法值回退 0.92 并夹取到 0..1，PNG 固定 1。 */
function normalizeExportQuality(
  quality: number | undefined,
  format: PageImageFormat,
): number {
  if (format === 'png') return 1;
  if (quality === undefined || !Number.isFinite(quality)) return DEFAULT_EXPORT_QUALITY;
  return Math.min(1, Math.max(0, quality));
}

/** 导出旋转角度；与公开类型一致。 */
type ExportRotation = 0 | 90 | 180 | 270;

/**
 * 在导出画布上应用旋转；调用方负责 save/restore。
 *
 * @param context 输出画布上下文。
 * @param rotation 旋转角度，顺时针。
 * @param width 输出宽，设备像素。
 * @param height 输出高，设备像素。
 */
function applyExportRotation(
  context: CanvasRenderingContext2DLike,
  rotation: Exclude<ExportRotation, 0>,
  width: number,
  height: number,
): void {
  switch (rotation) {
    case 90:
      context.translate(width, 0);
      context.rotate(Math.PI / 2);
      break;
    case 180:
      context.translate(width, height);
      context.rotate(Math.PI);
      break;
    case 270:
      context.translate(0, height);
      context.rotate(-Math.PI / 2);
      break;
  }
}

/**
 * 重置导出画布状态并填充背景；`null` 表示保持透明。
 *
 * @param context 画布上下文。
 * @param width 画布宽，设备像素。
 * @param height 画布高，设备像素。
 * @param background CSS 背景色或 null。
 */
function fillExportBackground(
  context: CanvasRenderingContext2DLike,
  width: number,
  height: number,
  background: string | null,
): void {
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalAlpha = 1;
  context.globalCompositeOperation = 'source-over';
  context.clearRect(0, 0, width, height);
  if (background !== null) {
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
  }
}

/** 页面图片格式对应的 MIME。 */
function mimeOfPageImageFormat(format: PageImageFormat): PageImageMime {
  switch (format) {
    case 'png':
      return 'image/png';
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
  }
}

/**
 * 解析导出背景：默认白底；PNG null 透明，JPEG/WebP null 视为白底。
 *
 * @param context 导出画布上下文，用于 CSS 颜色有效性探测。
 * @param background 请求的背景色。
 * @param format 输出格式。
 * @returns CSS 颜色字符串；null 表示保持透明。
 */
function resolveExportBackground(
  context: CanvasRenderingContext2DLike,
  background: string | null | undefined,
  format: PageImageFormat,
): string | null {
  if (background === null) return format === 'png' ? null : '#ffffff';
  if (typeof background !== 'string' || background.trim() === '') return '#ffffff';
  return isCssColor(context, background) ? background : '#ffffff';
}

/**
 * 探测 Canvas 是否接受某个 CSS 颜色；避免无效值沿用旧 fillStyle。
 *
 * Canvas 对非法 fillStyle 赋值会保留旧值；用两个哨兵颜色可区分“非法”与
 * “颜色本身恰好等于哨兵”。
 */
function isCssColor(context: CanvasRenderingContext2DLike, value: string): boolean {
  const first = '#010203';
  const second = '#040506';
  try {
    context.fillStyle = first;
    context.fillStyle = value;
    if (normalizeFillStyle(context.fillStyle) !== first) return true;
    context.fillStyle = second;
    context.fillStyle = value;
    return normalizeFillStyle(context.fillStyle) !== second;
  } catch {
    return false;
  }
}

/** 归一化 fillStyle 的字符串形式；非字符串返回空串。 */
function normalizeFillStyle(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** 校验编码器结果为非空 Uint8Array。 */
function ensureEncodedBytes(value: unknown, message: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) {
    throw new OFDError('OFD_RENDERER_UNSUPPORTED', message);
  }
  return value;
}

/** 读取 Blob 字节；非 Blob 或空结果统一报不支持。 */
async function blobToBytes(blob: Blob | null): Promise<Uint8Array> {
  if (!blob || typeof (blob as { arrayBuffer?: unknown }).arrayBuffer !== 'function') {
    throw new OFDError('OFD_RENDERER_UNSUPPORTED', '编码器未返回有效 Blob');
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return ensureEncodedBytes(bytes, '编码器返回空图片');
}

/** 构造编码阶段错误；保留原始 cause。 */
function encodeExportError(message: string, cause?: unknown): OFDError {
  if (cause === undefined) return new OFDError('OFD_RENDERER_UNSUPPORTED', message);
  return new OFDError('OFD_RENDERER_UNSUPPORTED', `${message}：${errorMessage(cause)}`, { cause });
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
 * 归一化 Seal.esl 中记录的图片格式名。
 *
 * @param type Seal 图片格式（例如 PNG/JPG）。
 * @returns 引擎图片格式名；空值原样返回。
 */
function normalizeSealFormat(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (normalized === 'jpg' || normalized === 'jpe') return 'jpeg';
  if (normalized === 'tif') return 'tiff';
  return normalized;
}