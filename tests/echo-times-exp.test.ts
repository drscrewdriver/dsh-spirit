/**
 * 回响条目的体验句时刻反查（v0.8.6）：src/echo-times-exp.ts。
 *
 * 正反成对：前缀命中给真时刻、会话隔离、空输入/查不到一律 undefined（调用方标 unknown，
 * 不编造时间）；LIKE 通配符按字面转义（百分号/下划线/反斜杠不得变成通配）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { experienceRef } from '../src/echo-times-exp.js';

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

const TS = 1_700_000_000_000;

function freshDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-echo-times-exp-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}

function insertExperience(db: DatabaseSync, id: string, sessionId: string, text: string, ts = TS): void {
  db.prepare(
    `INSERT INTO experience (id, session_id, workspace_id, turn_seq, ts_ms, trigger, notice, reaction,
       text, fact_json, lane, source_ref, persona_revision, updated_at, gist, salience)
     VALUES (?, ?, 'w1', 1, ?, 't', 'n', 'r', ?, '{}', 'live', NULL, 1, ?, NULL, 1)`,
  ).run(id, sessionId, ts, text, ts);
}

describe('experienceRef：命中给真时刻', () => {
  it('同会话前缀命中 ⇒ {id, ts}；注入行被截过，前缀就是唯一可靠定位', () => {
    const db = freshDb();
    insertExperience(db, 'e1', 's1', '今天把副屏的气泡修好了，看着还行');
    expect(experienceRef(db, 's1', '今天把副屏的气泡修好了')).toEqual({ id: 'e1', ts: TS });
  });

  it('超过 40 码点的查询只取前 40 码点做前缀（仍能命中）', () => {
    const db = freshDb();
    const stored = '这次把星海面板'.repeat(10);
    insertExperience(db, 'e2', 's1', stored);
    // 前缀之后的内容与库里的原文不同：命中只可能来自前 40 码点
    const query = `${stored}原文里不存在的补充`;
    expect(experienceRef(db, 's1', query)?.id).toBe('e2');
  });

  it('同前缀多条时取最近一条（倒序取首行）', () => {
    const db = freshDb();
    insertExperience(db, 'e-old', 's1', '同一句话', TS);
    insertExperience(db, 'e-new', 's1', '同一句话', TS + 1_000);
    expect(experienceRef(db, 's1', '同一句话')?.id).toBe('e-new');
  });
});

describe('experienceRef：查不到就是 undefined（不编造时间）', () => {
  it('会话隔离：别的会话查不到', () => {
    const db = freshDb();
    insertExperience(db, 'e1', 's1', '只有 s1 能看到的事');
    expect(experienceRef(db, 's2', '只有 s1 能看到的事')).toBeUndefined();
  });

  it('空会话 / 空文本 ⇒ undefined', () => {
    const db = freshDb();
    insertExperience(db, 'e1', 's1', '有内容');
    expect(experienceRef(db, '  ', '有内容')).toBeUndefined();
    expect(experienceRef(db, 's1', '   ')).toBeUndefined();
  });

  it('表缺失（降级面）⇒ undefined，不抛', () => {
    const bare = new DatabaseSync(':memory:');
    try {
      expect(experienceRef(bare, 's1', '任何话')).toBeUndefined();
    } finally {
      bare.close();
    }
  });
});

describe('experienceRef：LIKE 按字面转义', () => {
  it('百分号不当通配：只命中真的含百分号的那条', () => {
    const db = freshDb();
    insertExperience(db, 'pct', 's1', '这次达成率 100% 了');
    insertExperience(db, 'plain', 's1', '这次达成率 1000 了', TS + 1_000);
    expect(experienceRef(db, 's1', '100%')?.id).toBe('pct');
  });

  it('下划线不当单字符通配', () => {
    const db = freshDb();
    insertExperience(db, 'under', 's1', '变量名叫 a_b 的那个');
    insertExperience(db, 'other', 's1', '变量名叫 axb 的那个', TS + 1_000);
    expect(experienceRef(db, 's1', 'a_b')?.id).toBe('under');
  });

  it('反斜杠按字面匹配（转义字符自身也要转义）', () => {
    const db = freshDb();
    const bs = String.fromCharCode(92);
    insertExperience(db, 'win', 's1', `路径是 c:${bs}temp${bs}spirit 的文件`);
    insertExperience(db, 'bare', 's1', '路径是 c:tempspirit 的文件', TS + 1_000);
    expect(experienceRef(db, 's1', `c:${bs}temp`)?.id).toBe('win');
  });
});
