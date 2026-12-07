// Maps app://velorealm/<path> requests to files of the web app. Only app/ and routes/ are served; anything else,
// and any path that would leave those folders, is refused.
const path = require('node:path')

const SCHEME = 'app'
const HOST = 'velorealm'
const ORIGIN = `${SCHEME}://${HOST}`
const START_URL = `${ORIGIN}/app/index.html`
const SERVED_DIRS = new Set(['app', 'routes'])

// The file for `requestUrl` under `root`, or null when the request is not one the app may load.
function resolveAppFile(root, requestUrl) {
  let url
  try {
    url = new URL(requestUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${SCHEME}:` || url.host !== HOST) return null
  let parts
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  if (!parts.length || !SERVED_DIRS.has(parts[0])) return null
  if (parts.some((part) => part === '.' || part === '..' || /[\\/\0]/.test(part))) return null
  if (parts.length === 1 && parts[0] === 'app') parts.push('index.html')
  return path.join(root, ...parts)
}

module.exports = { SCHEME, HOST, ORIGIN, START_URL, resolveAppFile }
