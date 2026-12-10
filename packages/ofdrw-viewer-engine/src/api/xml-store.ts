/**
 * XML 读取与缓存：按包内路径缓存已解析节点，并发读取共享一次加载。
 */

import type { OFDWarning } from '../warnings';
import type { XmlNode } from '../xml/types';
import { parseXml } from '../xml/parser';
import { DisposableLruCache } from './cache';
import { SharedLoad } from './shared-load';

/** XML 缓存条目。 */
interface XmlCacheEntry {
  /** 已解析节点树。 */
  node: XmlNode;
  /** 估算占用字节数，byte。 */
  bytes: number;
}

/** XML 存储依赖。 */
export interface XmlStoreOptions {
  /**
   * 读取包内条目字节。
   *
   * @param path 包内路径。
   * @param onWarning CRC/大小不一致 warning 回调。
   * @param signal 取消信号。
   */
  read: (
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  /** 文档关闭信号。 */
  closeSignal: AbortSignal;
  /** 解析结果缓存预算，byte。 */
  maxBytes: number;
}

export class XmlStore {
  /** 已解析 XML 的 LRU；按字节估算。 */
  private readonly cache: DisposableLruCache<string, XmlCacheEntry>;
  /** 并发读取去重。 */
  private readonly pending = new Map<string, SharedLoad<XmlNode>>();

  /**
   * @param options 读取依赖与预算。
   */
  constructor(private readonly options: XmlStoreOptions) {
    this.cache = new DisposableLruCache<string, XmlCacheEntry>({
      maxBytes: options.maxBytes,
      sizeOf: (entry) => entry.bytes,
    });
  }

  /**
   * 读取并解析 XML。
   *
   * @param path 包内路径。
   * @param onWarning CRC/大小不一致 warning 回调。
   * @param signal 取消信号。
   * @returns 解析后的根节点。
   */
  async read(
    path: string,
    onWarning: (warning: OFDWarning) => void,
    signal?: AbortSignal,
  ): Promise<XmlNode> {
    const cached = this.cache.get(path);
    if (cached) return cached.node;
    const pending = this.pending.get(path);
    if (pending) return pending.wait(signal);
    const load = new SharedLoad<XmlNode>(this.options.closeSignal, (loadSignal) =>
      (async (): Promise<XmlNode> => {
        const bytes = await this.options.read(path, onWarning, loadSignal);
        const node = parseXml(bytes);
        this.cache.set(path, { node, bytes: bytes.byteLength * 2 });
        return node;
      })(),
    );
    this.pending.set(path, load);
    void load.promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.pending.delete(path);
      });
    return load.wait(signal);
  }

  /** 清空缓存。 */
  clear(): void {
    this.cache.clear();
    this.pending.clear();
  }
}
