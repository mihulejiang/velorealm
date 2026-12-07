// Device list for chooser.html. Devices arrive repeatedly while the scan runs; the selection is kept by id.
const list = document.getElementById('list')
const connect = document.getElementById('connect')
const hint = document.getElementById('hint')
let selected = null

function render(devices) {
  list.replaceChildren()
  if (!devices.length) {
    const empty = document.createElement('li')
    empty.className = 'empty'
    empty.textContent = '尚未发现设备'
    list.append(empty)
  }
  for (const device of devices) {
    const item = document.createElement('li')
    item.dataset.id = device.deviceId
    if (device.deviceId === selected) item.classList.add('selected')
    const name = document.createElement('span')
    name.textContent = device.deviceName || '未命名设备'
    const id = document.createElement('span')
    id.className = 'id'
    id.textContent = device.deviceId
    item.append(name, id)
    item.addEventListener('click', () => {
      selected = device.deviceId
      render(devices)
    })
    item.addEventListener('dblclick', () => window.chooser.select(device.deviceId))
    list.append(item)
  }
  if (selected && !devices.some((device) => device.deviceId === selected)) selected = null
  connect.disabled = !selected
  hint.textContent = devices.length
    ? `发现 ${devices.length} 台设备，仍在继续搜索。选中后点击“连接”。`
    : '正在搜索附近的设备…请确认设备已唤醒且没有连接到其他 App。'
}

window.chooser.onDevices(render)
connect.addEventListener('click', () => selected && window.chooser.select(selected))
document.getElementById('cancel').addEventListener('click', () => window.chooser.cancel())
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.chooser.cancel()
  if (event.key === 'Enter' && selected) window.chooser.select(selected)
})
