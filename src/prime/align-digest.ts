/**
 * 生涯流程档异步编排（#4）：把原先 25s 后/日更时同步跑完的 alignAndDigest 拆成可让出分片。
 *
 * 纪律：
 * 1. 只在纯内存 plan / 行循环之间 await；SQLite 写入一律一次性同步事务，事务内无 await。
 * 2. 同一时刻只跑一轮；运行中再触发只记一次 rerun，结束后合并重跑。
 * 3. dispose() 立即断开后续分片并清掉 rerun；错误内部 catch + warn，不外抛 unhandled rejection。
 * 4. 四个阶段顺序与输出字段保持 0.13.136 口径：会话档 → week/month/里程碑 → 别名 → 实体链接/知识引用。
 */
import type { DatabaseSync } from 'node:sqlite';

import type { SpiritDistillRunResult } from '../contract.js';
import { buildEntityAliases, buildEntityLinksSliced, linkKnowledgeRecordsSliced, loadAliasIndex } from './entity-align.js';
import { applyDigestPlan, planDigestsFromSummariesSliced } from './distill-digest.js';
import type { ProceduralSummary } from './distill-summary.js';
import { iterL1EntitiesPages, iterSearchL1RecordsPages, type L1EntityRow, type L1RecordRow } from './l1-source.js';
import {
  groupSessionDigestRows,
  iterSessionDigestRowsPages,
  loadSessionSummaryRows,
  SessionDigestPlanner,
  SessionSummaryPlanner,
  writeSessionDigestPlan,
} from './session-digest.js';

/** #4 分片二期：读路径每页行数（页间让出；太小则多一次 iterate 往返，太大则单页超预算）。 */
const PAGE_SIZE = 100;

export type AlignDigestRunReason = 'startup' | 'daily' | 'post-ruminate' | 'backfill' | 'manual';

export interface AlignDigestLogger {
  info(message: string): void;
  warn(message: string): void;
  debug?(message: string): void;
}

export interface AlignDigestRunnerDeps {
  db: DatabaseSync | null | undefined;
  dbPath?: string;
  now?: () => number;
  logger: AlignDigestLogger;
  /** 连续同步切片预算（毫秒，缺省 12）。 */
  budgetMs?: number;
  /** 让出到下一轮事件循环（缺省 setImmediate；测试可注入 spy）。 */
  yieldNow?: () => Promise<void>;
}

export interface AlignDigestRunner {
  run(reason: AlignDigestRunReason): Promise<SpiritDistillRunResult | undefined>;
  dispose(): void;
  readonly running: boolean;
}

interface Slicer {
  /** 距上次让出达到预算才真正 await。 */
  checkpoint(): Promise<void>;
  /** 阶段边界无条件让出。 */
  boundary(): Promise<void>;
}

function defaultYieldNow(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function createSlicer(budgetMs: number, yieldNow: () => Promise<void>): Slicer {
  let last = performance.now();
  const pause = async (): Promise<void> => {
    await yieldNow();
    last = performance.now();
  };
  return {
    checkpoint: async (): Promise<void> => {
      if (performance.now() - last >= budgetMs) await pause();
    },
    boundary: pause,
  };
}

/** 同口径全零结果（库不可用时的降级面）。 */
function zeroResult(): SpiritDistillRunResult {
  return { week: 0, month: 0, milestones: 0, weekCount: 0, knowledgeCount: 0, entities: 0, links: 0, sessions: 0, merged: 0 };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAlignDigestRunner(deps: AlignDigestRunnerDeps): AlignDigestRunner {
  const logger = deps.logger;
  const budgetMs = Number.isFinite(deps.budgetMs) && (deps.budgetMs as number) > 0 ? (deps.budgetMs as number) : 12;
  const yieldNow = deps.yieldNow ?? defaultYieldNow;
  let disposed = false;
  let active = false;
  let runningPromise: Promise<SpiritDistillRunResult | undefined> | null = null;
  let rerunReason: AlignDigestRunReason | null = null;

  const failureMessage = (reason: AlignDigestRunReason): string => {
    if (reason === 'startup') return '生涯流程预总结失败（已忽略）';
    if (reason === 'daily') return '生涯流程档日更失败（已忽略）';
    return '生涯流程档计算失败（已忽略）';
  };

  const runOnce = async (reason: AlignDigestRunReason): Promise<SpiritDistillRunResult | undefined> => {
    const db = deps.db;
    if (db === null || db === undefined) {
      await yieldNow();
      return disposed ? undefined : zeroResult();
    }
    const now = deps.now?.() ?? Date.now();
    const dbPath = deps.dbPath;
    const slicer = createSlicer(budgetMs, yieldNow);
    const lp = dbPath === undefined ? {} : { dbPath };
    const timings: Record<string, number> = {};
    // #4 分片二期：timings 记录「一段同步工作」的墙钟时长（段起点 = 上次 record 之后或上次 await 返回之后），
    // 每次 record 关闭当前段并取最大值；等待事件循环的时间不计入（否则并行测试负载下会虚高）。
    let sliceAt = performance.now();
    const record = (name: string): void => {
      const now = performance.now();
      timings[name] = Math.max(timings[name] ?? 0, now - sliceAt);
      sliceAt = now;
    };
    /** 传给分片函数的 checkpoint：先记下刚结束的一段工作，再让出；等待不计入下一段。 */
    const sliceCheckpoint = (name: string): (() => Promise<void>) => async (): Promise<void> => {
      record(name);
      await slicer.checkpoint();
      sliceAt = performance.now();
      sliceAt = performance.now();
    };

    // 1) 会话档：分页读行（页间让出）→ 分桶逐行 planner（行间按预算让出）→ 实体匹配 plan → 同步写事务
    const rows: L1RecordRow[] = [];
    for await (const page of iterSessionDigestRowsPages({ days: 0, limit: 2000, ...lp }, PAGE_SIZE)) {
      rows.push(...page);
      record('readL1');
      if (disposed) return undefined;
      await slicer.checkpoint();
      sliceAt = performance.now();
    }
    record('readL1');
    if (disposed) return undefined;
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    // 空语料也必须执行一次写入计划（清空旧会话档），与旧实现同口径。
    const planner = new SessionDigestPlanner();
    for (const bucket of groupSessionDigestRows(rows).values()) {
      for (const row of bucket) {
        if (disposed) return undefined;
        planner.add(row);
        record('planRow');
        await slicer.checkpoint();
        sliceAt = performance.now();
        if (disposed) return undefined;
      }
    }
    const aliasIndex = loadAliasIndex(db);
    record('aliasIndex');
    if (disposed) return undefined;
    const sessionPlan = planner.plan(aliasIndex, now);
    record('sessionPlan');
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const session = rows.length === 0
      ? { sessions: 0, records: 0, unique: 0, merged: 0, available: false }
      : writeSessionDigestPlan(db, sessionPlan, now);
    if (rows.length === 0) {
      writeSessionDigestPlan(db, sessionPlan, now);
    }
    record('sessionWrite');
    await slicer.checkpoint();
    sliceAt = performance.now();
    if (disposed) return undefined;

    // 2) week / month：逐行喂入分片汇总器（去重判定按行同步、行间按预算让出），再做里程碑纯计划
    const summarizeSliced = async (days: number, perBucket: number): Promise<ProceduralSummary | undefined> => {
      const source = loadSessionSummaryRows(db, { days, now });
      record('summaryRead');
      const summaryPlanner = new SessionSummaryPlanner({ days, perBucket });
      for (const row of source.rows) {
        for (const raw of row.summary.split('\n')) {
          if (disposed) return undefined;
          summaryPlanner.addRawLine(row.session, raw);
          record('summaryLine');
          await slicer.checkpoint();
          sliceAt = performance.now();
        }
      }
      if (disposed) return undefined;
      const summary = summaryPlanner.finish(source.rows.length);
      record('summaryFinish');
      return summary;
    };
    const weekSummary = await summarizeSliced(7, 8);
    if (weekSummary === undefined) return undefined;
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const monthSummary = await summarizeSliced(30, 12);
    if (monthSummary === undefined) return undefined;
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const distillPlan = await planDigestsFromSummariesSliced(db, weekSummary, monthSummary, { now, ...lp }, sliceCheckpoint('distillPlan'), PAGE_SIZE);
    record('distillPlan');
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const build = applyDigestPlan(db, distillPlan);
    record('distillApply');
    await slicer.checkpoint();
    sliceAt = performance.now();
    if (disposed) return undefined;

    // 3) 实体别名
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const aliases = buildEntityAliases(db);
    record('aliases');
    await slicer.checkpoint();
    sliceAt = performance.now();
    if (disposed) return undefined;

    // 4) 实体链接与知识引用
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const upstreamEntities: L1EntityRow[] = [];
    for await (const page of iterL1EntitiesPages(dbPath, PAGE_SIZE)) {
      upstreamEntities.push(...page);
      record('loadL1Entities');
      if (disposed) return undefined;
      await slicer.checkpoint();
      sliceAt = performance.now();
    }
    record('loadL1Entities');
    if (disposed) return undefined;
    const align = await buildEntityLinksSliced(db, upstreamEntities, now, sliceCheckpoint('entityLinks'));
    record('entityLinks');
    await slicer.boundary();
    sliceAt = performance.now();
    if (disposed) return undefined;
    const knowledgeRows: L1RecordRow[] = [];
    for await (const page of iterSearchL1RecordsPages({ days: 30, limit: 200, ...lp }, PAGE_SIZE)) {
      knowledgeRows.push(...page);
      record('knowledgeRead');
      if (disposed) return undefined;
      await slicer.checkpoint();
      sliceAt = performance.now();
    }
    record('knowledgeRead');
    if (disposed) return undefined;
    const refs = await linkKnowledgeRecordsSliced(db, knowledgeRows, sliceCheckpoint('knowledgeLinks'));
    record('knowledgeLinks');
    await slicer.checkpoint();
    sliceAt = performance.now();
    if (disposed) return undefined;

    const result: SpiritDistillRunResult = {
      week: build.week === undefined ? 0 : 1,
      month: build.month === undefined ? 0 : 1,
      milestones: build.milestones,
      weekCount: build.weekCount,
      knowledgeCount: build.knowledgeCount,
      entities: aliases,
      links: align.links + refs,
      sessions: session.sessions,
      merged: session.merged,
    };
    if (reason === 'startup' && (result.weekCount > 0 || result.milestones > 0)) {
      logger.info(`生涯流程档：会话 ${result.sessions}（合并重复 ${result.merged}）· week ${result.weekCount} 条 · 里程碑新增 ${result.milestones} · 知识性 ${result.knowledgeCount} 条归上游 · 对齐 alias ${result.entities}/link ${result.links}`);
    } else if (reason === 'daily' && result.weekCount > 0) {
      logger.info(`生涯流程档（日更）：week ${result.weekCount} · 里程碑新增 ${result.milestones}`);
    }
    logger.debug?.(`[spirit] align-digest reason=${reason} ${Object.entries(timings).map(([name, ms]) => `${name}=${Math.round(ms * 10) / 10}ms`).join(' ')}`);
    return result;
  };

  const perform = async (reason: AlignDigestRunReason): Promise<SpiritDistillRunResult | undefined> => {
    try {
      return await runOnce(reason);
    } catch (err) {
      logger.warn(`${failureMessage(reason)}：${messageOf(err)}`);
      return undefined;
    }
  };

  return {
    get running(): boolean {
      return active;
    },
    run(reason: AlignDigestRunReason): Promise<SpiritDistillRunResult | undefined> {
      if (disposed) return Promise.resolve(undefined);
      if (runningPromise !== null) {
        rerunReason = reason;
        return runningPromise;
      }
      const loop = (async (): Promise<SpiritDistillRunResult | undefined> => {
        active = true;
        let next: AlignDigestRunReason | null = reason;
        let result: SpiritDistillRunResult | undefined;
        try {
          while (next !== null && !disposed) {
            const current = next;
            next = null;
            result = await perform(current);
            if (disposed) break;
            next = rerunReason;
            rerunReason = null;
          }
        } finally {
          active = false;
          runningPromise = null;
        }
        return result;
      })();
      runningPromise = loop;
      // 双保险：即使 finally 内意外抛错也不产生 unhandled rejection。perform 已内部 catch。
      loop.catch((err: unknown) => { logger.warn(`${failureMessage(reason)}：${messageOf(err)}`); });
      return loop;
    },
    dispose(): void {
      disposed = true;
      rerunReason = null;
    },
  };
}
