import { describe, expect, it } from 'vitest';

import {
  OfficialSessionGateway,
  extractSessionRows,
  type OfficialSessionQueryLike,
  type OfficialSessionSearchLike,
} from '../src/official/session.js';

function searchService(over: Partial<OfficialSessionSearchLike> = {}): OfficialSessionSearchLike {
  return {
    capabilities: () => ({ enabled: true, indexedFields: ['prompt', 'response'], maxLimit: 50 }),
    search: async () => ({ items: [] }),
    searchSession: async () => ({ items: [] }),
    ...over,
  };
}

describe('官方会话网关：能力检测', () => {
  it('服务缺席 ⇒ search/read 均 false 且带 reason，不抛', () => {
    const gateway = new OfficialSessionGateway();
    const caps = gateway.capabilities();
    expect(caps.search).toBe(false);
    expect(caps.read).toBe(false);
    expect(caps.reason).toBeTruthy();
  });

  it('capabilities().enabled=false / 抛错 / 缺 readSession 都安全降级', () => {
    const disabled = new OfficialSessionGateway({
      getSearch: () => searchService({ capabilities: () => ({ enabled: false }) }),
    });
    expect(disabled.capabilities().search).toBe(false);
    const throwing = new OfficialSessionGateway({
      getSearch: () => searchService({ capabilities: () => { throw new Error('boom'); } }),
    });
    expect(throwing.capabilities().search).toBe(false);
    expect(throwing.capabilities().reason).toContain('异常');
    const noRead = new OfficialSessionGateway({
      getSearch: () => searchService(),
      getQuery: () => ({}),
    });
    expect(noRead.capabilities().search).toBe(true);
    expect(noRead.capabilities().read).toBe(false);
  });

  it('enabled=true 且 readSession 在 ⇒ search/read 均 true', () => {
    const query: OfficialSessionQueryLike = { readSession: async () => ({ events: [] }) };
    const gateway = new OfficialSessionGateway({ getSearch: () => searchService(), getQuery: () => query });
    const caps = gateway.capabilities();
    expect(caps).toMatchObject({ search: true, read: true, indexedFields: ['prompt', 'response'], maxLimit: 50 });
  });
});

describe('官方会话网关：search / searchSession', () => {
  it('跨会话 search：每会话代表命中 → 统一 OfficialSearchHit（rank 按到达顺序），title 命中（seq=null）跳过', async () => {
    const calls: unknown[] = [];
    const service = searchService({
      search: async (query) => {
        calls.push(query);
        return {
          items: [
            { sessionId: 's1', match: { field: 'prompt', seq: 9, time: 100, snippet: '第一句' } },
            { sessionId: 's2', match: { field: 'title', seq: null, time: 200, snippet: '标题' } },
            { sessionId: 's3', match: { field: 'response', seq: 4, time: 300, snippet: '回复' } },
          ],
        };
      },
    });
    const gateway = new OfficialSessionGateway({ getSearch: () => service });
    const hits = await gateway.search('查询', 5);
    expect(calls).toEqual([{ query: '查询', limit: 5 }]);
    expect(hits).toEqual([
      { sessionId: 's1', seq: 9, field: 'prompt', snippet: '第一句', timeMs: 100, rank: 0 },
      { sessionId: 's3', seq: 4, field: 'response', snippet: '回复', timeMs: 300, rank: 1 },
    ]);
  });

  it('会话内 searchSession：一个会话可返回多条命中；命中片段出口即脱敏', async () => {
    const service = searchService({
      searchSession: async () => ({
        items: [
          { field: 'prompt', seq: 1, time: 10, snippet: '密钥 sk-proj-ABCDEFGHIJKLMNOP1234 别外传' },
          { field: 'response', seq: 2, time: 20, snippet: '好的' },
        ],
      }),
    });
    const gateway = new OfficialSessionGateway({ getSearch: () => service });
    const hits = await gateway.searchSession('s1', '密钥', 4);
    expect(hits).toHaveLength(2);
    expect(hits[0]?.sessionId).toBe('s1');
    expect(hits[0]?.snippet).toContain('[REDACTED:API_KEY]');
    expect(hits[0]?.snippet).not.toContain('sk-proj-ABCDEFGHIJKLMNOP1234');
    expect(hits[1]?.rank).toBe(1);
  });

  it('服务不可用/抛错时 search 抛错由调用方超时兜底（不伪造成空命中）', async () => {
    const gateway = new OfficialSessionGateway();
    await expect(gateway.search('q', 3)).rejects.toThrow(/不可用/u);
    const broken = new OfficialSessionGateway({
      getSearch: () => searchService({ search: async () => { throw new Error('index failed'); } }),
    });
    await expect(broken.search('q', 3)).rejects.toThrow('index failed');
  });
});

describe('官方 readSession 原始事件 → 对话行', () => {
  const snapshot = {
    session: { id: 's1' },
    events: [
      { type: 'step/start', seq: 0, time: 1, data: { turn: 2, step: 1 } },
      { type: 'user/message', seq: 1, time: 10, data: { content: [{ type: 'text', text: '用户 sk-proj-ABCDEFGHIJKLMNOP1234' }] } },
      { type: 'tool/call', seq: 2, time: 11, data: { message: { content: [{ type: 'text', text: '工具参数' }] } } },
      { type: 'assistant/message', seq: 3, time: 12, data: { message: { content: [{ type: 'text', text: '回答' }] } } },
    ],
  };

  it('只留 user/assistant 文本行；turn/step 按 step/start 滚动；出口脱敏', () => {
    const rows = extractSessionRows(snapshot);
    expect(rows.map((row) => [row.seq, row.kind, row.role, row.turn, row.step])).toEqual([
      [1, 'user/message', 'user', 2, 1],
      [3, 'assistant/message', 'assistant', 2, 1],
    ]);
    expect(rows[0]?.text).toContain('[REDACTED:API_KEY]');
    expect(rows[0]?.text).not.toContain('sk-proj-ABCDEFGHIJKLMNOP1234');
    expect(rows[1]?.text).toBe('回答');
  });

  it('data.content 字符串 / data.message.content 双形状都提取；两臂同文不重复', () => {
    const rows = extractSessionRows({ events: [
      { type: 'user/message', seq: 1, time: 1, data: { content: '纯字符串用户发言' } },
      { type: 'assistant/message', seq: 2, time: 2, data: {
        content: [{ type: 'text', text: '同文' }],
        message: { content: [{ type: 'text', text: '同文' }] },
      } },
    ] });
    expect(rows[0]?.text).toBe('纯字符串用户发言');
    expect(rows[1]?.text).toBe('同文');
  });

  it('网关 readSession 只经官方 sessionQuery，并把快照转成行', async () => {
    const seen: string[] = [];
    const query: OfficialSessionQueryLike = {
      readSession: async (sessionId) => {
        seen.push(sessionId);
        return snapshot;
      },
    };
    const gateway = new OfficialSessionGateway({ getQuery: () => query });
    const rows = await gateway.readSession('s1');
    expect(seen).toEqual(['s1']);
    expect(rows).toHaveLength(2);
  });
});
