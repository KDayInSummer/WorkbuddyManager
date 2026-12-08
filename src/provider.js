import { loadConfig } from './config.js';
import { getToken, getRefreshToken, updateAccount } from './store.js';

/** 只允许把令牌发往官方域名，避免账号记录被改后把 Bearer 发到陌生主机。 */
const ALLOWED_HOSTS = ['www.workbuddy.cn', 'www.codebuddy.cn'];

export class ApiError extends Error {
  constructor(message, { status = 0, body = null, code = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

export function isMock() {
  return Boolean(loadConfig().mock);
}

function cfg() {
  return loadConfig();
}

function joinUrl(base, pathname) {
  return `${String(base).replace(/\/+$/, '')}/${String(pathname).replace(/^\/+/, '')}`;
}

function resolveBase(account) {
  const domain = String(account?.domain || '').trim();
  if (ALLOWED_HOSTS.includes(domain)) return `https://${domain}`;
  const fallback = String(cfg().defaultDomain || 'www.workbuddy.cn').trim();
  return `https://${ALLOWED_HOSTS.includes(fallback) ? fallback : 'www.workbuddy.cn'}`;
}

function authHeaders(account, token) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (account?.uid) headers['X-User-Id'] = String(account.uid);
  if (account?.domain) headers['X-Domain'] = String(account.domain);
  return headers;
}

/**
 * 官方接口统一信封：{ code, msg, data }，code === 0 为成功。
 * 网络层与业务码都归一化成 ApiError，401/403 交给上层决定是否刷新令牌。
 */
async function callApi(account, pathname, { method = 'GET', body, token, extraHeaders = {} } = {}) {
  const c = cfg();
  const url = joinUrl(resolveBase(account), pathname);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), c.requestTimeoutMs ?? 20000);
  try {
    const res = await fetch(url, {
      method,
      headers: { ...authHeaders(account, token), ...extraHeaders },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      signal: controller.signal
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: String(text).slice(0, 300) };
    }
    const bizCode = data && typeof data === 'object' && typeof data.code === 'number' ? data.code : null;
    // 401/403 一定当鉴权失败；其余 4xx 只要带业务码就交回调用方判断
    // （例如领取接口用 HTTP 400 + code 10001 表示「今天已签到」，这是正常业务结果而非错误）。
    const businessEnvelope = bizCode !== null && res.status < 500;
    if (!res.ok && !businessEnvelope) {
      const message = (data && (data.msg || data.message || data.errMessage)) || `接口返回 ${res.status}`;
      throw new ApiError(`接口返回 ${res.status}：${message}`, { status: res.status, body: data, code: bizCode });
    }
    if (!res.ok && (res.status === 401 || res.status === 403)) {
      throw new ApiError(`接口返回 ${res.status}`, { status: res.status, body: data, code: bizCode });
    }
    return { data, bizCode };
  } catch (error) {
    if (error.name === 'AbortError') throw new ApiError('请求超时，请检查网络或代理');
    if (error instanceof ApiError) throw error;
    throw new ApiError(`请求失败：${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function isAuthError(error) {
  return error instanceof ApiError
    && (error.status === 401 || error.status === 403 || error.code === 401 || error.code === 403);
}

/* ------------------------------- 令牌刷新 ------------------------------- */

export async function refreshAccessToken(account) {
  if (isMock()) return null;
  const refresh = getRefreshToken(account);
  if (!refresh) return null;
  const { data, bizCode } = await callApi(account, cfg().endpoints.refreshToken, {
    method: 'POST',
    body: {},
    extraHeaders: { 'X-Refresh-Token': refresh }
  });
  if (bizCode !== 0 || !data?.data) {
    throw new ApiError(data?.msg || '刷新令牌失败，请重新登录客户端后再导入', { code: bizCode, body: data });
  }
  const payload = data.data;
  const token = payload.accessToken || payload.access_token;
  if (!token) throw new ApiError('刷新接口没有返回 accessToken', { body: data });
  return {
    token: String(token),
    refreshToken: String(payload.refreshToken || payload.refresh_token || refresh),
    expiresAt: payload.expiresIn
      ? new Date(Date.now() + Number(payload.expiresIn) * 1000).toISOString()
      : null
  };
}

/** 遇到 401 刷新一次再重试；刷新失败则提示重新导入。 */
async function withTokenRetry(account, run) {
  const token = getToken(account);
  if (!token && !isMock()) {
    throw new ApiError('账号凭证缺失，请在客户端登录后重新导入该账号', { status: 401 });
  }
  try {
    return await run(token, null);
  } catch (error) {
    if (!isAuthError(error)) throw error;
    let refreshed = null;
    try {
      refreshed = await refreshAccessToken(account);
    } catch {
      refreshed = null;
    }
    if (!refreshed) {
      throw new ApiError('登录态已失效（401），请在客户端重新登录后重新导入该账号', { status: 401 });
    }
    // 必须把新令牌写回存储：官方 refresh token 可能轮换，
    // 不落盘的话下次还会用旧的 refresh token，最终导致整条链失效。
    updateAccount(account.id, {
      token: refreshed.token,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt
    });
    return run(refreshed.token, refreshed);
  }
}

/* --------------------------------- 签到 --------------------------------- */

function checkedInFlag(payload) {
  return Boolean(payload?.today_checked_in ?? payload?.todayCheckedIn ?? false);
}

async function fetchCheckinStatus(account, token) {
  const c = cfg();
  const paths = [c.endpoints.checkinStatus, c.endpoints.checkinStatusFallback].filter(Boolean);
  let lastError = null;
  for (const pathname of paths) {
    try {
      const { data, bizCode } = await callApi(account, pathname, { method: 'POST', body: {}, token });
      if (bizCode === 0) return data?.data ?? {};
      lastError = new ApiError(data?.msg || `签到状态接口返回 code=${bizCode}`, { body: data, code: bizCode });
    } catch (error) {
      lastError = error;
      if (isAuthError(error)) throw error;
    }
  }
  if (lastError) throw lastError;
  return {};
}

async function fetchBalance(account, token) {
  try {
    const { data, bizCode } = await callApi(account, cfg().endpoints.resourceSummary, { method: 'POST', body: {}, token });
    if (bizCode !== 0) return null;
    const value = Number(data?.data?.TotalCredits);
    return Number.isFinite(value) ? value : null;
  } catch (error) {
    if (isAuthError(error)) throw error;
    return null;
  }
}

export async function fetchAccountInfo(account) {
  if (isMock()) {
    return {
      points: account.points ?? 300 + Math.floor(Math.random() * 2600),
      checkinTotal: Number(account.checkinTotal) || 0,
      streakDays: Number(account.streakDays) || 0,
      checkedInToday: Boolean(account.checkedInToday && isSameLocalDay(account.lastCheckinAt))
    };
  }

  return withTokenRetry(account, async (token) => {
    const status = await fetchCheckinStatus(account, token);
    const balance = await fetchBalance(account, token);
    return {
      points: balance,
      checkinTotal: Number(status.total_credits) || 0,
      streakDays: Number(status.streak_days) || 0,
      checkedInToday: checkedInFlag(status),
      activityActive: status.active !== false,
      activeEndTime: status.end_time || null,
      dailyCredit: Number(status.daily_credit) || 0
    };
  });
}

export async function claimCheckin(account) {
  if (isMock()) {
    if (account.checkedInToday && isSameLocalDay(account.lastCheckinAt)) {
      return { success: false, alreadyCheckedIn: true, credits: 0, message: '今日已领取' };
    }
    const credits = 100;
    return {
      success: true,
      alreadyCheckedIn: false,
      credits,
      points: (Number(account.points) || 0) + credits,
      checkinTotal: (Number(account.checkinTotal) || 0) + credits,
      message: `领取成功，+${credits} 积分`
    };
  }

  return withTokenRetry(account, async (token) => {
    const status = await fetchCheckinStatus(account, token);
    const streak = Number(status.streak_days) || 0;
    const total = Number(status.total_credits) || 0;

    if (status.active === false) {
      return {
        success: false,
        alreadyCheckedIn: false,
        credits: 0,
        checkinTotal: total,
        streakDays: streak,
        message: `本期活动已结束${status.end_time ? `（截止 ${status.end_time}）` : ''}`
      };
    }

    // 不根据状态字段里的「今日已签」提前短路：该字段可能滞后，
    // 而领取接口本身是幂等的（已领返回 10001「今天已签到」），让服务端裁决更准。
    const { data, bizCode } = await callApi(account, cfg().endpoints.checkinClaim, { method: 'POST', body: {}, token });
    const message = String(data?.msg || '');
    if (bizCode === 0) {
      const payload = data?.data ?? {};
      const gained = Number(payload.today_credit) || Number(status.daily_credit) || 0;
      const nextStreak = Number(payload.streak_days ?? streak) || 0;
      const nextTotal = Number(payload.total_credits ?? total) || 0;
      return {
        success: true,
        alreadyCheckedIn: false,
        credits: gained,
        checkinTotal: nextTotal,
        streakDays: nextStreak,
        message: `领取成功 +${gained} 积分 · 本期已签 ${nextStreak} 天，累计 ${nextTotal} 积分`
      };
    }
    if (bizCode === 10001 || /已签到|已领取|repeat|already/i.test(message)) {
      return {
        success: false,
        alreadyCheckedIn: true,
        credits: 0,
        checkinTotal: total,
        streakDays: streak,
        message: `${message || '今日已领取'}（本期已签 ${streak} 天，累计 ${total} 积分）`
      };
    }
    throw new ApiError(message || `领取失败（code=${bizCode}）`, { body: data, code: bizCode });
  });
}

/* ----------------------- 官方授权登录（手机号 + 验证码） ----------------------- */

// 官方登录用的插件接口在正式站点上（不是账号中心 api.account.tencent.com）。
const LOGIN_PENDING_CODE = 11217;
const OFFICIAL_HOSTS = ['www.codebuddy.cn', 'www.workbuddy.cn', 'codebuddy.cn', 'workbuddy.cn'];

function pluginUrl(pathname, query = '') {
  const c = cfg();
  const base = c.pluginBase || 'https://www.codebuddy.cn';
  return `${joinUrl(base, pathname)}${query}`;
}

/** 官方返回的登录地址必须过白名单，避免被篡改后把用户导向钓鱼页。 */
function assertOfficialUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError('登录地址格式异常');
  }
  if (parsed.protocol !== 'https:' || !OFFICIAL_HOSTS.includes(parsed.hostname)) {
    throw new ApiError(`官方返回的登录地址不在白名单内，已拒绝打开：${url}`);
  }
  return parsed.toString();
}

/**
 * 第一步：向官方申请一次登录会话。
 * 返回的 authUrl 就是官方登录页，用户在页面里输入手机号 + 短信验证码完成登录。
 */
export async function requestLoginState() {
  const c = cfg();
  const url = pluginUrl(c.endpoints.authState, `?platform=${encodeURIComponent(c.clientCode || 'workbuddy')}`);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(c.requestTimeoutMs ?? 15000)
  }).catch((error) => {
    throw new ApiError(`申请登录会话失败：${error.message}`);
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || payload?.code !== 0) {
    throw new ApiError(payload?.msg || `申请登录会话失败（${res.status}）`, { status: res.status, body: payload });
  }
  const state = payload.data?.state;
  const authUrl = payload.data?.authUrl || payload.data?.auth_url;
  if (!state || !authUrl) throw new ApiError('登录接口没有返回 state / authUrl');
  return { state: String(state), authUrl: assertOfficialUrl(authUrl) };
}

/**
 * 第二步：轮询登录结果。
 * code 11217 表示「登录中」，code 0 且带 accessToken 表示完成。
 */
export async function pollLoginToken(state) {
  const c = cfg();
  const res = await fetch(pluginUrl(c.endpoints.authToken, `?state=${encodeURIComponent(state)}`), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(c.requestTimeoutMs ?? 15000)
  }).catch((error) => {
    throw new ApiError(`查询登录结果失败：${error.message}`);
  });
  const payload = await res.json().catch(() => null);
  const code = payload?.code;

  if (code === LOGIN_PENDING_CODE) return { status: 'pending' };
  if (!res.ok || code !== 0) {
    throw new ApiError(payload?.msg || `登录接口返回 code=${code ?? res.status}`, { status: res.status, body: payload });
  }

  const data = payload.data ?? {};
  const token = data.accessToken || data.access_token;
  if (!token) return { status: 'pending' };

  return {
    status: 'ok',
    token: String(token),
    refreshToken: String(data.refreshToken || data.refresh_token || ''),
    domain: String(data.domain || ''),
    expiresAt: Number(data.expiresAt) || (Number(data.expiresIn) ? Date.now() + Number(data.expiresIn) * 1000 : null)
  };
}

/** 第三步：拿账号资料（失败不影响登录，token 才是必需的）。 */
export async function fetchLoginProfile(state, token, domain) {
  const c = cfg();
  try {
    const res = await fetch(pluginUrl(c.endpoints.loginAccount, `?state=${encodeURIComponent(state)}`), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(domain ? { 'X-Domain': domain } : {})
      },
      signal: AbortSignal.timeout(c.requestTimeoutMs ?? 15000)
    });
    const payload = await res.json().catch(() => null);
    if (payload?.code !== 0) return {};
    const data = payload.data ?? {};
    return {
      uid: String(data.uid || data.id || ''),
      nickname: String(data.nickname || data.nickName || ''),
      phone: String(data.phoneNumber || data.phone || '')
    };
  } catch {
    return {};
  }
}

export function isSameLocalDay(isoString) {
  if (!isoString) return false;
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return false;
  const now = new Date();
  return date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
}
