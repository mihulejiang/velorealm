// Device list for chooser.html. Devices arrive repeatedly while the scan runs; selection is toggled in place
// without destroying DOM nodes so double-click and scroll position always remain intact.
const list = document.getElementById('list')
const connect = document.getElementById('connect')
const hint = document.getElementById('hint')
const titleEl = document.getElementById('title')
let selected = null
let emptyHint = hint.textContent
// Wording arrives from the shell with the meta message; the Chinese defaults match chooser.html.
let labels = { noDevices: '尚未发现设备', unnamed: '未命名设备', found: '发现 {n} 台设备，仍在继续搜索。选中后点击“连接”，或双击直接连接。' }
let latestDevices = []
let latestCount = 0
const itemById = new Map()

function syncSelection() {
  for (const [id, el] of itemById) {
    const active = id === selected
    el.classList.toggle('selected', active)
    el.setAttribute('aria-selected', active ? 'true' : 'false')
  }
  connect.disabled = !selected
}

function createDeviceItem(device) {
  const item = document.createElement('li')
  item.dataset.id = device.deviceId
  item.setAttribute('role', 'option')
  item.setAttribute('aria-selected', 'false')
  const name = document.createElement('span')
  name.className = 'name'
  name.textContent = device.deviceName || labels.unnamed
  const id = document.createElement('span')
  id.className = 'id'
  id.textContent = device.deviceId
  item.append(name, id)
  item.addEventListener('click', () => {
    selected = device.deviceId
    syncSelection()
  })
  item.addEventListener('dblclick', () => {
    selected = device.deviceId
    syncSelection()
    window.chooser.select(device.deviceId)
  })
  return item
}

function render(devices) {
  const scrollTop = list.scrollTop
  if (!devices.length) {
    itemById.clear()
    selected = null
    const empty = document.createElement('li')
    empty.className = 'empty'
    empty.textContent = labels.noDevices
    list.replaceChildren(empty)
  } else {
    const emptyEl = list.querySelector('.empty')
    if (emptyEl) emptyEl.remove()
    const seen = new Set()
    for (const device of devices) {
      seen.add(device.deviceId)
      let item = itemById.get(device.deviceId)
      if (!item) {
        item = createDeviceItem(device)
        itemById.set(device.deviceId, item)
        list.append(item)
      } else {
        const nameEl = item.querySelector('.name')
        const nextName = device.deviceName || labels.unnamed
        if (nameEl && nameEl.textContent !== nextName) nameEl.textContent = nextName
      }
    }
    for (const [id, item] of itemById) {
      if (!seen.has(id)) {
        item.remove()
        itemById.delete(id)
      }
    }
    if (selected && !seen.has(selected)) selected = null
  }
  syncSelection()
  list.scrollTop = scrollTop
  latestCount = devices.length
  latestDevices = devices
  hint.textContent = devices.length ? labels.found.replace('{n}', devices.length) : emptyHint
}

window.chooser.onMeta?.((meta) => {
  if (!meta) return
  if (meta.labels) {
    labels = { ...labels, ...meta.labels }
    if (meta.labels.cancel) document.getElementById('cancel').textContent = meta.labels.cancel
    if (meta.labels.connect) connect.textContent = meta.labels.connect
    if (meta.labels.listLabel) list.setAttribute('aria-label', meta.labels.listLabel)
    const emptyEl = list.querySelector('.empty')
    if (emptyEl) emptyEl.textContent = labels.noDevices
  }
  if (meta.title) {
    document.title = meta.title
    if (titleEl) titleEl.textContent = meta.title
  }
  if (meta.emptyHint) {
    emptyHint = meta.emptyHint
    if (latestCount === 0) hint.textContent = emptyHint
  }
  if (latestCount > 0) render(latestDevices)
})
window.chooser.onDevices(render)
connect.addEventListener('click', () => selected && window.chooser.select(selected))
document.getElementById('cancel').addEventListener('click', () => window.chooser.cancel())
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.chooser.cancel()
  if (event.key === 'Enter' && selected) window.chooser.select(selected)
})
