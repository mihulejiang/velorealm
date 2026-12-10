// Device list for chooser.html. Devices arrive repeatedly while the scan runs; selection is toggled in place
// without destroying DOM nodes so double-click and scroll position always remain intact.
const list = document.getElementById('list')
const connect = document.getElementById('connect')
const hint = document.getElementById('hint')
const titleEl = document.getElementById('title')
let selected = null
let emptyHint = '正在搜索附近的设备…请确认设备已唤醒且没有连接到其他 App。'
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
  name.textContent = device.deviceName || '未命名设备'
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
    empty.textContent = '尚未发现设备'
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
        const nextName = device.deviceName || '未命名设备'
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
  hint.textContent = devices.length
    ? `发现 ${devices.length} 台设备，仍在继续搜索。选中后点击“连接”，或双击直接连接。`
    : emptyHint
}

window.chooser.onMeta?.((meta) => {
  if (!meta) return
  if (meta.title) {
    document.title = meta.title
    if (titleEl) titleEl.textContent = meta.title
  }
  if (meta.emptyHint) {
    emptyHint = meta.emptyHint
    if (latestCount === 0) hint.textContent = emptyHint
  }
})
window.chooser.onDevices(render)
connect.addEventListener('click', () => selected && window.chooser.select(selected))
document.getElementById('cancel').addEventListener('click', () => window.chooser.cancel())
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.chooser.cancel()
  if (event.key === 'Enter' && selected) window.chooser.select(selected)
})
