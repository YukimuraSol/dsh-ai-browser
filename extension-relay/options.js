const reconnectBtn = document.getElementById('reconnectBtn')
const msgEl = document.getElementById('msg')

function sendMsg(msg) {
  return new Promise((resolve) => { chrome.runtime.sendMessage(msg, (res) => resolve(res || {})) })
}

reconnectBtn.addEventListener('click', async () => {
  const st = await sendMsg({ type: 'rescan' })
  msgEl.textContent = st.wsConnected ? '已重新连接本地中继控制台' : '正在重连本地中继控制台…'
})