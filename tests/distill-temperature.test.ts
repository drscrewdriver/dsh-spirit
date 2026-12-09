/**
 * 蒸馏采样温度（distill.temperature）全链波及测试。
 *
 * 为什么这组断言必须存在：温度是"能不能出可解析 JSON"的生死线——退化端点上
 * 温度 > 0 会输出满屏重复坍缩文本，JSON 解析必失败，整轮长觉白烧 token。
 * 这条链上有几个容易写错、且写错后**静默**的判据：
 *
 * 1. 静态默认必须是 0（旧实现是硬编码的 0.2，就是故障源本身）；
 * 2. `0` 是合法温度，不能在任何一层被 truthiness 判据吃掉；
 * 3. live 哨兵必须是 -1 而不是 0，否则"跟随配置"和"我要 0"无法区分；
 * 4. 通道层必须是"undefined 才不发"，`temperature: 0` 要真的进请求体。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPIRIT_DEFAULTS, type SpiritConfig } from '../src/contract.js';
import { effectiveCfg, resolveLive } from '../src/config.js';
import { createLlmChannel, type LlmRuntimeLike } from '../src/distill/llm.js';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'spirit-temp-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;

describe('蒸馏温度：静态默认与 schema', () => {
  it('SPIRIT_DEFAULTS.distill.temperature = 0（旧实现硬编码 0.2）', () => {
    expect(SPIRIT_DEFAULTS.distill.temperature).toBe(0);
  });

  it('live 缺该键时读到 -1（跟随），不是 0', () => {
    expect(resolveLive({}).distillTemperature).toBe(-1);
  });

  it('live 写 0 时读回 0（0 不被当成"未设置"吃掉）', () => {
    expect(resolveLive({ distillTemperature: 0 }).distillTemperature).toBe(0);
  });

  it('live 写 0.3 时读回 0.3（小数不被 Math.floor 压平）', () => {
    expect(resolveLive({ distillTemperature: 0.3 }).distillTemperature).toBe(0.3);
  });

  it('越界值钳到 [-1, 2]', () => {
    expect(resolveLive({ distillTemperature: 9 }).distillTemperature).toBe(2);
    expect(resolveLive({ distillTemperature: -5 }).distillTemperature).toBe(-1);
  });
});

describe('蒸馏温度：effectiveCfg 注入', () => {
  const cfg = (): SpiritConfig => structuredClone(SPIRIT_DEFAULTS);

  it('live = -1（跟随）时保留静态值', () => {
    const c = cfg();
    c.distill.temperature = 0.7;
    const eff = effectiveCfg(c, { ...c.live, distillTemperature: -1 });
    expect(eff.distill.temperature).toBe(0.7);
  });

  it('live = 0 时注入 0（0 不被 truthiness 吃掉，核心断言）', () => {
    const c = cfg();
    c.distill.temperature = 0.9;
    const eff = effectiveCfg(c, { ...c.live, distillTemperature: 0 });
    expect(eff.distill.temperature).toBe(0);
  });

  it('live = 0.3 时注入 0.3', () => {
    const c = cfg();
    const eff = effectiveCfg(c, { ...c.live, distillTemperature: 0.3 });
    expect(eff.distill.temperature).toBe(0.3);
  });
});

describe('蒸馏温度：通道层真的把它发出去', () => {
  /** 捕获宿主 stream 收到的参数，不真的发请求。 */
  function capture(): { params: Array<Record<string, unknown>>; llm: LlmRuntimeLike } {
    const params: Array<Record<string, unknown>> = [];
    const llm: LlmRuntimeLike = {
      stream(p) {
        params.push(p as unknown as Record<string, unknown>);
        return (async function* () {
          yield { type: 'block-end', block: { type: 'text', text: '{}' } };
        })();
      },
    };
    return { params, llm };
  }

  it('temperature = 0 时请求体里带 temperature: 0（不是省略、不是 undefined）', async () => {
    const { params, llm } = capture();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    await ch.complete({
      route: { provider: 'p', model: 'm' },
      system: 's',
      user: 'u',
      maxTokens: 64,
      timeoutMs: 5_000,
      temperature: 0,
    });
    expect(params.length).toBe(1);
    expect(params[0]!['temperature']).toBe(0);
    expect('temperature' in params[0]!).toBe(true);
  });

  it('temperature = 0.3 时带 0.3', async () => {
    const { params, llm } = capture();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    await ch.complete({
      route: { provider: 'p', model: 'm' },
      system: 's',
      user: 'u',
      maxTokens: 64,
      timeoutMs: 5_000,
      temperature: 0.3,
    });
    expect(params[0]!['temperature']).toBe(0.3);
  });

  it('temperature 未给时请求体里**没有**该字段（交给端点默认，不发 undefined）', async () => {
    const { params, llm } = capture();
    const ch = createLlmChannel({ llm: () => llm, defaultModel: () => undefined, logger });
    await ch.complete({
      route: { provider: 'p', model: 'm' },
      system: 's',
      user: 'u',
      maxTokens: 64,
      timeoutMs: 5_000,
    });
    expect('temperature' in params[0]!).toBe(false);
  });
});
