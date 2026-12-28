import { afterEach, describe, expect, test } from 'vitest';

import { createWorkerApp } from '../src/worker/app.js';
import type { RelayWorkerEnv, RelayWorkerPair, WorkerDeps } from '../src/worker/app.js';
import { FakeRelaySocket, FakeWebSocket, settle, silentLogger } from './worker-fakes.js';

const COLAMS = 'app-test-colams';
const TOKEN = 'app-test-token';
const active: FakeWebSocket[] = [];

afterEach(async () => {
  for (const ws of active.splice(0)) ws.emitClose();
  await settle();
});

function makeEnv(overrides: Partial<RelayWorkerEnv> = {}): RelayWorkerEnv {
  return {
    RELAY_COLAMS: COLAMS,
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOWED_HOSTS: 'qq.com',
    RELAY_ALLOWED_PORTS: '443',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

function makeApp(overrides: Partial<WorkerDeps> = {}) {
  let pair: { 0: FakeWebSocket; 1: FakeWebSocket } | null = null;
  const app = createWorkerApp({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connectTcp: async () => new FakeRelaySocket(),
    createWebSocketPair: () => {
      pair = { 0: new FakeWebSocket(0), 1: new FakeWebSocket(0) };
      active.push(pair[1]);
      return pair as unknown as RelayWorkerPair;
    },
    makeUpgradeResponse: (client) => ({ status: 101, webSocket: client }) as unknown as Response,
    loggerFactory: () => silentLogger(),
    ...overrides,
  });
  return { app, getPair: () => pair };
}

function request(path: string, headers: Record<string, string> = {}): Request {
  return new Request('https://relay.example' + path, { headers });
}

const upgradeHeaders = () => ({
  Upgrade: 'websocket',
  'X-Relay-Colams': COLAMS,
  Authorization: 'Bearer ' + TOKEN,
});

describe('Worker app 路由与门禁', () => {
  test('/healthz 不需要鉴权，返回 {"ok":true}', async () => {
    const { app } = makeApp();
    const res = await app.fetch(request('/healthz'), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('缺/错 X-Relay-Colams 返回 403；带对后 /tunnel 普通 HTTP 返回 426', async () => {
    const { app } = makeApp();
    const env = makeEnv();

    let res = await app.fetch(request('/tunnel'), env);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'colams_required' });

    res = await app.fetch(request('/tunnel', { 'X-Relay-Colams': 'wrong' }), env);
    expect(res.status).toBe(403);

    res = await app.fetch(request('/tunnel', { 'X-Relay-Colams': COLAMS }), env);
    expect(res.status).toBe(426);
    expect(res.headers.get('upgrade')).toBe('websocket');
    expect(await res.json()).toEqual({ error: 'upgrade_required' });
  });

  test('未知路径先过 colams；带对后 404', async () => {
    const { app } = makeApp();
    let res = await app.fetch(request('/nope'), makeEnv());
    expect(res.status).toBe(403);
    res = await app.fetch(request('/nope', { 'X-Relay-Colams': COLAMS }), makeEnv());
    expect(res.status).toBe(404);
  });

  test('文档入口不需要 colams；RELAY_DOCS_ENABLED=false 时 404', async () => {
    const { app } = makeApp();
    let res = await app.fetch(request('/api-json'), makeEnv());
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc.openapi).toBe('3.0.0');
    expect(doc.paths['/tunnel']).toBeTruthy();

    res = await app.fetch(request('/api'), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('/api-json');

    res = await app.fetch(request('/api-json'), makeEnv({ RELAY_DOCS_ENABLED: 'false' }));
    expect(res.status).toBe(404);
  });

  test('升级鉴权：colams 先于 Bearer；查询串 token 不接受；401 带 WWW-Authenticate', async () => {
    const { app, getPair } = makeApp();
    const env = makeEnv();

    let res = await app.fetch(request('/tunnel', { Upgrade: 'websocket', Authorization: 'Bearer ' + TOKEN }), env);
    // 没有 colams 时即使 Bearer 正确也先 403。
    expect(res.status).toBe(403);

    res = await app.fetch(request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }), env);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');

    res = await app.fetch(
      request('/tunnel?token=' + TOKEN, { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }),
      env,
    );
    // 查询串 token 不通过。
    expect(res.status).toBe(401);

    res = await app.fetch(
      request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS, Authorization: 'Bearer wrong' }),
      env,
    );
    expect(res.status).toBe(401);

    res = await app.fetch(request('/tunnel', upgradeHeaders()), env);
    expect(res.status).toBe(101);
    expect(getPair()).not.toBeNull();
    expect(getPair()![1].accepted).toBe(true);
    expect(getPair()![1].binaryType).toBe('arraybuffer');
    getPair()![1].emitClose();
  });

  test('RELAY_TOKEN 留空时只靠 colams 即可升级；未提供 createWebSocketPair 正确调用', async () => {
    const { app, getPair } = makeApp();
    const env = makeEnv({ RELAY_TOKEN: '' });
    const res = await app.fetch(
      request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }),
      env,
    );
    expect(res.status).toBe(101);
    expect(getPair()?.[1].accepted).toBe(true);
    getPair()?.[1].emitClose();
  });

  test('错误配置返回 500 config_error，且不回显 token 以外的环境变量内容', async () => {
    const { app } = makeApp();
    const res = await app.fetch(request('/healthz'), makeEnv({ LOG_LEVEL: 'not-a-level' }));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('config_error');
    expect(JSON.stringify(body)).not.toContain(COLAMS);
  });
});

describe('Worker app 区域路由', () => {
  test('?region=us 转发到对应 binding；缺省仍本地处理', async () => {
    const seen: Request[] = [];
    const { app, getPair } = makeApp();
    const env = makeEnv({
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: {
        fetch: async (req: Request) => {
          seen.push(req);
          return new Response('from-us', { status: 200 });
        },
      },
    });

    let res = await app.fetch(request('/healthz?region=us'), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('from-us');
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0].url).searchParams.get('region')).toBe('us');

    res = await app.fetch(request('/healthz'), env);
    expect(await res.json()).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(getPair()).toBeNull();
  });

  test('未知 region 返回 400，带可用区域且不暴露 binding 名', async () => {
    const { app } = makeApp();
    const env = makeEnv({
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: { fetch: async () => new Response('from-us') },
    });
    const res = await app.fetch(request('/healthz?region=nope'), env);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('unknown_region');
    expect(body.region).toBe('nope');
    expect(body.available).toEqual(['us']);
    expect(JSON.stringify(body)).not.toContain('RELAY_REGION_US');
  });

  test('colams 门禁先于 region 路由；非法入参不会触发转发', async () => {
    let called = 0;
    const { app } = makeApp();
    const env = makeEnv({
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: {
        fetch: async () => {
          called += 1;
          return new Response('from-us');
        },
      },
    });
    const res = await app.fetch(request('/tunnel?region=us', { Upgrade: 'websocket' }), env);
    expect(res.status).toBe(403);
    expect(called).toBe(0);
  });

  test('routes 指向的 binding 不存在 → 500，不静默回退本地', async () => {
    const { app } = makeApp();
    const env = makeEnv({ RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }) });
    const res = await app.fetch(request('/healthz?region=us'), env);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('region_binding_missing');
  });

  test('binding.fetch 抛错 → 502', async () => {
    const { app } = makeApp();
    const env = makeEnv({
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: {
        fetch: async () => {
          throw new Error('binding down');
        },
      },
    });
    const res = await app.fetch(request('/healthz?region=us'), env);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('region_forward_failed');
  });

  test('RELAY_REGION_ROUTES 非法 → 500 config_error', async () => {
    const { app } = makeApp();
    const res = await app.fetch(request('/healthz'), makeEnv({ RELAY_REGION_ROUTES: 'not-json' }));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('config_error');
  });

  test('RELAY_REGION_PARAM 可改入参名', async () => {
    let called = 0;
    const { app } = makeApp();
    const env = makeEnv({
      RELAY_REGION_PARAM: 'area',
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: {
        fetch: async () => {
          called += 1;
          return new Response('from-us');
        },
      },
    });
    expect((await app.fetch(request('/healthz?area=us'), env)).status).toBe(200);
    expect(called).toBe(1);
    expect((await app.fetch(request('/healthz?region=us'), env)).status).toBe(200); // 不是配置的入参名 → 本地
    expect(called).toBe(1);
  });

  test('绑定返回的 101 Response 与 Upgrade 头原样透传', async () => {
    let seenUpgrade: string | null = null;
    const fake101 = { status: 101 } as unknown as Response;
    const { app } = makeApp();
    const env = makeEnv({
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: {
        fetch: async (req: Request) => {
          seenUpgrade = req.headers.get('upgrade');
          return fake101;
        },
      },
    });
    const res = await app.fetch(
      request('/tunnel?region=us', { ...upgradeHeaders() }),
      env,
    );
    expect(res).toBe(fake101);
    expect(seenUpgrade).toBe('websocket');
  });
});

describe('Worker app /debug/egress（统一出网探针）', () => {
  test('默认关闭：带 colams 也返回 404，且不请求上游', async () => {
    let called = 0;
    const { app } = makeApp({
      egressFetch: async () => {
        called += 1;
        return new Response('{}');
      },
    });
    const env = makeEnv({
      RELAY_DEBUG_ENABLED: 'true',
      RELAY_EGRESS_CHECK_URL: 'https://probe.example/ip-region',
    });
    let res = await app.fetch(request('/debug/egress', { 'X-Relay-Colams': COLAMS }), makeEnv());
    expect(res.status).toBe(404);
    res = await app.fetch(request('/debug/egress', { 'X-Relay-Colams': COLAMS }), env);
    expect(res.status).toBe(200);
    expect(called).toBe(1);
  });

  test('开启后请求配置的探针地址（方法由 RELAY_EGRESS_CHECK_METHOD 指定）并透传 status 与 body', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const upstreamBody = JSON.stringify({ code: 0, message: 'success', results: { region: 'US', cid: 'SG' } });
    const { app } = makeApp({
      egressFetch: async (url, init) => {
        calls.push({ url, method: init?.method });
        return new Response(upstreamBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const res = await app.fetch(
      request('/debug/egress', { 'X-Relay-Colams': COLAMS }),
      makeEnv({
        RELAY_DEBUG_ENABLED: 'true',
        RELAY_EGRESS_CHECK_URL: 'https://us.migoo.ai/beeai/api/v1/auth/ip-region',
        RELAY_EGRESS_CHECK_METHOD: 'POST',
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(upstreamBody);
    expect(calls).toEqual([
      { url: 'https://us.migoo.ai/beeai/api/v1/auth/ip-region', method: 'POST' },
    ]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('仍需 colams；上游抛错返回 502', async () => {
    const { app } = makeApp({
      egressFetch: async () => {
        throw new Error('upstream down');
      },
    });
    const env = makeEnv({
      RELAY_DEBUG_ENABLED: 'true',
      RELAY_EGRESS_CHECK_URL: 'https://probe.example/ip-region',
    });

    let res = await app.fetch(request('/debug/egress'), env);
    expect(res.status).toBe(403);

    res = await app.fetch(
      request('/debug/egress', { 'X-Relay-Colams': COLAMS }),
      env,
    );
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('debug_egress_failed');
  });

  test('带 ?region=us 时先走区域转发，不在 Gateway 本地请求探针', async () => {
    let debugCalls = 0;
    const { app } = makeApp({
      egressFetch: async () => {
        debugCalls += 1;
        return new Response('{}');
      },
    });
    const env = makeEnv({
      RELAY_DEBUG_ENABLED: 'true',
      RELAY_EGRESS_CHECK_URL: 'https://probe.example/ip-region',
      RELAY_REGION_ROUTES: JSON.stringify({ us: 'RELAY_REGION_US' }),
      RELAY_REGION_US: { fetch: async () => new Response('from-region') },
    });
    const res = await app.fetch(
      request('/debug/egress?region=us', { 'X-Relay-Colams': COLAMS }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('from-region');
    expect(debugCalls).toBe(0);
  });
});
