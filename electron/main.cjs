const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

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
      minWidth: 880,
      minHeight: 620,
      show: false,
      title: 'WorkBuddy 账号管理器',
      backgroundColor: '#0e1015',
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

    // 页面里的外部链接一律交给系统浏览器，不在客户端内开新窗。
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  app.whenReady().then(async () => {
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
