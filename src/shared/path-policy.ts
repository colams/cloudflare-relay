/**
 * 对 X-Relay-Colams 豁免的路径：健康检查与 Worker 文档入口。
 */
const EXEMPT_PATHS = new Set(['/healthz', '/api', '/api-json', '/doc.html']);

export function isColamsExemptPath(pathname: string): boolean {
  return EXEMPT_PATHS.has(pathname);
}
