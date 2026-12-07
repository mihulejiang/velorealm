const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const { resolveAppFile } = require('../static')

const root = path.join(path.sep, 'bundle')

test('serves files under app/ and routes/', () => {
  assert.equal(resolveAppFile(root, 'app://velorealm/app/index.html'), path.join(root, 'app', 'index.html'))
  assert.equal(resolveAppFile(root, 'app://velorealm/app/js/main.js?v=1#x'), path.join(root, 'app', 'js', 'main.js'))
  assert.equal(resolveAppFile(root, 'app://velorealm/routes/index.json'), path.join(root, 'routes', 'index.json'))
  assert.equal(resolveAppFile(root, 'app://velorealm/app/'), path.join(root, 'app', 'index.html'))
  assert.equal(
    resolveAppFile(root, 'app://velorealm/app/vendor/fonts/a%20b.woff2'),
    path.join(root, 'app', 'vendor', 'fonts', 'a b.woff2'),
  )
})

test('refuses other hosts, schemes and folders', () => {
  for (const url of [
    'app://other/app/index.html',
    'http://velorealm/app/index.html',
    'app://velorealm/',
    'app://velorealm/desktop/electron/main.js',
    'app://velorealm/tools/dem.py',
    'not a url',
  ]) {
    assert.equal(resolveAppFile(root, url), null, url)
  }
})

test('refuses paths that would leave the served folders', () => {
  for (const url of [
    'app://velorealm/app/%2e%2e/desktop/main.js',
    'app://velorealm/app/..%2fdesktop/main.js',
    'app://velorealm/app/..%5cdesktop%5cmain.js',
    'app://velorealm/routes/%00.json',
    'app://velorealm/app/%E0%A4%A',
  ]) {
    assert.equal(resolveAppFile(root, url), null, url)
  }
})
