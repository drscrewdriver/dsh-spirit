/**
 * DRSC 进程内只读门面（collector ≥0.2.5 导出 `drsReadFacade()`）。
 *
 * collector 的 HTTP 面挂在宿主的 `/api` 后面，宿主认证开启时插件自己拿不到凭据，
 * 探测会看到 401 而误判成「参考会话库没在跑」。门面是同一进程里的只读句柄
 * （与 HTTP 面同字段、读同一份活库），所以消费方优先走它，拿不到再回退 HTTP。
 *
 * 纪律：
 * 1. **只走 collector 公开的 `drsReadFacade()`**，不 import 它的内部模块、不读它的 db 文件。
 * 2. **`redact:true` 由调用方（DrscClient）恒带**——门面的 `sessionDetail` / `search`
 *    缺省是原文臂，绕开脱敏链。
 * 3. 负结果记忆化只记「包缺席」：插件集合在进程启动期固定，找不到的包不会再出现；
 *    `drsReadFacade() === undefined` 只表示 collector 尚未就绪或已 dispose，**不记忆**，
 *    下次调用重试（廉价函数调用）。
 *
 * 本文件不静态 import collector 的类型：它不是本包的必装依赖，动态 import 的模块名
 * 走运行期变量，TS 不解析（缺席时 typecheck / 打包都不报错）。
 */
import type { DrscSearchHit, DrscSessionRow, DrscSessionSummary } from './client.js';

/** collector 只读门面的形状（collector 0.2.5+ `DrsReadFacade` 的结构子集，字段与 HTTP 面一致）。 */
export interface CollectorFacade {
  listSessions(offset?: number, limit?: number): { total?: unknown; rows?: unknown };
  sessionDetail(sessionId: string, opts?: { tail?: number; redact?: boolean }): { session?: unknown; rows?: unknown };
  search(query: string, opts?: { session?: string; limit?: number; redact?: boolean }): { hits?: unknown };
}

/** 门面加载器：每次调用取当前活门面；undefined = 不可用（调用方回退 HTTP）。 */
export type FacadeLoader = () => CollectorFacade | undefined | Promise<CollectorFacade | undefined>;

type CollectorModule = { drsReadFacade?: unknown };

/** 模块缺失是部署事实（进程内不会变），记下来；其它失败不归为缺席。 */
function isModuleMissing(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true;
  const message = err instanceof Error ? err.message : '';
  return /Cannot find (?:package|module) ['"]?dsh-reference-session-collector/u.test(message);
}

/** 真实动态 import。模块名放进 `string` 变量：TS 不做静态解析（包是 optional peer）。 */
async function importCollectorModule(): Promise<unknown> {
  const specifier: string = 'dsh-reference-session-collector';
  return import(specifier);
}

/**
 * 造一个带进程内记忆化的门面加载器（`importer` 仅测试注入）。
 *
 * - 包缺席（ERR_MODULE_NOT_FOUND / MODULE_NOT_FOUND）⇒ 记住 negative，后续零 import 调用；
 * - 模块在但没有 `drsReadFacade` 导出（老 collector）⇒ undefined，不记忆（属性读取很便宜）；
 * - `drsReadFacade()` 返回 undefined（未就绪/已 dispose）⇒ 不记忆，下次再问；
 * - 其它 import 失败 ⇒ 原样抛出（DrscClient 接住并回退 HTTP）。
 */
export function createCollectorFacadeLoader(
  importer: () => Promise<unknown> = importCollectorModule,
): FacadeLoader {
  let missing = false;
  let read: (() => CollectorFacade | undefined) | undefined;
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
      const candidate = typeof mod === 'object' && mod !== null ? (mod as CollectorModule).drsReadFacade : undefined;
      if (typeof candidate !== 'function') return undefined;
      read = candidate as () => CollectorFacade | undefined;
    }
    return read() ?? undefined;
  };
}

/** 进程内默认加载器（ESM 缓存保证同一物理模块实例；pnpm 隔离布局下诚实返回 undefined → HTTP 回退）。 */
export const loadCollectorFacade: FacadeLoader = createCollectorFacadeLoader();

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optNum(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function rec(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * 行形状适配器：HTTP 包络的行与门面行同字段，**两条路共用这一份映射**（不另抄一份）。
 * 字段缺失时的口径与改造前逐字一致（on_surface 缺失 = undefined，不当 0 用）。
 */
export function adaptSessionRows(rows: unknown): DrscSessionRow[] {
  return arr(rows).map((raw) => {
    const r = rec(raw);
    return {
      seq: num(r['seq']),
      turn: num(r['turn']),
      step: num(r['step']),
      kind: String(r['kind'] ?? ''),
      role: String(r['role'] ?? ''),
      time: num(r['time']),
      text: String(r['text'] ?? ''),
      onSurface: optNum(r['on_surface'] ?? r['onSurface']),
    };
  });
}

/** 会话摘要映射：HTTP `op=sessions` 包络与门面 `listSessions()` 返回值同形。 */
export function adaptSessionSummaries(body: unknown): { total: number; rows: DrscSessionSummary[] } {
  const b = rec(body);
  return {
    total: num(b['total']),
    rows: arr(b['rows']).map((raw) => {
      const r = rec(raw);
      return {
        sessionId: String(r['session_id'] ?? r['sessionId'] ?? ''),
        title: String(r['title'] ?? ''),
        cwd: String(r['cwd'] ?? ''),
        eventCount: num(r['event_count']),
        turnCount: num(r['turn_count']),
        lastTimeMs: num(r['last_time_ms']),
      };
    }),
  };
}

/** 检索命中映射：HTTP `op=search` 的 `hits` 与门面 `search().hits` 同形。 */
export function adaptSearchHits(hits: unknown): DrscSearchHit[] {
  return arr(hits).map((raw) => {
    const h = rec(raw);
    return {
      sessionId: String(h['session_id'] ?? h['sessionId'] ?? ''),
      seq: num(h['seq']),
      kind: String(h['kind'] ?? ''),
      rank: num(h['rank']),
      snippet: String(h['snippet'] ?? ''),
      timeMs: num(h['time']),
      onSurface: num(h['on_surface']),
      turn: num(h['turn']),
    };
  });
}
