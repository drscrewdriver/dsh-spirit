/**
 * 客户端路由前缀解析（子路径反代部署，issue #1）。
 *
 * 为什么值得单独一份：`spiritRouteBase` 是**模块顶层**求值的常量——写错的表现不是
 * 某条断言变红，而是整个客户端半在加载期抛异常（无 DOM 环境）或所有面板请求静默
 * 打到网关根（404 被 `makeRpc` 的 catch 吞成 "transport failure"）。两种失败在真机上
 * 都只表现为"面板没数据"，所以在这里把四种部署形态钉死。
 *
 * 基准事实：宿主 `frontend-static` 给每份 index 注入 `<base href="./">`，
 * 所以子路径部署下相对 base 自然解析成 `/app/<app>/dsh/`，根部署解析成 `/`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROUTE = '/dsh-spirit/rpc/sea-graph';

type Setup = { baseURI: string; baseHref: string | null } | 'nodom';

const realDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  vi.resetModules();
  if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = realDocument;
});

/** 装一份最小 DOM 面（本模块只读 `querySelector('base[href]')` 与 `baseURI`）。 */
function installDom(setup: Exclude<Setup, 'nodom'>): void {
  (globalThis as { document?: unknown }).document = {
    baseURI: setup.baseURI,
    querySelector(selector: string) {
      if (selector !== 'base[href]' || setup.baseHref === null) return null;
      return { getAttribute: (name: string) => (name === 'href' ? setup.baseHref : null) };
    },
  };
}

/** 每次重新 import：前缀是模块级常量，同一模块实例只会求值一次。 */
async function loadRoute(setup: Setup): Promise<(path: string) => string> {
  vi.resetModules();
  if (setup === 'nodom') delete (globalThis as { document?: unknown }).document;
  else installDom(setup);
  const mod = await import('../client/src/rpc.js');
  return mod.spiritRoute;
}

describe('spiritRoute 按部署形态解析前缀', () => {
  it('根部署 + 宿主默认 <base href="./"> → 空前缀（与改前逐字节一致）', async () => {
    const spiritRoute = await loadRoute({ baseURI: 'http://127.0.0.1:11263/', baseHref: './' });
    expect(spiritRoute(ROUTE)).toBe(ROUTE);
  });

  it('子路径部署 <base href="/app/dsh/"> → 前缀拼在路由前', async () => {
    const spiritRoute = await loadRoute({ baseURI: 'https://example.com/app/dsh/', baseHref: '/app/dsh/' });
    expect(spiritRoute(ROUTE)).toBe(`/app/dsh${ROUTE}`);
  });

  it('无 <base> 元素 → 空前缀（老宿主不注入 base 时仍是根部署语义）', async () => {
    const spiritRoute = await loadRoute({ baseURI: 'https://example.com/whatever/', baseHref: null });
    expect(spiritRoute(ROUTE)).toBe(ROUTE);
  });

  it('无 document（SSR/单测环境）→ 不抛异常，返回空前缀', async () => {
    const spiritRoute = await loadRoute('nodom');
    expect(spiritRoute(ROUTE)).toBe(ROUTE);
  });
});
