/**
 * prime-memory 进程内只读门面（dsh-prime-memory ≥0.37.0 导出 `primeReadFacade()`）。
 *
 * 宿主认证开启时，插件对另一个插件的 HTTP 面（`/dsh-memory/rpc/*`）拿不到宿主凭据，
 * 请求会在路由之前被 401 挡住；同进程门面直接复用 prime-memory 已装配的端点 deps，
 * 不经过 HTTP、不读对方私有文件。纪律与 `src/drsc/facade.ts` 相同：
 * 1. 只走公开的 `primeReadFacade()`，白名单四方法由对方门面类型约束；
 * 2. 负记忆化只记「包缺席」（ERR_MODULE_NOT_FOUND / MODULE_NOT_FOUND）；模块在但缺导出
 *    或 `primeReadFacade()` 返回 undefined（未就绪/已 dispose）都不记忆，下次重试；
 * 3. 其它 import 错误原样抛出，由 PrimeClient 接住并回退 HTTP；门面方法抛错同样回退。
 */
export interface PrimeFacade {
  graphPreview(payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  graphSearch(payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  graphNodeGet(payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  embeddingStateGet(payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** 门面加载器：每次调用取当前活门面；undefined = 不可用（调用方回退 HTTP）。 */
export type PrimeFacadeLoader = () => PrimeFacade | undefined | Promise<PrimeFacade | undefined>;

type PrimeModule = { primeReadFacade?: unknown };

/** 模块缺失是部署事实（进程内不会变），记下来；其它失败不归为缺席。 */
function isModuleMissing(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true;
  const message = err instanceof Error ? err.message : '';
  return /Cannot find (?:package|module) ['"]?dsh-prime-memory/u.test(message);
}

/** 真实动态 import。包名放进 `string` 变量：TS 不静态解析 optional peer。 */
async function importPrimeModule(): Promise<unknown> {
  const specifier: string = 'dsh-prime-memory';
  return import(specifier);
}

/**
 * 造一个带进程内负记忆化的门面加载器（`importer` 仅测试注入）。
 * - 包缺席 ⇒ 记住 negative，后续不再 import；
 * - 模块在但无 `primeReadFacade` 导出 ⇒ undefined，不记忆；
 * - `primeReadFacade()` 返回 undefined ⇒ 不记忆，下次再问；
 * - 其它 import 失败 ⇒ 原样抛出（client 回退 HTTP）。
 */
export function createPrimeFacadeLoader(
  importer: () => Promise<unknown> = importPrimeModule,
): PrimeFacadeLoader {
  let missing = false;
  let read: (() => PrimeFacade | undefined) | undefined;
  return async () => {
    if (missing) return undefined;
    if (read === undefined) {
      let mod: unknown;
      try {
        mod = await importer();
      } catch (err) {
        if (isModuleMissing(err)) {
          missing = true;
          return undefined;
        }
        throw err;
      }
      const candidate = typeof mod === 'object' && mod !== null ? (mod as PrimeModule).primeReadFacade : undefined;
      if (typeof candidate !== 'function') return undefined;
      read = candidate as () => PrimeFacade | undefined;
    }
    return read() ?? undefined;
  };
}

/** 进程内默认加载器（ESM 缓存保证同一物理模块实例；缺席时诚实返回 undefined → HTTP 回退）。 */
export const loadPrimeFacade: PrimeFacadeLoader = createPrimeFacadeLoader();
