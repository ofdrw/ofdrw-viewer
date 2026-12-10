/**
 * MediaService：索引排序/条数上限、页作用域解析、声明大小预检与内容读取。
 *
 * 不构造完整文档：页运行时用 EntryProvider 桩，条目读取用最小端口。
 */

import { describe, expect, it } from 'vitest';
import { MediaService } from '../../src/api/media-service';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import type { ResourceLimits } from '../../src/api/types';
import type { ReadEntryPort, EntryProvider } from '../../src/api/ports';
import type { DocumentModel, MediaResource } from '../../src/model/types';
import type { PageEntry } from '../../src/api/ports';
import type { OFDWarning } from '../../src/warnings';
import { createWarningCollector } from '../../src/api/warnings';
import { OFDError, isOFDError } from '../../src/errors';

const DOC_MEDIA: MediaResource = {
  id: '10',
  kind: 'video',
  mediaFile: 'Doc_0/v.mp4',
  mimeType: 'video/mp4',
  format: 'MP4',
  scope: 'public',
  declaredIn: 'Doc_0/PublicRes.xml',
};

const PAGE_MEDIA: MediaResource = {
  id: '20',
  kind: 'audio',
  mediaFile: 'Doc_0/Pages/Page_2/a.mp3',
  mimeType: 'audio/mpeg',
  format: 'MP3',
  scope: 'page',
  declaredIn: 'Doc_0/Pages/Page_2/Res.xml',
};

const CONTENT = Uint8Array.from([1, 2, 3, 4]);

/** 构造服务与调用记录。 */
function createService(options: {
  limits?: Partial<ResourceLimits>;
  isClosed?: () => boolean;
  media?: ReadonlyMap<string, MediaResource>;
} = {}): {
  service: MediaService;
  warnings: OFDWarning[];
  indexed: number[];
} {
  const close = new AbortController();
  const warnings: OFDWarning[] = [];
  const indexed: number[] = [];
  const media = options.media ?? new Map([[DOC_MEDIA.id, DOC_MEDIA]]);
  const entries: ReadEntryPort = {
    read: async (path) => {
      if (path === DOC_MEDIA.mediaFile) return CONTENT;
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少条目 ${path}`);
    },
    has: () => true,
    stat: (path) => {
      if (path === DOC_MEDIA.mediaFile) return { size: CONTENT.byteLength };
      if (path === PAGE_MEDIA.mediaFile) return { size: 2 };
      return undefined;
    },
    readUpTo: async (path, _maxBytes) => {
      if (path === DOC_MEDIA.mediaFile) return CONTENT;
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少条目 ${path}`);
    },
  };
  const pageEntry = {
    resources: {
      getMedia: (id: string) => {
        if (id === PAGE_MEDIA.id) return PAGE_MEDIA;
        return undefined;
      },
    },
  } as unknown as PageEntry;
  const emptyEntry = {
    resources: { getMedia: () => undefined },
  } as unknown as PageEntry;
  const entryProvider: EntryProvider = {
    getEntry: async (index) => {
      if (index === 1) return pageEntry;
      return emptyEntry;
    },
  };
  const service = new MediaService({
    document: { pageCount: 2 } as DocumentModel,
    entries,
    entryProvider,
    media,
    limits: { ...DEFAULT_RESOURCE_LIMITS, ...(options.limits ?? {}) },
    warnings: createWarningCollector((warning) => warnings.push(warning)),
    closeSignal: close.signal,
    isClosed: options.isClosed ?? (() => false),
    onIndex: (count) => indexed.push(count),
  });
  return { service, warnings, indexed };
}

/** 读取错误码。 */
function errorCode(error: unknown): string | undefined {
  if (isOFDError(error)) return error.code;
  return undefined;
}

describe('MediaService', () => {
  it('list 排序、补齐声明大小并缓存；超过条数上限时 warning', async () => {
    const { service, indexed } = createService();
    const list = await service.list();
    expect(list.map((item) => item.id)).toEqual(['10']);
    expect(list[0]?.sizeBytes).toBe(CONTENT.byteLength);
    expect((await service.list())[0]).toBe(list[0]);
    expect(indexed).toEqual([1]);

    const limited = createService({
      limits: { maxMediaResourceCount: 1 },
      media: new Map([
        [DOC_MEDIA.id, DOC_MEDIA],
        [PAGE_MEDIA.id, PAGE_MEDIA],
      ]),
    });
    const result = await limited.service.list();
    expect(result.map((item) => item.id)).toEqual(['10']);
    expect(limited.warnings.some((warning) => warning.code === 'W_MEDIA_LIMIT')).toBe(true);
  });

  it('one 按页作用域解析；无页上下文回退并 warning；越界抛 OFD_PAGE_NOT_FOUND', async () => {
    const { service, warnings } = createService();
    expect((await service.one('10'))?.id).toBe('10');
    expect(await service.one('999')).toBeUndefined();

    expect((await service.one('20', { pageIndex: 1 }))?.id).toBe('20');
    expect(await service.one('20', { pageIndex: 0 })).toBeUndefined();
    expect((await service.one('20'))?.id).toBe('20');
    expect(warnings.some((warning) => warning.code === 'W_MEDIA_SCOPE_AMBIGUOUS')).toBe(true);

    const error = await service.one('10', { pageIndex: 9 }).catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_PAGE_NOT_FOUND');
  });

  it('data 读取字节；声明大小超过上限时预检抛错；缺失资源 warning 后返回 undefined', async () => {
    const { service } = createService();
    expect(await service.data('10')).toEqual(CONTENT);
    expect(await service.data('10', { maxBytes: CONTENT.byteLength })).toEqual(CONTENT);

    const limited = await service
      .data('10', { maxBytes: CONTENT.byteLength - 1 })
      .catch((caught: unknown) => caught);
    expect(errorCode(limited)).toBe('OFD_LIMIT_EXCEEDED');

    const missing = createService({
      media: new Map([
        [
          '30',
          {
            ...DOC_MEDIA,
            id: '30',
            mediaFile: 'Doc_0/missing.mp4',
          },
        ],
      ]),
    });
    expect(await missing.service.data('30')).toBeUndefined();
    expect(missing.warnings.some((warning) => warning.code === 'W_MEDIA_RESOURCE')).toBe(true);
  });

  it('clear 清空索引缓存；关闭后抛 OFD_CLOSED', async () => {
    const { service, indexed } = createService();
    await service.list();
    service.clear();
    await service.list();
    expect(indexed).toEqual([1, 1]);

    let closed = false;
    const closing = createService({ isClosed: () => closed });
    closed = true;
    const error = await closing.service.list().catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_CLOSED');
  });
});
