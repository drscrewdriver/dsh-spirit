/**
 * 检索索引回填 · 本体轨（v19）：src/search/backfill-onto.ts。
 *
 * 正反成对：四类（task / delivery / entity / goal）都回填、别名表从 name+aliases_json 重建、
 * 二次回填幂等、坏 aliases_json 不连坐、FTS 不可用时仍重建别名（别名表不依赖索引）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { backfillOntologyIndex } from '../src/search/backfill-onto.js';
import { ensureSearchFtsTable, queryDocs } from '../src/search/fts.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'spirit-backfill-onto-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}

function seed(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO task (id, title, status, next_step, workspace_id, created_at, updated_at)
     VALUES ('k1', '修投递脚本', 'open', '补测试', 'w1', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO txn_entry (id, session_id, workspace_id, ts_ms, turn_seq, card_line, summary, gist_key,
       semantic_json, source_trust, topic_id, created_at, salience_tier, superseded_by)
     VALUES ('t1', 's1', 'w1', 1, 1, '把投递脚本改好了', NULL, NULL, NULL, 'structure_signal', NULL, 1, 2, NULL)`,
  ).run();
  db.prepare(
    `INSERT INTO entity (id, kind, name, aliases_json, importance, first_seen_ms, last_seen_ms)
     VALUES ('ent-proj:linkperry', 'project', 'linkperry', '["kpe"]', 1, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO goal (id, title, status, why, workspace_id, created_at, updated_at, done_at)
     VALUES ('g1', '把插件发布出去', 'open', '想让它被用起来', '', 1, 1, NULL)`,
  ).run();
}

function aliasCount(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM entity_alias').get() as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

describe('回填本体轨', () => {
  it('四类都回填：task / delivery / entity（含别名）/ goal', () => {
    const db = freshDb();
    seed(db);
    expect(ensureSearchFtsTable(db)).toBe(true);

    const result = backfillOntologyIndex(db);
    expect(result.written).toBe(4);
    expect(queryDocs(db, '投递脚本', { kinds: ['task'] }).map((h) => h.refId)).toEqual(['k1']);
    expect(queryDocs(db, '投递脚本', { kinds: ['delivery'] }).map((h) => h.refId)).toEqual(['t1']);
    expect(queryDocs(db, '发布', { kinds: ['goal'] }).map((h) => h.refId)).toEqual(['g1']);
    // 别名进了索引：查 kpe 能命中 linkperry 这条实体
    expect(queryDocs(db, 'kpe', { kinds: ['entity'] }).map((h) => h.refId)).toEqual(['ent-proj:linkperry']);
  });

  it('别名表重建：name + aliases_json 两条归一化行，幂等只增不删', () => {
    const db = freshDb();
    seed(db);
    ensureSearchFtsTable(db);

    const first = backfillOntologyIndex(db);
    expect(first.aliases).toBe(2);
    expect(aliasCount(db)).toBe(2);

    const second = backfillOntologyIndex(db);
    expect(second).toEqual({ written: 0, aliases: 0 });
    expect(aliasCount(db)).toBe(2);
  });

  it('坏 aliases_json 不连坐：只用 name 建别名，该行照常索引', () => {
    const db = freshDb();
    seed(db);
    db.prepare(
      `INSERT INTO entity (id, kind, name, aliases_json, importance, first_seen_ms, last_seen_ms)
       VALUES ('ent-2', 'person', '坏别名实体', '{oops', 1, 1, 1)`,
    ).run();
    ensureSearchFtsTable(db);

    const result = backfillOntologyIndex(db);
    // 5 行实体/任务/交付/目的全部首次索引（空索引首次回填）
    expect(result.written).toBe(5);
    // 2 个原有别名 + 新实体只用 name 的 1 个
    expect(result.aliases).toBe(3);
    expect(aliasCount(db)).toBe(3);
    const hit = queryDocs(db, '别名实体', { kinds: ['entity'] });
    expect(hit.map((h) => h.refId)).toEqual(['ent-2']);
  });

  it('FTS 不可用 ⇒ 文档零写入，但别名表仍重建（别名不是索引的派生物）', () => {
    const db = freshDb();
    seed(db);
    // 故意不建 FTS 表
    const result = backfillOntologyIndex(db);
    expect(result.written).toBe(0);
    expect(result.aliases).toBe(2);
    expect(aliasCount(db)).toBe(2);
  });
});
