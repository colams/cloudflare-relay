import { loadConfig } from '../shared/config.js';
import type { RelayConfig, RelayLimits } from '../shared/config.js';
import type { AppLogger, LogLevel } from '../shared/logger.js';
import { isColamsExemptPath } from '../shared/path-policy.js';
import { colamsMatches, isAuthorizedHeader } from './auth.js';
import { docsResponse } from './docs.js';
import { createWorkerLogger } from './logger.js';
import { listRegionIds, loadRegionRoutingConfig, resolveRegion } from './regions.js';
import type { RegionRoutingConfig } from './regions.js';
import { startTunnel } from './tunnel.js';
import type { ConnectTcpFn, LookupFn, RelayWebSocket } from './tunnel.js';

export interface RegionBindingFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface RelayWorkerEnv {
  RELAY_COLAMS?: string;
  RELAY_TOKEN?: string;
  RELAY_ALLOWED_HOSTS?: string;
  RELAY_ALLOWED_PORTS?: string;
  LOG_LEVEL?: string;
  RELAY_DOCS_ENABLED?: string;
  RELAY_DEBUG_ENABLED?: string;
  RELAY_EGRESS_CHECK_URL?: string;
  RELAY_EGRESS_CHECK_METHOD?: string;
  RELAY_REGION_PARAM?: string;
  RELAY_REGION_ROUTES?: string;
  /** 其余 key 里包含 Service Binding（区域路由的目标 Worker）。 */
  [key: string]: unknown;
}

export interface RelayWorkerPair {
  0: RelayWebSocket;
  1: RelayWebSocket;
}

export interface WorkerDeps {
  lookup: LookupFn;
  connectTcp: ConnectTcpFn;
  createWebSocketPair: () => RelayWorkerPair;
  /** 仅供测试替换 101 响应；默认用 Workers 的 Response webSocket 扩展。 */
  makeUpgradeResponse?: (client: RelayWebSocket) => Response;
  loggerFactory?: (level: LogLevel) => AppLogger;
  limits?: Partial<RelayLimits>;
  /** 仅供测试替换 /debug/egress 的上游 fetch。 */
  egressFetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

interface WorkerRuntime {
  lookup: LookupFn;
  connectTcp: ConnectTcpFn;
  createWebSocketPair: () => RelayWorkerPair;
  limits?: Partial<RelayLimits>;
  upgradeResponse: (client: RelayWebSocket) => Response;
  egressFetch: (input: string, init?: RequestInit) => Promise<Response>;
}

interface RouteContext {
  request: Request;
  pathname: string;
  config: RelayConfig;
  logger: AppLogger;
  runtime: WorkerRuntime;
}

type RouteHandler = (ctx: RouteContext) => Response | Promise<Response>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function notFoundResponse(): Response {
  return new Response('Not Found\n', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function defaultUpgradeResponse(client: RelayWebSocket): Response {
  return new Response(null, {
    status: 101,
    webSocket: client,
  } as unknown as ResponseInit);
}

function isRegionBindingFetcher(value: unknown): value is RegionBindingFetcher {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RegionBindingFetcher).fetch === 'function'
  );
}

async function debugEgress(
  egressFetch: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  method: 'GET' | 'POST',
): Promise<Response> {
  try {
    const upstream = await egressFetch(url, { method });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  } catch {
    return jsonResponse(502, { error: 'debug_egress_failed' });
  }
}

function handleHealthz(): Response {
  return jsonResponse(200, { ok: true });
}

function handleDocs(ctx: RouteContext): Response {
  return docsResponse(ctx.pathname, ctx.config) ?? notFoundResponse();
}

function handleDebugEgress(ctx: RouteContext): Promise<Response> | Response {
  const { config, runtime } = ctx;
  if (!config.debugEnabled || config.egressCheckUrl === '') {
    return notFoundResponse();
  }
  return debugEgress(runtime.egressFetch, config.egressCheckUrl, config.egressCheckMethod);
}

async function handleTunnel(ctx: RouteContext): Promise<Response> {
  const { request, config, logger, runtime } = ctx;
  const upgrade = (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
  if (!upgrade) {
    return new Response(JSON.stringify({ error: 'upgrade_required' }) + '\n', {
      status: 426,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        upgrade: 'websocket',
      },
    });
  }

  if (config.token !== '') {
    const authorized = await isAuthorizedHeader(
      request.headers.get('authorization'),
      config.token,
    );
    if (!authorized) {
      return new Response('Unauthorized\n', {
        status: 401,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'www-authenticate': 'Bearer',
        },
      });
    }
  }

  const pair = runtime.createWebSocketPair();
  const server = pair[1];
  const client = pair[0];
  // binaryType 必须在 accept() 前设置；否则新兼容日期下二进制消息会变成 Blob。
  server.binaryType = 'arraybuffer';
  server.accept();
  startTunnel(server, {
    config,
    limits: runtime.limits,
    logger,
    lookup: runtime.lookup,
    connectTcp: runtime.connectTcp,
  });
  return runtime.upgradeResponse(client);
}

/**
 * 精确路由表：按 URL 的 pathname 匹配，不把查询参数算进路由。
 * ?region=<id> 由网关在进入路由表之前单独处理（转发到区域 Worker）。
 */
const ROUTES: ReadonlyMap<string, RouteHandler> = new Map<string, RouteHandler>([
  ['/healthz', handleHealthz],
  ['/api', handleDocs],
  ['/api-json', handleDocs],
  ['/doc.html', handleDocs],
  ['/debug/egress', handleDebugEgress],
  ['/tunnel', handleTunnel],
]);

export function createWorkerApp(deps: WorkerDeps) {
  const loggerFactory = deps.loggerFactory ?? createWorkerLogger;
  const runtime: WorkerRuntime = {
    lookup: deps.lookup,
    connectTcp: deps.connectTcp,
    createWebSocketPair: deps.createWebSocketPair,
    limits: deps.limits,
    upgradeResponse: deps.makeUpgradeResponse ?? defaultUpgradeResponse,
    egressFetch: deps.egressFetch ?? fetch,
  };

  return {
    async fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
      let config: RelayConfig;
      let regionConfig: RegionRoutingConfig;
      try {
        config = loadConfig(env as Record<string, string | undefined>);
        regionConfig = loadRegionRoutingConfig(env);
      } catch (err) {
        return jsonResponse(500, { error: 'config_error', message: (err as Error).message });
      }

      const url = new URL(request.url);
      const pathname = url.pathname;
      const logger = loggerFactory(config.logLevel);

      // 除 /healthz 与 Worker 文档入口外，先过 X-Relay-Colams 门禁。
      if (!isColamsExemptPath(pathname)) {
        const providedColams = request.headers.get('x-relay-colams');
        if (!(await colamsMatches(providedColams, config.colams))) {
          return jsonResponse(403, { error: 'colams_required' });
        }
      }

      // 区域路由只在请求带上 ?<param>= 时才生效；缺省本地处理（当前 Worker）。
      // 注意：region 决定的是 Service Binding 目标，不能仅改执行环境；只有被绑定
      // 的区域 Worker 才配置了 placement。
      const regionDecision = resolveRegion(url, regionConfig);
      if (regionDecision.kind === 'unknown') {
        return jsonResponse(400, {
          error: 'unknown_region',
          region: regionDecision.region,
          available: listRegionIds(regionConfig),
        });
      }
      if (regionDecision.kind === 'region') {
        const binding = env[regionDecision.binding];
        if (!isRegionBindingFetcher(binding)) {
          return jsonResponse(500, {
            error: 'region_binding_missing',
            region: regionDecision.region,
          });
        }
        logger.info('region_route', { region: regionDecision.region });
        try {
          // 原样转发升级请求：保留 Upgrade 头、鉴权头、CF 上下文与原始 URL。
          return await binding.fetch(request);
        } catch (err) {
          logger.error('region_forward_failed', {
            region: regionDecision.region,
            message: err instanceof Error ? err.message : String(err),
          });
          return jsonResponse(502, {
            error: 'region_forward_failed',
            region: regionDecision.region,
          });
        }
      }

      const handler = ROUTES.get(pathname);
      if (!handler) return notFoundResponse();
      return handler({ request, pathname, config, logger, runtime });
    },
  };
}
