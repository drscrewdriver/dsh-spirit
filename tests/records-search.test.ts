/**
 * 全域搜索 · 非体验轨（v19）：src/search/records-search.ts。
 *
 * 正反成对：FTS 路按源表状态二次过滤（被取代的交付 / 已遗忘的记忆不进结果）、实体别名可命中、
 * 每类上限生效、索引不可用时回落字面 LIKE 且通配符按字面转义、空查询/无库一律空数组。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { backfillExperienceIndex } from '../src/search/backfill-exp.js';
import { backfillOntologyIndex } from '../src/search/backfill-onto.js';
import { ensureSearchFtsTable } from '../src/search/fts.js';
import { searchRecords } from '../src/search/records-search.js';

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

function freshDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-records-search-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}

function insertTask(db: DatabaseSync, id: string, title: string, ts: number): void {
  db.prepare(
    `INSERT INTO task (id, title, status, next_step, workspace_id, created_at, updated_at)
     VALUES (?, ?, 'open', NULL, 'w1', ?, ?)`,
  ).run(id, title, ts, ts);
}

function insertDelivery(db: DatabaseSync, id: string, cardLine: string, ts: number, supersededBy: string | null): void {
  db.prepare(
    `INSERT INTO txn_entry (id, session_id, workspace_id, ts_ms, turn_seq, card_line, summary, gist_key,
       semantic_json, source_trust, topic_id, created_at, salience_tier, superseded_by)
     VALUES (?, 's1', 'w1', ?, 1, ?, NULL, NULL, NULL, 'structure_signal', NULL, ?, 2, ?)`,
  ).run(id, ts, cardLine, ts, supersededBy);
}

function insertMemory(db: DatabaseSync, id: string, text: string, ts: number, forgottenAt: number | null): void {
  db.prepare(
    `INSERT INTO model_memory (id, scope, kind, text, workspace_id, session_id, pinned, created_at, updated_at, forgotten_at)
     VALUES (?, 'life', 'bond', ?, '', '', 0, ?, ?, ?)`,
  ).run(id, text, ts, ts, forgottenAt);
}

function insertGoal(db: DatabaseSync, id: string, title: string, why: string, ts: number): void {
  db.prepare(
    `INSERT INTO goal (id, title, status, why, workspace_id, created_at, updated_at, done_at)
     VALUES (?, ?, 'open', ?, '', ?, ?, NULL)`,
  ).run(id, title, why, ts, ts);
}

function insertEntity(db: DatabaseSync, id: string, name: string, aliasesJson: string, ts: number): void {
  db.prepare(
    `INSERT INTO entity (id, kind, name, aliases_json, importance, first_seen_ms, last_seen_ms)
     VALUES (?, 'project', ?, ?, 1, ?, ?)`,
  ).run(id, name, aliasesJson, ts, ts);
}

function seed(db: DatabaseSync): void {
  insertTask(db, 'k1', '修投递脚本', 1_000);
  insertDelivery(db, 't1', '把投递脚本改好了', 2_000, null);
  insertDelivery(db, 't2', '把投递脚本改好了（被取代）', 3_000, 't1');
  insertMemory(db, 'mm-1', '投递脚本这事的约定', 4_000, null);
  insertMemory(db, 'mm-2', '投递脚本旧约定', 5_000, 100);
  insertGoal(db, 'g1', '投递脚本的发布', '想让它被用起来', 6_000);
  insertEntity(db, 'ent-proj:linkperry', 'linkperry', '["kpe"]', 7_000);
}

function indexedDb(): DatabaseSync {
  const db = freshDb();
  seed(db);
  expect(ensureSearchFtsTable(db)).toBe(true);
  backfillExperienceIndex(db);
  backfillOntologyIndex(db);
  return db;
}

describe('searchRecords：FTS 路', () => {
  it('四类都命中，且被取代的交付 / 已遗忘的记忆不进结果', () => {
    const db = indexedDb();
    const hits = searchRecords(db, '投递脚本');
    expect([...new Set(hits.map((h) => h.kind))].sort()).toEqual(['delivery', 'goal', 'memory', 'task']);
    const ids = hits.map((h) => h.id);
    expect(ids).toContain('t1');
    expect(ids).not.toContain('t2');
    expect(ids).toContain('mm-1');
    expect(ids).not.toContain('mm-2');
    expect(hits.find((h) => h.id === 't1')?.title).toBe('把投递脚本改好了');
  });

  it('实体别名可命中，返回的标题是实体名（不是别名）', () => {
    const db = indexedDb();
    const hits = searchRecords(db, 'kpe').filter((h) => h.kind === 'entity');
    expect(hits.map((h) => ({ id: h.id, title: h.title }))).toEqual([{ id: 'ent-proj:linkperry', title: 'linkperry' }]);
  });

  it('perKind 上限：每类最多 N 条', () => {
    const db = indexedDb();
    const hits = searchRecords(db, '投递脚本', 1);
    const perKind: Record<string, number> = {};
    for (const hit of hits) perKind[hit.kind] = (perKind[hit.kind] ?? 0) + 1;
    for (const count of Object.values(perKind)) expect(count).toBe(1);
    expect(hits.length).toBeLessThanOrEqual(5);
  });
});

describe('searchRecords：输入边界', () => {
  it('空查询 / 无库 ⇒ 空数组，不抛', () => {
    const db = freshDb();
    expect(searchRecords(null, '投递')).toEqual([]);
    expect(searchRecords(undefined, '投递')).toEqual([]);
    expect(searchRecords(db, '   ')).toEqual([]);
    expect(searchRecords(db, '没有这个词')).toEqual([]);
  });
});

describe('searchRecords：索引不可用时回落 LIKE', () => {
  it('任务 / 交付 / 记忆都能查到；遗忘行仍被源表状态过滤', () => {
    const db = freshDb();
    seed(db);
    // 故意不建 FTS 表 ⇒ searchIndexUsable=false ⇒ 每类走字面 LIKE
    const hits = searchRecords(db, '投递');
    const ids = hits.map((h) => h.id);
    expect([...new Set(hits.map((h) => h.kind))].sort()).toEqual(['delivery', 'goal', 'memory', 'task']);
    expect(ids).toContain('t1');
    expect(ids).not.toContain('mm-2');
  });

  it('实体别名在回落路也能命中（aliases_json 是第二列）', () => {
    const db = freshDb();
    seed(db);
    expect(searchRecords(db, 'kpe').map((h) => h.id)).toEqual(['ent-proj:linkperry']);
  });

  it('LIKE 回落里百分号按字面转义（不变成通配）', () => {
    const db = freshDb();
    insertMemory(db, 'pct', '达成率 100% 了', 1_000, null);
    insertMemory(db, 'plain', '达成率 1000 了', 2_000, null);
    expect(searchRecords(db, '100%').map((h) => h.id)).toEqual(['pct']);
  });
});
