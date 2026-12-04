import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, DATA_DIR, loadConfig, updateConfig, publicConfig } from './config.js';
import {
  listAccounts, findAccount, findByPhone, addAccount, updateAccount, removeAccount,
  toPublic, listLogs, appendLog
} from './store.js';
import {
  ApiError, isMock, sendSmsCode, loginWithSmsCode, fetchAccountInfo, claimCheckin
} from './provider.js';
import { scanLocalSessions, findLocalSession } from './localsession.js';

const PORT = Number(process.env.PORT ?? 7788);
const app = express();

app.use(express.json({ limit: '256kb' }));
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

/* --------------------------------- 登录 --------------------------------- */

app.post('/api/accounts/send-code', wrap(async (req, res) => {
  const phone = String(req.body?.phone ?? '').trim();
  if (findByPhone(phone)) throw new ApiError('该账号已在列表中', { status: 409 });
  const result = await sendSmsCode(phone);
  res.json(result);
}));

app.post('/api/accounts', wrap(async (req, res) => {
  const phone = String(req.body?.phone ?? '').trim();
  const code = String(req.body?.code ?? '').trim();
  const sessionId = req.body?.sessionId ?? null;
  if (findByPhone(phone)) throw new ApiError('该账号已在列表中', { status: 409 });

  const login = await loginWithSmsCode({ phone, code, sessionId });
  const record = addAccount({
    phone: login.phone ?? phone,
    nickname: login.nickname,
    token: login.token,
    refreshToken: login.refreshToken,
    expiresAt: login.expiresAt,
    points: login.points
  });
  appendLog({ type: 'login', accountId: record.id, phone: record.phone, message: '账号登录成功' });
  res.status(201).json({ account: toPublic(record), accounts: listAccounts().map(toPublic), stats: stats(listAccounts()) });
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

/* --------------------------------- 设置 --------------------------------- */

app.put('/api/settings', wrap(async (req, res) => {
  const next = updateConfig(req.body ?? {});
  res.json({ config: { ...publicConfig(), schedule: next.schedule } });
}));

app.get('/api/logs', wrap(async (req, res) => {
  res.json({ logs: listLogs(Number(req.query.limit) || 200) });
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
