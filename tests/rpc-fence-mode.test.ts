/**
 * 信任裁决三档（子路径反代部署，issue #1）。
 *
 * 为什么不是"改个 Host 白名单"就完事：宿主两条线的信任接口**互斥**——
 * 0.2.0-rc.1~0.2.2-rc.x 有 `connection.requestRejection` 但路由不读 `auth`；
 * 0.2.3-alpha.2 起 `requestRejection` 被删、改由路由级 `auth` 在分发前裁决。
 * 插件因此按 `connection` 服务的形状探测，把裁决交给当前宿主的权威。
 *
 * 这里钉死四件事：
 * - 三档各自的放行/拒绝结果；
 * - `host` 档宿主抛错时**降级到 loopback 兜底而不是放开**（安全方向唯一）；
 * - `pass` 档跳过自检（安全性由宿主 `auth: 'required'` 承担）；
 * - `SPIRIT_RPC_FENCE` 能强制覆盖探测（探测误判时的逃生门）。
 */
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { detectFenceMode, hostFence } from '../src/rpc.js';

const ENV_KEY = 'SPIRIT_RPC_FENCE';

afterEach(() => {
  delete process.env[ENV_KEY];
});

/** 只造裁决需要的那一个字段：`headers`。 */
function req(host: string): IncomingMessage {
  return { headers: { host } } as unknown as IncomingMessage;
}

function ctxWith(connection: unknown): unknown {
  return { get: (name: string) => (name === 'connection' ? connection : undefined) };
}

describe('detectFenceMode 按宿主形状分档', () => {
  it('有 requestRejection → host 档（0.2.0~0.2.2 线）', () => {
    expect(detectFenceMode(ctxWith({ requestRejection: () => undefined }))).toBe('host');
  });

  it('有 connection 但无 requestRejection → pass 档（0.2.3+ 线）', () => {
    expect(detectFenceMode(ctxWith({ admit: () => undefined }))).toBe('pass');
  });

  it('无 connection → loopback 档（裸装配/测试，保持旧行为）', () => {
    expect(detectFenceMode(ctxWith(undefined))).toBe('loopback');
  });

  it('环境变量三个取值均能强制覆盖探测结果', () => {
    const ctx = ctxWith({ requestRejection: () => undefined });
    for (const forced of ['host', 'pass', 'loopback'] as const) {
      process.env[ENV_KEY] = forced;
      expect(detectFenceMode(ctx)).toBe(forced);
    }
  });

  it('环境变量非法值回落探测（拼错不该把闸拆掉）', () => {
    process.env[ENV_KEY] = 'opennnn';
    expect(detectFenceMode(ctxWith(undefined))).toBe('loopback');
  });
});

describe('hostFence 按档位裁决', () => {
  it('host 档：宿主放行 → 通过（外部 Host 也通过，这正是反代场景）', () => {
    const connection = { requestRejection: () => undefined };
    expect(hostFence('host', req('fnos.example.com'), connection)).toBeUndefined();
  });

  it('host 档：宿主拒绝 → 原样返回其裁决状态', () => {
    const connection = { requestRejection: () => 403 as const };
    expect(hostFence('host', req('evil.example.com'), connection)).toBe(403);
  });

  it('host 档：宿主抛错 → 降级 loopback 兜底（外部 Host 仍 403，不放开）', () => {
    const connection = {
      requestRejection: () => {
        throw new Error('connection not ready');
      },
    };
    expect(hostFence('host', req('evil.example.com'), connection)).toBe(403);
    expect(hostFence('host', req('127.0.0.1:13080'), connection)).toBeUndefined();
  });

  it('pass 档：跳过自检（外部 Host 也通过，安全性由宿主 auth 承担）', () => {
    expect(hostFence('pass', req('fnos.example.com'))).toBeUndefined();
  });

  it('loopback 档：外部 Host → 403；loopback → 通过', () => {
    expect(hostFence('loopback', req('evil.example.com'))).toBe(403);
    expect(hostFence('loopback', req('127.0.0.1:13080'))).toBeUndefined();
    expect(hostFence('loopback', req('localhost'))).toBeUndefined();
    expect(hostFence('loopback', req(''))).toBe(403);
  });
});
