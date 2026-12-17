const path = require('path')
const { app, BrowserWindow, ipcMain, shell } = require('electron')
const { loadConfig } = require('./config')
const { esGet, esPut, esPost, esDelete } = require('./elastic')

const ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png')

app.setName('elcat')

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'elcat',
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  // external links (e.g. Kibana) open in the system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'))
}

// Errors are returned as values so that the renderer gets a readable message.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) }
    } catch (e) {
      return { ok: false, error: e.message || String(e) }
    }
  })
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) app.dock.setIcon(ICON_PATH)
  handle('config:get', () => {
    const { file, clusters } = loadConfig()
    // never expose credentials to the renderer
    return {
      file,
      clusters: clusters.map(({ name, address, insecure, kibana }) => ({ name, address, insecure, kibana }))
    }
  })
  handle('es:get', (cluster, requestPath) => esGet(cluster, requestPath))
  handle('es:put', (cluster, requestPath, body) => esPut(cluster, requestPath, body))
  handle('es:post', (cluster, requestPath, body) => esPost(cluster, requestPath, body))
  handle('es:delete', (cluster, requestPath) => esDelete(cluster, requestPath))

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
