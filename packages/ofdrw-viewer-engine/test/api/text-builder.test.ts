/**
 * TextBuilder：并发共享、最后一个 waiter 取消、close 与 clear 中止。
 *
 * 不构造完整文档：mock `preparePage` 与 `collectTextPageMm`，只验证调度语义。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreparedPageBundle, PreparePageLoader } from '../../src/render/prepare';
import type { PageEntry } from '../../src/api/ports';
import { OFDError } from '../../src/errors';
import { createWarningCollector } from '../../src/api/warnings';
import { TextBuilder } from '../../src/api/text-builder';
import type { TextBuilderOptions, TextBuildConfig } from '../../src/api/text-builder';

vi.mock('../../src/render/prepare', () => ({
  preparePage: vi.fn(),
}));

vi.mock('../../src/render/text-content', () => ({
  collectTextPageMm: vi.fn(),
}));

import { preparePage } from '../../src/render/prepare';
import { collectTextPageMm } from '../../src/render/text-content';

/** 延迟对象。 */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 构造最小的 prepare 产物。 */
function fakeBundle(): PreparedPageBundle {
  return {} as PreparedPageBundle;
}

/** 构造最小的文本配置。 */
function config(contentFilterKey = 'all'): TextBuildConfig {
  return {
    layerOrder: 'type',
    includeChars: true,
    includeAnnotations: false,
    includeInvisible: false,
    maxTextItems: 100,
    maxTextChars: 1000,
    contentFilterKey,
  };
}

/** 构造 TextBuilder；默认依赖均为可用的最小桩。 */
function createBuilder(overrides: Partial<TextBuilderOptions> = {}): TextBuilder {
  const close = new AbortController();
  return new TextBuilder({
    entryProvider: {
      getEntry: async (): Promise<PageEntry> => ({}) as PageEntry,
    },
    getBundle: () => undefined,
    createLoader: () => ({}) as PreparePageLoader,
    strictImageCtm: false,
    warnings: createWarningCollector(),
    onTrack: () => undefined,
    closeSignal: close.signal,
    isClosed: () => false,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(collectTextPageMm).mockImplementation(((_bundle, options) => ({
    pageIndex: options?.pageIndex ?? 0,
    pageWidthMm: 100,
    pageHeightMm: 100,
    items: [],
    itemCount: 0,
    charCount: 0,
    truncated: { items: false, chars: false },
  })) as typeof collectTextPageMm);
});

describe('TextBuilder', () => {
  it('并发调用同一页/配置共享一次构建；不同过滤签名独立构建', async () => {
    const gate = deferred<PreparedPageBundle>();
    vi.mocked(preparePage).mockImplementation(() => gate.promise);
    const builder = createBuilder();

    const first = builder.build(0, config());
    const second = builder.build(0, config());
    // entries.getEntry 为异步，构建在微任务中进入 preparePage。
    await vi.waitFor(() => expect(vi.mocked(preparePage)).toHaveBeenCalledTimes(1));

    gate.resolve(fakeBundle());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(vi.mocked(collectTextPageMm)).toHaveBeenCalledTimes(1);

    vi.mocked(preparePage).mockImplementation(async () => fakeBundle());
    await builder.build(0, config('none'));
    expect(vi.mocked(preparePage)).toHaveBeenCalledTimes(2);
  });

  it('最后一个 waiter 取消时中止共享构建，之后可重新构建', async () => {
    const signals: AbortSignal[] = [];
    vi.mocked(preparePage).mockImplementation((input) => {
      if (input.signal) signals.push(input.signal);
      return new Promise<PreparedPageBundle>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => {
          reject(new OFDError('OFD_ABORTED', '构建已取消'));
        });
      });
    });
    const builder = createBuilder();
    const controller = new AbortController();
    const pending = builder.build(0, config(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'OFD_ABORTED' });
    expect(signals[0]?.aborted).toBe(true);

    vi.mocked(preparePage).mockImplementation(async () => fakeBundle());
    await builder.build(0, config());
    expect(vi.mocked(preparePage)).toHaveBeenCalledTimes(2);
  });

  it('close 中止进行中的构建并以 OFD_CLOSED 拒绝', async () => {
    const close = new AbortController();
    let closed = false;
    const signals: AbortSignal[] = [];
    vi.mocked(preparePage).mockImplementation((input) => {
      if (input.signal) signals.push(input.signal);
      return new Promise<PreparedPageBundle>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => {
          reject(new OFDError('OFD_ABORTED', '构建已取消'));
        });
      });
    });
    const builder = createBuilder({ closeSignal: close.signal, isClosed: () => closed });
    const pending = builder.build(0, config());
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    closed = true;
    close.abort();
    await expect(pending).rejects.toMatchObject({ code: 'OFD_CLOSED' });
    expect(signals[0]?.aborted).toBe(true);
  });

  it('clear() 中止并清空进行中的构建', async () => {
    vi.mocked(preparePage).mockImplementation(() => new Promise<PreparedPageBundle>(() => {
      // 永不完成：只验证 clear 中止。
    }));
    const builder = createBuilder();
    const pending = builder.build(0, config());
    builder.clear();
    await expect(pending).rejects.toMatchObject({ code: 'OFD_ABORTED' });
  });
});
