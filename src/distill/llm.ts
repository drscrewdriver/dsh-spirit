/**
 * 蒸馏 LLM 通道（v0.3.5 长觉阶梯）：宿主 llm 服务的窄封装 + fail-closed 路由。
 *
 * 两条命门（都是姊妹包用事故换来的纪律，直接继承）：
 * 1. **绝不隐式改选模型**。distill.provider/model 显式配了就用；留空 ⇒ 取宿主默认模型
 *    （agentDefaultModel 服务，宽容读）；两者都拿不到 ⇒ `NoDistillRouteError` 拒蒸。
 *    配错悄悄退到"随便一个模型"是账单事故 + 隐私事故 + 可解释性事故，三重不可接受（G13 实闸）。
 * 2. **配置类错误不进退避**：NoDistillRouteError 是"没接线"，不是"模型慢"——
 *    对它退避重试等于把配置问题伪装成网络问题（调用方按 reason 分类，本文件不掺策略）。
 *
 * 流消费形状照 prime llm.ts 实战版：文本以 block-end 为准、text-delta 仅兜底，
 * finish=error/aborted 抛错，空输出抛错（流正常结束但一个字没吐是最难排查的失败）。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';

import type { MinimalLogger } from '../persona/store.js';

/** 配置类失败：路由解析不出可用模型（与瞬态故障分开分类，供退避策略豁免）。 */
export class NoDistillRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoDistillRouteError';
  }
}


// ── 退化护栏（R3）：蒸馏输出质量判据 ─────────────────────────────────────
// 空输出已按失败抛错；但「有内容但坍缩」以前会原样交给 parseJsonLoose/validateInduction，
// 解析失败即整轮长觉报废（同批消息下轮同样失败，白烧 token）。判据是纯函数、零依赖，
// 只作用于蒸馏通道，不碰主对话。三条判据（任一命中即退化，见 findings F5；按顺序判定）：
// 1. 非空白字符占比 < 30%：满屏换行/空行。
// 2. 串联重复：某周期 p∈[1,8] 的重复连续覆盖 ≥24 字符。3-gram 连续重复 8 次正好是
//    24 字符，故本条是「3-gram ≥8 次」的推广——「照样照样…」「样样样…」这类 1/2 周期
//    坍缩，周期相同的 3-gram 并非**相邻**重复，只数 3-gram 会漏。
// 3. 有效（非空白）字符 < 8：截断输出（如「compro」）。
export const DEGENERATE_REPEAT_PERIOD_MAX = 8;
export const DEGENERATE_REPEAT_MIN_COVERED = 24;
export const DEGENERATE_MIN_NON_WHITESPACE_RATIO = 0.3;
export const DEGENERATE_MIN_EFFECTIVE_CHARS = 8;

export interface DegenerateVerdict {
  degenerate: boolean;
  /** 命中判据；未命中为空串。 */
  reason: '' | 'repeat' | 'whitespace' | 'too-short';
  /** 判据数值（日志/错误里带出，便于区分「端点坏了」与「prompt 太长」）。 */
  detail: string;
}

/** 最短合法 JSON 不算"截断"：下游要的是可解析输出，`{}` / `[]` 这类值应放行。 */
function isJsonText(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return false;
  const head = t[0];
  if (head !== '{' && head !== '[' && head !== '"') return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/** 判据主体：返回命中判据与实测数值，供错误与审计引用。 */
export function describeDegenerate(text: string): DegenerateVerdict {
  const total = text.length;
  if (total === 0) return { degenerate: true, reason: 'too-short', detail: '输出 0 字符' };
  let nonWs = 0;
  for (let i = 0; i < total; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12) nonWs++;
  }
  // 1) 空白占比（满屏换行）。先于重复判据：连续换行本身也是 p=1 的串联重复，
  //    先判空白才能把「端点只吐换行」与「词句坍缩」在审计里分开。
  const ratio = nonWs / total;
  if (ratio < DEGENERATE_MIN_NON_WHITESPACE_RATIO) {
    return {
      degenerate: true,
      reason: 'whitespace',
      detail: `非空白占比 ${Math.round(ratio * 1000) / 10}%（阈值 30%）`,
    };
  }
  // 2) 串联重复（短周期坍缩）
  let worst = { period: 0, covered: 0 };
  const maxPeriod = Math.min(DEGENERATE_REPEAT_PERIOD_MAX, Math.floor(total / 2));
  for (let p = 1; p <= maxPeriod; p++) {
    let run = 0;
    for (let i = p; i < total; i++) {
      if (text.charCodeAt(i) === text.charCodeAt(i - p)) {
        run++;
        if (run + p >= DEGENERATE_REPEAT_MIN_COVERED && run + p > worst.covered) {
          // 只认「内容坍缩」：重复单元里至少有一个字母/数字（含 CJK）。
          // Markdown 表格分隔行（|---|×8）与长分隔线是格式，不是退化。
          if (/[\p{L}\p{N}]/u.test(text.slice(i - p + 1, i + 1))) worst = { period: p, covered: run + p };
        }
      } else {
        run = 0;
      }
    }
  }
  if (worst.covered > 0) {
    return {
      degenerate: true,
      reason: 'repeat',
      detail: `周期 ${worst.period} 连续重复覆盖 ${worst.covered} 字符（阈值 ${DEGENERATE_REPEAT_MIN_COVERED}）`,
    };
  }
  // 3) 截断输出。能解析的 JSON 不算截断（下游解析器只要求可解析；`{}` / `[]` 放行）。
  if (nonWs < DEGENERATE_MIN_EFFECTIVE_CHARS && !isJsonText(text)) {
    return { degenerate: true, reason: 'too-short', detail: `有效字符 ${nonWs}（阈值 ${DEGENERATE_MIN_EFFECTIVE_CHARS}）` };
  }
  return { degenerate: false, reason: '', detail: '' };
}

/** 布尔视图（调用点/单测的常用形态）。 */
export function isDegenerate(text: string): boolean {
  return describeDegenerate(text).degenerate;
}

/** 退化输出：结构性故障（不是网络/路由故障），由调用方决定是否换采样重发。 */
export class DegenerateOutputError extends Error {
  readonly verdict: DegenerateVerdict;
  constructor(provider: string, model: string, verdict: DegenerateVerdict, first?: DegenerateVerdict) {
    super(
      `llm degenerate output: ${provider}/${model} ${verdict.reason}（${verdict.detail}）` +
        (first ? `；降级重试（temperature 0）后仍退化（首轮 ${first.reason}:${first.detail}）` : ''),
    );
    this.name = 'DegenerateOutputError';
    this.verdict = verdict;
  }
}
export interface DistillRoute {
  provider: string;
  model: string;
}

/** 宿主 llm 服务的面（只声明本通道真正用到的部分，不绑全类型）。 */
export interface LlmRuntimeLike {
  stream(params: {
    provider: string;
    model: string;
    system: string;
    messages: readonly unknown[];
    temperature?: number;
    maxTokens?: number;
    reasoningEffort?: string;
    signal?: AbortSignal;
    /** 会话身份（宿主 GenerateOptions.sessionId 对齐；brand 类型由调用方用 as never 断言穿透）。 */
    sessionId?: string;
  }): AsyncIterable<Record<string, unknown>>;
  /** 供应商目录（本地快照，不触网）；老宿主/缺席 ⇒ undefined，面板据此降级为手不列。 */
  listProviders?(): Array<{ id: string; name: string }>;
  /** 某供应商的模型列表（异步，本地快照）；缺席 ⇒ undefined。 */
  listModels?(provider: string): Promise<Array<{ id: string; name?: string; description?: string | null }>>;
}

export interface LlmChannelDeps {
  llm: () => LlmRuntimeLike | undefined;
  /** 宿主默认模型（agentDefaultModel 服务的宽容读结果；拿不到给 undefined，不许抛）。 */
  defaultModel: () => DistillRoute | undefined;
  logger: MinimalLogger;
}

export interface DistillCallOptions {
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
  /**
   * 采样温度（可选）。缺省 = 不发送该字段，跟随端点/模型默认。
   * 蒸馏是结构化抽取（归纳 / 碰撞裁决都要可解析 JSON），默认由配置给 0：
   * 退化端点上温度 > 0 会输出重复坍缩文本，JSON 必解析失败。
   */
  temperature?: number;
  signal?: AbortSignal;
  /** 蒸馏调用归属的会话 id（可选；透传给宿主 stream，便于回放游标按会话隔离）。 */
  sessionId?: string;
}

export interface DistillCallResult {
  text: string;
  route: DistillRoute;
  outputTokens: number;
}

/**
 * 路由解析（fail-closed）：显式配置 > 宿主默认 > 无路可走抛 NoDistillRouteError。
 * 半配（只有 provider 没有 model）按"配错"处理同样拒——隐式补一半也是改选。
 */
export function resolveDistillRoute(cfg: { provider: string; model: string }, deps: LlmChannelDeps): DistillRoute {
  const provider = cfg.provider.trim();
  const model = cfg.model.trim();
  if (provider !== '' && model !== '') return { provider, model };
  if (provider !== '' || model !== '') {
    throw new NoDistillRouteError('distill.provider 与 distill.model 必须成对配置（半配按配错拒绝，不隐式补另一半）');
  }
  const hostDefault = deps.defaultModel();
  if (hostDefault === undefined || hostDefault.provider === '' || hostDefault.model === '') {
    throw new NoDistillRouteError('未配置 distill 模型且宿主默认模型不可解析：请显式配置或保持长觉关闭（不隐式改选）');
  }
  return hostDefault;
}

/** 一次蒸馏调用的通道（可注入测试假实现：同签名即可）。 */
export interface LlmChannel {
  complete(opts: DistillCallOptions & { route: DistillRoute; reasoningEffort?: string }): Promise<DistillCallResult>;
}

/** 一次派发（退化重试复用）：独立超时/取消；temperature 由参数决定（undefined = 不发字段）。 */
async function runOnce(
  deps: LlmChannelDeps,
  llm: LlmRuntimeLike,
  opts: DistillCallOptions & { route: DistillRoute; reasoningEffort?: string },
  temperature: number | undefined,
): Promise<DistillCallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const outerSignal = opts.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal !== undefined) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let blockText = '';
  let deltaText = '';
  let outputTokens = 0;
  let finishKind = '';
  try {
    const stream = llm.stream({
      provider: opts.route.provider,
      model: opts.route.model,
      system: opts.system,
      messages: [createUserMessage({ content: [{ type: 'text', text: opts.user }], source: { kind: 'user' } })],
      // 温度来自配置（distill.temperature，默认 0）；undefined 就不发这个字段，
      // 让端点走自己的默认——显式发 undefined 会被某些网关判成 null 而 400。
      ...(temperature === undefined ? {} : { temperature }),
      maxTokens: opts.maxTokens,
      ...(opts.reasoningEffort !== undefined && opts.reasoningEffort !== '' ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId as never } : {}),
      signal: controller.signal,
    });
    for await (const chunk of stream) {
      const type = chunk['type'];
      if (type === 'text-delta') deltaText += String(chunk['text'] ?? '');
      else if (type === 'block-end') {
        const block = chunk['block'] as { type?: unknown; text?: unknown } | undefined;
        if (block?.type === 'text') blockText += String(block.text ?? '');
      } else if (type === 'usage') {
        const usage = chunk['usage'] as { outputTokens?: unknown } | undefined;
        if (typeof usage?.outputTokens === 'number') outputTokens = usage.outputTokens;
      } else if (type === 'finish') {
        const reason = chunk['reason'] as { kind?: unknown; failure?: { message?: unknown } } | undefined;
        finishKind = String(reason?.kind ?? '');
        if (finishKind === 'error' || finishKind === 'aborted') {
          throw new Error(`llm ${finishKind}: ${String(reason?.failure?.message ?? 'unknown failure')}`);
        }
      }
    }
  } catch (err) {
    // 超时自杀是 abort 出来的 DOMException（原文只叫 "This operation was aborted"）——
    // 对上层/面板毫无信息量，这里换成能看懂的：谁超时、多长、什么模型、已收多少字。
    if (controller.signal.aborted && !(outerSignal?.aborted ?? false)) {
      throw new Error(`llm 超时被中止（${Math.round(opts.timeoutMs / 1000)}s，模型 ${opts.route.model || '默认'}，已收 ${deltaText.length + blockText.length} 字）`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (outerSignal !== undefined) outerSignal.removeEventListener('abort', onOuterAbort);
  }
  const text = (blockText !== '' ? blockText : deltaText).trim();
  if (text === '') {
    deps.logger.warn(`[spirit] 蒸馏空输出（finish=${finishKind || '无 finish 块'}，tokens=${outputTokens}）`);
    throw new Error('llm 空输出（流正常结束但一个字没吐）');
  }
  return { text, route: opts.route, outputTokens };
}

/**
 * 蒸馏通道：路由解析 fail-closed + 退化护栏（R3）。
 *
 * 退化降级链的先后：**先同路由换采样，再交给调用方的退避**。首轮命中退化判据
 * （重复坍缩 / 满屏空白 / 截断）时以 temperature 0 重发一次——退化是确定性故障，
 * 重试只做一次，不做指数退避；仍退化则抛 DegenerateOutputError（错误文本带判据
 * 数值）。首轮已是 0 时没有可换的采样，直接抛错。
 */
export function createLlmChannel(deps: LlmChannelDeps): LlmChannel {
  return {
    async complete(opts) {
      const llm = deps.llm();
      if (llm === undefined || typeof llm.stream !== 'function') {
        // 服务缺席走同一错误类：长觉整段休眠的语义（supported:false）由调用方按此分类
        throw new NoDistillRouteError('宿主 llm 服务不可用');
      }
      const first = await runOnce(deps, llm, opts, opts.temperature);
      const verdict = describeDegenerate(first.text);
      if (!verdict.degenerate) return first;
      // 显式给了 0 时没有可换的采样；undefined（跟随端点默认）仍可降级到 0
      const canRetry = opts.temperature !== 0;
      deps.logger.warn(
        `[spirit] 蒸馏输出退化（${opts.route.provider}/${opts.route.model}，${verdict.reason}：${verdict.detail}，输出 ${first.text.length} 字）` +
          (canRetry ? ' → 以 temperature 0 重发一次' : ' → 无安全采样可换'),
      );
      if (!canRetry) throw new DegenerateOutputError(opts.route.provider, opts.route.model, verdict);
      const retried = await runOnce(deps, llm, opts, 0);
      const second = describeDegenerate(retried.text);
      if (!second.degenerate) {
        deps.logger.warn(
          `[spirit] 退化重试后成功（${opts.route.provider}/${opts.route.model}，temperature 0 输出 ${retried.text.length} 字，首轮判据 ${verdict.reason}：${verdict.detail}）`,
        );
        return retried;
      }
      throw new DegenerateOutputError(opts.route.provider, opts.route.model, second, verdict);
    },
  };
}
