import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 读取本机 WorkBuddy / CodeBuddy 客户端已经登录的账号。
 *
 * 客户端把登录态写在 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\*.info`，
 * 结构大致是 { auth: { accessToken, refreshToken, domain, expiresAt, ... }, account: { uid, phoneNumber, nickname, ... } }。
 * 这里只做本地只读解析：不写回客户端文件，不把令牌写日志，也不上传任何数据。
 *
 * 新版客户端可能把 accessToken 等字段写成 {"$wbEncrypted": ...} 信封对象，
 * 那种情况离线解不开，这里直接跳过并标记，避免把密文当令牌用。
 */

function candidateDirs() {
  const dirs = [];
  if (process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  }
  dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  dirs.push(path.join(os.homedir(), '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  return dirs.filter((dir, index) => dirs.indexOf(dir) === index);
}

function isEncrypted(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && '$wbEncrypted' in value;
}

function text(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function readAuthFile(file) {
  let json = null;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object') return null;

  const auth = json.auth && typeof json.auth === 'object' ? json.auth : {};
  const account = json.account && typeof json.account === 'object' ? json.account : {};

  if (isEncrypted(auth.accessToken)) {
    return { file, encrypted: true, uid: text(account.uid), phone: text(account.phoneNumber), nickname: text(account.nickname) };
  }
  const token = text(auth.accessToken);
  if (!token) return null;

  return {
    file,
    encrypted: false,
    uid: text(account.uid) || text(account.id),
    phone: text(account.phoneNumber) || text(account.phone),
    nickname: text(account.nickname) || text(account.nickName) || text(account.label),
    token,
    refreshToken: text(auth.refreshToken),
    domain: text(auth.domain),
    expiresAt: Number(auth.expiresAt) || null,
    refreshExpiresAt: Number(auth.refreshExpiresAt) || null
  };
}

function isFresh(entry) {
  if (!entry.expiresAt) return false;
  return entry.expiresAt > Date.now();
}

/** 「更好」的候选：未过期优先，其次剩余有效期更远。 */
function better(a, b) {
  if (!b) return a;
  const freshA = isFresh(a);
  const freshB = isFresh(b);
  if (freshA !== freshB) return freshA ? a : b;
  return (a.expiresAt || 0) >= (b.expiresAt || 0) ? a : b;
}

export function scanLocalSessions() {
  const found = new Map();
  const encrypted = [];

  for (const dir of candidateDirs()) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.info')) continue;
      const entry = readAuthFile(path.join(dir, name));
      if (!entry) continue;
      if (entry.encrypted) {
        encrypted.push({ uid: entry.uid, phone: entry.phone, nickname: entry.nickname, file: entry.file });
        continue;
      }
      const key = entry.uid || `${entry.phone}|${entry.file}`;
      found.set(key, better(entry, found.get(key)));
    }
  }

  const sessions = [...found.values()].sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0));
  return { sessions, encrypted };
}

export function findLocalSession(uid) {
  const { sessions } = scanLocalSessions();
  return sessions.find((item) => item.uid === uid) ?? null;
}
