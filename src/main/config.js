const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')
const { app } = require('electron')

function resolveConfigPath() {
  if (process.env.ELCAT_CONFIG) return path.resolve(process.env.ELCAT_CONFIG)
  const candidates = [
    path.join(process.cwd(), 'config.yml'),
    path.join(app.getAppPath(), 'config.yml'),
    path.join(app.getPath('userData'), 'config.yml')
  ]
  return candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1]
}

// Kibana base url: explicit "kibana" option, otherwise derived from the address (.../elastic -> .../kibana)
function kibanaUrl(c, address) {
  if (c.kibana) return String(c.kibana).replace(/\/+$/, '')
  if (/\/elastic\/*$/i.test(address)) return address.replace(/\/elastic\/*$/i, '/kibana')
  return undefined
}

function loadConfig() {
  const file = resolveConfigPath()
  if (!fs.existsSync(file)) {
    throw new Error(`Config file not found: ${file}`)
  }
  const doc = yaml.load(fs.readFileSync(file, 'utf8')) || {}
  if (!Array.isArray(doc.clusters)) {
    throw new Error(`Config ${file}: "clusters" must be a list`)
  }
  const clusters = doc.clusters.map((c, i) => {
    if (!c || !c.name || !c.address) {
      throw new Error(`Config ${file}: cluster #${i + 1} must have "name" and "address"`)
    }
    return {
      name: String(c.name),
      address: String(c.address),
      insecure: c.insecure === true,
      kibana: kibanaUrl(c, String(c.address)),
      username: c.username ? String(c.username) : undefined,
      password: c.password !== undefined ? String(c.password) : undefined,
      apiKey: c.apiKey ? String(c.apiKey) : undefined
    }
  })
  return { file, clusters }
}

module.exports = { loadConfig }
