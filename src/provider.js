import { loadConfig } from './config.js';
import { getToken, getRefreshToken } from './store.js';

const MOCK_CODE = '123456';
const mockSessions = new Map();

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

/* ------------------------------ 短信验证码登录 ------------------------------ */

function assertPhone(phone) {
  if (!/^1[3-9]\d{9}$/.test(String(phone ?? ''))) {
    throw new ApiError('请输入正确的 11 位手机号', { status: 400 });
  }
}

export async function sendSmsCode(phone) {
  assertPhone(phone);
  if (isMock()) {
    mockSessions.set(phone, { code: MOCK_CODE, sentAt: Date.now() });
    return { sessionId: `mock-${phone}`, mockCode: MOCK_CODE, message: '演示模式：验证码固定为 123456' };
  }
  const c = cfg();
  const res = await fetch(joinUrl(c.ssoBase, c.endpoints.sendSmsCode), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_code: c.clientCode || 'workbuddy',
      mobile: `+86 ${phone}`,
      ...(c.stateToken ? { state_token: c.stateToken } : {})
    }),
    signal: AbortSignal.timeout(c.requestTimeoutMs ?? 15000)
  }).catch((error) => {
    throw new ApiError(`请求失败：${error.message}`);
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.errCode) {
    throw new ApiError(data?.errMessage || `验证码发送失败（${res.status}）`, { status: res.status, body: data });
  }
  if (Array.isArray(data?.captcha) && data.captcha.length) {
    throw new ApiError('该手机号需要人机验证，只能在官方登录页完成，请改用「从客户端导入」', { body: data });
  }
  return { sessionId: data?.state_token ?? null, message: '验证码已发送' };
}

export async function loginWithSmsCode({ phone, code, sessionId }) {
  assertPhone(phone);
  if (!/^\d{4,8}$/.test(String(code ?? ''))) throw new ApiError('请输入正确的验证码', { status: 400 });

  if (isMock()) {
    const session = mockSessions.get(phone);
    if (!session || session.code !== String(code)) {
      throw new ApiError('验证码不正确（演示模式固定为 123456）', { status: 400 });
    }
    mockSessions.delete(phone);
    return {
      token: `mock-token-${phone}-${Date.now()}`,
      refreshToken: '',
      expiresAt: null,
      phone,
      nickname: `Buddy-${phone.slice(-4)}`,
      points: 300 + Math.floor(Math.random() * 2600)
    };
  }

  const c = cfg();
  const res = await fetch(joinUrl(c.ssoBase, c.endpoints.verifySmsCode), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_code: c.clientCode || 'workbuddy',
      code,
      ...(sessionId || c.stateToken ? { state_token: sessionId || c.stateToken } : {})
    }),
    signal: AbortSignal.timeout(c.requestTimeoutMs ?? 15000)
  }).catch((error) => {
    throw new ApiError(`请求失败：${error.message}`);
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.errCode) {
    throw new ApiError(data?.errMessage || `验证码校验失败（${res.status}）`, { status: res.status, body: data });
  }
  throw new ApiError(
    '验证码已通过，但该接口只返回 state_token，还需要走官方 OAuth 换票才能拿到访问令牌。'
    + '请改用「从客户端导入」：先在 WorkBuddy 客户端登录该账号，再回到这里导入。',
    { body: data }
  );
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

export { MOCK_CODE };
