const toggleBtn = document.getElementById('toggleBtn')
const statusPill = document.getElementById('statusPill')
const statusText = document.getElementById('statusText')
const errBox = document.getElementById('errBox')
const instanceCard = document.getElementById('instanceCard')
const instanceList = document.getElementById('instanceList')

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

  const hasErr = !!(st.lastError && currentEnabled && !st.wsConnected)
  if (!currentEnabled) {
    statusPill.className = 'pill'
    statusText.textContent = '已关闭'
  } else if (st.wsConnected) {
    statusPill.className = 'pill ok'
    statusText.textContent = '已连接'
  } else if (hasErr) {
    statusPill.className = 'pill err'
    statusText.textContent = '异常'
  } else {
    statusPill.className = 'pill warn'
    statusText.textContent = '连接中'
  }

  if (hasErr) {
    errBox.textContent = st.lastError
    errBox.style.display = 'block'
  } else {
    errBox.style.display = 'none'
  }

  // Always render the DSH instance card (0, 1, or multiple online instances).
  // Never show "默认" / "跟随默认" in UI — backend handles default/fallback silently.
  const list = Array.isArray(st.dshInstances) ? st.dshInstances : []
  instanceCard.style.display = ''
  instanceList.innerHTML = ''
  if (list.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'inst-empty'
    empty.textContent = '暂无在线 DSH 实例，等待自动连接…'
    instanceList.appendChild(empty)
    return
  }
  const owners = new Map(st.windowOwners || [])
  const explicitOwner = owners.get(currentWindowId)
  const hasOnline = (id) => !!id && list.some((i) => i.dshInstanceId === id)
  const currentOwner = hasOnline(explicitOwner)
    ? explicitOwner
    : (hasOnline(st.defaultDshInstanceId) ? st.defaultDshInstanceId : list[0].dshInstanceId)

  for (const inst of list) {
    const isSelected = inst.dshInstanceId === currentOwner
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'inst-item' + (isSelected ? ' selected' : '')
    btn.setAttribute('role', 'radio')
    btn.setAttribute('aria-checked', isSelected ? 'true' : 'false')
    btn.dataset.dshInstanceId = inst.dshInstanceId

    const left = document.createElement('span')
    left.className = 'inst-left'
    const dot = document.createElement('span')
    dot.className = 'inst-dot'
    const name = document.createElement('span')
    name.className = 'inst-name'
    name.textContent = inst.displayName || inst.dshInstanceId
    left.appendChild(dot)
    left.appendChild(name)
    btn.appendChild(left)

    if (isSelected) {
      const badge = document.createElement('span')
      badge.className = 'inst-badge'
      badge.textContent = '✓ 当前'
      btn.appendChild(badge)
    }

    btn.addEventListener('click', async () => {
      if (inst.dshInstanceId === currentOwner && explicitOwner === inst.dshInstanceId) return
      btn.disabled = true
      await sendMsg({ type: 'select_instance', windowId: currentWindowId, dshInstanceId: inst.dshInstanceId })
      await refresh()
    })
    instanceList.appendChild(btn)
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

refresh()
setInterval(refresh, 1500)