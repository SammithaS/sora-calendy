// Desktop shell. Serves the built web app (dist/) on a fixed localhost port so
// the app has a stable origin: IndexedDB data persists between launches, and
// Google sign-in can authorise http://localhost:47321 like any web origin.
const { app, BrowserWindow, shell, ipcMain } = require('electron');
const googleAuth = require('./google-auth.cjs');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = 47321;
const ROOT = path.join(__dirname, '..', 'dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = path.normalize(path.join(ROOT, urlPath));
      if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ROOT, 'index.html');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(file).pipe(res);
    });
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function createWindow() {
  try {
    await startServer();
  } catch (err) {
    // Port taken: most likely another copy of the app is already running.
    if (err.code !== 'EADDRINUSE') throw err;
  }
  const win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 600,
    title: 'Sora Calendly AI',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs') },
  });
  // Links open in the default browser; Google sign-in also happens there (see google-auth.cjs).
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadURL(`http://localhost:${PORT}/`);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const [w] = BrowserWindow.getAllWindows();
    if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  });
  ipcMain.handle('google-token', (_e, cfg) => googleAuth.getToken(cfg));
  ipcMain.handle('google-signout', () => googleAuth.signOut());
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}
