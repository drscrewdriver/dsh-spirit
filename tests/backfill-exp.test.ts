/**
 * 检索索引回填 · 体验轨（v19）：src/search/backfill-exp.ts。
 *
 * 正反成对：experience 正文 + cues 进同一文档（cue 是检索一等公民）、model_memory 也回填、
 * 二次回填幂等（返回 0）、FTS 不可用时不写入也不抛（回落由调用方负责）、
 * 跨批（BACKFILL_BATCH 以上）不漏行 —— keyset 分页的真实行为。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { BACKFILL_BATCH, backfillExperienceIndex } from '../src/search/backfill-exp.js';
import { ensureSearchFtsTable, queryDocs, searchIndexUsable } from '../src/search/fts.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'spirit-backfill-exp-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}

function insertExperience(db: DatabaseSync, id: string, text: string, ts: number): void {
  db.prepare(
    `INSERT INTO experience (id, session_id, workspace_id, turn_seq, ts_ms, trigger, notice, reaction,
       text, fact_json, lane, source_ref, persona_revision, updated_at, gist, salience)
     VALUES (?, 's1', 'w1', 1, ?, 't', 'n', 'r', ?, '{}', 'live', NULL, 1, ?, NULL, 1)`,
  ).run(id, ts, text, ts);
}

function insertCue(db: DatabaseSync, entryId: string, cue: string): void {
  db.prepare('INSERT INTO experience_cues (entry_id, cue) VALUES (?, ?)').run(entryId, cue);
}

function insertMemory(db: DatabaseSync, id: string, text: string, ts: number): void {
  db.prepare(
    `INSERT INTO model_memory (id, scope, kind, text, workspace_id, session_id, pinned, created_at, updated_at, forgotten_at)
     VALUES (?, 'life', 'bond', ?, '', '', 0, ?, ?, NULL)`,
  ).run(id, text, ts, ts);
}

describe('常量契约', () => {
  it('BACKFILL_BATCH = 500（批大小是回填节奏的公开口径）', () => {
    expect(BACKFILL_BATCH).toBe(500);
  });
});

describe('回填体验轨', () => {
  it('正文与 cues 进同一文档，记忆两本账也回填', () => {
    const db = freshDb();
    insertExperience(db, 'x1', '上次那个气泡副屏的问题修好了吗', 1_000);
    insertCue(db, 'x1', '车站');
    insertExperience(db, 'x2', '车站的雨棚坏了', 2_000);
    insertMemory(db, 'mm-1', '约定每周日看电影', 3_000);
    expect(ensureSearchFtsTable(db)).toBe(true);

    expect(backfillExperienceIndex(db)).toBe(3);
    // 正文命中
    expect(queryDocs(db, '副屏', { kinds: ['experience'] }).map((h) => h.refId)).toEqual(['x1']);
    // cue 命中：cue 是检索段的一等公民，不只索引正文
    const byCue = queryDocs(db, '车站', { kinds: ['experience'] }).map((h) => h.refId);
    expect(byCue.sort()).toEqual(['x1', 'x2']);
    expect(queryDocs(db, '看电影', { kinds: ['memory'] }).map((h) => h.refId)).toEqual(['mm-1']);
  });

  it('二次回填幂等：内容哈希没变 ⇒ 返回 0（不反复重写 FTS 行）', () => {
    const db = freshDb();
    insertExperience(db, 'x1', '气泡副屏的问题修好了', 1_000);
    ensureSearchFtsTable(db);

    expect(backfillExperienceIndex(db)).toBe(1);
    expect(backfillExperienceIndex(db)).toBe(0);
  });

  it('空库回填 ⇒ 0（不写任何文档）', () => {
    const db = freshDb();
    ensureSearchFtsTable(db);
    expect(backfillExperienceIndex(db)).toBe(0);
  });

  it('FTS 不可用 ⇒ 零写入、查询为空、不抛（检索降级但不拖死回填）', () => {
    const db = freshDb();
    insertExperience(db, 'x1', '气泡副屏的问题修好了', 1_000);
    // 故意不建 FTS 表
    expect(searchIndexUsable(db)).toBe(false);
    expect(backfillExperienceIndex(db)).toBe(0);
    expect(queryDocs(db, '副屏')).toEqual([]);
  });

  it('跨批：BACKFILL_BATCH + 3 行全部回填，首尾都能查到（keyset 分页不漏行）', () => {
    const db = freshDb();
    ensureSearchFtsTable(db);
    const total = BACKFILL_BATCH + 3;
    db.exec('BEGIN');
    try {
      for (let i = 0; i < total; i += 1) {
        const id = `e-${String(i).padStart(4, '0')}`;
        const text = i === 0 ? '首条开头标记' : i === total - 1 ? '末条尾巴标记' : `第${String(i)}号流水条目`;
        insertExperience(db, id, text, i + 1);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const written = ((): number => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const count = backfillExperienceIndex(db);
        db.exec('COMMIT');
        return count;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    })();
    expect(written).toBe(total);
    expect(queryDocs(db, '开头', { kinds: ['experience'] }).map((h) => h.refId)).toEqual(['e-0000']);
    expect(queryDocs(db, '尾巴', { kinds: ['experience'] }).map((h) => h.refId)).toEqual([`e-${String(total - 1).padStart(4, '0')}`]);
  });
});
