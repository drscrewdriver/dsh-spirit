/**
 * 事务轨接线面（T3.4）：src/hooks/txn-observe.ts。
 *
 * 正反成对：关时连采集都不做（observe 都不调）、身份拿不到就跳过、turn/end 且有活动才入队、
 * 闸拒只记一条日志（queue-full 不吵）、agent/disposed 释放会话键、异常不抛穿事件路径。
 */
import { describe, expect, it } from 'vitest';

import { SPIRIT_DEFAULTS, type SpiritConfig } from '../src/contract.js';
import { registerTxnObserve, type TxnObserveDeps } from '../src/hooks/txn-observe.js';
import type { TxnCollector, TxnEnqueueResult } from '../src/transaction/collector.js';
import type { TransactionWatcher, TxnSignals } from '../src/transaction/watcher.js';

type Handler = (a: unknown, b?: unknown) => void;

interface Spies {
  observed: Array<{ sessionId: string; workspaceId: string; type: string; now: number }>;
  enqueued: TxnSignals[];
  warns: string[];
  released: string[];
}

const SIGNALS: TxnSignals = {
  key: 's1/1',
  sessionId: 's1',
  workspaceId: 'w1',
  turnSeq: 1,
  tsMs: 1_000,
  todoTitles: ['补测试'],
  toolNames: ['read'],
  pathBases: ['spec.md'],
  urlHosts: [],
};

interface HarnessOpts {
  enabled?: boolean;
  activity?: boolean;
  signals?: TxnSignals | null;
  result?: TxnEnqueueResult;
  throwObserve?: boolean;
}

function harness(opts: HarnessOpts = {}): { spies: Spies; handlers: Record<string, Handler> } {
  const spies: Spies = { observed: [], enqueued: [], warns: [], released: [] };
  const cfg: SpiritConfig = structuredClone(SPIRIT_DEFAULTS);
  cfg.txn.enabled = opts.enabled ?? true;
  const watcher = {
    observe: (sessionId: string, workspaceId: string, event: { type: string }, now: number): void => {
      if (opts.throwObserve === true) throw new Error('watcher 抽风');
      spies.observed.push({ sessionId, workspaceId, type: event.type, now });
    },
    hasActivity: (): boolean => opts.activity ?? true,
    takeSignals: (): TxnSignals | null => (opts.signals === undefined ? SIGNALS : opts.signals),
    release: (sessionId: string): void => {
      spies.released.push(sessionId);
    },
  } as unknown as TransactionWatcher;
  const collector = {
    enqueue: (signals: TxnSignals): TxnEnqueueResult => {
      spies.enqueued.push(signals);
      return opts.result ?? { accepted: true, key: signals.key, scheduled: false };
    },
  } as unknown as TxnCollector;
  const handlers: Record<string, Handler> = {};
  const ctx = {
    on: (name: string, handler: Handler): void => {
      handlers[name] = handler;
    },
  } as unknown as Parameters<typeof registerTxnObserve>[0];
  const deps: TxnObserveDeps = {
    watcher,
    collector,
    cfg: () => cfg,
    logger: { warn: (message: string): void => { spies.warns.push(message); } },
    now: () => 4_242,
  };
  registerTxnObserve(ctx, deps);
  return { spies, handlers };
}

const SESSION = { id: 's1' };

describe('关时零副作用', () => {
  it('cfg.txn.enabled=false ⇒ 连采集都不做（一条信号都不攒）', () => {
    const { spies, handlers } = harness({ enabled: false });
    handlers['session/event']?.(SESSION, { type: 'tool/call', data: { name: 'read' } });
    handlers['session/event']?.(SESSION, { type: 'turn/end', data: { turn: 1 } });
    expect(spies.observed).toEqual([]);
    expect(spies.enqueued).toEqual([]);
  });
});

describe('事件采集', () => {
  it('喂 watcher 的是会话 id / 工作区 / 事件类型 / 注入时钟', () => {
    const { spies, handlers } = harness();
    handlers['session/event']?.(SESSION, { type: 'tool/call', data: { name: 'read', workspace_id: 'w1' } });
    expect(spies.observed).toEqual([{ sessionId: 's1', workspaceId: 'w1', type: 'tool/call', now: 4_242 }]);
  });

  it('拿不到身份（会话 id / 事件类型为空）⇒ 什么都不做', () => {
    const { spies, handlers } = harness();
    handlers['session/event']?.({}, { type: 'tool/call', data: {} });
    handlers['session/event']?.(SESSION, { type: '', data: {} });
    handlers['session/event']?.(null, null);
    expect(spies.observed).toEqual([]);
  });
});

describe('turn/end 入队', () => {
  it('有活动 + 有信号 ⇒ 入队一次', () => {
    const { spies, handlers } = harness();
    handlers['session/event']?.(SESSION, { type: 'turn/end', data: { turn: 1 } });
    expect(spies.enqueued).toEqual([SIGNALS]);
    expect(spies.warns).toEqual([]);
  });

  it('空轮（takeSignals 返回 null）⇒ 不入队（宁缺毋造）', () => {
    const { spies, handlers } = harness({ signals: null });
    handlers['session/event']?.(SESSION, { type: 'turn/end', data: { turn: 1 } });
    expect(spies.enqueued).toEqual([]);
  });

  it('闸拒记日志；queue-full 不吵', () => {
    const rejected = harness({ result: { accepted: false, reason: 'running' } });
    rejected.handlers['session/event']?.(SESSION, { type: 'turn/end', data: { turn: 1 } });
    expect(rejected.spies.warns).toHaveLength(1);
    expect(rejected.spies.warns[0]).toContain('running');

    const full = harness({ result: { accepted: false, reason: 'queue-full' } });
    full.handlers['session/event']?.(SESSION, { type: 'turn/end', data: { turn: 1 } });
    expect(full.spies.enqueued).toHaveLength(1);
    expect(full.spies.warns).toEqual([]);
  });
});

describe('agent/disposed 释放会话键', () => {
  it('用会话 id 键释放（watcher 按 sessionId 键，不是 agentId）', () => {
    const { spies, handlers } = harness();
    handlers['agent/disposed']?.({ agent: { id: 'a1', session: { id: 's1' } } });
    expect(spies.released).toEqual(['s1']);
  });

  it('会话拿不到时退 agentId（形状不对也不抛）', () => {
    const { spies, handlers } = harness();
    handlers['agent/disposed']?.({ agent: { id: 'a1' } });
    expect(spies.released).toEqual(['a1']);
    expect(() => handlers['agent/disposed']?.(null)).not.toThrow();
  });

  it('关时不释放（关时零副作用同样覆盖销毁路径）', () => {
    const { spies, handlers } = harness({ enabled: false });
    handlers['agent/disposed']?.({ agent: { session: { id: 's1' } } });
    expect(spies.released).toEqual([]);
  });
});

describe('异常不抛穿事件路径', () => {
  it('watcher 抛错 ⇒ 只记一条警告，事件路径继续', () => {
    const { spies, handlers } = harness({ throwObserve: true });
    expect(() => handlers['session/event']?.(SESSION, { type: 'tool/call', data: {} })).not.toThrow();
    expect(spies.warns).toHaveLength(1);
    expect(spies.warns[0]).toContain('事件采集异常');
  });
});
