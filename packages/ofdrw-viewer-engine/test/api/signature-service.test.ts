/**
 * SignatureService：索引/条目、SignedValue、位图 Seal 缓存与矢量章边界。
 *
 * 用假 XML/条目端口，不构造完整文档；位图解码由回调桩提供。
 */

import { describe, expect, it } from 'vitest';
import { SignatureService, VectorSealError } from '../../src/api/signature-service';
import { createWarningCollector } from '../../src/api/warnings';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import { parseXml } from '../../src/xml/parser';
import type { XmlStore } from '../../src/api/xml-store';
import type { ReadEntryPort } from '../../src/api/ports';
import type { DecodedImage } from '../../src/common/types';
import type { DocumentModel, SealImage } from '../../src/model/types';
import type { OFDWarning } from '../../src/warnings';
import { OFDError, isOFDError } from '../../src/errors';

const INDEX_PATH = 'Doc_0/Signs/Signatures.xml';
const SIGNATURE_PATH = 'Doc_0/Signs/S1/Signature.xml';
const SIGNED_VALUE_PATH = 'Doc_0/Signs/S1/SignedValue.dat';
const SIGNED_VALUE = Uint8Array.from([0x30, 0x03, 0x02, 0x01, 0x01]);

const NS = 'xmlns:ofd="http://www.ofdspec.org/2016"';

/** 索引 XML。 */
function indexXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Signatures ${NS}><ofd:Signature ID="s1" Type="Seal" BaseLoc="S1/Signature.xml"/></ofd:Signatures>`;
}

/** Signature.xml。 */
function signatureXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Signature ${NS}>
  <ofd:SignedInfo>
    <ofd:SignatureDateTime>2026-01-02 03:04:05</ofd:SignatureDateTime>
    <ofd:References><ofd:Reference FileRef="/OFD.xml"/></ofd:References>
    <ofd:StampAnnot ID="a1" PageRef="1" Boundary="1 2 3 4"/>
  </ofd:SignedInfo>
  <ofd:SignedValue>SignedValue.dat</ofd:SignedValue>
</ofd:Signature>`;
}

/** 可观察 close 的假图片。 */
function fakeImage(closed: string[]): DecodedImage {
  return {
    width: 4,
    height: 4,
    kind: 'source',
    data: {
      close: (): void => {
        closed.push('seal');
      },
    } as unknown as DecodedImage['data'],
  };
}

/** 构造服务与调用记录。 */
function createService(): {
  service: SignatureService;
  reads: string[];
  xmlReads: string[];
  decoded: string[];
  closed: string[];
} {
  const close = new AbortController();
  const reads: string[] = [];
  const xmlReads: string[] = [];
  const decoded: string[] = [];
  const closed: string[] = [];
  const files = new Map<string, string>([
    [INDEX_PATH, indexXml()],
    [SIGNATURE_PATH, signatureXml()],
  ]);
  const xml: Pick<XmlStore, 'read'> = {
    read: async (path) => {
      xmlReads.push(path);
      const content = files.get(path);
      if (content === undefined) throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少 ${path}`);
      return parseXml(new TextEncoder().encode(content));
    },
  };
  const entries: ReadEntryPort = {
    read: async (path) => {
      reads.push(path);
      if (path === SIGNED_VALUE_PATH) return SIGNED_VALUE;
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少 ${path}`);
    },
    has: () => true,
  };
  const service = new SignatureService({
    document: { pages: [{ id: '1' }] } as DocumentModel,
    entries,
    xml,
    warnings: createWarningCollector((warning: OFDWarning) => void warning),
    limits: { ...DEFAULT_RESOURCE_LIMITS, maxEntryBytes: 1024 * 1024, maxXmlBytes: 1024 * 1024 },
    closeSignal: close.signal,
    isClosed: () => false,
    signatureIndexPath: INDEX_PATH,
    decodeSealImage: async (_bytes, format) => {
      decoded.push(format);
      return fakeImage(closed);
    },
  });
  return { service, reads, xmlReads, decoded, closed };
}

/** 构造 Seal 元数据。 */
function sealOf(type: string, data = Uint8Array.from([1, 2, 3])): SealImage {
  return {
    version: 'v4',
    type,
    data,
    width: 10,
    height: 10,
    cacheKey: `seal-${type}`,
  };
}

/** 取错误码。 */
function errorCode(error: unknown): string | undefined {
  if (isOFDError(error)) return error.code;
  return undefined;
}

describe('SignatureService', () => {
  it('entries 按索引解码元数据并缓存；signedValue 返回原始字节', async () => {
    const { service, xmlReads, reads } = createService();
    const entries = await service.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: 's1',
      type: 'Seal',
      hasSignedValue: true,
      signedValuePath: SIGNED_VALUE_PATH,
    });
    expect(entries[0]?.stamps[0]).toMatchObject({ id: 'a1', pageId: '1', pageIndex: 0 });
    expect(xmlReads).toEqual([INDEX_PATH, SIGNATURE_PATH]);
    // 缓存：再次读取不重复解析 XML。
    expect((await service.entries())[0]).toBe(entries[0]);
    expect(xmlReads).toEqual([INDEX_PATH, SIGNATURE_PATH]);

    const value = await service.signedValue('s1');
    expect(value?.data).toEqual(SIGNED_VALUE);
    expect(value?.byteLength).toBe(SIGNED_VALUE.byteLength);
    expect(await service.signedValue('missing')).toBeUndefined();
    expect(reads).toContain(SIGNED_VALUE_PATH);
  });

  it('位图 Seal 解码按 cacheKey 共享；clear 释放并清空缓存', async () => {
    const { service, decoded, closed } = createService();
    const first = await service.sealImage(sealOf('PNG'));
    const second = await service.sealImage(sealOf('PNG'));
    expect(first).toBe(second);
    expect(decoded).toEqual(['png']);
    expect(closed).toEqual([]);

    service.clear();
    expect(closed).toEqual(['seal']);
  });

  it('矢量章（OFD/zip）抛 VectorSealError', async () => {
    const { service } = createService();
    const ofdError = await service.sealImage(sealOf('OFD')).catch((caught: unknown) => caught);
    expect(ofdError).toBeInstanceOf(VectorSealError);
    expect(errorCode(ofdError)).toBe('OFD_IMAGE_DECODE');

    const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const zipError = await service.sealImage(sealOf('PNG', zip)).catch((caught: unknown) => caught);
    expect(zipError).toBeInstanceOf(VectorSealError);
  });

  it('位图解码失败时按魔术字节重试', async () => {
    const close = new AbortController();
    const attempts: string[] = [];
    const service = new SignatureService({
      document: { pages: [{ id: '1' }] } as DocumentModel,
      entries: { read: async () => SIGNED_VALUE, has: () => true },
      xml: { read: async () => parseXml(new TextEncoder().encode(indexXml())) },
      warnings: createWarningCollector(),
      limits: { ...DEFAULT_RESOURCE_LIMITS, maxEntryBytes: 1024, maxXmlBytes: 1024 },
      closeSignal: close.signal,
      isClosed: () => false,
      signatureIndexPath: INDEX_PATH,
      decodeSealImage: async (_bytes, format) => {
        attempts.push(format);
        if (format === 'png') throw new Error('bad png');
        return fakeImage([]);
      },
    });
    // 魔术字节识别为 JPEG 的重试路径：构造 JPEG 头，声明类型为 PNG。
    const jpegLike = sealOf('PNG', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]));
    const image = await service.sealImage(jpegLike);
    expect(image.width).toBe(4);
    expect(attempts).toEqual(['png', 'jpeg']);
  });
});
