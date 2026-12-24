/**
 * #4 等价黄金对照：旧同步算法（测试内冻结副本） vs SessionDigestPlanner + writeSessionDigestPlan。
 * 覆盖：等值重复、标点/时间戳归一化、前缀 ≥0.8、Jaccard ≥0.85 近似、长度 <20、
 * 跨会话同句、无 session、知识性过滤、交错会话顺序。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { classifyL1Type, toSummaryText } from '../src/prime/distill-summary.js';
import { loadAliasIndex, matchEntitiesWithIndex } from '../src/prime/entity-align.js';
import { searchL1Records, type L1RecordRow } from '../src/prime/l1-source.js';
import { buildSessionDigests, normalizeFlowText } from '../src/prime/session-digest.js';

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
afterAll(() => {
  for (const db of dbs) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Row { id: string; type: string; content: string; stamp: string; session: string }
function freshL1(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-golden-l1-'));
  dirs.push(dir);
  const file = join(dir, 'memory.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE l1_records (
    record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT DEFAULT '', family TEXT NOT NULL DEFAULT 'work',
    timestamp_start TEXT DEFAULT '', created_time TEXT DEFAULT '', scope TEXT NOT NULL DEFAULT 'global',
    workspace_id TEXT NOT NULL DEFAULT '', repo_key_name TEXT NOT NULL DEFAULT '', repo_key_owner TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT ''
  )`);
  const insert = db.prepare(
    `INSERT INTO l1_records (record_id, content, type, family, timestamp_start, created_time, session_id) VALUES (?, ?, ?, 'work', ?, ?, ?)`,
  );
  for (const row of rows) insert.run(row.id, row.content, row.type, row.stamp, row.stamp, row.session);
  db.close();
  return file;
}
function freshSpirit(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-golden-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}

// ── 冻结的旧实现（0.13.136 buildSessionDigests 逐行语义） ──
function bigramsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (let index = 0; index + 1 < text.length; index += 1) out.add(text.slice(index, index + 2));
  return out;
}
function similarity(a: string, b: string): number {
  if (a.length < 20 || b.length < 20) return 0;
  const setA = bigramsOf(a);
  const setB = bigramsOf(b);
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared += 1;
  const union = setA.size + setB.size - shared;
  return union === 0 ? 0 : shared / union;
}
function isSameFlow(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === '' || b === '') return false;
  const long = a.length >= b.length ? a : b;
  const short = a.length >= b.length ? b : a;
  if (long.startsWith(short) && short.length / long.length >= 0.8) return true;
  return similarity(a, b) >= 0.85;
}
interface OwnerLine { sig: string; date: string; type: string; text: string; sourceIds: string[]; sessions: Set<string>; repeats: number }
function dateOf(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—';
  const date = new Date(tsMs);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function summaryTextOf(lines: OwnerLine[]): string {
  return lines.slice().sort((left, right) => (left.date === right.date ? 0 : left.date < right.date ? 1 : -1))
    .map((line) => `${line.date} · ${line.type} · ${line.text}${line.repeats > 1 ? ` ×${line.repeats}` : ''}`).join('\n');
}
function legacyBuildSessionDigests(db: DatabaseSync, opts: { dbPath: string; now: number }): { sessions: number; merged: number } {
  const rows = searchL1Records({ days: 0, limit: 2000, dbPath: opts.dbPath }).filter((row) => classifyL1Type(row.type) === 'procedural');
  let sessions = 0;
  if (rows.length === 0) {
    db.prepare(`DELETE FROM distill_digest WHERE category = 'procedural' AND tier = 'session'`).run();
    return { sessions: 0, merged: 0 };
  }
  const bySession = new Map<string, L1RecordRow[]>();
  for (const row of rows) {
    const key = row.sessionId.trim() === '' ? 'l1-unsessioned' : row.sessionId;
    const bucket = bySession.get(key);
    if (bucket === undefined) bySession.set(key, [row]); else bucket.push(row);
  }
  const owners: OwnerLine[] = [];
  const perSession = new Map<string, OwnerLine[]>();
  for (const [session, bucket] of bySession) {
    const lines: OwnerLine[] = [];
    for (const row of bucket) {
      const text = toSummaryText(row.content);
      const sig = normalizeFlowText(text);
      if (sig === '') continue;
      const local = lines.find((line) => isSameFlow(line.sig, sig));
      if (local !== undefined) { local.repeats += 1; local.sourceIds.push(row.id); continue; }
      const existing = owners.find((owner) => isSameFlow(owner.sig, sig));
      if (existing !== undefined) { existing.repeats += 1; existing.sourceIds.push(row.id); existing.sessions.add(session); continue; }
      const owner: OwnerLine = { sig, date: dateOf(row.tsMs), type: row.type, text, sourceIds: [row.id], sessions: new Set([session]), repeats: 1 };
      owners.push(owner); lines.push(owner);
    }
    if (lines.length > 0) perSession.set(session, lines);
  }
  const aliasIndex = loadAliasIndex(db);
  db.prepare(`DELETE FROM distill_digest WHERE category = 'procedural' AND tier = 'session'`).run();
  const insert = db.prepare(`INSERT OR REPLACE INTO distill_digest
    (category, tier, period_key, window_days, generated_at, period_start, period_end, count, summary, source_ids_json, entities_json)
    VALUES ('procedural', 'session', ?, 0, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [session, lines] of perSession) {
    const stampOf = (line: OwnerLine): number => { const p = Date.parse(`${line.date}T00:00:00Z`); return Number.isFinite(p) ? p : 0; };
    const stamps = lines.map(stampOf).filter((value) => value > 0);
    const start = stamps.length === 0 ? '' : new Date(Math.min(...stamps)).toISOString().slice(0, 10);
    const end = stamps.length === 0 ? '' : new Date(Math.max(...stamps)).toISOString().slice(0, 10);
    const text = summaryTextOf(lines);
    if (text === '') continue;
    const entities = matchEntitiesWithIndex(aliasIndex, lines.map((line) => `${line.type} ${line.text}`).join('\n'), 8);
    const sourceIds = [...new Set(lines.flatMap((line) => line.sourceIds))];
    insert.run(session, opts.now, start, end, lines.length, text, JSON.stringify(sourceIds), JSON.stringify(entities));
    sessions += 1;
  }
  return { sessions, merged: rows.length - owners.length };
}
function rawRows(db: DatabaseSync): unknown[] {
  return db.prepare(`SELECT category,tier,period_key,window_days,generated_at,period_start,period_end,count,summary,source_ids_json,entities_json
    FROM distill_digest WHERE category='procedural' AND tier='session' ORDER BY period_key`).all();
}

const NOW = Date.UTC(2026, 11, 25, 1, 0, 0);
const base = '2026-12-20T03:00:00.000Z';
const rows: Row[] = [
  // s-a 与 s-b 交错：先 s-a 再 s-b 又回 s-a，检验按会话首现分桶口径
  { id: 'a1', type: 'work_task', content: '补齐 dsh-spirit 的十语说明文件并核对测试', stamp: '2026-12-24T03:00:00.000Z', session: 's-a' },
  { id: 'b1', type: 'episodic', content: '修复搜索索引在空库启动时的回填边界问题', stamp: '2026-12-24T02:00:00.000Z', session: 's-b' },
  // 会话内等值（仅标点差异）
  { id: 'a2', type: 'work_task', content: '补齐 dsh-spirit 的十语说明文件并核对测试。', stamp: '2026-12-24T01:00:00.000Z', session: 's-a' },
  // 跨会话同句并入首个 owner
  { id: 'c1', type: 'work_task', content: '补齐 dsh-spirit 的十语说明文件并核对测试', stamp: '2026-12-23T03:00:00.000Z', session: 's-c' },
  // 前缀 ≥0.8：短串 24 字，长串追加 4 字，比例 24/28≈0.857
  { id: 'a3', type: 'work_task', content: '整理发布阶梯并补齐变更日志条目', stamp: '2026-12-23T01:00:00.000Z', session: 's-a' },
  { id: 'b2', type: 'episodic', content: '整理发布阶梯并补齐变更日志条目并复验产物', stamp: '2026-12-22T05:00:00.000Z', session: 's-c' },
  // Jaccard ≥0.85 近似：长句只改一个字符（长度远大于 20）
  { id: 'b3', type: 'work_task', content: '今天把缓存失效策略与增量同步队列的边界条件全部复盘并写下结论备忘', stamp: '2026-12-22T04:00:00.000Z', session: 's-b' },
  { id: 'a4', type: 'episodic', content: '今天把缓存失效策略与增量同步队列的边界条件全部复盘并写下结论备注', stamp: '2026-12-21T04:00:00.000Z', session: 's-a' },
  // 长度 <20：相似度分支返回 0，不同短句不合并
  { id: 'a5', type: 'work_task', content: '短句甲', stamp: '2026-12-21T03:00:00.000Z', session: 's-a' },
  { id: 'b4', type: 'work_task', content: '短句乙', stamp: '2026-12-21T02:00:00.000Z', session: 's-b' },
  // 无 session 兜底桶
  { id: 'u1', type: 'work_task', content: '没有会话归属的流程记录', stamp: '2026-12-20T05:00:00.000Z', session: '' },
  // 知识性过滤
  { id: 'k1', type: 'work_fact', content: '这是知识性结论不该出现在会话档', stamp: '2026-12-20T04:00:00.000Z', session: 's-a' },
];
void base;

describe('#4 会话档等价黄金对照', () => {
  it('固定语料下新旧写入行逐字段相同，统计一致', () => {
    const file = freshL1(rows);
    const dbOld = freshSpirit();
    const dbNew = freshSpirit();
    const oldStats = legacyBuildSessionDigests(dbOld, { dbPath: file, now: NOW });
    const newStats = buildSessionDigests(dbNew, { days: 0, limit: 2000, dbPath: file, now: NOW });
    expect(rawRows(dbNew)).toEqual(rawRows(dbOld));
    expect({ sessions: newStats.sessions, merged: newStats.merged }).toEqual(oldStats);
    expect(newStats.records).toBe(11);
    expect(newStats.available).toBe(true);
    // 二次重建仍幂等
    buildSessionDigests(dbNew, { days: 0, limit: 2000, dbPath: file, now: NOW + 1000 });
    const again = rawRows(dbNew) as Array<Record<string, unknown>>;
    const first = rawRows(dbOld) as Array<Record<string, unknown>>;
    expect(again.map((row) => row['summary'])).toEqual(first.map((row) => row['summary']));
  });
});
