export const DEFAULT_REGION_PARAM = 'region';

/** 区域路由的运行时配置：把 ?region= 的入参值映射到 env 里的 service binding。 */
export interface RegionRoutingConfig {
  /** 查询参数名，默认 region。 */
  param: string;
  /** region id → env 中的 Service Binding 名称。 */
  routes: ReadonlyMap<string, string>;
}

export interface RegionRoutingEnv {
  RELAY_REGION_PARAM?: string;
  RELAY_REGION_ROUTES?: string;
}

export type RegionDecision =
  | { kind: 'local' }
  | { kind: 'region'; region: string; binding: string }
  | { kind: 'unknown'; region: string };

const REGION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const BINDING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function configError(message: string): Error {
  return new Error(`区域路由配置错误: ${message}`);
}

/**
 * 解析区域路由配置：
 * - RELAY_REGION_PARAM: 入参名（默认 region），用于 ?region=us；
 * - RELAY_REGION_ROUTES: JSON 对象，形如 {"us":"RELAY_REGION_US"}，值是 env 上的
 *   Service Binding 名称。未设置 / 空对象表示没有区域可路由，所有请求本地执行
 *   （区域 Worker 也使用这个形态）。
 * 非法配置直接抛错，由 app 统一返回 500 config_error，避免悄悄回退到本地。
 */
export function loadRegionRoutingConfig(env: RegionRoutingEnv): RegionRoutingConfig {
  const rawParam = typeof env.RELAY_REGION_PARAM === 'string' ? env.RELAY_REGION_PARAM.trim() : '';
  const param = rawParam === '' ? DEFAULT_REGION_PARAM : rawParam;
  if (!PARAM_NAME_RE.test(param)) {
    throw configError('RELAY_REGION_PARAM 不是合法的查询参数名');
  }

  const routes = new Map<string, string>();
  const raw = typeof env.RELAY_REGION_ROUTES === 'string' ? env.RELAY_REGION_ROUTES.trim() : '';
  if (raw === '') return { param, routes };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configError('RELAY_REGION_ROUTES 必须是 JSON 对象');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw configError('RELAY_REGION_ROUTES 必须是 JSON 对象');
  }

  for (const [region, binding] of Object.entries(parsed as Record<string, unknown>)) {
    if (!REGION_ID_RE.test(region)) {
      throw configError(`非法区域 id: ${region}`);
    }
    if (typeof binding !== 'string' || !BINDING_NAME_RE.test(binding)) {
      throw configError(`区域 ${region} 的 binding 名非法`);
    }
    if (routes.has(region)) {
      throw configError(`区域 id 重复: ${region}`);
    }
    routes.set(region, binding);
  }
  return { param, routes };
}

/**
 * 没有 routes 时忽略 region 入参（用于区域 Worker 直接执行本地逻辑）。
 * 有 routes 时：不带 / 空值 → 本地；命中 → 对应区域；其余 → unknown（由 app 返回 400）。
 */
export function resolveRegion(url: URL, config: RegionRoutingConfig): RegionDecision {
  if (config.routes.size === 0) return { kind: 'local' };
  const raw = url.searchParams.get(config.param);
  if (raw === null) return { kind: 'local' };
  const region = raw.trim();
  if (region === '') return { kind: 'local' };
  const binding = config.routes.get(region);
  if (binding === undefined) return { kind: 'unknown', region };
  return { kind: 'region', region, binding };
}

/** 供错误响应使用：只暴露区域 id，不暴露 Service Binding 名。 */
export function listRegionIds(config: RegionRoutingConfig): string[] {
  return [...config.routes.keys()].sort();
}
