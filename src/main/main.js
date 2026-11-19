const path = require('path')
const { app, BrowserWindow, ipcMain } = require('electron')
const { loadConfig } = require('./config')
const { esGet, esPut, esPost } = require('./elastic')

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'elcat',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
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
  handle('config:get', () => {
    const { file, clusters } = loadConfig()
    // never expose credentials to the renderer
    return {
      file,
      clusters: clusters.map(({ name, address, insecure }) => ({ name, address, insecure }))
    }
  })
  handle('es:get', (cluster, requestPath) => esGet(cluster, requestPath))
  handle('es:put', (cluster, requestPath, body) => esPut(cluster, requestPath, body))
  handle('es:post', (cluster, requestPath, body) => esPost(cluster, requestPath, body))

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
