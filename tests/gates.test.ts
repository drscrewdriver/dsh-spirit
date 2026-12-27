/**
 * 门禁闸（计划 Phase 7 的可机械验证部分）。
 *
 * 每条断言都对应 checklist 里一条"看代码觉得没问题"挡不住的东西：
 * - compat：版本串是人手维护的，漏一条不会有任何地方报错
 * - 语义诚实：浮点情绪值、缺声明，都是"能用但误导"的静默形状
 * - 解耦：只要有一处 import/读路径越界，spirit 就又变回 prime-memory 的下游
 * - 请求形状：注入行形状错了是 400 + durable 永久毒化，代价最大
 * - 零副作用：全关时必须与"未装插件"字节等价，否则旁路开关是假的
 * - 包体/依赖：一旦混进原生依赖，Windows 装机面就会重演 jieba 加载失败的坑
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { describe, expect, it } from 'vitest';

import { SPIRIT_DEFAULTS, SPIRIT_OPS, SPIRIT_RPC_ROUTE, type SpiritConfig } from '../src/contract.js';
import { LANE_LIVE, TRIGGER_TOOL_FAILURE } from '../src/types.js';
import { SPIRIT_RPC_METHODS, handleEndpoint, type RpcDeps } from '../src/rpc.js';
import { Spirit } from '../src/spirit.js';
import { SpiritStats } from '../src/stats.js';
import { TurnWatcher } from '../src/experience/watcher.js';
import { ExperienceStore } from '../src/store/experience.js';
import type { SessionModeStore } from '../src/store/session-modes.js';
import { PersonaStore } from '../src/persona/store.js';
import { DEFAULT_PERSONA, sanitizePersona } from '../src/persona/types.js';
import { registerCardPreStep } from '../src/hooks/card-pre-step.js';
import { renderCard } from '../src/slot/render.js';
import { factBits } from '../src/experience/render.js';
import { extractCues } from '../src/experience/cues.js';
import { STRUCTURED_BANNED_FIELDS } from '../src/experience/events.js';
import { SEMANTIC_BANNED_FIELDS } from '../src/transaction/gate.js';
import { SCHEMA_FIELD_KEYS } from '../src/config.js';
import { checkCompat } from '../scripts/compat-precheck.mjs';

const logger = { warn: (_m: string) => undefined, info: (_m: string) => undefined };

/** 双插件链用例里给姊妹监听器的 payload（形状与 ours 一致即可）。 */
const payload0: unknown = { agent: { id: 'a1' } };

/** 端点分发的最小依赖（三个用例只差 store，不在这里三份拷贝）。 */
function makeDeps(over: Partial<RpcDeps> = {}): RpcDeps {
  return {
    spirit: null as unknown as Spirit,
    stats: new SpiritStats(),
    store: new ExperienceStore({ db: null, logger }),
    modes: { isOff: () => false, isBypass: () => false, set: () => true } as unknown as SessionModeStore,
    personas: new PersonaStore({ dataDir: '', logger }),
    dataDir: '',
    cfg: () => SPIRIT_DEFAULTS,
    drscVerdict: () => 'skipped' as const,
    logger,
    ...over,
  } as unknown as RpcDeps;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(fileURLToPath(new URL(dir, import.meta.url)), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
    .map((f) => `${dir}${f}`);
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|\s)\/\/[^\n]*/gu, '$1');
}

function readSources(): Array<{ file: string; body: string; code: string }> {
  return [...sourceFiles('../src/'), ...sourceFiles('../client/src/')].map((file) => {
    const body = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    // Windows 下 readdirSync(recursive) 给的是反斜杠路径，不归一化会让
    // 任何按目录前缀过滤的 grep 闸**空转通过**（假绿比红更危险）。
    return { file: file.replace(/\\/gu, '/'), body, code: stripComments(body) };
  });
}

describe('task_7.6 compat 预检', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
    engines: { dsh: string; node: string };
    peerDependencies: Record<string, string>;
    peerDependenciesMeta: Record<string, { optional?: boolean }>;
    dependencies: Record<string, string>;
  };
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../dsh.plugin.json', import.meta.url)), 'utf8')) as Record<string, unknown>;

  it('当前声明全绿（11 条宿主线：0.2 七条 + 0.3 两条 + 0.4 四条 × engines + peers 双查）', () => {
    expect(checkCompat(pkg, manifest)).toEqual([]);
  });

  it('故意把 engines.dsh 改成含未实测老线 ⇒ 必红', () => {
    const bad = { ...pkg, engines: { ...pkg.engines, dsh: '0.1.7-rc.1 || 0.2.0-rc.1 || 0.2.0-rc.2 || 0.2.1-rc.1 || 0.2.1-rc.2 || 0.2.1-rc.3 || 0.2.1-rc.4' } };
    expect(checkCompat(bad, { ...manifest, engines: { dsh: bad.engines.dsh } }).length).toBeGreaterThan(0);
  });

  it('故意让某条目标线不在 engines 里 ⇒ 必红', () => {
    const bad = { ...pkg, engines: { ...pkg.engines, dsh: '0.2.0-rc.1 || 0.2.0-rc.2' } };
    expect(checkCompat(bad, { ...manifest, engines: { dsh: bad.engines.dsh } }).length).toBeGreaterThan(0);
  });

  it('peer 忘了标 optional ⇒ 必红（未标会让装配失败变硬失败）', () => {
    const bad = { ...pkg, peerDependenciesMeta: {} };
    expect(checkCompat(bad, manifest).some((p) => p.includes('optional'))).toBe(true);
  });

  it('engines.node 掉了 22.16 门槛 ⇒ 必红（node:sqlite 内置的起点）', () => {
    const bad = { ...pkg, engines: { ...pkg.engines, node: '>=18.0.0' } };
    expect(checkCompat(bad, manifest).some((p) => p.includes('22.16'))).toBe(true);
  });
});

describe('task_7.2 语义诚实闸', () => {
  it('src/client 里没有任何 toFixed（情绪一律档位化）', () => {
    const offenders = readSources().filter(({ body }) => /toFixed\s*\(/u.test(body)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('渲染产物与卡片文本都不含浮点数值', () => {
    const card = renderCard({
      mood: { valence: 'neg', arousal: 'high', label: '烦躁压着', revision: 1, updatedAt: 0 },
      recent: ['我出了错：手边的动作没成，我记着这一下。'],
      recalled: ['你上次说先把投递放一放'],
      tone: '上次我们收尾在：事情收到一个段落。',
      maxBytes: 700,
      maxCharsPerEntry: 120,
    });
    expect(card.text).not.toMatch(/[-+]?\d+\.\d/u);
    expect(card.text).toContain('不是客观事实');
    expect(card.text).toContain('不是用户发言');
    expect(card.text).toContain('不覆盖用户的直接指令');
    expect(card.text).toContain('不是医学或心理判断');
  });

  it('人格区 hook 只能拿已解析的生效配置（真机：裸读 config.live 恒 undefined）', () => {
    /**
     * 同一类错第三次出现（前两次：没读 live.bypass / live.cardEnabled）。
     * 文本规则分不开“合法的 cfg.live.x”（来自 eff()）与“非法的 cfg.live.x”（来自原始 config），
     * 所以这里守的是**依赖形状**：hook 不得再收到 `cfg`，只能收到 `eff`。
     */
    const code = stripComments(readFileSync(fileURLToPath(new URL('../src/hooks/persona-section.ts', import.meta.url)), 'utf8'));
    expect(code).not.toMatch(/deps\.cfg\s*\(/u);
    expect(code).toMatch(/deps\.eff\s*\(\)/u);
    const entry = stripComments(readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8'));
    expect(entry).toMatch(/registerPersonaSection\(ctx,\s*\{[^}]*eff[,}]/u);
  });

  it('人格区门集必须含 isOff / isBypass / isSubagent（v0.13.7：与回忆卡五道门对齐，漏一个就是老 bug 复发）', () => {
    /**
     * 复发防线。v0.13.6 的实测事故：回忆卡有 5 道门（cfg-off / live-off / subagent /
     * session-off / bypass），人格区只有 3 道（cfg-off / live-off / personaEnabled），
     * 结果 103 个 off 会话里 97 个仍带人格块、17 个子代理 17 个都带。
     * 这里守的是**门的存在性**（不是文本规则）：删任一门 ⇒ 本断言红。
     */
    const code = stripComments(readFileSync(fileURLToPath(new URL('../src/hooks/persona-section.ts', import.meta.url)), 'utf8'));
    for (const gate of ['isSubagent', 'isOff', 'isBypass']) {
      expect(code, `人格区缺门：${gate}`).toContain(gate);
    }
    // off/bypass 必须走 ownerId 上溯（子代理会话跟父会话走），不是裸 sessionId
    expect(code).toMatch(/ownerSessionIdOfAgent/u);
    // 三道门必须在 cacheKey 计算之前 return：关闸不进缓存，才不会有"关闸后仍吐旧文本"
    const gateAt = code.indexOf('deps.modes?.isOff');
    const keyAt = code.indexOf('const key =');
    expect(gateAt).toBeGreaterThan(-1);
    expect(keyAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(keyAt);
  });

  it('spirit 自己产的细节绝不携带目录路径（只留 basename）', () => {
    // 卡体可以引用 DRSC 脱敏片段（那段本来就在上下文里），真正必须守住的是
    // **本插件自己写进 cues / fact 的细节不带目录**——那才是持久化层的意外泄露面。
    expect(factBits({ pathBases: ['e:/secret/dir/deliver.ts'] }).join('|')).toContain('deliver.ts');
    expect(factBits({ pathBases: ['e:/secret/dir/deliver.ts'] }).join('|')).not.toContain('secret');
    expect(extractCues({ pathBases: ['e:/secret/dir/deliver.ts'] })).not.toContain('e:/secret/dir/deliver.ts');
    expect(JSON.stringify(sanitizePersona({ name: 'x', voice: 'plain', salience: {}, focus: [] }).persona)).not.toContain('/');
  });
});

describe('task_7.3 / 7.3b 解耦与不越界', () => {
  it('src 与 client 不引用 prime-memory 包、不读它的库；dsh-memory 端点只许 prime/client.ts 一处', () => {
    // 只扫代码不扫注释：文档里写"同机装了 dsh-memory 会怎样"正是本插件的关键约束，
    // 把它禁止掉会逼人把注释删掉——那是拿安全换门禁变绿。
    // v0.3.2 边界演进：主人档案要**消费** prime-memory 的只读 RPC（用户点名需求），
    // 所以禁的不再是"碰它的端点"，而是"散落式消费"：契约形状只许收在 client.ts 单文件，
    // 包引用与库直读仍是硬禁（那是把对方内部 schema 当自己依赖的开始）。
    // v0.8.18 边界变更（用户明确授权）：生涯提取需要**预先总结** L1 流程记忆，
    // 库直读收口到唯一文件 `../src/prime/l1-source.ts`（只读、表不在就空），其它处仍硬禁。
    const ALLOW_L1_SOURCE = '../src/prime/l1-source.ts';
    const ALLOW_PRIME_FACADE = '../src/prime/facade.ts';
    const ALLOW_PRIME_SYNC_HINT = '../src/prime/sync.ts';
    const PRIME_PKG = 'dsh-prime-memory';
    const offenders: string[] = [];
    const endpointUsers: string[] = [];
    for (const { file, code } of readSources()) {
      if (code.includes('~/.dsh/memory') && file !== ALLOW_L1_SOURCE) offenders.push(`${file} → ~/.dsh/memory`);
      if (code.includes(PRIME_PKG)) {
        if (file === ALLOW_PRIME_FACADE) {
          // v0.13.138（issue #5）：prime-memory 只读门面唯一合法 import 面，与 DRSC facade 同纪律。
          // 只许公开的 primeReadFacade()，不许子路径/内部模块/库文件名。
          expect(code).toContain('primeReadFacade');
          expect(code).not.toMatch(/dsh-prime-memory\/(?:lib|src|dist)|memory\.db/u);
        } else if (file === ALLOW_PRIME_SYNC_HINT) {
          // 唯一合法文案例外：401 分流提示必须报出包名让用户升级；不是读路径。
          const at = code.indexOf(PRIME_PKG);
          expect(code.slice(Math.max(0, at - 24), at + PRIME_PKG.length + 24)).toContain('升级 dsh-prime-memory 启用进程内门面');
          expect(code).not.toMatch(/dsh-prime-memory\/(?:lib|src|dist)|memory\.db/u);
        } else if (file !== ALLOW_L1_SOURCE) {
          offenders.push(`${file} → ${PRIME_PKG}`);
        }
      }
      if (code.includes('dsh-memory/') && file !== '../src/prime/client.ts') endpointUsers.push(file);
    }
    expect(offenders).toEqual([]);
    expect(endpointUsers).toEqual([]);
    // 正向断言：唯一消费面确实在 client.ts（否则"收口"会变成"根本没接线"的假绿）
    expect(readSources().some(({ file, code }) => file === '../src/prime/client.ts' && code.includes('dsh-memory/'))).toBe(true);
    // 正向断言：L1 只读桥只在收口文件里出现（且有真实库路径与表名）
    const l1Source = readSources().find(({ file }) => file === ALLOW_L1_SOURCE);
    expect(l1Source?.code).toContain("'~/.dsh/memory/memory.db'");
    expect(l1Source?.code).toContain('l1_records');
  });

  it('不直读 DRSC 的库文件（只走它的 op 面）', () => {
    const offenders = readSources()
      .filter(({ code }) => /projection\.db|dsh-reference-session-collector[^']*(db|sqlite)/u.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
    // 唯一的 collector 字面量只能是 API 路径——但 v0.3.3 起有一个合法例外：
    // copy.ts 的缺席指引文案（drscHint.guide）必须报出包名才能让用户复制命令；
    // 它是纯文案面不是读路径，读代码面的纪律不变。
    const apiOnly = readSources().filter(({ body }) => body.includes('dsh-reference-session-collector'));
    for (const { file, body } of apiOnly) {
      if (file === '../client/src/copy.ts') {
        expect(body).toContain('dsh plugin add dsh-reference-session-collector');
        continue;
      }
      // v0.13.136：进程内只读门面的唯一合法 import 面（collector 0.2.5+ 的 drsReadFacade）。
      // 它仍是公开读面（同 HTTP 字段），不许出现子路径/内部模块或库文件名。
      if (file === '../src/drsc/facade.ts') {
        expect(body).toContain('drsReadFacade');
        expect(body).not.toMatch(/dsh-reference-session-collector\/(?:lib|src|dist)|projection\.db|sqlite/u);
        continue;
      }
      expect(body, file).toContain('/api/dsh-reference-session-collector');
    }
  });

  it('spirit 自己不维护会话索引（会话列表是 DRSC 的地盘）', () => {
    const offenders = readSources().filter(({ code }) => /CREATE TABLE[^;]*sessions/u.test(code)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('事务表禁入情绪派生路：deriveMood 输入链与卡装配都不读 txn_entry（G15 同族 · Phase 4 T4.3）', () => {
    /**
     * deriveMood 的条目来自 `deps.recentEntries` = `store.recent()`，指纹的近因段同源。
     * 只要这条链上有文件 SELECT ... FROM txn_entry，事务行就会泄进情绪派生与注入指纹——
     * 那是把 LLM 衍生物当人格状态输入（G15 红线）。事务段唯一合法入口是 renderCard 的
     * `transaction` 字符串参（由 spirit 编排层读 card_line 后传入），不是渲染层直连 store。
     */
    const derivePath = ['../src/slot/derive.ts', '../src/store/experience.ts', '../src/recall/recent.ts', '../src/recall/history.ts'];
    for (const rel of derivePath) {
      const { code } = readSources().find((s) => s.file === rel)!;
      expect(code, `${rel} 不得读 txn_entry`).not.toContain('txn_entry');
      expect(code, `${rel} 不得直连事务 store`).not.toMatch(/store\/transaction/u);
    }
    // 渲染层保持解耦：拿 card_line 字符串，不 import 事务 store。
    const render = readSources().find((s) => s.file === '../src/slot/render.ts')!;
    expect(render.code).not.toMatch(/store\/transaction|txn_entry/u);
    // 正向对敲：事务表确实只被事务轨自己与注入读面引用（否则上面四条会是"根本没这张表"的假绿）。
    expect(readSources().some(({ file, code }) => file === '../src/store/transaction.ts' && code.includes('txn_entry'))).toBe(true);
  });

  it('本体层隔离（Phase A · TA.6）：情绪轨名单⊇事务轨 · recent()可见面不读本体表 · ruminate batchIds 不掺本体 id', () => {
    /**
     * 三条泛扫，都不靠固定文件名（新增 ontology/*.ts 不会天然绕过）：
     * (a) 情绪轨禁读面必须是事务轨的超集——情绪判定绝不比事务轨松（多禁 assistantText）。
     * (b) 任何读 experience 的文件（即 recent()/deriveMood 可见面）绝不同时也读本体表——
     *     否则本体行会泄进情绪派生/注入（G15 红线的新表变体）。
     * (c) ruminate 只从 experience 集 batchIds；混喂的 card_line 是字符串背景，本体表不得进它的源。
     */
    // (a) 名单超集
    for (const field of SEMANTIC_BANNED_FIELDS) {
      expect(STRUCTURED_BANNED_FIELDS, `情绪轨应同样禁 ${field}`).toContain(field);
    }
    expect(STRUCTURED_BANNED_FIELDS).toContain('assistantText');
    expect(SEMANTIC_BANNED_FIELDS, '事务轨允许带助手动作衍生物，故不禁 assistantText').not.toContain('assistantText');

    // (b) 泛扫：读 experience 的文件不得也读本体表
    const ontologyTables = ['entity', 'delivery_entity', 'entity_edge', 'task', 'task_delivery', 'evaluation'];
    for (const { file, code } of readSources()) {
      if (!/FROM\s+experience\b/u.test(code)) continue;
      for (const t of ontologyTables) {
        expect(code, `${file} 读 experience 又读本体表 ${t}（会泄进情绪/注入可见面）`).not.toMatch(new RegExp(`FROM\\s+${t}\\b`, 'u'));
      }
    }

    // (c) ruminate 不引用任何本体表（batchIds 只接地 experience）
    const rumi = readSources().find((s) => s.file === '../src/distill/ruminate.ts')!;
    for (const t of ontologyTables) {
      expect(rumi.code, `ruminate 不得引用本体表 ${t}`).not.toMatch(new RegExp(`\\b${t}\\b`, 'u'));
    }
  });
});

describe('task_7.4 / 7.5 请求形状与零副作用', () => {
  /** 最小宿主桩：只收集 handler，不拉真宿主；库走内存降级（消息形状与库无关）。 */
  function makeHost(cfg: Partial<SpiritConfig> = {}, hook: { isAborted?: (payload: unknown) => boolean } = {}) {
    const base = structuredClone(SPIRIT_DEFAULTS);
    const merged: SpiritConfig = { ...base, ...cfg, live: { ...base.live, ...(cfg.live ?? {}) } };
    const handlers: Record<string, (payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>> = {};
    const ctx = {
      on: (name: string, handler: (payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>) => {
        handlers[name] = handler;
      },
    } as unknown as Parameters<typeof registerCardPreStep>[0];
    const store = new ExperienceStore({ db: null, logger });
    const watcher = new TurnWatcher({ gapThresholdMs: 180_000 });
    const modes = {
      isOff: () => false,
      isBypass: () => false,
      set: () => true,
    } as unknown as SessionModeStore;
    const spirit = new Spirit(
      {
        cfg: () => merged,
        live: () => merged.live,
        store,
        watcher,
        modes,
        history: { store },
        logger,
        recentEntries: (sid, k) => store.recent(sid, k),
        previousEntries: () => [],
      },
      DEFAULT_PERSONA,
    );
    registerCardPreStep(ctx, {
      spirit,
      logger,
      ownerOf: () => 's1',
      isSubagent: () => false,
      sessionIdOf: () => 's1',
      workspaceIdOf: () => 'w1',
      ...hook,
    });
    return { handlers, store };
  }

  it('关到最小时：返回的就是 next() 原对象（同一引用，零副作用）', async () => {
    const { handlers } = makeHost({ enabled: false });
    const original = { kind: 'enter' as const, messages: [userMsg('继续')] };
    const out = await handlers['agent/pre-step']?.({ agent: { id: 'a1' } }, async () => original);
    expect(out).toBe(original);
  });

  it('预算装不下那一轮：hook 交回的就是 next() 原对象，且任何路径都不造空 messages', async () => {
    /**
     * 用 `budget` 而不是 `unchanged` 做样本：指纹只在**生效确认后**才提交（未确认不压制重发，
     * 那有自己的一条用例），所以在无会话事件的真桩里 `unchanged` 根本不会触发——
     * 拿它做断言会测到一个永远走不到的分支。预算卡到 8 字节则必定走 passthrough。
     */
    const tiny = structuredClone(SPIRIT_DEFAULTS);
    // 改 live 而不是部署面：effectiveCfg 会用 live.cardMaxBytes 盖掉 card.maxBytes
    //（本例正好把这条映射顺带验了）
    tiny.live.cardMaxBytes = 8;
    const { handlers } = makeHost(tiny);
    const original = { kind: 'enter' as const, messages: [userMsg('这一轮装不下卡')] };
    const out = await handlers['agent/pre-step']?.({ agent: { id: 'a1' } }, async () => original);
    expect(out).toBe(original);
    // 不注入时也不得把消息数组清空（空 messages 会让用户轮从会话里直接消失）
    const messages = (out as { messages?: unknown[] }).messages ?? [];
    expect(messages.length).toBeGreaterThan(0);
  });

  it('门 7 已被取消的一轮：原样退回 next() 的决定且不记录（注入依赖置真）', async () => {
    const { handlers, store } = makeHost({}, { isAborted: () => true });
    const original = { kind: 'enter' as const, messages: [userMsg('跑到一半被停了')] };
    const out = await handlers['agent/pre-step']?.({ agent: { id: 'a1' }, signal: { aborted: true } }, async () => original);
    expect(out).toBe(original);
    expect(store.count('s1')).toBe(0);
  });

  it('门 7 缺省判据就是真宿主形状（payload.signal.aborted）', async () => {
    // 不传 isAborted 时走缺省实现：那才是真宿主上跑的那条，形状写错就是门 7 形同虚设
    const { handlers, store } = makeHost();
    const original = { kind: 'enter' as const, messages: [userMsg('被取消的一轮')] };
    const cancelled = await handlers['agent/pre-step']?.({ agent: { id: 'a1' }, signal: { aborted: true } }, async () => original);
    expect(cancelled).toBe(original);
    expect(store.count('s1')).toBe(0);
    const normal = await handlers['agent/pre-step']?.({ agent: { id: 'a1' } }, async () => original);
    expect(normal).not.toBe(original);
  });

  it('同机双注入插件：两家卡同时完整在场，每轮新增字节 = 两家之和', async () => {
    /**
     * 真机上拿不到这个场景：姊妹包的记录只能由 L0→L1 蒸馏产生（需真 LLM 与嵌入），
     * mock provider 下它无东西可注入。但这条断言要守的其实是**组合性质**：
     * 我们拿到的 `decision.messages` 必须逐条原样交回去，所以排在链上任何位置
     * 都不会顶掉别家；而别家前置也不能把我们挤到后面去。这里把两家接成同一条链量。
     */
    const { handlers } = makeHost();
    const ours = handlers['agent/pre-step'];
    expect(ours).toBeDefined();
    const sisterRow = createUserMessage({
      content: [{ type: 'text', text: '<relevant-memories>\n召回：投递相关的事\n</relevant-memories>' }],
      source: { kind: 'plugin:memory', form: 'recall' } as never,
    });
    // 姊妹插件的监听器：前置自己的一行（它就是 prime-memory 在 recall.ts 里的做法）
    const sister = async (payload: unknown, next: () => Promise<Record<string, unknown>>): Promise<unknown> => {
      const d = await next();
      const messages = (d['messages'] as unknown[]) ?? [];
      return { kind: 'enter', messages: [sisterRow, ...messages] };
    };
    const original = { kind: 'enter' as const, messages: [userMsg('投递那件事今天不动')] };
    // 链序：姊妹先跑 → 我们后跑（我们看到的 decision 已含它那一行）
    const chained = (await ours?.({ agent: { id: 'a1' } }, async () => sister(payload0, async () => original))) as {
      messages: Array<{ content?: Array<{ text?: string }> }>;
    };
    const texts = chained.messages.flatMap((m) => (m.content ?? []).map((b) => b.text ?? ''));
    const sisterHits = texts.filter((t) => t.includes('<relevant-memories>'));
    const spiritHits = texts.filter((t) => t.includes('角色体验快照'));
    // 两家各一行、都没被截断（原文完整在场）
    expect(sisterHits).toHaveLength(1);
    expect(sisterHits[0]).toBe('<relevant-memories>\n召回：投递相关的事\n</relevant-memories>');
    expect(spiritHits).toHaveLength(1);
    // 我们仍在尾部（离生成点最近），不被前置行顶位
    expect(texts[texts.length - 1]).toContain('角色体验快照');
    // 每轮新增字节 = 两家预算之和（不隐藏双计，也不互相挤掉）
    const bytes = (t: string): number => Buffer.byteLength(t, 'utf8');
    // 按块读 text 再量字节：两边消息类型不同（chained 是宽形状、original 是宿主的
    // ContentBlock 只读数组），所以入参开成 `readonly unknown[]`，靠 `typeof` 收窄。
    const textBytes = (messages: readonly { content?: readonly unknown[] }[]): number =>
      messages.reduce<number>((acc, m) => acc + (m.content ?? []).reduce<number>((a, blk) => {
        const raw = (blk as { text?: unknown }).text;
        return a + bytes(typeof raw === 'string' ? raw : '');
      }, 0), 0);
    expect(textBytes(chained.messages) - textBytes(original.messages))
      .toBe(bytes(sisterHits[0] ?? '') + bytes(spiritHits[0] ?? ''));
  });

  it('注入时：原消息逐条保持引用不变，只在尾部追加一条', async () => {
    const { handlers } = makeHost();
    const a = userMsg('第一条');
    const b = userMsg('第二条');
    const original = { kind: 'enter' as const, messages: [a, b] };
    const out = (await handlers['agent/pre-step']?.({ agent: { id: 'a1' } }, async () => original)) as {
      kind: string;
      messages: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>;
    };
    expect(out.kind).toBe('enter');
    expect(out.messages.length).toBeGreaterThanOrEqual(2);
    expect(out.messages[0]).toBe(a);
    expect(out.messages[1]).toBe(b);
    if (out.messages.length === 3) {
      const card = out.messages[2];
      expect(card?.role).toBe('user');
      const blocks = card?.content ?? [];
      expect(blocks.length).toBe(1);
      expect(blocks[0]?.type).toBe('text');
      expect((blocks[0]?.text ?? '').length).toBeGreaterThan(0);
      // 绝不携带工具块：那才是踩 400（tool_use 无 tool_result）的形状
      expect(blocks.some((block) => block.type !== 'text')).toBe(false);
      // 不设 startsRequestSeries（它会强制系统提示重新准入并打断请求系列）
      expect((out as Record<string, unknown>)['startsRequestSeries']).toBeUndefined();
    }
  });

  it('连续 5 轮：每轮最多新增一条注入行，且不改动历史消息', async () => {
    const { handlers } = makeHost();
    let prior: Array<unknown> = [];
    for (let i = 0; i < 5; i += 1) {
      const fresh = userMsg(`第 ${i} 轮`);
      const original = { kind: 'enter' as const, messages: [fresh] };
      const out = (await handlers['agent/pre-step']?.({ agent: { id: 'a1' } }, async () => original)) as { messages: unknown[] };
      expect(out.messages.length).toBeLessThanOrEqual(2);
      expect(out.messages[0]).toBe(fresh);
      // 上一轮的消息对象不许被就地修改（history 里出现"同一 id 内容变了"是最难查的）
      for (const kept of prior) expect(out.messages).not.toContain(kept);
      prior = [fresh];
    }
  });
});

describe('task_7.7 包体与依赖口径', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
    dependencies: Record<string, string>;
    files: string[];
  };

  it('运行时依赖只有 schemastery（无 jieba / sqlite-vec / undici 等原生或重依赖）', () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@deepseek-ai/schemastery']);
  });

  it('files 白名单不含截图资产（展示型图片不进包）', () => {
    expect(pkg.files).toContain('dist');
    expect(pkg.files).not.toContain('screenshots.json');
  });
});

describe('contract 面完整（五方对齐的剩余腿）', () => {
  it('每个声明的端点都能被分发到（不返回 unknown endpoint）', async () => {
    const deps = makeDeps();
    for (const op of SPIRIT_OPS) {
      const result = await handleEndpoint(`dsh-spirit/${op}`, { sessionId: 'nope' }, deps);
      // 允许业务性 no-session / bad-request，但不能是"这个端点我根本不认识"
      if (!result.ok) expect(result.error.code, op).not.toBe('not-found');
    }
  });

  it('journal-export 的路径注入面被拒，且缺省 dryRun 不写盘', async () => {
    const deps = makeDeps();
    const bad = await handleEndpoint('dsh-spirit/journal-export', { sessionId: 's1', dirName: '../escape' }, deps);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('bad-request');
    const dry = await handleEndpoint('dsh-spirit/journal-export', { sessionId: 's1' }, deps);
    expect(dry.ok).toBe(true);
    if (dry.ok) expect((dry.value as { dryRun?: boolean }).dryRun).toBe(true);
  });

  it('journal-tail 省略会话 ⇒ 退到**库里**最近一个（而不是注册表）', async () => {
    // 真宿主实测：面板把 stats 与 tail 串成一条链时，宿主重启后手记整块变空白——
    // 因为 stats 是内存注册表。条目在库里，默认视图就必须能从库里选会话。
    const store = new ExperienceStore({ db: null, logger });
    store.append(
      { id: 'e1', sessionId: 's-old', workspaceId: 'w1', turnSeq: 1, tsMs: 1_000, personaRevision: 1 },
      { trigger: TRIGGER_TOOL_FAILURE, notice: 'environment', reaction: 'mild', text: '手边的动作没成。', fact: {}, lane: LANE_LIVE },
    );
    const deps = makeDeps({ store });
    const omitted = await handleEndpoint('dsh-spirit/journal-tail', {}, deps);
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect((omitted.value as { sessionId: string }).sessionId).toBe('s-old');
    const empty = await handleEndpoint('dsh-spirit/journal-tail', {}, makeDeps({ store: new ExperienceStore({ db: null, logger }) }));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe('no-session');
  });

  it('host 白名单与契约端点逐项一致（漏一条 = 面板功能静默 404）', () => {
    expect([...SPIRIT_RPC_METHODS].sort()).toEqual([...SPIRIT_OPS].sort());
  });

  it('defaults ⇄ schema ⇄ live 三面键集一致', () => {
    const flat = (value: unknown, prefix = ''): string[] =>
      value === null || typeof value !== 'object' || Array.isArray(value)
        ? [prefix]
        : Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => flat(v, prefix === '' ? k : `${prefix}.${k}`));
    expect(flat(SPIRIT_DEFAULTS).sort()).toEqual([...SCHEMA_FIELD_KEYS].sort());
  });
});

describe('task_7.9 路由根两腿对敲', () => {
  /**
   * 真机实测踩到的坑：`/${PREFIX.replace(/\/$/, '')}rpc` 把尾斜杠剥掉后直接粘了
   * `rpc`，路由挂到了 `/dsh-spiritrpc`。而浏览器半 fetch 的是 `/dsh-spirit/rpc/…`，
   * 于是单测全绿（测的是 handleEndpoint，不经 URL）但真机拿到的是**宿主 404**。
   * 所以这一组断言只守一件事：两腿共用一个常量，且没人再写第二份字面量。
   */
  it('路由根就是 /dsh-spirit/rpc（拼接式回归即红）', () => {
    expect(SPIRIT_RPC_ROUTE).toBe('/dsh-spirit/rpc');
  });

  it('两半的代码里都不存在第二份路由字面量（只允许共享常量）', () => {
    const read = (rel: string): string =>
      stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'));
    expect(read('../client/src/rpc.ts')).toContain('SPIRIT_RPC_ROUTE');
    for (const rel of ['../client/src/rpc.ts', '../src/rpc.ts']) {
      expect(read(rel), rel).not.toContain('/dsh-spirit/rpc');
    }
  });

  it('每个端点拼出的 URL 能被宿主同一条切片逻辑解回短方法名', () => {
    for (const method of SPIRIT_RPC_METHODS) {
      const url = `${SPIRIT_RPC_ROUTE}/${method}`;
      expect(url.slice(SPIRIT_RPC_ROUTE.length + 1)).toBe(method);
      expect(SPIRIT_RPC_METHODS).toContain(url.slice(SPIRIT_RPC_ROUTE.length + 1));
    }
  });
});

describe('task_7.10 checklist 审计补闸', () => {
  /**
   * 这一组是“逐条对 checklist 时照出来的缺口”：实现都在，但**没人守**。
   * 没闸的不变式等于没有不变式——下一次改动静默推翻它时不会有任何地方报错。
   */
  it("扫描集非空（挡住“前缀不匹配 ⇒ 空转通过”的假绿闸）", () => {
    const sources = readSources();
    expect(sources.filter(({ file }) => file.startsWith('../src/')).length).toBeGreaterThan(15);
    expect(sources.filter(({ file }) => file.startsWith('../client/src/')).length).toBeGreaterThan(3);
  });

  it('注入构造绝不署 kind:user（否则冒充用户轮次 + 被同机 L0 蒸馏）', () => {
    // 豁免一处：distill/llm.ts 的 kind:'user' 是**蒸馏调用的模型 API 输入消息**（发给 llm 服务的
    // 一次性请求），不是会话消息轨的注入——会话轨的冒充红线由 SPIRIT_SOURCE_KIND 单源把守不变。
    const offenders = readSources()
      .filter(({ file }) => file.startsWith('../src/') && file !== '../src/distill/llm.ts')
      .filter(({ code }) => /kind:\s*'user'/u.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
    // 署名必须走单源常量，而不是在某个角落重拼一份字面量
    const users = readSources().filter(({ file }) => file.startsWith('../src/') && file !== '../src/contract.ts');
    expect(users.some(({ code }) => code.includes('SPIRIT_SOURCE_KIND'))).toBe(true);
  });

  it('除单源定义处，代码里不得再写第二份 plugin:spirit 判据', () => {
    /**
     * 允许名单只有三处，各自都不是“判据”：
     * - `contract.ts`：常量定义处（单源）
     * - `util/self-source.ts`：判据本体
     * - `types.ts`：`declare module` 里的 MessageSourceMap **类型键**（必须写字面量，且它不参与运行期判定）
     */
    const allowed = ['../src/contract.ts', '../src/util/self-source.ts', '../src/types.ts'];
    const offenders = readSources()
      .filter(({ file }) => file.startsWith('../src/') && !allowed.includes(file))
      .filter(({ code }) => /['"]plugin:spirit['"]/u.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('条目主键只用 id，turn_seq 不参与任何键（重放/改写不会拿到另一行）', () => {
    const schema = readFileSync(fileURLToPath(new URL('../src/db/schema.ts', import.meta.url)), 'utf8');
    expect(schema).toMatch(/id\s+TEXT\s+PRIMARY KEY/u);
    // 任何 PRIMARY KEY / UNIQUE 行里出现 *_seq 就是拿轮次当身份
    const keyLines = schema.split('\n').filter((line) => /PRIMARY KEY|UNIQUE/iu.test(line));
    expect(keyLines.filter((line) => /_seq\b/u.test(line))).toEqual([]);
    expect(keyLines.length).toBeGreaterThan(0);
  });
});

describe('spirit-sea-admin：写面收敛与风格纪律实闸', () => {
  /**
   * G1：把 schema.ts 头注里声称的「无-UPDATE 豁免闸」从纸面落成实闸。
   * experience 是可回滚真源：只有四个标记列能被原地覆写（取代/时间戳/★打分/藏起），
   * 正文与派生分（text/fact/salience/gist/trigger/notice）要变只能插新行——
   * 编辑走 reviseEntry（插新行+旧行置 superseded_by），绝不 UPDATE 正文。
   */
  it('G1 UPDATE experience 的列白名单：只许 superseded_by/updated_at/feedback_score/hidden_at', () => {
    const allowed = new Set(['superseded_by', 'updated_at', 'feedback_score', 'hidden_at']);
    const offenders: string[] = [];
    for (const { file, code } of readSources()) {
      if (!file.startsWith('../src/')) continue;
      // 抓 UPDATE experience SET … WHERE 之间的列名清单（语句全部是本仓字面量，零拼接）
      for (const m of code.matchAll(/UPDATE\s+experience\s+SET\s+([\s\S]*?)\s+WHERE/gu)) {
        for (const part of (m[1] ?? '').split(',')) {
          const col = part.trim().match(/^([a-z_]+)\s*=/u)?.[1];
          if (col !== undefined && !allowed.has(col)) offenders.push(`${file} → UPDATE ${col}`);
          if (col === undefined && part.trim() !== '') offenders.push(`${file} → 无法解析的 SET 段: ${part.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // 防伪绿：扫描集里确实拓到了两条以上已知写面（supersede 与 setFeedback）
    const seen = readSources().filter(({ file, code }) =>
      file.startsWith('../src/') && /UPDATE\s+experience\s+SET/u.test(code));
    expect(seen.length).toBeGreaterThanOrEqual(1);
  });

  /**
   * G10：契约在、UI 没了——门禁不会替你把关可达性。
   * v0.3.3 三 op（experience-feedback 迁去翻阅 tab、settings-set/journal-export 留卡内）；
   * v0.5 加本体五查询（实体图/实体查询/任务列/任务详情/反馈列表）——「翻阅·本体」面靠它们，引用消失即红。
   */
  it('G10 UI 可达性：设置/导出/反馈/本体五查询 op 在 client 源码有引用', () => {
    const required = ['settings-set', 'journal-export', 'experience-feedback', 'entity-graph', 'entity-lookup', 'task-list', 'task-detail', 'evaluation-list'];
    const clientCode = readSources()
      .filter(({ file }) => file.startsWith('../client/src/'))
      .map(({ code }) => code)
      .join('\n');
    for (const op of required) expect(clientCode.includes(`'${op}'`), op).toBe(true);
  });

  /**
   * R5 拟人化风格闸：项目以 DeepSeek 拟人化为目标，新机制文案统一鱼的第一人称行为语言。
   * 只约束新前缀键（rec / dream / drscHint 三族）——既有键里「任务推进」是用户定过的
   * 在意面 label，不在射程；新文案里出现机械词（批处理/批量/作业/退场/废弃/物理删除）即红。
   */
  it('R5 新前缀文案禁机械词（拟人化风格纪律）', () => {
    const banned = ['批处理', '批量', '作业', '退场', '废弃', '物理删除'];
    const zh = readFileSync(fileURLToPath(new URL('../client/src/copy.ts', import.meta.url)), 'utf8');
    const offenders: string[] = [];
    for (const m of zh.matchAll(/\b(?:rec|dream|drscHint|sleep|topic|causal)\.\w+:\s*'([^']*)'/gu)) {
      for (const word of banned) {
        if ((m[1] ?? '').includes(word)) offenders.push(`${m[0].slice(0, 40)} → ${word}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('spirit-memory-ladder：长觉阶梯实闸（G11/G13/G15/G20/G24）', () => {
  /**
   * G15 结构版：注入链的输入面只认工作记忆。
   * 蒸馏产物（topic/insight/causal_edge/sleep_run）是 action_bias 定性——调研拓出的硬阻断：
   * 只要蒸馏行进了 recent()/deriveMood 的可见面，注入指纹每轮变、卡片每轮重发，
   * 而现有门禁全绿（条数闸不数内容）。行为版在 ruminate.test（蒸完整轮后指纹逐字不变）。
   */
  it('G15 注入链文件不得 import 蒸馏派生模块', () => {
    const injectionFiles = readSources()
      .filter(({ file }) =>
        file.startsWith('../src/') &&
        /spirit\.ts$|hooks\/[\w-]+\.ts$|slot\/[\w-]+\.ts$|recall\/[\w-]+\.ts$|experience\/[\w-]+\.ts$/u.test(file));
    const bannedImport = /from\s*'[^']*(?:topics|insights|edges|ruminate)\.js'|from\s*'[^']*embed\//u;
    const offenders = injectionFiles.filter(({ code }) => bannedImport.test(code)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  /**
   * G11 出站面收口：解耦闸只防跨插件越界，不防对全互联网越界（调研发现）。
   * 非 loopback 目标的 fetch 只能出现在点名文件里（embed/remote.ts 是预留位，长觉阶梯启用前不该有第四处）。
   */
  it('G11 fetch 调用点白名单收口', () => {
    const allowed = ['../src/drsc/client.ts', '../src/prime/client.ts', '../src/embed/remote.ts'];
    const offenders = readSources()
      .filter(({ file, code }) => file.startsWith('../src/') && !allowed.includes(file) && /\bfetch\s*\(/u.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  /**
   * G13 fail-closed：模型路由解析失败绝不隐式改选（账单+隐私+可解释性三重不可接受）。
   * distill 目录一旦存在：①必须有 NoDistillRouteError（正向断言防伪绿）；②不得出现退默认模型的分支形状。
   */
  it('G13 distill 路不存退默认模型分支', () => {
    const distillFiles = readSources().filter(({ file }) => file.startsWith('../src/distill/'));
    if (distillFiles.length === 0) return; // 未落地：空集绿（落地后本断言自动获得内容）
    expect(distillFiles.some(({ code }) => code.includes('NoDistillRouteError'))).toBe(true);
    const offenders = distillFiles
      .filter(({ code }) => /fallback\w*model|defaultModel\s*\?\?|退到?默认/u.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  /**
   * G20 数据出境：蒸馏 prompt 只吃查表产物（text/gist/结构化 fact），用户原文是红线——
   * capture.userSnippet 缺省关的隐私承诺不能被 prompt 绕过（quote 三硬约束同族）。
   */
  it('G20 prompts 构造不得引用 quote', () => {
    const prompts = readSources().filter(({ file }) => /src\/distill\/prompts\.ts$/u.test(file));
    for (const { code } of prompts) expect(code).not.toMatch(/\bquote\b/u);
  });

  /**
   * G24 凭据零落日志/零回显：apiKey 是 spirit 的首份凭据（部署面），
   * 不进 settings-get 响应、不进日志行；rpc.ts 的「没有密钥类数据」注释已同步改为准确表述。
   */
  it('G24 apiKey 不进 settings-get 响应、不落日志', () => {
    const rpcCode = stripComments(readFileSync(fileURLToPath(new URL('../src/rpc.ts', import.meta.url)), 'utf8'));
    const settingsBlock = rpcCode.slice(rpcCode.indexOf("case 'settings-get'"), rpcCode.indexOf("case 'sea-graph'"));
    expect(settingsBlock).not.toContain('apiKey');
    const loggerOffenders = readSources()
      .filter(({ file, code }) => file.startsWith('../src/') && /logger\.\w+\([^)]*apiKey(?!\s*[:?])[^)]*\)/u.test(code) && !code.includes('是否已配置'))
      .map(({ file }) => file);
    expect(loggerOffenders).toEqual([]);
  });
});

/** 造一条宿主形状的用户消息（与真实 createUserMessage 同一条路径，不自己拼字面量）。 */
function userMsg(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' } as never,
  });
}

/**
 * 工具面分工闸（B-2）：`spirit_memory` 与上游 `memory_add` 语义重叠——
 * 描述里必须把“知识性归上游”写在前面，且同时点名两个工具名，
 * 否则模型在“该记哪”上没有任何线索，双写风险会静默回来。
 */
describe('工具面分工（B-2）', () => {
  it('spirit_memory 描述声明边界并点名 memory_search / spirit_memory', () => {
    const code = readFileSync(new URL('../src/tools/memory.ts', import.meta.url), 'utf8');
    expect(code).toContain('只写生涯账');
    expect(code).toContain('memory_search');
    expect(code).toContain('spirit_memory');
  });
});
