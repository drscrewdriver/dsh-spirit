/**
 * DRSC 门面层：进程内门面优先 + HTTP 回退（spirit #2）。
 *
 * 六组断言：
 * 1. 门面优先：五方法都走门面，fetch 一次都不打；
 * 2. undefined 回退：加载器返回 undefined ⇒ HTTP 照常；
 * 3. 抛回退：加载器/门面方法抛错 ⇒ HTTP 照常，异常不抛穿；
 * 4. redact 贯穿：门面的 sessionDetail/search 恒带 redact:true；
 * 5. 行映射一致：同一份行 fixture 经 HTTP 与门面产出逐字段相等；
 * 6. 负记忆化：包缺席只 import 一次；undefined 门面不记忆，下次重试。
 */
import { describe, expect, it } from 'vitest';

import { DrscClient } from '../src/drsc/client.js';
import {
  adaptSearchHits,
  adaptSessionRows,
  adaptSessionSummaries,
  createCollectorFacadeLoader,
  type CollectorFacade,
} from '../src/drsc/facade.js';
import { DrscProbe } from '../src/drsc/probe.js';

const jsonOk = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

/** 真宿主同装实探到的 status / rows / hits 形状（蛇形字段；派生字段 camel 容错）。 */
const STATUS_BODY = {
  ok: true,
  sessions: 2,
  segments: 4,
  schema_version: '5',
  syncing: false,
  last_sync: { ok: true, busy: false },
};
const SESSION_ROWS = [
  { seq: 3, turn: 2, step: 1, kind: 'user/message', role: 'user', time: 1_700_000_000_000, text: ' 你好 ', on_surface: 1 },
  { seq: 4, turn: 2, step: 2, kind: 'assistant/message', role: 'assistant', time: 1_700_000_000_500, text: '在', onSurface: 0 },
  { seq: 5, turn: 3, step: 1, kind: 'tool/call', role: '', time: 1_700_000_001_000, text: '{}' },
];
const SUMMARY_ROWS = [
  { session_id: 's1', title: 'T1', cwd: 'E:/w', event_count: 4, turn_count: 2, last_time_ms: 1000 },
  { sessionId: 's2', title: 'T2', cwd: '', event_count: '3', turn_count: '1', last_time_ms: '900' },
];
const SEARCH_HITS = [
  { session_id: 's1', seq: 3, kind: 'user/message', rank: 0.5, snippet: '上次', time: 1, on_surface: 1, turn: 1 },
  { session_id: 's2', seq: '9', kind: 'assistant/message', rank: '1', snippet: '', time: '2', on_surface: 0, turn: '2' },
];

/** 记录调用的假门面。 */
function spyFacade() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const facade: CollectorFacade = {
    listSessions: (...args) => {
      calls.push({ method: 'listSessions', args });
      return { total: 7, rows: SUMMARY_ROWS };
    },
    sessionDetail: (...args) => {
      calls.push({ method: 'sessionDetail', args });
      return { session: { id: 's1' }, rows: SESSION_ROWS };
    },
    search: (...args) => {
      calls.push({ method: 'search', args });
      return { hits: SEARCH_HITS };
    },
  };
  return { facade, calls };
}

/** 按 op 分发的 HTTP 假桩（响应形状对齐 collector 的 /api 包络）。 */
function httpForAll(override?: (url: string) => unknown) {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (override !== undefined) return jsonOk(override(url));
    if (url.includes('op=status')) return jsonOk(STATUS_BODY);
    if (url.includes('op=sessions')) return jsonOk({ ok: true, total: 2, rows: SUMMARY_ROWS });
    if (url.includes('op=search')) return jsonOk({ ok: true, hits: SEARCH_HITS });
    return jsonOk({ ok: true, session: { id: 's1' }, rows: SESSION_ROWS });
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

function moduleNotFound(): Error {
  return Object.assign(new Error("Cannot find package 'dsh-reference-session-collector' imported from x"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
}

describe('DRSC 门面层', () => {
  it('门面优先：五方法都走门面（含 status 合成），fetch 一次都不调用', async () => {
    const { facade, calls } = spyFacade();
    const { fetchImpl, urls } = httpForAll();
    const client = new DrscClient({ fetchImpl, facadeLoader: async () => facade });

    const status = await client.status();
    expect(status.sessionCount).toBe(7);
    expect(status.segmentCount).toBeUndefined();
    expect(status.schemaVersion).toBeUndefined();
    expect(status.lastSyncOk).toBeUndefined();
    expect(status.syncing).toBe(false);

    const tail0 = await client.sessionTail('s1', 0);
    expect(tail0).toHaveLength(3);
    expect(tail0[0]?.text).toBe(' 你好 ');
    expect(tail0[0]?.onSurface).toBe(1);
    expect(tail0[2]?.onSurface).toBeUndefined();
    await client.sessionTail('s1', 2.9);
    expect(await client.sessionAll('s1')).toHaveLength(3);
    const listed = await client.listSessions(-4, 9999);
    expect(listed.total).toBe(7);
    expect(listed.rows).toHaveLength(2);
    const hits = await client.search('q', 0);
    expect(hits).toHaveLength(2);
    expect(hits[0]?.sessionId).toBe('s1');

    expect(urls).toEqual([]);
    expect(calls).toEqual([
      { method: 'listSessions', args: [0, 1] },
      { method: 'sessionDetail', args: ['s1', { tail: 1, redact: true }] },
      { method: 'sessionDetail', args: ['s1', { tail: 2, redact: true }] },
      { method: 'sessionDetail', args: ['s1', { redact: true }] },
      { method: 'listSessions', args: [0, 500] },
      { method: 'search', args: ['q', { limit: 1, redact: true }] },
    ]);
  });

  it('undefined 回退：加载器返回 undefined ⇒ 五方法照旧走 HTTP', async () => {
    let loads = 0;
    const { fetchImpl, urls } = httpForAll();
    const client = new DrscClient({
      fetchImpl,
      facadeLoader: async () => {
        loads += 1;
        return undefined;
      },
    });
    expect((await client.status()).sessionCount).toBe(2);
    expect(await client.sessionTail('s1', 2)).toHaveLength(3);
    expect(await client.sessionAll('s1')).toHaveLength(3);
    expect((await client.listSessions(0, 10)).total).toBe(2);
    expect(await client.search('q', 5)).toHaveLength(2);
    expect(loads).toBe(5);
    expect(urls).toHaveLength(5);
    expect(urls[0]).toContain('op=status');
    expect(urls[1]).toContain('tail=2');
    expect(urls[1]).toContain('redact=1');
    expect(urls[2]).not.toContain('tail=');
    expect(urls[3]).toContain('op=sessions');
    expect(urls[4]).toContain('op=search');
  });

  it('抛回退：加载器同步/异步抛错、门面方法抛错 ⇒ HTTP 照常工作，异常不抛穿', async () => {
    const { fetchImpl, urls } = httpForAll();
    const asyncThrow = new DrscClient({
      fetchImpl,
      facadeLoader: async () => {
        throw new Error('gateway boom');
      },
    });
    expect((await asyncThrow.status()).sessionCount).toBe(2);
    expect(await asyncThrow.sessionTail('s1', 2)).toHaveLength(3);

    const syncThrow = new DrscClient({
      fetchImpl,
      facadeLoader: () => {
        throw new Error('sync boom');
      },
    });
    expect(await syncThrow.sessionAll('s1')).toHaveLength(3);

    const broken: CollectorFacade = {
      listSessions: () => {
        throw new Error('db closed');
      },
      sessionDetail: () => {
        throw new Error('db closed');
      },
      search: () => {
        throw new Error('db closed');
      },
    };
    const brokenClient = new DrscClient({ fetchImpl, facadeLoader: async () => broken });
    expect((await brokenClient.status()).sessionCount).toBe(2);
    expect(await brokenClient.sessionTail('s1', 2)).toHaveLength(3);
    expect(await brokenClient.sessionAll('s1')).toHaveLength(3);
    expect((await brokenClient.listSessions(0, 10)).total).toBe(2);
    expect(await brokenClient.search('q', 5)).toHaveLength(2);

    expect(urls).toHaveLength(8);
  });

  it('redact 贯穿：门面的 sessionDetail/search 恒带 redact:true（原文臂会绕开脱敏链）', async () => {
    const seenDetail: unknown[] = [];
    const seenSearch: unknown[] = [];
    const facade: CollectorFacade = {
      listSessions: () => ({ total: 0, rows: [] }),
      sessionDetail: (_sessionId, opts) => {
        seenDetail.push(opts);
        return { rows: [] };
      },
      search: (_query, opts) => {
        seenSearch.push(opts);
        return { hits: [] };
      },
    };
    const { fetchImpl, urls } = httpForAll();
    const client = new DrscClient({ fetchImpl, facadeLoader: async () => facade });
    await client.sessionTail('s', 3);
    await client.sessionAll('s');
    await client.search('q', 5);
    expect(seenDetail).toEqual([{ tail: 3, redact: true }, { redact: true }]);
    expect(seenSearch).toEqual([{ limit: 5, redact: true }]);
    expect(urls).toEqual([]);
  });

  it('行映射一致：同一份行 fixture 走 HTTP 与门面产出逐字段相等；空形状安全', async () => {
    const { fetchImpl } = httpForAll();
    const facade: CollectorFacade = {
      listSessions: () => ({ total: 2, rows: SUMMARY_ROWS }),
      sessionDetail: () => ({ session: { id: 's1' }, rows: SESSION_ROWS }),
      search: () => ({ hits: SEARCH_HITS }),
    };
    const httpClient = new DrscClient({ fetchImpl, facadeLoader: async () => undefined });
    const facadeClient = new DrscClient({ fetchImpl, facadeLoader: async () => facade });
    for (const method of ['tail', 'all', 'sessions', 'search'] as const) {
      const viaHttp =
        method === 'tail'
          ? await httpClient.sessionTail('s1', 2)
          : method === 'all'
            ? await httpClient.sessionAll('s1')
            : method === 'sessions'
              ? await httpClient.listSessions(0, 10)
              : await httpClient.search('q', 5);
      const viaFacade =
        method === 'tail'
          ? await facadeClient.sessionTail('s1', 2)
          : method === 'all'
            ? await facadeClient.sessionAll('s1')
            : method === 'sessions'
              ? await facadeClient.listSessions(0, 10)
              : await facadeClient.search('q', 5);
      expect(viaFacade, method).toEqual(viaHttp);
    }
    expect(adaptSessionRows(undefined)).toEqual([]);
    expect(adaptSessionRows([{ seq: '3', on_surface: '1' }])[0]).toMatchObject({ seq: 3, onSurface: 1, text: '' });
    expect(adaptSessionSummaries(null)).toEqual({ total: 0, rows: [] });
    expect(adaptSessionSummaries({ total: '5', rows: 'bad' })).toEqual({ total: 5, rows: [] });
    expect(adaptSearchHits(undefined)).toEqual([]);
    expect(adaptSearchHits([{ sessionId: 's9', time: '7', seq: '2' }])[0]).toMatchObject({
      sessionId: 's9',
      timeMs: 7,
      seq: 2,
    });
  });

  it('负记忆化：包缺席只 import 一次；undefined 门面不记忆（下次重试）；其它错误不吞', async () => {
    let imports = 0;
    const missing = createCollectorFacadeLoader(async () => {
      imports += 1;
      throw moduleNotFound();
    });
    expect(await missing()).toBeUndefined();
    expect(await missing()).toBeUndefined();
    expect(imports).toBe(1);

    let reads = 0;
    let ready = false;
    const { facade } = spyFacade();
    const lazy = createCollectorFacadeLoader(async () => ({
      drsReadFacade: () => {
        reads += 1;
        return ready ? facade : undefined;
      },
    }));
    expect(await lazy()).toBeUndefined();
    ready = true;
    expect(await lazy()).toBe(facade);
    expect(await lazy()).toBe(facade);
    expect(reads).toBe(3);

    let attempts = 0;
    const flaky = createCollectorFacadeLoader(async () => {
      attempts += 1;
      throw new Error('transient import failure');
    });
    await expect(flaky()).rejects.toThrow('transient import failure');
    await expect(flaky()).rejects.toThrow('transient import failure');
    expect(attempts).toBe(2);

    const oldCollector = createCollectorFacadeLoader(async () => ({ apply: () => undefined }));
    expect(await oldCollector()).toBeUndefined();
  });

  it('DrscProbe 集成：门面活 ⇒ verdict=ok（sessionCount=total）；lastSyncOk 未知不产 warn', async () => {
    const { facade } = spyFacade();
    const { fetchImpl, urls } = httpForAll();
    const client = new DrscClient({ fetchImpl, facadeLoader: async () => facade });
    const probe = new DrscProbe({ client, enabled: () => true, ttlMs: () => 15_000, now: () => 1_234 });
    const result = await probe.check();
    expect(result.verdict).toBe('ok');
    expect(result.reason).toBeUndefined();
    expect(result.sessionCount).toBe(7);
    expect(result.segmentCount).toBeUndefined();
    expect(result.checkedAtMs).toBe(1_234);
    expect(await probe.usable()).toBe(true);
    expect(urls).toEqual([]);
  });
});
