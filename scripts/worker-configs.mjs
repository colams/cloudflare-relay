import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const REGIONS_FILE = 'relay-regions.json';
const OUT_DIR = join('.wrangler', 'worker-configs');

const REGION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WORKER_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const RESERVED_BINDINGS = new Set(['RELAY_REGION_PARAM', 'RELAY_REGION_ROUTES']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new Error(`relay-regions.json 配置错误: ${message}`);
}

/** `us` → `RELAY_REGION_US`，与运行时 env 上的 Service Binding 名保持一致。 */
export function regionBindingName(regionId) {
  return 'RELAY_REGION_' + regionId.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

export function readBaseConfig(rootDir = ROOT_DIR) {
  const file = join(rootDir, 'wrangler.jsonc');
  if (!existsSync(file)) fail('找不到 wrangler.jsonc');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`wrangler.jsonc 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readRegionSettings(rootDir = ROOT_DIR) {
  const file = join(rootDir, REGIONS_FILE);
  if (!existsSync(file)) fail(`找不到 ${REGIONS_FILE}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`${REGIONS_FILE} 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) fail('顶层必须是对象');
  for (const key of Object.keys(parsed)) {
    if (key !== 'param' && key !== 'regions') fail(`未知顶层字段: ${key}`);
  }
  if (parsed.param !== undefined) {
    if (typeof parsed.param !== 'string' || !PARAM_NAME_RE.test(parsed.param.trim())) {
      fail('param 必须是合法的查询参数名');
    }
  }
  if (!isPlainObject(parsed.regions)) fail('regions 必须是对象');
  return { param: parsed.param === undefined ? 'region' : parsed.param.trim(), regions: parsed.regions };
}

/**
 * 从 wrangler.jsonc（网关基础配置）+ relay-regions.json 生成实际要部署的配置。
 * - 网关：加入 services 与 RELAY_REGION_ROUTES（默认 region 参数名写进 vars）；
 * - 各区域 Worker：复制基础 vars（去掉区域路由键）、加 placement、关闭 workers_dev/预览域名；
 * - 任何区域路由缺失 / 重名 / 保留名冲突都在这里抛错。
 */
export function buildWorkerConfigs(baseConfig, settings, { rootDir = ROOT_DIR, outDir = join(rootDir, OUT_DIR) } = {}) {
  if (!isPlainObject(baseConfig)) fail('wrangler 基础配置必须是对象');
  const gatewayName = baseConfig.name;
  if (typeof gatewayName !== 'string' || !WORKER_NAME_RE.test(gatewayName)) {
    fail('wrangler.jsonc 的 name 不是合法 Worker 名');
  }
  const param = settings.param;
  if (typeof param !== 'string' || !PARAM_NAME_RE.test(param)) fail('param 必须是合法的查询参数名');

  const mainAbs = resolve(rootDir, baseConfig.main ?? 'src/worker.ts');
  const schemaAbs = join(rootDir, 'node_modules/wrangler/config-schema.json');

  const baseVars = isPlainObject(baseConfig.vars) ? { ...baseConfig.vars } : {};
  delete baseVars.RELAY_REGION_PARAM;
  delete baseVars.RELAY_REGION_ROUTES;

  const regionList = [];
  const usedBindings = new Set(RESERVED_BINDINGS);
  const usedWorkerNames = new Set([gatewayName]);
  const routes = {};

  for (const [rawId, rawDef] of Object.entries(settings.regions)) {
    const id = rawId.trim();
    if (!REGION_ID_RE.test(id)) fail(`非法区域 id: ${rawId}`);
    if (!isPlainObject(rawDef)) fail(`区域 ${id} 必须是对象`);
    for (const key of Object.keys(rawDef)) {
      if (key !== 'placement' && key !== 'workerName') fail(`区域 ${id} 有未知字段: ${key}`);
    }
    const placement = typeof rawDef.placement === 'string'
      ? { region: rawDef.placement }
      : rawDef.placement;
    if (!isPlainObject(placement) || Object.keys(placement).length === 0) {
      fail(`区域 ${id} 缺少 placement`);
    }

    const workerName = rawDef.workerName ?? `${gatewayName}-${id}`;
    if (typeof workerName !== 'string' || !WORKER_NAME_RE.test(workerName)) {
      fail(`区域 ${id} 的 workerName 非法: ${String(workerName)}`);
    }
    if (usedWorkerNames.has(workerName)) fail(`Worker 名重复: ${workerName}`);
    usedWorkerNames.add(workerName);

    const binding = regionBindingName(id);
    if (usedBindings.has(binding)) fail(`区域 ${id} 的 binding 名冲突: ${binding}`);
    usedBindings.add(binding);
    routes[id] = binding;

    const regionConfig = { ...baseConfig };
    delete regionConfig.services;
    delete regionConfig.routes;
    delete regionConfig.route;
    regionConfig.name = workerName;
    regionConfig.main = mainAbs;
    regionConfig.vars = { ...baseVars };
    regionConfig.placement = placement;
    regionConfig.workers_dev = false;
    regionConfig.preview_urls = false;
    regionList.push({ id, workerName, binding, placement, config: regionConfig });
  }

  const gatewayConfig = { ...baseConfig };
  gatewayConfig.main = mainAbs;
  gatewayConfig.vars = {
    ...baseVars,
    RELAY_REGION_PARAM: param,
    RELAY_REGION_ROUTES: JSON.stringify(routes),
  };
  gatewayConfig.services = regionList.map(({ binding, workerName }) => ({ binding, service: workerName }));
  gatewayConfig.$schema = relative(outDir, schemaAbs).split('\\').join('/');
  for (const item of regionList) item.config.$schema = gatewayConfig.$schema;

  const gatewayConfigPath = join(outDir, 'gateway.json');
  const regions = regionList.map((item) => ({ ...item, configPath: join(outDir, `region-${item.id}.json`) }));
  return { gatewayName, gatewayConfig, gatewayConfigPath, regions };
}

export function writeWorkerConfigs(rootDir = ROOT_DIR) {
  const baseConfig = readBaseConfig(rootDir);
  const settings = readRegionSettings(rootDir);
  const outDir = join(rootDir, OUT_DIR);
  const built = buildWorkerConfigs(baseConfig, settings, { rootDir, outDir });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const writeJson = (file, value) => {
    writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  };
  writeJson(built.gatewayConfigPath, built.gatewayConfig);
  for (const region of built.regions) writeJson(region.configPath, region.config);
  console.log(`已生成 ${built.regions.length} 个区域 Worker 配置 + 网关配置：${relative(rootDir, outDir)}`);
  console.log('区域：' + (built.regions.map((r) => `${r.id} → ${r.workerName}`).join(', ') || '（无）'));
  return { ...built, rootDir, outDir };
}

/**
 * 构造调用 wrangler 的环境变量。
 * Workers Builds 的 Git 集成会注入 WRANGLER_CI_OVERRIDE_NAME=<CI 项目的 Worker 名>，
 * wrangler 发现配置里的 name 与它不同时会强制改成该值；多 Worker 部署时，
 * 区域 Worker 会被改名成网关并覆盖它，网关的 service binding 也就找不到目标（10143）。
 * 因此每次调用都按本次要部署的目标显式覆盖回真实 Worker 名。
 */
export function wranglerEnv(workerName, baseEnv = process.env, logPath) {
  const env = {
    ...baseEnv,
    WRANGLER_HIDE_BANNER: 'true',
  };
  // 默认日志目录在 ~/Library/Preferences 下，沙箱环境可能不可写；放进工作区。
  if (baseEnv.WRANGLER_LOG_PATH === undefined) {
    env.WRANGLER_LOG_PATH = logPath ?? join(ROOT_DIR, '.wrangler', 'logs', 'wrangler.log');
  }
  if (typeof workerName === 'string' && workerName !== '') {
    env.WRANGLER_CI_OVERRIDE_NAME = workerName;
  }
  return env;
}

/**
 * Workers Builds 的 Git 集成一个项目只能部署它绑定的那个 Worker：
 * 构建环境注入 WRANGLER_CI_MATCH_TAG（绑定 Worker 的 id），wrangler 部署前会校验目标
 * Worker 存在且 tag 相同，部署 colams-us / colams-sg 会被拒绝。此时 deploy() 只部署网关，
 * 区域 Worker 需在本地用 npm run deploy:regions 部署（或各自建立独立的 Builds 项目）。
 */
export function isWorkersBuildsCI(baseEnv = process.env) {
  const tag = baseEnv.WRANGLER_CI_MATCH_TAG;
  return typeof tag === 'string' && tag.trim() !== '';
}

function runWrangler(args, rootDir, workerName) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const logDir = join(rootDir, '.wrangler', 'logs');
  mkdirSync(logDir, { recursive: true });
  execFileSync(bin, ['wrangler', ...args], {
    cwd: rootDir,
    stdio: 'inherit',
    env: wranglerEnv(workerName, process.env, join(logDir, 'wrangler.log')),
  });
}

function build(rootDir) {
  const generated = writeWorkerConfigs(rootDir);
  for (const region of generated.regions) {
    const outdir = join(rootDir, 'dist-worker', region.workerName);
    runWrangler(['deploy', '--dry-run', '--config', region.configPath, '--outdir', outdir], rootDir, region.workerName);
  }
  runWrangler([
    'deploy', '--dry-run', '--config', generated.gatewayConfigPath,
    '--outdir', join(rootDir, 'dist-worker', generated.gatewayName),
  ], rootDir, generated.gatewayName);
}

function deploy(rootDir) {
  const generated = writeWorkerConfigs(rootDir);
  if (isWorkersBuildsCI()) {
    console.log('检测到 Workers Builds 环境：只部署网关 Worker（区域 Worker 需先通过 npm run deploy:regions 部署）');
    runWrangler(['deploy', '--config', generated.gatewayConfigPath], rootDir, generated.gatewayName);
    return;
  }
  // 必须先部署区域 Worker，网关的 service bindings 才能解析到已存在的目标。
  for (const region of generated.regions) {
    runWrangler(['deploy', '--config', region.configPath], rootDir, region.workerName);
  }
  runWrangler(['deploy', '--config', generated.gatewayConfigPath], rootDir, generated.gatewayName);
}

/** 只部署区域 Worker（创建/更新 colams-us、colams-sg），不触碰网关。 */
function deployRegions(rootDir) {
  const generated = writeWorkerConfigs(rootDir);
  for (const region of generated.regions) {
    runWrangler(['deploy', '--config', region.configPath], rootDir, region.workerName);
  }
}

function main(argv) {
  const command = argv[0] ?? 'generate';
  const rootDir = ROOT_DIR;
  if (command === 'generate') {
    writeWorkerConfigs(rootDir);
    return;
  }
  if (command === 'build') {
    build(rootDir);
    return;
  }
  if (command === 'deploy') {
    deploy(rootDir);
    return;
  }
  if (command === 'deploy-regions') {
    deployRegions(rootDir);
    return;
  }
  throw new Error(`未知命令: ${command}（支持 generate / build / deploy / deploy-regions）`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
