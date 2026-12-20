/**
 * ExternalContextTracker — Unified Context Injection State Machine for External Browser Tabs.
 *
 * Implements:
 *  - Running mode (`agentRunning === true`):
 *      * Immediate injection for `extension_disconnected`, `tab_closed`, `revoked`
 *      * Configurable debounce (default 3500ms) for `bg_tab`, `minimized`
 *      * Direct tool-error dedup so consecutive tool errors do not double-inject
 *  - Idle mode (`agentRunning === false`):
 *      * Zero immediate injection, never wakes idle agent
 *      * Captures in-memory baseline `{ pageId, pageStatus, aiControlled: true, url }`
 *      * Tracks latest event + timestamp per dimension; freezes immediately on `revoked` or `tab_closed`
 *      * On wake (`flushIdleDiff`), diffs current vs baseline and emits at most 1 chronologically-ordered notice
 */

export const DEFAULT_VISIBILITY_DEBOUNCE_MS = 3500

function fmtTime(ts) {
  const d = new Date(Number(ts) || Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function pageLabel(info) {
  const title = String((info && info.title) || '').trim()
  const url = String((info && info.url) || '').trim()
  const pid = String((info && info.pageId) || '').trim()
  if (title && url) return `「${title}」（${url}）`
  if (title) return `「${title}」（${pid}）`
  if (url) return `「${url}」`
  return `「${pid || '外部浏览器页面'}」`
}

function statusPhrase(status) {
  switch (String(status || '').toUpperCase()) {
    case 'BG_TAB':
      return '切换到 Chrome 后台标签页（BG_TAB）'
    case 'MINIMIZED':
      return '所属 Chrome 窗口被最小化（MINIMIZED）'
    case 'EXTENSION_DISCONNECTED':
      return '真实浏览器扩展已断开连接（extension_disconnected）'
    case 'TAB_CLOSED':
    case 'CLOSED':
      return '标签页已被用户关闭（tab_closed）'
    case 'VISIBLE':
      return '恢复为前台可见（VISIBLE）'
    default:
      return String(status || '状态变化')
  }
}

export function formatRunningNotice(ev) {
  const who = pageLabel(ev)
  const tsStr = fmtTime(ev.at)
  const reason = String(ev.reason || '').toLowerCase()
  if (reason === 'revoked') {
    return `[外部浏览器状态通知 · ${tsStr}] 你当前接管的真实浏览器页面${who}已被用户中断控制并收回操作权。请立即暂停对该页面的操作，不要擅自抢回控制权或拉起窗口；先向用户说明当前进度，等待用户处理后再按指示继续。`
  }
  if (reason === 'tab_closed' || reason === 'closed') {
    return `[外部浏览器状态通知 · ${tsStr}] 你当前接管的真实浏览器页面${who}已被用户关闭。请停止对该页面的后续操作，不要擅自重新打开或抢夺焦点；如需清理可确认状态，并根据任务向用户确认下一步。`
  }
  if (reason === 'extension_disconnected') {
    return `[外部浏览器状态通知 · ${tsStr}] 真实浏览器扩展已断开连接，当前聚焦页面${who}处于不可用占位状态（未自动关闭侧栏）。请暂停对该页面的操作，不要尝试强行拉起窗口；可向用户确认是否重新开启扩展，或调用 browser_control(action="tab_close") 关闭此无效占位。`
  }
  if (reason === 'bg_tab') {
    return `[外部浏览器状态通知 · ${tsStr}] 你当前聚焦的真实浏览器页面${who}已切换到 Chrome 后台（BG_TAB），画面与交互已暂停。真实浏览器属于用户主力窗口，请勿擅自将其拉回前台抢焦点；请暂停操作并向用户确认/等待恢复，或调用 browser_control(action="tab_close") 关闭该占位标签页。`
  }
  if (reason === 'minimized') {
    return `[外部浏览器状态通知 · ${tsStr}] 你当前聚焦的真实浏览器页面${who}所属 Chrome 窗口已被最小化（MINIMIZED），画面与交互已暂停。请勿擅自把窗口拉回前台抢焦点；请暂停操作并向用户确认/等待恢复，或调用 browser_control(action="tab_close") 关闭该占位标签页。`
  }
  return `[外部浏览器状态通知 · ${tsStr}] 真实浏览器页面${who}状态变为 ${ev.reason}。请暂停操作并向用户确认下一步。`
}

export function formatIdleDiffNotice(diff) {
  const who = pageLabel(diff)
  const lines = []
  for (const ev of diff.events) {
    const tsStr = fmtTime(ev.at)
    if (ev.kind === 'status') {
      lines.push(`- [${tsStr}] 页面${statusPhrase(ev.status)}`)
    } else if (ev.kind === 'control') {
      if (ev.reason === 'revoked') {
        lines.push(`- [${tsStr}] 用户中断控制并收回了该页面的 AI 操作权（revoked）`)
      } else if (ev.reason === 'tab_closed') {
        lines.push(`- [${tsStr}] 该标签页已被用户关闭（tab_closed）`)
      }
    } else if (ev.kind === 'url') {
      lines.push(`- [${tsStr}] 页面 URL 发生变更：${ev.fromUrl} → ${ev.toUrl}`)
    }
  }

  let guidance = ''
  const hasClosed = diff.events.some((e) => e.kind === 'control' && e.reason === 'tab_closed')
  const hasRevoked = diff.events.some((e) => e.kind === 'control' && e.reason === 'revoked')
  const hasUrlOnly = diff.events.length === 1 && diff.events[0].kind === 'url'
  if (hasClosed) {
    guidance = '该外部标签页已关闭并解除接管，请勿继续对其操作；如需浏览其他页面请先调用 browser_control(action="tab_list") 查看或向用户确认。'
  } else if (hasRevoked) {
    guidance = '该外部页面已交还用户自由操作，请勿擅自抢回控制权或拉起窗口；如需继续操作请先向用户确认，再按指示使用 browser_control(action="tab_takeover") 接管并重新获取 snapshot。'
  } else if (hasUrlOnly) {
    guidance = '页面仍在 AI 接管且可见状态，但地址已变化，请在继续操作前先重新调用 browser_snapshot 获取最新页面结构。'
  } else {
    guidance = '真实浏览器属于用户主力窗口，请勿擅自将其拉回前台抢焦点；请根据当前任务暂停并向用户确认/等待恢复，或调用 browser_control(action="tab_close") 关闭无效占位。'
  }

  return `[外部浏览器空闲期状态变更汇总] 在上一轮休眠期间，真实浏览器页面${who}发生以下变化：\n${lines.join('\n')}\n${guidance}`
}

export class ExternalContextTracker {
  constructor(options = {}) {
    this.visibilityDebounceMs = Number(options.visibilityDebounceMs) >= 0
      ? Number(options.visibilityDebounceMs)
      : DEFAULT_VISIBILITY_DEBOUNCE_MS
    this.onEmit = typeof options.onEmit === 'function' ? options.onEmit : null

    /** @type {Map<string, any>} sessionId -> { baseline, debounceTimer, debounceMeta, consumedKeys: Set<string> } */
    this._sessions = new Map()
  }

  _get(sessionId) {
    const sid = String(sessionId || '__default__')
    let st = this._sessions.get(sid)
    if (!st) {
      st = {
        baseline: null,
        debounceTimer: null,
        debounceMeta: null,
        consumedKeys: new Set()
      }
      this._sessions.set(sid, st)
    }
    return st
  }

  _clearDebounce(st) {
    if (st && st.debounceTimer) {
      clearTimeout(st.debounceTimer)
      st.debounceTimer = null
      st.debounceMeta = null
    }
  }

  /**
   * Called when agent enters idle (`agentRunning: true -> false`) or takes over an external tab while idle.
   */
  captureIdleBaseline(sessionId, info) {
    const st = this._get(sessionId)
    this._clearDebounce(st)
    if (!info || !info.pageId) {
      st.baseline = null
      return
    }
    st.baseline = {
      pageId: String(info.pageId),
      pageStatus: String(info.pageStatus || 'VISIBLE').toUpperCase(),
      aiControlled: true,
      url: String(info.url || ''),
      title: String(info.title || ''),
      frozen: false,
      frozenStatus: null,
      frozenUrl: null,
      latestStatusEvent: null,
      controlEvent: null,
      urlEvent: null
    }
  }

  clearBaseline(sessionId) {
    const st = this._get(sessionId)
    this._clearDebounce(st)
    st.baseline = null
    st.consumedKeys.clear()
  }

  /**
   * Mark a direct tool error (e.g. browser_act / browser_snapshot failed with BG_TAB/MINIMIZED/EXTENSION_DISCONNECTED/TAB_CLOSED)
   * so we do not duplicate-inject the same state transition via agent.inject.
   */
  consumeByToolError(sessionId, pageId, reason) {
    const st = this._get(sessionId)
    const normReason = String(reason || '').toLowerCase()
    const key = `${pageId}::${normReason}`
    st.consumedKeys.add(key)
    if (st.debounceMeta && st.debounceMeta.pageId === pageId && st.debounceMeta.reason === normReason) {
      this._clearDebounce(st)
    }
  }

  /**
   * Reset consumed error keys when page recovers to VISIBLE or focus changes.
   */
  clearConsumedForPage(sessionId, pageId) {
    const st = this._get(sessionId)
    for (const k of Array.from(st.consumedKeys)) {
      if (k.startsWith(`${pageId}::`)) st.consumedKeys.delete(k)
    }
  }

  /**
   * Record an external event for a session.
   * Caller guarantees `aiControlledPageId === pageId` at the moment of the event
   * (or passes the pageId right before clearing aiControlledPageId on revoked/tab_closed).
   */
  recordEvent(sessionId, ev) {
    const st = this._get(sessionId)
    const now = Number(ev.at) || Date.now()
    const pageId = String(ev.pageId || '')
    const running = !!ev.running
    const kind = String(ev.kind || '') // 'visibility' | 'disconnected' | 'tab_closed' | 'revoked' | 'url'

    if (!running) {
      // Idle mode: NEVER emit immediately; only update in-memory baseline diff tracker
      const b = st.baseline
      if (!b || b.pageId !== pageId || b.frozen) return

      if (kind === 'visibility') {
        const nextStatus = String(ev.status || '').toUpperCase()
        b.latestStatusEvent = { status: nextStatus, at: now }
        if (ev.url) b.lastSeenUrl = String(ev.url)
        if (ev.title) b.title = String(ev.title)
        return
      }
      if (kind === 'disconnected') {
        b.latestStatusEvent = { status: 'EXTENSION_DISCONNECTED', at: now }
        return
      }
      if (kind === 'url') {
        const toUrl = String(ev.toUrl || ev.url || '')
        if (toUrl) {
          b.urlEvent = { fromUrl: b.url, toUrl, at: now }
          b.lastSeenUrl = toUrl
        }
        if (ev.title) b.title = String(ev.title)
        return
      }
      if (kind === 'revoked') {
        b.controlEvent = { reason: 'revoked', at: now }
        b.frozen = true
        b.frozenStatus = b.latestStatusEvent ? b.latestStatusEvent.status : b.pageStatus
        b.frozenUrl = b.lastSeenUrl !== undefined ? b.lastSeenUrl : b.url
        return
      }
      if (kind === 'tab_closed') {
        b.controlEvent = { reason: 'tab_closed', at: now }
        b.latestStatusEvent = { status: 'TAB_CLOSED', at: now }
        b.frozen = true
        b.frozenStatus = 'TAB_CLOSED'
        b.frozenUrl = b.lastSeenUrl !== undefined ? b.lastSeenUrl : b.url
        return
      }
      return
    }

    // Running mode (`agentRunning === true`)
    if (kind === 'visibility') {
      const nextStatus = String(ev.status || '').toUpperCase()
      if (nextStatus === 'VISIBLE') {
        // Recovered before debounce fired -> cancel pending notice!
        this._clearDebounce(st)
        this.clearConsumedForPage(sessionId, pageId)
        return
      }
      if (nextStatus === 'BG_TAB' || nextStatus === 'MINIMIZED') {
        const reason = nextStatus.toLowerCase()
        const key = `${pageId}::${reason}`
        if (st.consumedKeys.has(key)) return
        this._clearDebounce(st)
        const payload = {
          sessionId: String(sessionId),
          pageId,
          title: String(ev.title || ''),
          url: String(ev.url || ''),
          reason,
          status: nextStatus,
          running: true,
          mode: 'running',
          at: now
        }
        if (this.visibilityDebounceMs <= 0) {
          this._emitRunning(st, payload)
          return
        }
        st.debounceMeta = { pageId, reason }
        st.debounceTimer = setTimeout(() => {
          st.debounceTimer = null
          st.debounceMeta = null
          if (st.consumedKeys.has(key)) return
          this._emitRunning(st, payload)
        }, this.visibilityDebounceMs)
        if (st.debounceTimer && typeof st.debounceTimer.unref === 'function') {
          st.debounceTimer.unref()
        }
      }
      return
    }

    if (kind === 'disconnected' || kind === 'tab_closed' || kind === 'revoked') {
      this._clearDebounce(st)
      const reason = kind === 'disconnected' ? 'extension_disconnected' : kind
      const key = `${pageId}::${reason}`
      if (st.consumedKeys.has(key)) return
      this._emitRunning(st, {
        sessionId: String(sessionId),
        pageId,
        title: String(ev.title || ''),
        url: String(ev.url || ''),
        reason,
        running: true,
        mode: 'running',
        at: now
      })
    }
  }

  _emitRunning(st, payload) {
    const key = `${payload.pageId}::${payload.reason}`
    st.consumedKeys.add(key)
    const notice = {
      ...payload,
      text: formatRunningNotice(payload)
    }
    if (this.onEmit) {
      try { this.onEmit(notice) } catch {}
    }
    return notice
  }

  /**
   * Called on agent wake (`setAgentRunning(sid, true)` / `pre-step`).
   * Diffs `current` against stored idle `baseline`, returns and emits at most 1 combined notice (or null if no diff).
   */
  flushIdleDiff(sessionId, current, now = Date.now()) {
    const st = this._get(sessionId)
    const b = st.baseline
    st.baseline = null
    if (!b) return null

    const finalStatus = b.frozen
      ? String(b.frozenStatus || b.pageStatus).toUpperCase()
      : String((current && current.pageStatus) || b.pageStatus).toUpperCase()
    const finalAiControlled = !b.controlEvent && !!(current && current.aiControlled && current.pageId === b.pageId)
    const finalUrl = b.frozen
      ? String(b.frozenUrl || b.url)
      : String((current && current.url) || b.url)
    const finalTitle = String((current && current.title) || b.title || '')

    const events = []

    // Dimension 1: page status changed (exclude duplicate if controlEvent is tab_closed)
    const isClosedControl = !!(b.controlEvent && b.controlEvent.reason === 'tab_closed')
    if (finalStatus !== b.pageStatus && !(isClosedControl && finalStatus === 'TAB_CLOSED')) {
      events.push({
        kind: 'status',
        status: finalStatus,
        at: (b.latestStatusEvent && b.latestStatusEvent.at) || now
      })
    }

    // Dimension 2: control changed (revoked or tab_closed)
    if (!finalAiControlled && b.controlEvent) {
      events.push({
        kind: 'control',
        reason: b.controlEvent.reason,
        at: b.controlEvent.at
      })
    }

    // Dimension 3: still AI controlled & VISIBLE, but URL changed
    if (finalAiControlled && finalStatus === 'VISIBLE' && finalUrl && b.url && finalUrl !== b.url) {
      events.push({
        kind: 'url',
        fromUrl: b.url,
        toUrl: finalUrl,
        at: (b.urlEvent && b.urlEvent.at) || now
      })
    }

    if (events.length === 0) return null

    // Chronological order (tie-break: status before control)
    const orderRank = { status: 0, url: 1, control: 2 }
    events.sort((a, c) => (a.at - c.at) || ((orderRank[a.kind] || 0) - (orderRank[c.kind] || 0)))

    const diff = {
      sessionId: String(sessionId),
      pageId: b.pageId,
      title: finalTitle,
      url: finalUrl,
      running: true,
      mode: 'idle-diff',
      events,
      baseline: {
        pageId: b.pageId,
        pageStatus: b.pageStatus,
        aiControlled: b.aiControlled,
        url: b.url
      },
      current: {
        pageId: b.pageId,
        pageStatus: finalStatus,
        aiControlled: finalAiControlled,
        url: finalUrl
      }
    }
    const notice = {
      ...diff,
      text: formatIdleDiffNotice(diff)
    }
    if (this.onEmit) {
      try { this.onEmit(notice) } catch {}
    }
    return notice
  }

  dispose() {
    for (const st of this._sessions.values()) {
      this._clearDebounce(st)
    }
    this._sessions.clear()
  }
}
