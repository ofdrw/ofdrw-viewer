/**
 * AttachmentService：索引缓存、元信息查询、大小限制与内容读取。
 *
 * 直接构造服务，不经过 OFDDocument；条目读取用最小假端口。
 */

import { describe, expect, it } from 'vitest';
import { buildXmlDocument } from '../fixtures/xml';
import { AttachmentService } from '../../src/api/attachment-service';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import type { ResourceLimits } from '../../src/api/types';
import type { ReadEntryPort } from '../../src/api/ports';
import type { DocumentModel } from '../../src/model/types';
import type { OFDWarning } from '../../src/warnings';
import { OFDError, isOFDError } from '../../src/errors';
import { createWarningCollector } from '../../src/api/warnings';

const XML_PATH = 'Doc_0/Attachments.xml';
const FILE_PATH = 'Doc_0/Res/a.pdf';
const CONTENT = Uint8Array.from([1, 2, 3, 4, 5]);

/** 构造 Attachments.xml 字节。 */
function attachmentsXml(): Uint8Array {
  return new TextEncoder().encode(
    buildXmlDocument({
      name: 'ofd:Attachments',
      attrs: { 'xmlns:ofd': 'http://www.ofdspec.org/2016' },
      children: [
        {
          name: 'ofd:Attachment',
          attrs: { ID: '1', Name: 'a', Format: 'PDF', Size: '1' },
          children: [{ name: 'ofd:FileLoc', children: ['Res/a.pdf'] }],
        },
      ],
    }),
  );
}

/** 构造服务与读取记录。 */
function createService(options: {
  limits?: Partial<ResourceLimits>;
  isClosed?: () => boolean;
  hasContent?: boolean;
} = {}): { service: AttachmentService; reads: string[]; warnings: OFDWarning[] } {
  const close = new AbortController();
  const reads: string[] = [];
  const warnings: OFDWarning[] = [];
  const hasContent = options.hasContent ?? true;
  const entries: ReadEntryPort = {
    read: async (path) => {
      reads.push(path);
      if (path === XML_PATH) return attachmentsXml();
      if (hasContent && path === FILE_PATH) return CONTENT;
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少条目 ${path}`);
    },
    has: () => true,
  };
  const service = new AttachmentService({
    document: { attachmentsFile: XML_PATH } as DocumentModel,
    entries,
    warnings: createWarningCollector((warning) => warnings.push(warning)),
    limits: { ...DEFAULT_RESOURCE_LIMITS, ...(options.limits ?? {}) },
    closeSignal: close.signal,
    isClosed: options.isClosed ?? (() => false),
  });
  return { service, reads, warnings };
}

/** 读取错误码。 */
function errorCode(error: unknown): string | undefined {
  if (isOFDError(error)) return error.code;
  return undefined;
}

describe('AttachmentService', () => {
  it('list 解析索引并缓存；按名称/格式查询', async () => {
    const { service, reads } = createService();
    const list = await service.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: '1',
      name: 'a',
      format: 'PDF',
      size: 1024,
      contentType: 'application/pdf',
    });
    expect((await service.list())[0]).toBe(list[0]);
    expect(reads).toEqual([XML_PATH]);

    expect((await service.byName('a'))?.id).toBe('1');
    expect(await service.byName('missing')).toBeUndefined();
    expect((await service.byFormat('pdf')).map((item) => item.id)).toEqual(['1']);
    expect(await service.byFormat('')).toEqual([]);
  });

  it('size/read 读取声明与内容；内容缺失时 warning 并返回 undefined', async () => {
    const { service, warnings } = createService();
    expect(await service.size('1')).toBe(1024);
    expect(await service.read('1')).toEqual(CONTENT);

    const missing = createService({ hasContent: false });
    expect(await missing.service.read('1')).toBeUndefined();
    expect(missing.warnings.some((item) => item.code === 'W_ATTACHMENT_RESOURCE')).toBe(true);
    expect(missing.warnings).not.toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('声明大小超过 maxAttachmentBytes 时抛 OFD_LIMIT_EXCEEDED', async () => {
    const { service } = createService({ limits: { maxAttachmentBytes: 512 } });
    const error = await service.size('1').catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_LIMIT_EXCEEDED');
  });

  it('save 分块写出；sink 抛错原样上抛', async () => {
    const { service } = createService();
    const chunks: Uint8Array[] = [];
    const written = await service.save('1', (chunk) => {
      chunks.push(chunk);
    }, { chunkSize: 2 });
    expect(written).toBe(CONTENT.byteLength);
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([2, 2, 1]);

    const failure = new Error('disk full');
    await expect(
      service.save('1', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it('clear 清空索引缓存；关闭后抛 OFD_CLOSED', async () => {
    const { service, reads } = createService();
    await service.list();
    service.clear();
    expect(await service.list()).toHaveLength(1);
    expect(reads).toEqual([XML_PATH, XML_PATH]);

    let closed = false;
    const closing = createService({ isClosed: () => closed });
    closed = true;
    const error = await closing.service.list().catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_CLOSED');
  });
});
