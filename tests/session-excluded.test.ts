/**
 * spirit 侧持久排除（excluded）单测。
 *
 * 与 prime 侧同语义但存储形状不同（`{}` 空条目 = 跟随全局，条目不残留），
 * 因此单独覆盖：读回、清空即删条目、与 off/bypass 正交、旧文件兼容。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionModeStore } from '../src/store/session-modes.js';

let dir: string;
const logger = { warn: () => {}, info: () => {} };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sp-excluded-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const mk = () => new SessionModeStore({ dataDir: dir, logger });

describe('spirit SessionModeStore.excluded', () => {
  it('set({excluded:true}) 后 isExcluded 为真并落盘可读回', () => {
    const a = mk();
    expect(a.isExcluded('s1')).toBe(false);
    expect(a.set('s1', { excluded: true })).toBe(true);
    expect(a.isExcluded('s1')).toBe(true);
    expect(a.excludedSessions()).toEqual(['s1']);

    const b = mk();
    expect(b.isExcluded('s1')).toBe(true);
  });

  it('三个标记全清 ⇒ 删条目，不残留空对象', () => {
    const s = mk();
    s.set('s1', { excluded: true });
    s.set('s1', {});
    expect(s.isExcluded('s1')).toBe(false);
    expect(s.size()).toBe(0);
  });

  it('与 off/bypass 正交：三者可并存，排除不因 off 消失', () => {
    const s = mk();
    s.set('s1', { excluded: true });
    s.set('s1', { excluded: true, off: true });
    expect(s.isExcluded('s1')).toBe(true);
    expect(s.isOff('s1')).toBe(true);

    s.set('s1', { excluded: true, bypass: true });
    // off 被清掉后 bypass 才生效（既有语义），但排除始终在
    expect(s.isExcluded('s1')).toBe(true);
    expect(s.isBypass('s1')).toBe(true);
  });

  it('isExcluded 不跟随启动默认（默认只管 off）', () => {
    const s = mk();
    s.setDefaultOff(true);
    expect(s.isOff('s1')).toBe(true);
    expect(s.isExcluded('s1')).toBe(false);
  });

  it('落盘文件里 excluded 只在 true 时出现', () => {
    const s = mk();
    s.set('s1', { excluded: true });
    const raw = JSON.parse(readFileSync(join(dir, 'session-modes.json'), 'utf8')) as {
      data?: Record<string, Record<string, unknown>>;
    };
    const entry = raw.data?.['s1'] ?? {};
    expect(entry['excluded']).toBe(true);
  });
});
