import type { LogLevel } from './logger.js';
import { parseHostSuffixes } from './host-policy.js';

export interface RelayLimits {
  handshakeTimeoutMs: number;
  connectTimeoutMs: number;
  maxPayloadBytes: number;
  wsHighWaterBytes: number;
  maxAddressesPerHost: number;
  /** 单条 WebSocket 连接上同时活动（opening + open）的流上限。 */
  maxStreamsPerConnection: number;
}

/** 协议层与资源限制常量。connectTimeoutMs 15s：跨境 DNS+TCP 建连实测 3–10s，留足缓冲避免擦边超时。 */
export const LIMITS: RelayLimits = Object.freeze({
  handshakeTimeoutMs: 10_000,
  connectTimeoutMs: 15_000,
  maxPayloadBytes: 32 * 1024,
  wsHighWaterBytes: 1024 * 1024,
  maxAddressesPerHost: 16,
  maxStreamsPerConnection: 64,
});

export interface RelayConfig {
  token: string;
  colams: string;
  /** null = 允许所有合法域名（未设置或 *）；string[] = 后缀白名单。 */
  allowedHosts: string[] | null;
  allowedPorts: Set<number>;
  logLevel: LogLevel;
  docsEnabled: boolean;
  /** 是否启用 /debug/* 诊断路由。 */
  debugEnabled: boolean;
  /** /debug/egress 的出网探针 URL；空字符串表示未配置。 */
  egressCheckUrl: string;
  /** /debug/egress 探针的请求方法。 */
  egressCheckMethod: 'GET' | 'POST';
}

export const DEFAULT_ALLOWED_PORTS = '443,80';
export const DEFAULT_COLAMS = 'colams';

const LOG_LEVELS: ReadonlySet<LogLevel> = new Set(['debug', 'info', 'warn', 'error', 'silent']);

export function parsePortList(raw: string | number): Set<number> {
  const text = String(raw ?? '');
  const ports = new Set<number>();
  for (const part of text.split(',')) {
    const item = part.trim();
    if (!item) continue;
    if (!/^[0-9]+$/.test(item)) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    const port = Number(item);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    ports.add(port);
  }
  if (ports.size === 0) throw new Error('端口白名单不能为空');
  return ports;
}

function parseBoolean(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

/**
 * 从 Worker 环境变量读取配置。默认只需设置 RELAY_COLAMS（对应 X-Relay-Colams 请求头）：
 * - RELAY_TOKEN 不设置时，/tunnel 不要求 Authorization Bearer，只靠 X-Relay-Colams 门禁；
 * - RELAY_ALLOWED_HOSTS 不设置（或设为 *）时，允许所有合法域名（仍拒绝 IP 字面量与非法 host）；
 *   设置具体逗号分隔的后缀清单时，只允许清单内的域名及其子域。
 * 任何非法配置都会抛出错误，由 Worker 入口返回 500 config_error。
 */
export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  const token = String(env.RELAY_TOKEN ?? '').trim();
  if (/\s/.test(token)) throw new Error('RELAY_TOKEN 不能包含空白字符');

  const colams = String(env.RELAY_COLAMS ?? DEFAULT_COLAMS).trim();
  if (!colams) throw new Error('RELAY_COLAMS 不能为空');
  if (/\s/.test(colams)) throw new Error('RELAY_COLAMS 不能包含空白字符');

  const allowedHostsRaw = typeof env.RELAY_ALLOWED_HOSTS === 'string' ? env.RELAY_ALLOWED_HOSTS.trim() : '';
  // 未设置或显式 * → 允许所有合法域名；否则按逗号分隔的后缀清单解析。
  const allowedHosts: string[] | null = allowedHostsRaw === '' || allowedHostsRaw === '*' ? null : parseHostSuffixes(allowedHostsRaw);
  const allowedPorts = parsePortList(env.RELAY_ALLOWED_PORTS ?? DEFAULT_ALLOWED_PORTS);

  const logLevelRaw = String(env.LOG_LEVEL ?? 'info').trim().toLowerCase() || 'info';
  if (!LOG_LEVELS.has(logLevelRaw as LogLevel)) {
    throw new Error(`LOG_LEVEL 只能是: ${[...LOG_LEVELS].join(', ')}`);
  }
  const docsEnabled = parseBoolean(env.RELAY_DOCS_ENABLED, 'RELAY_DOCS_ENABLED', true);
  const debugEnabled = parseBoolean(env.RELAY_DEBUG_ENABLED, 'RELAY_DEBUG_ENABLED', false);

  // 通用出网探针：不内置任何第三方地址，由部署方通过环境变量提供。
  const egressCheckUrlRaw = String(env.RELAY_EGRESS_CHECK_URL ?? '').trim();
  if (egressCheckUrlRaw !== '') {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(egressCheckUrlRaw);
    } catch {
      throw new Error('RELAY_EGRESS_CHECK_URL 不是合法的 URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('RELAY_EGRESS_CHECK_URL 只支持 http 或 https');
    }
  }
  const egressCheckMethodRaw = String(env.RELAY_EGRESS_CHECK_METHOD ?? 'GET').trim().toUpperCase() || 'GET';
  if (egressCheckMethodRaw !== 'GET' && egressCheckMethodRaw !== 'POST') {
    throw new Error('RELAY_EGRESS_CHECK_METHOD 只能是 GET 或 POST');
  }

  return {
    token,
    colams,
    allowedHosts,
    allowedPorts,
    logLevel: logLevelRaw as LogLevel,
    docsEnabled,
    debugEnabled,
    egressCheckUrl: egressCheckUrlRaw,
    egressCheckMethod: egressCheckMethodRaw,
  };
}
