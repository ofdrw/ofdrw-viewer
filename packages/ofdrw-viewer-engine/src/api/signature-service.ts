/**
 * 签章领域服务：签章索引/条目、SignedValue 读取与位图 Seal 解码。
 *
 * 矢量章（OFD/zip Seal）不在此处理：`sealImage` 遇到时抛 `VectorSealError`，
 * 由 `document` 捕获后走既有矢量章渲染路径。位图解码结果的所有权归本服务，
 * 由 `clear()` 统一释放。
 */

import type {
  DocumentModel,
  ResourceId,
  SealImage,
  SignatureBundle,
  SignatureModel,
} from '../model/types';
import type { SignatureEntryInfo, SignatureStampInfo, SignedValueFile } from './ui-types';
import type { ResourceLimits } from './types';
import type { DecodedImage } from '../common/types';
import type { OFDWarning, WarningCollector } from '../warnings';
import type { ReadEntryPort } from './ports';
import type { XmlStore } from './xml-store';
import type { XmlNode } from '../xml/types';
import { OFDError, isOFDError } from '../errors';
import { combineAbortSignals, createAbortError, throwIfAborted } from './render-task';
import { fatalReadError } from './read-errors';
import { createDocumentWarningHandler } from './warnings';
import { SharedLoad } from './shared-load';
import { parseXml } from '../xml/parser';
import {
  decodeSignature,
  decodeSignatureBundle,
  decodeSignaturesIndex,
} from '../model/signature';
import { detectImageFormat } from '../image/format';
import { normalizeResourceId } from '../model/ids';

/** 位图解码遇到矢量章（OFD/zip Seal）时抛出；由 document 转交矢量章渲染。 */
export class VectorSealError extends OFDError {
  constructor() {
    super('OFD_IMAGE_DECODE', '矢量印章需要由文档渲染');
  }
}

/** 签章服务依赖。 */
export interface SignatureServiceOptions {
  /** 文档模型（页 ID 列表）。 */
  document: DocumentModel;
  /** 条目读取端口（Seal.esl / SignedValue.dat）。 */
  entries: ReadEntryPort;
  /** XML 读取端口（Signatures.xml / Signature.xml）。 */
  xml: Pick<XmlStore, 'read'>;
  /** warning 收集器。 */
  warnings: WarningCollector;
  /** 资源限制（`maxEntryBytes` / `maxXmlBytes`）。 */
  limits: ResourceLimits;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 文档是否已关闭。 */
  isClosed: () => boolean;
  /** Signatures.xml 包内路径；无签章索引时省略。 */
  signatureIndexPath?: string;
  /** 位图 Seal 解码回调；由 document 注入 `ImageLoader.decodeBytes`。 */
  decodeSealImage: (bytes: Uint8Array, format: string) => Promise<DecodedImage>;
}

export class SignatureService {
  /** 公开签章 XML 条目缓存；只含 XML 元数据，不读取 Seal/SignedValue。 */
  private entriesCache: readonly SignatureEntryInfo[] | undefined;
  /** 公开签章条目并发加载去重。 */
  private entriesPending: SharedLoad<readonly SignatureEntryInfo[]> | undefined;
  /** 文档级签章集合缓存。 */
  private bundlePromise: SharedLoad<SignatureBundle | undefined> | undefined;
  /** 位图 Seal 解码缓存；按 `SealImage.cacheKey`（缺省实例）去重。 */
  private readonly sealPromises = new Map<string | SealImage, Promise<DecodedImage>>();
  /** 位图 Seal 解码结果；`clear()` 时释放。 */
  private readonly sealImages = new Set<DecodedImage>();
  /** 是否允许加载签章集合；矢量章嵌套文档关闭，避免递归。 */
  private enabled = true;
  /** 文档级 warning 处理器。 */
  private readonly documentWarningHandler: (warning: OFDWarning) => void;
  /** 文档页 ID 列表（按页索引）。 */
  private readonly pageIds: readonly ResourceId[];

  /**
   * @param options 文档模型、读取端口、限制与位图解码回调。
   */
  constructor(private readonly options: SignatureServiceOptions) {
    this.documentWarningHandler = createDocumentWarningHandler(options.warnings);
    this.pageIds = options.document.pages.map((page) => page.id);
  }

  /**
   * 读取签章 XML 元数据；按 Signatures.xml 顺序返回并缓存到 `clear()`。
   *
   * @param signal 取消信号。
   * @returns 签章条目；无签章索引或索引损坏时为空数组。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED。
   */
  async entries(signal?: AbortSignal): Promise<readonly SignatureEntryInfo[]> {
    this.assertOpen();
    throwIfAborted(signal);
    const cached = this.entriesCache;
    if (cached) return cached;
    if (!this.options.signatureIndexPath) {
      this.entriesCache = [];
      return [];
    }
    let pending = this.entriesPending;
    if (!pending) {
      pending = new SharedLoad<readonly SignatureEntryInfo[]>(
        this.options.closeSignal,
        (loadSignal) => this.loadEntries(loadSignal),
      );
      this.entriesPending = pending;
      void pending.promise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.entriesPending === pending) this.entriesPending = undefined;
        });
    }
    return pending.wait(signal);
  }

  /**
   * 读取 SignedValue.dat 原始字节；不解析内容、不读取 Seal.esl。
   *
   * @param signatureId 签章 ID。
   * @param signal 取消信号。
   * @returns 原始字节与包内路径；未声明或读取失败时 undefined。
   * @throws OFDError OFD_CLOSED / OFD_ABORTED / OFD_LIMIT_EXCEEDED / OFD_INVALID_PACKAGE。
   */
  async signedValue(
    signatureId: string,
    signal?: AbortSignal,
  ): Promise<SignedValueFile | undefined> {
    this.assertOpen();
    throwIfAborted(signal);
    const entries = await this.entries(signal);
    this.assertOpen();
    throwIfAborted(signal);
    const normalizedId = normalizeResourceId(signatureId);
    const entry = entries.find((item) => item.id === normalizedId);
    if (!entry || !entry.hasSignedValue || !entry.signedValuePath) return undefined;
    const path = entry.signedValuePath;
    const combined = combineAbortSignals([signal, this.options.closeSignal]);
    try {
      throwIfAborted(combined.signal);
      let bytes: Uint8Array;
      try {
        bytes = await this.readFile(path, combined.signal);
      } catch (error) {
        if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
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
      if (this.options.isClosed()) throw new OFDError('OFD_CLOSED', '文档已关闭');
      throwIfAborted(combined.signal);
      return { signatureId: entry.id, path, data: bytes, byteLength: bytes.byteLength };
    } finally {
      combined.dispose();
    }
  }

  /**
   * 加载文档签章集合；按文档缓存，无 Signatures.xml 时返回 undefined。
   *
   * @param signal 取消信号；透传给条目读取。
   * @returns 签章集合；无签章或加载失败时为 undefined。
   */
  bundle(signal?: AbortSignal): Promise<SignatureBundle | undefined> {
    const indexFilePath = this.options.signatureIndexPath;
    if (!this.enabled || !indexFilePath) return Promise.resolve(undefined);
    if (this.bundlePromise) return this.bundlePromise.wait(signal);
    const pageIds = this.pageIds;
    const load = new SharedLoad<SignatureBundle | undefined>(
      this.options.closeSignal,
      (loadSignal) =>
        (async (): Promise<SignatureBundle> => {
          const root = await this.options.xml.read(
            indexFilePath,
            this.documentWarningHandler,
            loadSignal,
          );
          return decodeSignatureBundle(
            {
              index: root,
              indexFilePath,
              pageIds,
              readFile: (path) => this.readFile(path, loadSignal),
            },
            { onWarning: this.documentWarningHandler, pageIds },
          );
        })().catch((error: unknown) => {
          const fatal = fatalReadError(error, this.options.isClosed(), loadSignal);
          if (fatal) {
            this.bundlePromise = undefined;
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
    this.bundlePromise = load;
    return load.wait(signal);
  }

  /**
   * 解码位图 Seal；矢量章抛 `VectorSealError` 交给 document。
   *
   * @param seal Seal 图片元数据。
   * @returns 解码后的图片；所有权归本服务。
   * @throws OFDError VectorSealError（矢量章）或图片解码失败时。
   */
  sealImage(seal: SealImage): Promise<DecodedImage> {
    const cacheKey = seal.cacheKey ?? seal;
    const cached = this.sealPromises.get(cacheKey);
    if (cached) return cached;
    const declared = normalizeSealFormat(seal.type) || detectImageFormat(seal.data, 'Seal.esl');
    if (declared === 'ofd' || isZipData(seal.data)) {
      return Promise.reject(new VectorSealError());
    }
    const promise = this.decodeBitmap(seal, declared, true)
      .then((decoded) => {
        this.sealImages.add(decoded);
        return decoded;
      })
      .catch((error: unknown) => {
        this.sealPromises.delete(cacheKey);
        throw error;
      });
    this.sealPromises.set(cacheKey, promise);
    return promise;
  }

  /**
   * 关闭当前文档的签章集合加载；矢量章嵌套文档用于防止递归。
   */
  disable(): void {
    this.enabled = false;
  }

  /**
   * 释放位图 Seal 与全部缓存（关闭时调用）。
   */
  clear(): void {
    this.entriesPending?.controller.abort();
    this.entriesPending = undefined;
    this.bundlePromise = undefined;
    this.entriesCache = undefined;
    this.sealPromises.clear();
    for (const image of this.sealImages) this.disposeImage(image);
    this.sealImages.clear();
  }

  /**
   * 读取并解析签章条目 XML。
   *
   * @param signal 取消信号。
   * @returns 按 Signatures.xml 顺序的签章条目。
   */
  private async loadEntries(signal?: AbortSignal): Promise<readonly SignatureEntryInfo[]> {
    const indexFilePath = this.options.signatureIndexPath;
    if (!indexFilePath) return [];
    this.assertOpen();
    let indexRoot: XmlNode;
    try {
      indexRoot = await this.options.xml.read(indexFilePath, this.documentWarningHandler, signal);
    } catch (error) {
      const fatal = fatalReadError(error, this.options.isClosed(), signal);
      if (fatal) throw fatal;
      this.documentWarningHandler({
        code: 'W_BAD_NUMBER',
        message: `签章索引 ${indexFilePath} 加载失败：${errorMessage(error)}`,
        objectId: indexFilePath,
      });
      this.entriesCache = [];
      return [];
    }
    this.assertOpen();
    const entries = decodeSignaturesIndex(indexRoot, indexFilePath, {
      onWarning: this.documentWarningHandler,
    });
    const pageIds = this.pageIds;
    const result: SignatureEntryInfo[] = [];
    for (const entry of entries) {
      this.assertOpen();
      let model: SignatureModel;
      try {
        const root = await this.options.xml.read(
          entry.baseLoc,
          this.documentWarningHandler,
          signal,
        );
        this.assertOpen();
        model = decodeSignature(root, entry.baseLoc, {
          id: entry.id,
          type: entry.type,
          pageIds,
          onWarning: this.documentWarningHandler,
        });
      } catch (error) {
        const fatal = fatalReadError(error, this.options.isClosed(), signal);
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
    this.entriesCache = result;
    return result;
  }

  /**
   * 读取签章相关条目：XML 受 `maxXmlBytes` 约束，Seal/SignedValue 受条目上限约束。
   *
   * @param path 包内路径。
   * @param signal 取消信号。
   * @returns 条目字节。
   */
  private async readFile(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = await this.options.entries.read(path, this.documentWarningHandler, signal);
    if (/\.xml$/i.test(path) && bytes.byteLength > this.options.limits.maxXmlBytes) {
      throw new OFDError(
        'OFD_LIMIT_EXCEEDED',
        `签章文件 ${path} 大小 ${bytes.byteLength} byte 超过上限 ${this.options.limits.maxXmlBytes} byte`,
      );
    }
    return bytes;
  }

  /**
   * 解码位图 Seal；插件失败且声明格式与魔术字节不符时按魔术字节重试一次。
   *
   * @param seal 签章图片元数据。
   * @param format 本次使用的格式（小写）。
   * @param allowRetry 是否允许按魔术字节纠偏重试。
   * @returns 解码结果。
   */
  private async decodeBitmap(
    seal: SealImage,
    format: string,
    allowRetry: boolean,
  ): Promise<DecodedImage> {
    try {
      return await this.options.decodeSealImage(seal.data, format);
    } catch (error) {
      const detected = detectImageFormat(seal.data, 'Seal.esl');
      if (!allowRetry || detected === 'unknown' || detected === format) {
        throw error;
      }
      this.options.warnings.warn(
        'W_IMAGE_DECODE',
        `签章图片按 ${format} 解码失败，改按魔术字节识别为 ${detected} 重试`,
      );
      return this.decodeBitmap(seal, detected, false);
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

  /**
   * 释放一张位图 Seal 持有的平台资源。
   *
   * @param image 解码结果。
   */
  private disposeImage(image: DecodedImage): void {
    const close = (image.data as { close?: () => void }).close;
    if (typeof close !== 'function') return;
    try {
      close.call(image.data);
    } catch {
      // close 失败不影响释放流程。
    }
  }
}

/** 取错误信息文本。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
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
