/**
 * 读取错误分类：区分可回退失败与必须上抛的取消/关闭。
 */

import { isOFDError, OFDError } from '../errors';
import { createAbortError } from './render-task';

/**
 * 判断读取错误是否为取消/关闭等“终止性”错误。
 *
 * 页面尺寸、模板、附件、签章等路径会在读取失败时 warning 后回退；但取消与
 * 关闭必须上抛，不能被回退逻辑吞掉。返回非 undefined 时调用方应抛出该错误。
 *
 * @param error 原始错误。
 * @param closed 文档是否已关闭。
 * @param signal 本次读取的取消信号。
 * @returns 应上抛的 OFDError；可回退时为 undefined。
 */
export function fatalReadError(
  error: unknown,
  closed: boolean,
  signal?: AbortSignal,
): OFDError | undefined {
  if (closed) return new OFDError('OFD_CLOSED', '文档已关闭', { cause: error });
  if (signal?.aborted) return createAbortError(signal.reason);
  if (isOFDError(error) && (error.code === 'OFD_ABORTED' || error.code === 'OFD_CLOSED')) {
    return error;
  }
  return undefined;
}
