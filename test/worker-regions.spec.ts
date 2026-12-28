import { describe, expect, test } from 'vitest';

import {
  DEFAULT_REGION_PARAM,
  listRegionIds,
  loadRegionRoutingConfig,
  resolveRegion,
} from '../src/worker/regions.js';

describe('loadRegionRoutingConfig', () => {
  test('未配置区域路由时使用默认 param 且 routes 为空（本地执行）', () => {
    const config = loadRegionRoutingConfig({});
    expect(config.param).toBe(DEFAULT_REGION_PARAM);
    expect(config.param).toBe('region');
    expect(config.routes.size).toBe(0);
  });

  test('解析 RELAY_REGION_ROUTES 与自定义 RELAY_REGION_PARAM', () => {
    const config = loadRegionRoutingConfig({
      RELAY_REGION_PARAM: ' area ',
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US', sg: 'RELAY_REGION_SG' }),
    });
    expect(config.param).toBe('area');
    expect(config.routes.get('us')).toBe('RELAY_REGION_US');
    expect(listRegionIds(config)).toEqual(['sg', 'us']);
  });

  test('非法配置抛错，不静默回退', () => {
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: 'not-json' })).toThrow(/RELAY_REGION_ROUTES/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: '[]' })).toThrow(/RELAY_REGION_ROUTES/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: 'null' })).toThrow(/RELAY_REGION_ROUTES/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: JSON.stringify({ US: 'RELAY_REGION_US' }) })).toThrow(/区域 id/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: JSON.stringify({ us: 'bad binding' }) })).toThrow(/binding/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_ROUTES: JSON.stringify({ us: 123 }) })).toThrow(/binding/);
    expect(() => loadRegionRoutingConfig({ RELAY_REGION_PARAM: 'has space' })).toThrow(/RELAY_REGION_PARAM/);
  });
});

describe('resolveRegion', () => {
  const config = loadRegionRoutingConfig({
    RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US', sg: 'RELAY_REGION_SG' }),
  });

  test('缺省、空值、自定义 param 缺失都走本地', () => {
    expect(resolveRegion(new URL('https://relay.example/tunnel'), config)).toEqual({ kind: 'local' });
    expect(resolveRegion(new URL('https://relay.example/tunnel?region='), config)).toEqual({ kind: 'local' });
    expect(resolveRegion(new URL('https://relay.example/tunnel?other=us'), config)).toEqual({ kind: 'local' });
  });

  test('命中 region 返回对应 binding；trim 前后空白', () => {
    expect(resolveRegion(new URL('https://relay.example/tunnel?region=us'), config)).toEqual({
      kind: 'region',
      region: 'us',
      binding: 'RELAY_REGION_US',
    });
    expect(resolveRegion(new URL('https://relay.example/tunnel?region=%20sg%20'), config)).toEqual({
      kind: 'region',
      region: 'sg',
      binding: 'RELAY_REGION_SG',
    });
  });

  test('未知 region 返回 unknown，不静默回退到本地', () => {
    expect(resolveRegion(new URL('https://relay.example/tunnel?region=nope'), config)).toEqual({
      kind: 'unknown',
      region: 'nope',
    });
  });

  test('区域 Worker 没有 routes 时忽略 region 入参（本地执行）', () => {
    const localOnly = loadRegionRoutingConfig({});
    expect(resolveRegion(new URL('https://relay.example/tunnel?region=us'), localOnly)).toEqual({ kind: 'local' });
  });

  test('RELAY_REGION_PARAM 可改入参名', () => {
    const custom = loadRegionRoutingConfig({
      RELAY_REGION_PARAM: 'area',
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
    });
    expect(resolveRegion(new URL('https://relay.example/tunnel?area=us'), custom).kind).toBe('region');
    expect(resolveRegion(new URL('https://relay.example/tunnel?region=us'), custom)).toEqual({ kind: 'local' });
  });
});
