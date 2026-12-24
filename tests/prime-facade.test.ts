/**
 * prime-memory 门面层（spirit #5）：门面优先 / 回退 / 负记忆 / 错误分类 / 401 日志分流。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';

import { SPIRIT_DEFAULTS } from '../src/contract.js';
import { openSpiritDb } from '../src/db/open.js';
import { PrimeClient, PrimeClientError } from '../src/prime/client.js';
import { createPrimeFacadeLoader, type PrimeFacade } from '../src/prime/facade.js';
import { OwnerSyncService } from '../src/prime/sync.js';
import { OwnerProfileStore } from '../src/store/owner.js';

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
afterAll(() => {
  for (const db of dbs) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const noopLogger = { info: () => {}, warn: () => {} };

const NODE_DETAILS: Record<string, unknown> = {
  p1: { id: 'p1', type: 'person', name: '小鱼', aliases: ['阿鱼'], currentState: '职业: 程序员', tags: [] },
  p2: { id: 'p2', type: 'person', name: '同事甲', aliases: [], currentState: '公司: 字节', tags: [] },
};

function httpFetch(seen?: string[]): typeof fetch {
  return (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    seen?.push(url);
    if (url.includes('graph-preview')) {
      const nodes = [{ id: 'p1', type: 'person', name: '小鱼', degree: 3 }, { id: 'p2', type: 'person', name: '同事甲', degree: 1 }];
      return new Response(JSON.stringify({ ok: true, value: { full: { nodes } } }), { status: 200 });
    }
    if (url.includes('embedding-state-get')) {
      return new Response(JSON.stringify({ ok: true, value: { source: 'off', remote: null } }), { status: 200 });
    }
    if (url.includes('graph-search')) {
      return new Response(JSON.stringify({ ok: true, value: { items: [{ node: NODE_DETAILS['p1'] }] } }), { status: 200 });
    }
    const id = String(JSON.parse(init?.body ?? '{}')['id'] ?? '');
    return new Response(JSON.stringify({ ok: true, value: { node: NODE_DETAILS[id] ?? null } }), { status: 200 });
  }) as typeof fetch;
}

function spyFacade(): { facade: PrimeFacade; calls: Array<{ method: string; payload: unknown }> } {
  const calls: Array<{ method: string; payload: unknown }> = [];
  const facade: PrimeFacade = {
    async graphPreview(payload) {
      calls.push({ method: 'graphPreview', payload });
      return { full: { nodes: [{ id: 'p1', type: 'person', name: '小鱼', degree: 3 }, { id: 'p2', type: 'person', name: '同事甲', degree: 1 }, { id: 'x1', type: 'project', name: '工程' }] } };
    },
    async graphNodeGet(payload) {
      calls.push({ method: 'graphNodeGet', payload });
      return { node: NODE_DETAILS[String(payload?.['id'] ?? '')] ?? null, edges: [] };
    },
    async graphSearch(payload) {
      calls.push({ method: 'graphSearch', payload });
      return { items: [{ node: NODE_DETAILS['p1'] }] };
    },
    async embeddingStateGet(payload) {
      calls.push({ method: 'embeddingStateGet', payload });
      return { source: 'remote', remote: { baseURL: 'http://embed', model: 'm1', dimensions: 8 } };
    },
  };
  return { facade, calls };
}

function moduleNotFound(): Error {
  return Object.assign(new Error("Cannot find package 'dsh-prime-memory' imported from x"), { code: 'ERR_MODULE_NOT_FOUND' });
}

describe('PrimeClient 门面优先（spirit #5）', () => {
  it('门面优先：graphPreviewPersons 全链 / embeddingState / searchPersons 均不触 fetch', async () => {
    const { facade, calls } = spyFacade();
    let fetchCalls = 0;
    const fetchImpl = (async () => { fetchCalls += 1; throw new Error('不应调用 fetch'); }) as unknown as typeof fetch;
    const client = new PrimeClient({ baseUrl: 'http://fake', fetchImpl, facadeLoader: async () => facade });

    const persons = await client.graphPreviewPersons();
    expect(persons).toEqual([
      { name: '小鱼', aliases: ['阿鱼'], currentState: '职业: 程序员', tags: [] },
      { name: '同事甲', aliases: [], currentState: '公司: 字节', tags: [] },
    ]);
    expect(await client.embeddingState()).toEqual({ source: 'remote', remote: { baseUrl: 'http://embed', model: 'm1', dimensions: 8 } });
    expect(await client.searchPersons()).toEqual([
      { name: '小鱼', aliases: ['阿鱼'], currentState: '职业: 程序员', tags: [] },
    ]);
    expect(fetchCalls).toBe(0);
    expect(calls).toEqual([
      { method: 'graphPreview', payload: { mode: 'full' } },
      { method: 'graphNodeGet', payload: { id: 'p1' } },
      { method: 'graphNodeGet', payload: { id: 'p2' } },
      { method: 'embeddingStateGet', payload: {} },
      { method: 'graphSearch', payload: { query: '', limit: 8 } },
    ]);
  });

  it('加载器返回 undefined / 门面返回非对象 ⇒ 回退 HTTP，结果正确', async () => {
    const seen: string[] = [];
    const client = new PrimeClient({ baseUrl: 'http://fake', fetchImpl: httpFetch(seen), facadeLoader: async () => undefined });
    expect((await client.graphPreviewPersons()).map((n) => n.name)).toEqual(['小鱼', '同事甲']);
    expect(await client.embeddingState()).toEqual({ source: 'off', remote: null });
    expect(seen.some((url) => url.includes('graph-preview'))).toBe(true);
    expect(seen.some((url) => url.includes('embedding-state-get'))).toBe(true);

    const seen2: string[] = [];
    const badFacade = {
      graphPreview: async () => undefined,
      graphNodeGet: async () => undefined,
      graphSearch: async () => null,
      embeddingStateGet: async () => 'not-object',
    } as unknown as PrimeFacade;
    const client2 = new PrimeClient({ baseUrl: 'http://fake', fetchImpl: httpFetch(seen2), facadeLoader: async () => badFacade });
    expect((await client2.graphPreviewPersons()).map((n) => n.name)).toEqual(['小鱼', '同事甲']);
    expect(await client2.searchPersons()).toHaveLength(1);
    expect(await client2.embeddingState()).toEqual({ source: 'off', remote: null });
    expect(seen2.length).toBeGreaterThan(0);
  });

  it('加载器抛错 / 门面方法抛错 ⇒ 回退 HTTP，异常不抛穿', async () => {
    const seenLoader: string[] = [];
    const loaderThrow = new PrimeClient({
      baseUrl: 'http://fake', fetchImpl: httpFetch(seenLoader), facadeLoader: async () => { throw new Error('gateway boom'); },
    });
    expect((await loaderThrow.graphPreviewPersons()).map((n) => n.name)).toEqual(['小鱼', '同事甲']);
    expect(await loaderThrow.searchPersons()).toHaveLength(1);
    expect(seenLoader.length).toBeGreaterThan(0);

    const seenFacade: string[] = [];
    const broken: PrimeFacade = {
      graphPreview: async () => { throw new Error('db closed'); },
      graphNodeGet: async () => { throw new Error('db closed'); },
      graphSearch: async () => { throw new Error('db closed'); },
      embeddingStateGet: async () => { throw new Error('db closed'); },
    };
    const client = new PrimeClient({ baseUrl: 'http://fake', fetchImpl: httpFetch(seenFacade), facadeLoader: async () => broken });
    expect((await client.graphPreviewPersons()).map((n) => n.name)).toEqual(['小鱼', '同事甲']);
    expect(await client.embeddingState()).toEqual({ source: 'off', remote: null });
    expect(await client.searchPersons()).toHaveLength(1);
    expect(seenFacade.length).toBeGreaterThan(0);
  });

  it('负记忆化：模块缺失只 import 一次；无导出 / 门面返回 undefined 不记忆、下次重试；其它 import 错误抛出', async () => {
    let missingImports = 0;
    const missingLoader = createPrimeFacadeLoader(async () => { missingImports += 1; throw moduleNotFound(); });
    expect(await missingLoader()).toBeUndefined();
    expect(await missingLoader()).toBeUndefined();
    expect(missingImports).toBe(1);

    let imports = 0;
    let readCalls = 0;
    const active: { current: PrimeFacade | undefined } = { current: undefined };
    const loader = createPrimeFacadeLoader(async () => {
      imports += 1;
      return { primeReadFacade: () => { readCalls += 1; return active.current; } };
    });
    expect(await loader()).toBeUndefined();
    const facade = spyFacade().facade;
    active.current = facade;
    expect(await loader()).toBe(facade);
    expect(imports).toBe(1);
    expect(readCalls).toBe(2);

    let noExportImports = 0;
    const noExportLoader = createPrimeFacadeLoader(async () => { noExportImports += 1; return {}; });
    expect(await noExportLoader()).toBeUndefined();
    expect(await noExportLoader()).toBeUndefined();
    expect(noExportImports).toBe(2);

    const otherError = createPrimeFacadeLoader(async () => { throw Object.assign(new Error('syntax boom'), { code: 'ERR_INVALID_MODULE' }); });
    await expect(otherError()).rejects.toThrow('syntax boom');
  });

  it('默认 loader 在未安装 dsh-prime-memory 的测试环境不崩，诚实回退 HTTP', async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => { fetchCalls += 1; return new Response('no', { status: 503 }); }) as unknown as typeof fetch;
    const client = new PrimeClient({ baseUrl: 'http://fake', fetchImpl });
    await expect(client.embeddingState()).rejects.toMatchObject({ kind: 'http', status: 503 });
    expect(fetchCalls).toBe(1);
  });

  it('错误分类：unreachable / http(status) / protocol；消息字面保持', async () => {
    const base = { baseUrl: 'http://fake', facadeLoader: async () => undefined };
    const unreachable = new PrimeClient({ ...base, fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch });
    await expect(unreachable.graphPreviewPersons()).rejects.toMatchObject({ message: 'prime-memory 不可达(graph-preview)', kind: 'unreachable' });
    const http500 = new PrimeClient({ ...base, fetchImpl: (async () => new Response('no', { status: 500 })) as unknown as typeof fetch });
    await expect(http500.graphPreviewPersons()).rejects.toMatchObject({ message: 'prime-memory HTTP 500(graph-preview)', kind: 'http', status: 500 });
    const badJson = new PrimeClient({ ...base, fetchImpl: (async () => new Response('not json', { status: 200 })) as unknown as typeof fetch });
    await expect(badJson.graphPreviewPersons()).rejects.toMatchObject({ message: 'prime-memory 响应非 JSON(graph-preview)', kind: 'protocol' });
    const badEnvelope = new PrimeClient({ ...base, fetchImpl: (async () => new Response(JSON.stringify({ ok: false }), { status: 200 })) as unknown as typeof fetch });
    await expect(badEnvelope.graphPreviewPersons()).rejects.toMatchObject({ message: 'prime-memory 包络异常(graph-preview)', kind: 'protocol' });
    const missingValue = new PrimeClient({ ...base, fetchImpl: (async () => new Response(JSON.stringify({ ok: true, value: null }), { status: 200 })) as unknown as typeof fetch });
    await expect(missingValue.graphPreviewPersons()).rejects.toMatchObject({ message: 'prime-memory 响应缺 value(graph-preview)', kind: 'protocol' });
    expect(new PrimeClientError('x', { kind: 'protocol' }).kind).toBe('protocol');
  });

  it('HTTP 401：client 分类 http/401；sync 日志含分流提示、保留旧段、reason=prime-absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spirit-prime-401-'));
    dirs.push(dir);
    const opened = openSpiritDb(dir);
    if (!opened.ok) throw new Error('库应打开');
    dbs.push(opened.db);
    const store = new OwnerProfileStore({ dataDir: dir, logger: noopLogger, db: opened.db });
    const oldMeta = { syncedAt: 111, sourceNodes: 1, degraded: false };
    store.setSync('旧档案内容', oldMeta);

    const fetchImpl = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    const client = new PrimeClient({ baseUrl: 'http://fake', fetchImpl, trustedHosts: () => [], facadeLoader: async () => undefined });
    await expect(client.graphPreviewPersons()).rejects.toMatchObject({ kind: 'http', status: 401, message: 'prime-memory HTTP 401(graph-preview)' });

    const infos: string[] = [];
    const svc = new OwnerSyncService({
      client, store, cfg: () => SPIRIT_DEFAULTS,
      logger: { info: (line) => infos.push(line), warn: (line) => infos.push(line) },
      now: () => 2_000_000,
    });
    const outcome = await svc.sync();
    expect(outcome).toEqual({ ok: true, updated: false, reason: 'prime-absent' });
    expect(store.get().syncText).toBe('旧档案内容');
    expect(store.get().syncMeta.sourceNodes).toBe(1);
    expect(infos.some((line) => line.includes('prime-memory HTTP 401(graph-preview)'))).toBe(true);
    expect(infos.some((line) => line.includes('宿主认证挡住 HTTP；升级 dsh-prime-memory 启用进程内门面'))).toBe(true);
    expect(await svc.probe()).toBe('absent');
  });
});
