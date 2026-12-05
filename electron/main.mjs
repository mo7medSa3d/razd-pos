import { app, BrowserWindow, Menu, shell, dialog } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let httpServer = null;
let appBaseUrl = null;

function ensureSessionSecret(userDataDir) {
  const secretPath = path.join(userDataDir, '.session-secret');
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
  } catch {
    // regenerate if unreadable
  }
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(secretPath, secret, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // ignore file write failure
  }
  return secret;
}

function getLocalLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips;
}

async function startEmbeddedServer() {
  const userDataDir = app.getPath('userData');
  fs.mkdirSync(path.join(userDataDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'backups'), { recursive: true });

  process.env.NODE_ENV = 'production';
  process.env.RAZD_CLEAN_BOOT = process.env.RAZD_CLEAN_BOOT || 'true';
  process.env.DATA_DIR = process.env.DATA_DIR || path.join(userDataDir, 'data');
  process.env.BACKUP_DIR = process.env.BACKUP_DIR || path.join(userDataDir, 'backups');
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || ensureSessionSecret(userDataDir);

  const appRoot = app.isPackaged ? app.getAppPath() : path.resolve(__dirname, '..');
  const distDir = path.join(appRoot, 'dist');
  const serverModuleUrl = new URL('./server.mjs', import.meta.url).href;
  const { createApp } = await import(serverModuleUrl);

  const expressApp = await createApp({
    isProd: true,
    enableVite: false,
    distDir,
    corsOrigins: '*',
    authRequired: process.env.RAZD_AUTH_REQUIRED === 'true',
    sessionSecret: process.env.SESSION_SECRET,
    allowDemoReset: true,
    logLevel: 'warn',
  });

  const preferredPort = Number(process.env.PORT || 3000);
  const listenOn = (port) =>
    new Promise((resolve, reject) => {
      const srv = expressApp.listen(port, '0.0.0.0', () => {
        const addr = srv.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({ srv, port: boundPort });
      });
      srv.once('error', reject);
    });

  try {
    return await listenOn(preferredPort);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE' && preferredPort !== 0) {
      return await listenOn(0);
    }
    throw err;
  }
}

function createWindow(baseUrl) {
  const appRoot = app.isPackaged ? app.getAppPath() : path.resolve(__dirname, '..');
  const iconPath = path.join(appRoot, 'build', 'icon.png');

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: true,
    autoHideMenuBar: true,
    title: 'رَزْد · RAZD POS & ERP',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#181818',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
    win.focus();
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  // Allow KDS & Customer standalone screens in Electron windows; open external links in browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(baseUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1200,
          height: 800,
          autoHideMenuBar: true,
          icon: fs.existsSync(iconPath) ? iconPath : undefined,
        },
      };
    }
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  win.loadURL(baseUrl);
  return win;
}

app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (appBaseUrl) {
      mainWindow = createWindow(appBaseUrl);
    }
    return;
  }
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  try {
    const { srv, port } = await startEmbeddedServer();
    httpServer = srv;
    const localUrl = `http://127.0.0.1:${port}`;
    appBaseUrl = localUrl;
    const lanIps = getLocalLanIps();
    if (lanIps.length > 0) {
      console.log(`RAZD POS LAN access: ${lanIps.map((ip) => `http://${ip}:${port}`).join(', ')}`);
    }
    mainWindow = createWindow(localUrl);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow(localUrl);
      }
    });
  } catch (err) {
    dialog.showErrorBox(
      'RAZD POS Startup Error',
      err instanceof Error ? err.message : String(err)
    );
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (httpServer) {
    try {
      httpServer.closeAllConnections?.();
      httpServer.close();
    } catch {
      // ignore close errors
    }
    httpServer = null;
  }
});
