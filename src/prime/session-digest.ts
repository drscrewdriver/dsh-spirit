/**
 * 会话级生涯流程档（v0.8.25）：**以会话为单位组织**，再对总结出的流程去重。
 *
 * 为什么要会话级：
 * - 上游 L1 是"记录流"，同一条进展会在一个会话里反复蒸馏出多行（同一件事写三五遍）；
 * - 一周档按时间窗压行时，这些重复会挤掉别的会话，看起来像"只做了一件事"。
 *
 * 两层去重（确定性，不调模型）：
 * 1. 会话内：归一化签名（去日期/时间戳/空白/标点）相同 ⇒ 只留第一行；
 * 2. 跨会话：同签名或前缀包含（长/短 ≥ 0.8）⇒ 并入首个会话的行，行尾标 `×N`（重复次数），
 *    并把重复来源记进 source_ids_json——流程只记一次，出处不丢。
 *
 * 归属边界不变：只收流程性（work_task / episodic）；知识性归上游 memory_search。
 */
import type { DatabaseSync } from 'node:sqlite';

import type { DistillDigestRow } from '../contract.js';
import { loadAliasIndex, matchEntitiesWithIndex } from './entity-align.js';
import { classifyL1Type, toSummaryText, type ProceduralLine, type ProceduralSummary } from './distill-summary.js';
import { iterSearchL1RecordsPages, searchL1Records, type L1RecordRow } from './l1-source.js';

/** 无会话归属的兜底桶（上游偶发缺 session_id）。 */
export const UNSESSIONED_KEY = 'l1-unsessioned';

export interface SessionDigestStats {
  /** 写入的会话档数。 */
  sessions: number;
  /** 参与总结的流程性记录数。 */
  records: number;
  /** 去重后保留的流程行数。 */
  unique: number;
  /** 被合并掉的重复行数（会话内 + 跨会话）。 */
  merged: number;
  available: boolean;
}

const NOISE_PATTERNS: RegExp[] = [
  /截至\s*[\dT:.\-Z/]+/giu,
  /时间\s*[:：]\s*[\dT:.\-Z/]+/giu,
];

/** L1 记录里的固定套词（不参与相似度，否则不同任务会被“任务/当前状态”拉高）。 */
const BOILERPLATE_PATTERNS: RegExp[] = [
  /任务\s*[:：]/gu,
  /当前状态\s*[:：]/gu,
  /下一步\s*[:：]/gu,
  /处置口径\s*[:：]/gu,
  /负责人\s*[:：]/gu,
  /截止\s*[:：]?/gu,
  /结论\s*[:：]/gu,
  /目标\s*[:：]/gu,
  /步骤\s*[:：]/gu,
  /依据\s*[:：]/gu,
  /适用范围\s*[:：]/gu,
  /此前/gu,
];

/** 流程行签名：NFKC + 去时间戳噪声 + 去 L1 套词 + 去空白/标点/符号（只用于判重，不用于展示）。 */
export function normalizeFlowText(text: string): string {
  let out = text.normalize('NFKC').toLowerCase();
  for (const pattern of NOISE_PATTERNS) out = out.replace(pattern, '');
  for (const pattern of BOILERPLATE_PATTERNS) out = out.replace(pattern, '');
  out = out.replace(/[\s\p{P}\p{S}]+/gu, '');
  return out.slice(0, 400);
}

/** 流程签名匹配器：bigram 集/分桶计数按签名缓存 + Jaccard 精确上界预筛（判定结果与旧版全等）。 */
class FlowMatcher {
  private readonly profiles = new Map<string, { set: Set<string>; buckets: Uint16Array }>();

  private profileOf(sig: string): { set: Set<string>; buckets: Uint16Array } {
    let profile = this.profiles.get(sig);
    if (profile === undefined) {
      const set = new Set<string>();
      for (let index = 0; index + 1 < sig.length; index += 1) set.add(sig.slice(index, index + 2));
      const buckets = new Uint16Array(16);
      for (const gram of set) buckets[(gram.charCodeAt(0) * 31 + gram.charCodeAt(1)) & 15]! += 1;
      profile = { set, buckets };
      this.profiles.set(sig, profile);
    }
    return profile;
  }

  /** 字符二元组 Jaccard（同一任务的两种措辞≈0.9，不同任务共享套话时通常＜0.7）。 */
  private similarity(a: string, b: string): number {
    if (a.length < 20 || b.length < 20) return 0;
    const minLen = Math.min(a.length, b.length);
    const maxLen = Math.max(a.length, b.length);
    // |bigrams| ≤ len-1 ⇒ Jaccard ≤ minLen-1 / maxLen-1；上界不到 0.85 直接判不相似。
    if ((minLen - 1) / (maxLen - 1) < 0.85) return 0;
    const profileA = this.profileOf(a);
    const profileB = this.profileOf(b);
    // 桶计数上界：shared ≤ Σ min(bucketA_i, bucketB_i)。上界都到不了 0.85 ⇒ 精确集合不必相交。
    let upperShared = 0;
    for (let index = 0; index < 16; index += 1) upperShared += Math.min(profileA.buckets[index]!, profileB.buckets[index]!);
    const total = profileA.set.size + profileB.set.size;
    if (upperShared / (total - upperShared) < 0.85) return 0;
    const setA = profileA.set.size <= profileB.set.size ? profileA.set : profileB.set;
    const setB = profileA.set.size <= profileB.set.size ? profileB.set : profileA.set;
    let shared = 0;
    for (const gram of setA) if (setB.has(gram)) shared += 1;
    const union = total - shared;
    return union === 0 ? 0 : shared / union;
  }

  /** 同一条流程：签名相等，或长短版本前缀包含（≥0.8），或去套话后相似度 ≥0.85。 */
  isSameFlow(a: string, b: string): boolean {
    if (a === b) return true;
    if (a === '' || b === '') return false;
    const long = a.length >= b.length ? a : b;
    const short = a.length >= b.length ? b : a;
    if (long.startsWith(short) && short.length / long.length >= 0.8) return true;
    return this.similarity(a, b) >= 0.85;
  }
}

interface OwnerLine {
  sig: string;
  date: string;
  type: string;
  text: string;
  sourceIds: string[];
  sessions: Set<string>;
  repeats: number;
}

/** 一条待写入的会话档计划行（纯内存结果，写入前不含 DB 副作用）。 */
export interface SessionDigestPlanRow {
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  count: number;
  summary: string;
  sourceIds: string[];
  entities: string[];
}

export interface SessionDigestPlan {
  rows: SessionDigestPlanRow[];
  stats: SessionDigestStats;
}

/** 读取参与会话档的流程性 L1 行（按上游 stamp 倒序，知识性剔除）。 */
export function loadSessionDigestRows(opts: { days?: number; limit?: number; dbPath?: string } = {}): L1RecordRow[] {
  const days = Number.isFinite(opts.days) ? Math.max(0, Math.floor(opts.days as number)) : 0;
  const limit = Math.max(1, Math.min(2000, Math.floor(Number.isFinite(opts.limit) ? (opts.limit as number) : 2000)));
  return searchL1Records({ days, limit, ...(opts.dbPath === undefined ? {} : { dbPath: opts.dbPath }) })
    .filter((row) => classifyL1Type(row.type) === 'procedural');
}

/**
 * 异步分片读参与会话档的流程性 L1 行（#4）：与 `loadSessionDigestRows` 同序同集，
 * 每页 ~pageSize 条——消费方在页间让出事件循环（readL1 曾是一次 144ms 的整块同步）。
 */
export async function* iterSessionDigestRowsPages(
  opts: { days?: number; limit?: number; dbPath?: string } = {},
  pageSize = 100,
): AsyncGenerator<L1RecordRow[], void, void> {
  const days = Number.isFinite(opts.days) ? Math.max(0, Math.floor(opts.days as number)) : 0;
  const limit = Math.max(1, Math.min(2000, Math.floor(Number.isFinite(opts.limit) ? (opts.limit as number) : 2000)));
  const size = Math.max(1, Math.floor(pageSize));
  for await (const rows of iterSearchL1RecordsPages(
    { days, limit, ...(opts.dbPath === undefined ? {} : { dbPath: opts.dbPath }) },
    size,
  )) {
    // 每个上游页产出一次（过滤后可空）：即使整页被过滤掉，消费方也有一次 checkpoint 让出的机会。
    yield rows.filter((row) => classifyL1Type(row.type) === 'procedural');
  }
}

/** 按会话首现顺序分桶（旧实现同口径：先会话内、再跨会话合并）。 */
export function groupSessionDigestRows(rows: readonly L1RecordRow[]): Map<string, L1RecordRow[]> {
  const bySession = new Map<string, L1RecordRow[]>();
  for (const row of rows) {
    const key = row.sessionId.trim() === '' ? UNSESSIONED_KEY : row.sessionId;
    const bucket = bySession.get(key);
    if (bucket === undefined) bySession.set(key, [row]);
    else bucket.push(row);
  }
  return bySession;
}

/**
 * 会话档增量规划器（#4）：`add()` 按传入顺序逐行判定（调用方按会话分桶后喂入），
 * `plan()` 只做实体匹配与行字段收口。等价加速：精确签名走 Map 快路径、bigram 按签名缓存、
 * Jaccard 上界预筛（minLen-1/maxLen-1 < 0.85 不可能达到阈值）。
 */
export class SessionDigestPlanner {
  private readonly owners: OwnerLine[] = [];
  private readonly ownersBySig = new Map<string, OwnerLine>();
  private readonly perSession = new Map<string, OwnerLine[]>();
  private readonly matcher = new FlowMatcher();
  private records = 0;

  /** 喂入一条流程性 L1 行（逐行同步，调用方负责在行与行之间让出）。 */
  add(row: L1RecordRow): void {
    this.records += 1;
    const session = row.sessionId.trim() === '' ? UNSESSIONED_KEY : row.sessionId;
    let lines = this.perSession.get(session);
    if (lines === undefined) {
      lines = [];
      this.perSession.set(session, lines);
    }
    const text = toSummaryText(row.content);
    const sig = normalizeFlowText(text);
    if (sig === '') return;
    const local = lines.find((line) => this.matcher.isSameFlow(line.sig, sig));
    if (local !== undefined) {
      local.repeats += 1;
      local.sourceIds.push(row.id);
      return;
    }
    const existing = this.ownersBySig.get(sig) ?? this.owners.find((owner) => this.matcher.isSameFlow(owner.sig, sig));
    if (existing !== undefined) {
      existing.repeats += 1;
      existing.sourceIds.push(row.id);
      existing.sessions.add(session);
      return;
    }
    const owner: OwnerLine = {
      sig,
      date: dateOf(row.tsMs),
      type: row.type,
      text,
      sourceIds: [row.id],
      sessions: new Set([session]),
      repeats: 1,
    };
    this.owners.push(owner);
    this.ownersBySig.set(sig, owner);
    lines.push(owner);
  }

  /** 收口为可一次同步写入的会话档行计划（含实体匹配）。 */
  plan(aliasIndex: readonly { alias: string; entityId: string }[], _now: number): SessionDigestPlan {
    const rows: SessionDigestPlanRow[] = [];
    for (const [session, lines] of this.perSession) {
      if (lines.length === 0) continue;
      const stampOf = (line: OwnerLine): number => {
        const parsed = Date.parse(`${line.date}T00:00:00Z`);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const stamps = lines.map(stampOf).filter((value) => value > 0);
      const start = stamps.length === 0 ? '' : new Date(Math.min(...stamps)).toISOString().slice(0, 10);
      const end = stamps.length === 0 ? '' : new Date(Math.max(...stamps)).toISOString().slice(0, 10);
      const text = summaryTextOf(lines);
      if (text === '') continue;
      const entities = matchEntitiesWithIndex(aliasIndex, lines.map((line) => `${line.type} ${line.text}`).join('\n'), 8);
      const sourceIds = [...new Set(lines.flatMap((line) => line.sourceIds))];
      rows.push({ periodKey: session, periodStart: start, periodEnd: end, count: lines.length, summary: text, sourceIds, entities });
    }
    return {
      rows,
      stats: {
        sessions: rows.length,
        records: this.records,
        unique: this.owners.length,
        merged: this.records - this.owners.length,
        available: this.records > 0,
      },
    };
  }
}

/** 一次性同步写入会话档计划（单事务；内部绝不 await）。 */
export function writeSessionDigestPlan(
  db: DatabaseSync | null | undefined,
  plan: SessionDigestPlan,
  now: number,
): SessionDigestStats {
  const empty: SessionDigestStats = { sessions: 0, records: 0, unique: 0, merged: 0, available: false };
  if (db === null || db === undefined) return empty;
  try {
    db.exec('BEGIN');
    db.prepare(`DELETE FROM distill_digest WHERE category = 'procedural' AND tier = 'session'`).run();
    const insert = db.prepare(
      `INSERT OR REPLACE INTO distill_digest
         (category, tier, period_key, window_days, generated_at, period_start, period_end, count, summary, source_ids_json, entities_json)
       VALUES ('procedural', 'session', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let sessions = 0;
    for (const row of plan.rows) {
      insert.run(
        row.periodKey,
        now,
        row.periodStart,
        row.periodEnd,
        row.count,
        row.summary,
        JSON.stringify(row.sourceIds),
        JSON.stringify(row.entities),
      );
      sessions += 1;
    }
    db.exec('COMMIT');
    return { ...plan.stats, sessions, available: plan.stats.records > 0 };
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败也只能返回空统计 */
    }
    return empty;
  }
}

function dateOf(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—';
  const date = new Date(tsMs);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function summaryTextOf(lines: OwnerLine[]): string {
  return lines
    .slice()
    .sort((left, right) => (left.date === right.date ? 0 : left.date < right.date ? 1 : -1))
    .map((line) => `${line.date} · ${line.type} · ${line.text}${line.repeats > 1 ? ` ×${line.repeats}` : ''}`)
    .join('\n');
}

/**
 * 重建会话档：先清空 `tier='session'` 再按当前 L1 全量写回（幂等，跨会话合并需要重算归属）。
 *
 * @param opts.days - 参与范围（默认 0 = 全史）
 * @param opts.limit - 读取上限（默认 2000，封顶 2000）
 */
export function buildSessionDigests(
  db: DatabaseSync | null | undefined,
  opts: { days?: number; limit?: number; dbPath?: string; now?: number } = {},
): SessionDigestStats {
  const empty: SessionDigestStats = { sessions: 0, records: 0, unique: 0, merged: 0, available: false };
  if (db === null || db === undefined) return empty;
  const now = opts.now ?? Date.now();
  const rows = loadSessionDigestRows({ days: opts.days ?? 0, limit: opts.limit ?? 2000, ...(opts.dbPath === undefined ? {} : { dbPath: opts.dbPath }) });
  if (rows.length === 0) {
    try {
      db.prepare(`DELETE FROM distill_digest WHERE category = 'procedural' AND tier = 'session'`).run();
    } catch {
      /* 表不在：保持空 */
    }
    return empty;
  }

  const planner = new SessionDigestPlanner();
  for (const bucket of groupSessionDigestRows(rows).values()) {
    for (const row of bucket) planner.add(row);
  }
  const aliasIndex = loadAliasIndex(db);
  return writeSessionDigestPlan(db, planner.plan(aliasIndex, now), now);
}

/** 窗口内会话档原行（未拆行，供分片汇总器逐行喂入）。 */
export interface SessionSummarySourceRow { session: string; summary: string }

/** 读出窗口内 session 档原行（同步 SQL；只做一次快速查询，不在此做 O(n²) 去重）。 */
export function loadSessionSummaryRows(
  db: DatabaseSync | null | undefined,
  opts: { days?: number; now?: number } = {},
): { days: number; rows: SessionSummarySourceRow[] } {
  const days = Number.isFinite(opts.days) ? Math.max(1, Math.floor(opts.days as number)) : 7;
  const now = opts.now ?? Date.now();
  if (db === null || db === undefined) return { days, rows: [] };
  const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const rows: Array<Record<string, unknown>> = (() => {
    try {
      return db
        .prepare(
          `SELECT period_key, period_end, summary FROM distill_digest
           WHERE category = 'procedural' AND tier = 'session' AND period_end >= ?
           ORDER BY period_end DESC`,
        )
        .all(since) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  })();
  return { days, rows: rows.map((row) => ({ session: String(row['period_key'] ?? ''), summary: String(row['summary'] ?? '') })) };
}

/** 会话档 → week/month 输入的增量去重器（按行喂入；与旧同步实现同口径）。 */
export class SessionSummaryPlanner {
  readonly days: number;
  private readonly cap: number;
  private readonly matcher = new FlowMatcher();
  private readonly sigs: string[] = [];
  private readonly lines: ProceduralLine[] = [];

  constructor(opts: { days?: number; perBucket?: number } = {}) {
    this.days = Number.isFinite(opts.days) ? Math.max(1, Math.floor(opts.days as number)) : 7;
    this.cap = Math.max(1, Math.min(20, Math.floor(Number.isFinite(opts.perBucket) ? (opts.perBucket as number) : 8)));
  }

  addRawLine(session: string, raw: string): void {
    const match = /^(\d{4}-\d{2}-\d{2}) · ([^·]+) · (.*)$/u.exec(raw.trim());
    if (match === null) return;
    const text = (match[3] ?? '').trim();
    const sig = normalizeFlowText(text);
    if (sig === '' || this.sigs.some((known) => this.matcher.isSameFlow(known, sig))) return;
    this.sigs.push(sig);
    this.lines.push({ date: match[1] ?? '—', type: (match[2] ?? '').trim(), text, sourceId: session });
  }

  finish(sourceRowCount: number): ProceduralSummary {
    const lines = this.lines.slice().sort((left, right) => (left.date === right.date ? 0 : left.date < right.date ? 1 : -1));
    return { count: lines.length, lines: lines.slice(0, this.cap), knowledgeCount: 0, days: this.days, available: sourceRowCount > 0 };
  }
}

/** 会话档行 → 窗口内按会话去重后的流程行（week/month 的输入；同步包装）。 */
export function summarizeSessionDigests(
  db: DatabaseSync | null | undefined,
  opts: { days?: number; perBucket?: number; now?: number } = {},
): ProceduralSummary {
  const source = loadSessionSummaryRows(db, opts);
  const planner = new SessionSummaryPlanner({ days: source.days, ...(opts.perBucket === undefined ? {} : { perBucket: opts.perBucket }) });
  for (const row of source.rows) {
    for (const raw of row.summary.split('\n')) planner.addRawLine(row.session, raw);
  }
  return planner.finish(source.rows.length);
}

/** 读会话档（按会话末条日期倒序）。 */
export function readSessionDigests(db: DatabaseSync | null | undefined, limit = 10): DistillDigestRow[] {
  if (db === null || db === undefined) return [];
  const cap = Math.max(0, Math.min(50, Math.floor(limit)));
  if (cap === 0) return [];
  try {
    const rows = db
      .prepare(
        `SELECT category, tier, period_key, window_days, generated_at, period_start, period_end, count, summary, entities_json
         FROM distill_digest WHERE category = 'procedural' AND tier = 'session'
         ORDER BY period_end DESC, generated_at DESC LIMIT ?`,
      )
      .all(cap) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      let entities: string[] = [];
      try {
        const parsed: unknown = JSON.parse(String(row['entities_json'] ?? '[]'));
        if (Array.isArray(parsed)) entities = parsed.map((item) => String(item));
      } catch {
        /* 坏 JSON ⇒ 无实体 */
      }
      return {
        category: 'procedural' as const,
        tier: 'session' as const,
        periodKey: String(row['period_key'] ?? ''),
        windowDays: Number(row['window_days'] ?? 0),
        generatedAt: Number(row['generated_at'] ?? 0),
        periodStart: String(row['period_start'] ?? ''),
        count: Number(row['count'] ?? 0),
        summary: String(row['summary'] ?? ''),
        entities,
      };
    });
  } catch {
    return [];
  }
}
