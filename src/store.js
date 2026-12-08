import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const STORE_PATH = path.join(DATA_DIR, 'accounts.json');
const KEY_PATH = path.join(DATA_DIR, 'master.key');

let cachedKey = null;

/** 本机主密钥仅保存在 data/master.key，令牌在磁盘上始终是密文。 */
function masterKey() {
  if (cachedKey) return cachedKey;
  if (fs.existsSync(KEY_PATH)) {
    cachedKey = Buffer.from(fs.readFileSync(KEY_PATH, 'utf8').trim(), 'hex');
  } else {
    cachedKey = crypto.randomBytes(32);
    fs.writeFileSync(KEY_PATH, cachedKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  }
  return cachedKey;
}

export function encrypt(plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decrypt(payload) {
  if (!payload) return '';
  const [ivB64, tagB64, dataB64] = String(payload).split('.');
  if (!ivB64 || !tagB64 || !dataB64) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final()
    ]).toString('utf8');
  } catch {
    return '';
  }
}

let accounts = null;

function load() {
  if (accounts) return accounts;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  } catch {
    accounts = [];
  }
  return accounts;
}

function persist() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, accounts: load() }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, STORE_PATH);
  return true;
}

export function listAccounts() {
  return load();
}

export function findAccount(id) {
  return load().find((item) => item.id === id) ?? null;
}

export function findByPhone(phone) {
  return load().find((item) => item.phone === phone) ?? null;
}

export function addAccount(account) {
  const record = {
    id: account.id ?? crypto.randomUUID(),
    phone: account.phone ?? '',
    nickname: account.nickname ?? '',
    tokenEnc: encrypt(account.token),
    refreshTokenEnc: encrypt(account.refreshToken),
    expiresAt: account.expiresAt ?? null,
    points: account.points ?? null,
    checkinTotal: account.checkinTotal ?? null,
    streakDays: account.streakDays ?? null,
    uid: account.uid ?? '',
    domain: account.domain ?? '',
    source: account.source ?? 'sms',
    checkedInToday: Boolean(account.checkedInToday),
    lastCheckinAt: account.lastCheckinAt ?? null,
    lastCheckinResult: account.lastCheckinResult ?? null,
    lastSyncedAt: account.lastSyncedAt ?? null,
    enabled: account.enabled !== false,
    createdAt: new Date().toISOString()
  };
  load().push(record);
  persist();
  return record;
}

export function updateAccount(id, patch) {
  const record = findAccount(id);
  if (!record) return null;
  if (patch.token !== undefined) record.tokenEnc = encrypt(patch.token);
  if (patch.refreshToken !== undefined) record.refreshTokenEnc = encrypt(patch.refreshToken);
  for (const key of ['phone', 'nickname', 'expiresAt', 'points', 'checkinTotal', 'streakDays', 'uid', 'domain', 'checkedInToday', 'lastCheckinAt', 'lastCheckinResult', 'lastSyncedAt', 'enabled']) {
    if (patch[key] !== undefined) record[key] = patch[key];
  }
  persist();
  return record;
}

export function removeAccount(id) {
  const list = load();
  const index = list.findIndex((item) => item.id === id);
  if (index < 0) return false;
  list.splice(index, 1);
  persist();
  return true;
}

export function getToken(record) {
  return decrypt(record?.tokenEnc);
}

export function getRefreshToken(record) {
  return decrypt(record?.refreshTokenEnc);
}

/** 签到状态按“当天”判断，跨天后自动回到待签到。 */
function isToday(iso) {
  if (!iso) return false;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return false;
  const now = new Date();
  return date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
}

/** 脱敏后的对外结构，绝不返回令牌本体。 */
export function toPublic(record) {
  const checkedInToday = Boolean(record.checkedInToday && isToday(record.lastCheckinAt));
  return {
    id: record.id,
    phone: record.phone,
    nickname: record.nickname,
    points: record.points,
    checkinTotal: record.checkinTotal ?? null,
    streakDays: record.streakDays ?? null,
    source: record.source ?? 'sms',
    checkedInToday,
    lastCheckinAt: record.lastCheckinAt,
    lastCheckinResult: checkedInToday ? record.lastCheckinResult : null,
    lastSyncedAt: record.lastSyncedAt,
    enabled: record.enabled !== false,
    createdAt: record.createdAt
  };
}

const LOG_PATH = path.join(DATA_DIR, 'checkin-logs.json');
let logs = null;

export function listLogs(limit = 200) {
  if (!logs) {
    try {
      logs = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
    } catch {
      logs = [];
    }
  }
  return logs.slice(0, limit);
}

export function appendLog(entry) {
  if (!logs) listLogs();
  logs.unshift({ at: new Date().toISOString(), ...entry });
  logs = logs.slice(0, 1000);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(LOG_PATH, `${JSON.stringify(logs, null, 2)}\n`, 'utf8');
  return entry;
}

/** 清空运行日志（只删记录，不动账号与令牌）。 */
export function clearLogs() {
  logs = [];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(LOG_PATH, '[]\n', 'utf8');
}
