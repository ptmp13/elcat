const http = require('http')
const https = require('https')
const { loadConfig } = require('./config')

const REQUEST_TIMEOUT_MS = 30000

function buildUrl(address, requestPath) {
  const base = address.replace(/\/+$/, '')
  const rel = String(requestPath).replace(/^\/+/, '')
  return new URL(`${base}/${rel}`)
}

function buildHeaders(cluster) {
  const headers = { Accept: 'application/json' }
  if (cluster.apiKey) {
    headers.Authorization = `ApiKey ${cluster.apiKey}`
  } else if (cluster.username) {
    const token = Buffer.from(`${cluster.username}:${cluster.password || ''}`).toString('base64')
    headers.Authorization = `Basic ${token}`
  }
  return headers
}

// Performs a request against the given cluster and resolves with the parsed JSON body.
function esRequest(method, clusterName, requestPath, body) {
  return new Promise((resolve, reject) => {
    let cluster
    try {
      cluster = loadConfig().clusters.find((c) => c.name === clusterName)
    } catch (e) {
      return reject(e)
    }
    if (!cluster) return reject(new Error(`Unknown cluster: ${clusterName}`))

    const url = buildUrl(cluster.address, requestPath)
    const isHttps = url.protocol === 'https:'
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = buildHeaders(cluster)
    if (payload) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = payload.length
    }
    const options = {
      method,
      headers,
      timeout: REQUEST_TIMEOUT_MS
    }
    if (isHttps && cluster.insecure) {
      options.agent = new https.Agent({ rejectUnauthorized: false })
    }

    const req = (isHttps ? https : http).request(url, options, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data
        try {
          data = text ? JSON.parse(text) : null
        } catch (e) {
          data = text
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data)
        } else {
          const reason =
            (data && data.error && (data.error.reason || data.error.type || data.error)) || text
          reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}: ${reason}`.trim()))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS} ms`)))
    req.on('error', (err) => {
      if (err && err.code === 'EHOSTUNREACH' && process.platform === 'darwin') {
        err.message +=
          '\nHint: macOS may be blocking local network access for this app. ' +
          'Open System Settings > Privacy & Security > Local Network and enable it for ' +
          'Electron (or the terminal/IDE you started it from), then restart the app.'
      }
      reject(err)
    })
    req.end(payload || undefined)
  })
}

// Performs a GET request against the given cluster and resolves with the parsed JSON body.
const esGet = (clusterName, requestPath) => esRequest('GET', clusterName, requestPath)

// Performs a PUT request with a JSON body against the given cluster.
const esPut = (clusterName, requestPath, body) => esRequest('PUT', clusterName, requestPath, body)

// Performs a POST request with a JSON body against the given cluster.
const esPost = (clusterName, requestPath, body) => esRequest('POST', clusterName, requestPath, body)

// Performs a DELETE request against the given cluster.
const esDelete = (clusterName, requestPath) => esRequest('DELETE', clusterName, requestPath)

module.exports = { esGet, esPut, esPost, esDelete }
