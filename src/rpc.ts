/**
 * 面板数据通道（宿主半侧）：向 `webServer` 注册**前缀路由** `POST /dsh-spirit/rpc/<method>`。
 *
 * 为什么不走 `connection.rpc.handle()`：姊妹包实测该前缀通道在 webServer 分发层
 * **静默 405**（讨论区 #6377），而 `/api` 共享通道的 interceptor 是**单槽**、会被别的
 * 插件抢占。自有精确前缀路由按路径 key 共存，分发优先于 interceptor。
 *
 * 三条边界：
 * 1. **白名单硬编码**：不在 `SPIRIT_OPS` 里的方法名一律 404。漏一条 = 面板那个功能
 *    静默消失（客户端把 404 吞进 catch），所以白名单与契约表由 `contract-keys` 对敲。
 * 2. **同源 DNS-rebinding 防护**：Host 头必须是 loopback；机密字段不经本通道出
 *    （本插件没有任何密钥类数据，`journal-export` 也**只收目录名、不收任意路径**）。
 * 3. **服务可能晚于本插件就绪**（webServer 是可选服务）：先探一次，缺席就监听
 *    `internal/service` 的上线/下线/替换三种迁移，不假设它一定在。
 */

import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { SPIRIT_OPS, SPIRIT_RPC_PREFIX, SPIRIT_RPC_ROUTE, SPIRIT_RANGES, type SpiritConfig, type SpiritExportResult, type SpiritFeedbackRequest, type SpiritJournalPage, type SpiritJournalRow, type SpiritLiveSettings, type SpiritPersonaView, type SpiritSessionModeResult, type SpiritSessionStats, type SpiritSettingsView, type SpiritTimelineResult, type SpiritResourceResult, type SpiritTxnRow, type SpiritDistillRouteView, type SpiritDistillModelListResult, type SpiritDistillModelSetResult, type SpiritEvaluationRow, type SpiritEvaluationListResult, type SpiritEntityGraphResult, type SpiritEntityMergeSuggestResult, type SpiritEntityAliasAddResult, type SpiritEntityNode, type SpiritEntityLookupResult, type SpiritTaskListResult, type SpiritTaskRow, type SpiritTaskDetailResult, type SpiritBackfillRunResult, type SpiritBackfillStatus, type SpiritInjectEchoResult, type SpiritEchoDetailResult, type SpiritEchoEntry, type SpiritEchoSearchResult, type SpiritEchoRefsResult, type SpiritEchoLocateResult, type SpiritSearchHit, type SpiritSearchAllResult, type SpiritRecordDetailRequest, type SpiritRecordDetailResult, type SpiritEchoSnapshot, type SpiritMemoryRow, type SpiritMemoryListResult, type SpiritChronicleResult } from './contract.js';
import type { Spirit } from './spirit.js';
import type { SpiritStats } from './stats.js';
import type { SessionModeStore } from './store/session-modes.js';
import type { PersonaStore } from './persona/store.js';
import type { OwnerProfileStore } from './store/owner.js';
import type { OwnerSyncService } from './prime/sync.js';
import type { DreamRunner } from './dream/dream.js';
import type { RuminateRunner } from './distill/ruminate.js';
import type { TopicStore } from './store/topics.js';
import type { InsightStore } from './store/insights.js';
import type { EdgeStore } from './store/edges.js';
import { composePersonaText } from './persona/render.js';
import { parsePersonaMarkdown, renderPersonaMarkdown } from './persona/markdown.js';
import { SEA_DELIVERY_MAX, SEA_WINDOW_LIMIT, buildSeaScene } from './sea/scene.js';
import { CHRONICLE_DAYS_MAX, CHRONICLE_LEARNED_PER_DAY, CHRONICLE_PER_DAY_DEFAULT, buildChronicle, type ChronicleLearnedInput } from './chronicle/build.js';
import { isDeliveryId } from './ontology/delivery-id.js';
import { exportSessionEntries } from './store/journal-retention.js';
import type { ExperienceStore } from './store/experience.js';
import type { TxnStore, TxnEntry } from './store/transaction.js';
import type { OntologyStore, OntologyEvaluation } from './store/ontology.js';
import type { PersonaPresetStore } from './persona/presets.js';
import type { EchoLog } from './echo-log.js';
import type { EchoRecallStore } from './store/echo-recall.js';
import type { EchoRefStore } from './store/echo-ref.js';
import type { ModelMemoryStore, GoalStore } from './memory/store.js';

/** 历史重建执行器最小面（v0.8.24）：旧 BackfillRunner 与 L1BackfillRunner 都满足。 */
interface BackfillRunnerLike {
  start(dryRun: boolean): SpiritBackfillRunResult;
  status(): SpiritBackfillStatus;
}
import type { DistillDigestRow, SpiritEntityDigestResult, SpiritDistillRunResult } from './contract.js';
import { LANES, TRIGGER_KINDS, type EntityKind, type SpiritVerdict } from './types.js';
import type { ExperienceEntry, PersonaCard } from './types.js';
import { validatePersona } from './persona/types.js';
import { getService } from './capability.js';

/** 端点全路径（`dsh-spirit/session-stats` ⇄ `/dsh-spirit/rpc/session-stats`）；路由根单源见 `SPIRIT_RPC_ROUTE`。 */
const ENDPOINTS = SPIRIT_OPS.map((op) => `${SPIRIT_RPC_PREFIX}${op}`);
const SHORT_METHODS: readonly string[] = ENDPOINTS.map((e) => e.slice(SPIRIT_RPC_PREFIX.length));

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };

/** 只允许 loopback 的 Host 头（同源浏览器的 rebinding 防护，与宿主 /api 网关同语义）。 */
export function apiFence(req: IncomingMessage): boolean {
  const host = req.headers['host'];
  if (typeof host !== 'string' || host === '') return false;
  const bare = host.replace(/^\[|\]$/g, '').split(':')[0] ?? '';
  return /^(127(?:\.\d+){3}|localhost|::1)$/iu.test(bare.split('%')[0] ?? '');
}

/**
 * 同源信任裁决的三档。
 *
 * 宿主的信任接口在两条线上**互斥**（逐 tag 核对）：
 * - 0.2.0-rc.1 ~ 0.2.2-rc.x：有 `connection.requestRejection`，路由**不读** `auth`；
 * - 0.2.3-alpha.2 起：`requestRejection` 被删，改由路由级 `auth` 在分发前裁决。
 *
 * 所以不能只挑一边，而是按 `connection` 服务的**形状**探测，把裁决交给当前宿主的权威：
 * - `host`：调宿主 `requestRejection`（Host 白名单含 `connection.trustedHosts` + 凭据），
 *   与宿主 `/api` 同一套语义；
 * - `pass`：新宿主自己在分发前已按 `auth: 'required'` 拒过，本插件不再重复自检；
 * - `loopback`：没有 `connection`（裸装配/测试），保留旧 `apiFence` 作为兜底。
 */
export type FenceMode = 'host' | 'pass' | 'loopback';

const FENCE_MODES: readonly FenceMode[] = ['host', 'pass', 'loopback'];

/** 宿主 `connection` 面里本插件消费的最小形状。 */
interface ConnectionTrustFace {
  requestRejection?: (request: { headers: IncomingMessage['headers'] }) => 401 | 403 | undefined;
}

/** 探测信任裁决档位；`SPIRIT_RPC_FENCE` 可强制覆盖（探测误判时的逃生门）。 */
export function detectFenceMode(ctx: unknown): FenceMode {
  const forced = String(process.env['SPIRIT_RPC_FENCE'] ?? '').toLowerCase();
  if ((FENCE_MODES as readonly string[]).includes(forced)) return forced as FenceMode;
  const connection = getService(ctx, 'connection') as ConnectionTrustFace | undefined;
  if (connection === undefined) return 'loopback';
  if (typeof connection.requestRejection === 'function') return 'host';
  return 'pass';
}

/**
 * 按档位裁决一个请求。
 *
 * `host` 档若宿主抛错则**降级到 loopback 兜底**（而不是放开）：抛错说明裁决不可用，
 * 此时唯一安全的方向是回到本插件自己那条更严的 Host 检查。
 */
export function hostFence(mode: FenceMode, req: IncomingMessage, connection?: ConnectionTrustFace): 401 | 403 | undefined {
  if (mode === 'pass') return undefined;
  if (mode === 'host' && typeof connection?.requestRejection === 'function') {
    try {
      return connection.requestRejection({ headers: req.headers });
    } catch {
      return apiFence(req) ? undefined : 403;
    }
  }
  return apiFence(req) ? undefined : 403;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(text));
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // 有顶：面板请求不该是任意大的东西
    if (size > 64 * 1024) throw new Error('请求体过大');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

export interface RpcDeps {
  spirit: Spirit;
  stats: SpiritStats;
  store: ExperienceStore;
  modes: SessionModeStore;
  personas: PersonaStore;
  /** 人格预设库（v0.7）；省略 ⇒ 预设类端点报 unavailable（老装配兼容）。 */
  presets?: PersonaPresetStore;
  /** 注入回响面（v0.7）：每轮注入/跳过快照；省略 ⇒ inject-echo 报 unavailable。 */
  echo?: EchoLog;
  /**
   * 条目化 + 时间反查（v0.8.6）：把卡文本切成分段条目并回查真源时刻（要库，所以由装配点注入）。
   * 省略 ⇒ 快照只回 text/segments（旧行为），不编时间。
   */
  echoEntries?: (input: { sessionId: string; text: string; at: number }) => SpiritEchoEntry[];
  /** 回响落档（v0.8.2）：按编号取注入原文；省略 ⇒ echo-detail 报 unavailable。 */
  echoRecall?: EchoRecallStore;
  /** 回响引用（v0.8.8，echo-id ≡ memid）：引用列表与语气读面；省略 ⇒ echo-refs 报 unavailable。 */
  echoRefs?: EchoRefStore;
  /**
   * 记录号分配/查询（v0.8.11）：给定 (kind, memId) 返回稳定的 `echo-<uuid>`。
   * 读面用它把“记录时间 + echo id”一起下发（星图卡片/翻阅列表都要显示）；省略 ⇒ 不下发。
   */
  echoIdOf?: (kind: string, memId: string) => string | undefined;
  /** 按 echo 号定位记录（v0.8.12）：翻阅搜索与星图定位共用；省略 ⇒ echo-locate unavailable。 */
  echoLocate?: (q: string) => SpiritEchoLocateResult;
  /** 全域文本搜索（v0.8.14）：记录不分类型；省略 ⇒ spirit-search unavailable。 */
  searchAll?: (q: string, limit: number) => SpiritSearchHit[];
  /** 记录详情（v0.8.17）：搜索命中行内展开；省略 ⇒ record-detail unavailable。 */
  recordDetail?: (kind: SpiritRecordDetailRequest['kind'], id: string) => SpiritRecordDetailResult | undefined;
  /** 模型可写记忆（v0.8）：两本账+日记；省略 ⇒ memory-list 报 unavailable。 */
  memory?: ModelMemoryStore;
  /**
   * 上游暖条目供给（v0.10）：编年的「得知 / 关于这个人」两路。
   *
   * 由装配点决定给不给（它会开上游库的文件 I/O）。省略 ⇒ 编年只剩自家那三路，
   * 不报错——"上游没装"是正常状态，不是故障。
   */
  learnedSource?: (opts: { days: number; limit: number }) => ChronicleLearnedInput[];
  /** 生涯流程档（v0.8.18）：读 spirit 自存的三档预总结；省略 ⇒ 面板该组为空。 */
  distillDigest?: () => DistillDigestRow[];
  /** 实体名反查（v0.8.18）：面板「关联实体」用。 */
  entityNamesOf?: (ids: string[]) => string[];
  /** 按实体查三档（v0.8.18）。 */
  entityDigest?: (entity: string, limit?: number) => SpiritEntityDigestResult;
  /** 手动刷新三档（v0.8.18）。 */
  runDistillDigest?: () => SpiritDistillRunResult | Promise<SpiritDistillRunResult | undefined>;
  /** 目的层（v0.8）：惦记的事；省略 ⇒ memory-list 的 goals 回空。 */
  goals?: GoalStore;
  /** 导出件写到哪（数据目录本身）；由 index 传入，不从配置重算。 */
  dataDir: string;
  cfg: () => SpiritConfig;
  /** 已合并 volatile 的生效配置（面板读写都优先用它）；省略时退到 cfg（老宿主线/测试代理）。 */
  eff?: () => SpiritConfig;
  /** volatile 写通道（面板六腿的 rpc 腿）：index 传入宿主给的真 ref；缺席 ⇒ settings-set 报不可热更。 */
  liveRaw?: () => { get(): SpiritConfig['live']; update?: (patch: Partial<SpiritConfig['live']>) => unknown } | undefined;
  /**
   * 宿主 settings.mutate 兜底写腿（v0.13.2）：宿主只给 volatile ref 的 `.get()` 而不给 `.update()` 时，
   * 用它把 patch 合进 live 节并落盘。返回 ok=false 时 rpc 如实报错，不谎报成功。index 经 ctx.inject(['settings']) 装配。
   */
  settingsWrite?: (patch: Partial<SpiritConfig['live']>) => Promise<{ ok: boolean; error?: string }>;
  /** DRSC 探测结论（面板要如实显示 skipped/warn，不当故障也不当正常）。 */
  drscVerdict: () => SpiritVerdict;
  /**
   * 主人背景档案面（存储 + 同步引擎）；省略 ⇒ 四端点报 `unavailable` 不炸——
   * "每端点可分发"的门禁用例拿的就是不含 owner 的最小 deps。
   */
  owner?: { store: OwnerProfileStore; sync: OwnerSyncService };
  /**
   * 做梦面（v0.3.3）：省略 ⇒ dream-run/dream-report 报 `unavailable` 不炸
   * （同 owner 装配腿口径：每端点可分发，未装配是诚实状态不是 404）。
   */
  dream?: DreamRunner;
  /**
   * 长觉阶梯（v0.3.5）：sleep 族/topics/insight-resolve 六端的装配面；省略 ⇒ unavailable。
   * llm 服务缺席时装配仍在（runner 自带 supported:false 降级信封）。
   */
  ladder?: { sleep: RuminateRunner; topics: TopicStore; insights: InsightStore; edges: EdgeStore };
  /**
   * 事务轨查询面（Phase 5）：timeline-query/resource-lookup 的读面；省略 ⇒ 两端点报 unavailable。
   * 与写侧（collector）分开：本面只读，关轨时表为空⇒返回空数组（不报错，面板显示"暂无"）。
   */
  txn?: TxnStore;
  /**
   * 本体层查询面（Phase D）：evaluation-list 的读面；省略 ⇒ 报 unavailable。
   */
  ontology?: OntologyStore;
  /** 历史回填触发面（Phase E）：ontology-backfill-run 用；省略 ⇒ 报 unavailable。 */
  /** 历史重建触发面（Phase E→v0.8.24 换源）：start/status 形状不变，实现改读 L1；省略 ⇒ 报 unavailable。 */
  backfill?: BackfillRunnerLike;
  /**
   * 长觉模型选择面（面板切蒸馏模型）：枚举宿主供应商/模型 + 读三路（部署pin/运行时覆盖/宿主默认）+ 写覆盖。
   * 省略 ⇒ distill-models 等三端点报 unavailable（未装配是诚实状态）。
   */
  distillRoute?: {
    /** 部署面 cfg.distill.provider+model 双齐 ⇒ 该路由；否则 null。pin 非空时赢过覆盖与默认。 */
    deployPin(): { provider: string; model: string } | null;
    runtimeOverride(): { provider: string; model: string } | null;
    hostDefault(): { provider: string; model: string } | null;
    /** 写运行时覆盖（null=清除）；返回是否落盘成功（降级面 false）。 */
    setRuntimeOverride(route: { provider: string; model: string } | null): boolean;
    providers(): Array<{ id: string; name: string }>;
    models(provider: string): Promise<Array<{ id: string; name: string }>>;
    enumerationSupported(): boolean;
  };
  /**
   * 拿到 webServer 时回调它的监听端口（拿不到形状 ⇒ undefined）。
   * 为什么递出去：collector 的 API 挂在同一个 webServer 上，而 `dsh web` 的端口是挑的；
   * 历史路缺省基址必须跟着这个端口，否则非 8080 部署上它永远 warn（真宿主实测）。
   */
  onWebServerReady?: (port: number | undefined) => void;
  logger: { warn(message: string): void; info(message: string): void };
}

const ok = <T>(value: T): RpcResult<T> => ({ ok: true, value });
const err = (code: string, message: string): RpcResult<never> => ({ ok: false, error: { code, message } });

/** entity-lookup 按名/id 扫描实体表的顶（实体表有上限，扫这么多足够定位；不走全表无界）。 */
const ONT_LOOKUP_SCAN = 200;

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}
function int(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

/**
 * 条目行投影（journal-tail 与翻阅 tab 的 entries-list 共用）：搜索/浏览回同一形状，
 * 不分两套字段——prime 旧缺陷（检索命中只带部分列致锚点恒空）的反面教材。
 * cues 同批取：证据面不能靠前端再发一次请求拼；≤4 条预算见 v0.3 卡片纪律。
 */
function entryRow(entry: ExperienceEntry, cueMap: Map<string, string[]>, echoId?: string): SpiritJournalRow {
  return {
    id: entry.id,
    tsMs: entry.tsMs,
    turnSeq: entry.turnSeq,
    trigger: entry.trigger,
    notice: entry.notice,
    reaction: entry.reaction,
    text: entry.text,
    lane: entry.lane,
    sourceRef: entry.sourceRef ?? null,
    ...(echoId === undefined ? {} : { echoId }),
    // v0.2 淡出可见性：面板要能区分“库里有但不在焦点”与“没记”
    gist: entry.gist ?? null,
    salience: entry.salience ?? null,
    feedbackScore: entry.feedbackScore ?? null,
    cues: (cueMap.get(entry.id) ?? []).slice(0, 4),
    sessionId: entry.sessionId,
    // v0.3.3：翻阅 tab 要解释幽灵与藏行（缺省视图里恒为 null，不增字节语义也直白）
    supersededBy: entry.supersededBy ?? null,
    hiddenAt: entry.hiddenAt ?? null,
  };
}

/**
 * 事务行投影（timeline-query / resource-lookup 共用）：与注入卡 reader 不同，
 * 本面是只读面板——summary 可随详情下发（面板不是 system prompt 注入路）。
 * cues 取归一后的 basename（写入侧已剥目录）；topics 取语义安全子集。
 */
function txnRow(entry: TxnEntry, echoId?: string): SpiritTxnRow {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    workspaceId: entry.workspaceId,
    ...(echoId === undefined ? {} : { echoId }),
    tsMs: entry.tsMs,
    turnSeq: entry.turnSeq,
    cardLine: entry.cardLine,
    ...(entry.gistKey !== undefined ? { gistKey: entry.gistKey } : {}),
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    sourceTrust: entry.sourceTrust,
    topics: entry.semantic?.topics ?? [],
    cues: entry.cues.map((c) => c.cue).slice(0, 8),
  };
}

/**
 * 蒸馏路由视图（distill-models / -set 共用）：一次算全 pin>覆盖>宿主默认，面板据此重绘。
 * providers 读取失败（枚举面抛）退空数组不抛穿；enumerationSupported 由装配方按宿主能力报。
 */
function distillRouteView(dr: NonNullable<RpcDeps['distillRoute']>): SpiritDistillRouteView {
  const pin = dr.deployPin();
  const override = dr.runtimeOverride();
  const host = dr.hostDefault();
  let effective: SpiritDistillRouteView['effective'] = null;
  if (pin !== null) effective = { ...pin, source: 'deployPinned' };
  else if (override !== null) effective = { ...override, source: 'runtimeOverride' };
  else if (host !== null) effective = { ...host, source: 'hostDefault' };
  let providers: Array<{ id: string; name: string }>;
  try {
    providers = dr.providers();
  } catch {
    providers = [];
  }
  return { effective, pinned: pin !== null, runtimeOverride: override, hostDefault: host, providers, enumerationSupported: dr.enumerationSupported() };
}

/** 评价行投影（evaluation-list）：只读面板形状；user_line 可缺。 */
function evaluationRow(row: OntologyEvaluation): SpiritEvaluationRow {
  return {
    id: row.id,
    deliveryId: row.deliveryId,
    kind: row.kind,
    anchorMode: row.anchorMode,
    anchorConfidence: row.anchorConfidence,
    ...(row.userLine !== undefined ? { userLine: row.userLine } : {}),
    tsMs: row.tsMs,
  };
}

/** 人设视图（get / set / restore 共用一份形状，不在三个 case 里各抄一遍）。 */
function personaView(card: PersonaCard, budgetBytes: number): SpiritPersonaView {
  return {
    id: card.id,
    revision: card.revision,
    name: card.name,
    aliases: [...card.aliases],
    selfNames: [...card.selfNames],
    voice: card.voice,
    salience: { ...card.salience },
    focus: [...card.focus],
    values: [...card.values],
    boundaries: [...card.boundaries],
    projectedText: composePersonaText(card, budgetBytes),
  };
}

/** 可改字段白名单：`id` / `revision` 外部给什么都不收（revision 由 store 单调推进）。 */
const PERSONA_PATCH_KEYS = ['name', 'aliases', 'selfNames', 'voice', 'salience', 'focus', 'values', 'boundaries'] as const;

function mergePersonaPatch(current: PersonaCard, raw: unknown): Record<string, unknown> {
  const patch = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const next: Record<string, unknown> = {
    id: current.id,
    revision: current.revision,
    name: current.name,
    aliases: [...current.aliases],
    selfNames: [...current.selfNames],
    voice: current.voice,
    salience: { ...current.salience },
    focus: [...current.focus],
    values: [...current.values],
    boundaries: [...current.boundaries],
  };
  for (const key of PERSONA_PATCH_KEYS) {
    const value = patch[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}

/** 单个端点的分发（与 HTTP 层解耦，便于单测直调）。 */
export async function handleEndpoint(endpoint: string, payload: Record<string, unknown>, deps: RpcDeps): Promise<RpcResult<unknown>> {
  const name = endpoint.startsWith(SPIRIT_RPC_PREFIX) ? endpoint.slice(SPIRIT_RPC_PREFIX.length) : endpoint;
  /**
   * 持久排除判定（防御式）：测试替身 / 旧装配面可能只实现 isOff+isBypass。
   * 方法缺席 ⇒ 视为不排除，与改造前逐字节一致。
   */
  const modeExcluded = (sessionId: string): boolean => {
    const fn = (deps.modes as { isExcluded?: (id: string) => boolean }).isExcluded;
    return typeof fn === 'function' ? fn.call(deps.modes, sessionId) === true : false;
  };

  switch (name) {
    case 'session-stats': {
      let sessionId = str(payload['sessionId']);
      // 省略 sessionId ⇒ 取最近有活动的会话（设置页分节拿不到会话上下文）
      if (sessionId === '') sessionId = deps.stats.latest()?.sessionId ?? '';
      if (sessionId === '') return err('no-session', '还没有任何会话记录');
      const agentId = deps.stats.agentOfSession(sessionId) ?? '';
      const mode = {
        off: deps.modes.isOff(sessionId),
        bypass: deps.modes.isBypass(sessionId),
        excluded: modeExcluded(sessionId),
      };
      const snapshot: SpiritSessionStats | null = agentId === '' ? null : deps.stats.snapshot(agentId, mode);
      if (snapshot === null) return err('no-session', '该会话尚无运行数据（未注入过或已销毁）');
      return ok({ ...snapshot, sessionId });
    }
    case 'journal-tail': {
      let sessionId = str(payload['sessionId']);
      // 省略 ⇒ 库里的最近一个会话（不是注册表的）：重启后看手记是最常用的一眼
      if (sessionId === '') sessionId = deps.store.latestSessionId();
      if (sessionId === '') return err('no-session', '库里还没有任何体验条目');
      const page: SpiritJournalPage = { sessionId, rows: [], total: 0, offset: 0, limit: 0 };
      const result = deps.store.page(
        sessionId,
        int(payload['offset'], 0),
        int(payload['limit'], 30),
        payload['includeSuperseded'] === true,
      );
      // 线索与行同批取：手记卡片的“证据面”不能靠前端再发一次请求拼
      const cueMap = deps.store.cuesFor(result.rows.map((row) => row.id));
      return ok({
        ...page,
        total: result.total,
        offset: int(payload['offset'], 0),
        limit: int(payload['limit'], 30),
        rows: result.rows.map((entry) => entryRow(entry, cueMap)),
      } satisfies SpiritJournalPage);
    }
    case 'journal-export': {
      // 只认单个目录名：任何路径分隔符与绝对路径都拒（这条端点是"能不能往任意目录写"的口子）
      const dirName = str(payload['dirName'], 'export');
      if (dirName.includes('/') || dirName.includes('\\') || dirName.includes('..') || dirName.includes('\0')) {
        return err('bad-request', 'dirName 只接受单个目录名');
      }
      let sessionId = str(payload['sessionId']);
      // 三级兜底：显式传入 → 注册表当前会话 → **库里**最近一个。
      // 只靠注册表会得到“导出失败：还没有任何会话记录可导”，而条目其实都在库里
      //（真宿主实测：重启后看手记是主场景，导出不能先死）。
      if (sessionId === '') sessionId = deps.stats.latest()?.sessionId ?? '';
      if (sessionId === '') sessionId = deps.store.latestSessionId();
      if (sessionId === '') return err('no-session', '库里还没有任何体验条目可导');
      const cfg = deps.cfg();
      const format = str(payload['format'], 'jsonl') === 'md' ? 'md' : 'jsonl';
      // 默认跟随部署面的 dryRun；用户显式 dryRun:false 才落盘（唯一能写文件的端点不默认动手）
      const dryRun = payload['dryRun'] === true ? true : payload['dryRun'] === false ? false : cfg.journal.dryRun;
      const rows = deps.store.page(sessionId, 0, 500, false).rows.map((entry) => ({
        tsMs: entry.tsMs,
        turnSeq: entry.turnSeq,
        trigger: entry.trigger,
        notice: entry.notice,
        reaction: entry.reaction,
        text: entry.text,
        lane: entry.lane,
        sourceRef: entry.sourceRef ?? null,
      }));
      const result = exportSessionEntries({
        dataDir: deps.dataDir,
        dirName,
        sessionId,
        format,
        rows,
        dryRun,
        now: Date.now(),
      });
      return ok({ ...result, sessionId } satisfies SpiritExportResult);
    }
    case 'persona-get': {
      const card = deps.personas.current();
      return ok(personaView(card, deps.cfg().persona.budgetBytes));
    }
    case 'persona-preview': {
      // 不写盘：面板要在点「保存」之前看到“这段话会怎么进系统提示、多长”
      const budgetBytes = deps.cfg().persona.budgetBytes;
      const merged = mergePersonaPatch(deps.personas.current(), payload['patch']);
      const checked = validatePersona(merged);
      if (!checked.ok) return err('bad-request', checked.reason);
      const projectedText = composePersonaText(checked.persona, budgetBytes);
      const bytes = Buffer.byteLength(projectedText, 'utf8');
      return ok({ projectedText, bytes, budgetBytes, overBudget: bytes > budgetBytes });
    }
    case 'persona-set': {
      const current = deps.personas.current();
      const expected = int(payload['expectedRevision'], -1);
      if (expected < 1) return err('bad-request', 'expectedRevision 必填（先拉 persona-get）');
      // 乐观并发：不匹配就拒写。静默覆盖别人改过的人设是最难查的那类丢数据
      if (expected !== current.revision) return err('conflict', `人设已在别处改动（当前 revision ${current.revision}）`);
      const merged = mergePersonaPatch(current, payload['patch']);
      const saved = deps.personas.save(merged);
      if (!saved.ok) return err('save-failed', saved.reason);
      return ok(personaView(saved.persona, deps.cfg().persona.budgetBytes));
    }
    case 'persona-history': {
      const items = deps.personas
        .history(int(payload['limit'], 20))
        .map((card) => ({ revision: card.revision, name: card.name, voice: card.voice }));
      return ok({ current: deps.personas.current().revision, items });
    }
    case 'persona-restore': {
      const revision = int(payload['revision'], -1);
      if (revision < 1) return err('bad-request', 'revision 非法');
      const found = deps.personas.findRevision(revision);
      if (found === undefined) return err('not-found', `历史里没有 revision ${revision}`);
      // 回退也是追加：拿旧卡内容写一版**新** revision，历史一行都不动
      const saved = deps.personas.save({ ...found });
      if (!saved.ok) return err('save-failed', saved.reason);
      return ok(personaView(saved.persona, deps.cfg().persona.budgetBytes));
    }
    case 'persona-export-md': {
      // 单层人话备份：主人可读可改；改完拿 persona-import-md 贴回来
      const card = deps.personas.current();
      return ok({ text: renderPersonaMarkdown(card), revision: card.revision });
    }
    case 'persona-import-md': {
      // 恢复走 save() 唯一写路径：校验/revision 推进/历史追加/md 重生全套纪律免费获得；
      // 解析失败**不写盘**——半恢复比不恢复危险
      const text = str(payload['text']);
      if (text === '') return err('bad-request', 'text 必填（人设页「查看备份」可导出参考格式）');
      const parsed = parsePersonaMarkdown(text);
      if (!parsed.ok) return err('bad-request', parsed.reason);
      const saved = deps.personas.save(parsed.persona);
      if (!saved.ok) return err('save-failed', saved.reason);
      return ok(personaView(saved.persona, deps.cfg().persona.budgetBytes));
    }
    // ── v0.7 人格预设库（对表 dsh-soul 的人格配置编译器）──
    case 'persona-presets': {
      if (deps.presets === undefined) return err('unavailable', '预设库未装配');
      return ok(deps.presets.view());
    }
    case 'persona-activate': {
      if (deps.presets === undefined) return err('unavailable', '预设库未装配');
      const presetId = str(payload['presetId']);
      if (presetId === '') return err('bad-request', 'presetId 必填');
      const marked = deps.presets.markActive(presetId);
      if (!marked.ok) return err('not-found', marked.reason);
      // 激活 = 把预设卡写进正式人设（save() 唯一写路径：revision 推进/历史留档/md 重生）
      const saved = deps.personas.save(marked.preset.card);
      if (!saved.ok) return err('save-failed', saved.reason);
      return ok({ ok: true, persona: personaView(saved.persona, deps.cfg().persona.budgetBytes) });
    }
    case 'persona-preset-save': {
      if (deps.presets === undefined) return err('unavailable', '预设库未装配');
      const name = str(payload['name']);
      const got = deps.presets.savePreset(name, deps.personas.current());
      if (!got.ok) return err('bad-request', got.reason);
      return ok({ ok: true, presetId: got.preset.id });
    }
    case 'persona-preset-delete': {
      if (deps.presets === undefined) return err('unavailable', '预设库未装配');
      const got = deps.presets.deletePreset(str(payload['presetId']));
      if (!got.ok) return err('bad-request', got.reason);
      return ok({ ok: true });
    }
    case 'persona-bind': {
      if (deps.presets === undefined) return err('unavailable', '预设库未装配');
      const scope = str(payload['scope']);
      if (scope !== 'workspace' && scope !== 'session') return err('bad-request', 'scope 必为 workspace/session');
      const rawPreset = payload['presetId'];
      const got = deps.presets.bind({
        scope,
        ...(typeof payload['workspaceId'] === 'string' ? { workspaceId: payload['workspaceId'] } : {}),
        ...(typeof payload['sessionId'] === 'string' ? { sessionId: payload['sessionId'] } : {}),
        presetId: typeof rawPreset === 'string' && rawPreset !== '' ? rawPreset : null,
      });
      if (!got.ok) return err('bad-request', got.reason);
      return ok({ ok: true });
    }
    case 'persona-effective': {
      const card = deps.personas.current();
      const resolved = deps.presets === undefined
        ? { card, source: 'current' as const }
        : deps.presets.resolve({
            ...(typeof payload['workspaceId'] === 'string' ? { workspaceId: payload['workspaceId'] } : {}),
            ...(typeof payload['sessionId'] === 'string' ? { sessionId: payload['sessionId'] } : {}),
            current: card,
          });
      return ok({
        source: resolved.source,
        ...(resolved.presetId === undefined ? {} : { presetId: resolved.presetId }),
        ...(resolved.presetName === undefined ? {} : { presetName: resolved.presetName }),
        revision: resolved.card.revision,
        name: resolved.card.name,
        voice: resolved.card.voice,
        projectedText: composePersonaText(resolved.card, deps.cfg().persona.budgetBytes),
      });
    }
    case 'inject-echo': {
      if (deps.echo === undefined && deps.echoRecall === undefined) return err('unavailable', '回响面未装配');
      const sessionId = str(payload['sessionId']);
      const limit = int(payload['limit'], 20);
      // 记录 + 回响事件 + 语气（v0.8.11）：与轮次观测同一次返回——回响面按 recall → echo 两级渲染。
      // echoRefs 未装配 ⇒ 不附带字段（旧消费方行为不变）。
      const withRecords = (value: SpiritInjectEchoResult): SpiritInjectEchoResult => {
        if (deps.echoRefs === undefined) return value;
        const listed = deps.echoRefs.list({ ...(sessionId === '' ? {} : { sessionId }), limit });
        const tone = deps.echoRefs.toneOf(sessionId);
        // 最近一次回响事件（recall-<uuid>）：从落档取最新一轮（内存缓冲无事件号）。
        const latest = deps.echoRecall === undefined
          ? undefined
          : deps.echoRecall.recent({ ...(sessionId === '' ? {} : { sessionId }), limit: 1 })[0];
        return {
          ...value,
          records: listed.rows,
          ...(latest === undefined ? {} : { recall: { recallId: latest.id, at: latest.at, flashback: latest.flashback } }),
          ...(tone === undefined ? {} : { tone }),
        };
      };
      // 条目化 + 时间反查（v0.8.6）：没装配解析器就只回 text/segments（旧行为），不编时间
      const attach = (item: SpiritEchoSnapshot, text: string): SpiritEchoSnapshot =>
        deps.echoEntries === undefined || text === '' ? item : { ...item, entries: deps.echoEntries({ sessionId: item.sessionId, text, at: item.at }) };
      // 内存缓冲有数据 ⇒ 用它（实时、带全文）；空（刚重启）⇒ 回退读落档表，回响页不再空屏。
      // 两路不混排：混了会让「同一条在两处各出现一次」，面板无法解释。
      if (deps.echo !== undefined) {
        const live = deps.echo.list({ ...(sessionId === '' ? {} : { sessionId }), limit });
        if (live.length > 0) {
          return ok(withRecords({
            items: live.map((item) => attach({ ...item, origin: 'live' as const }, item.text)),
            total: deps.echo.size(),
          } satisfies SpiritInjectEchoResult));
        }
      }
      if (deps.echoRecall === undefined) {
        return ok(withRecords({ items: [], total: deps.echo?.size() ?? 0 }));
      }
      const rows = deps.echoRecall.recent({ ...(sessionId === '' ? {} : { sessionId }), limit });
      return ok(withRecords({
        items: rows.map((row) => {
          const text = row.text !== '' ? row.text : row.preview;
          return attach({
            at: row.at,
            agentId: '',
            sessionId: row.sessionId,
            workspaceId: '',
            kind: row.kind,
            origin: 'persisted' as const,
            recallId: row.id,
            reason: row.reason,
            fingerprint: row.fingerprint,
            // 落档行早期版本没存全文：退到 preview（一行摘要），面板按 text 空串不展全文块
            text,
            bytes: text.length,
            segments: row.segments,
          } satisfies SpiritEchoSnapshot, text);
        }),
        total: deps.echoRecall.count(sessionId),
      } satisfies SpiritInjectEchoResult));
    }
    case 'echo-records':
    case 'echo-refs': {
      // 记录列表（v0.8.11）：每行 = 一条被想起的记录（echo-<uuid>）；echo-refs 为旧名别名
      if (deps.echoRefs === undefined) return err('unavailable', '回响记录未装配');
      const sessionId = str(payload['sessionId']);
      const kind = str(payload['kind']);
      const keyword = str(payload['q']);
      const sinceMs = Number.isFinite(Number(payload['sinceMs'])) ? Number(payload['sinceMs']) : undefined;
      const untilMs = Number.isFinite(Number(payload['untilMs'])) ? Number(payload['untilMs']) : undefined;
      const order = str(payload['order']) === 'record' ? 'record' : 'recall';
      const listed = deps.echoRefs.list({
        ...(sessionId === '' ? {} : { sessionId }),
        ...(kind === '' ? {} : { kind }),
        ...(keyword === '' ? {} : { q: keyword }),
        ...(sinceMs === undefined ? {} : { sinceMs }),
        ...(untilMs === undefined ? {} : { untilMs }),
        limit: int(payload['limit'], 20),
        order,
      });
      const tone = deps.echoRefs.toneOf(sessionId);
      return ok({
        records: listed.rows,
        refs: listed.rows,
        total: listed.total,
        ...(tone === undefined ? {} : { tone }),
      } satisfies SpiritEchoRefsResult);
    }
    case 'echo-locate': {
      // 按 echo 号定位（v0.8.12）：返回命中的记录；不是号查询 ⇒ idQuery=false（调用方走文本搜）。
      if (deps.echoLocate === undefined) return err('unavailable', '记录定位未装配');
      return ok(deps.echoLocate(str(payload['q'])) satisfies SpiritEchoLocateResult);
    }
    case 'spirit-search': {
      // 全域文本搜索（v0.8.14）：任务/交付/体验/记着/目的/实体一起搜，不让类型挡住命中。
      if (deps.searchAll === undefined) return err('unavailable', '全域搜索未装配');
      const hits = deps.searchAll(str(payload['q']), int(payload['limit'], 24));
      return ok({ hits } satisfies SpiritSearchAllResult);
    }
    case 'record-detail': {
      // 记录详情（v0.8.17）：搜索命中行内展开用；找不到如实报 not-found。
      if (deps.recordDetail === undefined) return err('unavailable', '记录详情未装配');
      const kind = str(payload['kind']);
      if (!['task', 'delivery', 'experience', 'memory', 'goal', 'entity'].includes(kind)) return err('bad-request', `kind 非法：${kind}`);
      const id = str(payload['id']);
      if (id === '') return err('bad-request', 'id 必填');
      const detail = deps.recordDetail(kind as SpiritRecordDetailRequest['kind'], id);
      if (detail === undefined) return err('not-found', '这条记录不在了');
      return ok(detail satisfies SpiritRecordDetailResult);
    }
    case 'entity-digest': {
      // 按实体查生涯流程档（v0.8.18）：知识性只回计数，不返正文。
      if (deps.entityDigest === undefined) return err('unavailable', '实体生涯档未装配');
      const entity = str(payload['entity']).trim();
      if (entity === '') return err('bad-request', 'entity 必填');
      return ok(deps.entityDigest(entity, int(payload['limit'], 5)) satisfies SpiritEntityDigestResult);
    }
    case 'distill-digest-run': {
      // 手动刷新三档（v0.8.18）：幂等，连点不增行（milestone 靠唯一键去重）。
      if (deps.runDistillDigest === undefined) return err('unavailable', '生涯档刷新未装配');
      const result = await deps.runDistillDigest();
      if (result === undefined) return err('unavailable', '生涯档刷新未完成');
      return ok(result satisfies SpiritDistillRunResult);
    }
    case 'echo-search': {
      if (deps.echoRecall === undefined) return err('unavailable', '回响落档未装配');
      const sessionId = str(payload['sessionId']);
      const keyword = str(payload['q']);
      const sinceMs = Number.isFinite(Number(payload['sinceMs'])) ? Number(payload['sinceMs']) : undefined;
      const untilMs = Number.isFinite(Number(payload['untilMs'])) ? Number(payload['untilMs']) : undefined;
      const limit = int(payload['limit'], 20);
      const found = deps.echoRecall.search({
        ...(sessionId === '' ? {} : { sessionId }),
        ...(keyword === '' ? {} : { q: keyword }),
        ...(sinceMs === undefined ? {} : { sinceMs }),
        ...(untilMs === undefined ? {} : { untilMs }),
        limit,
      });
      const attach = (item: SpiritEchoSnapshot, text: string): SpiritEchoSnapshot =>
        deps.echoEntries === undefined || text === '' ? item : { ...item, entries: deps.echoEntries({ sessionId: item.sessionId, text, at: item.at }) };
      return ok({
        items: found.rows.map((row) => {
          const text = row.text !== '' ? row.text : row.preview;
          return attach({
            at: row.at,
            agentId: '',
            sessionId: row.sessionId,
            workspaceId: '',
            kind: row.kind,
            origin: 'persisted' as const,
            recallId: row.id,
            reason: row.reason,
            fingerprint: row.fingerprint,
            text,
            bytes: text.length,
            segments: row.segments,
          } satisfies SpiritEchoSnapshot, text);
        }),
        tier: found.tier,
        // 向量层：回响未接嵌入通道 ⇒ 如实回 unavailable（不假装能兜底）
        vector: 'unavailable' as const,
        scanned: found.scanned,
      } satisfies SpiritEchoSearchResult);
    }
    case 'echo-detail': {
      if (deps.echoRecall === undefined) return err('unavailable', '回响落档未装配');
      const sessionId = str(payload['sessionId']);
      const id = str(payload['id']);
      if (sessionId === '' || id === '') return err('invalid-request', 'sessionId 与 id 都是必填');
      const row = deps.echoRecall.detail(sessionId, id);
      return ok({ ...(row === undefined ? {} : { item: row }) } satisfies SpiritEchoDetailResult);
    }
    case 'memory-list': {
      if (deps.memory === undefined) return err('unavailable', '记忆库未装配');
      const ws = str(payload['workspaceId']);
      const limit = int(payload['limit'], 50);
      const opts = { ...(ws === '' ? {} : { workspaceId: ws }), limit };
      const memoryRows = (scope: 'life' | 'work' | 'diary' | 'episode'): SpiritMemoryRow[] =>
        deps.memory!.recent({ scope, ...opts }).map((row) => {
          const echoId = deps.echoIdOf?.('memory', row.id);
          return {
            id: row.id, scope: row.scope, kind: row.kind, text: row.text, workspaceId: row.workspaceId,
            pinned: row.pinned, createdAt: row.createdAt, updatedAt: row.updatedAt,
            ...(echoId === undefined ? {} : { echoId }),
          };
        });
      return ok({
        life: memoryRows('life'),
        work: memoryRows('work'),
        diary: memoryRows('diary'),
        episode: memoryRows('episode'),
        goals: (deps.goals?.list(opts) ?? []).map((goal) => {
          const echoId = deps.echoIdOf?.('goal', goal.id);
          return {
            id: goal.id, title: goal.title, status: goal.status, why: goal.why, workspaceId: goal.workspaceId,
            createdAt: goal.createdAt, updatedAt: goal.updatedAt,
            ...(echoId === undefined ? {} : { echoId }),
          };
        }),
        // 生涯流程预总结档（v0.8.18）：spirit 自存，只含流程性；知识性归上游（memory_search）
        distill: (deps.distillDigest?.() ?? []).map((digest) => ({
          id: `digest-${digest.tier}-${digest.periodKey}`,
          scope: 'distill' as const,
          kind: digest.tier,
          text: digest.summary,
          workspaceId: '',
          pinned: false,
          createdAt: digest.generatedAt,
          updatedAt: digest.generatedAt,
          ...((digest.entities ?? []).length === 0 || deps.entityNamesOf === undefined ? {} : { entityNames: deps.entityNamesOf(digest.entities ?? []) }),
        })),
      } satisfies SpiritMemoryListResult);
    }
    case 'owner-get': {
      if (deps.owner === undefined) return err('unavailable', '主人档案未装配');
      const row = deps.owner.store.get();
      return ok({
        syncText: row.syncText,
        selfText: row.selfText,
        syncMeta: row.syncMeta,
        revision: row.revision,
        primeStatus: await deps.owner.sync.probe(),
      });
    }
    case 'owner-set-self': {
      if (deps.owner === undefined) return err('unavailable', '主人档案未装配');
      const text = str(payload['text']);
      const expected = int(payload['expectedRevision'], -1);
      if (expected < 1) return err('bad-request', 'expectedRevision 必填（先拉 owner-get）');
      const saved = deps.owner.store.setSelf(text, expected);
      if (!saved.ok) return err('save-failed', saved.reason);
      return ok({
        syncText: saved.row.syncText,
        selfText: saved.row.selfText,
        syncMeta: saved.row.syncMeta,
        revision: saved.row.revision,
        primeStatus: await deps.owner.sync.probe(),
      });
    }
    case 'owner-sync-now': {
      if (deps.owner === undefined) return err('unavailable', '主人档案未装配');
      return ok(await deps.owner.sync.sync());
    }
    case 'owner-sync-ping': {
      // 事件接收预备（prime 侧后续推送打这里）：只触发一次带去重的同步，不接收任何内容。
      // 受理与否都回 200——拒接不是错误，让推送方把它当失败重试只会放大风暴。
      if (deps.owner === undefined) return err('unavailable', '主人档案未装配');
      const outcome = await deps.owner.sync.sync();
      return ok({ accepted: outcome.updated });
    }
    case 'entries-list': {
      // 翻阅 tab 主查询：全库跨会话筛选+分页（store.listAdmin 承担形状纪律，这里只做入参守卫）
      const offset = Math.max(0, int(payload['offset'], 0));
      // v19 游标：形状不对就当没给（不报错不阻断——老客户端只会发 offset）
      const rawCursor = payload['cursor'];
      const cursor = (() => {
        if (typeof rawCursor !== 'object' || rawCursor === null) return undefined;
        const c = rawCursor as Record<string, unknown>;
        const tsMs = typeof c['tsMs'] === 'number' && Number.isFinite(c['tsMs']) ? Math.floor(c['tsMs']) : Number.NaN;
        const id = typeof c['id'] === 'string' ? c['id'] : '';
        return Number.isFinite(tsMs) && id !== '' ? { tsMs, id } : undefined;
      })();
      const trigger = str(payload['trigger']);
      const lane = str(payload['lane']);
      // 非法枚举拒收不静默空查：筛选器值来自首屏 catalogs，拼错了是调用方的 bug
      if (trigger !== '' && !(TRIGGER_KINDS as readonly string[]).includes(trigger)) {
        return err('bad-request', `trigger 非法：${trigger}`);
      }
      if (lane !== '' && !(LANES as readonly string[]).includes(lane)) {
        return err('bad-request', `lane 非法：${lane}`);
      }
      const result = deps.store.listAdmin({
        ...(str(payload['query']) === '' ? {} : { query: str(payload['query']) }),
        ...(trigger === '' ? {} : { trigger }),
        ...(lane === '' ? {} : { lane }),
        ...(payload['marked'] === true ? { marked: true } : {}),
        ...(payload['includeGhosts'] === true ? { includeGhosts: true } : {}),
        ...(payload['hiddenOnly'] === true ? { hiddenOnly: true } : {}),
        ...(str(payload['sessionId']) === '' ? {} : { sessionId: str(payload['sessionId']) }),
        offset,
        ...(cursor === undefined ? {} : { cursor }),
        limit: int(payload['limit'], 50),
      });
      const cueMap = deps.store.cuesFor(result.rows.map((row) => row.id));
      return ok({
        rows: result.rows.map((entry) => entryRow(entry, cueMap, deps.echoIdOf?.('experience', entry.id))),
        hasMore: result.hasMore,
        truncated: result.truncated,
        offset,
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        // 首屏下发 slug 目录：client 拿自己的 label 单源翻译，枚举新增值不用改两端
        ...(offset === 0 ? { catalogs: { triggers: [...TRIGGER_KINDS], lanes: [...LANES] } } : {}),
      });
    }
    case 'entries-hide':
    case 'entries-unhide': {
      const raw = Array.isArray(payload['ids']) ? payload['ids'] : [];
      const ids = raw.filter((x): x is string => typeof x === 'string' && x !== '');
      if (ids.length === 0) return err('bad-request', 'ids 需为非空字符串数组');
      return ok({ changed: deps.store.setHidden(ids, name === 'entries-hide') });
    }
    case 'entries-update': {
      // 更正式编辑：插新行+旧行置取代（纪律与★继承在 store.reviseEntry 里，这里只守入参）
      const entryId = str(payload['entryId']);
      if (entryId === '') return err('bad-request', 'entryId 必填');
      const hasText = typeof payload['text'] === 'string';
      const hasGist = typeof payload['gist'] === 'string';
      const hasSalience = typeof payload['salience'] === 'number';
      if (!hasText && !hasGist && !hasSalience) return err('bad-request', '没有要改的字段（text/gist/salience 至少一项）');
      if (hasText && str(payload['text']).trim() === '') return err('bad-request', 'text 不能空');
      if (hasSalience) {
        const s = int(payload['salience'], -1);
        if (s < 0 || s > 2) return err('bad-request', 'salience 需在 0..2');
      }
      const revised = deps.store.reviseEntry(entryId, {
        ...(hasText ? { text: str(payload['text']) } : {}),
        ...(hasGist ? { gist: str(payload['gist']) } : {}),
        ...(hasSalience ? { salience: int(payload['salience'], 0) } : {}),
      });
      if (revised === null) return err('not-found', '条目不存在，或已被取代/已藏起，不可改');
      return ok(entryRow(revised, deps.store.cuesFor([revised.id]), deps.echoIdOf?.('experience', revised.id)));
    }
    case 'dream-run': {
      if (deps.dream === undefined) return err('unavailable', '做梦未装配');
      // 双闸拒（eff().dream.enabled：部署面总闸 ∧ live 热更闸）——设置面关掉后按钮不再是后门
      if (!(deps.eff ?? deps.cfg)().dream.enabled) return ok({ updated: false, reason: 'disabled' as const });
      return ok(deps.dream.run());
    }
    case 'dream-report': {
      if (deps.dream === undefined) return err('unavailable', '做梦未装配');
      return ok({ report: deps.dream.lastReport() });
    }
    case 'sleep-run': {
      if (deps.ladder === undefined) return err('unavailable', '长觉未装配');
      const result = deps.ladder.sleep.run();
      return ok('accepted' in result ? result : { accepted: false });
    }
    case 'sleep-status': {
      if (deps.ladder === undefined) {
        return ok({ supported: false, running: false, phase: 'idle', detail: '', cancelRequested: false, startedAt: 0, finishedAt: 0, error: '', lastReport: null });
      }
      return ok(deps.ladder.sleep.status());
    }
    case 'sleep-cancel': {
      if (deps.ladder === undefined) return ok({ requested: false });
      deps.ladder.sleep.requestCancel();
      return ok({ requested: true });
    }
    case 'sleep-report': {
      if (deps.ladder === undefined) return err('unavailable', '长觉未装配');
      return ok({ report: deps.ladder.sleep.status().lastReport });
    }
    case 'topics-get': {
      if (deps.ladder === undefined) return err('unavailable', '主题分区未装配');
      const topics = deps.ladder.topics.topicsWithCounts().map((t) => ({
        id: t.topic.id,
        name: t.topic.name,
        origin: t.topic.origin,
        entries: t.entries,
        insights: t.insights,
        // 每主题带前 5 条非 superseded 洞察（视图展开不再单独发 op；计数与内容同源）
        insightRows: deps.ladder !== undefined ? deps.ladder.insights.byTopic(t.topic.id).slice(0, 5).map((row) => ({ id: row.id, topicId: row.topicId, text: row.text, status: row.status, evidenceIds: row.evidenceIds, createdAt: row.createdAt })) : [],
      }));
      const conflicts = deps.ladder.insights.conflictList().map((row) => ({ id: row.id, topicId: row.topicId, text: row.text, status: row.status, evidenceIds: row.evidenceIds, createdAt: row.createdAt }));
      return ok({ topics, conflicts });
    }
    case 'insight-resolve': {
      // 碰撞人工裁决（机器不自动删的纪律在人机上同样成立）：只改派生表状态位
      if (deps.ladder === undefined) return err('unavailable', '主题分区未装配');
      const winnerId = str(payload['winnerId']);
      const loserId = str(payload['loserId']);
      if (loserId === '') return err('bad-request', 'loserId 必填（winnerId 可空 = 都收起来）');
      return ok({ resolved: deps.ladder.insights.resolveKeep(winnerId, loserId, Date.now()) });
    }
    case 'timeline-query': {
      if (deps.txn === undefined) return err('unavailable', '事务轨未装配');
      const now = Date.now();
      const hasRange = typeof payload['from'] === 'number' && typeof payload['to'] === 'number';
      const to = hasRange ? int(payload['to'], now) : now;
      const days = Math.max(1, Math.min(365, int(payload['days'], 7)));
      // 显式 from 优先；否则按 days 回推（闭区间两端交给 store.timelineQuery）。
      const from = typeof payload['from'] === 'number' ? int(payload['from'], to - days * 86_400_000) : to - days * 86_400_000;
      const workspaceId = str(payload['workspaceId']) || undefined;
      const rows = deps.txn.timelineQuery(from, to, workspaceId, int(payload['limit'], 200))
        .map((entry) => txnRow(entry, deps.echoIdOf?.('delivery', entry.id)));
      return ok({ rows, from, to } satisfies SpiritTimelineResult);
    }
    case 'resource-lookup': {
      if (deps.txn === undefined) return err('unavailable', '事务轨未装配');
      const cue = str(payload['cue']);
      if (cue === '') return err('bad-request', 'cue 不能为空');
      const hits = deps.txn.resourceLookup(cue, int(payload['limit'], 100))
        .map((h) => ({ row: txnRow(h.entry, deps.echoIdOf?.('delivery', h.entry.id)), matchedCue: h.matchedCue, matchedKind: h.matchedKind }));
      return ok({ hits } satisfies SpiritResourceResult);
    }
    case 'distill-models': {
      if (deps.distillRoute === undefined) return err('unavailable', '长觉模型选择未装配');
      return ok(distillRouteView(deps.distillRoute));
    }
    case 'distill-model-list': {
      if (deps.distillRoute === undefined) return err('unavailable', '长觉模型选择未装配');
      const provider = str(payload['provider']);
      if (provider === '') return err('bad-request', 'provider 不能为空');
      try {
        const models = await deps.distillRoute.models(provider);
        return ok({ provider, models } satisfies SpiritDistillModelListResult);
      } catch (e) {
        return err('list-failed', e instanceof Error ? e.message : String(e));
      }
    }
    case 'distill-model-set': {
      if (deps.distillRoute === undefined) return err('unavailable', '长觉模型选择未装配');
      const dr = deps.distillRoute;
      // 部署面 pin 赢过一切：此时写覆盖无意义（会被 pin 遮蔽），拒写并如实报因。
      if (dr.deployPin() !== null) {
        return ok({ ok: false, reason: 'pinned', route: distillRouteView(dr) } satisfies SpiritDistillModelSetResult);
      }
      if (payload['clear'] === true) {
        const wrote = dr.setRuntimeOverride(null);
        return ok({ ok: wrote, ...(wrote ? {} : { reason: 'degraded' as const }), route: distillRouteView(dr) } satisfies SpiritDistillModelSetResult);
      }
      const provider = str(payload['provider']);
      const model = str(payload['model']);
      if (provider === '' || model === '') {
        return ok({ ok: false, reason: 'half-config', route: distillRouteView(dr) } satisfies SpiritDistillModelSetResult);
      }
      const wrote = dr.setRuntimeOverride({ provider, model });
      return ok({ ok: wrote, ...(wrote ? {} : { reason: 'degraded' as const }), route: distillRouteView(dr) } satisfies SpiritDistillModelSetResult);
    }
    case 'evaluation-list': {
      if (deps.ontology === undefined) return err('unavailable', '本体层未装配');
      const workspaceId = str(payload['workspaceId']) || undefined;
      const includeUnresolved = payload['includeUnresolved'] === true;
      const rows = deps.ontology
        .listRecentEvaluations(int(payload['limit'], 100), {
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(includeUnresolved ? {} : { excludeUnresolved: true }),
        })
        .map(evaluationRow);
      return ok({ rows } satisfies SpiritEvaluationListResult);
    }
    case 'entity-graph': {
      if (deps.ontology === undefined) return err('unavailable', '本体层未装配');
      // q：名字/别名搜索（v0.6.1）；kind 顺手接上（契约声明了但之前漏传）
      const entityQ = str(payload['q']);
      const entityKind = str(payload['kind']);
      const nodes: SpiritEntityNode[] = deps.ontology
        .listEntities(int(payload['limit'], 60), {
          ...(entityKind === '' ? {} : { kind: entityKind as EntityKind }),
          ...(entityQ === '' ? {} : { q: entityQ }),
        })
        .map((e) => ({ id: e.id, kind: e.kind, name: e.name, importance: e.importance }));
      const edges: SpiritEntityGraphResult['edges'] = [];
      const seen = new Set<string>();
      for (const node of nodes) {
        for (const edge of deps.ontology.listEdgesByEntity(node.id, 20)) {
          if (seen.has(edge.id)) continue;
          seen.add(edge.id);
          edges.push(edge);
        }
      }
      return ok({ nodes, edges } satisfies SpiritEntityGraphResult);
    }
    case 'entity-merge-suggest': {
      // B-3：疑似同一实体（**只读**候选；合并由人确认，落点是别名不是 id）
      if (deps.ontology === undefined) return err('unavailable', '本体层未装配');
      return ok({ suggestions: deps.ontology.suggestEntityMerges(int(payload['limit'], 20)) } satisfies SpiritEntityMergeSuggestResult);
    }
    case 'entity-alias-add': {
      // B-3：确认候选 → 写 entity_alias(source='user')；不碰 entity 行、不合并 id
      if (deps.ontology === undefined) return err('unavailable', '本体层未装配');
      const entityId = str(payload['entityId']);
      const alias = str(payload['alias']);
      if (entityId === '' || alias.trim() === '') return err('bad-request', 'entityId 与 alias 都必需');
      return ok({ ok: deps.ontology.addUserAlias(entityId, alias) } satisfies SpiritEntityAliasAddResult);
    }
    case 'entity-lookup': {
      if (deps.ontology === undefined || deps.txn === undefined) return err('unavailable', '本体层未装配');
      const entityId = str(payload['entityId']);
      const name = str(payload['name']);
      let entity: SpiritEntityNode | null = null;
      if (entityId !== '') {
        const hit = deps.ontology.listEntities(ONT_LOOKUP_SCAN).find((e) => e.id === entityId);
        if (hit !== undefined) entity = { id: hit.id, kind: hit.kind, name: hit.name, importance: hit.importance };
      } else if (name !== '') {
        const lower = name.trim().toLowerCase();
        const hit = deps.ontology.listEntities(ONT_LOOKUP_SCAN).find((e) => e.name.toLowerCase() === lower);
        if (hit !== undefined) entity = { id: hit.id, kind: hit.kind, name: hit.name, importance: hit.importance };
      } else {
        return err('bad-request', 'entityId 或 name 至少给一个');
      }
      const deliveryIds = entity === null ? [] : deps.ontology.listDeliveriesByEntity(entity.id, int(payload['limit'], 50));
      const deliveries = deps.txn.getByIds(deliveryIds)
        .map((entry) => txnRow(entry, deps.echoIdOf?.('delivery', entry.id)));
      return ok({ entity, deliveries } satisfies SpiritEntityLookupResult);
    }
    case 'task-list': {
      if (deps.ontology === undefined) return err('unavailable', '本体层未装配');
      const workspaceId = str(payload['workspaceId']);
      const status = str(payload['status']) || undefined;
      const taskQ = str(payload['q']) || undefined;
      const limit = int(payload['limit'], 50);
      // 空 workspaceId = 跨工作区全局最近（面板「本体」翻阅用）；非空 = 限定工作区
      const source = workspaceId === ''
        ? deps.ontology.listAllTasks({ ...(status === undefined ? {} : { status }), ...(taskQ === undefined ? {} : { q: taskQ }), limit })
        : deps.ontology.listTasks(workspaceId, { ...(status === undefined ? {} : { status }), ...(taskQ === undefined ? {} : { q: taskQ }), limit });
      const tasks: SpiritTaskRow[] = source
        .map((t) => ({
          id: t.id, title: t.title, status: t.status,
          ...(t.nextStep !== undefined ? { nextStep: t.nextStep } : {}),
          updatedAt: t.updatedAt,
          ...(deps.echoIdOf?.('task', t.id) === undefined ? {} : { echoId: deps.echoIdOf?.('task', t.id) }),
        }));
      return ok({ tasks } satisfies SpiritTaskListResult);
    }
    case 'task-detail': {
      if (deps.ontology === undefined || deps.txn === undefined) return err('unavailable', '本体层未装配');
      const taskId = str(payload['taskId']);
      if (taskId === '') return err('bad-request', 'taskId 必填');
      const found = deps.ontology.getTask(taskId);
      const task: SpiritTaskRow | null = found === null ? null : {
        id: found.id, title: found.title, status: found.status,
        ...(found.nextStep !== undefined ? { nextStep: found.nextStep } : {}),
        updatedAt: found.updatedAt,
        ...(deps.echoIdOf?.('task', found.id) === undefined ? {} : { echoId: deps.echoIdOf?.('task', found.id) }),
      };
      const deliveries = deps.txn.getByIds(deps.ontology.listDeliveriesByTask(taskId))
        .map((entry) => txnRow(entry, deps.echoIdOf?.('delivery', entry.id)));
      return ok({ task, deliveries } satisfies SpiritTaskDetailResult);
    }
    case 'ontology-backfill-run': {
      if (deps.backfill === undefined) return err('unavailable', '历史回填未装配');
      const dryRun = payload['dryRun'] === false ? false : true; // 缺省干跑
      // 异步受理：立即返回 accepted，进度走 ontology-backfill-status（照长觉 sleep-run/status）
      return ok(deps.backfill.start(dryRun) satisfies SpiritBackfillRunResult);
    }
    case 'ontology-backfill-status': {
      if (deps.backfill === undefined) return err('unavailable', '历史回填未装配');
      return ok(deps.backfill.status());
    }
    case 'chronicle-list': {
      // 只读投影（v0.10）：编年不提供任何写入口——改正体走 entries-update / memory-write，
      // 两条写路各有自己的纪律（取代链、来源可信），不在这里开第三个口子。
      // 也不读配置：编年该不该开属于"面板怎么翻"，不是部署面开关（少一个开关少一处静默失效）。
      const days = Math.max(1, Math.min(CHRONICLE_DAYS_MAX, int(payload['days'], 30)));
      const perDay = Math.max(1, Math.min(200, int(payload['perDay'], CHRONICLE_PER_DAY_DEFAULT)));
      const sessionId = str(payload['sessionId']);
      const workspaceId = str(payload['workspaceId']);
      const to = Date.now();
      const from = to - days * 86_400_000;

      const inWindow = (ts: number): boolean => ts >= from && ts <= to;

      // 感：体验条目（含幽灵行？不含——编年展示"作数的经历"，幽灵是更正痕迹，留给星海）
      const feels = deps.store
        .listRecent(SEA_WINDOW_LIMIT, sessionId === '' ? undefined : { sessionId })
        .filter((entry) => inWindow(entry.tsMs))
        .map((entry) => ({
          id: entry.id,
          tsMs: entry.tsMs,
          trigger: entry.trigger,
          notice: entry.notice,
          text: entry.text,
          gist: entry.gist ?? null,
          sessionId: entry.sessionId,
          ...(deps.echoIdOf?.('experience', entry.id) === undefined ? {} : { echoId: deps.echoIdOf?.('experience', entry.id) }),
        }));

      // 事：交付行（本体层/事务轨关着就空——那只是"事"变稀，不报错）
      const works = (deps.txn?.listRecent(SEA_DELIVERY_MAX, sessionId === '' ? {} : { sessionId }) ?? [])
        .filter((row) => isDeliveryId(row.id) && inWindow(row.tsMs))
        .filter((row) => workspaceId === '' || row.workspaceId === workspaceId)
        .map((row) => ({
          id: row.id,
          tsMs: row.tsMs,
          cardLine: row.cardLine,
          summary: row.summary ?? null,
          sessionId: row.sessionId,
          ...(deps.echoIdOf?.('delivery', row.id) === undefined ? {} : { echoId: deps.echoIdOf?.('delivery', row.id) }),
        }));

      // 记着：模型自己写的两本账（日记与对话细节不进编年——它们不属"经历轴"，属"随手记"）
      const notes = (() => {
        const memory = deps.memory;
        if (memory === undefined) return [];
        const rows = [
          ...memory.recent({ scope: 'life', ...(workspaceId === '' ? {} : { workspaceId }), limit: 200 }),
          ...memory.recent({ scope: 'work', ...(workspaceId === '' ? {} : { workspaceId }), limit: 200 }),
        ];
        return rows
          .filter((row) => inWindow(row.updatedAt))
          .map((row) => ({
            id: row.id,
            tsMs: row.updatedAt,
            text: row.text,
            ...(row.echoId === undefined ? {} : { echoId: row.echoId }),
          }));
      })();

      // 得知 / 关于这个人（v0.10 暖通路）：从上游 L1 取料，借 fish-memory 的"温度"三件套。
      //
      // 为什么走依赖注入而不是在这里直接 import l1-source：
      // 那个模块会开上游库（文件 I/O），面板端点必须能在"上游没装"的机器上跑，
      // 而且单测要能喂假数据。所以装配点（index）决定给不给这一路，缺席 ⇒ 编年只是变稀。
      const learned = deps.learnedSource === undefined
        ? []
        : deps.learnedSource({ days, limit: 600 });

      // 线：生涯流程档只取「一段日子」的档（week/month）。
      //
      // 为什么不取 `milestone` 档：那一档的 periodKey 是**上游单条 record_id**，不是时间段——
      // 真机 30 天里 67 行，全进轴会把编年淹成"每条 L1 记录一行"，反而看不出哪一段是什么样。
      // 也不取 `session` 档：会话档与"事"同粒度，进轴等于同一件事计两遍。
      const milestones = (deps.distillDigest?.() ?? [])
        .filter((row) => row.tier === 'week' || row.tier === 'month')
        .map((row) => ({
          periodKey: row.periodKey,
          tsMs: row.generatedAt,
          summary: row.summary,
        }))
        .filter((row) => inWindow(row.tsMs));

      return ok(
        buildChronicle({
          feels, works, notes, milestones, learned, from, to, perDay,
          // 日配额允许面板覆盖（0 = 关掉 learned 这一路，只看事/感/记着）
          ...(typeof payload['learnedPerDay'] === 'number'
            ? { learnedPerDay: Math.max(0, Math.min(50, int(payload['learnedPerDay'], CHRONICLE_LEARNED_PER_DAY))) }
            : {}),
        }) satisfies SpiritChronicleResult,
      );
    }
    case 'session-mode-get': {
      // 只读：不碰写入面（写端点"两个字段都省"语义是清除覆盖，混用会抹掉用户设置）
      const sessionId = str(payload['sessionId']);
      if (sessionId === '') return err('bad-request', 'sessionId 必填');
      return ok({
        sessionId,
        off: deps.modes.isOff(sessionId),
        bypass: deps.modes.isBypass(sessionId),
        excluded: modeExcluded(sessionId),
        persisted: true,
      } satisfies SpiritSessionModeResult);
    }
    case 'session-mode': {
      const sessionId = str(payload['sessionId']);
      if (sessionId === '') return err('bad-request', 'sessionId 必填');
      const persisted = deps.modes.set(sessionId, {
        ...(typeof payload['off'] === 'boolean' ? { off: payload['off'] } : {}),
        ...(typeof payload['bypass'] === 'boolean' ? { bypass: payload['bypass'] } : {}),
      });
      const result: SpiritSessionModeResult = {
        sessionId,
        off: deps.modes.isOff(sessionId),
        bypass: deps.modes.isBypass(sessionId),
        excluded: modeExcluded(sessionId),
        persisted,
      };
      return ok(result);
    }
    case 'experience-feedback': {
      // 人工反馈（刀1 反馈腿）：只重排不回灌；-1..5 之外的值拒收，不静默钳位
      const req = payload as unknown as Partial<SpiritFeedbackRequest>;
      const entryId = str(req.entryId);
      if (entryId === '') return err('bad-request', 'entryId 必填');
      const score = typeof req.score === 'number' && Number.isFinite(req.score) ? Math.round(req.score) : Number.NaN;
      if (!(score >= -1 && score <= 5)) return err('bad-request', 'score 只接受 -1..5（-1=显式撤销）');
      const cfg = deps.cfg();
      if (!cfg.recall.feedbackEnabled) return err('off', '反馈面未启用（recall.feedbackEnabled=false）');
      const hit = deps.store.setFeedback(entryId, score);
      if (!hit) return err('not-found', '条目不存在或已被取代');
      return ok({ entryId, score, ok: true });
    }
    case 'settings-get': {
      // 面板读的是**当前生效值**（live 接管后的形状），不是静态缺省
      const live: SpiritLiveSettings = (deps.eff ?? deps.cfg)().live;
      return ok({
        enabled: live.enabled,
        bootMode: live.bootMode,
        fadeEnabled: live.fadeEnabled,
        fadeHalfLifeMs: live.fadeHalfLifeMs,
        fadeHotDays: live.fadeHotDays,
        fadeColdDays: live.fadeColdDays,
        fadeWarmWeight: live.fadeWarmWeight,
        fadeColdWeight: live.fadeColdWeight,
        feedbackEnabled: live.feedbackEnabled,
        dreamEnabled: live.dreamEnabled,
        distillEnabled: live.distillEnabled,
        ontologyEnabled: live.ontologyEnabled,
        hotUpdatable: typeof deps.liveRaw?.()?.update === 'function' || typeof deps.settingsWrite === 'function',
      } satisfies SpiritSettingsView);
    }
    case 'settings-set': {
      // 只收面板可调的四键；区间单源 SPIRIT_RANGES（与 schema 同一张表，不抄第二份）
      // 写通道二选一：老宿主走 volatile ref.update()；桌面宿主只给 .get() ⇒ 走 settings.mutate 兜底腿。
      // 两条都没有才报 no-volatile（检查下沉到 patch 校验之后，保持 bad-request 优先语义）。
      const ref = deps.liveRaw?.();
      const canUpdate = typeof ref?.update === 'function';
      const canWrite = typeof deps.settingsWrite === 'function';
      const patch: Partial<SpiritConfig['live']> = {};
      if (typeof payload['enabled'] === 'boolean') patch.enabled = payload['enabled'];
      if (payload['bootMode'] === 'on' || payload['bootMode'] === 'off' || payload['bootMode'] === 'last') {
        patch.bootMode = payload['bootMode'];
      }
      if (typeof payload['fadeEnabled'] === 'boolean') patch.fadeEnabled = payload['fadeEnabled'];
      if (typeof payload['feedbackEnabled'] === 'boolean') patch.feedbackEnabled = payload['feedbackEnabled'];
      if (typeof payload['dreamEnabled'] === 'boolean') patch.dreamEnabled = payload['dreamEnabled'];
      if (typeof payload['distillEnabled'] === 'boolean') patch.distillEnabled = payload['distillEnabled'];
      if (typeof payload['ontologyEnabled'] === 'boolean') patch.ontologyEnabled = payload['ontologyEnabled'];
      const half = payload['fadeHalfLifeMs'];
      if (typeof half === 'number' && Number.isFinite(half)) {
        const [lo, hi] = SPIRIT_RANGES['recall.fadeHalfLifeMs'] ?? [0, 0];
        const v = Math.floor(half);
        if (v < lo || v > hi) return err('bad-request', `fadeHalfLifeMs 只接受 ${lo}..${hi}`);
        patch.fadeHalfLifeMs = v;
      }
      // v19 台阶三键（热更）：逐个按区间校验，越界拒绝并指路
      for (const [key, rangeKey] of [
        ['fadeHotDays', 'recall.fadeHotDays'],
        ['fadeColdDays', 'recall.fadeColdDays'],
        ['fadeWarmWeight', 'recall.fadeWarmWeight'],
        ['fadeColdWeight', 'recall.fadeColdWeight'],
      ] as const) {
        const raw = payload[key];
        if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
        const [lo, hi] = SPIRIT_RANGES[rangeKey] ?? [0, 0];
        const v = Math.floor(raw);
        if (v < lo || v > hi) return err('bad-request', `${key} 只接受 ${lo}..${hi}`);
        patch[key] = v;
      }
      if (Object.keys(patch).length === 0) return err('bad-request', '没有可应用的合法键（只收 fadeEnabled/fadeHalfLifeMs/fadeHotDays/fadeColdDays/fadeWarmWeight/fadeColdWeight/feedbackEnabled/dreamEnabled/distillEnabled/ontologyEnabled）');
      if (!canUpdate && !canWrite) return err('no-volatile', '宿主 volatile 写通道不可用，改值需重启');
      if (canUpdate) {
        try {
          await Promise.resolve(ref!.update!(patch));
        } catch (err2) {
          return err('update-failed', err2 instanceof Error ? err2.message : String(err2));
        }
      } else {
        // 兜底腿：宿主只给 .get() 时经 settings.mutate 落盘。它自带读回校验，失败如实上报。
        try {
          const written = await deps.settingsWrite!(patch);
          if (!written.ok) return err('update-failed', written.error ?? 'settings.mutate 写入失败');
        } catch (err2) {
          return err('update-failed', err2 instanceof Error ? err2.message : String(err2));
        }
      }
      // 返回前用 eff() 现读 volatile ref 校验本次 patch 真落地（mutate resolves 不算证据）
      const live: SpiritLiveSettings = (deps.eff ?? deps.cfg)().live;
      for (const [k, v] of Object.entries(patch)) {
        if ((live as unknown as Record<string, unknown>)[k] !== v) {
          return err('update-failed', `read-back-mismatch: ${k} 未落地`);
        }
      }
      return ok({
        enabled: live.enabled,
        bootMode: live.bootMode,
        fadeEnabled: live.fadeEnabled,
        fadeHalfLifeMs: live.fadeHalfLifeMs,
        fadeHotDays: live.fadeHotDays,
        fadeColdDays: live.fadeColdDays,
        fadeWarmWeight: live.fadeWarmWeight,
        fadeColdWeight: live.fadeColdWeight,
        feedbackEnabled: live.feedbackEnabled,
        dreamEnabled: live.dreamEnabled,
        distillEnabled: live.distillEnabled,
        ontologyEnabled: live.ontologyEnabled,
        hotUpdatable: typeof deps.liveRaw?.()?.update === 'function' || typeof deps.settingsWrite === 'function',
      } satisfies SpiritSettingsView);
    }
    case 'sea-graph': {
      // 只读投影：不提供任何写入口（图上唯一的写动作是 experience-feedback，走它自己的端点）
      const cfg = (deps.eff ?? deps.cfg)();
      const scope = str(payload['scope'], 'all') === 'session' ? 'session' : 'all';
      const sessionId = str(payload['sessionId']);
      if (scope === 'session' && sessionId === '') return err('bad-request', 'scope=session 时 sessionId 必填');
      // limit 先钳再取：NaN / 负数 / 超大值都不允许把库一次搬空
      const window = Math.max(1, Math.min(SEA_WINDOW_LIMIT, int(payload['limit'], SEA_WINDOW_LIMIT)));
      // includeSuperseded：取代链的两端都得在窗里，否则 `kind:'supersede'` 永远画不出来；
      // 幽灵点在图上不发光、降亮度（见 sea-render-2d），不会与“作数的条目”混读。
      const entries = deps.store.listRecent(window, {
        ...(scope === 'session' ? { sessionId } : {}),
        includeSuperseded: true,
      });
      const cues = deps.store.cuesFor(entries.map((entry) => entry.id));
      // 情绪档只取"最近有活动的会话"：跨会话星海没有单一 agent，拿不到就给空串（不编造）
      const latest = deps.stats.latest();
      const moodLabel =
        latest === null
          ? ''
          : (deps.stats.snapshot(latest.agentId, {
              off: deps.modes.isOff(latest.sessionId),
              bypass: deps.modes.isBypass(latest.sessionId),
              excluded: modeExcluded(latest.sessionId),
            })?.moodLabel ?? '');
      // 近因高亮：会话内最近 recentK 条（与卡片的「刚刚」段同源，不另起一套口径）
      const focusSession = scope === 'session' ? sessionId : (latest?.sessionId ?? entries[entries.length - 1]?.sessionId ?? '');
      const focusIds = focusSession === '' ? [] : deps.store.recent(focusSession, cfg.card.recentK).map((entry) => entry.id);
      const graph = buildSeaScene(entries, {
        now: Date.now(),
        // 两把尺子：图上亮度用天尺度（星海看的是长时段），淡出档位用注入侧的小时尺度
        halfLifeMs: cfg.sea.agingHalfLifeMs,
        tierHalfLifeMs: cfg.recall.fadeHalfLifeMs,
        total: scope === 'session' ? deps.store.count(sessionId) : deps.store.countAll(),
        moodLabel,
        degraded: !deps.store.persistent,
        window,
        cues,
        // 因果边（v0.3.5）：装配在位才并；只读派生表，不碰工作记忆
        ...(deps.ladder === undefined ? {} : { causalEdges: deps.ladder.edges.forSea().map((e) => ({ from: e.fromEntry, to: e.toEntry, relation: e.relation })) }),
        fade: {
          enabled: cfg.recall.fadeEnabled,
          fullMinScore: cfg.recall.fadeFullMinScore,
          gistMinScore: cfg.recall.fadeGistMinScore,
          gistMinSalience: cfg.recall.gistMinSalience,
        },
        focusIds,
        // 本体交付点（v0.6）：本体层开且事务轨装配才取；翻阅面（本周/本体）有的记录，星图上也该有。
        // 交付判定走单源 `isDeliveryId`（v0.9.1）：会话抽取轨 `dlv-` 与上游 L1 重建轨 `l1-dlv:` 都画；
        // 不拉步骤遥测行（txn-）。backfill/l1 行照画——排除只针对注入，不针对展示。
        deliveries: cfg.ontology.enabled && deps.txn !== undefined
          ? deps.txn
              .listRecent(SEA_DELIVERY_MAX, { ...(scope === 'session' ? { sessionId } : {}) })
              .filter((row) => isDeliveryId(row.id))
              .map((row) => ({
                id: row.id, tsMs: row.tsMs, sessionId: row.sessionId, turnSeq: row.turnSeq,
                cardLine: row.cardLine, summary: row.summary ?? null,
                ...(deps.echoIdOf?.('delivery', row.id) === undefined ? {} : { echoId: deps.echoIdOf?.('delivery', row.id) }),
              }))
          : [],
      });
      // 星点也带记录号（v0.8.11）：星图卡片要显示“记录时间 + echo id”；体验/交付各按真源类型取号。
      const pointsWithEcho = graph.points.map((point) => {
        const echoId = deps.echoIdOf?.(point.kind === 'delivery' ? 'delivery' : 'experience', point.id);
        return echoId === undefined ? point : { ...point, echoId };
      });
      // 顶栏短提示的判定单源在探测面（deps.drscVerdict），装配点补进响应——场景几何不掺探测事实
      return ok({ ...graph, points: pointsWithEcho, drscVerdict: deps.drscVerdict() });
    }
    default:
      return err('not-found', `unknown endpoint ${endpoint}`);
  }
}

interface WebServerFace {
  /** 监听端口（宿主产物上存在；老线拿不到就当未知）。 */
  port?: number;
  register(route: {
    kind: 'prefix';
    path: string;
    /**
     * 路由级鉴权规则（0.2.3+ 宿主消费；更老的宿主 `register` 只 `table.set`，
     * 不读也不校验多余字段，所以可以无条件带上）。
     */
    auth?: 'anonymous' | 'required' | 'deny';
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  }): (() => void) | Promise<() => void>;
}

/**
 * 挂载（含 webServer 晚到/替换/下线的三种迁移）。
 *
 * ⚠️ 真宿主实测踩到的坑（404 而不是我们自己的 405）：**不能只靠 `ctx.get('webServer')` 探一次**——
 * 未声明授权时属性读会抛（被getService 吞成 undefined），而 `internal/service` 只在**上线/下线/替换**时发；
 * webServer 早已就绪的常规启动下这个事件根本不会再来，路由就永远挂不上。
 * 正解是用 cordis 的作域注入 `ctx.inject(['webServer'], …)`：它等服务就绪后再跑回调，
 * 又不会像顶层 `inject` 那样在没这个服务的宿主线（headless/tui）上把整个插件挂死。
 */
export function registerSpiritRpc(ctx: Context, deps: RpcDeps): void {
  let dispose: () => void = () => {};
  let holding = false;

  const mount = (webServer: WebServerFace): void => {
    if (holding) return;
    holding = true;
    const port = typeof webServer.port === 'number' && Number.isFinite(webServer.port) ? webServer.port : undefined;
    deps.onWebServerReady?.(port);
    const fenceMode = detectFenceMode(ctx);
    const registered = webServer.register({
      kind: 'prefix',
      path: SPIRIT_RPC_ROUTE,
      // 显式写 'required' 而不是依赖宿主缺省：pass 档把安全性完全押在宿主这道闸上，
      // 缺省值哪天变成 'anonymous' 就等于路由裸奔。
      auth: 'required',
      handler: async (req, res) => {
        const connection = getService(ctx, 'connection') as ConnectionTrustFace | undefined;
        const rejection = hostFence(fenceMode, req, connection);
        if (rejection !== undefined) {
          writeJson(res, rejection, err('forbidden', 'forbidden'));
          return;
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, err('method-error', 'method not allowed'));
          return;
        }
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
        if (!pathname.startsWith(`${SPIRIT_RPC_ROUTE}/`)) {
          writeJson(res, 404, err('not-found', 'unknown api path'));
          return;
        }
        const method = pathname.slice(SPIRIT_RPC_ROUTE.length + 1);
        if (method.includes('/') || !SHORT_METHODS.includes(method)) {
          writeJson(res, 404, err('not-found', `unknown api method "${method}"`));
          return;
        }
        try {
          const payload = await readJsonBody(req);
          writeJson(res, 200, await handleEndpoint(`${SPIRIT_RPC_PREFIX}${method}`, payload, deps));
        } catch (e) {
          writeJson(res, 400, err('bad-request', e instanceof Error ? e.message : String(e)));
        }
      },
    });
    void Promise.resolve(registered).then((fn) => {
      dispose = typeof fn === 'function' ? fn : () => {};
    });
    deps.logger.info(`[spirit] 面板 API 已注册（POST ${SPIRIT_RPC_ROUTE}/<method>，信任档 ${fenceMode}）`);
  };

  const tryMount = (): void => {
    const webServer = getService(ctx, 'webServer') as WebServerFace | undefined;
    if (webServer === undefined || typeof webServer.register !== 'function') return;
    mount(webServer);
  };

  // 主路：作域注入。不声明顶层 inject 是为了让没这个服务的宿主线（headless/tui）
  // 仍能装上面板之外的能力；服务就绪时回调会跑，无论它是早就绪还是晚到。
  ctx.inject(['webServer'], (scope) => {
    const svc = scope.get('webServer') as WebServerFace | undefined;
    if (svc !== undefined && typeof svc.register === 'function') mount(svc);
    else tryMount();
  });

  // 补位：服务上线/下线/替换的迁移（常规启动不会重发该事件，不能只靠它）
  ctx.on('internal/service', (name: unknown, impl: unknown) => {
    if (name !== 'webServer') return;
    if (impl === undefined) {
      try {
        dispose();
      } catch {
        /* 已释放 */
      }
      holding = false;
      return;
    }
    const svc = impl as WebServerFace;
    if (typeof svc.register === 'function') mount(svc);
  });
  tryMount();

  ctx.effect(() => () => {
    try {
      dispose();
    } catch {
      /* 宿主已下线 */
    }
  });
}

/** 白名单导出（门禁核对 client 与 host 两端一致）。 */
export const SPIRIT_RPC_METHODS: readonly string[] = SHORT_METHODS;
