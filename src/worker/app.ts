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

const MIGOO_IP_REGION_URL = 'https://us.migoo.ai/beeai/api/v1/auth/ip-region';

export interface RegionBindingFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface RelayWorkerEnv {
  RELAY_COLAMS?: string;
  RELAY_TOKEN?: string;
  RELAY_ALLOWED_HOSTS?: string;
  RELAY_ALLOWED_PORTS?: string;
  RELAY_MAX_CONNS?: string;
  LOG_LEVEL?: string;
  RELAY_DOCS_ENABLED?: string;
  RELAY_DEBUG_ENABLED?: string;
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
  /** 仅供测试替换 /debug/egress/migoo 的上游 fetch。 */
  egressFetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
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

async function debugEgressMigoo(
  egressFetch: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<Response> {
  try {
    const upstream = await egressFetch(MIGOO_IP_REGION_URL, { method: 'POST' });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    return jsonResponse(502, {
      error: 'debug_egress_failed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export function createWorkerApp(deps: WorkerDeps) {
  const loggerFactory = deps.loggerFactory ?? createWorkerLogger;
  const upgradeResponse = deps.makeUpgradeResponse ?? defaultUpgradeResponse;
  const egressFetch = deps.egressFetch ?? fetch;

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

      // 与 Node 版一致：除 /healthz 与文档/静态资源路径外，先过 X-Relay-Colams。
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
        const logger = loggerFactory(config.logLevel);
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

      if (pathname === '/healthz') {
        return jsonResponse(200, { ok: true });
      }

      const docs = docsResponse(pathname, config);
      if (docs) return docs;

      if (config.debugEnabled && pathname === '/debug/egress/migoo') {
        return debugEgressMigoo(egressFetch);
      }

      if (pathname === '/tunnel') {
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

        const pair = deps.createWebSocketPair();
        const server = pair[1];
        const client = pair[0];
        // binaryType 必须在 accept() 前设置；否则新兼容日期下二进制消息会变成 Blob。
        server.binaryType = 'arraybuffer';
        server.accept();
        startTunnel(server, {
          config,
          limits: deps.limits,
          logger: loggerFactory(config.logLevel),
          lookup: deps.lookup,
          connectTcp: deps.connectTcp,
        });
        return upgradeResponse(client);
      }

      return new Response('Not Found\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    },
  };
}
