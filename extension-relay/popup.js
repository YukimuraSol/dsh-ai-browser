const toggleBtn = document.getElementById('toggleBtn')
const statusPill = document.getElementById('statusPill')
const statusText = document.getElementById('statusText')
const instIdEl = document.getElementById('instId')
const curPortEl = document.getElementById('curPort')
const countsEl = document.getElementById('counts')
const errBox = document.getElementById('errBox')
const instanceCard = document.getElementById('instanceCard')
const instanceSelect = document.getElementById('instanceSelect')
const rescanBtn = document.getElementById('rescanBtn')
const detachBtn = document.getElementById('detachBtn')
const openOptions = document.getElementById('openOptions')

let currentEnabled = false
let currentWindowId = null

function sendMsg(msg) {
  return new Promise((resolve) => { chrome.runtime.sendMessage(msg, (res) => resolve(res || {})) })
}

async function getCurrentWindowId() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return tab && typeof tab.windowId === 'number' ? tab.windowId : null
  } catch { return null }
}

function render(st) {
  currentEnabled = !!st.enabled
  toggleBtn.classList.toggle('on', currentEnabled)
  instIdEl.textContent = st.instanceId || '-'
  curPortEl.textContent = st.wsConnected ? `127.0.0.1:${st.relayPort || 17380}` : '未连接'
  countsEl.textContent = `${st.tabCount || 0} / ${st.attachedCount || 0}`

  statusPill.className = 'pill' + (!currentEnabled ? '' : (st.wsConnected ? ' ok' : ' warn'))
  statusText.textContent = !currentEnabled ? '已关闭' : (st.wsConnected ? '已连接' : '重连中…')

  if (st.lastError && currentEnabled && !st.wsConnected) {
    errBox.textContent = st.lastError
    errBox.style.display = 'block'
  } else {
    errBox.style.display = 'none'
  }

  // Instance picker: only meaningful with >=2 online DSH instances. A single
  // online instance connects automatically and the picker stays hidden.
  const list = Array.isArray(st.dshInstances) ? st.dshInstances : []
  if (list.length <= 1) {
    instanceCard.style.display = 'none'
    return
  }
  const owners = new Map(st.windowOwners || [])
  const currentOwner = owners.get(currentWindowId) || st.defaultDshInstanceId
  instanceCard.style.display = ''
  instanceSelect.innerHTML = ''
  for (const inst of list) {
    const opt = document.createElement('option')
    opt.value = inst.dshInstanceId
    opt.textContent = (inst.displayName || inst.dshInstanceId) + (inst.isDefault ? '（默认）' : '')
    if (inst.dshInstanceId === currentOwner) opt.selected = true
    instanceSelect.appendChild(opt)
  }
}

async function refresh() {
  currentWindowId = await getCurrentWindowId()
  const st = await sendMsg({ type: 'get_status' })
  render(st)
}

toggleBtn.addEventListener('click', async () => {
  toggleBtn.disabled = true
  await sendMsg({ type: 'set_enabled', enabled: !currentEnabled })
  toggleBtn.disabled = false
  await refresh()
})

instanceSelect.addEventListener('change', async () => {
  await sendMsg({ type: 'select_instance', windowId: currentWindowId, dshInstanceId: instanceSelect.value })
  await refresh()
})

rescanBtn.addEventListener('click', async () => {
  await sendMsg({ type: 'rescan' })
  await refresh()
})

detachBtn.addEventListener('click', async () => {
  await sendMsg({ type: 'detach_all' })
  await refresh()
})

openOptions.addEventListener('click', () => { chrome.runtime.openOptionsPage() })

refresh()
setInterval(refresh, 1500)