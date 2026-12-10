/**
 * ActionService：文档/页/图元/大纲动作查询与页索引校验。
 *
 * 页面运行时由 EntryProvider 桩提供，不构造完整文档。
 */

import { describe, expect, it } from 'vitest';
import { ActionService } from '../../src/api/action-service';
import type { EntryProvider, PageEntry } from '../../src/api/ports';
import type { ActionInfo, DocumentModel, PageModel } from '../../src/model/types';
import type { OFDError } from '../../src/errors';

/** 构造最小动作。 */
function action(event: ActionInfo['event'], type: ActionInfo['type']): ActionInfo {
  return {
    event,
    type,
    owner: { kind: 'object', pageIndex: 0 },
    payload: { kind: 'none' },
  } as unknown as ActionInfo;
}

const PAGE_ACTION = {
  ...action('CLICK', 'uri'),
  owner: { kind: 'page', pageIndex: 0 },
} as unknown as ActionInfo;
const OBJECT_ACTION = action('CLICK', 'goto');
const PATH_ACTION = action('PO', 'uri');
const OTHER_EVENT_ACTION = action('PO', 'uri');
const OUTLINE_ACTION = action('DO', 'goto');

/** 构造页面模型（空图层，够几何查询返回空结果）。 */
function pageModel(): PageModel {
  return {
    id: '1',
    area: { x: 0, y: 0, w: 100, h: 100 },
    size: { width: 100, height: 100 },
    layers: [],
    templates: [],
    pageRes: [],
  };
}

/** 构造页面运行时。 */
function pageEntry(): PageEntry {
  return {
    model: pageModel(),
    resources: {},
    templates: [],
    actions: [PAGE_ACTION, OTHER_EVENT_ACTION],
    objectActions: new Map([['10', [OBJECT_ACTION]]]),
    pathActions: new Map([['0.2', [PATH_ACTION]]]),
  } as unknown as PageEntry;
}

/** 构造服务。 */
function createService(): ActionService {
  const entryProvider: EntryProvider = { getEntry: async () => pageEntry() };
  const document = {
    pageCount: 1,
    actions: [PAGE_ACTION],
    outlines: [
      {
        title: 'root',
        children: [{ title: 'child', children: [], actions: [OUTLINE_ACTION] }],
      },
    ],
  } as unknown as DocumentModel;
  return new ActionService({
    document,
    entryProvider,
    pageIdIndex: new Map([['1', 0]]),
  });
}

describe('ActionService', () => {
  it('文档/页/图元/事件动作查询保持现有顺序与过滤语义', async () => {
    const service = createService();
    expect(service.documentActions()).toEqual([PAGE_ACTION]);
    expect(await service.pageActions(0)).toEqual([PAGE_ACTION, OTHER_EVENT_ACTION]);

    expect(await service.objectActions(0, { objectId: '10' })).toEqual([OBJECT_ACTION]);
    expect(await service.objectActions(0, { path: [0, 2] })).toEqual([PATH_ACTION]);
    expect(await service.objectActions(0, { objectId: 'missing' })).toEqual([]);

    expect(await service.pageActionsByEvent(0, 'CLICK')).toEqual([PAGE_ACTION, OBJECT_ACTION]);
    expect(await service.pageActionsByEvent(0, 'PO')).toEqual([OTHER_EVENT_ACTION, PATH_ACTION]);
  });

  it('大纲动作按路径定位；不存在时为空数组', async () => {
    const service = createService();
    expect(await service.outlineActions([0, 0])).toEqual([OUTLINE_ACTION]);
    expect(await service.outlineActions([9])).toEqual([]);
    expect(await service.outlineActions([])).toEqual([]);
  });

  it('页索引越界抛 OFD_PAGE_NOT_FOUND', async () => {
    const service = createService();
    const error = await service.pageActions(1).catch((caught: unknown) => caught);
    expect((error as OFDError).code).toBe('OFD_PAGE_NOT_FOUND');
  });

  it('页几何查询返回图元动作的页面几何', async () => {
    const service = createService();
    const result = await service.pageActionGeometries(0);
    // 图元动作（objectActions + pathActions）各产生一条几何。
    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.geometry.source === 'object')).toBe(true);
  });
});
