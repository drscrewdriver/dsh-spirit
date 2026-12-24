/**
 * #4 异步 runner：单飞/合并 rerun、dispose、错误隔离、2000 条语料让出与心跳。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';

import { openSpiritDb } from '../src/db/open.js';
import { createAlignDigestRunner, type AlignDigestLogger } from '../src/prime/align-digest.js';
import { buildDigests, readDigests } from '../src/prime/distill-digest.js';
import { summarizeProcedural } from '../src/prime/distill-summary.js';
import { buildEntityAliases, buildEntityLinks, linkKnowledgeRecords } from '../src/prime/entity-align.js';
import { loadL1Entities, searchL1Records } from '../src/prime/l1-source.js';
import { buildSessionDigests, summarizeSessionDigests } from '../src/prime/session-digest.js';


const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
afterAll(() => {
  for (const db of dbs) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Row { id: string; type: string; content: string; stamp: string; session: string }
function freshL1(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-align-l1-'));
  dirs.push(dir);
  const file = join(dir, 'memory.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE l1_records (
    record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT DEFAULT '', family TEXT NOT NULL DEFAULT 'work',
    timestamp_start TEXT DEFAULT '', created_time TEXT DEFAULT '', scope TEXT NOT NULL DEFAULT 'global',
    workspace_id TEXT NOT NULL DEFAULT '', repo_key_name TEXT NOT NULL DEFAULT '', repo_key_owner TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT ''
  )`);
  const insert = db.prepare(`INSERT INTO l1_records (record_id, content, type, family, timestamp_start, created_time, session_id) VALUES (?, ?, ?, 'work', ?, ?, ?)`);
  db.exec('BEGIN');
  for (const row of rows) insert.run(row.id, row.content, row.type, row.stamp, row.stamp, row.session);
  db.exec('COMMIT');
  db.close();
  return file;
}
function freshSpirit(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'spirit-align-'));
  dirs.push(dir);
  const opened = openSpiritDb(dir);
  if (!opened.ok) throw new Error('库应打开');
  dbs.push(opened.db);
  return opened.db;
}
function loggerOf(): { logger: AlignDigestLogger; infos: string[]; warns: string[]; debug: string[] } {
  const infos: string[] = [];
  const warns: string[] = [];
  const debug: string[] = [];
  return { infos, warns, debug, logger: { info: (m) => infos.push(m), warn: (m) => warns.push(m), debug: (m) => debug.push(m) } };
}

const NOW = Date.UTC(2026, 11, 25, 1, 0, 0);
function smallRows(): Row[] {
  return [
    { id: 'r1', type: 'work_task', content: '完成 dsh-spirit 会话档分片并补齐回归测试', stamp: '2026-12-24T08:00:00.000Z', session: 's-1' },
    { id: 'r2', type: 'work_task', content: '完成 dsh-spirit 会话档分片并补齐回归测试', stamp: '2026-12-24T07:00:00.000Z', session: 's-1' },
    { id: 'r3', type: 'episodic', content: '修复增量同步队列的边界回退问题并记录结论', stamp: '2026-12-24T06:00:00.000Z', session: 's-2' },
    { id: 'r4', type: 'work_task', content: '今天把缓存失效策略与增量同步队列的边界条件全部复盘并写下结论备忘', stamp: '2026-12-23T06:00:00.000Z', session: 's-2' },
    { id: 'r5', type: 'work_fact', content: '知识性结论不该进流程档', stamp: '2026-12-23T05:00:00.000Z', session: 's-2' },
  ];
}

describe('#4 align-digest runner', () => {
  it('结果与旧同步链路口径一致，二次运行幂等且日志分流正确', async () => {
    const file = freshL1(smallRows());
    const oldDb = freshSpirit();
    const newDb = freshSpirit();

    const session = buildSessionDigests(oldDb, { days: 0, limit: 2000, dbPath: file, now: NOW });
    const build = buildDigests(oldDb, (opts) => summarizeProcedural({ ...opts, dbPath: file }), {
      now: NOW, dbPath: file, summarizeSessions: (opts) => summarizeSessionDigests(oldDb, { ...opts, now: NOW }),
    });
    const aliases = buildEntityAliases(oldDb);
    const align = buildEntityLinks(oldDb, loadL1Entities(file), NOW);
    const refs = linkKnowledgeRecords(oldDb, searchL1Records({ days: 30, limit: 200, dbPath: file }));
    const legacy = {
      week: build.week === undefined ? 0 : 1, month: build.month === undefined ? 0 : 1, milestones: build.milestones,
      weekCount: build.weekCount, knowledgeCount: build.knowledgeCount, entities: aliases, links: align.links + refs,
      sessions: session.sessions, merged: session.merged,
    };

    const cap = loggerOf();
    const runner = createAlignDigestRunner({ db: newDb, dbPath: file, now: () => NOW, logger: cap.logger });
    const result = await runner.run('startup');
    expect(result).toEqual(legacy);
    expect(result?.weekCount).toBeGreaterThan(0);
    expect(cap.infos.some((line) => line.startsWith('生涯流程档：'))).toBe(true);
    expect(cap.warns).toEqual([]);
    expect(readDigests(newDb, { tiers: ['session', 'week', 'month', 'milestone'], milestoneLimit: 30 }))
      .toEqual(readDigests(oldDb, { tiers: ['session', 'week', 'month', 'milestone'], milestoneLimit: 30 }));

    const daily = await runner.run('daily');
    expect(daily?.milestones).toBe(0); // 里程碑只增不改，二次不增
    expect(daily?.sessions).toBe(result?.sessions);
    expect(cap.infos.some((line) => line.startsWith('生涯流程档（日更）：'))).toBe(true);
    expect(runner.running).toBe(false);
  });

  it('单飞：在飞时三次触发只合并为一次 rerun（共 2 轮）', async () => {
    const file = freshL1(smallRows());
    const db = freshSpirit();
    let runs = 0;
    let yields = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reachedP = new Promise<void>((resolve) => { reached = resolve; });
    const runner = createAlignDigestRunner({
      db, dbPath: file, now: () => { runs += 1; return NOW; }, budgetMs: 0.000001,
      yieldNow: async () => { yields += 1; if (yields === 1) { reached(); await gate; } },
      logger: loggerOf().logger,
    });
    const p1 = runner.run('manual');
    await reachedP;
    const p2 = runner.run('manual');
    const p3 = runner.run('startup');
    const p4 = runner.run('manual');
    expect(runner.running).toBe(true);
    release();
    const results = await Promise.all([p1, p2, p3, p4]);
    expect(runs).toBe(2);
    expect(yields).toBeGreaterThan(0);
    for (const item of results) expect(item).toEqual(results[0]);
    expect(runner.running).toBe(false);
  });

  it('dispose：中断在飞分片、清掉 rerun，之后 run 直接 undefined', async () => {
    const file = freshL1(smallRows());
    const db = freshSpirit();
    let runs = 0;
    let yields = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reachedP = new Promise<void>((resolve) => { reached = resolve; });
    const runner = createAlignDigestRunner({
      db, dbPath: file, now: () => { runs += 1; return NOW; }, budgetMs: 0.000001,
      yieldNow: async () => { yields += 1; if (yields === 1) { reached(); await gate; } },
      logger: loggerOf().logger,
    });
    const p = runner.run('manual');
    await reachedP;
    runner.run('daily'); // rerun 排队，dispose 必须清掉
    runner.dispose();
    release();
    await expect(p).resolves.toBeUndefined();
    expect(runs).toBe(1);
    await expect(runner.run('manual')).resolves.toBeUndefined();
    expect(runs).toBe(1);
    expect(runner.running).toBe(false);
  });

  it('错误内部 catch + warn，不产生 unhandled rejection', async () => {
    const file = freshL1(smallRows());
    const db = freshSpirit();
    const cap = loggerOf();
    const runner = createAlignDigestRunner({ db, dbPath: file, now: () => NOW, logger: cap.logger, yieldNow: async () => { throw new Error('boom'); } });
    await expect(runner.run('startup')).resolves.toBeUndefined();
    expect(cap.warns).toEqual([expect.stringContaining('生涯流程预总结失败（已忽略）：boom')]);
    expect(runner.running).toBe(false);
  });

  it('2000 条语料：yieldNow 被调用、5ms 心跳最大停顿 ≤100ms、各 stage 单次同步段 ≤50ms', async () => {
    const CHARS = '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严龙飞';
    let seed = 0x9e3779b9;
    const next = (): number => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    const rows: Row[] = [];
    const base = Date.UTC(2026, 11, 24, 12, 0, 0);
    for (let i = 0; i < 2000; i += 1) {
      let content = '';
      for (let j = 0; j < 44; j += 1) content += CHARS[next() % CHARS.length];
      content += `记录${i}`;
      rows.push({ id: `m${i}`, type: i % 7 === 0 ? 'episodic' : 'work_task', content, stamp: new Date(base - i * 60_000).toISOString(), session: `s-${Math.floor(i / 10)}` });
    }
    const file = freshL1(rows);
    const db = freshSpirit();
    const cap = loggerOf();
    let yields = 0;
    const runner = createAlignDigestRunner({
      db, dbPath: file, now: () => NOW, logger: cap.logger,
      yieldNow: async () => { yields += 1; await new Promise<void>((resolve) => setImmediate(resolve)); },
    });
    let last = performance.now();
    let maxGap = 0;
    const hb = setInterval(() => { const t = performance.now(); maxGap = Math.max(maxGap, t - last); last = t; }, 5);
    const t0 = performance.now();
    const result = await runner.run('manual');
    const elapsed = performance.now() - t0;
    clearInterval(hb);
    expect(result?.sessions).toBeGreaterThan(0);
    expect(result?.merged).toBe(0);
    const debugLine = cap.debug.find((line) => line.includes('align-digest')) ?? '';
    expect(yields).toBeGreaterThan(0);
    expect(maxGap).toBeLessThanOrEqual(100);
    const timings = [...debugLine.matchAll(/(\w+)=([\d.]+)ms/g)].map((m) => ({ name: m[1]!, ms: Number(m[2]) }));
    expect(timings.length).toBeGreaterThan(0);
    for (const item of timings) expect(item.ms).toBeLessThanOrEqual(50);
    // 验收实测值（证据写入 findings/checklist）
    // eslint-disable-next-line no-console
    console.log(`align-digest bench rows=2000 yields=${yields} elapsed=${elapsed.toFixed(1)}ms maxHeartbeatGap=${maxGap.toFixed(1)}ms ${debugLine}`);
  }, 30_000);
});
