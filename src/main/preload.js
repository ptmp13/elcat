const { contextBridge, ipcRenderer } = require('electron')

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args)
  if (!res.ok) throw new Error(res.error)
  return res.data
}

contextBridge.exposeInMainWorld('elcat', {
  getConfig: () => call('config:get'),
  get: (cluster, path) => call('es:get', cluster, path),
  put: (cluster, path, body) => call('es:put', cluster, path, body),
  post: (cluster, path, body) => call('es:post', cluster, path, body),
  delete: (cluster, path) => call('es:delete', cluster, path)
})
