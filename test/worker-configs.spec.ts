import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

// worker-configs.mjs 是无类型声明的纯 JS 部署脚本；用变量路径动态 import 绕过 TS 的静态模块解析。
const scriptPath = '../scripts/worker-configs.mjs';
const configs = await import(scriptPath);

const base = {
  name: 'colams',
  main: 'src/worker.ts',
  compatibility_date: '2026-12-23',
  observability: { enabled: true },
  vars: { RELAY_ALLOWED_HOSTS: 'migoo.ai', RELAY_REGION_ROUTES: 'should-be-stripped' },
};

const settings = {
  param: 'region',
  regions: {
    us: { placement: { region: 'aws:us-east-1' } },
    sg: { placement: 'aws:ap-southeast-1' },
  },
};

describe('buildWorkerConfigs', () => {
  const built = configs.buildWorkerConfigs(base, settings, { rootDir: process.cwd() });

  test('网关加 service bindings 与路由表，不加 placement', () => {
    expect(built.gatewayConfig.placement).toBeUndefined();
    expect(built.gatewayConfig.services).toEqual([
      { binding: 'RELAY_REGION_US', service: 'colams-us' },
      { binding: 'RELAY_REGION_SG', service: 'colams-sg' },
    ]);
    expect(built.gatewayConfig.vars.RELAY_REGION_PARAM).toBe('region');
    expect(JSON.parse(built.gatewayConfig.vars.RELAY_REGION_ROUTES)).toEqual({
      us: 'RELAY_REGION_US',
      sg: 'RELAY_REGION_SG',
    });
    expect(built.gatewayConfig.vars.RELAY_ALLOWED_HOSTS).toBe('migoo.ai');
    expect(built.gatewayConfig.main).toBe(resolve('src/worker.ts'));
  });

  test('区域 Worker 带对应 placement、禁用公开入口、不继承区域路由键', () => {
    const us = built.regions.find((r: { id: string }) => r.id === 'us');
    expect(us.config.name).toBe('colams-us');
    expect(us.config.placement).toEqual({ region: 'aws:us-east-1' });
    expect(us.config.workers_dev).toBe(false);
    expect(us.config.preview_urls).toBe(false);
    expect(us.config.services).toBeUndefined();
    expect(us.config.vars).toEqual({ RELAY_ALLOWED_HOSTS: 'migoo.ai' });
    expect(us.config.vars.RELAY_REGION_ROUTES).toBeUndefined();

    // placement 字符串简写转成 Wrangler 对象。
    expect(built.regions.find((r: { id: string }) => r.id === 'sg').config.placement).toEqual({
      region: 'aws:ap-southeast-1',
    });
  });

  test('允许 workerName 覆盖；重复/保留名/非法 id 都报错', () => {
    const custom = configs.buildWorkerConfigs(base, {
      param: 'region',
      regions: { us: { workerName: 'custom-us', placement: { region: 'aws:us-east-1' } } },
    }, { rootDir: process.cwd() });
    expect(custom.regions[0].workerName).toBe('custom-us');
    expect(custom.gatewayConfig.services[0].service).toBe('custom-us');

    expect(() => configs.buildWorkerConfigs(base, {
      param: 'region', regions: { param: { placement: { region: 'aws:us-east-1' } } },
    }, { rootDir: process.cwd() })).toThrow(/binding 名冲突/);

    expect(() => configs.buildWorkerConfigs(base, {
      param: 'region',
      regions: {
        us: { workerName: 'same', placement: { region: 'aws:us-east-1' } },
        sg: { workerName: 'same', placement: { region: 'aws:sg-east-1' } },
      },
    }, { rootDir: process.cwd() })).toThrow(/Worker 名重复/);

    expect(() => configs.buildWorkerConfigs(base, {
      param: 'region', regions: { 'Bad Id': { placement: { region: 'aws:us-east-1' } } },
    }, { rootDir: process.cwd() })).toThrow(/非法区域 id/);

    expect(() => configs.buildWorkerConfigs(base, {
      param: 'region', regions: { us: {} },
    }, { rootDir: process.cwd() })).toThrow(/缺少 placement/);
  });
});

describe('isWorkersBuildsCI', () => {
  test('存在非空 WRANGLER_CI_MATCH_TAG 时判定为 Workers Builds 环境', () => {
    expect(configs.isWorkersBuildsCI({ WRANGLER_CI_MATCH_TAG: 'worker-tag-123' })).toBe(true);
    expect(configs.isWorkersBuildsCI({ WRANGLER_CI_MATCH_TAG: '' })).toBe(false);
    expect(configs.isWorkersBuildsCI({ WRANGLER_CI_MATCH_TAG: '   ' })).toBe(false);
    expect(configs.isWorkersBuildsCI({})).toBe(false);
  });
});

describe('wranglerEnv', () => {
  test('用目标 Worker 名覆盖 Workers Builds 注入的 WRANGLER_CI_OVERRIDE_NAME', () => {
    const env = configs.wranglerEnv(
      'colams-us',
      {
        WRANGLER_CI_OVERRIDE_NAME: 'colams',
        PATH: '/usr/bin',
        WRANGLER_LOG_PATH: '/custom/wrangler.log',
      },
      '/tmp/ignored.log',
    );
    expect(env.WRANGLER_CI_OVERRIDE_NAME).toBe('colams-us');
    expect(env.WRANGLER_HIDE_BANNER).toBe('true');
    expect(env.WRANGLER_LOG_PATH).toBe('/custom/wrangler.log');
    expect(env.PATH).toBe('/usr/bin');
  });

  test('未设置日志路径时使用传入的 logPath；没有 CI 覆盖变量时也固定为目标名', () => {
    const env = configs.wranglerEnv('colams', {}, '/tmp/wrangler.log');
    expect(env.WRANGLER_CI_OVERRIDE_NAME).toBe('colams');
    expect(env.WRANGLER_LOG_PATH).toBe('/tmp/wrangler.log');
  });
});

describe('writeWorkerConfigs', () => {
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('从 relay-regions.json + wrangler.jsonc 写入网关与区域配置', () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-configs-'));
    tempRoots.push(root);
    writeFileSync(join(root, 'wrangler.jsonc'), JSON.stringify(base));
    writeFileSync(join(root, 'relay-regions.json'), JSON.stringify({
      regions: { us: { placement: { region: 'aws:us-east-1' } } },
    }));

    const result = configs.writeWorkerConfigs(root);
    expect(result.gatewayConfigPath).toBe(join(root, '.wrangler/worker-configs/gateway.json'));
    expect(result.regions).toHaveLength(1);
    const gateway = JSON.parse(readFileSync(result.gatewayConfigPath, 'utf8'));
    const region = JSON.parse(readFileSync(result.regions[0].configPath, 'utf8'));
    expect(gateway.vars.RELAY_REGION_PARAM).toBe('region');
    expect(gateway.services[0]).toEqual({ binding: 'RELAY_REGION_US', service: 'colams-us' });
    expect(region.placement).toEqual({ region: 'aws:us-east-1' });
  });
});
