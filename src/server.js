import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, DATA_DIR, loadConfig, updateConfig, publicConfig } from './config.js';
import {
  listAccounts, findAccount, addAccount, updateAccount, removeAccount,
  toPublic, listLogs, appendLog, clearLogs
} from './store.js';
import {
  ApiError, isMock, requestLoginState, pollLoginToken, fetchLoginProfile, fetchAccountInfo, claimCheckin
} from './provider.js';
import { scanLocalSessions, findLocalSession } from './localsession.js';

const PORT = Number(process.env.PORT ?? 7788);
const app = express();

/*
 * 本地接口的访问控制。
 * 服务只监听 127.0.0.1，但浏览器里的任意网页都能向这个端口发请求，因此还需要：
 *  1) 校验 Host 是不是本机地址 —— 防 DNS rebinding（把域名解析到 127.0.0.1 后同源读数据）；
 *  2) 校验 Origin —— 跨站页面直接拒绝；
 *  3) 写操作只接受 application/json —— 表单提交/图片等「简单请求」绕不过预检，能挡住跨站伪造。
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

app.use((req, res, next) => {
  const hostname = String(req.headers.host || '').split(':')[0];
  if (!LOCAL_HOSTS.has(hostname)) {
    res.status(403).json({ error: '禁止的 Host' });
    return;
  }
  const origin = req.headers.origin;
  if (origin) {
    let allowed = false;
    try {
      allowed = LOCAL_HOSTS.has(new URL(origin).hostname);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      res.status(403).json({ error: '禁止的 Origin' });
      return;
    }
  }
  if (MUTATING.has(req.method) && !String(req.headers['content-type'] || '').includes('application/json')) {
    res.status(415).json({ error: '仅接受 application/json' });
    return;
  }
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(ROOT_DIR, 'public'), { extensions: ['html'] }));

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

function stats(accounts) {
  const items = accounts.map(toPublic);
  return {
    total: items.length,
    enabled: items.filter((item) => item.enabled).length,
    checkedInToday: items.filter((item) => item.checkedInToday).length,
    totalPoints: items.reduce((sum, item) => sum + (Number(item.points) || 0), 0)
  };
}

app.get('/api/state', wrap(async (req, res) => {
  const accounts = listAccounts();
  res.json({
    accounts: accounts.map(toPublic),
    stats: stats(accounts),
    logs: listLogs(100),
    config: publicConfig()
  });
}));

/* ------------------------ 官方授权登录（手机号 + 验证码） ------------------------ */

/**
 * 登录会话只存在内存里：申请 state → 用户在官方登录页输入手机号+验证码 →
 * 前端轮询 /api/login/poll，拿到令牌后立刻落库并丢弃该会话。
 */
const loginSessions = new Map();
const LOGIN_SESSION_TTL_MS = 15 * 60 * 1000;
const LOGIN_SESSION_MAX = 20;

app.post('/api/login/start', wrap(async (req, res) => {
  if (isMock()) throw new ApiError('演示模式下不发起真实登录，请先在设置里关闭演示模式', { status: 400 });
  const now = Date.now();
  for (const [key, value] of loginSessions) {
    if (now - value.createdAt > LOGIN_SESSION_TTL_MS) loginSessions.delete(key);
  }
  if (loginSessions.size >= LOGIN_SESSION_MAX) {
    throw new ApiError('待完成的登录会话过多，请稍后再试', { status: 429 });
  }
  const { state, authUrl } = await requestLoginState();
  loginSessions.set(state, { authUrl, createdAt: now });
  res.json({ state, authUrl });
}));

app.get('/api/login/poll', wrap(async (req, res) => {
  const state = String(req.query.state ?? '');
  if (!loginSessions.has(state)) {
    throw new ApiError('登录会话不存在或已过期，请重新发起登录', { status: 404 });
  }
  if (Date.now() - loginSessions.get(state).createdAt > LOGIN_SESSION_TTL_MS) {
    loginSessions.delete(state);
    throw new ApiError('登录超时，请重新发起', { status: 408 });
  }

  const result = await pollLoginToken(state);
  if (result.status === 'pending') {
    res.json({ status: 'pending' });
    return;
  }

  const profile = await fetchLoginProfile(state, result.token, result.domain);
  loginSessions.delete(state);

  const uid = profile.uid || '';
  const phone = profile.phone || '';
  const existing = listAccounts().find((item) => (uid && item.uid === uid) || (phone && item.phone === phone));

  if (existing) {
    const updated = updateAccount(existing.id, {
      token: result.token,
      refreshToken: result.refreshToken || undefined,
      expiresAt: result.expiresAt ? new Date(result.expiresAt).toISOString() : existing.expiresAt,
      nickname: profile.nickname || existing.nickname,
      uid: uid || existing.uid,
      domain: result.domain || existing.domain
    });
    appendLog({ type: 'login', accountId: existing.id, phone: existing.phone, message: '重新登录成功，已更新令牌' });
    res.json({
      status: 'ok',
      updated: true,
      account: toPublic(updated),
      accounts: listAccounts().map(toPublic),
      stats: stats(listAccounts())
    });
    return;
  }

  const record = addAccount({
    phone,
    nickname: profile.nickname,
    uid,
    domain: result.domain || loadConfig().defaultDomain,
    token: result.token,
    refreshToken: result.refreshToken,
    expiresAt: result.expiresAt ? new Date(result.expiresAt).toISOString() : null,
    source: 'login'
  });
  appendLog({ type: 'login', accountId: record.id, phone: record.phone, message: '手机号登录成功' });

  let synced = record;
  try {
    synced = await syncOne(record);
  } catch (error) {
    appendLog({ type: 'sync', accountId: record.id, phone: record.phone, status: 'failed', message: `登录后同步失败：${error.message}` });
  }
  res.status(201).json({
    status: 'ok',
    updated: false,
    account: toPublic(synced),
    accounts: listAccounts().map(toPublic),
    stats: stats(listAccounts())
  });
}));

/* ---------------------------- 从本机客户端导入 ---------------------------- */

function maskPhone(phone) {
  const value = String(phone ?? '');
  return value.length >= 7 ? `${value.slice(0, 3)}****${value.slice(-4)}` : value;
}

app.get('/api/local-sessions', wrap(async (req, res) => {
  const { sessions, encrypted } = scanLocalSessions();
  const imported = new Set(listAccounts().map((item) => item.uid).filter(Boolean));
  res.json({
    sessions: sessions.map((item) => ({
      uid: item.uid,
      phone: maskPhone(item.phone),
      nickname: item.nickname,
      domain: item.domain,
      expiresAt: item.expiresAt ? new Date(item.expiresAt).toISOString() : null,
      expired: !item.expiresAt || item.expiresAt <= Date.now(),
      imported: imported.has(item.uid)
    })),
    encrypted: encrypted.map((item) => ({
      uid: item.uid,
      phone: maskPhone(item.phone),
      nickname: item.nickname
    }))
  });
}));

app.post('/api/accounts/import', wrap(async (req, res) => {
  const uid = String(req.body?.uid ?? '').trim();
  const session = uid ? findLocalSession(uid) : null;
  if (!session) {
    throw new ApiError('未找到该登录态，请确认客户端已登录并刷新后重试', { status: 404 });
  }
  if (listAccounts().some((item) => item.uid && item.uid === uid)) {
    throw new ApiError('该账号已在列表中', { status: 409 });
  }
  const record = addAccount({
    phone: session.phone,
    nickname: session.nickname,
    uid: session.uid,
    domain: session.domain,
    token: session.token,
    refreshToken: session.refreshToken,
    expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
    source: 'local'
  });
  appendLog({
    type: 'login',
    accountId: record.id,
    phone: record.phone,
    message: '已从本机客户端导入登录态'
  });
  let synced = record;
  try {
    synced = await syncOne(record);
  } catch (error) {
    appendLog({ type: 'sync', accountId: record.id, phone: record.phone, status: 'failed', message: `导入后同步失败：${error.message}` });
  }
  res.status(201).json({
    account: toPublic(synced),
    accounts: listAccounts().map(toPublic),
    stats: stats(listAccounts())
  });
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const record = findAccount(req.params.id);
  if (!record) throw new ApiError('账号不存在', { status: 404 });
  removeAccount(record.id);
  appendLog({ type: 'remove', accountId: record.id, phone: record.phone, message: '已删除账号' });
  res.json({ accounts: listAccounts().map(toPublic), stats: stats(listAccounts()) });
}));

app.patch('/api/accounts/:id', wrap(async (req, res) => {
  const record = findAccount(req.params.id);
  if (!record) throw new ApiError('账号不存在', { status: 404 });
  const patch = {};
  if (typeof req.body?.enabled === 'boolean') patch.enabled = req.body.enabled;
  if (typeof req.body?.nickname === 'string') patch.nickname = req.body.nickname.slice(0, 32);
  const updated = updateAccount(record.id, patch);
  res.json({ account: toPublic(updated) });
}));

/* -------------------------------- 同步信息 -------------------------------- */

async function syncOne(record) {
  const info = await fetchAccountInfo(record);
  return updateAccount(record.id, {
    points: info.points ?? record.points,
    checkinTotal: info.checkinTotal ?? record.checkinTotal,
    streakDays: info.streakDays ?? record.streakDays,
    checkedInToday: info.checkedInToday,
    lastSyncedAt: new Date().toISOString()
  });
}

app.post('/api/accounts/:id/sync', wrap(async (req, res) => {
  const record = findAccount(req.params.id);
  if (!record) throw new ApiError('账号不存在', { status: 404 });
  const updated = await syncOne(record);
  res.json({ account: toPublic(updated), stats: stats(listAccounts()) });
}));

/* --------------------------------- 签到 --------------------------------- */

let checkinRunning = false;

async function runCheckin(targets) {
  return Promise.all(targets.map(async (record) => {
    const at = new Date().toISOString();
    try {
      const outcome = await claimCheckin(record);
      const status = outcome.success ? 'success' : (outcome.alreadyCheckedIn ? 'already' : 'failed');
      const updated = updateAccount(record.id, {
        points: outcome.points ?? (outcome.success
          ? (Number(record.points) || 0) + (Number(outcome.credits) || 0)
          : record.points),
        checkinTotal: outcome.checkinTotal ?? record.checkinTotal,
        streakDays: outcome.streakDays ?? record.streakDays,
        checkedInToday: outcome.success || outcome.alreadyCheckedIn ? true : record.checkedInToday,
        lastCheckinAt: at,
        lastCheckinResult: status,
        lastSyncedAt: at
      });
      appendLog({
        type: 'checkin',
        accountId: record.id,
        phone: record.phone,
        status,
        message: outcome.message,
        credits: outcome.credits ?? 0
      });
      return { id: record.id, phone: record.phone, status, message: outcome.message, credits: outcome.credits ?? 0, points: updated?.points ?? record.points };
    } catch (error) {
      appendLog({ type: 'checkin', accountId: record.id, phone: record.phone, status: 'failed', message: error.message });
      updateAccount(record.id, { lastCheckinResult: 'failed', lastCheckinAt: at });
      return { id: record.id, phone: record.phone, status: 'failed', message: error.message, credits: 0 };
    }
  }));
}

app.post('/api/checkin', wrap(async (req, res) => {
  if (checkinRunning) throw new ApiError('签到任务正在进行中，请稍候', { status: 429 });
  checkinRunning = true;
  try {
    const ids = Array.isArray(req.body?.ids) && req.body.ids.length ? new Set(req.body.ids) : null;
    const targets = listAccounts().filter((item) => item.enabled !== false && (!ids || ids.has(item.id)));
    if (!targets.length) throw new ApiError('没有可签到的账号', { status: 400 });
    const results = await runCheckin(targets);
    res.json({
      results,
      accounts: listAccounts().map(toPublic),
      stats: stats(listAccounts()),
      logs: listLogs(100)
    });
  } finally {
    checkinRunning = false;
  }
}));

/* -------------------------------- 批量同步 -------------------------------- */

let syncRunning = false;

app.post('/api/sync', wrap(async (req, res) => {
  if (syncRunning) throw new ApiError('同步任务正在进行中，请稍候', { status: 429 });
  const ids = Array.isArray(req.body?.ids) && req.body.ids.length ? new Set(req.body.ids) : null;
  const targets = listAccounts().filter((item) => item.enabled !== false && (!ids || ids.has(item.id)));
  if (!targets.length) throw new ApiError('没有可同步的账号', { status: 400 });

  syncRunning = true;
  let ok = 0;
  let failed = 0;
  try {
    const results = await Promise.all(targets.map(async (record) => {
      try {
        const updated = await syncOne(record);
        ok += 1;
        return { id: record.id, phone: record.phone, ok: true, points: updated?.points ?? record.points };
      } catch (error) {
        failed += 1;
        appendLog({
          type: 'sync',
          accountId: record.id,
          phone: record.phone,
          status: 'failed',
          message: `同步失败：${error.message}`
        });
        return { id: record.id, phone: record.phone, ok: false, message: error.message };
      }
    }));
    appendLog({ type: 'sync', message: `同步完成：成功 ${ok} · 失败 ${failed}` });
    res.json({
      results,
      accounts: listAccounts().map(toPublic),
      stats: stats(listAccounts()),
      logs: listLogs(100)
    });
  } finally {
    syncRunning = false;
  }
}));

/* --------------------------------- 设置 --------------------------------- */

app.put('/api/settings', wrap(async (req, res) => {
  const next = updateConfig(req.body ?? {});
  res.json({ config: { ...publicConfig(), schedule: next.schedule } });
}));

app.get('/api/logs', wrap(async (req, res) => {
  res.json({ logs: listLogs(Number(req.query.limit) || 200) });
}));

app.delete('/api/logs', wrap(async (req, res) => {
  clearLogs();
  res.json({ logs: [] });
}));

/* ------------------------------- 定时签到 ------------------------------- */

let lastRunDate = '';

setInterval(async () => {
  const { schedule } = loadConfig();
  if (!schedule?.enabled || checkinRunning) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const today = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (hhmm !== schedule.time || lastRunDate === today) return;
  lastRunDate = today;
  const targets = listAccounts().filter((item) => item.enabled !== false);
  if (!targets.length) return;
  checkinRunning = true;
  try {
    console.log(`[定时签到] ${hhmm} 开始处理 ${targets.length} 个账号`);
    await runCheckin(targets);
  } finally {
    checkinRunning = false;
  }
}, 30 * 1000);

/* ------------------------------- 错误处理 ------------------------------- */

app.use((req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof ApiError ? (error.status || 500) : 500;
  if (status >= 500) console.error('[API]', error);
  res.status(status).json({ error: error.message || '服务器内部错误' });
});

/**
 * 启动 HTTP 服务。桌面客户端用 port=0 让系统分配空闲端口，
 * 命令行（npm start）则固定用 7788。
 */
export function startServer({ port = PORT, host = '127.0.0.1', quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      const actual = server.address().port;
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actual}`;
      if (!quiet) {
        console.log('');
        console.log('  WorkBuddy 账号管理器已启动');
        console.log(`  打开 ${url}`);
        console.log(`  模式：${isMock() ? '演示（mock，验证码固定 123456）' : '真实接口'}`);
        console.log(`  数据目录：${DATA_DIR}`);
        console.log('');
      }
      resolve({ server, port: actual, url });
    });
    server.on('error', reject);
  });
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  startServer().catch((error) => {
    console.error('启动失败：', error.message);
    process.exit(1);
  });
}
