/**
 * 附件领域服务：Attachments.xml 索引、元信息查询与附件内容流式读取。
 *
 * 不依赖 `OFDDocument`；只经 `ReadEntryPort` 读取包内条目，自行缓存索引/元信息。
 */

import type { AttachmentModel, DocumentModel } from '../model/types';
import type { AttachmentInfo, AttachmentOperationOptions, AttachmentSink } from './ui-types';
import type { ResourceLimits } from './types';
import type { OFDWarning, WarningCollector } from '../warnings';
import type { ReadEntryPort } from './ports';
import type { XmlNode } from '../xml/types';
import { OFDError, isOFDError } from '../errors';
import { combineAbortSignals, createAbortError, throwIfAborted } from './render-task';
import { fatalReadError } from './read-errors';
import { createDocumentWarningHandler } from './warnings';
import { SharedLoad } from './shared-load';
import { parseXml } from '../xml/parser';
import { decodeAttachments } from '../model/attachments';
import { normalizeResourceId } from '../model/ids';

/** 附件流式写出的默认单块字节数：64 KiB（65536 byte）。 */
const DEFAULT_ATTACHMENT_CHUNK_BYTES = 64 * 1024;

/** 附件索引读取依赖。 */
export interface AttachmentServiceOptions {
  /** 文档模型（`attachmentsFile`）。 */
  document: DocumentModel;
  /** 条目读取端口。 */
  entries: ReadEntryPort;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxEntryBytes` / `maxAttachmentBytes` / `maxXmlBytes`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
}

export class AttachmentService {
  /** Attachments.xml 解码结果缓存；无附件时为已解析的空数组。 */
  private attachmentsCache: readonly AttachmentModel[] | undefined;
  /** 公开附件元信息缓存；与 `attachmentsCache` 对应。 */
  private attachmentsInfoCache: readonly AttachmentInfo[] | undefined;
  /** 并发加载去重。 */
  private attachmentsPending: SharedLoad<readonly AttachmentModel[]> | undefined;
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;

  /**
   * @param options 文档模型、读取端口、warnings 与限制。
   */
  constructor(private readonly options: AttachmentServiceOptions) {
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
  }

  /**
   * 读取附件元信息；首次调用按需解析 Attachments.xml 并缓存到 `clear()`。
   *
   * @param signal 取消信号；只影响本次等待。
   * @returns 附件元信息，保持 XML 顺序；无附件时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async list(signal?: AbortSignal): Promise<readonly AttachmentInfo[]> {
    this.assertOpen();
    throwIfAborted(signal);
    const cached = this.attachmentsInfoCache;
    if (cached) return cached;
    const models = await this.getModels(signal);
    this.assertOpen();
    throwIfAborted(signal);
    if (this.attachmentsInfoCache) return this.attachmentsInfoCache;
    const infos = models.map(toAttachmentInfo);
    this.attachmentsInfoCache = infos;
    return infos;
  }

  /**
   * 按名称精确查找附件元信息。
   *
   * @param name 附件名称（Attachment@Name 原文）。
   * @param signal 取消信号。
   * @returns 第一个同名附件；未找到时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async byName(name: string, signal?: AbortSignal): Promise<AttachmentInfo | undefined> {
    this.assertOpen();
    throwIfAborted(signal);
    const infos = await this.list(signal);
    this.assertOpen();
    throwIfAborted(signal);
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
   * @param format 附件格式，例如 `PDF`；空串返回空数组。
   * @param signal 取消信号。
   * @returns 匹配的附件元信息，保持 XML 顺序。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async byFormat(format: string, signal?: AbortSignal): Promise<readonly AttachmentInfo[]> {
    this.assertOpen();
    throwIfAborted(signal);
    const target = format.trim().toLowerCase();
    if (!target) return [];
    const infos = await this.list(signal);
    this.assertOpen();
    throwIfAborted(signal);
    return infos.filter(
      (item) => item.format !== undefined && item.format.trim().toLowerCase() === target,
    );
  }

  /**
   * 读取附件声明的大小。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param signal 取消信号。
   * @returns 附件大小，byte；未声明或不存在时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED。
   */
  async size(attachmentId: string, signal?: AbortSignal): Promise<number | undefined> {
    const entry = await this.find(attachmentId, signal);
    if (!entry || entry.size === undefined) return undefined;
    this.assertSizeWithinLimit(entry);
    return entry.size;
  }

  /**
   * 流式写出附件内容。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param sink 分块写出回调；可同步或异步。
   * @param options 取消信号与单块字节数（byte，默认 65536）。
   * @returns 写入字节总数，byte；附件不可用时 0。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE；sink 自身错误。
   */
  async save(
    attachmentId: string,
    sink: AttachmentSink,
    options: AttachmentOperationOptions = {},
  ): Promise<number> {
    const entry = await this.find(attachmentId, options.signal);
    if (!entry) return 0;
    this.assertSizeWithinLimit(entry);
    const maxBytes = Math.min(this.options.limits.maxEntryBytes, this.sizeLimit());
    const path = this.resolvePath(entry);
    if (!path) return 0;
    const combined = combineAbortSignals([options.signal, this.options.closeSignal]);
    try {
      return await this.streamBytes(
        entry,
        path,
        sink,
        options.chunkSize,
        maxBytes,
        combined.signal,
      );
    } finally {
      combined.dispose();
    }
  }

  /**
   * 读取附件原始字节。
   *
   * @param attachmentId 附件 ID；按资源 ID 规则规范化后匹配。
   * @param signal 取消信号。
   * @returns 附件原始字节；不可用时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE。
   */
  async read(attachmentId: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    const entry = await this.find(attachmentId, signal);
    if (!entry) return undefined;
    this.assertSizeWithinLimit(entry);
    const path = this.resolvePath(entry);
    if (!path) return undefined;
    const maxBytes = Math.min(this.options.limits.maxEntryBytes, this.sizeLimit());
    const combined = combineAbortSignals([signal, this.options.closeSignal]);
    try {
      throwIfAborted(combined.signal);
      let bytes: Uint8Array;
      try {
        bytes = await this.options.entries.read(path, this.documentWarningHandler, combined.signal);
      } catch (error) {
        if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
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
      if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
      throwIfAborted(combined.signal);
      if (bytes.byteLength > maxBytes) {
        throw new OFDError(
          'OFD_LIMIT_EXCEEDED',
          `附件 ${entry.id} 大小 ${bytes.byteLength} byte 超过上限 ${maxBytes} byte`,
        );
      }
      return bytes;
    } finally {
      combined.dispose();
    }
  }

  /**
   * 清空索引/元信息缓存与进行中的加载（关闭时调用）。
   */
  clear(): void {
    this.attachmentsPending?.controller.abort();
    this.attachmentsPending = undefined;
    this.attachmentsCache = undefined;
    this.attachmentsInfoCache = undefined;
  }

  /**
   * 取附件模型；无 Attachments.xml 时缓存空数组，多个调用方共享加载。
   *
   * @param signal 调用方取消信号；只影响本次等待。
   * @returns 附件模型，保持 XML 顺序。
   */
  private async getModels(signal?: AbortSignal): Promise<readonly AttachmentModel[]> {
    const cached = this.attachmentsCache;
    if (cached) return cached;
    if (!this.options.document.attachmentsFile) {
      this.attachmentsCache = [];
      return [];
    }
    let pending = this.attachmentsPending;
    if (!pending) {
      pending = new SharedLoad<readonly AttachmentModel[]>(this.options.closeSignal, (loadSignal) =>
        this.load(loadSignal),
      );
      this.attachmentsPending = pending;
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
   * @param signal 取消信号；透传给条目读取。
   * @returns 附件模型；无附件或读取失败时为空数组。
   */
  private async load(signal?: AbortSignal): Promise<readonly AttachmentModel[]> {
    const path = this.options.document.attachmentsFile;
    if (!path) return [];
    let root: XmlNode;
    try {
      const bytes = await this.options.entries.read(path, this.documentWarningHandler, signal);
      if (bytes.byteLength > this.options.limits.maxXmlBytes) {
        throw new OFDError(
          'OFD_LIMIT_EXCEEDED',
          `附件索引 ${path} 大小 ${bytes.byteLength} byte 超过上限 ${this.options.limits.maxXmlBytes} byte`,
        );
      }
      root = parseXml(bytes);
    } catch (error) {
      const fatal = fatalReadError(error, this.options.isClosed(), signal);
      if (fatal) throw fatal;
      this.documentWarningHandler({
        code: 'W_ATTACHMENT_RESOURCE',
        message: `附件索引 ${path} 加载失败：${errorMessage(error)}`,
        objectId: path,
      });
      this.attachmentsCache = [];
      return [];
    }
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    const result = decodeAttachments(root, path, { onWarning: this.documentWarningHandler });
    this.attachmentsCache = result;
    return result;
  }

  /**
   * 查找附件模型；未声明 Attachments 时返回 undefined 且不 warning。
   *
   * @param attachmentId 附件 ID 原文。
   * @param signal 取消信号。
   * @returns 附件模型；不可用时 undefined。
   */
  private async find(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<AttachmentModel | undefined> {
    this.assertOpen();
    throwIfAborted(signal);
    if (!this.options.document.attachmentsFile) return undefined;
    const normalizedId = normalizeResourceId(attachmentId);
    const models = await this.getModels(signal);
    this.assertOpen();
    throwIfAborted(signal);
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
  private resolvePath(entry: AttachmentModel): string | undefined {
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
   * @returns 上限，byte；`maxAttachmentBytes` 未配置或非法时回退 `maxEntryBytes`。
   */
  private sizeLimit(): number {
    const configured = this.options.limits.maxAttachmentBytes;
    if (configured === undefined || !Number.isFinite(configured) || configured <= 0) {
      return this.options.limits.maxEntryBytes;
    }
    return configured;
  }

  /**
   * 按声明大小（byte）校验是否超过单附件上限。
   *
   * @param entry 附件模型。
   * @throws OFDError `OFD_LIMIT_EXCEEDED` 当声明大小超过上限时。
   */
  private assertSizeWithinLimit(entry: AttachmentModel): void {
    if (entry.size === undefined) return;
    const limit = this.sizeLimit();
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
   * @param entry 附件模型。
   * @param path 附件内容包内路径。
   * @param sink 分块写出回调。
   * @param chunkSize 单块字节数；非法值回退默认值。
   * @param maxBytes 读取大小上限，byte。
   * @param signal 合并后的取消信号。
   * @returns 写入字节总数，byte。
   */
  private async streamBytes(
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
      bytes = await this.options.entries.read(path, this.documentWarningHandler, signal);
    } catch (error) {
      if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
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
    if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
    if (bytes.byteLength > maxBytes) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `附件 ${entry.id} 大小 ${bytes.byteLength} byte 超过上限 ${maxBytes} byte`,
      );
    }
    const size = normalizeChunkSize(chunkSize);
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
 * 规范化附件分块大小。
 *
 * @param chunkSize 调用方请求的单块字节数，byte。
 * @returns 合法正整数值；未提供或非法时返回默认 64 KiB。
 */
function normalizeChunkSize(chunkSize: number | undefined): number {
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
  const contentType = resolveContentType(model);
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
 * @param model 附件模型。
 * @returns MIME 类型；无法确定时 undefined。
 */
function resolveContentType(model: AttachmentModel): string | undefined {
  if (model.contentType !== undefined) return model.contentType;
  const format = model.format?.trim().toLowerCase().replace(/^\./, '');
  if (!format) return undefined;
  return ATTACHMENT_MIME_BY_FORMAT[format];
}
