import { describe, expect, it } from 'vitest';

import {
  hitToCandidate,
  parseSessionAnchor,
  roleOfField,
  selectCandidates,
  sessionSourceRef,
  type RecallCandidate,
} from '../src/official/hits.js';

const base = { now: 1_000_000, halfLifeMs: 0, maxChars: 40, isOwnCard: (text: string) => text.includes('角色体验快照') };

describe('官方 field → 候选', () => {
  it('prompt→user，response→assistant；title/thinking/tool 字段不入叙事回忆', () => {
    expect(roleOfField('prompt')).toBe('user');
    expect(roleOfField('response')).toBe('assistant');
    expect(roleOfField('title')).toBeUndefined();
    expect(roleOfField('thinking')).toBeUndefined();
    expect(roleOfField('tool-call')).toBeUndefined();
  });

  it('新写锚点为 session:<id>:<seq>；命中片段先脱敏再截断', () => {
    const candidate = hitToCandidate(
      { sessionId: '会话A', seq: 7, field: 'response', snippet: '密钥 sk-proj-ABCDEFGHIJKLMNOP1234 结束', timeMs: 5, rank: 0 },
      base,
    );
    expect(candidate?.sourceRef).toBe('session:会话A:7');
    expect(candidate?.role).toBe('assistant');
    expect(candidate?.lane).toBe('drsc');
    expect(candidate?.excerpt).toContain('[REDACTED:API_KEY]');
    expect(candidate?.excerpt).not.toContain('sk-proj-ABCDEFGHIJKLMNOP1234');
    expect(candidate?.rankPrior).toBe(1);
  });

  it('自家卡文本被 isOwnCard 挡下；非叙事 field 返回 undefined', () => {
    expect(hitToCandidate({ sessionId: 's', seq: 1, field: 'prompt', snippet: '角色体验快照 混入', timeMs: 0, rank: 0 }, base)).toBeUndefined();
    expect(hitToCandidate({ sessionId: 's', seq: 1, field: 'title', snippet: '标题', timeMs: 0, rank: 0 }, base)).toBeUndefined();
  });

  it('rank 越小先验越大；同分按 sourceRef 稳定排序', () => {
    const a = hitToCandidate({ sessionId: 's', seq: 1, field: 'prompt', snippet: 'a', timeMs: 0, rank: 0 }, base)!;
    const b = hitToCandidate({ sessionId: 's', seq: 2, field: 'prompt', snippet: 'b', timeMs: 0, rank: 1 }, base)!;
    expect(a.rankPrior).toBeGreaterThan(b.rankPrior);
    const picked = selectCandidates([{ ...b, rankPrior: 1 }, { ...a, rankPrior: 1 }], { now: base.now, halfLifeMs: 0 }, 2);
    expect(picked.map((c) => c.sourceRef)).toEqual([sessionSourceRef('s', 1), sessionSourceRef('s', 2)]);
  });
});

describe('锚点兼容读取', () => {
  it('session: 与历史 drsc: 都能解析', () => {
    expect(parseSessionAnchor('session:s1:9')).toEqual({ sessionId: 's1', seq: 9, legacy: false });
    expect(parseSessionAnchor('drsc:s1:9')).toEqual({ sessionId: 's1', seq: 9, legacy: true });
    expect(parseSessionAnchor('session:a:b:12')).toEqual({ sessionId: 'a:b', seq: 12, legacy: false });
  });

  it('非法锚点返回 undefined（前缀/序号/缺段）', () => {
    for (const bad of ['session:s1', 'session:s1:-1', 'session:s1:x', 'spirit:1', 'drsc::3', ':5']) {
      expect(parseSessionAnchor(bad), bad).toBeUndefined();
    }
  });
});

describe('decayWeight 与近因', () => {
  it('halfLifeMs<=0 关闭衰减且返回 1；未来时间戳不倒挂', () => {
    const c: RecallCandidate = { sourceRef: 'session:s:1', lane: 'drsc', timeMs: 0, excerpt: 'x', rankPrior: 1 };
    expect(selectCandidates([c], { now: 100, halfLifeMs: 0 }, 1)).toHaveLength(1);
    const future = selectCandidates([{ ...c, timeMs: 200 }, { ...c, sourceRef: 'session:s:2', timeMs: 0 }], { now: 100, halfLifeMs: 100 }, 2);
    expect(future[0]?.sourceRef).toBe('session:s:1');
  });
});
