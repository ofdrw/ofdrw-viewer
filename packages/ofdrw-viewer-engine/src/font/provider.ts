/**
 * 字体来源匹配、字体库与逐字形回退（对应设计方案 12.2）。
 *
 * 字体来源优先级：内嵌 FontFile → 宿主 FontProvider → defaultFonts → supplementaryFonts。
 * 回退是逐字形的：主字体缺字时才尝试回退链，而不是整段文字切换字体。
 */

import type { FontInput, FontMatchRequest, FontProvider } from '../platform/font-provider';
import type { FontResource, ResourceId } from '../model/types';
import type { FontAliasTable } from './aliases';
import { expandFontNames, normalizeFontName } from './aliases';
import { createFontFace, createFontFaces } from './face';
import type {
  FontFace,
  FontFaceSet,
  FontWarningCallback,
  FontFaceCreateOptions,
  Glyph,
  ResolvedFont,
} from './types';
import type { WarningCode } from '../warnings';

/** 字体库选项。 */
export interface FontLibraryOptions {
  /** 宿主字体提供者（字体按需读取的唯一入口）。 */
  fontProvider?: FontProvider;
  /**
   * 用户默认字体：文档字体完全缺省时的替代字体，优先级高于 supplementaryFonts。
   *
   * 仅作替代来源，显式 GID 不可信任；多个来源按字体名评分选择主字体。
   */
  defaultFonts?: readonly FontInput[];
  /** 补充字体列表，按顺序参与缺字回退；也用于完全无字体时的主字体。 */
  supplementaryFonts?: readonly FontInput[];
  /** 字体层 warning 回调。 */
  onWarning?: FontWarningCallback;
  /** 宿主扩展别名表。 */
  aliases?: FontAliasTable;
  /** 单个字体字节上限，byte；默认 64 MiB。 */
  maxFontBytes?: number;
}

/** 一次字形解析的结果。 */
export interface ResolvedGlyph {
  /** 实际提供字形的字体面。 */
  face: FontFace;
  /** 字形。 */
  glyph: Glyph;
  /** 是否来自回退字体。 */
  fallback: boolean;
  /** 是否实际使用了调用方提供的显式 gid。 */
  explicit?: boolean;
}

/**
 * 字形解析结果：命中字形，或因主字体不可信任显式 gid 而无法解析。
 *
 * 调用方据此区分“真缺字”（null）与“文档内容只能由原字体 GID 表达”的情况。
 */
export type GlyphResolution =
  | ResolvedGlyph
  | {
      /** 未解析出可用字形。 */
      glyph: null;
      /**
       * 文档提供了显式 gid，但主字体不是原字体，GID 语义已失效。
       *
       * true 表示不应绘制任何替代字形，调用方应跳过该文字对象。
       */
      untrustedGid: true;
    };

/** 字体解析缓存键。 */
function fontCacheKey(font: FontResource): string {
  const names = expandFontNames([font.fontName, font.familyName]).join('|');
  return `${font.fontFile ?? font.id}\u0000${names}\u0000${font.bold ? 'b' : ''}${font.italic ? 'i' : ''}`;
}

/**
 * 把 FontResource 转成宿主 FontProvider 的请求。
 *
 * @param font 字体资源。
 * @returns 字体匹配请求。
 */
export function fontResourceRequest(font: FontResource): FontMatchRequest {
  return {
    fontName: font.fontName,
    familyName: font.familyName,
    charset: font.charset,
    bold: font.bold,
    italic: font.italic,
    serif: font.serif,
    fixedSize: font.fixedSize,
  };
}

/**
 * 计算字体面与字体资源的匹配分。
 *
 * @param face 字体面。
 * @param font 字体资源。
 * @param aliases 别名表。
 * @returns 分值；越高越匹配。
 */
function scoreFace(face: FontFace, font: FontResource, aliases?: FontAliasTable): number {
  const requested = [font.fontName, font.familyName].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  const actual = [face.family, face.postscriptName].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  const exactRequested = new Set(requested.map((name) => normalizeFontName(name)));
  const exact = actual.some((name) => exactRequested.has(normalizeFontName(name)));
  const wanted = new Set(expandFontNames(requested, aliases));
  const alias = expandFontNames(actual, aliases).some((name) => wanted.has(name));
  // 精确 family 必须高于别名替代：同时存在 Times New Roman 与 Nimbus Roman 时，
  // 不能因为 Nimbus 属于 Times 别名组而抢先成为主字体。
  let score = exact ? 200 : alias ? 100 : 0;
  if (face.bold === font.bold) score += 10;
  if (face.italic === font.italic) score += 5;
  return score;
}

/**
 * 判断字体面是否可作为请求字体使用显式 Glyph ID。
 *
 * 显式 GID 属于 OFD 指定的原字体，替代字体（例如 Times 缺失时选到的 Nimbus）
 * 的字形编号不可套用。这里仅接受归一化 family/PostScript 名完全相等；对于
 * 中英文名称（例如“仿宋”与 FangSong）允许通过别名表匹配。纯 ASCII 的别名
 * 替代关系（Times New Roman → Nimbus Roman）不视为同一字体。
 *
 * @param face 字体面。
 * @param font 请求的字体资源。
 * @param aliases 宿主扩展别名表。
 * @returns 可信任显式 GID 时返回 true。
 */
function trustsExplicitGlyphs(
  face: FontFace,
  font: FontResource,
  aliases?: FontAliasTable,
): boolean {
  const requested = [font.fontName, font.familyName].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  const actual = [face.family, face.postscriptName].filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  if (requested.length === 0 || actual.length === 0) return false;
  const requestedNames = new Set(requested.map((name) => normalizeFontName(name)));
  if (actual.some((name) => requestedNames.has(normalizeFontName(name)))) return true;
  // 只有中英文名混用时才放宽到别名匹配；Nimbus/Noto 这类纯西文替代字体
  // 仍必须走 cmap 回退，避免把 Times 的 GID 套到 Nimbus 上。
  const localized = [...requested, ...actual].some((name) => /[^\x00-\x7f]/.test(name));
  if (!localized) return false;
  const wanted = new Set(expandFontNames(requested, aliases));
  return expandFontNames(actual, aliases).some((name) => wanted.has(name));
}

/**
 * 按请求字体名决定字体面的显式 GID 信任标志。
 *
 * 内嵌字体（`authoritative`）始终可信任；宿主/补充字体重新按 family 判定，
 * 因为补充字体在加载时并不知道最终请求的是哪个 FontResource。
 *
 * @param face 字体面。
 * @param font 请求的字体资源。
 * @param aliases 宿主扩展别名表。
 * @returns 带正确 `explicitGlyphs` 的字体面；无需修改时返回原对象。
 */
function withExplicitGlyphTrust(
  face: FontFace,
  font: FontResource,
  aliases?: FontAliasTable,
): FontFace {
  const trusted = face.key.startsWith('embedded:')
    ? face.explicitGlyphs !== false
    : trustsExplicitGlyphs(face, font, aliases);
  if (face.explicitGlyphs === trusted) return face;
  return { ...face, explicitGlyphs: trusted };
}

/**
 * 字体库：负责内嵌/宿主/补充字体解析、缓存与逐字形回退。
 *
 * 一个文档实例使用一个 FontLibrary；`clear()`/`dispose()` 释放字形与字体缓存。
 */
export class FontLibrary {
  private readonly embedded = new Map<string, FontFace>();
  private readonly resolved = new Map<string, Promise<ResolvedFont | null>>();
  private readonly defaultFonts: FontInput[];
  private readonly supplementary: FontInput[];
  private readonly maxFontBytes: number;
  private readonly warned = new Set<string>();
  private defaultFaces?: Promise<FontFace[]>;
  private supplementaryFaces?: Promise<FontFace[]>;
  private disposed = false;

  /**
   * @param options 宿主 provider、默认/补充字体与 warning 回调。
   */
  constructor(private readonly options: FontLibraryOptions = {}) {
    this.defaultFonts = [...(options.defaultFonts ?? [])];
    this.supplementary = [...(options.supplementaryFonts ?? [])];
    this.maxFontBytes = options.maxFontBytes ?? 64 * 1024 * 1024;
  }

  /**
   * 登记内嵌字体字节；同一 fontFile + 字体名的资源复用同一 FontFace。
   *
   * @param font 字体资源定义。
   * @param data 字体文件字节。
   * @returns 字体面；解析失败时返回 null 并 warning。
   */
  registerEmbedded(font: FontResource, data: Uint8Array): FontFace | null {
    const key = fontCacheKey(font);
    const cached = this.embedded.get(key);
    if (cached) return cached;
    if (data.byteLength > this.maxFontBytes) {
      this.warn(
        'W_FONT_MISSING',
        `字体 ${font.fontFile ?? font.id} 超过 ${this.maxFontBytes} byte 上限，已忽略`,
        { resourceId: font.id },
      );
      return null;
    }
    const face = this.createFace(data, font, `embedded:${key}`, true, false);
    if (face) {
      this.embedded.set(key, face);
      // 先 resolve 后 register 的场景：清掉旧的 null/回退结果，避免吞掉新字体。
      this.resolved.delete(key);
    }
    return face;
  }

  /**
   * 解析字体资源，返回主字体与回退链。
   *
   * @param font 字体资源定义。
   * @returns 字体链；无任何可用字体时返回 null 并 warning。
   */
  resolve(font: FontResource): Promise<ResolvedFont | null> {
    if (this.disposed) return Promise.resolve(null);
    const key = fontCacheKey(font);
    const cached = this.resolved.get(key);
    if (cached) return cached;
    const promise = this.resolveUncached(font, key);
    this.resolved.set(key, promise);
    return promise;
  }

  /** 清空字体/字形解析缓存；已登记的字体字节缓存同时释放。 */
  clear(): void {
    this.embedded.clear();
    this.resolved.clear();
    this.defaultFaces = undefined;
    this.supplementaryFaces = undefined;
    this.warned.clear();
  }

  /** 释放字体库；之后 `resolve` 返回 null。 */
  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  /**
   * 创建字体面并附带统一 warning 回调。
   *
   * @param data 字体字节。
   * @param font 字体资源。
   * @param key 缓存键前缀。
   * @returns 字体面或 null。
   */
  private createFace(
    data: Uint8Array,
    font: FontResource,
    key: string,
    authoritative = false,
    substitute = false,
  ): FontFace | null {
    const createOptions: FontFaceCreateOptions = {
      key,
      fontName: font.fontName,
      familyName: font.familyName,
      aliases: this.options.aliases,
      resourceId: font.id,
      bold: font.bold,
      italic: font.italic,
      authoritative,
      substitute,
      onWarning: this.options.onWarning,
    };
    try {
      return createFontFace(data, createOptions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.warn('W_FONT_MISSING', `字体解析失败：${message}`, { resourceId: font.id });
      return null;
    }
  }

  /**
   * 实际执行字体解析（内嵌 → provider → default → supplementary）。
   *
   * @param font 字体资源。
   * @param key 缓存键。
   * @returns 字体链或 null。
   */
  private async resolveUncached(font: FontResource, key: string): Promise<ResolvedFont | null> {
    const embeddedFace = this.embedded.get(key);
    const providerFaces: FontFace[] = [];
    if (!embeddedFace) {
      providerFaces.push(...(await this.loadProviderFaces(font)));
    }
    const defaultFaces = await this.loadDefaultFaces();
    const supplementaryFaces = await this.loadSupplementaryFaces();
    // 默认/补充字体可能同时包含无衬线/衬线/等宽多个族；按请求字体名与别名评分选择，
    // 不能固定取第一个，否则 Times/SimSun 等衬线请求会误用 Noto Sans。
    const selectedPrimary =
      embeddedFace ??
      this.pickBestFace(providerFaces, font) ??
      this.pickBestFace(defaultFaces, font) ??
      this.pickBestFace(supplementaryFaces, font);
    // 默认字体固定为替代来源：即使 family 恰好同名也不重新信任显式 GID，必须走 cmap。
    const primary = selectedPrimary
      ? defaultFaces.includes(selectedPrimary)
        ? selectedPrimary
        : withExplicitGlyphTrust(selectedPrimary, font, this.options.aliases)
      : undefined;

    if (!primary) {
      this.warn(
        'W_FONT_MISSING',
        `字体缺失：FontName=${font.fontName}${font.fontFile ? ` FontFile=${font.fontFile}` : ''}`,
        { resourceId: font.id },
      );
      return null;
    }

    // 回退链顺序固定为 provider 其余 → default 其余 → supplementary；主字体自身已去重。
    const fallbacks: FontFace[] = [];
    const seen = new Set<string>([primary.key]);
    const ordered = embeddedFace
      ? [...defaultFaces, ...supplementaryFaces]
      : [
          ...providerFaces.filter((face) => face !== primary),
          ...defaultFaces,
          ...supplementaryFaces,
        ];
    for (const face of ordered) {
      if (seen.has(face.key)) continue;
      seen.add(face.key);
      fallbacks.push(face);
    }
    // 声明字体面：内嵌/Provider 优先，其次在字体链里按名称找精确匹配。
    const declaredFace =
      embeddedFace ??
      this.pickBestFace(providerFaces, font) ??
      [primary, ...fallbacks].find((face) => matchesDeclaredFont(face, font));
    const encoding =
      declaredFace?.hasSymbolCmap && !declaredFace.hasUnicodeCmap ? 'symbol' : 'unicode';
    return {
      primary,
      fallbacks,
      encoding,
      ...(declaredFace ? { symbolFace: declaredFace } : {}),
    };
  }

  /**
   * 调用宿主 FontProvider 并加载返回的字体来源。
   *
   * @param font 字体资源。
   * @returns 解析成功的字体面（按 provider 返回顺序）。
   */
  private async loadProviderFaces(font: FontResource): Promise<FontFace[]> {
    const provider: FontProvider | undefined = this.options.fontProvider;
    if (!provider) return [];
    let inputs: FontInput | FontInput[] | null;
    try {
      inputs = await provider.match(fontResourceRequest(font));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.warn('W_FONT_MISSING', `FontProvider 匹配失败：${message}`, { resourceId: font.id });
      return [];
    }
    if (!inputs) return [];
    const list = Array.isArray(inputs) ? inputs : [inputs];
    const faces: FontFace[] = [];
    for (const [index, input] of list.entries()) {
      const data = await this.readInput(input, font.id);
      if (!data) continue;
      const face = this.createFace(data, font, `provider:${font.id}:${index}`);
      if (face) faces.push(face);
    }
    faces.sort((a, b) => scoreFace(b, font, this.options.aliases) - scoreFace(a, font, this.options.aliases));
    return faces;
  }

  /**
   * 加载 defaultFonts；结果按来源顺序缓存。
   *
   * 未配置默认字体时直接返回空数组，不产生读取/解析开销。
   *
   * @returns 解析成功的默认字体面。
   */
  private loadDefaultFaces(): Promise<FontFace[]> {
    if (this.defaultFonts.length === 0) return Promise.resolve([]);
    if (!this.defaultFaces) {
      this.defaultFaces = (async () => {
        const faces: FontFace[] = [];
        for (const [index, input] of this.defaultFonts.entries()) {
          const data = await this.readInput(input, `default:${index}`);
          if (!data) continue;
          const family = input.family ?? `default-${index}`;
          // TTC/OTC 可能包含多个字体面，全部展开后按真实 family 参与评分。
          try {
            faces.push(
              ...createFontFaces(data, {
                key: `default:${index}`,
                fontName: family,
                familyName: family,
                aliases: this.options.aliases,
                resourceId: `default-${index}`,
                bold: false,
                italic: false,
                authoritative: false,
                substitute: true,
                onWarning: this.options.onWarning,
              }),
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.warn('W_FONT_MISSING', `字体解析失败：${message}`, {
              resourceId: `default-${index}`,
            });
          }
        }
        return faces;
      })();
    }
    return this.defaultFaces;
  }

  /**
   * 加载 supplementaryFonts；结果按顺序缓存。
   *
   * @returns 解析成功的补充字体面。
   */
  private loadSupplementaryFaces(): Promise<FontFace[]> {
    if (!this.supplementaryFaces) {
      this.supplementaryFaces = (async () => {
        const faces: FontFace[] = [];
        for (const [index, input] of this.supplementary.entries()) {
          const data = await this.readInput(input, `supplementary:${index}`);
          if (!data) continue;
          const family = input.family ?? `supplementary-${index}`;
          // TTC/OTC 可能包含多个字体面，全部展开后按真实 family 参与评分；
          // 只取第 0 个会漏掉同文件内的其他族，且会因名称不匹配产生误报。
          try {
            faces.push(
              ...createFontFaces(data, {
                key: `supplementary:${index}`,
                fontName: family,
                familyName: family,
                aliases: this.options.aliases,
                resourceId: `supplementary-${index}`,
                bold: false,
                italic: false,
                substitute: true,
                onWarning: this.options.onWarning,
              }),
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.warn('W_FONT_MISSING', `字体解析失败：${message}`, {
              resourceId: `supplementary-${index}`,
            });
          }
        }
        return faces;
      })();
    }
    return this.supplementaryFaces;
  }

  /**
   * 从 FontInput 读取字体字节。
   *
   * @param input 字体来源。
   * @param resourceId 诊断用资源 ID。
   * @returns 字体字节；无法读取时返回 null 并 warning。
   */
  private async readInput(input: FontInput, resourceId: ResourceId): Promise<Uint8Array | null> {
    // 类型已收敛为 { data }；这里兼容 JavaScript/旧版本调用方传入的 url/path/filePath。
    const data = (input as { data?: unknown }).data;
    if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) {
      this.warn(
        'W_FONT_MISSING',
        '字体来源缺少 data：engine 不再读取字体 URL/路径，请传 { data } 或使用 FontProvider',
        { resourceId },
      );
      return null;
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.byteLength > this.maxFontBytes) {
      this.warn(
        'W_FONT_MISSING',
        `字体字节超过 ${this.maxFontBytes} byte 上限，已忽略`,
        { resourceId },
      );
      return null;
    }
    return bytes;
  }

  /**
   * 在一组字体面中选择与资源最匹配者。
   *
   * @param faces 候选字体面。
   * @param font 字体资源。
   * @returns 最匹配的字体面；没有候选时为 undefined。
   */
  private pickBestFace(faces: readonly FontFace[], font: FontResource): FontFace | undefined {
    if (faces.length === 0) return undefined;
    let best = faces[0];
    let bestScore = scoreFace(best, font, this.options.aliases);
    for (const face of faces.slice(1)) {
      const score = scoreFace(face, font, this.options.aliases);
      if (score > bestScore) {
        best = face;
        bestScore = score;
      }
    }
    return best;
  }

  /**
   * 发送字体层 warning；同一 (code, resourceId, message) 只发一次。
   *
   * @param code warning 码。
   * @param message 诊断信息。
   * @param context 资源上下文。
   */
  private warn(code: WarningCode, message: string, context?: { resourceId?: string }): void {
    const key = `${code}\u0000${context?.resourceId ?? ''}\u0000${message}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.options.onWarning?.(code, message, context);
  }
}

/**
 * 判断文档是否给该字符提供了可用的显式 gid。
 *
 * @param explicitGlyphId CGTransform 给出的显式 gid；无则为 null/undefined。
 * @returns gid 为整数且非负时返回 true。
 */
function hasExplicitGlyphId(
  explicitGlyphId: number | null | undefined,
): explicitGlyphId is number {
  return (
    typeof explicitGlyphId === 'number' &&
    Number.isInteger(explicitGlyphId) &&
    explicitGlyphId >= 0
  );
}

/** 私用区符号码范围：`U+F000–U+F0FF` 表示字体 8 位编码。 */
const SYMBOL_CODE_START = 0xf000;
const SYMBOL_CODE_END = 0xf0ff;

/**
 * 判断码点是否是符号字体的私用区编码。
 *
 * @param codePoint Unicode 码点。
 * @returns 位于 `U+F000–U+F0FF` 时返回 true。
 */
function isSymbolCode(codePoint: number): boolean {
  return codePoint >= SYMBOL_CODE_START && codePoint <= SYMBOL_CODE_END;
}

/**
 * 从字体面取普通 Unicode 字形。
 *
 * @param face 字体面。
 * @param codePoint Unicode 码点。
 * @returns 字形；缺字或 .notdef 返回 null。
 */
function unicodeGlyph(face: FontFace, codePoint: number): Glyph | null {
  if (!face.hasCmap) return null;
  const glyph = face.glyphForCodePoint(codePoint);
  return glyph && glyph.id !== 0 ? glyph : null;
}

/**
 * 判断字体面是否为文档声明的那个字体。
 *
 * 内嵌字体直接信任；其余按 FontName/FamilyName 与字体面 family/PostScript 名做归一化匹配。
 *
 * @param face 字体面。
 * @param font 字体资源。
 * @returns 匹配时返回 true。
 */
function matchesDeclaredFont(face: FontFace, font: FontResource): boolean {
  if (face.key.startsWith('embedded:')) return true;
  const wanted = [font.fontName, font.familyName]
    .map((name) => (typeof name === 'string' ? normalizeFontName(name) : ''))
    .filter((name) => name.length > 0);
  if (wanted.length === 0) return false;
  const family = normalizeFontName(face.family);
  const postscript = normalizeFontName(face.postscriptName ?? '');
  return wanted.some(
    (want) => family === want || postscript === want || postscript.startsWith(want),
  );
}

/**
 * 在字体链中逐字形回退解析。
 *
 * 规则：
 * - 显式 gid 只对可信的原字体使用；
 * - `U+F000–U+F0FF` 私用区码只由文档声明的字体面解释，替代字体不参与；
 * - 符号字体（有 Symbol cmap）的非 Unicode 码按字体自身 8 位编码查；
 * - 其余码点走普通 Unicode cmap 与逐字形回退。
 *
 * @param codePoint Unicode 码点。
 * @param explicitGlyphId CGTransform 给出的显式 gid；无则为 null/undefined。
 * @param faces 主字体与回退链。
 * @param font 解析结果（含声明字体面与编码语义）；缺省时按纯 Unicode 处理。
 * @returns 命中的字体面与字形；GID 不可信任时返回 `untrustedGid`；全部缺失时返回 null。
 */
export function resolveGlyph(
  codePoint: number,
  explicitGlyphId: number | null | undefined,
  faces: FontFaceSet,
  font?: ResolvedFont,
): GlyphResolution | null {
  const hasGid = hasExplicitGlyphId(explicitGlyphId);
  // 主字体是替代字体而文档给了 GID：GID 语义属于原字体，必须整体拒绝，
  // 不能先回落 cmap（TextCode 常是占位符，会把 .notdef 画成方块）。
  if (hasGid && faces.primary.explicitGlyphs === false) {
    return { glyph: null, untrustedGid: true };
  }
  if (hasGid) {
    const glyph = faces.primary.glyph(explicitGlyphId);
    if (glyph && (glyph.id !== 0 || codePoint === 0)) {
      return { face: faces.primary, glyph, fallback: false, explicit: true };
    }
  }

  const source = font?.symbolFace;
  if (isSymbolCode(codePoint)) {
    // 私用区码没有声明字体时宁可缺字，也不拿替代字体的同码位字形冒充。
    if (!source) return null;
    const unicode = unicodeGlyph(source, codePoint);
    if (unicode) return { face: source, glyph: unicode, fallback: source !== faces.primary };
    if (source.hasSymbolCmap) {
      const glyph = source.glyphForSymbolCode(codePoint & 0xff);
      if (glyph) return { face: source, glyph, fallback: source !== faces.primary };
    }
    return null;
  }

  if (font?.encoding === 'symbol' && source && codePoint <= 0xff) {
    // 符号字体的 8 位码由字体自身 cmap 解释；缺失时不跨字体回退。
    const glyph = source.glyphForSymbolCode(codePoint);
    if (glyph) return { face: source, glyph, fallback: source !== faces.primary };
    return null;
  }

  const primaryGlyph = unicodeGlyph(faces.primary, codePoint);
  if (primaryGlyph) return { face: faces.primary, glyph: primaryGlyph, fallback: false };
  for (const face of faces.fallbacks) {
    const glyph = unicodeGlyph(face, codePoint);
    if (glyph) return { face, glyph, fallback: true };
  }
  return null;
}
