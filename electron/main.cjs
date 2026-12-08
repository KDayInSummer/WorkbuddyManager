const { app, BrowserWindow, Menu, shell, dialog, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const OFFICIAL_LOGIN_HOSTS = ['www.codebuddy.cn', 'www.workbuddy.cn', 'codebuddy.cn', 'workbuddy.cn'];

/** 只允许官方站点的登录页在应用内打开，避免被诱导到钓鱼页。 */
function isOfficialLoginUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:'
      && OFFICIAL_LOGIN_HOSTS.includes(parsed.hostname)
      && parsed.pathname.startsWith('/login');
  } catch {
    return false;
  }
}

// 打包后 app 目录只读：数据/配置统一放到用户数据目录（未打包时仍用项目内 data/）。
function prepareDataDir() {
  if (!app.isPackaged) return;
  const userData = app.getPath('userData');
  process.env.WORKBUDDY_DATA_DIR = path.join(userData, 'data');
  process.env.WORKBUDDY_CONFIG_PATH = path.join(userData, 'config.json');
  fs.mkdirSync(process.env.WORKBUDDY_DATA_DIR, { recursive: true });
}

// 单实例：再次双击时聚焦已有窗口，避免起两个后台服务抢同一份 data 目录。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow = null;
  let serverInfo = null;

  app.setAppUserModelId('cn.workbuddy.manager');
  app.setName('WorkBuddy 账号管理器');

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  async function boot() {
    try {
      prepareDataDir();
      const entry = pathToFileURL(path.join(__dirname, '..', 'src', 'server.js')).href;
      const { startServer } = await import(entry);
      serverInfo = await startServer({ port: 0, quiet: true });
      return true;
    } catch (error) {
      dialog.showErrorBox('启动失败', `无法启动本地服务：\n${error.message}\n\n请确认依赖已安装（npm install）。`);
      return false;
    }
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1200,
      height: 840,
      // 放宽下限：窗口宽度低于约 640px 时账号列表会自然收成一列
      minWidth: 420,
      minHeight: 520,
      show: false,
      title: 'WorkBuddy 账号管理器',
      backgroundColor: '#f6f8fc',
      icon: path.join(__dirname, '..', 'build', 'icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    Menu.setApplicationMenu(null);
    mainWindow.loadURL(serverInfo.url);

    mainWindow.once('ready-to-show', () => mainWindow.show());

    // 主窗口只允许停留在本地页面，防止页面被注入内容后把窗口导航到外部站点。
    mainWindow.webContents.on('will-navigate', (event, url) => {
      if (serverInfo && url.startsWith(serverInfo.url)) return;
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    });

    // 官方登录页在应用内开小窗；其余外部链接交给系统浏览器。
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (isOfficialLoginUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 480,
            height: 760,
            autoHideMenuBar: true,
            title: '登录 WorkBuddy',
            backgroundColor: '#ffffff',
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true
            }
          }
        };
      }
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  app.whenReady().then(async () => {
    // 本应用不需要摄像头/麦克风/通知等任何浏览器权限，一律拒绝。
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));

    const ok = await boot();
    if (!ok) {
      app.quit();
      return;
    }
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (serverInfo?.server) serverInfo.server.close();
  });
}
