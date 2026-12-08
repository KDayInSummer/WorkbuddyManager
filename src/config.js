import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 桌面客户端打包后 app 目录在 asar 里只读，数据与配置改放到用户目录
// （Electron 主进程通过环境变量传入，例如 %APPDATA%\WorkBuddy账号管理器）。
export const DATA_DIR = process.env.WORKBUDDY_DATA_DIR
  ? path.resolve(process.env.WORKBUDDY_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const CONFIG_PATH = process.env.WORKBUDDY_CONFIG_PATH
  ? path.resolve(process.env.WORKBUDDY_CONFIG_PATH)
  : path.join(ROOT_DIR, 'config.json');
const EXAMPLE_PATH = path.join(ROOT_DIR, 'config.example.json');

const DEFAULTS = {
  mock: false,
  defaultDomain: 'www.workbuddy.cn',
  pluginBase: 'https://www.codebuddy.cn',
  ssoBase: 'https://api.account.tencent.com',
  clientCode: 'workbuddy',
  stateToken: '',
  endpoints: {
    checkinStatus: '/v2/billing/meter/checkin-activity-status',
    checkinStatusFallback: '/v2/billing/meter/checkin-status',
    checkinClaim: '/v2/billing/meter/daily-checkin',
    resourceSummary: '/billing/meter/get-user-resource-summary',
    refreshToken: '/v2/plugin/auth/token/refresh',
    authState: '/v2/plugin/auth/state',
    authToken: '/v2/plugin/auth/token',
    loginAccount: '/v2/plugin/login/account',
    sendSmsCode: '/v1/auth/sms/code/send',
    verifySmsCode: '/v1/auth/sms/code/verify'
  },
  schedule: { enabled: false, time: '09:00' },
  requestTimeoutMs: 20000
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = base[key];
    out[key] = current && typeof current === 'object' && !Array.isArray(current)
      ? deepMerge(current, value)
      : value;
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

fs.mkdirSync(DATA_DIR, { recursive: true });

if (!fs.existsSync(CONFIG_PATH)) {
  const seed = readJson(EXAMPLE_PATH) ?? DEFAULTS;
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(seed, null, 2)}\n`, 'utf8');
}

let cached = null;

export function loadConfig() {
  if (!cached) cached = deepMerge(DEFAULTS, readJson(CONFIG_PATH) ?? {});
  return cached;
}

/** 只允许修改配置白名单，避免把任意内容写进配置文件。 */
export function updateConfig(patch) {
  const allowed = ['mock', 'requestTimeoutMs', 'schedule', 'endpoints', 'defaultDomain', 'ssoBase', 'clientCode', 'stateToken'];
  const safe = {};
  for (const key of allowed) {
    if (patch?.[key] !== undefined) safe[key] = patch[key];
  }
  const next = deepMerge(loadConfig(), safe);
  if (next.schedule) {
    next.schedule.enabled = Boolean(next.schedule.enabled);
    if (!/^\d{2}:\d{2}$/.test(String(next.schedule.time ?? ''))) next.schedule.time = '09:00';
  }
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  cached = next;
  return next;
}

export function publicConfig() {
  const c = loadConfig();
  return {
    mock: c.mock,
    defaultDomain: c.defaultDomain,
    endpoints: c.endpoints,
    schedule: c.schedule,
    requestTimeoutMs: c.requestTimeoutMs
  };
}
