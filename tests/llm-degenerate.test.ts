/**
 * 退化护栏（R3）:蒸馏输出质量判据 + 一次性降级重试。
 *
 * 为什么这组断言必须存在：旧实现只把"空输出"当失败，**有内容但坍缩**会原样交给
 * `parseJsonLoose` / `validateInduction`，解析失败即整轮长觉报废，同批消息下轮
 * 同样失败（白烧 token）。
 *
 * 判据样本与 dsh-prime-memory 的 `tests/llm-degenerate.test.ts` 逐条对齐（G-10），
 * 两仓各自实现、不抽公共包；改判据必须同步改两处期望值。
 */
import { describe, expect, it } from 'vitest';
import {
  DegenerateOutputError,
  createLlmChannel,
  describeDegenerate,
  isDegenerate,
  type LlmRuntimeLike,
} from '../src/distill/llm.js';

/** 单字坍缩（p=1）。 */
const COLLAPSE_ONE_CHAR = '样'.repeat(40);
/** 2 周期坍缩（p=2）。 */
const COLLAPSE_TWO_CYCLE = '照样'.repeat(12);
/**
 * 满屏换行：真实 memory.log 里的 `ault\n\n\n...` 形态。尾部留一个词是刻意的：
 * 通道层返回前会 `.trim()`，纯尾随换行会被裁掉，只剩 "ault"（退化成 too-short）。
 */
const NEWLINE_SOUP = 'ault' + '\n'.repeat(200) + 'tail';
/** 截断输出。 */
const TRUNCATED = 'compro';
/** 正常中文段落。 */
const NORMAL_PARAGRAPH =
  '当温度设为 0 时，模型走贪心解码；这意味着同样的输入会得到同样的输出。蒸馏是结构化抽取任务，可复现性比多样性更重要。';
/** 正常 JSON 数组（长觉归纳/碰撞裁决的真实输出形态）。 */
const NORMAL_JSON =
  '[{"content":"张三在 2026-09-06 参加 GraphX 联调","type":"episodic","priority":60},' +
  '{"content":"李四复核了温度参数的默认值","type":"work_fact","priority":50}]';

describe('退化判据：纯函数（与 prime-memory 用例表逐条对齐）', () => {
  it('G-1 单字坍缩 → true', () => {
    expect(isDegenerate(COLLAPSE_ONE_CHAR)).toBe(true);
    expect(describeDegenerate(COLLAPSE_ONE_CHAR).reason).toBe('repeat');
  });

  it('G-1b 2 周期坍缩（照样照样…）→ true', () => {
    expect(isDegenerate(COLLAPSE_TWO_CYCLE)).toBe(true);
    expect(describeDegenerate(COLLAPSE_TWO_CYCLE).reason).toBe('repeat');
  });

  it('G-2 满屏换行 → true', () => {
    expect(isDegenerate(NEWLINE_SOUP)).toBe(true);
    expect(describeDegenerate(NEWLINE_SOUP).reason).toBe('whitespace');
  });

  it('G-3 截断到 6 字符 → true', () => {
    expect(isDegenerate(TRUNCATED)).toBe(true);
    expect(describeDegenerate(TRUNCATED).reason).toBe('too-short');
  });

  it('G-4 正常中文段落 → false（不误伤）', () => {
    expect(isDegenerate(NORMAL_PARAGRAPH)).toBe(false);
  });

  it('G-5 正常 JSON 数组 → false', () => {
    expect(isDegenerate(NORMAL_JSON)).toBe(false);
  });

  it('格式性重复（Markdown 表格分隔行 / 长分隔线）→ false：只认内容坍缩，不认排版', () => {
    expect(isDegenerate('|---|'.repeat(8))).toBe(false);
    expect(isDegenerate('-'.repeat(40))).toBe(false);
    expect(isDegenerate('====='.repeat(8))).toBe(false);
  });
  it('最短合法 JSON（{} / []）不判退化：下游只要求可解析，不能误伤既有输出形态', () => {
    expect(isDegenerate('{}')).toBe(false);
    expect(isDegenerate('[]')).toBe(false);
    expect(isDegenerate('{"ok":true}')).toBe(false);
  });

  it('判据数值可读：detail 带阈值与实测值', () => {
    expect(describeDegenerate(COLLAPSE_ONE_CHAR).detail).toMatch(/周期 1 连续重复覆盖 \d+ 字符/);
    expect(describeDegenerate(NEWLINE_SOUP).detail).toMatch(/非空白占比 [\d.]+%/);
    expect(describeDegenerate(TRUNCATED).detail).toMatch(/有效字符 6/);
  });
});

interface FakeHost {
  llm: LlmRuntimeLike;
  args: Array<Record<string, unknown>>;
}

function fakeHost(texts: string[]): FakeHost {
  const args: Array<Record<string, unknown>> = [];
  let i = 0;
  const llm: LlmRuntimeLike = {
    stream(p) {
      args.push(p as unknown as Record<string, unknown>);
      const text = texts[Math.min(i, texts.length - 1)];
      i++;
      const t = text as string;
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text: t } };
        yield { type: 'usage', usage: { outputTokens: 120 } };
        yield { type: 'finish', reason: { kind: 'normal' } };
      })();
    },
  };
  return { llm, args };
}

function captureLogger(): { logger: { debug(): void; info(): void; warn(m: string): void; error(m: string): void }; warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    logger: { debug: () => {}, info: () => {}, warn: (m: string) => warns.push(m), error: (m: string) => warns.push(m) },
  };
}

const baseOpts = { route: { provider: 'p', model: 'm' }, system: 's', maxTokens: 64, timeoutMs: 5000 };

describe('通道层：一次性降级重试', () => {
  it('G-6 首轮退化 → 以 temperature 0 重发一次，第二次成功则返回结果', async () => {
    const { llm, args } = fakeHost([COLLAPSE_TWO_CYCLE, NORMAL_JSON]);
    const { logger, warns } = captureLogger();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    const out = await ch.complete({ ...baseOpts, user: '归纳', temperature: 0.3 });
    expect(out.text).toBe(NORMAL_JSON);
    expect(args).toHaveLength(2);
    expect(args[0]!['temperature']).toBe(0.3);
    expect(args[1]!['temperature']).toBe(0);
    // 重试成功必须留审计（措辞标"退化重试后成功"，不静默）
    expect(warns.some((w) => w.includes('退化重试后成功'))).toBe(true);
  });

  it('G-7 两轮都退化 → 抛错，错误文本含判据数值', async () => {
    const { llm } = fakeHost([COLLAPSE_ONE_CHAR, NEWLINE_SOUP]);
    const { logger } = captureLogger();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    const err = (await ch
      .complete({ ...baseOpts, user: '碰撞裁决', temperature: 0.3 })
      .catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(DegenerateOutputError);
    expect(err.message).toContain('退化');
    expect(err.message).toMatch(/非空白占比 [\d.]+%/);
    expect(err.message).toContain('首轮 repeat');
  });

  it('首轮已是 0 → 没有可换的采样，不重发，直接抛错', async () => {
    const { llm, args } = fakeHost([COLLAPSE_ONE_CHAR]);
    const { logger, warns } = captureLogger();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    await expect(ch.complete({ ...baseOpts, user: '归纳', temperature: 0 })).rejects.toBeInstanceOf(
      DegenerateOutputError,
    );
    expect(args).toHaveLength(1);
    expect(warns.some((w) => w.includes('无安全采样可换'))).toBe(true);
  });

  it('G-9 两处调用点（归纳 + 碰撞裁决）都受护栏保护：各自独立触发一次降级重试', async () => {
    // 归纳调用点
    const a = fakeHost([COLLAPSE_ONE_CHAR, NORMAL_JSON]);
    const la = captureLogger();
    const chA = createLlmChannel({ llm: () => a.llm, defaultModel: () => undefined, logger: la.logger });
    expect((await chA.complete({ ...baseOpts, user: '归纳 prompt', temperature: 0.3 })).text).toBe(NORMAL_JSON);
    expect(a.args).toHaveLength(2);
    // 碰撞裁决调用点
    const b = fakeHost([COLLAPSE_TWO_CYCLE, NORMAL_JSON]);
    const lb = captureLogger();
    const chB = createLlmChannel({ llm: () => b.llm, defaultModel: () => undefined, logger: lb.logger });
    expect((await chB.complete({ ...baseOpts, user: '碰撞裁决 prompt', temperature: 0.3 })).text).toBe(NORMAL_JSON);
    expect(b.args).toHaveLength(2);
    expect(b.args[1]!['temperature']).toBe(0);
  });

  it('温度未显式给（undefined，跟随端点默认）时仍可降级到 0', async () => {
    const { llm, args } = fakeHost([COLLAPSE_ONE_CHAR, NORMAL_JSON]);
    const { logger } = captureLogger();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    const out = await ch.complete({ ...baseOpts, user: 'u' });
    expect(out.text).toBe(NORMAL_JSON);
    expect('temperature' in args[0]!).toBe(false);
    expect(args[1]!['temperature']).toBe(0);
  });
});
