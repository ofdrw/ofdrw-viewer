/**
 * OFD.xml 的 DocInfo 文档属性解码。
 *
 * 日期字段按原文保留，不强制校验格式；缺失必填名称的自定义字段只 warning 后跳过。
 */

import type { XmlNode } from '../xml/types';
import type { DocInfo } from './types';
import type { DecodeOptions } from './decode';
import { attr, child, childText, children, emitWarning } from './decode-utils';

/**
 * 解码 DocInfo。
 *
 * @param node `DocInfo` 节点。
 * @param options 解码选项。
 * @returns 文档属性；空字段省略。
 */
export function decodeDocInfo(node: XmlNode, options: DecodeOptions = {}): DocInfo {
  const result: DocInfo = {};
  const docId = childText(node, 'DocID');
  if (docId) result.docId = docId;
  setText(node, 'Title', 'title', result);
  setText(node, 'Author', 'author', result);
  setText(node, 'Subject', 'subject', result);
  setText(node, 'Abstract', 'abstract', result);
  setText(node, 'Creator', 'creator', result);
  setText(node, 'CreatorVersion', 'creatorVersion', result);
  setText(node, 'DocUsage', 'docUsage', result);
  setDate(node, 'CreationDate', 'creationDate', result);
  setDate(node, 'ModDate', 'modDate', result);

  const rawKeywords = childText(node, 'Keywords');
  if (rawKeywords) {
    const keywords = rawKeywords
      .split(/[\s,;]+/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (keywords.length > 0) result.keywords = keywords;
  }

  const customDatasNode = child(node, 'CustomDatas');
  if (customDatasNode) {
    const customData: Record<string, string> = {};
    for (const customNode of children(customDatasNode, 'CustomData')) {
      const name = (attr(customNode, 'Name') ?? '').trim();
      if (!name) {
        emitWarning(options, 'W_METADATA_FIELD', 'CustomData 缺少 Name，已跳过');
        continue;
      }
      customData[name] = (customNode.text ?? '').trim();
    }
    if (Object.keys(customData).length > 0) result.customData = customData;
  }
  return result;
}

/** 读取文本字段；空文本省略。 */
function setText<K extends keyof DocInfo>(
  node: XmlNode,
  element: string,
  key: K,
  target: DocInfo,
): void {
  const value = childText(node, element);
  if (value) target[key] = value as DocInfo[K];
}

/**
 * 读取日期字段并原样保留。
 *
 * OFD 的日期写法并不统一（如 `2014-8-24T12:4:44`），只作为展示字符串使用，
 * 不做格式校验，避免把合法文档误报为 `W_METADATA_FIELD`。
 */
function setDate(
  node: XmlNode,
  element: string,
  key: 'creationDate' | 'modDate',
  target: DocInfo,
): void {
  const value = childText(node, element);
  if (value) target[key] = value;
}
