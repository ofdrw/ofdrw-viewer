/**
 * 阅读器缓存配置：原样透传到解析后的选项，供 DocumentController 传给引擎。
 */

import { describe, expect, it } from 'vitest';
import { resolveViewerOptions } from '../../../src/options';

describe('阅读器缓存配置', () => {
  it('cache 原样透传到解析后的选项', () => {
    const resolved = resolveViewerOptions({
      container: document.createElement('div'),
      cache: { pageWindow: 8, imageBytes: 1024 * 1024 },
    });
    expect(resolved.cache).toEqual({ pageWindow: 8, imageBytes: 1024 * 1024 });
  });

  it('未配置时不写入 cache，保持引擎默认值', () => {
    const resolved = resolveViewerOptions({ container: document.createElement('div') });
    expect(resolved.cache).toBeUndefined();
  });
});
