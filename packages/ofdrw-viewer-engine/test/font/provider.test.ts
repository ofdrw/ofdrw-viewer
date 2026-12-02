/**
 * 字体来源匹配、字体库缓存与逐字形回退测试（设计方案 12.2）。
 */

import { describe, expect, it } from 'vitest';
import type { FontInput, FontMatchRequest, FontProvider } from '../../src/platform/font-provider';
import type { FontResource } from '../../src/model/types';
import type { FontWarningCallback } from '../../src/font/types';
import {
  FontLibrary,
  fontResourceRequest,
  resolveGlyph,
} from '../../src/font/provider';
import {
  DEFAULT_FONT_ALIASES,
  expandFontName,
  fontNamesMatch,
  normalizeFontName,
} from '../../src/font/aliases';
import { ensureFixtures, readFixture } from './fixtures';
import { createFakeFace } from '../text-layout/fake-font';

const fixtures = ensureFixtures();

/** 缺少系统字体/样本内嵌字体时 skip；fixture 来源与 skip 策略见 test/font/README.md。 */

/** 构造字体资源。 */
function makeFontResource(overrides: Partial<FontResource> = {}): FontResource {
  return {
    id: '1',
    fontName: 'DejaVu Sans',
    charset: 'unicode',
    serif: false,
    bold: false,
    italic: false,
    fixedSize: false,
    ...overrides,
  };
}

/** 收集字体层 warning。 */
function collectWarnings(): { callback: FontWarningCallback; warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    callback: (code, message) => warnings.push(`${code}:${message}`),
  };
}

describe('字体名别名', () => {
  it('归一化大小写/空格/标点', () => {
    expect(normalizeFontName('Microsoft YaHei')).toBe('microsoftyahei');
    expect(normalizeFontName(' 宋体 ')).toBe('宋体');
  });

  it('内置别名组互通', () => {
    expect(fontNamesMatch('宋体', 'SimSun')).toBe(true);
    expect(fontNamesMatch('黑体', 'SimHei')).toBe(true);
    expect(fontNamesMatch('楷体', 'KaiTi')).toBe(true);
    expect(fontNamesMatch('仿宋', 'FangSong')).toBe(true);
    expect(fontNamesMatch('小标宋体', 'HGXBS_CNKI')).toBe(true);
    expect(fontNamesMatch('小标宋体', '华光小标宋_CNKI')).toBe(true);
    expect(fontNamesMatch('微软雅黑', 'Microsoft YaHei')).toBe(true);
    expect(fontNamesMatch('Noto Serif CJK SC', '宋体')).toBe(true);
    expect(fontNamesMatch('DejaVu Sans', 'SimSun')).toBe(false);
    expect(fontNamesMatch('Nimbus Roman', 'Times New Roman')).toBe(true);
    expect(fontNamesMatch('NimbusRoman-Regular', 'Times New Roman')).toBe(true);
  });

  it('宿主可扩展别名组', () => {
    const aliases = [...DEFAULT_FONT_ALIASES, ['测试字体', 'Test Font']];
    expect(fontNamesMatch('测试字体', 'test-font', aliases)).toBe(true);
    expect(expandFontName('Test Font', aliases)).toContain('测试字体');
  });
});

describe('fontResourceRequest', () => {
  it('把 FontResource 转成 FontProvider 请求', () => {
    const resource = makeFontResource({
      fontName: '宋体',
      familyName: 'SimSun',
      charset: 'prc',
      bold: true,
      italic: true,
      serif: true,
      fixedSize: true,
    });
    expect(fontResourceRequest(resource)).toEqual({
      fontName: '宋体',
      familyName: 'SimSun',
      charset: 'prc',
      bold: true,
      italic: true,
      serif: true,
      fixedSize: true,
    });
  });
});

describe('FontLibrary 内嵌字体缓存', () => {
  it.skipIf(!fixtures.dejavu)('同一 fontFile + 字体名复用同一 FontFace', () => {
    const library = new FontLibrary();
    const first = makeFontResource({ id: '1', fontFile: 'Res/font.ttf' });
    const second = makeFontResource({ id: '2', fontFile: 'Res/font.ttf' });
    const bytes = readFixture(fixtures.dejavu as string);
    const faceA = library.registerEmbedded(first, bytes);
    const faceB = library.registerEmbedded(second, bytes);
    expect(faceA).not.toBeNull();
    expect(faceB).toBe(faceA);

    const faceC = library.registerEmbedded(
      makeFontResource({ id: '3', fontFile: 'Res/font.ttf', fontName: 'Other Name' }),
      bytes,
    );
    expect(faceC).not.toBe(faceA);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('FontResource 声明的粗/斜体参与合成样式判定', () => {
    const library = new FontLibrary();
    const face = library.registerEmbedded(
      makeFontResource({ id: '1', bold: true, italic: true, fontFile: 'Res/dejavu.ttf' }),
      readFixture(fixtures.dejavu as string),
    );
    expect(face?.bold).toBe(true);
    expect(face?.italic).toBe(true);
    library.dispose();
  });

  it.skipIf(!fixtures.notoTtc)('同一 TTC 按不同 FontName 选择不同字体面', () => {
    const library = new FontLibrary();
    const bytes = readFixture(fixtures.notoTtc as string);
    const sc = library.registerEmbedded(
      makeFontResource({ id: '1', fontName: 'Noto Serif CJK SC', fontFile: 'Res/noto.ttc' }),
      bytes,
    );
    const jp = library.registerEmbedded(
      makeFontResource({ id: '2', fontName: 'Noto Serif CJK JP', fontFile: 'Res/noto.ttc' }),
      bytes,
    );
    expect(sc?.family).toContain('SC');
    expect(jp?.family).toContain('JP');
    expect(sc).not.toBe(jp);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('解析失败时 warning 而非抛错', () => {
    const { callback, warnings } = collectWarnings();
    const library = new FontLibrary({ onWarning: callback });
    const face = library.registerEmbedded(
      makeFontResource({ id: '9', fontFile: 'Res/broken.ttf' }),
      new Uint8Array([1, 2, 3, 4]),
    );
    expect(face).toBeNull();
    expect(warnings.some((warning) => warning.startsWith('W_FONT_MISSING'))).toBe(true);
    library.dispose();
  });
});

describe('FontLibrary 宿主 provider 与补充字体', () => {
  it.skipIf(!fixtures.dejavu)('调用 provider 并把返回字节解析为主字体', async () => {
    const requests: FontMatchRequest[] = [];
    const provider: FontProvider = {
      async match(request) {
        requests.push(request);
        return { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' };
      },
    };
    const library = new FontLibrary({ fontProvider: provider });
    const resource = makeFontResource({ fontName: 'DejaVu Sans' });
    const faces = await library.resolve(resource);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(fontResourceRequest(resource));
    expect(faces?.primary.family).toContain('DejaVu');
    expect(faces?.fallbacks).toEqual([]);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('provider 返回替代 family 时不信任显式 gid', async () => {
    const provider: FontProvider = {
      async match() {
        return { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' };
      },
    };
    const library = new FontLibrary({ fontProvider: provider });
    const faces = await library.resolve(makeFontResource({ fontName: 'Not The Font' }));
    expect(faces?.primary.family).toContain('DejaVu');
    expect(faces?.primary.explicitGlyphs).toBe(false);
    // 文档 GID 属于原字体，替代字体下不得套用，也不回落 cmap。
    expect(resolveGlyph(0x41, 37, faces!)).toEqual({ glyph: null, untrustedGid: true });
    // 无文档 GID 时仍按 TextCode 走 cmap：DejaVu 的 'A' 为 36。
    const byCode = resolveGlyph(0x41, undefined, faces!);
    if (!byCode?.glyph) throw new Error('期望解析出 cmap 字形');
    expect(byCode.glyph.id).toBe(36);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('provider 抛错时 warning 并继续回退', async () => {
    const { callback, warnings } = collectWarnings();
    const provider: FontProvider = {
      match() {
        throw new Error('provider boom');
      },
    };
    const library = new FontLibrary({
      fontProvider: provider,
      supplementaryFonts: [{ data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' }],
      onWarning: callback,
    });
    const faces = await library.resolve(makeFontResource());
    expect(faces?.primary.family).toContain('DejaVu');
    expect(warnings.some((warning) => warning.includes('FontProvider 匹配失败'))).toBe(true);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('provider 按需返回宿主读好的 { data }', async () => {
    let calls = 0;
    const provider: FontProvider = {
      async match() {
        calls += 1;
        return { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' };
      },
    };
    const library = new FontLibrary({ fontProvider: provider });
    const faces = await library.resolve(makeFontResource());
    expect(calls).toBe(1);
    expect(faces?.primary.family).toContain('DejaVu');
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('provider 返回旧来源（无 data）时 warning 并继续回退', async () => {
    const { callback, warnings } = collectWarnings();
    const provider: FontProvider = {
      async match() {
        return { url: 'https://example.test/font.ttf', family: 'DejaVu Sans' } as unknown as FontInput;
      },
    };
    const library = new FontLibrary({
      fontProvider: provider,
      supplementaryFonts: [{ data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' }],
      onWarning: callback,
    });
    const faces = await library.resolve(makeFontResource({ fontName: 'Missing Font' }));
    expect(faces?.primary.family).toContain('DejaVu');
    expect(warnings.some((warning) => warning.includes('字体来源缺少 data'))).toBe(true);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('supplementaryFonts 的 data 来源采用实际 family', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [{ data: readFixture(fixtures.dejavu as string) }],
    });
    const faces = await library.resolve(makeFontResource({ fontName: 'Missing Font' }));
    expect(faces?.primary.family).toContain('DejaVu');
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu || !fixtures.embeddedCjk)('supplementaryFonts 作为缺字回退', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [
        { data: readFixture(fixtures.embeddedCjk as string), family: 'SimSun' },
      ],
    });
    const libraryFaces = library.registerEmbedded(
      makeFontResource({ id: '1', fontName: 'DejaVu Sans', fontFile: 'Res/dejavu.ttf' }),
      readFixture(fixtures.dejavu as string),
    );
    expect(libraryFaces).not.toBeNull();
    const faces = await library.resolve(
      makeFontResource({ id: '1', fontName: 'DejaVu Sans', fontFile: 'Res/dejavu.ttf' }),
    );
    expect(faces).not.toBeNull();
    expect(faces?.fallbacks.length).toBeGreaterThan(0);

    const latin = resolveGlyph(0x41, undefined, faces!);
    if (!latin?.glyph) throw new Error('期望主字体命中拉丁字形');
    expect(latin.fallback).toBe(false);
    const cjk = resolveGlyph(0x4e2d, undefined, faces!);
    if (!cjk?.glyph) throw new Error('期望回退字体命中 CJK 字形');
    expect(cjk.fallback).toBe(true);
    expect(cjk.glyph.id).toBe(1117);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('无内嵌/无 provider 时 supplementaryFonts 作为主字体', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [{ data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' }],
    });
    const faces = await library.resolve(makeFontResource({ fontName: 'Missing Font' }));
    expect(faces?.primary.family).toContain('DejaVu');
    const resolved = resolveGlyph(0x41, undefined, faces!);
    if (!resolved?.glyph) throw new Error('期望 cmap 命中主字体');
    expect(resolved.face).toBe(faces?.primary);
    library.dispose();
  });

  it('完全无字体时返回 null 并 W_FONT_MISSING', async () => {
    const { callback, warnings } = collectWarnings();
    const library = new FontLibrary({ onWarning: callback });
    const faces = await library.resolve(makeFontResource({ fontFile: 'missing.ttf' }));
    expect(faces).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('W_FONT_MISSING');
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('dispose 后 resolve 返回 null', async () => {
    const library = new FontLibrary();
    library.dispose();
    expect(await library.resolve(makeFontResource())).toBeNull();
  });
});

describe('resolveGlyph', () => {
  it.skipIf(!fixtures.dejavu || !fixtures.stripped)('显式 gid 只对主字体有效', () => {
    const library = new FontLibrary();
    const primary = library.registerEmbedded(
      makeFontResource({ id: '1', fontName: 'Subset', fontFile: 'Res/subset.otf' }),
      readFixture(fixtures.stripped as string),
    );
    expect(primary).not.toBeNull();
    const fallback = library.registerEmbedded(
      makeFontResource({ id: '2', fontName: 'DejaVu Sans', fontFile: 'Res/dejavu.ttf' }),
      readFixture(fixtures.dejavu as string),
    );
    const faces = { primary: primary!, fallbacks: [fallback!] };

    const explicit = resolveGlyph(0x4e2d, 11, faces);
    if (!explicit?.glyph) throw new Error('期望显式 GID 命中主字体');
    expect(explicit.face).toBe(primary);
    expect(explicit.glyph.id).toBe(11);

    // 主字体无 cmap 且无显式 gid 时，逐字形回退到 DejaVu（DejaVu 无“中”字形）。
    const missing = resolveGlyph(0x4e2d, undefined, faces);
    expect(missing).toBeNull();
    library.dispose();
  });
});
describe('resolveGlyph 与替代字体', () => {
  it('explicitGlyphs=false 时文档 gid 不可用，返回 untrustedGid', () => {
    const primary = createFakeFace({
      explicitGlyphs: false,
      glyphs: [{ gid: 5, advanceWidth: 100 }],
    });
    const fallback = createFakeFace({
      glyphs: [{ gid: 7, advanceWidth: 200, codePoints: [0x4e2d] }],
    });
    const resolved = resolveGlyph(0x4e2d, 5, { primary, fallbacks: [fallback] });
    expect(resolved).toEqual({ glyph: null, untrustedGid: true });

    // 无文档 gid 时仍按 cmap 的逐字形回退链解析。
    const byCode = resolveGlyph(0x4e2d, undefined, { primary, fallbacks: [fallback] });
    if (!byCode?.glyph) throw new Error('期望回退字体命中');
    expect(byCode.face).toBe(fallback);
    expect(byCode.glyph.id).toBe(7);
    expect(byCode.fallback).toBe(true);
  });

  it('explicitGlyphs=true 时优先使用显式 gid', () => {
    const primary = createFakeFace({
      explicitGlyphs: true,
      glyphs: [{ gid: 5, advanceWidth: 100 }],
    });
    const resolved = resolveGlyph(0x4e2d, 5, { primary, fallbacks: [] });
    if (!resolved?.glyph) throw new Error('期望显式 GID 命中主字体');
    expect(resolved.face).toBe(primary);
    expect(resolved.glyph.id).toBe(5);
  });

  it.skipIf(!fixtures.dejavu)('supplementary 实际 family 与请求完全匹配时信任显式 gid', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [
        { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' },
      ],
    });
    const faces = await library.resolve(
      makeFontResource({ fontName: 'DejaVu Sans', familyName: 'DejaVu Sans' }),
    );
    expect(faces?.primary.family).toContain('DejaVu');
    expect(faces?.primary.explicitGlyphs).toBe(true);
    const resolved = resolveGlyph(0x41, 36, faces!);
    if (!resolved?.glyph) throw new Error('期望显式 GID 命中主字体');
    expect(resolved.face).toBe(faces?.primary);
    expect(resolved.explicit).toBe(true);
    expect(resolved.glyph.id).toBe(36);
    library.dispose();
  });

  it.skipIf(!fixtures.times || !fixtures.nimbusRoman)(
    '精确 Times family 优先于 Nimbus 别名替代',
    async () => {
      const library = new FontLibrary({
        supplementaryFonts: [
          { data: readFixture(fixtures.nimbusRoman as string), family: 'Nimbus Roman' },
          { data: readFixture(fixtures.times as string), family: 'Times New Roman' },
        ],
      });
      const faces = await library.resolve(
        makeFontResource({ fontName: 'Times New Roman', familyName: 'Times New Roman' }),
      );
      expect(faces?.primary.family).toBe('Times New Roman');
      expect(faces?.primary.explicitGlyphs).toBe(true);
      library.dispose();
    },
  );

  it.skipIf(!fixtures.times)('Times New Roman 精确 family 采用显式连字 GID', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [
        { data: readFixture(fixtures.times as string), family: 'Times New Roman' },
      ],
    });
    const faces = await library.resolve(
      makeFontResource({ fontName: 'Times New Roman', familyName: 'Times New Roman' }),
    );
    expect(faces?.primary.family).toBe('Times New Roman');
    expect(faces?.primary.explicitGlyphs).toBe(true);
    const resolved = resolveGlyph(0x66, 191, faces!);
    if (!resolved?.glyph) throw new Error('期望显式连字 GID 命中主字体');
    expect(resolved.face).toBe(faces?.primary);
    expect(resolved.explicit).toBe(true);
    expect(resolved.glyph.id).toBe(191);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu)('supplementary 字体标记为替代字体，不套用原字体 GID', async () => {
    const library = new FontLibrary({
      supplementaryFonts: [
        { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' },
      ],
    });
    const faces = await library.resolve(makeFontResource({ fontName: 'Missing Font' }));
    expect(faces).not.toBeNull();
    expect(faces?.primary.explicitGlyphs).toBe(false);
    // 替代字体的 GID 语义已失效：不套用文档 GID，也不回落 cmap。
    expect(resolveGlyph(0x41, 37, faces!)).toEqual({ glyph: null, untrustedGid: true });
    const byCode = resolveGlyph(0x41, undefined, faces!);
    if (!byCode?.glyph) throw new Error('期望解析出 cmap 字形');
    expect(byCode.glyph.id).toBe(36);
    library.dispose();
  });

  it.skipIf(!fixtures.dejavu || !fixtures.nimbusRoman)(
    'Times 请求时优先选择 Nimbus Roman 衬线替代字体',
    async () => {
      const library = new FontLibrary({
        supplementaryFonts: [
          { data: readFixture(fixtures.dejavu as string), family: 'DejaVu Sans' },
          { data: readFixture(fixtures.nimbusRoman as string), family: 'Nimbus Roman' },
        ],
      });
      const faces = await library.resolve(makeFontResource({ fontName: 'Times New Roman' }));
      expect(faces?.primary.family).toContain('Nimbus');
      expect(faces?.primary.explicitGlyphs).toBe(false);
      expect(resolveGlyph(0x41, 36, faces!)).toEqual({ glyph: null, untrustedGid: true });
      const byCode = resolveGlyph(0x41, undefined, faces!);
      if (!byCode?.glyph) throw new Error('期望解析出 cmap 字形');
      expect(byCode.explicit).not.toBe(true);
      library.dispose();
    },
  );

  it('替代字体 + 纯 GID 占位符文本：不回落 cmap，返回 untrustedGid', () => {
    const primary = createFakeFace({
      explicitGlyphs: false,
      glyphs: [{ gid: 5, advanceWidth: 100 }],
    });
    const fallback = createFakeFace({
      glyphs: [{ gid: 7, advanceWidth: 200, codePoints: [0x4e2d] }],
    });
    const resolved = resolveGlyph(0xa4, 5, { primary, fallbacks: [fallback] });
    expect(resolved).toEqual({ glyph: null, untrustedGid: true });
  });

  it('原始字体 + 越界 GID：回落到 cmap 而不是判定为不可信任', () => {
    const primary = createFakeFace({
      explicitGlyphs: true,
      glyphs: [{ gid: 1, advanceWidth: 100, codePoints: [0x4e2d] }],
    });
    const resolved = resolveGlyph(0x4e2d, 99, { primary, fallbacks: [] });
    if (!resolved?.glyph) throw new Error('期望回落到 cmap');
    expect(resolved.explicit).not.toBe(true);
    expect(resolved.glyph.id).toBe(1);
  });

  it.skipIf(!fixtures.cjkTtf)('替代字体 + 原字体 GID 越界：判定 GID 不可信任', async () => {
    const library = new FontLibrary({
      defaultFonts: [
        { data: readFixture(fixtures.cjkTtf as string), family: 'Droid Sans Fallback' },
      ],
    });
    const faces = await library.resolve(makeFontResource({ fontName: 'Missing Font' }));
    expect(faces?.primary.explicitGlyphs).toBe(false);
    // Droid Sans Fallback 的 cmap 把 U+00A4 映射为 .notdef，GID 又不可套用。
    const resolved = resolveGlyph(0xa4, 1234, faces!);
    expect(resolved).toEqual({ glyph: null, untrustedGid: true });
    library.dispose();
  });
});

describe('resolveGlyph 符号字体顶替保护', () => {
  it('Symbol 缺失时不会用 Wingdings 的 PUA 字形顶替', () => {
    const primary = createFakeFace({
      family: 'Wingdings',
      glyphs: [{ gid: 10, symbolCodes: [0x3d] }],
    });
    const fallback = createFakeFace({
      family: 'DejaVu Sans',
      glyphs: [{ gid: 20, codePoints: [0x3d] }],
    });
    const faces = { primary, fallbacks: [fallback] };
    const resolved = resolveGlyph(0xf03d, undefined, faces, {
      ...faces,
      encoding: 'unicode',
    });
    // 缺字体时宁可缺字，也不拿其它符号字体的私用区字形冒充。
    expect(resolved).toBeNull();
  });

  it('声明的 Symbol 字体存在时按字体自身符号 cmap 取字形', () => {
    const primary = createFakeFace({
      family: 'Symbol',
      glyphs: [{ gid: 30, symbolCodes: [0x3d] }],
    });
    const resolved = resolveGlyph(0xf03d, undefined, { primary, fallbacks: [] }, {
      primary,
      fallbacks: [],
      encoding: 'symbol',
      symbolFace: primary,
    });
    if (!resolved?.glyph) throw new Error('期望命中原 Symbol 字体');
    expect(resolved.face).toBe(primary);
    expect(resolved.glyph.id).toBe(30);
  });
});

describe('resolveGlyph 内嵌符号字体', () => {
  it('内嵌字体即使被子集化改名也按声明字体信任其符号 cmap', () => {
    const primary = createFakeFace({
      key: 'embedded:symbol-subset',
      family: 'ABCDEF+SymbolSubset',
      glyphs: [{ gid: 40, symbolCodes: [0x3d] }],
    });
    const resolved = resolveGlyph(0xf03d, undefined, { primary, fallbacks: [] }, {
      primary,
      fallbacks: [],
      encoding: 'symbol',
      symbolFace: primary,
    });
    if (!resolved?.glyph) throw new Error('期望内嵌子集字体命中');
    expect(resolved.face).toBe(primary);
    expect(resolved.glyph.id).toBe(40);
  });
});
