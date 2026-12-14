/**
 * 近因衰减（单一实现点）：src/util/decay.ts。
 *
 * 正反成对：半衰期到点减半、地板 0.5 不把久远回忆彻底沉底、关闭档（halfLifeMs<=0）恒 1、
 * 时钟回拨不得把权重抬到 1 以上、陈旧边界相等不算。
 */
import { describe, expect, it } from 'vitest';

import { decayWeight, isStale } from '../src/util/decay.js';

const HOUR = 3_600_000;

describe('decayWeight：半衰期与地板', () => {
  it('同刻权重 1；一个半衰期后减半', () => {
    expect(decayWeight(1_000, 1_000, HOUR)).toBe(1);
    expect(decayWeight(0, HOUR, HOUR)).toBeCloseTo(0.5, 10);
  });

  it('地板 0.5：两个半衰期之后仍被托在 0.5（相关但久远的不彻底沉底）', () => {
    expect(decayWeight(0, 2 * HOUR, HOUR)).toBe(0.5);
    expect(decayWeight(0, 1_000 * HOUR, HOUR)).toBe(0.5);
  });

  it('单调不增：delta 越大权重只降不升', () => {
    let prev = Number.POSITIVE_INFINITY;
    for (const delta of [0, 1, 60_000, HOUR]) {
      const weight = decayWeight(0, delta, HOUR);
      expect(weight).toBeLessThanOrEqual(prev);
      prev = weight;
    }
  });

  it('未来时间（时钟回拨）按 delta=0 处理，不越界到 1 以上', () => {
    const weight = decayWeight(10 * HOUR, HOUR, HOUR);
    expect(weight).toBe(1);
    expect(weight).toBeLessThanOrEqual(1);
  });

  it('halfLifeMs<=0 / NaN ⇒ 关闭衰减（恒 1，不产生负指数）', () => {
    expect(decayWeight(0, 99 * HOUR, 0)).toBe(1);
    expect(decayWeight(0, 99 * HOUR, -1)).toBe(1);
    expect(decayWeight(0, 99 * HOUR, Number.NaN)).toBe(1);
  });
});

describe('isStale：陈旧判定与关闭档', () => {
  it('超过阈值才算陈旧（边界相等不算）', () => {
    expect(isStale(0, 1_000, 1_000)).toBe(false);
    expect(isStale(0, 1_001, 1_000)).toBe(true);
  });

  it('staleAfterMs<=0 / NaN ⇒ 永不陈旧', () => {
    expect(isStale(0, 10 * HOUR, 0)).toBe(false);
    expect(isStale(0, 10 * HOUR, -5)).toBe(false);
    expect(isStale(0, 10 * HOUR, Number.NaN)).toBe(false);
  });
});
