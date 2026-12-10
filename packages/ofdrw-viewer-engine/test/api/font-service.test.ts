/**
 * FontService：字体资源清单、缺失字体 warning、字节缓存与 dispose 幂等。
 *
 * 用真实 FontLibrary（无宿主字体来源）与最小读取端口，不构造完整文档。
 */

import { describe, expect, it } from 'vitest';
import { FontService } from '../../src/api/font-service';
import { FontLibrary } from '../../src/font/provider';
import { DEFAULT_RESOURCE_LIMITS } from '../../src/api/types';
import { createWarningCollector } from '../../src/api/warnings';
import type { ReadEntryPort } from '../../src/api/ports';
import type { DocumentResourceIndex } from '../../src/resource/types';
import type { FontResource } from '../../src/model/types';
import type { OFDWarning } from '../../src/warnings';
import { OFDError, isOFDError } from '../../src/errors';

/** 构造文档级资源索引（仅字体）。 */
function createIndex(fonts: FontResource[]): DocumentResourceIndex {
  return {
    fonts: new Map(fonts.map((font) => [font.id, font])),
    images: new Map(),
    media: new Map(),
    drawParams: new Map(),
    compositeGraphicUnits: new Map(),
    patterns: new Map(),
    colorSpaces: new Map(),
    publicRes: [],
    documentRes: [],
  };
}

/** 构造字体资源。 */
function fontOf(id: string, extra: Partial<FontResource> = {}): FontResource {
  return {
    id,
    fontName: `font-${id}`,
    charset: 'unicode',
    serif: false,
    bold: false,
    italic: false,
    fixedSize: false,
    ...extra,
  };
}

/** 构造服务与调用记录。 */
function createService(options: {
  fonts?: FontResource[];
  isClosed?: () => boolean;
  library?: FontLibrary;
  libraryWarnings?: OFDWarning[];
} = {}): { service: FontService; reads: string[]; warnings: OFDWarning[] } {
  const close = new AbortController();
  const reads: string[] = [];
  const warnings: OFDWarning[] = [];
  const entries: ReadEntryPort = {
    read: async (path) => {
      reads.push(path);
      if (path === 'Doc_0/Res/font.ttf') return Uint8Array.from([1, 2, 3]);
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少 ${path}`);
    },
    has: () => true,
    readUpTo: async (path) => {
      reads.push(path);
      if (path === 'Doc_0/Res/font.ttf') return Uint8Array.from([1, 2, 3]);
      throw new OFDError('OFD_ENTRY_NOT_FOUND', `缺少 ${path}`);
    },
  };
  const library =
    options.library ??
    new FontLibrary({
      onWarning: (code, message, context) => {
        const warning: OFDWarning = { code, message };
        if (context?.resourceId !== undefined) warning.resourceId = context.resourceId;
        options.libraryWarnings?.push(warning);
      },
    });
  const service = new FontService({
    documentResources: createIndex(options.fonts ?? []),
    entries,
    warnings: createWarningCollector((warning) => warnings.push(warning)),
    limits: DEFAULT_RESOURCE_LIMITS,
    closeSignal: close.signal,
    isClosed: options.isClosed ?? (() => false),
    library,
    cacheBytes: 1024 * 1024,
  });
  return { service, reads, warnings };
}

/** 取错误码。 */
function errorCode(error: unknown): string | undefined {
  if (isOFDError(error)) return error.code;
  return undefined;
}

describe('FontService', () => {
  it('resources 按 ID 字符串升序并省略缺失的可选字段', () => {
    const plain = fontOf('2');
    const full = fontOf('10', { familyName: 'Family', fontFile: 'Doc_0/Res/font.ttf' });
    const { service } = createService({ fonts: [plain, full] });
    const resources = service.resources();
    expect(resources.map((item) => item.id)).toEqual(['10', '2']);
    expect(resources[0]).toMatchObject({ familyName: 'Family', fontFile: 'Doc_0/Res/font.ttf' });
    expect('familyName' in resources[1]).toBe(false);
    expect('fontFile' in resources[1]).toBe(false);
    expect(resources.every((item) => item.documentLevel)).toBe(true);
  });

  it('字体缺失时由字体库上报 W_FONT_MISSING，loadFaces 返回空映射', async () => {
    const libraryWarnings: OFDWarning[] = [];
    const { service } = createService({
      fonts: [fontOf('1')],
      libraryWarnings,
    });
    const faces = await service.loadFaces([fontOf('1')]);
    expect(faces.size).toBe(0);
    expect(libraryWarnings.some((warning) => warning.code === 'W_FONT_MISSING')).toBe(true);
  });

  it('内嵌字体字节按路径缓存，多次加载只读取一次', async () => {
    const font = fontOf('1', { fontFile: 'Doc_0/Res/font.ttf' });
    const { service, reads } = createService({ fonts: [font] });
    await service.loadFaces([font]);
    await service.loadFaces([font]);
    expect(reads).toEqual(['Doc_0/Res/font.ttf']);
  });

  it('dispose 可重复调用；关闭后 loadFaces 抛 OFD_CLOSED', async () => {
    const { service } = createService();
    expect(() => {
      service.dispose();
      service.dispose();
    }).not.toThrow();
    await expect(service.loadFaces([], undefined)).resolves.toBeDefined();

    let closed = false;
    const closing = createService({ isClosed: () => closed });
    closed = true;
    const error = await closing.service.loadFaces([]).catch((caught: unknown) => caught);
    expect(errorCode(error)).toBe('OFD_CLOSED');
  });
});
