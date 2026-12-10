/**
 * T6b 准备阶段单测：资源收集、并行加载、样式结算、模板/注释与独立块。
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  Annotation,
  CompositeGraphicUnit,
  DrawParam,
  FontResource,
  ImageResource,
  PageModel,
  PageObject,
} from '../../src/model/types';
import type { PageResourceScope } from '../../src/resource/types';
import type { DecodedImage } from '../../src/common/types';
import type { ResolvedFont } from '../../src/font/types';
import type { PreparePageLoader } from '../../src/render/prepare';
import { preparePage } from '../../src/render/prepare';
import { OFDError } from '../../src/errors';
import { drawPage } from '../../src/render/page';
import { FakeRenderer } from './path/fake-renderer';

/** 构造最小页面。 */
function page(layers: PageModel['layers'], templates: PageModel['templates'] = []): PageModel {
  return {
    id: 'p1',
    area: { x: 0, y: 0, w: 210, h: 297 },
    size: { width: 210, height: 297 },
    layers,
    templates,
    pageRes: [],
  };
}

/** 构造路径对象。 */
function path(id: string, boundary = { x: 0, y: 0, w: 10, h: 10 }): PageObject {
  return {
    kind: 'path',
    id,
    boundary,
    alpha: 255,
    visible: true,
    data: 'M0 0 L10 0 L10 10 Z',
    fill: true,
    stroke: false,
    rule: 'nonzero',
  };
}

/** 构造图片对象。 */
function image(id: string, resourceId: string, extra: Record<string, unknown> = {}): PageObject {
  return {
    kind: 'image',
    id,
    resourceId,
    boundary: { x: 0, y: 0, w: 10, h: 10 },
    ctm: [10, 0, 0, 10, 0, 0],
    alpha: 255,
    visible: true,
    ...extra,
  };
}

/** 构造资源作用域。 */
function scope(input: {
  fonts?: FontResource[];
  images?: ImageResource[];
  composites?: CompositeGraphicUnit[];
  drawParams?: DrawParam[];
}): PageResourceScope {
  const fonts = new Map((input.fonts ?? []).map((item) => [item.id, item]));
  const images = new Map((input.images ?? []).map((item) => [item.id, item]));
  const composites = new Map((input.composites ?? []).map((item) => [item.id, item]));
  const drawParams = new Map<string, DrawParam>();
  for (const item of input.drawParams ?? []) {
    if (item.id) drawParams.set(item.id, item);
  }
  const empty = new Map();
  return {
    pageId: 'p1',
    templateIds: [],
    fonts,
    images,
    media: empty,
    drawParams,
    compositeGraphicUnits: composites,
    patterns: empty,
    colorSpaces: empty,
    getFont: (id: string) => fonts.get(id),
    getImage: (id: string) => images.get(id),
    getMedia: () => undefined,
    getDrawParam: (id: string) => drawParams.get(id),
    getComposite: (id: string) => composites.get(id),
    getPattern: (_id: string) => undefined,
  };
}

/** 构造解码图片。 */
function decoded(width = 2, height = 2): DecodedImage {
  return {
    width,
    height,
    data: { width, height, data: new Uint8ClampedArray(width * height * 4) },
    kind: 'imagedata',
  };
}

/** 构造 loader。 */
function loader(input: {
  templates?: PageModel[];
  annotations?: Annotation[];
  images?: Record<string, DecodedImage>;
  fonts?: Record<string, ResolvedFont>;
  onTemplate?: (ref: unknown) => void;
} = {}): PreparePageLoader {
  return {
    async loadFontFaces(resources) {
      const result = new Map();
      for (const font of resources) {
        const faces = input.fonts?.[font.id];
        if (faces) result.set(font.id, faces);
      }
      return result;
    },
    async decodeImage(resource) {
      const value = input.images?.[resource.id];
      if (!value) throw new Error(`missing ${resource.id}`);
      return value;
    },
    async loadTemplatePage(ref) {
      input.onTemplate?.(ref);
      const model = input.templates?.find((item) => item.id === ref.id);
      if (!model) throw new Error('missing template');
      return model;
    },
    async loadAnnotations() {
      return input.annotations ?? [];
    },
  };
}

/** 构造字体占位。 */
function fakeFaces(): ResolvedFont {
  return { primary: {}, fallbacks: [], encoding: 'unicode' } as unknown as ResolvedFont;
}

describe('preparePage', () => {
  it('收集并并行加载去重后的字体/图片，结算样式并构建独立块', async () => {
    const font: FontResource = {
      id: 'f1',
      fontName: 'F',
      charset: 'unicode',
      serif: false,
      bold: false,
      italic: false,
      fixedSize: false,
    };
    const imageRes: ImageResource = { id: 'i1', mediaFile: 'img.png', format: 'png' };
    const unit: CompositeGraphicUnit = {
      id: 'c1',
      width: 100,
      height: 50,
      content: { kind: 'block', children: [image('img-in-composite', 'i1')] },
    };
    const composite: PageObject = {
      kind: 'composite',
      id: 'comp1',
      resourceId: 'c1',
      boundary: { x: 0, y: 0, w: 30, h: 20 },
      alpha: 255,
      visible: true,
    };
    const model = page(
      [
        {
          type: 'Body',
          children: [
            {
              kind: 'text',
              id: 't1',
              font: 'f1',
              boundary: { x: 0, y: 0, w: 20, h: 5 },
              size: 3,
              hScale: 1,
              readDirection: 0,
              charDirection: 0,
              weight: 400,
              italic: false,
              fill: true,
              stroke: false,
              alpha: 255,
              visible: true,
              codes: [],
            },
            image('im1', 'i1'),
            image('im2', 'i1'),
            composite,
          ],
        },
      ],
      [{ id: 'tpl1', loc: 'tpl.xml', zOrder: 'Background' }],
    );
    const template = page(
      [{ type: 'Background', children: [image('tpl-img', 'i1')] }],
    );
    template.id = 'tpl1';

    const loadFontFaces = vi.fn(async () => new Map([['f1', fakeFaces()]]));
    const decodeImage = vi.fn(async () => decoded());
    const base = loader({ templates: [template], images: { i1: decoded() } });
    const bundle = await preparePage({
      page: model,
      resources: scope({ fonts: [font], images: [imageRes], composites: [unit] }),
      loader: { ...base, loadFontFaces, decodeImage },
    });

    expect(loadFontFaces).toHaveBeenCalledTimes(1);
    expect(decodeImage).toHaveBeenCalledTimes(1);
    expect(bundle.fonts.get('f1')).toBeDefined();
    expect(bundle.images.get('i1')?.width).toBe(2);
    expect(bundle.templates).toHaveLength(1);
    expect(bundle.page.styles.get(composite)).toBeDefined();
    expect(bundle.blocks.get('c1')?.source).toBe('composite');
    expect(bundle.blocks.get('c1')?.space).toEqual({ width: 35.28, height: 17.64 });
    expect(bundle.page.annotationBlocks).toEqual([]);
  });

  it('同一复合资源按 styleRoot/DrawParam 构建独立 variant，嵌套复合样式不串', async () => {
    const red: DrawParam = {
      id: 'dp-red',
      fillColor: { type: 'color', color: { r: 255, g: 0, b: 0, a: 255 } },
    };
    const blue: DrawParam = {
      id: 'dp-blue',
      fillColor: { type: 'color', color: { r: 0, g: 0, b: 255, a: 255 } },
    };
    const nested: CompositeGraphicUnit = {
      id: 'c2',
      width: 10,
      height: 10,
      content: { kind: 'block', children: [path('nested-path')] },
    };
    const outer: CompositeGraphicUnit = {
      id: 'c1',
      width: 10,
      height: 10,
      content: {
        kind: 'block',
        children: [
          {
            kind: 'composite',
            id: 'nested-ref',
            resourceId: 'c2',
            boundary: { x: 0, y: 0, w: 5, h: 5 },
            alpha: 255,
            visible: true,
          },
        ],
      },
    };
    const composite = (id: string, drawParam: string): PageObject => ({
      kind: 'composite',
      id,
      resourceId: 'c1',
      drawParam,
      boundary: { x: 0, y: 0, w: 10, h: 10 },
      alpha: 255,
      visible: true,
    });
    const model = page([
      { type: 'Body', children: [composite('a', 'dp-red'), composite('b', 'dp-blue')] },
    ]);
    const bundle = await preparePage({
      page: model,
      resources: scope({ composites: [outer, nested], drawParams: [red, blue] }),
      loader: loader(),
    });
    const uniqueBlocks = [...new Map([...bundle.blocks.values()].map((block) => [block.cacheKey, block])).values()];
    const variants = uniqueBlocks.filter((block) => block.id === 'c1');
    expect(variants).toHaveLength(2);
    expect(new Set(variants.map((block) => block.cacheKey)).size).toBe(2);
    const colors = variants.map((block) => {
      const paint = block.styleRoot.fillPaint;
      return paint?.kind === 'color' ? paint.rgba.b : -1;
    });
    expect(new Set(colors).size).toBe(2);
    const nestedVariants = uniqueBlocks.filter((block) => block.id === 'c2');
    const nestedColors = nestedVariants
      .map((block) => block.styleRoot.fillPaint)
      .filter((paint) => paint?.kind === 'color')
      .map((paint) => (paint?.kind === 'color' ? paint.rgba.b : -1));
    expect(new Set(nestedColors)).toEqual(new Set([0, 255]));
    const renderer = new FakeRenderer();
    drawPage(bundle, renderer, {} as never, { width: 794, height: 1123, dpi: 96 });
    const fills = renderer.callsOf('fill').map((call) => {
      const paint = call.args[1] as { kind?: string; rgba?: { b: number } };
      return paint.kind === 'color' ? paint.rgba?.b : -1;
    });
    expect(fills).toContain(0);
    expect(fills).toContain(255);
  });

  it('图片解码失败时上报 W_IMAGE_DECODE，页面继续绘制', async () => {
    const warnings: string[] = [];
    const broken: ImageResource = { id: 'broken', mediaFile: 'Res/missing.jpg', format: 'jpeg' };
    const model = page([{ type: 'Body', children: [image('im1', 'broken')] }]);
    const bundle = await preparePage({
      page: model,
      resources: scope({ images: [broken] }),
      loader: loader(), // 未提供 decoded 数据，decodeImage 抛错
      onWarning: (warning) => warnings.push(warning.code),
    });
    expect(warnings).toContain('W_IMAGE_DECODE');
    const renderer = new FakeRenderer();
    drawPage(bundle, renderer, {} as never, { width: 794, height: 1123, dpi: 96 });
    expect(renderer.callsOf('drawImage')).toHaveLength(0);
    expect(renderer.ops().at(-1)).toBe('endPage');
  });

  it('图片解码被取消时上抛 OFD_ABORTED，不误报 W_IMAGE_DECODE', async () => {
    const warnings: string[] = [];
    const resource: ImageResource = { id: 'i-cancel', mediaFile: 'Res/a.png', format: 'png' };
    const model = page([{ type: 'Body', children: [image('im-cancel', 'i-cancel')] }]);
    const base = loader();
    await expect(
      preparePage({
        page: model,
        resources: scope({ images: [resource] }),
        loader: {
          ...base,
          async decodeImage() {
            throw new OFDError('OFD_ABORTED', '渲染已取消');
          },
        },
        onWarning: (warning) => warnings.push(warning.code),
      }),
    ).rejects.toMatchObject({ code: 'OFD_ABORTED' });
    expect(warnings).not.toContain('W_IMAGE_DECODE');
  });

  it('字体加载被取消时上抛 OFD_ABORTED，不误报 W_FONT_MISSING', async () => {
    const warnings: string[] = [];
    const font: FontResource = {
      id: 'f-cancel',
      fontName: 'F',
      charset: 'unicode',
      serif: false,
      bold: false,
      italic: false,
      fixedSize: false,
    };
    const model = page([
      {
        type: 'Body',
        children: [
          {
            kind: 'text',
            id: 't-cancel',
            font: 'f-cancel',
            boundary: { x: 0, y: 0, w: 20, h: 5 },
            size: 3,
            hScale: 1,
            readDirection: 0,
            charDirection: 0,
            weight: 400,
            italic: false,
            fill: true,
            stroke: false,
            alpha: 255,
            visible: true,
            codes: [],
          },
        ],
      },
    ]);
    const base = loader();
    await expect(
      preparePage({
        page: model,
        resources: scope({ fonts: [font] }),
        loader: {
          ...base,
          async loadFontFaces() {
            throw new OFDError('OFD_ABORTED', '渲染已取消');
          },
        },
        onWarning: (warning) => warnings.push(warning.code),
      }),
    ).rejects.toMatchObject({ code: 'OFD_ABORTED' });
    expect(warnings).not.toContain('W_FONT_MISSING');
  });

  it('注释为空/不可见/无边界时跳过并 warning', async () => {
    const warnings: string[] = [];
    const annotations: Annotation[] = [
      { id: 'a1', type: 'Stamp', visible: false, appearance: { kind: 'block', children: [path('p')] } },
      { id: 'a2', type: 'Stamp', visible: true },
      {
        id: 'a3',
        type: 'Watermark',
        visible: true,
        appearance: { kind: 'block', children: [path('p2')] },
        boundary: { x: 1, y: 2, w: 0, h: 10 },
      },
      {
        id: 'a4',
        type: 'Stamp',
        visible: true,
        appearance: { kind: 'block', children: [path('p3')] },
        boundary: { x: 10, y: 20, w: 30, h: 40 },
      },
    ];
    const annotated = page([]);
    annotated.annotationFile = 'Annots/Annotations.xml';
    const bundle = await preparePage({
      page: annotated,
      resources: scope({}),
      loader: loader({ annotations }),
      onWarning: (warning) => warnings.push(warning.code),
    });

    expect(bundle.page.annotationBlocks).toHaveLength(1);
    expect(bundle.page.annotationBlocks[0]?.boundary).toEqual({ x: 10, y: 20, w: 30, h: 40 });
    expect(warnings).toContain('W_ANNOT_EMPTY');
  });

  it('复合资源循环引用时 warning 并返回空内容块', async () => {
    const cyclic: CompositeGraphicUnit = {
      id: 'c1',
      width: 10,
      height: 10,
      content: {
        kind: 'block',
        children: [
          {
            kind: 'composite',
            id: 'self',
            resourceId: 'c1',
            boundary: { x: 0, y: 0, w: 10, h: 10 },
            alpha: 255,
            visible: true,
          },
        ],
      },
    };
    const warnings: string[] = [];
    const bundle = await preparePage({
      page: page([
        {
          type: 'Body',
          children: [
            {
              kind: 'composite',
              id: 'root',
              resourceId: 'c1',
              boundary: { x: 0, y: 0, w: 10, h: 10 },
              alpha: 255,
              visible: true,
            },
          ],
        },
      ]),
      resources: scope({ composites: [cyclic] }),
      loader: loader({}),
      onWarning: (warning) => warnings.push(warning.code),
    });
    expect(warnings).toContain('W_COMPOSITE_DEPTH');
    expect(bundle.blocks.get('c1')).toBeDefined();
  });
});