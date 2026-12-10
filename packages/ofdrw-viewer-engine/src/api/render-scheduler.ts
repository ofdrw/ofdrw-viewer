/**
 * 渲染调度：同一 Canvas 串行执行、活动任务追踪与取消。
 *
 * 不持有文档状态；关闭信号仍由文档控制，本类只负责“排到链上”和
 * “close 时能等到全部活动任务结束”。
 */

import type { Canvas2DLike } from '../renderer/types';

export class RenderScheduler {
  /** 每个 Canvas 的渲染 Promise 链；同一 Canvas 串行。 */
  private readonly chains = new WeakMap<Canvas2DLike, Promise<void>>();
  /** 进行中的渲染/导出任务；close 时等待。 */
  private readonly runs = new Set<Promise<unknown>>();
  /** 进行中任务的取消器；close 时中止。 */
  private readonly controllers = new Set<AbortController>();

  /**
   * 把一次渲染排到该 Canvas 的串行链上。
   *
   * 前一个任务失败不阻断后一个；返回整条链（含前序任务）的 promise。
   *
   * @param canvas 目标画布。
   * @param run 渲染任务。
   * @returns 链完成时 resolve。
   */
  enqueue(canvas: Canvas2DLike, run: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(canvas) ?? Promise.resolve();
    const chain = previous.catch(() => undefined).then(run);
    this.chains.set(canvas, chain);
    this.runs.add(chain);
    const release = (): void => {
      this.runs.delete(chain);
      if (this.chains.get(canvas) === chain) this.chains.delete(canvas);
    };
    // 在首个 reaction 中移除活动记录：close() 的 abortedOperations 不把已完成
    // 的渲染算作被中止。
    void chain.then(release, release);
    return chain;
  }

  /**
   * 追踪一个活动任务；完成后自动移除。
   *
   * @param run 进行中的异步任务。
   */
  track<T>(run: Promise<T>): void {
    this.runs.add(run);
    // 直接在首个 reaction 中移除：保证调用方 await 该操作后，close() 不再把它
    // 计入 abortedOperations（.finally 会晚一个微任务）。
    void run.then(
      () => {
        this.runs.delete(run);
      },
      () => {
        this.runs.delete(run);
      },
    );
  }

  /**
   * 登记一个任务的取消器。
   *
   * @param controller 取消器。
   */
  addController(controller: AbortController): void {
    this.controllers.add(controller);
  }

  /**
   * 移除任务的取消器。
   *
   * @param controller 取消器。
   */
  removeController(controller: AbortController): void {
    this.controllers.delete(controller);
  }

  /** 当前活动任务数。 */
  get size(): number {
    return this.runs.size;
  }

  /** 中止全部登记的任务。 */
  abortControllers(): void {
    for (const controller of this.controllers) controller.abort();
  }

  /** 等待全部活动任务 settle。 */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.runs]);
  }
}
