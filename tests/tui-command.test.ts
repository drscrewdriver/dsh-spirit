/**
 * `/spirit` 终端面（dsh-tui 斜杠命令）：src/tui-command.ts。
 *
 * 契约：单行 <=100、总行 <=40、无 ANSI、--json 单行。正反成对：每个子命令的正例 +
 * 缺参/未知子命令/无记录的错误面，另测行宽与总行裁切、注册面缺 commands 服务时静默跳过。
 */
import { describe, expect, it } from 'vitest';

import {
  clip,
  registerSpiritCommand,
  renderLines,
  runSpiritCommand,
  type SpiritCommandDeps,
  type SpiritRow,
} from '../src/tui-command.js';

const TS = 1_700_000_000_000;

function deps(over: Partial<SpiritCommandDeps> = {}): SpiritCommandDeps {
  return {
    status: () => ({ db: true, entries: 0, ledger: 0, latest: null, session: null }),
    recent: () => [],
    recall: () => [],
    entity: () => [],
    txn: () => [],
    echo: () => ({ total: 0, segments: [], steps: 0 }),
    ...over,
  };
}

describe('行宽与总行裁切（契约 100 / 40）', () => {
  it('clip：换行折成空格、超宽截断加省略号', () => {
    expect(clip('a\nb\r\nc')).toBe('a b c');
    const long = 'x'.repeat(120);
    const clipped = clip(long);
    expect(clipped).toHaveLength(100);
    expect(clipped.endsWith('…')).toBe(true);
    expect(clip('  尾巴空白  ')).toBe('  尾巴空白');
  });

  it('renderLines：超过 40 行时留 39 行 + 一行提示（总数仍是 40）', () => {
    const lines = Array.from({ length: 45 }, (_v, i) => `L${String(i)}`);
    const rendered = renderLines(lines);
    const out = rendered.split('\n');
    expect(out).toHaveLength(40);
    expect(out.at(-1)).toContain('还有 6 行');
  });

  it('renderLines：每行都不超过 100 列', () => {
    const lines = Array.from({ length: 45 }, () => 'y'.repeat(200));
    for (const line of renderLines(lines).split('\n')) expect(line.length).toBeLessThanOrEqual(100);
  });
});

describe('status', () => {
  it('无会话记录时给 next 提示；有记录时给注入计数', () => {
    const empty = runSpiritCommand('', deps({ status: () => ({ db: true, entries: 3, ledger: 2, latest: null, session: {} }) }));
    expect(empty.kind).toBe('success');
    expect(empty.text).toContain('体验 3 条');
    expect(empty.text).toContain('账本 2 条');
    expect(empty.text).toContain('尚无会话记录');

    const live = runSpiritCommand('status', deps({
      status: () => ({
        db: true, entries: 9, ledger: 4,
        latest: { agentId: 'agent-x', sessionId: 'session-abcdefgh' },
        session: { injectedTurns: 5, bypassedTurns: 1, offTurns: 0, confirmedTurns: 4, lastRecallHits: 2, lastCardBytes: 33 },
      }),
    }));
    expect(live.text).toContain('abcdefgh');
    expect(live.text).toContain('injected=5');
    expect(live.text).toContain('cardBytes=33');
  });

  it('库打不开时明说降级，并带 warning 行', () => {
    const r = runSpiritCommand('status', deps({
      status: () => ({ db: false, entries: 0, ledger: 0, latest: null, session: null, error: '无法确定 spirit 数据目录' }),
    }));
    expect(r.text).toContain('内存降级');
    expect(r.text).toContain('warning');
  });
});

describe('recent / recall / entity / txn / echo', () => {
  it('recent：空库给一句话；有行时按时间与 trigger 排版且不超宽', () => {
    expect(runSpiritCommand('recent', deps()).text).toContain('库里还没有体验条目');
    const rows: SpiritRow[] = [{ ts_ms: TS, trigger: '任务推进', text: 'x'.repeat(60) }];
    const r = runSpiritCommand('recent', deps({ recent: () => rows }));
    expect(r.text).toContain('最近 1 条');
    expect(r.text).toContain('2023-11-14 22:13');
    for (const line of r.text.split('\n')) expect(line.length).toBeLessThanOrEqual(100);
  });

  it('recent：--n / --all 透传给依赖（上限 40）', () => {
    let seen = 0;
    const d = deps({ recent: (limit) => { seen = limit; return []; } });
    runSpiritCommand('recent --n=20', d);
    expect(seen).toBe(20);
    runSpiritCommand('recent --all', d);
    expect(seen).toBe(40);
    runSpiritCommand('recent --n=999', d);
    expect(seen).toBe(40);
  });

  it('recall：缺关键词报错；命中时把词与条数写回', () => {
    const missing = runSpiritCommand('recall', deps());
    expect(missing.kind).toBe('error');
    expect(missing.text).toContain('缺少关键词');
    expect(runSpiritCommand('recall', deps()).text).toContain('/spirit recall <关键词>');

    let gotQuery = '';
    let gotLimit = 0;
    const r = runSpiritCommand('recall 投递脚本 --n=2', deps({
      recall: (query, limit) => { gotQuery = query; gotLimit = limit; return [{ ts_ms: TS, text: '命中内容' }]; },
    }));
    expect(gotQuery).toBe('投递脚本');
    expect(gotLimit).toBe(2);
    expect(r.text).toContain('命中 1 条');
    expect(runSpiritCommand('recall 没有命中', deps()).text).toContain('无命中');
  });

  it('entity：缺关键词报错；有行时给 kind / name / 权重', () => {
    expect(runSpiritCommand('entity', deps()).kind).toBe('error');
    const r = runSpiritCommand('entity link', deps({
      entity: () => [{ id: 'e1', kind: 'project', name: 'linkperry', importance: 42 }],
    }));
    expect(r.text).toContain('命中 1 个');
    expect(r.text).toContain('project');
    expect(r.text).toContain('linkperry');
    expect(r.text).toContain('w=42');
  });

  it('txn：空库给一句话；有行时用 summary 兜 card_line', () => {
    expect(runSpiritCommand('txn', deps()).text).toContain('还没有交付/事务记录');
    const r = runSpiritCommand('txn', deps({
      txn: () => [
        { ts_ms: TS, summary: '把投递脚本改好了', source_trust: 'structure_signal' },
        { ts_ms: TS, card_line: '只有 card_line 的行' },
      ],
    }));
    expect(r.text).toContain('最近 2 条');
    expect(r.text).toContain('把投递脚本改好了');
    expect(r.text).toContain('只有 card_line 的行');
  });

  it('echo：空时给 next 提示；有分段时过滤零计数段', () => {
    expect(runSpiritCommand('echo', deps()).text).toContain('还没有回响记录');
    const r = runSpiritCommand('echo', deps({
      echo: () => ({ total: 5, segments: [['warm', 3], ['miss', 0]], steps: 2, sessionId: 'sess-12345678' }),
    }));
    expect(r.text).toContain('共 5 条');
    expect(r.text).toContain('最近轮次 2');
    expect(r.text).toContain('12345678');
    expect(r.text).toContain('warm=3');
    expect(r.text).not.toContain('miss=');
  });
});

describe('--json 单行', () => {
  it('成功面：一行 JSON，data 是子命令的原始返回', () => {
    const r = runSpiritCommand('recent --json', deps());
    expect(r.kind).toBe('success');
    expect(r.text.split('\n')).toHaveLength(1);
    const body = JSON.parse(r.text) as { ok: boolean; cmd: string; data: { rows: number } };
    expect(body.ok).toBe(true);
    expect(body.cmd).toBe('spirit');
    expect(body.data.rows).toBe(0);
  });

  it('错误面：ok=false，错误消息是首行', () => {
    const r = runSpiritCommand('recall --json', deps());
    expect(r.kind).toBe('error');
    expect(r.text.split('\n')).toHaveLength(1);
    const body = JSON.parse(r.text) as { ok: boolean; error: { message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.message).toContain('缺少关键词');
  });
});

describe('help / 未知子命令', () => {
  it('help 与问号等价', () => {
    expect(runSpiritCommand('help', deps()).text).toContain('/spirit recall <q>');
    expect(runSpiritCommand('?', deps()).text).toContain('/spirit recent');
  });

  it('未知子命令 ⇒ 错误面 + next 提示', () => {
    const r = runSpiritCommand('nonsense', deps());
    expect(r.kind).toBe('error');
    expect(r.text).toContain('未知子命令');
    expect(r.text).toContain('/spirit help');
  });
});

describe('注册面', () => {
  it('有 commands 服务时注册 definition；handler 走纯函数入口', () => {
    const calls: unknown[] = [];
    const ctx = {
      commands: { register: (definition: unknown): void => { calls.push(definition); } },
    } as unknown as Parameters<typeof registerSpiritCommand>[0];
    registerSpiritCommand(ctx, deps());
    expect(calls).toHaveLength(1);
    const def = calls[0] as {
      definitionId: string;
      name: string;
      handler: (invocation: { rawInput?: string }) => { kind: string; text: string };
    };
    expect(def.definitionId).toBe('dsh-spirit');
    expect(def.name).toBe('spirit');
    expect(def.handler({ rawInput: 'help' }).kind).toBe('success');
    expect(def.handler({}).kind).toBe('success');
  });

  it('没有 commands 服务（老线）⇒ 静默跳过，不抛', () => {
    const bare = {} as unknown as Parameters<typeof registerSpiritCommand>[0];
    expect(() => registerSpiritCommand(bare, deps())).not.toThrow();
    const notAFunction = { commands: { register: 'nope' } } as unknown as Parameters<typeof registerSpiritCommand>[0];
    expect(() => registerSpiritCommand(notAFunction, deps())).not.toThrow();
  });
});
