/**
 * 官方检索命中/行 → 「想起」候选的转换层。
 *
 * 官方命中字段语义：
 * - `field`: `prompt` = 用户发言（user），`response` = 助手回复（assistant）；
 *   其余字段（title/thinking/tool-call/tool-result）不进叙事回忆卡。
 * - `seq`: 事件序号（title 命中无 seq，跳过）。
 * - `snippet/time`: 摘录片段与事件时间戳。
 *
 * 来源锚点新写 `session:<sessionId>:<seq>`；读取兼容历史 `drsc:<sessionId>:<seq>`。
 */
import { LANE_DRSC, type Lane } from '../types.js';
import { redactSecrets } from '../util/redact.js';
import { decayWeight } from '../util/decay.js';
import type { OfficialSearchHit, OfficialSessionRow } from './session.js';

/** 一条「想起」候选（进卡的原料，不是库内条目）。 */
export interface RecallCandidate {
  /** 稳定锚点 `session:<session>:<seq>`（兼容旧 `drsc:` 读取）。 */
  sourceRef: string;
  lane: Lane;
  timeMs: number;
  /** 已按 `maxChars` 截断的脱敏正文片段。 */
  excerpt: string;
  /** 说话方；只有对话字段才会有值（非对话字段在转换阶段就被丢了）。 */
  role?: 'user' | 'assistant';
  /** 检索名次带来的先验（rank 0 最强）。 */
  rankPrior: number;
}

export const SESSION_ANCHOR_PREFIX = 'session:';
export const LEGACY_DRSC_ANCHOR_PREFIX = 'drsc:';

export interface SessionAnchor {
  sessionId: string;
  seq: number;
  legacy: boolean;
}

/** 读锚点：新 `session:` 与旧 `drsc:` 都接受（只迁移引用字符串，不搬正文）。 */
export function parseSessionAnchor(ref: string): SessionAnchor | undefined {
  const legacy = ref.startsWith(LEGACY_DRSC_ANCHOR_PREFIX);
  const prefix = legacy ? LEGACY_DRSC_ANCHOR_PREFIX : SESSION_ANCHOR_PREFIX;
  if (!ref.startsWith(prefix)) return undefined;
  const body = ref.slice(prefix.length);
  const split = body.lastIndexOf(':');
  if (split <= 0) return undefined;
  const seq = Number(body.slice(split + 1));
  if (!Number.isInteger(seq) || seq < 0) return undefined;
  return { sessionId: body.slice(0, split), seq, legacy };
}

export function sessionSourceRef(sessionId: string, seq: number): string {
  return `${SESSION_ANCHOR_PREFIX}${sessionId}:${seq}`;
}

/** 官方 field → 对话角色；非叙事字段返回 undefined。 */
export function roleOfField(field: string): 'user' | 'assistant' | undefined {
  if (field === 'prompt') return 'user';
  if (field === 'response') return 'assistant';
  return undefined;
}

/** 行 kind → 对话角色（保留给直接行映射/测试）。 */
export function roleOfKind(kind: string): 'user' | 'assistant' | undefined {
  if (kind === 'user/message') return 'user';
  if (kind === 'assistant/message') return 'assistant';
  return undefined;
}

/** 近因权重转发单源（util/decay.ts）。 */
export { decayWeight } from '../util/decay.js';

export interface ToCandidateOptions {
  now: number;
  halfLifeMs: number;
  /** 单条进卡的最大字符数（与 `recall.maxCharsPerEntry` 同源）。 */
  maxChars: number;
  /** 识别"这是我自己写的卡行"的谓词（由调用方从 render 层注入）。 */
  isOwnCard: (text: string) => boolean;
}

function excerptOf(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, Math.max(0, maxChars));
}

/**
 * 官方行 → 候选（供无检索面的直接行路径使用）。
 * 非对话行与自家卡行返回 undefined。
 */
export function rowToCandidate(
  sessionId: string,
  row: OfficialSessionRow,
  options: ToCandidateOptions,
): RecallCandidate | undefined {
  const role = roleOfKind(row.kind);
  if (role === undefined) return undefined;
  const text = redactSecrets(row.text).text;
  if (options.isOwnCard(text)) return undefined;
  return {
    sourceRef: sessionSourceRef(sessionId, row.seq),
    lane: LANE_DRSC,
    timeMs: row.time,
    excerpt: excerptOf(text, options.maxChars),
    role,
    rankPrior: 1,
  };
}

/** 官方检索命中 → 候选（field: prompt|response → user/assistant；rank 越小先验越大）。 */
export function hitToCandidate(hit: OfficialSearchHit, options: ToCandidateOptions): RecallCandidate | undefined {
  const role = roleOfField(hit.field);
  if (role === undefined) return undefined;
  const text = redactSecrets(hit.snippet).text;
  if (options.isOwnCard(text)) return undefined;
  return {
    sourceRef: sessionSourceRef(hit.sessionId, hit.seq),
    lane: LANE_DRSC,
    timeMs: hit.timeMs,
    excerpt: excerptOf(text, options.maxChars),
    role,
    rankPrior: 1 / (1 + Math.max(0, hit.rank)),
  };
}

/**
 * 按"相关度先验 × 近因权重"降序取前 N；权重相同按 sourceRef 稳定排序。
 */
export function selectCandidates(
  candidates: readonly RecallCandidate[],
  options: Pick<ToCandidateOptions, 'now' | 'halfLifeMs'>,
  maxResults: number,
): RecallCandidate[] {
  const scored = candidates.map((candidate) => ({
    candidate,
    score: candidate.rankPrior * decayWeight(candidate.timeMs, options.now, options.halfLifeMs),
  }));
  scored.sort((a, b) => (b.score - a.score) || (a.candidate.sourceRef < b.candidate.sourceRef ? -1 : 1));
  return scored.slice(0, Math.max(0, Math.floor(maxResults))).map((entry) => entry.candidate);
}
