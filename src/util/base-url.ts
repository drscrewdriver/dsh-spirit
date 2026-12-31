/**
 * 宿主同源 HTTP 基址解析（prime/embed 等旁路客户端共用）。
 *
 * 优先级：显式 baseUrl > 首个 trustedHosts 条目（补 http://）> 宿主 webServer 端口 > 127.0.0.1:8080。
 * Host 头回显首个 trustedHosts 原串（宿主 apiFence 的信任门是精确匹配，条目省略端口而 URL 带端口会失配）。
 */
export function resolveHostBaseUrl(
  explicit: string | undefined,
  trustedHosts?: readonly string[],
  localPort?: number | undefined,
): string {
  const trimmed = explicit?.trim() ?? '';
  if (trimmed !== '') return trimmed;
  const pick = trustedHosts?.find((entry) => entry.trim() !== '')?.trim();
  if (pick !== undefined && pick !== '') return /^https?:\/\//u.test(pick) ? pick : `http://${pick}`;
  if (typeof localPort === 'number' && Number.isFinite(localPort) && localPort > 0) return `http://127.0.0.1:${Math.floor(localPort)}`;
  return 'http://127.0.0.1:8080';
}
