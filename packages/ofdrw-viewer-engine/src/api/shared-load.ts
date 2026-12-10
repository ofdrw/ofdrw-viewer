/**
 * 共享加载：并发调用方共享一次底层加载，单个调用方取消只影响本次等待。
 */

import { createAbortError } from './render-task';

/**
 * 共享加载选项。
 */
export interface SharedLoadOptions {
  /**
   * 最后一个等待方取消时是否中止底层加载；默认 true。
   *
   * 文档级元数据（如签章集合）设为 false：调用方取消只结束本次等待，后台加载
   * 继续完成并缓存，避免取消途中留下半成品或让下一次渲染再次失败。
   */
  readonly abortWhenUnused?: boolean;
}

/**
 * 共享加载：底层读取只受 close/内部 controller 控制，调用方 signal 只影响本次等待。
 *
 * 多个调用方共享同一 promise；仅当最后一个等待方取消且加载尚未完成时，才中止
 * 底层读取，避免单个调用方取消误伤其他调用方。
 */
export class SharedLoad<T> {
  /** 内部取消控制器；只由 close 或“最后一个等待方取消”触发。 */
  readonly controller = new AbortController();
  private waiters = 0;
  private settled = false;
  /** 最后一个等待方取消时是否中止底层加载。 */
  private readonly abortWhenUnused: boolean;
  /** 底层加载 promise（共享）。 */
  readonly promise: Promise<T>;

  /**
   * @param closeSignal 文档关闭信号。
   * @param start 启动底层加载；接收内部 signal，不得使用调用方 signal。
   * @param options 共享加载选项。
   */
  constructor(
    closeSignal: AbortSignal,
    start: (signal: AbortSignal) => Promise<T>,
    options: SharedLoadOptions = {},
  ) {
    this.abortWhenUnused = options.abortWhenUnused ?? true;
    const onClose = (): void => this.controller.abort(closeSignal.reason);
    if (closeSignal.aborted) this.controller.abort(closeSignal.reason);
    else closeSignal.addEventListener('abort', onClose, { once: true });
    this.promise = start(this.controller.signal).finally(() => {
      this.settled = true;
      closeSignal.removeEventListener('abort', onClose);
    });
  }

  /**
   * 等待本次加载；调用方 signal 只取消本次等待。
   *
   * @param signal 调用方取消信号。
   * @returns 加载结果。
   * @throws OFDError 取消时 OFD_ABORTED；加载失败时原始错误。
   */
  wait(signal?: AbortSignal): Promise<T> {
    this.waiters += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.waiters -= 1;
      if (this.abortWhenUnused && this.waiters === 0 && !this.settled) this.controller.abort();
    };
    if (signal) {
      if (signal.aborted) {
        release();
      } else {
        signal.addEventListener('abort', release, { once: true });
      }
    }
    return waitForAbort(this.promise, signal).finally(() => {
      signal?.removeEventListener('abort', release);
      release();
    });
  }
}

/**
 * 等待 promise，同时让单个调用方的 signal 只影响本次等待。
 *
 * @param promise 共享准备流程。
 * @param signal 调用方取消信号。
 * @returns promise 结果。
 * @throws OFDError signal 中止时 OFD_ABORTED。
 */
export function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError(signal.reason));
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

