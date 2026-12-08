const state = {
  accounts: [],
  stats: { total: 0, enabled: 0, checkedInToday: 0, totalPoints: 0 },
  logs: [],
  config: null,
  busy: false
};

const $ = (id) => document.getElementById(id);

/* ------------------------------- 工具函数 ------------------------------- */

async function api(path, { method = 'GET', body } = {}) {
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const payload = hasBody ? (body ?? {}) : undefined;
  const res = await fetch(path, {
    method,
    headers: hasBody ? { 'Content-Type': 'application/json' } : {},
    body: hasBody ? JSON.stringify(payload) : undefined
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`);
  return data;
}

function maskPhone(phone) {
  const text = String(phone ?? '');
  return text.length >= 7 ? `${text.slice(0, 3)}****${text.slice(-4)}` : text;
}

function timeText(iso) {
  if (!iso) return '未同步';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未同步';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? `今天 ${hhmm}` : `${date.getMonth() + 1}/${date.getDate()} ${hhmm}`;
}

function toast(message, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message || '';
  el.hidden = !message;
}

/* ------------------------------- 渲染 ------------------------------- */

function formatPoints(value) {
  if (value === null || value === undefined || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return Math.round(number).toLocaleString('zh-CN');
}

function renderStats() {
  $('statTotal').textContent = state.stats.total ?? 0;
  $('statChecked').textContent = state.stats.checkedInToday ?? 0;
  $('statPoints').textContent = formatPoints(state.stats.totalPoints ?? 0);
}

function statusOf(account) {
  if (account.lastCheckinResult === 'failed') return { cls: 'fail', text: '签到失败' };
  if (account.checkedInToday) return { cls: 'ok', text: '今日已签' };
  if (account.enabled === false) return { cls: 'wait', text: '已停用' };
  return { cls: 'wait', text: '待签到' };
}

function renderAccounts() {
  const grid = $('accountGrid');
  grid.innerHTML = '';
  const hasAccounts = state.accounts.length > 0;
  $('emptyState').hidden = hasAccounts;

  for (const account of state.accounts) {
    const status = statusOf(account);
    const card = document.createElement('div');
    card.className = `card${account.enabled === false ? ' off' : ''}`;
    card.innerHTML = `
      <div class="card-top">
        <div class="avatar">${escapeHtml((account.nickname || account.phone || 'W').slice(0, 1).toUpperCase())}</div>
        <div>
          <div class="card-name">${escapeHtml(account.nickname || '未命名账号')}</div>
          <div class="card-phone">${maskPhone(account.phone)}</div>
        </div>
        <span class="state ${status.cls}">${status.text}</span>
      </div>
      <div class="card-mid">
        <span class="card-points">${formatPoints(account.points)}</span>
        <span class="card-points-label">积分余额</span>
        <span class="card-time">${timeText(account.lastSyncedAt)}</span>
      </div>
      ${extraLine(account)}
      <div class="card-actions">
        <button class="btn mini primary" data-act="checkin" ${account.enabled === false ? 'disabled' : ''}>签到</button>
        <button class="btn mini ghost" data-act="sync">同步</button>
        <div class="spacer"></div>
        <button class="btn mini ghost" data-act="toggle">${account.enabled === false ? '启用' : '停用'}</button>
        <button class="btn mini danger" data-act="delete">删除</button>
      </div>
    `;

    card.querySelectorAll('[data-act]').forEach((button) => {
      button.addEventListener('click', () => handleCardAction(button.dataset.act, account, button));
    });

    grid.appendChild(card);
  }
}

function extraLine(account) {
  const parts = [];
  if (account.streakDays) parts.push(`本期已签 ${account.streakDays} 天`);
  if (account.checkinTotal !== null && account.checkinTotal !== undefined) parts.push(`签到累计 ${account.checkinTotal} 积分`);
  if (!parts.length) return '';
  return `<div class="card-extra">${parts.join(' · ')}</div>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function renderLogs() {
  const list = $('logList');
  list.innerHTML = '';
  if (!state.logs.length) {
    list.innerHTML = '<li class="empty-log">暂无记录</li>';
    return;
  }
  for (const log of state.logs.slice(0, 60)) {
    const li = document.createElement('li');
    li.className = log.status || '';
    const who = log.phone ? maskPhone(log.phone) : '系统';
    li.innerHTML = `<div class="line">${escapeHtml(log.message || '')}</div>
      <div class="meta">${who} · ${timeText(log.at)}</div>`;
    list.appendChild(li);
  }
}

function renderAll() {
  renderStats();
  renderAccounts();
  renderLogs();
}

/* ------------------------------- 数据加载 ------------------------------- */

async function loadState() {
  const data = await api('/api/state');
  state.accounts = data.accounts;
  state.stats = data.stats;
  state.logs = data.logs;
  state.config = data.config;
  renderAll();
}

/* ------------------------------- 卡片操作 ------------------------------- */

async function handleCardAction(action, account, button) {
  if (state.busy) return;

  if (action === 'delete') {
    if (!confirm(`确定删除账号 ${maskPhone(account.phone)} 吗？`)) return;
    try {
      const data = await api(`/api/accounts/${account.id}`, { method: 'DELETE' });
      state.accounts = data.accounts;
      state.stats = data.stats;
      renderAll();
      toast('账号已删除', 'success');
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }

  if (action === 'toggle') {
    try {
      await api(`/api/accounts/${account.id}`, {
        method: 'PATCH',
        body: { enabled: account.enabled === false }
      });
      await loadState();
      toast(account.enabled === false ? '已启用账号' : '已停用账号');
    } catch (error) {
      toast(error.message, 'error');
    }
    return;
  }

  const label = button.textContent;
  button.disabled = true;
  button.innerHTML = '<span class="spin">⟳</span>';

  try {
    if (action === 'sync') {
      const data = await api(`/api/accounts/${account.id}/sync`, { method: 'POST' });
      const index = state.accounts.findIndex((item) => item.id === account.id);
      if (index >= 0) state.accounts[index] = data.account;
      state.stats = data.stats;
      renderStats();
      renderAccounts();
      toast('已同步账号信息', 'success');
    } else if (action === 'checkin') {
      const data = await api('/api/checkin', { method: 'POST', body: { ids: [account.id] } });
      const result = data.results[0];
      state.accounts = data.accounts;
      state.stats = data.stats;
      state.logs = data.logs;
      renderAll();
      toast(result?.message || '签到完成', result?.status === 'success' ? 'success' : (result?.status === 'already' ? 'warn' : 'error'));
    }
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
    button.textContent = label;
  } finally {
    setTimeout(() => {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = label;
      }
    }, 200);
  }
}

/* ------------------------------- 一键签到 ------------------------------- */

$('btnCheckinAll').addEventListener('click', async () => {
  if (state.busy) return;
  const targets = state.accounts.filter((item) => item.enabled !== false);
  if (!targets.length) {
    toast('没有可签到的账号', 'warn');
    return;
  }
  state.busy = true;
  const button = $('btnCheckinAll');
  button.disabled = true;
  button.innerHTML = '<span class="spin">⟳</span> 签到中';
  try {
    const data = await api('/api/checkin', { method: 'POST', body: {} });
    state.accounts = data.accounts;
    state.stats = data.stats;
    state.logs = data.logs;
    renderAll();
    const success = data.results.filter((item) => item.status === 'success').length;
    const already = data.results.filter((item) => item.status === 'already').length;
    const failed = data.results.filter((item) => item.status === 'failed').length;
    toast(`签到完成：成功 ${success} · 已领 ${already} · 失败 ${failed}`, failed ? 'warn' : 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = '一键签到';
  }
});

/* ------------------------------- 一键同步 ------------------------------- */

$('btnSyncAll').addEventListener('click', async () => {
  if (state.busy) return;
  const targets = state.accounts.filter((item) => item.enabled !== false);
  if (!targets.length) {
    toast('没有可同步的账号', 'warn');
    return;
  }
  state.busy = true;
  const button = $('btnSyncAll');
  button.disabled = true;
  button.innerHTML = '<span class="spin">⟳</span> 同步中';
  try {
    const data = await api('/api/sync', { method: 'POST', body: {} });
    state.accounts = data.accounts;
    state.stats = data.stats;
    state.logs = data.logs;
    renderAll();
    const failed = data.results.filter((item) => !item.ok).length;
    toast(failed ? `同步完成，${failed} 个账号失败` : '全部账号已同步', failed ? 'warn' : 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = '一键同步';
  }
});

$('btnRefresh').addEventListener('click', async () => {
  try {
    await loadState();
    toast('已刷新');
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('btnClearLogs').addEventListener('click', async () => {
  if (!state.logs.length) {
    toast('日志已是空的', 'warn');
    return;
  }
  const button = $('btnClearLogs');
  button.disabled = true;
  try {
    await api('/api/logs', { method: 'DELETE' });
    state.logs = [];
    renderLogs();
    toast('日志已清除', 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

/* ------------------------------- 弹窗控制 ------------------------------- */

function openModal(id) {
  $(id).hidden = false;
}
function closeModal(id) {
  $(id).hidden = true;
}

document.querySelectorAll('[data-close]').forEach((button) => {
  button.addEventListener('click', () => {
    button.closest('.modal').hidden = true;
  });
});

document.querySelectorAll('.modal').forEach((modal) => {
  modal.addEventListener('click', (event) => {
    if (event.target === modal) modal.hidden = true;
  });
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    document.querySelectorAll('.modal').forEach((modal) => { modal.hidden = true; });
  }
});

/* ------------------------------- 添加账号 ------------------------------- */

function switchAddTab(name) {
  document.querySelectorAll('#addTabs .tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === name);
  });
  $('paneLocal').hidden = name !== 'local';
  $('paneSms').hidden = name !== 'sms';
}

$('addTabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) switchAddTab(tab.dataset.tab);
});

function openAddModal() {
  showError('addError', '');
  switchAddTab('local');
  openModal('modalAdd');
  loadLocalSessions();
}

$('btnAdd').addEventListener('click', openAddModal);
$('btnAddEmpty').addEventListener('click', openAddModal);

/* ---------------------------- 本机登录态导入 ---------------------------- */

async function loadLocalSessions() {
  const box = $('localList');
  box.innerHTML = '<p class="hint muted">正在扫描本机登录态…</p>';
  try {
    const data = await api('/api/local-sessions');
    if (!data.sessions.length) {
      const extra = data.encrypted.length
        ? '检测到该客户端把登录态加密存储，当前版本无法离线读取，请在客户端保持登录后重试。'
        : '请先在 WorkBuddy 客户端登录账号，然后点「重新扫描」。';
      box.innerHTML = `<p class="hint muted">没有找到可用的本机登录态。${extra}</p>`;
      return;
    }
    box.innerHTML = '';
    for (const session of data.sessions) {
      const item = document.createElement('div');
      item.className = 'local-item';
      const tag = session.imported
        ? '<span class="tag ok">已添加</span>'
        : (session.expired ? '<span class="tag">已过期</span>' : '');
      item.innerHTML = `
        <div class="avatar">${escapeHtml((session.nickname || session.phone || 'W').slice(0, 1).toUpperCase())}</div>
        <div class="who">
          <b>${escapeHtml(session.nickname || '未命名账号')}</b>
          <small>${escapeHtml(session.phone || session.uid)} · ${session.expiresAt ? `有效期至 ${timeText(session.expiresAt)}` : '有效期未知'}</small>
        </div>
        ${tag}
      `;
      if (!session.imported) {
        const button = document.createElement('button');
        button.className = 'btn mini primary';
        button.textContent = '导入';
        button.addEventListener('click', () => importLocalSession(session, button));
        item.appendChild(button);
      }
      box.appendChild(item);
    }
  } catch (error) {
    box.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

async function importLocalSession(session, button) {
  button.disabled = true;
  button.textContent = '导入中';
  try {
    const data = await api('/api/accounts/import', { method: 'POST', body: { uid: session.uid } });
    state.accounts = data.accounts;
    state.stats = data.stats;
    renderAll();
    closeModal('modalAdd');
    toast('账号已导入', 'success');
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
    button.textContent = '导入';
  }
}

$('btnRescan').addEventListener('click', loadLocalSessions);


/* -------------------------- 官方登录（手机号 + 验证码） -------------------------- */

let loginPollTimer = null;
let loginStateToken = null;
let loginDeadline = 0;

function setLoginStatus(text, kind = '') {
  const box = $('loginStatus');
  box.textContent = text;
  box.className = `login-status${kind ? ` ${kind}` : ''}`;
}

function stopLoginPolling() {
  if (loginPollTimer) {
    clearTimeout(loginPollTimer);
    loginPollTimer = null;
  }
}

async function startOfficialLogin() {
  if (state.config?.mock !== false) {
    setLoginStatus('演示模式下不会发起真实登录，请先在设置里关闭演示模式', 'error');
    return;
  }
  const button = $('btnStartLogin');
  button.disabled = true;
  button.textContent = '正在申请…';
  stopLoginPolling();
  showError('addError', '');
  try {
    const data = await api('/api/login/start', { method: 'POST' });
    loginStateToken = data.state;
    loginDeadline = Date.now() + 10 * 60 * 1000;
    setLoginStatus('已打开官方登录页，请在弹出的窗口里输入手机号 + 短信验证码…', 'pending');
    // Electron 里由主进程接管为应用内窗口；浏览器里就是一个新标签页。
    window.open(data.authUrl, '_blank', 'width=480,height=760');
    button.textContent = '重新打开登录页';
    button.disabled = false;
    pollLogin();
  } catch (error) {
    setLoginStatus(error.message, 'error');
    button.disabled = false;
    button.textContent = '打开官方登录页';
  }
}

async function pollLogin() {
  if (!loginStateToken) return;
  if (Date.now() > loginDeadline) {
    setLoginStatus('登录超时，请重新发起', 'error');
    loginStateToken = null;
    return;
  }
  try {
    const data = await api(`/api/login/poll?state=${encodeURIComponent(loginStateToken)}`);
    if (data.status === 'pending') {
      loginPollTimer = setTimeout(pollLogin, 2000);
      return;
    }
    loginStateToken = null;
    state.accounts = data.accounts;
    state.stats = data.stats;
    renderAll();
    closeModal('modalAdd');
    toast(data.updated ? '账号已重新登录，令牌已更新' : '登录成功，账号已添加', 'success');
  } catch (error) {
    setLoginStatus(`登录失败：${error.message}`, 'error');
    loginStateToken = null;
  }
}

$('btnStartLogin').addEventListener('click', startOfficialLogin);

/* ------------------------------- 设置 ------------------------------- */

function fillSettings() {
  const config = state.config ?? {};
  $('optMock').checked = config.mock !== false;
  $('optSchedule').checked = Boolean(config.schedule?.enabled);
  $('optTime').value = config.schedule?.time || '09:00';
  $('optDomain').value = config.defaultDomain || '';
  $('optEpStatus').value = config.endpoints?.checkinStatus || '';
  $('optEpClaim').value = config.endpoints?.checkinClaim || '';
  $('optEpSummary').value = config.endpoints?.resourceSummary || '';
  $('optEpRefresh').value = config.endpoints?.refreshToken || '';
}

$('btnSettings').addEventListener('click', () => {
  showError('settingsError', '');
  fillSettings();
  openModal('modalSettings');
});

$('btnSaveSettings').addEventListener('click', async () => {
  showError('settingsError', '');
  const button = $('btnSaveSettings');
  button.disabled = true;
  try {
    const data = await api('/api/settings', {
      method: 'PUT',
      body: {
        mock: $('optMock').checked,
        defaultDomain: $('optDomain').value.trim(),
        schedule: { enabled: $('optSchedule').checked, time: $('optTime').value || '09:00' },
        endpoints: {
          checkinStatus: $('optEpStatus').value.trim(),
          checkinClaim: $('optEpClaim').value.trim(),
          resourceSummary: $('optEpSummary').value.trim(),
          refreshToken: $('optEpRefresh').value.trim()
        }
      }
    });
    state.config = data.config;
    closeModal('modalSettings');
    toast('设置已保存', 'success');
  } catch (error) {
    showError('settingsError', error.message);
  } finally {
    button.disabled = false;
  }
});

/* ------------------------------- 启动 ------------------------------- */

loadState().catch((error) => toast(error.message, 'error'));
setInterval(() => {
  if (!state.busy && document.visibilityState === 'visible') {
    loadState().catch(() => {});
  }
}, 60 * 1000);
