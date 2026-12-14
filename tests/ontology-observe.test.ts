/**
 * 本体反馈捕获接线面（Phase B / TB.2）：src/hooks/ontology-observe.ts。
 *
 * 正反成对：关时零落库、非用户来源/自家卡不落评价、缺工作区被写侧闸拒（不猜身份）、
 * 含密原句只存档位不存原句、turn/end 且有活动才入抽取队列、queue-full 不告警、异常不抛穿。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { SPIRIT_DEFAULTS, type SpiritConfig } from '../src/contract.js';
import { openSpiritDb } from '../src/db/open.js';
import { registerOntologyObserve, type OntologyObserveDeps } from '../src/hooks/ontology-observe.js';
import type { OntologyExtractor, OntoEnqueueResult } from '../src/ontology/extractor.js';
import { OntologyWatcher, type OntologySignals } from '../src/ontology/watcher.js';
import { OntologyStore } from '../src/store/ontology.js';
import { TxnStore } from '../src/store/transaction.js';

type Handler = (a: unknown, b?: unknown) => void;

const logger = { warn: (_m: string) => undefined, info: (_m: string) => undefined };
const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      /* 已关 */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface HarnessOpts {
  enabled?: boolean;
  result?: OntoEnqueueResult;
  resolveWorkspace?: (sessionId: string, candidate: string) => string;
}

interface Harness {
  db: DatabaseSync;
  handlers: Record<string, Handler>;
  enqueued: OntologySignals[];
  warns: string[];
}

function harness(opts: HarnessOpts = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-onto-observe-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  const cfg: SpiritConfig = structuredClone(SPIRIT_DEFAULTS);
  cfg.ontology.enabled = opts.enabled ?? true;
  const store = new OntologyStore({ db: () => opened.db, logger });
  const txnStore = new TxnStore({ db: () => opened.db, logger });
  const watcher = new OntologyWatcher();
  const enqueued: OntologySignals[] = [];
  const extractor = {
    enqueue: (signals: OntologySignals): OntoEnqueueResult => {
      enqueued.push(signals);
      return opts.result ?? { accepted: true, key: signals.key, scheduled: false };
    },
  } as unknown as OntologyExtractor;
  const warns: string[] = [];
  const handlers: Record<string, Handler> = {};
  const ctx = {
    on: (name: string, handler: Handler): void => {
      handlers[name] = handler;
    },
  } as unknown as Parameters<typeof registerOntologyObserve>[0];
  const deps: OntologyObserveDeps = {
    store,
    txnStore,
    watcher,
    extractor,
    cfg: () => cfg,
    logger: { warn: (message: string): void => { warns.push(message); } },
    now: () => 1_000,
    ...(opts.resolveWorkspace === undefined ? {} : { resolveWorkspace: opts.resolveWorkspace }),
  };
  registerOntologyObserve(ctx, deps);
  return { db: opened.db, handlers, enqueued, warns };
}

const SESSION = { id: 's1' };

function userEvent(text: string, sourceKind = 'user', extra: Record<string, unknown> = {}): unknown {
  return { type: 'user/message', data: { ...extra, source: { kind: sourceKind }, content: [{ type: 'text', text }] } };
}

function feed(h: Harness, event: unknown, session: unknown = SESSION): void {
  h.handlers['session/event']?.(session, event);
}

function evalRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db
    .prepare('SELECT kind, user_line, anchor_mode, source_trust, workspace_id FROM evaluation ORDER BY created_at, id')
    .all() as unknown as Array<Record<string, unknown>>;
}

describe('关时零落库', () => {
  it('cfg.ontology.enabled=false ⇒ 一条 evaluation 都不落', () => {
    const h = harness({ enabled: false });
    feed(h, userEvent('这个做得不错'));
    expect(evalRows(h.db)).toEqual([]);
    expect(h.warns).toEqual([]);
  });
});

describe('反馈落库', () => {
  it('用户正向评价 ⇒ 一行 positive，锚定 unresolved，user_line 存原句', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, userEvent('这个做得不错'));
    const rows = evalRows(h.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'positive',
      anchor_mode: 'unresolved',
      source_trust: 'user_explicit',
      user_line: '这个做得不错',
      workspace_id: 'w1',
    });
  });

  it('指示档同样落库（kind 由词表决定，不由调用方猜）', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, userEvent('记住以后都用 pnpm'));
    expect(evalRows(h.db)[0]?.['kind']).toBe('directive');
  });

  it('事件自带 workspace_id 时原样采用（修复链缺省时的老装配路径）', () => {
    const h = harness();
    feed(h, userEvent('这个做得不错', 'user', { workspace_id: 'w9' }));
    expect(evalRows(h.db)[0]?.['workspace_id']).toBe('w9');
  });

  it('缺工作区且无修复链 ⇒ 被写侧闸拒，只记一条日志（不猜身份）', () => {
    const h = harness();
    feed(h, userEvent('这个做得不错'));
    expect(evalRows(h.db)).toEqual([]);
    expect(h.warns).toHaveLength(1);
    expect(h.warns[0]).toContain('评价未落库');
  });
});

describe('防回声与来源过滤', () => {
  it('非用户来源（别的插件注入行）不落评价', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, userEvent('这个做得不错', 'plugin:spirit'));
    expect(evalRows(h.db)).toEqual([]);
  });

  it('自家卡文本（签名命中）不落评价（跨轮自喂的闭环）', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, userEvent('（角色体验快照 · 取代先前快照）\n状态：做得不错'));
    expect(evalRows(h.db)).toEqual([]);
  });
});

describe('原句脱敏', () => {
  it('含密原句只存档位与锚，不存原句', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, userEvent('这个做得不错 sk-abcdefghijklmnop1234'));
    const rows = evalRows(h.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['user_line']).toBeNull();
  });
});

describe('turn/end 才入抽取队列', () => {
  it('有活动 ⇒ 入队一次，信号身份来自事件流', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, { type: 'turn/start', data: { turn: 1 } });
    feed(h, userEvent('随口说点别的'));
    feed(h, { type: 'turn/end', data: { turn: 1 } });
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({ sessionId: 's1', turnSeq: 1, userText: '随口说点别的' });
    expect(h.warns).toEqual([]);
  });

  it('没有活动 ⇒ 不入队（空轮不跑抽取）', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    feed(h, { type: 'turn/end', data: { turn: 1 } });
    expect(h.enqueued).toEqual([]);
  });

  it('闸拒记日志；queue-full 不吵', () => {
    const rejected = harness({ resolveWorkspace: () => 'w1', result: { accepted: false, reason: 'backoff' } });
    feed(rejected, { type: 'turn/start', data: { turn: 1 } });
    feed(rejected, userEvent('随口说点别的'));
    feed(rejected, { type: 'turn/end', data: { turn: 1 } });
    expect(rejected.warns).toHaveLength(1);
    expect(rejected.warns[0]).toContain('backoff');

    const full = harness({ resolveWorkspace: () => 'w1', result: { accepted: false, reason: 'queue-full' } });
    feed(full, { type: 'turn/start', data: { turn: 1 } });
    feed(full, userEvent('随口说点别的'));
    feed(full, { type: 'turn/end', data: { turn: 1 } });
    expect(full.warns).toEqual([]);
  });
});

describe('异常不抛穿事件路径', () => {
  it('形状不对（null 会话 / null 事件）⇒ 忽略，不抛', () => {
    const h = harness({ resolveWorkspace: () => 'w1' });
    expect(() => feed(h, null, null)).not.toThrow();
    expect(() => h.handlers['session/event']?.(null, { type: 'user/message' })).not.toThrow();
    expect(evalRows(h.db)).toEqual([]);
  });
});
