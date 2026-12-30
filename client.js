/**
 * dsh-ai-browser — client half (dsh-better-sidebar tab).
 *
 * Registers an "AI 浏览器" tab via ctx.betterSidebar.registerTab():
 *  - Live CDP screencast rendered onto <canvas> over /ai-browser/ws
 *  - Viewport modes: follow (ResizeObserver), desktop (1440x900), mobile (390x844)
 *  - Mouse, wheel, keyboard & IME forwarding with accurate coordinate mapping
 *  - Manual takeover toggle & AI busy indicator
 *  - Pauses screencast automatically when tab is hidden (props.visible === false)
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-browser',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useRef = React.useRef;
    var TextShimmer = null;
    try {
      var prim = require('@deepseek-ai/dsh-client-ui-primitives');
      if (prim && prim.TextShimmer) TextShimmer = prim.TextShimmer;
    } catch (e) {}

    /**
     * Absolute base URL for this plugin's WebSocket route.
     *
     * A plain http(s) page can resolve against its own location. The Desktop
     * shell cannot: it serves the GUI from the custom scheme `dsh-app://app/`,
     * where `location.host` is the literal string `app`, so resolving
     * `/ai-browser/ws` against it yields `ws://app/ai-browser/ws` — a host that
     * never resolves, and every socket then fails. The shell publishes the
     * Host's real address on `__DSH_TRANSPORT__.streamBaseUrl` (the same source
     * DSH's own downlink mux reads), so prefer it whenever it exists.
     *
     * ponytail: no probing and no fallback list — one injected value, then the
     * page's own origin, which is exactly the two deployments that exist.
     */
    function wsBase() {
      try {
        var injected = globalThis.__DSH_TRANSPORT__ && globalThis.__DSH_TRANSPORT__.streamBaseUrl;
        if (typeof injected === 'string' && injected) return injected;
      } catch (e) {}
      var origin = location.protocol === 'https:' ? 'https://' : 'http://';
      return origin + location.host;
    }

    function buildWsUrl(extraParams) {
      var q = location.search || '';
      var qs = [];
      if (q && q.length > 1) qs.push(q.slice(1));
      if (extraParams) {
        Object.keys(extraParams).forEach(function (k) {
          if (extraParams[k] != null && extraParams[k] !== '') {
            qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(extraParams[k])));
          }
        });
      }
      var url = new URL('/ai-browser/ws', wsBase());
      if (url.protocol === 'https:') url.protocol = 'wss:';
      else if (url.protocol === 'http:') url.protocol = 'ws:';
      url.search = qs.length ? ('?' + qs.join('&')) : '';
      return url.toString();
    }

    function buildHttpUrl(path) {
      return new URL(path, wsBase()).toString();
    }

    function fallbackCopyText(text) {
      try {
        var area = document.createElement('textarea');
        area.value = String(text || '');
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-1000px';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        if (area.parentNode) area.parentNode.removeChild(area);
      } catch (e) {}
    }

    function copyTextToClipboard(text, onDone) {
      var val = String(text || '');
      if (!val) return;
      var finish = function () { if (typeof onDone === 'function') onDone(); };
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(val).then(finish, function () {
            fallbackCopyText(val);
            finish();
          });
          return;
        }
      } catch (e) {}
      fallbackCopyText(val);
      finish();
    }

    function DisconnectedExtGuide() {
      var infoState = useState({ dir: '', loading: true, note: '' });
      var info = infoState[0];
      var setInfo = infoState[1];
      var copiedState = useState(false);
      var copied = copiedState[0];
      var setCopied = copiedState[1];

      useEffect(function () {
        var alive = true;
        window.fetch(buildHttpUrl('/ai-browser/extension/info'), { credentials: 'same-origin', cache: 'no-store' })
          .then(function (res) { return res.ok ? res.json() : null; })
          .then(function (data) {
            if (!alive) return;
            setInfo({ dir: String((data && data.dir) || ''), loading: false, note: '' });
          })
          .catch(function () {
            if (!alive) return;
            setInfo({ dir: '', loading: false, note: '读取扩展目录失败' });
          });
        return function () { alive = false; };
      }, []);

      if (!info.dir && !info.note) return null;

      function onCopy() {
        copyTextToClipboard(info.dir, function () {
          setCopied(true);
          window.setTimeout(function () { setCopied(false); }, 1500);
        });
      }

      function onReveal() {
        setInfo(function (prev) { return Object.assign({}, prev, { note: '正在打开扩展目录…' }); });
        window.fetch(buildHttpUrl('/ai-browser/extension/reveal'), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'x-dsh-ai-browser-reveal': '1' }
        })
          .then(function (res) { return res.ok ? res.json() : null; })
          .then(function (body) {
            setInfo(function (prev) { return Object.assign({}, prev, { note: body && body.ok ? '已在文件管理器中打开目录' : '打开目录失败' }); });
          })
          .catch(function () {
            setInfo(function (prev) { return Object.assign({}, prev, { note: '打开目录失败' }); });
          });
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', width: '100%', maxWidth: '380px', marginTop: '4px' } },
        info.dir ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
          h('input', {
            value: info.dir,
            readOnly: true,
            'aria-label': 'DSH AI Browser Relay 扩展目录',
            onFocus: function (e) { e.target.select(); },
            style: {
              flex: '1 1 auto',
              minWidth: 0,
              height: '28px',
              padding: '0 8px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
              background: 'var(--dsw-alias-bg-layer-0, rgba(0,0,0,.15))',
              color: 'inherit',
              fontSize: '11px'
            }
          }),
          h('button', { type: 'button', className: 'dsh-ab-btn', onClick: onCopy }, copied ? '已复制' : '复制路径'),
          h('button', { type: 'button', className: 'dsh-ab-btn', onClick: onReveal }, '打开文件夹')
        ) : null,
        info.note ? h('div', { style: { fontSize: '11px', opacity: 0.72 } }, info.note) : null
      );
    }

    function modifiersFromEvent(e) {
      return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    }

    function buttonName(btn) {
      if (btn === 1) return 'middle';
      if (btn === 2) return 'right';
      return 'left';
    }

    function clientDpr() {
      var raw = (typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1;
      if (!isFinite(raw) || raw < 1) raw = 1;
      return Math.round(Math.min(raw, 2) * 100) / 100;
    }

    function arrayBufferToBase64(buf) {
      var bytes = new Uint8Array(buf);
      var chunk = 0x8000;
      var parts = [];
      for (var i = 0; i < bytes.length; i += chunk) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
      }
      return btoa(parts.join(''));
    }

    function ensureStyles() {
      var id = 'dsh-ai-browser-styles';
      if (typeof document === 'undefined' || document.getElementById(id)) return;
      var style = document.createElement('style');
      style.id = id;
      style.textContent = [
        '.dsh-ab-tb{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));flex-wrap:nowrap;height:40px;box-sizing:border-box;flex-shrink:0;overflow:hidden}',
        '.dsh-ab-btn{appearance:none;border:0 !important;outline:none;margin:0;padding:4px 9px;border-radius:6px;background:rgba(255,255,255,.08);color:var(--dsw-alias-label-secondary,rgba(255,255,255,.78));cursor:pointer;font:inherit;font-size:12px;line-height:1.25;transition:background .15s,color .15s}',
        '.dsh-ab-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.16));color:var(--dsw-alias-label-primary,#fff)}',
        '.dsh-ab-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.24));color:var(--dsw-alias-label-primary,#fff);font-weight:600}',
        '.dsh-ab-btn.takeover{background:rgba(245,158,11,.34);color:#fff;font-weight:600}',
        '.dsh-ab-pick{display:inline-flex;align-items:center;justify-content:center;padding:4px 7px;flex-shrink:0}',
        '.dsh-ab-pick svg{display:block;width:14px;height:14px;overflow:visible}',
        '.dsh-ab-pick path{fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}',
        '.dsh-ab-pick.active{background:rgba(34,211,238,.14)}',
        '.dsh-ab-pick.active path{stroke:#22d3ee;stroke-width:1.5}',
        '.dsh-ab-pickbox{position:absolute;pointer-events:none;z-index:25;border:2px solid #4d6bfe;background:rgba(77,107,254,.12);box-sizing:border-box}',
        '.dsh-ab-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,.16);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1))}',
        '.dsh-ab-seg .dsh-ab-btn{background:transparent;padding:3px 9px;border-radius:6px}',
        '.dsh-ab-seg .dsh-ab-btn:hover{background:rgba(255,255,255,.1)}',
        '.dsh-ab-seg .dsh-ab-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.22));color:var(--dsw-alias-label-primary,#fff);font-weight:600}',
        '.dsh-ab-url{width:100%;padding:4px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)) !important;background:rgba(0,0,0,.14);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;outline:none}',
        '.dsh-ab-url:focus{border-color:rgba(255,255,255,.35) !important;background:rgba(0,0,0,.22)}',
        '.dsh-ab-pill{font-size:11px;padding:3px 8px;border-radius:99px;background:rgba(255,255,255,.1);color:var(--dsw-alias-label-secondary,rgba(255,255,255,.8));white-space:nowrap;flex-shrink:0;min-width:62px;text-align:center}',
        '.dsh-ab-stage-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;max-width:100%;max-height:100%}',
        '.dsh-ab-cursor{position:absolute;pointer-events:none;z-index:60;display:flex;align-items:center;gap:6px;transform:translate(-9px,-9px);transition:left .22s cubic-bezier(.22,.8,.28,1),top .22s cubic-bezier(.22,.8,.28,1),opacity .25s ease}',
        '.dsh-ab-cursor.flip{flex-direction:row-reverse;transform:translate(calc(-100% + 9px),-9px)}',
        '.dsh-ab-reticle{position:relative;width:18px;height:18px;display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:2px;filter:drop-shadow(0 1px 3px rgba(0,0,0,.45))}',
        '.dsh-ab-reticle i{display:block;width:5px;height:5px;border-radius:50%;background:#fff;border:1.5px solid #24382f;animation:dshAbPulse 1.1s ease-in-out infinite}',
        '.dsh-ab-reticle i:nth-child(2){animation-delay:.15s}.dsh-ab-reticle i:nth-child(3){animation-delay:.3s}.dsh-ab-reticle i:nth-child(4){animation-delay:.45s}',
        '.dsh-ab-pointer{position:relative;width:20px;height:20px;display:flex;align-items:flex-start;justify-content:flex-start;filter:drop-shadow(0 2px 4px rgba(0,0,0,.45))}',
        '.dsh-ab-ripple{position:absolute;left:-5px;top:-5px;width:28px;height:28px;border-radius:50%;border:2px solid rgba(65,124,91,.85);animation:dshAbRipple .48s ease-out forwards}',
        '.dsh-ab-tag{padding:3px 9px;border-radius:999px;background:rgba(20,24,30,.92);color:rgba(195,204,214,.52);font-size:11px;font-weight:550;line-height:1.25;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.12);max-width:210px;overflow:hidden;text-overflow:ellipsis}',
        '.dsh-ab-tag-text{display:inline-block;background:linear-gradient(110deg,rgba(195,204,214,.42) 0%,rgba(195,204,214,.42) 38%,#ffffff 50%,rgba(195,204,214,.42) 62%,rgba(195,204,214,.42) 100%);background-size:250% 100%;background-position:100% 0;-webkit-background-clip:text;background-clip:text;color:transparent;animation:dshAbShimmer 1.6s linear infinite}',
        '.dsh-ab-fcbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;font-size:12px;background:rgba(59,130,246,.14);color:var(--dsw-alias-label-primary,inherit);border-bottom:1px solid rgba(59,130,246,.3);flex-shrink:0}',
        '.dsh-ab-fcbar-actions{display:inline-flex;align-items:center;gap:6px;flex-shrink:0}',
        '.dsh-ab-fcbar-primary{background:rgba(59,130,246,.85);color:#fff;font-weight:600}',
        '.dsh-ab-fcbar-primary:hover{background:rgba(59,130,246,1);color:#fff}',
        '.dsh-ab-ext-badge{font-size:11px;padding:3px 8px;border-radius:99px;background:rgba(16,185,129,.18);color:#34d399;border:1px solid rgba(16,185,129,.35);white-space:nowrap;flex-shrink:0;font-weight:600}',
        '.dsh-ab-ext-card{max-width:420px;width:90%;padding:22px 24px;border-radius:12px;background:rgba(24,28,34,.92);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));box-shadow:0 12px 32px rgba(0,0,0,.28);text-align:center;display:flex;flex-direction:column;align-items:center;gap:10px;color:var(--dsw-alias-label-primary,#fff)}',
        '.dsh-ab-ext-actions{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:6px}',
        '.dsh-ab-ext-menu{position:absolute;top:42px;right:8px;z-index:40;width:300px;max-height:320px;overflow:auto;border-radius:10px;background:rgba(20,24,30,.96);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));box-shadow:0 12px 28px rgba(0,0,0,.38);padding:6px;display:flex;flex-direction:column;gap:4px}',
        '.dsh-ab-ext-item{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;text-align:left;padding:6px 8px;border-radius:7px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#fff);cursor:pointer;font:inherit;font-size:12px}',
        '.dsh-ab-ext-item:hover{background:rgba(255,255,255,.12)}',
        '@keyframes dshAbShimmer{0%{background-position:100% 0}100%{background-position:0% 0}}',
        '@keyframes dshAbPulse{0%,100%{transform:scale(.88);opacity:.75}50%{transform:scale(1.12);opacity:1}}',
        '@keyframes dshAbRipple{from{transform:scale(.45);opacity:.95}to{transform:scale(1.65);opacity:0}}'
      ].join('');
      document.head.appendChild(style);
    }

    function PointerIcon() {
      return h('svg', {
        width: 18,
        height: 18,
        viewBox: '0 0 24 24',
        fill: '#ffffff',
        stroke: '#181c22',
        strokeWidth: 2,
        strokeLinejoin: 'round'
      },
        h('path', { d: 'M4 3l7.2 17 2.6-6.2L20 11.2 4 3z' })
      );
    }

    function PickIcon() {
      return h('svg', {
        viewBox: '0 0 13 13',
        'aria-hidden': 'true'
      },
        h('path', { d: 'M2.5 2.5l5 11 1.8-4.2 4.2-1.8z' })
      );
    }

    function hasUiBlockHook() {
      return typeof window !== 'undefined' && !!window.__dshPageBlock;
    }

    var pickSeatMap = Object.create(null);
    var pickCtxRef = { ctx: null };

    function tryInsertNativeElementChip(token, tag, sessionId) {
      var sid = sessionId ? String(sessionId) : '';
      if (!sid) return false;
      var seat = pickSeatMap[sid];
      var actions = seat && seat.actions ? seat.actions : null;
      var span = (actions && typeof actions.captureInsertion === 'function') ? actions.captureInsertion() : null;
      var hostCtx = pickCtxRef.ctx;
      if (!span || !hostCtx || typeof hostCtx.get !== 'function') return false;
      var sessions = null;
      try { sessions = hostCtx.get('sessions'); } catch (e) { sessions = null; }
      var actx = (sessions && typeof sessions.scope === 'function') ? sessions.scope(sid) : undefined;
      if (!actx || typeof actx.bail !== 'function') return false;
      try {
        return actx.bail(actx, 'slash/input-insert-reference', {
          reference: {
            source: 'element',
            ref: String(token),
            label: tag || '<element>',
            clipboardText: String(token)
          },
          span: span
        }) === true;
      } catch (e) {
        return false;
      }
    }

    function findChatComposer() {
      if (typeof document === 'undefined') return null;
      var list = document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"]');
      var best = null;
      var bestScore = -1;
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (!el || el.disabled || el.readOnly) continue;
        if (el.getAttribute('aria-hidden') === 'true') continue;
        if (el.classList && el.classList.contains('dsh-ab-ime')) continue;
        if (el.closest && el.closest('.dsh-ab-root')) continue;
        var st = null;
        try { st = window.getComputedStyle(el); } catch (e) {}
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) continue;
        var r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 16) continue;
        var isRoleTextbox = el.getAttribute && el.getAttribute('role') === 'textbox';
        var score = r.width + r.bottom * 0.5 + (isRoleTextbox ? 2000 : 0) + (document.activeElement === el ? 10000 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      return best;
    }

    function insertElementTokenIntoComposer(token, tag, sessionId) {
      if (!token) return false;
      var label = tag || '<element>';
      // 1) Primary path: DSH native slash/input-insert-reference chip insertion
      if (tryInsertNativeElementChip(token, label, sessionId)) {
        return true;
      }
      // 2) Compatibility hook if dsh-ui-block exposes insertElementToken
      if (typeof window !== 'undefined' && window.__dshPageBlock && typeof window.__dshPageBlock.insertElementToken === 'function') {
        try {
          window.__dshPageBlock.insertElementToken(token, label);
          return true;
        } catch (e) {}
      }
      // 3) DOM fallback
      var el = findChatComposer();
      if (!el) return false;
      try {
        var isTa = (el.tagName && el.tagName.toUpperCase() === 'TEXTAREA') || (typeof el.value === 'string' && typeof el.setSelectionRange === 'function');
        if (isTa) {
          var cur = String(el.value || '');
          var start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
          var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
          var needLeadSpace = start > 0 && !/\s$/.test(cur.slice(0, start));
          var insertStr = (needLeadSpace ? ' ' : '') + String(token) + ' ';
          var nextVal = cur.slice(0, start) + insertStr + cur.slice(end);
          var setter = window.HTMLTextAreaElement && Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
          if (setter && typeof setter.set === 'function') {
            setter.set.call(el, nextVal);
          } else {
            el.value = nextVal;
          }
          el.focus();
          var nextPos = start + insertStr.length;
          if (typeof el.setSelectionRange === 'function') {
            el.setSelectionRange(nextPos, nextPos);
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
        // contenteditable composer (e.g. DSH TipTap/ProseMirror div[contenteditable="true"])
        el.focus();
        var curText = String(el.textContent || '');
        var needSpace = curText.length > 0 && !/\s$/.test(curText);
        var ceInsert = (needSpace ? ' ' : '') + String(token) + ' ';
        var range = null;
        if (typeof window.getSelection === 'function' && typeof document.createRange === 'function') {
          var sel = window.getSelection();
          if (sel) {
            if (!sel.rangeCount || !el.contains(sel.anchorNode)) {
              range = document.createRange();
              range.selectNodeContents(el);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            } else {
              range = sel.getRangeAt(0);
            }
          }
        }
        var isMultiline = ceInsert.indexOf('\n') !== -1;
        var beforeLen = curText.length;
        // Prefer synthetic paste ClipboardEvent so TipTap/ProseMirror inserts multi-line token atomically without scrambling line order.
        var pasted = false;
        if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
          try {
            var dt = new DataTransfer();
            dt.setData('text/plain', ceInsert);
            var pasteEvt = new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: dt
            });
            el.dispatchEvent(pasteEvt);
            var afterLen = String(el.textContent || '').length;
            if (pasteEvt.defaultPrevented || afterLen !== beforeLen) {
              pasted = true;
            }
          } catch (e) {}
        }
        if (pasted) return true;
        // Safe fallback: never call execCommand('insertText') on multi-line token containing '\n'
        if (!isMultiline && typeof document.execCommand === 'function') {
          try {
            if (document.execCommand('insertText', false, ceInsert)) return true;
          } catch (e) {}
        }
        if (range && typeof document.createTextNode === 'function') {
          try {
            range.deleteContents();
            var node = document.createTextNode(ceInsert);
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);
            var selAfter = window.getSelection();
            if (selAfter) {
              selAfter.removeAllRanges();
              selAfter.addRange(range);
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          } catch (e) {}
        }
        el.textContent = curText + ceInsert;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      } catch (e) {
        return false;
      }
    }

    function BrowserIcon(size) {
      var s = typeof size === 'number' ? size : 15;
      return h('svg', {
        width: s,
        height: s,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
      },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M3.6 9h16.8M3.6 15h16.8' }),
        h('path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' })
      );
    }

    function RealBrowserIcon(size) {
      var s = typeof size === 'number' ? size : 15;
      return h('svg', {
        width: s,
        height: s,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
      },
        h('rect', { x: 3, y: 4, width: 18, height: 15, rx: 2.5 }),
        h('path', { d: 'M3 9h18' }),
        h('circle', { cx: 7, cy: 6.5, r: 0.7, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 10, cy: 6.5, r: 0.7, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M10.5 14l2 2 4-4' })
      );
    }

    function MuteIcon(muted) {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true'
      },
        h('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }),
        muted
          ? h('path', { d: 'M22 9l-6 6M16 9l6 6' })
          : h('path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14' })
      );
    }

    // ---- 标签页级 AI 接管状态（0.2.0）----
    // 每个 pageId 一份 { aiControlled, title }。页体收到 state 消息时写入；
    // 标签页标题组件（sidebar.right.pane.tab.title 槽位）订阅它来画 / 擦掉那颗琥珀色标识。
    var aiPageState = { map: {}, listeners: [] };
    function writeAiPageState(pageId, patch) {
      if (!pageId) return;
      var prev = aiPageState.map[pageId] || { aiControlled: false, title: '' };
      var next = {
        aiControlled: patch.aiControlled !== undefined ? !!patch.aiControlled : prev.aiControlled,
        title: patch.title !== undefined ? String(patch.title || '') : prev.title
      };
      if (next.aiControlled === prev.aiControlled && next.title === prev.title) return;
      aiPageState.map[pageId] = next;
      for (var i = 0; i < aiPageState.listeners.length; i++) {
        try { aiPageState.listeners[i](); } catch (e) {}
      }
    }
    function useAiPageState(pageId) {
      var _s = useState(function () { return aiPageState.map[pageId] || { aiControlled: false, title: '' }; });
      var val = _s[0];
      var setVal = _s[1];
      useEffect(function () {
        var sync = function () { setVal(aiPageState.map[pageId] || { aiControlled: false, title: '' }); };
        aiPageState.listeners.push(sync);
        sync();
        return function () {
          var i = aiPageState.listeners.indexOf(sync);
          if (i >= 0) aiPageState.listeners.splice(i, 1);
        };
      }, [pageId]);
      return val;
    }

    function AiBrowserTab(props) {
      var visible = props.visible !== false;
      var sessionId = (props.scope && props.scope.sessionId) ? String(props.scope.sessionId) : '__default__';
      var initialPageId = (props.pageId) ? String(props.pageId) : ((props.tab && props.tab.meta && props.tab.meta.pageId) ? String(props.tab.meta.pageId) : '');
      var pageIdRef = useRef(initialPageId);
      if (initialPageId && pageIdRef.current !== initialPageId) pageIdRef.current = initialPageId;
      var wsRef = useRef(null);
      var canvasRef = useRef(null);
      var stageRef = useRef(null);
      var urlEditingRef = useRef(false);
      var lastMoveRef = useRef(0);
      var resizeTimerRef = useRef(0);
      var visibleRef = useRef(visible);
      visibleRef.current = visible;
      var frameEpoch = useRef(0);
      var cursorTimerRef = useRef(0);
      var autoStartedRef = useRef(false);
      var upgradedRef = useRef(false);

      var _c = useState({ visible: false, x: 0, y: 0, label: '', mode: 'thinking', rippleKey: 0 });
      var cursor = _c[0];
      var setCursor = _c[1];
      var lastFollowRef = useRef({ w: 0, h: 0 });

      var _ub = useState(hasUiBlockHook);
      var hasUiBlock = _ub[0];
      var setHasUiBlock = _ub[1];
      var _pm = useState(false);
      var pickMode = _pm[0];
      var setPickMode = _pm[1];
      var pickModeRef = useRef(false);
      pickModeRef.current = pickMode;
      var _pr = useState(null);
      var pickRect = _pr[0];
      var setPickRect = _pr[1];
      var lastPickMoveRef = useRef(0);
      var imeRef = useRef(null);
      var composingRef = useRef(false);
      var _ime = useState({ left: 50, top: 50 });
      var imePos = _ime[0];
      var setImePos = _ime[1];
      var fileInputRef = useRef(null);
      var dprSyncedRef = useRef(0);
      var _fc = useState(null);
      var fileChooser = _fc[0];
      var setFileChooser = _fc[1];
      var fileChooserRef = useRef(null);
      fileChooserRef.current = fileChooser;

      var _em = useState(false);
      var extMenuOpen = _em[0];
      var setExtMenuOpen = _em[1];

      var _s = useState({
        connected: false,
        running: false,
        source: (pageIdRef.current && pageIdRef.current.indexOf('ext:') === 0) ? 'external' : 'builtin',
        available: true,
        unavailableReason: null,
        visibility: null,
        externalBrowsers: [],
        url: '',
        viewportMode: 'follow',
        viewport: { width: 1280, height: 800 },
        aiBusy: false,
        aiAction: '',
        // 初值就从标签页级 store 同步：受控页重挂载时立刻带出接管态，不依赖下一次 state 消息。
        aiControlled: (function () {
          var known = pageIdRef.current ? aiPageState.map[pageIdRef.current] : null;
          return !!(known && known.aiControlled);
        })(),
        error: ''
      });
      var st = _s[0];
      var setSt = _s[1];

      var _u = useState('');
      var urlInput = _u[0];
      var setUrlInput = _u[1];
      var urlInputRef = useRef(urlInput);
      urlInputRef.current = urlInput;

      var stateRef = useRef(st);
      stateRef.current = st;

      function send(obj) {
        var ws = wsRef.current;
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify(obj));
        }
      }

      // Connect per-session WebSocket with auto-reconnect
      useEffect(function () {
        var disposed = false;
        var retryTimer = 0;
        var retryMs = 800;
        // 原生标签页在会话身份尚未解析出来时不建立连接；否则首帧会把新页
        // 创建到 __default__，随后 openResource 又把这个错误作用域固化下来。
        if (!sessionId) return;
        setCursor({ visible: false, x: 0, y: 0, label: '', mode: 'thinking', rippleKey: 0 });
        lastFollowRef.current = { w: 0, h: 0 };
        autoStartedRef.current = false;

        function connect() {
          if (disposed) return;
          var ws = new WebSocket(buildWsUrl({
            sessionId: sessionId,
            pageId: pageIdRef.current || undefined,
            frameAck: '1',
            newTab: pageIdRef.current ? undefined : '1'
          }));
          ws.binaryType = 'arraybuffer';
          wsRef.current = ws;
          var received = 0;
          var heartbeat, pongTimeout;
          function current() { return !disposed && wsRef.current === ws; }
          function resetTimers() {
            clearInterval(heartbeat);
            clearTimeout(pongTimeout);
          }
          async function drawFrame(data, id) {
            var epoch = ++frameEpoch.current;
            var bmp;
            try {
              if (!visibleRef.current) return;
              bmp = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
              var c = canvasRef.current;
              if (!current() || !c || !visibleRef.current || epoch !== frameEpoch.current) return;
              if (c.width !== bmp.width || c.height !== bmp.height) {
                c.width = bmp.width;
                c.height = bmp.height;
              }
              c.getContext('2d').drawImage(bmp, 0, 0);
            } catch (e) {
              // A failed decode must not block the next frame.
            } finally {
              if (bmp) bmp.close();
              if (id && current() && ws.readyState === 1) ws.send(JSON.stringify({ type: 'frame-ack', id: id }));
            }
          }
          ws.onopen = function () {
            if (!current()) return;
            retryMs = 800;
            setSt(function (prev) {
              var next = Object.assign({}, prev, { connected: true, error: '' });
              stateRef.current = next;
              return next;
            });
            send({ type: 'visibility', visible: visibleRef.current });
          };

          ws.onmessage = function (ev) {
            if (!current()) return;
            if (ev.data instanceof ArrayBuffer) {
              drawFrame(ev.data, ++received);
              return;
            }
            var msg;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            if (msg.type === 'frame-ready') {
              heartbeat = setInterval(function () {
                if (!current() || ws.readyState !== 1 || pongTimeout || document.hidden) return;
                ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
                pongTimeout = setTimeout(function () {
                  if (!current() || document.hidden) { pongTimeout = null; return; }
                  // A dead proxy may never finish the close handshake.
                  ws.close();
                  disconnected();
                }, 10000);
              }, 10000);
            } else if (msg.type === 'pong') {
              clearTimeout(pongTimeout);
              pongTimeout = null;
            } else if (msg.type === 'state') {
              if (msg.pageId && !pageIdRef.current) {
                pageIdRef.current = String(msg.pageId);
                if (!props.isResource && typeof props.onUpgradeToResource === 'function') {
                  upgradedRef.current = true;
                  props.onUpgradeToResource(sessionId, pageIdRef.current);
                  return;
                }
                try {
                  var bsSvc = props.ctx && typeof props.ctx.get === 'function' ? props.ctx.get('betterSidebar') : null;
                  if (bsSvc && typeof bsSvc.updateTab === 'function' && props.tab && props.tab.id) {
                    bsSvc.updateTab(props.tab.id, { meta: Object.assign({}, props.tab.meta || {}, { pageId: pageIdRef.current }) }, sessionId);
                  }
                } catch (e) {}
              }
              var isExtMsg = msg.source === 'external';
              var nextSt = Object.assign({}, stateRef.current, {
                connected: true,
                running: !!msg.running,
                source: isExtMsg ? 'external' : 'builtin',
                available: isExtMsg ? (msg.available !== false) : true,
                unavailableReason: isExtMsg ? (msg.unavailableReason || null) : null,
                visibility: isExtMsg ? (msg.visibility || null) : null,
                externalBrowsers: Array.isArray(msg.externalBrowsers) ? msg.externalBrowsers : stateRef.current.externalBrowsers,
                url: msg.url || '',
                viewportMode: msg.viewportMode || stateRef.current.viewportMode,
                viewport: msg.viewport || stateRef.current.viewport,
                aiBusy: !!msg.aiBusy,
                aiAction: msg.aiAction || '',
                aiControlled: !!msg.aiControlled,
                error: ''
              });
              writeAiPageState(pageIdRef.current || msg.pageId, { aiControlled: !!msg.aiControlled, title: msg.title || '' });
              stateRef.current = nextSt;
              setSt(nextSt);
              if (isExtMsg && !nextSt.available) {
                frameEpoch.current++;
                if (canvasRef.current) {
                  try {
                    var cClr = canvasRef.current;
                    var ctxClr = cClr.getContext('2d');
                    if (ctxClr) ctxClr.clearRect(0, 0, cClr.width, cClr.height);
                  } catch (e) {}
                }
              }
              if (!urlEditingRef.current && msg.url && msg.url !== 'about:blank') {
                urlInputRef.current = msg.url;
                setUrlInput(msg.url);
              }
              if (!isExtMsg) {
                var sentViewport = false;
                var curDpr = clientDpr();
                if (!msg.followSizeInitialized && msg.viewportMode === 'follow' && visibleRef.current && stageRef.current) {
                  var sr = stageRef.current.getBoundingClientRect();
                  var sw = Math.round(sr.width);
                  var sh = Math.round(sr.height);
                  if (sw >= 180 && sh >= 180) {
                    lastFollowRef.current = { w: sw, h: sh };
                    dprSyncedRef.current = curDpr;
                    sentViewport = true;
                    send({ type: 'viewport', mode: 'follow', width: sw, height: sh, dpr: curDpr, initOnly: true });
                  }
                }
                if (!sentViewport && visibleRef.current && dprSyncedRef.current !== curDpr && Number(msg.dpr || 1) !== curDpr) {
                  dprSyncedRef.current = curDpr;
                  send({ type: 'viewport', mode: msg.viewportMode || stateRef.current.viewportMode, dpr: curDpr });
                }
                if (!msg.running && !msg.aiBusy && visibleRef.current && !autoStartedRef.current) {
                  autoStartedRef.current = true;
                  var initUrl = String((msg.url && msg.url !== 'about:blank') ? msg.url : (urlInputRef.current || '')).trim();
                  if (initUrl) send({ type: 'goto', url: initUrl });
                }
              }
              if (msg.aiBusy) {
                clearTimeout(cursorTimerRef.current);
              }
            } else if (msg.type === 'cursor') {
              clearTimeout(cursorTimerRef.current);
              if (msg.visible === false) {
                setCursor(function (prev) { return Object.assign({}, prev, { visible: false }); });
              } else {
                setCursor(function (prev) {
                  return {
                    visible: true,
                    x: Number(msg.x) || 0,
                    y: Number(msg.y) || 0,
                    label: msg.label || '',
                    mode: msg.mode || 'pointer',
                    rippleKey: msg.ripple ? (prev.rippleKey + 1) : prev.rippleKey
                  };
                });
                cursorTimerRef.current = setTimeout(function () {
                  setCursor(function (prev) { return Object.assign({}, prev, { visible: false }); });
                }, 30000);
              }
            } else if (msg.type === 'frame' && msg.data) {
              var bin = atob(msg.data);
              var arr = new Uint8Array(bin.length);
              for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
              drawFrame(arr, 0);
            } else if (msg.type === 'filechooser' && msg.requestId) {
              var nextReq = {
                requestId: String(msg.requestId),
                multiple: !!msg.multiple,
                accept: String(msg.accept || ''),
                uploading: false,
                error: '',
                autoOpened: false
              };
              fileChooserRef.current = nextReq;
              var inp = fileInputRef.current;
              var opened = false;
              if (inp) {
                inp.multiple = nextReq.multiple;
                inp.accept = nextReq.accept || '';
                inp.value = '';
                if (typeof inp.showPicker === 'function') {
                  try {
                    inp.showPicker();
                    opened = true;
                  } catch (e) {
                    opened = false;
                  }
                } else {
                  try {
                    inp.click();
                    opened = true;
                  } catch (e) {
                    opened = false;
                  }
                }
              }
              nextReq.autoOpened = opened;
              setFileChooser(nextReq);
            } else if (msg.type === 'filechooser-closed') {
              setFileChooser(function (prev) {
                if (!prev) return null;
                if (!msg.requestId || prev.requestId === String(msg.requestId)) return null;
                return prev;
              });
            } else if (msg.type === 'pick_hover') {
              if (pickModeRef.current) {
                setPickRect(msg.rect ? Object.assign({}, msg.rect, { vw: Number(msg.vw) || 0, vh: Number(msg.vh) || 0 }) : null);
              }
            } else if (msg.type === 'pick_result') {
              if (msg.token && hasUiBlockHook()) {
                insertElementTokenIntoComposer(msg.token, msg.tag || '<element>', sessionId);
              }
            } else if (msg.type === 'error') {
              var errText = String(msg.message || 'error');
              setSt(function (prev) { return Object.assign({}, prev, { error: errText }); });
            }
          };

          ws.onclose = disconnected;
          ws.clearFrameTimers = resetTimers;
          function disconnected() {
            resetTimers();
            if (!current()) return;
            wsRef.current = null;
            frameEpoch.current++;
            dprSyncedRef.current = 0;
            setFileChooser(null);
            setSt(function (prev) { return Object.assign({}, prev, { connected: false }); });
            if (!disposed) {
              retryTimer = setTimeout(connect, retryMs);
              retryMs = Math.min(retryMs * 1.6, 6000);
            }
          };
        }

        connect();
        return function () {
          disposed = true;
          frameEpoch.current++;
          clearTimeout(retryTimer);
          if (wsRef.current) {
            try {
              wsRef.current.clearFrameTimers();
              var unloading = typeof props.isPageUnloading === 'function' && props.isPageUnloading();
              if (!unloading && !upgradedRef.current && wsRef.current.readyState === 1) {
                wsRef.current.send(JSON.stringify({ type: 'close' }));
              }
              wsRef.current.close();
            } catch (e) {}
            wsRef.current = null;
          }
        };
      }, [sessionId]);

      // Sync tab visibility so screencast pauses when hidden and auto-resumes when shown
      useEffect(function () {
        send({ type: 'visibility', visible: visible });
        if (!visible) {
          frameEpoch.current++;
          autoStartedRef.current = false;
          if (pickModeRef.current) {
            setPickMode(false);
            setPickRect(null);
            send({ type: 'pick', action: 'clear' });
          }
        } else if (stateRef.current.source !== 'external' && stateRef.current.connected && !stateRef.current.running && !stateRef.current.aiBusy && !autoStartedRef.current) {
          autoStartedRef.current = true;
          var initUrl2 = String((stateRef.current.url && stateRef.current.url !== 'about:blank') ? stateRef.current.url : (urlInputRef.current || '')).trim();
          if (initUrl2) send({ type: 'goto', url: initUrl2 });
        }
      }, [visible]);

      // Soft-detect dsh-ui-block composer insertion hook (handles async plugin mount order)
      useEffect(function () {
        if (hasUiBlock) return;
        var tries = 0;
        var timer = setInterval(function () {
          tries += 1;
          if (hasUiBlockHook()) {
            setHasUiBlock(true);
            clearInterval(timer);
          } else if (tries >= 20) {
            clearInterval(timer);
          }
        }, 300);
        return function () { clearInterval(timer); };
      }, [hasUiBlock]);

      // Arrow-key DOM tree navigation while element picker is armed
      useEffect(function () {
        if (!pickMode || !visible) return;
        function onWinKeyDown(e) {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          var ae = document.activeElement;
          if (ae && ae !== canvasRef.current) {
            var tag = (ae.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || ae.isContentEditable) return;
          }
          e.preventDefault();
          e.stopPropagation();
          send({ type: 'pick', action: 'key', key: e.key });
        }
        window.addEventListener('keydown', onWinKeyDown, true);
        return function () { window.removeEventListener('keydown', onWinKeyDown, true); };
      }, [pickMode, visible]);

      function togglePickMode() {
        var next = !pickModeRef.current;
        setPickMode(next);
        if (!next) {
          setPickRect(null);
          send({ type: 'pick', action: 'clear' });
        }
      }

      // ResizeObserver for "follow" viewport mode: only user-dragged size changes update global viewport
      useEffect(function () {
        var stage = stageRef.current;
        if (!stage || typeof ResizeObserver === 'undefined') return;
        var ro = new ResizeObserver(function () {
          if (!visibleRef.current) return;
          clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = setTimeout(function () {
            if (!visibleRef.current || stateRef.current.source === 'external' || stateRef.current.viewportMode !== 'follow') return;
            var r = stage.getBoundingClientRect();
            var w = Math.round(r.width);
            var h2 = Math.round(r.height);
            if (w < 180 || h2 < 180) return;
            var last = lastFollowRef.current;
            if (last.w === 0 && last.h === 0) {
              // First observation on open/show: record baseline without overwriting global followSize
              lastFollowRef.current = { w: w, h: h2 };
              return;
            }
            if (stateRef.current.viewportMode !== 'follow') {
              lastFollowRef.current = { w: w, h: h2 };
              return;
            }
            if (Math.abs(w - last.w) < 8 && Math.abs(h2 - last.h) < 8) return;
            lastFollowRef.current = { w: w, h: h2 };
            var curDpr2 = clientDpr();
            dprSyncedRef.current = curDpr2;
            send({ type: 'viewport', mode: 'follow', width: w, height: h2, dpr: curDpr2 });
          }, 280);
        });
        ro.observe(stage);
        return function () {
          clearTimeout(resizeTimerRef.current);
          ro.disconnect();
        };
      }, []);

      // Report real pixel positions of external placeholder buttons so AI snapshot/act & cursor align 1:1 with user view
      useEffect(function () {
        if (st.source !== 'external' || st.available || !st.connected) return;
        var stage = stageRef.current;
        if (!stage) return;
        var report = function () {
          var sr = stage.getBoundingClientRect();
          var w = Math.round(sr.width);
          var h2 = Math.round(sr.height);
          if (w <= 0 || h2 <= 0) return;
          var buttons = {};
          var nodes = stage.querySelectorAll('[data-dsh-ext-action]');
          for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            var key = el.getAttribute('data-dsh-ext-action');
            if (!key) continue;
            var br = el.getBoundingClientRect();
            if (br.width <= 0 || br.height <= 0) continue;
            buttons[key] = {
              x: Math.round(br.left - sr.left),
              y: Math.round(br.top - sr.top),
              w: Math.round(br.width),
              h: Math.round(br.height)
            };
          }
          send({ type: 'ext-placeholder-layout', width: w, height: h2, buttons: buttons });
        };
        var rafId = requestAnimationFrame(report);
        var ro2 = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(report) : null;
        if (ro2) ro2.observe(stage);
        return function () {
          cancelAnimationFrame(rafId);
          if (ro2) ro2.disconnect();
        };
      }, [st.source, st.available, st.unavailableReason, st.connected]);

      function mapCanvasCoords(e) {
        var canvas = canvasRef.current;
        if (!canvas) return { x: 0, y: 0 };
        var rect = canvas.getBoundingClientRect();
        var vp = stateRef.current.viewport || { width: canvas.width || 1280, height: canvas.height || 800 };
        var sx = rect.width > 0 ? vp.width / rect.width : 1;
        var sy = rect.height > 0 ? vp.height / rect.height : 1;
        return {
          x: Math.max(0, Math.min(vp.width, Math.round((e.clientX - rect.left) * sx))),
          y: Math.max(0, Math.min(vp.height, Math.round((e.clientY - rect.top) * sy)))
        };
      }

      function onMouse(eventType, e) {
        if (pickModeRef.current) {
          if (eventType === 'mouseMoved') {
            var nowP = Date.now();
            if (nowP - lastPickMoveRef.current < 40) return;
            lastPickMoveRef.current = nowP;
            var ptH = mapCanvasCoords(e);
            send({ type: 'pick', action: 'hover', x: ptH.x, y: ptH.y });
          } else if (eventType === 'mousePressed') {
            e.preventDefault();
            e.stopPropagation();
            if (e.button === 0) {
              var ptC = mapCanvasCoords(e);
              send({ type: 'pick', action: 'click', x: ptC.x, y: ptC.y });
            }
          }
          return;
        }
        // 自由页（非 AI 接管）人可以操作；只有 AI 接管中的那一页锁住人的键鼠。
        if (stateRef.current.aiControlled) return;
        e.preventDefault();
        var pt = mapCanvasCoords(e);
        if (eventType === 'mousePressed') {
          var vp = stateRef.current.viewport || { width: 1280, height: 800 };
          setImePos({
            left: Math.max(2, Math.min(95, (pt.x / (vp.width || 1280)) * 100)),
            top: Math.max(2, Math.min(95, (pt.y / (vp.height || 800)) * 100))
          });
          if (imeRef.current) {
            try { imeRef.current.focus({ preventScroll: true }); } catch (err) {}
          } else if (canvasRef.current) {
            try { canvasRef.current.focus({ preventScroll: true }); } catch (err) {}
          }
        }
        if (eventType === 'mouseMoved') {
          var now = Date.now();
          if (now - lastMoveRef.current < 40) return;
          lastMoveRef.current = now;
        }
        send({
          type: 'input',
          kind: 'mouse',
          eventType: eventType,
          x: pt.x,
          y: pt.y,
          button: buttonName(e.button),
          clickCount: eventType === 'mouseMoved' ? 0 : (e.detail || 1),
          modifiers: modifiersFromEvent(e)
        });
      }

      function onWheel(e) {
        if (pickModeRef.current) {
          e.preventDefault();
          e.stopPropagation();
          send({ type: 'pick', action: 'step', deltaY: e.deltaY });
          return;
        }
        if (stateRef.current.aiControlled) return;
        e.preventDefault();
        var pt = mapCanvasCoords(e);
        send({
          type: 'input',
          kind: 'wheel',
          x: pt.x,
          y: pt.y,
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          modifiers: modifiersFromEvent(e)
        });
      }

      function onKey(eventType, e) {
        if (pickModeRef.current) return;
        if (stateRef.current.aiControlled) return;
        if (e.isComposing || composingRef.current || e.keyCode === 229 || e.key === 'Process') return;
        if (e.key === 'F5' || (e.ctrlKey && (e.key === 'r' || e.key === 'R'))) return;
        if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) return;
        if (e.target === imeRef.current && e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          return;
        }
        e.preventDefault();
        send({
          type: 'input',
          kind: 'key',
          eventType: eventType,
          key: e.key,
          code: e.code,
          text: eventType === 'keyDown' && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined,
          keyCode: e.keyCode || 0,
          modifiers: modifiersFromEvent(e)
        });
      }

      function flushImeValue(target) {
        if (!target) return;
        var val = String(target.value || '');
        target.value = '';
        if (val && !stateRef.current.aiControlled) {
          send({ type: 'input', kind: 'insertText', text: val });
        }
      }

      function onImeCompositionStart() {
        composingRef.current = true;
      }

      function onImeCompositionEnd(e) {
        composingRef.current = false;
        var text = String((e && e.data) || (e && e.target && e.target.value) || '');
        if (e && e.target) e.target.value = '';
        if (text && !stateRef.current.aiControlled) {
          send({ type: 'input', kind: 'insertText', text: text });
        }
      }

      function onImeInput(e) {
        if (composingRef.current || (e && e.nativeEvent && e.nativeEvent.isComposing)) return;
        flushImeValue(e && e.target);
      }

      function onImePaste(e) {
        if (stateRef.current.aiControlled) return;
        e.preventDefault();
        var text = e && e.clipboardData ? e.clipboardData.getData('text') : '';
        if (text) {
          send({ type: 'input', kind: 'insertText', text: text });
        }
        if (e && e.target) e.target.value = '';
      }

      function onGotoSubmit(e) {
        e.preventDefault();
        var val = String(urlInput || '').trim();
        if (!val) return;
        setSt(function (prev) { return Object.assign({}, prev, { error: '' }); });
        send({ type: 'goto', url: val });
      }

      function setMode(mode) {
        var curDpr3 = clientDpr();
        dprSyncedRef.current = curDpr3;
        if (mode === 'follow' && stageRef.current) {
          var r = stageRef.current.getBoundingClientRect();
          send({ type: 'viewport', mode: 'follow', width: Math.round(r.width) || 960, height: Math.round(r.height) || 760, dpr: curDpr3 });
        } else {
          send({ type: 'viewport', mode: mode, dpr: curDpr3 });
        }
      }

      function triggerFilePicker() {
        var inp = fileInputRef.current;
        if (!inp || !fileChooserRef.current) return;
        inp.value = '';
        try { inp.click(); } catch (err) {}
      }

      function cancelFilePicker() {
        var req = fileChooserRef.current;
        setFileChooser(null);
        if (req && req.requestId) {
          send({ type: 'filechooser-cancel', requestId: req.requestId });
        }
      }

      function onFileInputChange(e) {
        var req = fileChooserRef.current;
        if (!req || !req.requestId) return;
        var fileList = e && e.target && e.target.files ? Array.prototype.slice.call(e.target.files) : [];
        if (e && e.target) e.target.value = '';
        if (!fileList.length) {
          cancelFilePicker();
          return;
        }
        var totalSize = 0;
        for (var i = 0; i < fileList.length; i++) totalSize += (fileList[i].size || 0);
        if (totalSize > 45 * 1024 * 1024) {
          setFileChooser(function (prev) {
            return prev ? Object.assign({}, prev, { error: '所选文件总大小超过 45MB 限制，请重新选择' }) : null;
          });
          return;
        }
        setFileChooser(function (prev) {
          return prev ? Object.assign({}, prev, { uploading: true, error: '' }) : null;
        });
        Promise.all(fileList.map(function (f) {
          return f.arrayBuffer().then(function (buf) {
            return { name: f.name || 'upload.bin', dataBase64: arrayBufferToBase64(buf) };
          });
        })).then(function (payloadFiles) {
          send({ type: 'filechooser-submit', requestId: req.requestId, files: payloadFiles });
        }).catch(function () {
          setFileChooser(function (prev) {
            return prev ? Object.assign({}, prev, { uploading: false, error: '读取本地文件失败，请重试' }) : null;
          });
        });
      }

      useEffect(function () { ensureStyles(); }, []);

      useEffect(function () {
        var inp = fileInputRef.current;
        if (!inp) return;
        function handleNativeCancel() {
          var req = fileChooserRef.current;
          if (!req || !req.requestId || req.uploading) return;
          setFileChooser(null);
          send({ type: 'filechooser-cancel', requestId: req.requestId });
        }
        inp.addEventListener('cancel', handleNativeCancel);
        return function () { inp.removeEventListener('cancel', handleNativeCancel); };
      }, []);

      var isExternal = st.source === 'external';
      var connectedExtTabs = [];
      if (Array.isArray(st.externalBrowsers)) {
        for (var bi = 0; bi < st.externalBrowsers.length; bi++) {
          var b = st.externalBrowsers[bi];
          if (b && b.connected && Array.isArray(b.tabs)) {
            for (var ti = 0; ti < b.tabs.length; ti++) {
              connectedExtTabs.push(b.tabs[ti]);
            }
          }
        }
      }
      var vpText = Math.round(Number(st.viewport && st.viewport.width) || 0) + '×' + Math.round(Number(st.viewport && st.viewport.height) || 0);
      var statusText = !st.connected
        ? '连接中…'
        : isExternal
          ? (st.available ? vpText : (st.unavailableReason === 'bg_tab' ? '后台' : st.unavailableReason === 'minimized' ? '已最小化' : st.unavailableReason === 'restricted' ? '页面受限' : st.unavailableReason === 'tab_closed' ? '已关闭' : '已断开'))
          : st.running
            ? vpText
            : '未启动';

      var extUnavailCopy = (function () {
        var r = st.unavailableReason || 'bg_tab';
        if (r === 'restricted') {
          return {
            title: '页面受限（非插件问题）',
            desc: '该页面是浏览器受限页（例如 Edge 新标签页），浏览器本身禁止调试附着与画面抓取。请在浏览器中切换到普通网页后继续预览。',
            canFocus: false
          };
        }
        if (r === 'minimized') {
          return {
            title: '真实浏览器窗口已最小化',
            desc: '该标签页所属 Chrome 窗口已最小化，画面与操作已暂停，不会自动拉起你的窗口。',
            canFocus: true
          };
        }
        if (r === 'extension_disconnected') {
          return {
            title: '真实浏览器扩展已断开',
            desc: 'Chrome 中继扩展已关闭或断开连接。请确认扩展总开关已开启，或切换到内置浏览器。',
            canFocus: false
          };
        }
        if (r === 'tab_closed') {
          return {
            title: '真实浏览器标签页已关闭',
            desc: '该 Chrome 标签页已被关闭，当前仅保留侧边栏占位页。',
            canFocus: false
          };
        }
        return {
          title: '真实浏览器标签页在后台',
          desc: '该标签页已切到 Chrome 后台，画面与操作已暂停，不会自动抢占你的前台焦点。',
          canFocus: true
        };
      })();

      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          width: '100%',
          position: 'relative',
          overflow: 'hidden',
          background: 'var(--bg, transparent)',
          color: 'var(--fg, inherit)',
          fontFamily: 'inherit'
        }
      },
        // Top toolbar
        h('div', { className: 'dsh-ab-tb' },
          h('button', { type: 'button', className: 'dsh-ab-btn', title: '后退', onClick: function () { send({ type: 'nav', action: 'back' }); } }, '←'),
          h('button', { type: 'button', className: 'dsh-ab-btn', title: '前进', onClick: function () { send({ type: 'nav', action: 'forward' }); } }, '→'),
          h('button', { type: 'button', className: 'dsh-ab-btn', title: '刷新', onClick: function () { send({ type: 'nav', action: 'reload' }); } }, '↻'),
          h('form', {
            onSubmit: onGotoSubmit,
            style: { flex: '1 1 80px', display: 'flex', minWidth: '60px' }
          },
            h('input', {
              type: 'text',
              className: 'dsh-ab-url',
              value: urlInput,
              placeholder: '输入网址回车打开…',
              onFocus: function () { urlEditingRef.current = true; },
              onBlur: function () { urlEditingRef.current = false; },
              onChange: function (e) { setUrlInput(e.target.value); }
            })
          ),
          h('button', {
            type: 'button',
            className: 'dsh-ab-btn' + (st.muted === false ? ' active' : ''),
            style: { width: '26px', padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
            'aria-label': st.muted === false ? '静音' : '恢复声音',
            'aria-pressed': st.muted === false ? 'false' : 'true',
            title: st.muted === false ? '声音已开启 · 点击静音' : '当前已静音 · 点击恢复声音',
            onClick: function () { send({ type: 'set-muted', muted: st.muted === false }); }
          }, MuteIcon(st.muted !== false)),
          isExternal
            ? h('span', { className: 'dsh-ab-ext-badge', title: '真实浏览器页面：保持原生比例，不修改 Chrome 窗口尺寸' }, '真实浏览器')
            : h('div', { className: 'dsh-ab-seg' },
                h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'follow' ? ' active' : ''), onClick: function () { setMode('follow'); } }, '跟随'),
                h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'desktop' ? ' active' : ''), onClick: function () { setMode('desktop'); } }, '桌面'),
                h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'mobile' ? ' active' : ''), onClick: function () { setMode('mobile'); } }, '手机')
              ),
          connectedExtTabs.length > 0 ? h('button', {
            type: 'button',
            className: 'dsh-ab-btn' + (extMenuOpen ? ' active' : ''),
            title: '选择已连接的真实 Chrome 标签页在侧边栏中打开',
            onClick: function () { setExtMenuOpen(function (v) { return !v; }); }
          }, '真实页(' + connectedExtTabs.length + ')') : null,
          // 「中断控制」只在 AI 接管中的标签页出现；自由页完全不渲染这个按钮。
          st.aiControlled ? h('button', {
            type: 'button',
            className: 'dsh-ab-btn takeover',
            title: '收回 AI 对该标签页的控制权',
            onClick: function () { send({ type: 'revoke-control' }); }
          }, '中断控制') : null,
          hasUiBlock ? h('button', {
            type: 'button',
            className: 'dsh-ab-btn dsh-ab-pick' + (pickMode ? ' active' : ''),
            'aria-pressed': pickMode ? 'true' : 'false',
            'aria-label': '选取元素',
            title: '在页面内选取元素 · 点元素直接插入输入框 · 滚轮/方向键切层 · 再点退出',
            onClick: togglePickMode
          }, PickIcon()) : null,
          h('span', { className: 'dsh-ab-pill' }, statusText)
        ),

        extMenuOpen && connectedExtTabs.length > 0 ? h('div', { className: 'dsh-ab-ext-menu' },
          connectedExtTabs.map(function (et) {
            return h('button', {
              key: et.pageId,
              type: 'button',
              className: 'dsh-ab-ext-item',
              onClick: function () {
                setExtMenuOpen(false);
                send({ type: 'ext-open-tab', pageId: et.pageId });
              }
            },
              h('span', { style: { fontWeight: 600, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                (et.visibility === 'VISIBLE' ? '● ' : '○ ') + (et.title || et.url || et.pageId)
              ),
              h('span', { style: { fontSize: '11px', opacity: 0.65, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                (et.visibility || 'BG_TAB') + ' · ' + (et.url || '')
              )
            );
          })
        ) : null,

        st.error ? h('div', {
          style: {
            padding: '5px 10px',
            fontSize: '12px',
            background: 'rgba(220,38,38,.12)',
            color: '#dc2626',
            borderBottom: '1px solid rgba(220,38,38,.25)'
          }
        }, st.error) : null,

        (fileChooser && (!fileChooser.autoOpened || fileChooser.uploading || fileChooser.error)) ? h('div', { className: 'dsh-ab-fcbar' },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            fileChooser.error
              ? fileChooser.error
              : (fileChooser.uploading
                ? '正在传入所选文件到网页…'
                : ('网页请求选择本地文件' + (fileChooser.multiple ? '（可多选）' : '')))
          ),
          h('div', { className: 'dsh-ab-fcbar-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-ab-btn dsh-ab-fcbar-primary',
              disabled: !!fileChooser.uploading,
              onClick: triggerFilePicker
            }, fileChooser.uploading ? '传输中…' : '选择本地文件'),
            h('button', {
              type: 'button',
              className: 'dsh-ab-btn',
              disabled: !!fileChooser.uploading,
              onClick: cancelFilePicker
            }, '取消')
          )
        ) : null,

        h('input', {
          ref: fileInputRef,
          type: 'file',
          multiple: !!(fileChooser && fileChooser.multiple),
          accept: (fileChooser && fileChooser.accept) ? fileChooser.accept : undefined,
          onChange: onFileInputChange,
          style: { display: 'none' }
        }),

        // Main stage
        h('div', {
          ref: stageRef,
          style: {
            flex: '1 1 auto',
            minHeight: 0,
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            background: 'rgba(128,128,128,.06)'
          }
        },
          (isExternal && !st.available) ? h('div', { className: 'dsh-ab-ext-card' },
            h('div', { style: { fontSize: '14px', fontWeight: 600 } }, extUnavailCopy.title),
            h('div', { style: { fontSize: '12px', opacity: 0.78, lineHeight: 1.5 } }, extUnavailCopy.desc),
            (st.unavailableReason === 'extension_disconnected') ? h(DisconnectedExtGuide, null) : null,
            h('div', { className: 'dsh-ab-ext-actions' },
              extUnavailCopy.canFocus ? h('button', {
                type: 'button',
                'data-dsh-ext-action': 'focus_foreground',
                className: 'dsh-ab-btn dsh-ab-fcbar-primary',
                onClick: function () { send({ type: 'ext-focus-foreground' }); }
              }, '切回前台') : null,
              h('button', {
                type: 'button',
                'data-dsh-ext-action': 'close_tab',
                className: 'dsh-ab-btn',
                onClick: function () { send({ type: 'ext-close-placeholder' }); }
              }, '关闭此标签页')
            )
          ) : !st.running ? h('div', {
            style: {
              textAlign: 'center',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '10px'
            }
          },
            h('div', { style: { fontSize: '14px', fontWeight: 600 } }, st.connected ? '新标签页 · 输入网址访问' : '正在连接 AI 浏览器…'),
            h('div', { style: { fontSize: '12px', opacity: 0.72 } }, '在上方输入网址回车打开，或等待 AI 自动操作页面'),
            urlInput ? h('button', {
              type: 'button',
              className: 'dsh-ab-btn active',
              style: { padding: '7px 14px', fontSize: '13px', borderRadius: '8px' },
              onClick: function () { send({ type: 'goto', url: urlInput }); }
            }, '重新加载') : null
          ) : h('div', {
            className: 'dsh-ab-stage-wrap',
            style: {
              width: (!isExternal && st.viewportMode === 'follow') ? '100%' : 'auto',
              height: (!isExternal && st.viewportMode === 'follow') ? '100%' : 'auto'
            }
          },
            h('textarea', {
              ref: imeRef,
              'aria-hidden': 'true',
              tabIndex: -1,
              autoComplete: 'off',
              autoCorrect: 'off',
              spellCheck: false,
              onCompositionStart: onImeCompositionStart,
              onCompositionEnd: onImeCompositionEnd,
              onInput: onImeInput,
              onPaste: onImePaste,
              onKeyDown: function (e) { onKey('keyDown', e); },
              onKeyUp: function (e) { onKey('keyUp', e); },
              style: {
                position: 'absolute',
                left: imePos.left + '%',
                top: imePos.top + '%',
                width: '1px',
                height: '20px',
                opacity: 0,
                padding: 0,
                margin: 0,
                border: 0,
                outline: 'none',
                resize: 'none',
                overflow: 'hidden',
                pointerEvents: 'none',
                background: 'transparent',
                color: 'transparent',
                caretColor: 'transparent'
              }
            }),
            h('canvas', {
              ref: canvasRef,
              tabIndex: -1,
              title: pickMode
                ? '选取元素模式：点击元素直接插入输入框，滚轮/方向键切层，再点箭头退出'
                : (st.aiControlled ? 'AI 接管中：画面已锁住，点工具栏「中断控制」后可直接操作' : '自由页：可直接点击、滚轮与键盘输入'),
              onMouseDown: function (e) { onMouse('mousePressed', e); },
              onMouseUp: function (e) { onMouse('mouseReleased', e); },
              onMouseMove: function (e) { onMouse('mouseMoved', e); },
              onMouseLeave: function () { if (pickModeRef.current) setPickRect(null); },
              onWheel: onWheel,
              onKeyDown: function (e) { onKey('keyDown', e); },
              onKeyUp: function (e) { onKey('keyUp', e); },
              onContextMenu: function (e) { e.preventDefault(); },
              style: {
                display: 'block',
                maxWidth: '100%',
                maxHeight: '100%',
                width: (!isExternal && st.viewportMode === 'follow') ? '100%' : 'auto',
                height: (!isExternal && st.viewportMode === 'follow') ? '100%' : 'auto',
                objectFit: 'contain',
                outline: 'none',
                cursor: pickMode ? 'crosshair' : (st.aiControlled ? 'default' : 'pointer'),
                boxShadow: (!isExternal && st.viewportMode === 'follow') ? 'none' : '0 8px 28px rgba(0,0,0,.18)',
                borderRadius: (!isExternal && st.viewportMode === 'follow') ? '0' : '6px'
              }
            }),
            (function () {
              if (!pickMode || !pickRect || pickRect.width <= 0 || pickRect.height <= 0) return null;
              var vw = (pickRect.vw > 0 ? pickRect.vw : ((st.viewport && st.viewport.width) || 1280));
              var vh = (pickRect.vh > 0 ? pickRect.vh : ((st.viewport && st.viewport.height) || 800));
              var x1 = Math.max(0, Math.min(vw, pickRect.left));
              var y1 = Math.max(0, Math.min(vh, pickRect.top));
              var x2 = Math.max(0, Math.min(vw, pickRect.left + pickRect.width));
              var y2 = Math.max(0, Math.min(vh, pickRect.top + pickRect.height));
              if (x2 <= x1 || y2 <= y1) return null;
              return h('div', {
                className: 'dsh-ab-pickbox',
                style: {
                  left: ((x1 / vw) * 100) + '%',
                  top: ((y1 / vh) * 100) + '%',
                  width: (((x2 - x1) / vw) * 100) + '%',
                  height: (((y2 - y1) / vh) * 100) + '%'
                }
              });
            })(),
            cursor.visible && st.aiControlled ? h('div', {
              className: 'dsh-ab-cursor' + ((cursor.x / (st.viewport.width || 1280)) > 0.65 ? ' flip' : ''),
              style: {
                left: (Math.max(0, Math.min(100, (cursor.x / (st.viewport.width || 1280)) * 100))) + '%',
                top: (Math.max(0, Math.min(100, (cursor.y / (st.viewport.height || 800)) * 100))) + '%',
                opacity: cursor.visible ? 1 : 0,
                transform: cursor.mode === 'pointer'
                  ? ((cursor.x / (st.viewport.width || 1280)) > 0.65 ? 'translate(calc(-100% + 4px), -2px)' : 'translate(-4px, -2px)')
                  : undefined
              }
            },
              cursor.mode === 'pointer'
                ? h('span', { className: 'dsh-ab-pointer' },
                    PointerIcon(),
                    cursor.rippleKey > 0 ? h('span', { key: cursor.rippleKey, className: 'dsh-ab-ripple', style: { left: '-10px', top: '-10px' } }) : null
                  )
                : h('span', { className: 'dsh-ab-reticle' },
                    h('i', null), h('i', null), h('i', null), h('i', null),
                    cursor.rippleKey > 0 ? h('span', { key: cursor.rippleKey, className: 'dsh-ab-ripple' }) : null
                  ),
              cursor.label ? h('span', { className: 'dsh-ab-tag' },
                TextShimmer
                  ? h(TextShimmer, { active: true }, cursor.label)
                  : h('span', { className: 'dsh-ab-tag-text' }, cursor.label)
              ) : null
            ) : null
          ),
          (isExternal && !st.available && cursor.visible && st.aiControlled) ? (function () {
            var stageW = (stageRef.current && stageRef.current.clientWidth) || 800;
            var isFlip = cursor.x > stageW * 0.65;
            return h('div', {
              className: 'dsh-ab-cursor' + (isFlip ? ' flip' : ''),
              style: {
                left: Math.round(cursor.x) + 'px',
                top: Math.round(cursor.y) + 'px',
                opacity: cursor.visible ? 1 : 0,
                zIndex: 60,
                transform: cursor.mode === 'pointer'
                  ? (isFlip ? 'translate(calc(-100% + 4px), -2px)' : 'translate(-4px, -2px)')
                  : undefined
              }
            },
              cursor.mode === 'pointer'
                ? h('span', { className: 'dsh-ab-pointer' },
                    PointerIcon(),
                    cursor.rippleKey > 0 ? h('span', { key: cursor.rippleKey, className: 'dsh-ab-ripple', style: { left: '-10px', top: '-10px' } }) : null
                  )
                : h('span', { className: 'dsh-ab-reticle' },
                    h('i', null), h('i', null), h('i', null), h('i', null),
                    cursor.rippleKey > 0 ? h('span', { key: cursor.rippleKey, className: 'dsh-ab-ripple' }) : null
                  ),
              cursor.label ? h('span', { className: 'dsh-ab-tag' },
                TextShimmer
                  ? h(TextShimmer, { active: true }, cursor.label)
                  : h('span', { className: 'dsh-ab-tag-text' }, cursor.label)
              ) : null
            );
          })() : null
        )
      );
    }

    /**
     * 标签页标题区（sidebar.right.pane.tab.title 槽位，key 同为 dsh-ai-browser:page）。
     * 左边是标识、右边是标题（标题才做溢出省略）；仅当该标签页正处于 AI 接管中时，在标题
     * 左侧画一颗 13×13 的内联 SVG 琥珀色四角星芒（fill="#f59e0b"，title="AI 接管中"，不带任何文字）。退回自由页即消失。
     */
    function AiBrowserTabTitle(props) {
      var useInfo = props.useTabInfo;
      var info = typeof useInfo === 'function' ? useInfo() : null;
      var tab = info && info.tab ? info.tab : null;
      var parsed = tab ? parseResourceAddress(tab.contentId) : null;
      var pid = parsed ? parsed.pageId : '';
      var isExternal = pid.indexOf('ext:') === 0;
      var live = useAiPageState(pid);
      // 槽位容器是 display:contents，这里自己成为 flex 容器：顺序固定为「标识 → 标题」。
      // 标识必须在标题左侧，右侧容易被关闭按钮 × 或省略号盖住。
      // 内联 SVG：path 上的 fill 直接写死 #f59e0b，不依赖 currentColor / 主题变量；
      // 父级不设 overflow:hidden / mask，避免把 13px 的标识裁掉（标题文字自己才做省略）。
      var titleText = live.title || (tab && tab.title) || (isExternal ? '真实浏览器' : 'AI 浏览器');
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0, maxWidth: '100%' }
      },
        live.aiControlled ? h('span', {
          title: 'AI 接管中',
          'aria-label': 'AI 接管中',
          style: { display: 'inline-flex', alignItems: 'center', flex: '0 0 auto', overflow: 'visible' }
        }, h('svg', {
          width: 13,
          height: 13,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block', overflow: 'visible', flex: '0 0 auto' }
        },
          h('title', null, 'AI 接管中'),
          h('path', { d: 'M8 1.4l1.85 4.55L14.6 8 9.85 9.85 8 14.6 6.15 9.85 1.4 8l4.75-2.05z', fill: '#f59e0b' })
        )) : null,
        isExternal ? h('span', {
          title: '真实浏览器标签页',
          'aria-label': '真实浏览器标签页',
          style: {
            display: 'inline-block',
            width: '7px',
            height: '7px',
            borderRadius: '50%',
            background: '#10b981',
            flex: '0 0 auto'
          }
        }) : null,
        h('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
        }, titleText)
      );
    }

    function ExternalBrowserTabTitle() {
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0, maxWidth: '100%' }
      },
        h('span', {
          style: {
            display: 'inline-block',
            width: '7px',
            height: '7px',
            borderRadius: '50%',
            background: '#10b981',
            flex: '0 0 auto'
          }
        }),
        h('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
        }, '真实浏览器')
      );
    }

    function makeResourceAddress(sid, pid) {
      return 'dsh-resource://ai-browser/' + encodeURIComponent(String(sid)) + '/' + encodeURIComponent(String(pid));
    }

    function parseResourceAddress(addr) {
      var m = String(addr || '').match(/^dsh-resource:\/\/ai-browser\/([^\/?#]+)\/([^\/?#]+)/);
      if (!m) return null;
      try {
        return { sessionId: decodeURIComponent(m[1]), pageId: decodeURIComponent(m[2]) };
      } catch (e) {
        return null;
      }
    }

    // 原生 TabRecord 不含 sessionId；openTabs 的 { sessionId, tabId, ... } 清单
    // 才是标签所属会话的权威反查来源。onScreen 则是 string | undefined，不能 String(object)。
    function validSessionId(value) {
      var candidate = typeof value === 'string' ? value : (value && typeof value === 'object' ? value.sessionId : '');
      if (typeof candidate !== 'string') return '';
      var sid = candidate.trim();
      return sid && sid !== '__default__' ? sid : '';
    }

    function sessionIdFromRoute(href) {
      try {
        var u = new URL(href || window.location.href);
        var direct = validSessionId(u.searchParams.get('sessionId')) || validSessionId(u.searchParams.get('session'));
        if (direct) return direct;
        var path = u.pathname + (u.hash && u.hash.indexOf('#/') === 0 ? u.hash.slice(1) : '');
        var match = path.match(/\/sessions?\/([^/?#]+)/);
        return match ? validSessionId(decodeURIComponent(match[1])) : '';
      } catch (e) { return ''; }
    }

    function resolveNativeSessionId(parsed, tab, sr, betterSidebar, href) {
      var sid = validSessionId(parsed && parsed.sessionId);
      if (sid) return sid;
      sid = validSessionId(tab && tab.sessionId);
      if (sid) return sid;
      try {
        var screenSid = validSessionId(sr && sr.onScreen && typeof sr.onScreen.getSnapshot === 'function' ? sr.onScreen.getSnapshot() : '');
        var rows = sr && sr.openTabs && typeof sr.openTabs.getSnapshot === 'function' ? sr.openTabs.getSnapshot() : [];
        var inventorySid = '';
        var ambiguousInventory = false;
        for (var i = 0; i < rows.length; i++) {
          if (tab && rows[i] && rows[i].tabId === tab.id) {
            sid = validSessionId(rows[i].sessionId);
            if (!sid) continue;
            // tabId 只在单个会话内唯一，openTabs 却会列出其他已保存会话；
            // 当前 onScreen 用于消除跨会话重名，不能把第一条同 ID 记录当成本页。
            if (screenSid) {
              if (sid === screenSid) return sid;
            } else if (inventorySid && inventorySid !== sid) {
              ambiguousInventory = true;
            } else {
              inventorySid = sid;
            }
          }
        }
        if (screenSid) return screenSid;
        if (inventorySid && !ambiguousInventory) return inventorySid;
      } catch (e) {}
      try {
        sid = validSessionId(sr && sr.onScreen && typeof sr.onScreen.getSnapshot === 'function' ? sr.onScreen.getSnapshot() : '');
        if (sid) return sid;
      } catch (e) {}
      try {
        sid = validSessionId(betterSidebar && typeof betterSidebar.getSnapshot === 'function' ? betterSidebar.getSnapshot() : '');
        if (sid) return sid;
      } catch (e) {}
      return sessionIdFromRoute(href);
    }

    function AiBrowserResourceBody(props) {
      var useInfo = props.useTabInfo;
      if (!useInfo) {
        try {
          var srPkg = require('@deepseek-ai/dsh-client-ui-sidebar-right');
          if (srPkg && srPkg.useTabInfo) useInfo = srPkg.useTabInfo;
        } catch (e) {}
      }
      var info = typeof useInfo === 'function' ? useInfo() : null;
      var tab = info && info.tab ? info.tab : null;
      var parsedAddress = tab ? parseResourceAddress(tab.contentId) : null;
      var parsed = parsedAddress && validSessionId(parsedAddress.sessionId) ? parsedAddress : null;
      var sr = props.ctx && typeof props.ctx.get === 'function' ? props.ctx.get('sidebarRight') : null;
      var betterSidebar = props.ctx && typeof props.ctx.get === 'function' ? props.ctx.get('betterSidebar') : null;
      var sid = resolveNativeSessionId(parsedAddress, tab, sr, betterSidebar);
      var pid = parsedAddress ? parsedAddress.pageId : '';
      var vis = tab ? (tab.visible !== false) : true;
      var sessionProbe = useState(0);
      var retrySessionProbe = sessionProbe[1];

      useEffect(function () {
        if (parsed || sid || !tab) return;
        var refresh = function () { retrySessionProbe(function (n) { return n + 1; }); };
        var unsubscribers = [];
        try { if (sr && sr.openTabs && typeof sr.openTabs.subscribe === 'function') unsubscribers.push(sr.openTabs.subscribe(refresh)); } catch (e) {}
        try { if (sr && sr.onScreen && typeof sr.onScreen.subscribe === 'function') unsubscribers.push(sr.onScreen.subscribe(refresh)); } catch (e) {}
        try {
          var subscribeBetter = betterSidebar && (betterSidebar.subscribeState || betterSidebar.subscribe);
          if (typeof subscribeBetter === 'function') unsubscribers.push(subscribeBetter.call(betterSidebar, refresh));
        } catch (e) {}
        refresh();
        return function () {
          for (var i = 0; i < unsubscribers.length; i++) {
            try { if (typeof unsubscribers[i] === 'function') unsubscribers[i](); } catch (e) {}
          }
        };
      }, [tab && tab.id, !!parsed, !!sid]);

      useEffect(function () {
        if (!tab || !tab.signal || !sid || !pid) return;
        var onAbort = function () {
          if (typeof props.onResourceClosed === 'function') {
            props.onResourceClosed(sid, pid);
          }
        };
        tab.signal.addEventListener('abort', onAbort, { once: true });
        return function () {
          try { tab.signal.removeEventListener('abort', onAbort); } catch (e) {}
        };
      }, [tab && tab.id, sid, pid]);

      function upgradeResource(targetSid, newPid) {
        var address = makeResourceAddress(targetSid, newPid);
        if (tab && tab.actions && typeof tab.actions.openResource === 'function') {
          try {
            tab.actions.openResource(address, { replaceTab: true });
            return;
          } catch (e) {}
        }
        if (sr && typeof sr.openResource === 'function') {
          try {
            sr.openResource(address, { replaceTab: tab ? tab.id : undefined, revealIfOpened: true });
          } catch (e) {}
        }
      }

      // 修复前已经留下的 __default__ 资源也迁回真实会话；普通新标签页仍由
      // AiBrowserTab 收到首个 pageId 后走同一条原位升级路径。
      useEffect(function () {
        if (parsed || !parsedAddress || !sid || !pid) return;
        upgradeResource(sid, pid);
      }, [!!parsed, sid, pid]);

      if (!sid) {
        return h('div', { style: { padding: '18px', opacity: 0.65, fontSize: '12px' } }, '正在关联会话…');
      }

      return h(AiBrowserTab, {
        ctx: props.ctx,
        isPageUnloading: props.isPageUnloading,
        scope: { sessionId: sid },
        tab: { id: (tab && tab.id) || ('res-' + pid), meta: { pageId: pid } },
        pageId: pid,
        isResource: !!parsed,
        onUpgradeToResource: !parsed ? upgradeResource : undefined,
        visible: vis
      });
    }

    // =========================================================================
    // 真实浏览器侧边栏入口（不启动无头 Chromium；支持原生 sidebarRight 与 betterSidebar 多开）
    // =========================================================================

    function flattenExternalTabs(browsers) {
      var list = [];
      var arr = Array.isArray(browsers) ? browsers : [];
      for (var i = 0; i < arr.length; i++) {
        var b = arr[i];
        var tabs = Array.isArray(b && b.tabs) ? b.tabs : [];
        for (var j = 0; j < tabs.length; j++) {
          var t = tabs[j];
          if (!t || !t.pageId) continue;
          list.push({
            instanceId: b.instanceId || '',
            pageId: String(t.pageId),
            title: String(t.title || ''),
            url: String(t.url || ''),
            visibility: String(t.visibility || 'BG_TAB')
          });
        }
      }
      var rank = { VISIBLE: 0, BG_TAB: 1, MINIMIZED: 2, RESTRICTED: 3, CLOSED: 4 };
      list.sort(function (a, b) {
        var ra = rank[a.visibility] != null ? rank[a.visibility] : 9;
        var rb = rank[b.visibility] != null ? rank[b.visibility] : 9;
        if (ra !== rb) return ra - rb;
        return a.pageId.localeCompare(b.pageId);
      });
      return list;
    }

    function ExternalBrowserPickerView(props) {
      var visible = props.visible !== false;
      var openedSet = props.openedPageIds || {};
      var infoState = useState({ loading: true, error: '', dir: '', exists: false, version: '', connectedCount: 0, externalBrowsers: [], tabs: [] });
      var info = infoState[0];
      var setInfo = infoState[1];
      var newUrlState = useState('');
      var newUrl = newUrlState[0];
      var setNewUrl = newUrlState[1];
      var creatingState = useState(false);
      var creating = creatingState[0];
      var setCreating = creatingState[1];
      var copiedState = useState(false);
      var copied = copiedState[0];
      var setCopied = copiedState[1];
      var noteState = useState('');
      var note = noteState[0];
      var setNote = noteState[1];

      function fetchInfo(manual) {
        if (manual) setNote('');
        window.fetch(buildHttpUrl('/ai-browser/extension/info'), { credentials: 'same-origin', cache: 'no-store' })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function (data) {
            setInfo({
              loading: false,
              error: '',
              dir: String((data && data.dir) || ''),
              exists: !!(data && data.exists),
              version: String((data && data.version) || ''),
              connectedCount: Number((data && data.connectedCount) || 0),
              externalBrowsers: Array.isArray(data && data.externalBrowsers) ? data.externalBrowsers : [],
              tabs: flattenExternalTabs(data && data.externalBrowsers)
            });
          })
          .catch(function (err) {
            setInfo(function (prev) {
              return Object.assign({}, prev, { loading: false, error: String((err && err.message) || err) });
            });
          });
      }

      useEffect(function () {
        if (!visible) return;
        fetchInfo(false);
        var id = window.setInterval(function () { fetchInfo(false); }, 2500);
        return function () { window.clearInterval(id); };
      }, [visible]);

      function onCopyDir() {
        copyTextToClipboard(info.dir, function () {
          setCopied(true);
          window.setTimeout(function () { setCopied(false); }, 1500);
        });
      }

      function onRevealDir() {
        setNote('正在打开扩展目录…');
        window.fetch(buildHttpUrl('/ai-browser/extension/reveal'), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'x-dsh-ai-browser-reveal': '1' }
        })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function (body) {
            setNote(body && body.ok ? '已在文件管理器中打开目录' : '打开目录失败');
          })
          .catch(function (err) {
            setNote('打开失败：' + String((err && err.message) || err));
          });
      }

      var connected = info.connectedCount > 0;
      var visLabel = function (v) {
        if (v === 'VISIBLE') return { text: '前台可见', color: '#10b981' };
        if (v === 'MINIMIZED') return { text: '已最小化', color: '#f59e0b' };
        if (v === 'RESTRICTED') return { text: '页面受限（非插件问题）', color: '#f59e0b' };
        return { text: '后台标签页', color: '#94a3b8' };
      };

      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          width: '100%',
          overflow: 'hidden',
          background: 'var(--dsw-alias-bg-layer-0, transparent)',
          color: 'var(--dsw-alias-label-primary, inherit)'
        }
      },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '10px 14px',
            borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.1))',
            flexShrink: 0
          }
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
            h('span', { style: { fontWeight: 600, fontSize: '13px' } }, '真实浏览器'),
            h('span', {
              style: {
                fontSize: '11px',
                padding: '2px 8px',
                borderRadius: '99px',
                background: connected ? 'rgba(16,185,129,.18)' : 'rgba(148,163,184,.16)',
                color: connected ? '#34d399' : 'var(--dsw-alias-label-secondary, #94a3b8)'
              }
            }, info.loading ? '检测中…' : (connected ? ('已连接 · ' + info.tabs.length + ' 个标签页') : '未连接'))
          ),
          h('button', {
            type: 'button',
            className: 'dsh-ab-btn',
            onClick: function () { fetchInfo(true); }
          }, '刷新列表')
        ),

        h('div', {
          style: {
            flex: '1 1 auto',
            overflow: 'auto',
            padding: '14px',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px'
          }
        },
          info.error ? h('div', {
            style: { fontSize: '12px', color: '#ef4444', padding: '8px 10px', borderRadius: '8px', background: 'rgba(239,68,68,.1)' }
          }, '读取扩展状态失败：' + info.error) : null,

          !connected && !info.loading ? h('div', {
            style: {
              margin: 'auto',
              maxWidth: '420px',
              width: '100%',
              padding: '18px',
              borderRadius: '10px',
              border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12))',
              background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03))',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }
          },
            h('div', { style: { fontSize: '14px', fontWeight: 600 } }, '未检测到已开启的 Chrome 中继扩展'),
            h('div', { style: { fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #94a3b8)' } },
              '在 Chrome 加载「DSH AI Browser Relay」后，点击浏览器工具栏扩展图标打开总开关即可自动连接本机 DSH。不用时关闭总开关即可完全静默，无需卸载扩展。'
            ),
            info.dir ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                value: info.dir,
                readOnly: true,
                onFocus: function (e) { e.target.select(); },
                style: {
                  flex: '1 1 auto',
                  minWidth: 0,
                  height: '28px',
                  padding: '0 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
                  background: 'var(--dsw-alias-bg-layer-0, rgba(0,0,0,.15))',
                  color: 'inherit',
                  fontSize: '11px'
                }
              }),
              h('button', { type: 'button', className: 'dsh-ab-btn', onClick: onCopyDir }, copied ? '已复制' : '复制路径'),
              h('button', { type: 'button', className: 'dsh-ab-btn', onClick: onRevealDir }, '打开文件夹')
            ) : null,
            h('ol', {
              style: { margin: '2px 0 0', paddingLeft: '18px', fontSize: '12px', lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary, #94a3b8)' }
            },
              h('li', null, '打开 chrome://extensions 并开启右上角「开发者模式」'),
              h('li', null, '点击「加载已解压的扩展程序」，选择上面的 extension-relay 目录'),
              h('li', null, '点击 Chrome 工具栏扩展图标，打开右上角总开关')
            ),
            note ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #94a3b8)' } }, note) : null
          ) : null,

          connected && info.tabs.length === 0 ? h('div', {
            style: {
              margin: 'auto',
              maxWidth: '400px',
              width: '100%',
              padding: '18px',
              borderRadius: '10px',
              border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12))',
              background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03))',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }
          },
            h('div', { style: { fontSize: '14px', fontWeight: 600 } },
              '已连接：' + ((info.externalBrowsers && info.externalBrowsers.length)
                ? info.externalBrowsers.map(function (b) { return b.browserName || b.instanceId || 'Browser'; }).join('、')
                : '真实浏览器')
            ),
            h('div', { style: { fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #94a3b8)' } },
              '当前暂无普通网页标签页（内置新标签页无法调试附着）。可以直接输入网址在该浏览器新开标签页：'
            ),
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
              h('input', {
                value: newUrl,
                placeholder: '输入网址，例如 https://example.com',
                onChange: function (e) { setNewUrl(e.target.value); },
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && newUrl.trim() && !creating) {
                    e.preventDefault();
                    var inst = (info.externalBrowsers && info.externalBrowsers[0] && info.externalBrowsers[0].instanceId) || '';
                    setCreating(true);
                    setNote('');
                    window.fetch(buildHttpUrl('/ai-browser/extension/create-tab'), {
                      method: 'POST',
                      credentials: 'same-origin',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ instanceId: inst, url: newUrl.trim(), active: true })
                    })
                      .then(function (r) { return r.json(); })
                      .then(function (body) {
                        setCreating(false);
                        if (body && body.ok && body.pageId) {
                          setNewUrl('');
                          if (typeof props.onSelectTab === 'function') props.onSelectTab(body.pageId);
                        } else {
                          setNote('打开失败：' + String((body && body.error) || '未知错误'));
                        }
                      })
                      .catch(function (err) {
                        setCreating(false);
                        setNote('打开失败：' + String((err && err.message) || err));
                      });
                  }
                },
                style: {
                  flex: '1 1 auto',
                  minWidth: 0,
                  height: '30px',
                  padding: '0 8px',
                  borderRadius: '6px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
                  background: 'var(--dsw-alias-bg-layer-0, rgba(0,0,0,.15))',
                  color: 'inherit',
                  fontSize: '12px'
                }
              }),
              h('button', {
                type: 'button',
                className: 'dsh-ab-btn dsh-ab-fcbar-primary',
                disabled: creating || !newUrl.trim(),
                onClick: function () {
                  var u = newUrl.trim();
                  if (!u || creating) return;
                  var inst = (info.externalBrowsers && info.externalBrowsers[0] && info.externalBrowsers[0].instanceId) || '';
                  setCreating(true);
                  setNote('');
                  window.fetch(buildHttpUrl('/ai-browser/extension/create-tab'), {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ instanceId: inst, url: u, active: true })
                  })
                    .then(function (r) { return r.json(); })
                    .then(function (body) {
                      setCreating(false);
                      if (body && body.ok && body.pageId) {
                        setNewUrl('');
                        if (typeof props.onSelectTab === 'function') props.onSelectTab(body.pageId);
                      } else {
                        setNote('打开失败：' + String((body && body.error) || '未知错误'));
                      }
                    })
                    .catch(function (err) {
                      setCreating(false);
                      setNote('打开失败：' + String((err && err.message) || err));
                    });
                }
              }, creating ? '打开中…' : '打开')
            ),
            note ? h('div', { style: { fontSize: '11px', color: '#ef4444' } }, note) : null
          ) : null,

          connected && info.tabs.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #94a3b8)', marginBottom: '2px' } },
              '点击下方任意真实 Chrome 标签页在当前侧边栏打开；如需同时看多个页面，再次点击侧边栏「+ → 真实浏览器」即可多开。'
            ),
            info.tabs.map(function (et) {
              var vl = visLabel(et.visibility);
              var alreadyOpen = !!openedSet[et.pageId];
              return h('button', {
                key: et.pageId,
                type: 'button',
                onClick: function () {
                  if (typeof props.onSelectTab === 'function') props.onSelectTab(et.pageId);
                },
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12))',
                  background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03))',
                  color: 'inherit',
                  cursor: 'pointer',
                  font: 'inherit'
                }
              },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%' } },
                  h('span', {
                    style: { fontSize: '13px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
                  }, et.title || et.url || et.pageId),
                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
                    alreadyOpen ? h('span', {
                      style: { fontSize: '10px', padding: '1px 6px', borderRadius: '99px', background: 'rgba(59,130,246,.18)', color: '#60a5fa' }
                    }, '已在侧栏') : null,
                    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: vl.color } },
                      h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: vl.color } }),
                      vl.text
                    )
                  )
                ),
                h('div', {
                  style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #94a3b8)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }
                }, et.url || et.pageId)
              );
            })
          ) : null
        )
      );
    }

    function ExternalBrowserPickerBody(props) {
      ensureStyles();
      var useInfo = props.useTabInfo;
      if (!useInfo) {
        try {
          var srPkg = require('@deepseek-ai/dsh-client-ui-sidebar-right');
          if (srPkg && srPkg.useTabInfo) useInfo = srPkg.useTabInfo;
        } catch (e) {}
      }
      var info = typeof useInfo === 'function' ? useInfo() : null;
      var tab = info && info.tab ? info.tab : null;
      var sr = props.ctx && typeof props.ctx.get === 'function' ? props.ctx.get('sidebarRight') : null;
      var betterSidebar = props.ctx && typeof props.ctx.get === 'function' ? props.ctx.get('betterSidebar') : null;
      var sid = resolveNativeSessionId(null, tab, sr, betterSidebar);
      var vis = tab ? (tab.visible !== false) : true;

      var openedMap = {};
      try {
        var rows = sr && sr.openTabs && typeof sr.openTabs.getSnapshot === 'function' ? sr.openTabs.getSnapshot() : [];
        for (var i = 0; i < rows.length; i++) {
          var r = rows[i];
          if (!r || (sid && r.sessionId !== sid)) continue;
          var parsed = parseResourceAddress(r.contentId);
          if (parsed && parsed.pageId && parsed.pageId.indexOf('ext:') === 0) {
            openedMap[parsed.pageId] = r.tabId;
          }
        }
      } catch (e) {}

      function handleSelect(extPageId) {
        var targetSid = sid || resolveNativeSessionId(null, tab, sr, betterSidebar) || '__default__';
        var addr = makeResourceAddress(targetSid, extPageId);
        // 若该真实标签页已经在当前会话的侧边栏里打开，直接切过去并关掉当前选择器标签页
        if (openedMap[extPageId] && sr && typeof sr.openResource === 'function') {
          try {
            sr.openResource(addr, { revealIfOpened: true });
            if (tab && tab.id && typeof sr.close === 'function') sr.close(tab.id);
            return;
          } catch (e) {}
        }
        if (tab && tab.actions && typeof tab.actions.openResource === 'function') {
          try {
            tab.actions.openResource(addr, { replaceTab: true });
            return;
          } catch (e) {}
        }
        if (sr && typeof sr.openResource === 'function') {
          try {
            sr.openResource(addr, { replaceTab: tab ? tab.id : undefined, revealIfOpened: true });
          } catch (e) {}
        }
      }

      return h(ExternalBrowserPickerView, {
        visible: vis,
        openedPageIds: openedMap,
        onSelectTab: handleSelect
      });
    }

    function ExternalBrowserBetterTab(props) {
      ensureStyles();
      var initPid = (props.tab && props.tab.meta && props.tab.meta.pageId) ? String(props.tab.meta.pageId) : '';
      var selState = useState(initPid);
      var selectedPid = selState[0];
      var setSelectedPid = selState[1];

      if (selectedPid) {
        var mergedTab = Object.assign({}, props.tab || {}, {
          meta: Object.assign({}, (props.tab && props.tab.meta) || {}, { pageId: selectedPid })
        });
        return h(AiBrowserTab, Object.assign({}, props, {
          tab: mergedTab,
          pageId: selectedPid,
          isResource: false
        }));
      }

      return h(ExternalBrowserPickerView, {
        visible: props.visible !== false,
        openedPageIds: {},
        onSelectTab: function (extPageId) {
          if (props.tab) {
            if (!props.tab.meta) props.tab.meta = {};
            props.tab.meta.pageId = extPageId;
          }
          setSelectedPid(extPageId);
        }
      });
    }

    // =========================================================================
    // 插件详情页扩展安装与状态卡片（Settings -> Plugins -> dsh-ai-browser）
    // =========================================================================

    var EXT_SETTINGS_ENTRY = { name: 'plugins.detail.section', id: 'ai-browser-extension', order: 100 };
    var EXT_SETTINGS_CSS = [
      '.dshab-ext{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}',
      '.dshab-ext-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.dshab-ext-title{margin:0;font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.dshab-ext-pill{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:99px;background:var(--dsw-alias-interactive-bg);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}',
      '.dshab-ext-pill-on{background:rgba(16,185,129,.16);color:#10b981}',
      '.dshab-ext-line{margin:0;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.dshab-ext-ver{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}',
      '.dshab-ext-row{display:flex;align-items:center;gap:8px}',
      '.dshab-ext-path{flex:1 1 auto;min-width:0;height:28px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12)}',
      '.dshab-ext-btn{flex:none;height:28px;padding:0 12px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12)}',
      '.dshab-ext-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshab-ext-steps{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.dshab-ext-hint{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);line-height:1.6}',
      '.dshab-ext-note{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary)}',
      '.dshab-ext-bad{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-state-error-primary,#ef4444)}'
    ].join('');

    function extensionSubjectMatch(subject) {
      return subject !== null && typeof subject === 'object'
        && subject.kind === 'bundle'
        && subject.pkg !== null && typeof subject.pkg === 'object'
        && subject.pkg.name === 'dsh-ai-browser';
    }

    function ExtensionSettingsCard(props) {
      var matched = extensionSubjectMatch(props && props.subject);
      var infoState = useState({ phase: 'loading', dir: '', exists: false, version: '', connectedCount: 0, tabCount: 0, error: '' });
      var info = infoState[0];
      var setInfo = infoState[1];
      var copiedState = useState(false);
      var copied = copiedState[0];
      var setCopied = copiedState[1];
      var noteState = useState('');
      var note = noteState[0];
      var setNote = noteState[1];

      function refreshInfo() {
        window.fetch(buildHttpUrl('/ai-browser/extension/info'), { credentials: 'same-origin', cache: 'no-store' })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function (data) {
            setInfo({
              phase: 'ready',
              dir: String((data && data.dir) || ''),
              exists: !!(data && data.exists),
              version: String((data && data.version) || ''),
              connectedCount: Number((data && data.connectedCount) || 0),
              tabCount: Number((data && data.tabCount) || 0),
              error: ''
            });
          })
          .catch(function (err) {
            setInfo(function (prev) {
              return Object.assign({}, prev, { phase: 'error', error: String((err && err.message) || err) });
            });
          });
      }

      useEffect(function () {
        if (!matched) return;
        refreshInfo();
        var timer = window.setInterval(refreshInfo, 5000);
        return function () { window.clearInterval(timer); };
      }, [matched]);

      if (!matched) return null;

      function copyDir() {
        copyTextToClipboard(info.dir, function () {
          setCopied(true);
          window.setTimeout(function () { setCopied(false); }, 1600);
        });
      }

      function revealDir() {
        setNote('正在打开文件夹…');
        window.fetch(buildHttpUrl('/ai-browser/extension/reveal'), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'x-dsh-ai-browser-reveal': '1' }
        })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function (body) {
            setNote(body && body.ok ? ('已打开：' + String(body.dir || '')) : '打开失败');
          })
          .catch(function (err) {
            setNote('打开失败：' + String((err && err.message) || err));
          });
      }

      var connected = info.connectedCount > 0;
      var pathValue = info.dir ? info.dir : (info.phase === 'error' ? '（读取失败）' : '读取中…');

      return h('div', { className: 'dshab-ext', 'data-dsh-ai-browser-extension': 'relay' },
        h('div', { className: 'dshab-ext-head' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('div', { className: 'dshab-ext-title' }, '真实浏览器中继扩展（DSH AI Browser Relay）'),
            h('span', { className: 'dshab-ext-pill' + (connected ? ' dshab-ext-pill-on' : '') },
              info.phase === 'loading' ? '检测中…' : (connected ? ('已连接 · ' + info.tabCount + ' 个标签页') : '未连接')
            )
          ),
          h('button', { type: 'button', className: 'dshab-ext-btn', onClick: refreshInfo }, '刷新状态')
        ),
        h('p', { className: 'dshab-ext-line' },
          '把本机真实 Chrome 标签页安全中继到 DSH 侧边栏（支持「+ → 真实浏览器」多开预览与 AI 按需接管）。扩展默认关闭且按需附着，无常驻调试黄条；不用时在 Chrome 工具栏关闭总开关即可完全静默，无需卸载。'
        ),
        h('div', { className: 'dshab-ext-ver' },
          info.version ? ('扩展版本 ' + info.version + ' · 仅本地环回 127.0.0.1 通信') : '仅本地环回 127.0.0.1 通信'
        ),
        h('div', { className: 'dshab-ext-row' },
          h('input', {
            className: 'dshab-ext-path',
            value: pathValue,
            readOnly: true,
            'aria-label': 'DSH AI Browser Relay 扩展安装目录',
            onFocus: function (e) { e.target.select(); }
          }),
          h('button', { type: 'button', className: 'dshab-ext-btn', onClick: copyDir }, copied ? '已复制' : '复制路径'),
          h('button', { type: 'button', className: 'dshab-ext-btn', onClick: revealDir }, '打开文件夹')
        ),
        h('ol', { className: 'dshab-ext-steps' },
          h('li', null, '打开 chrome://extensions'),
          h('li', null, '打开右上角的「开发者模式」'),
          h('li', null, '点「加载已解压的扩展程序」，选择上面这个目录；随后点 Chrome 工具栏图标打开总开关即可自动连接')
        ),
        h('div', { className: 'dshab-ext-hint' },
          '插件换目录（重装、换实例）后，需要回到 chrome://extensions 点一次刷新或重新加载，否则浏览器里跑的仍是旧目录那份。'
        ),
        info.phase === 'ready' && !info.exists && info.dir ? h('div', { className: 'dshab-ext-bad' }, '目录不存在：' + info.dir) : null,
        info.error ? h('div', { className: 'dshab-ext-bad' }, '读取失败：' + info.error) : null,
        note ? h('div', { className: /失败/.test(note) ? 'dshab-ext-bad' : 'dshab-ext-note' }, note) : null
      );
    }

    function attachExtensionSettings(ctx) {
      var attached = false;
      function mount(subCtx) {
        if (attached) return;
        var slots = subCtx && typeof subCtx.get === 'function' ? subCtx.get('slots', false) : undefined;
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
        attached = true;
        subCtx.effect(function () {
          if (typeof document === 'undefined' || !document.head) return function () {};
          var style = document.createElement('style');
          style.setAttribute('data-plugin-css', 'dsh-ai-browser-extension');
          style.textContent = EXT_SETTINGS_CSS;
          document.head.appendChild(style);
          return function () {
            if (style.parentNode) style.parentNode.removeChild(style);
          };
        }, 'dsh-ai-browser: extension settings styles');
        subCtx.effect(function () {
          return slots.inject(EXT_SETTINGS_ENTRY.name, function () {
            return slots.register(EXT_SETTINGS_ENTRY, ExtensionSettingsCard);
          });
        }, 'dsh-ai-browser: extension detail section');
      }
      mount(ctx);
      if (!attached && ctx && typeof ctx.inject === 'function') {
        ctx.inject(['slots'], function (subCtx) { mount(subCtx); });
      }
    }

    return {
      name: 'dsh-ai-browser',
      inject: ['sidebarRightTabs', 'sidebarRight', 'slots'],
      apply: function (ctx) {
        var ctrlWsRef = { ws: null };
        var srRef = { sr: null };
        var resourceTypeReady = false;
        var bsRef = { svc: null };
        var flushRef = { fn: null };
        var activeSidRef = { fn: null };
        var bindSrRef = { fn: null };
        attachExtensionSettings(ctx);
        pickCtxRef.ctx = ctx;
        // Headless seat on conversation.input.overlay: caches per-session inputActions
        // (captureInsertion) so pick_result inserts native element chips without touching DOM text.
        function AiBrowserPickSeat(seatProps) {
          var sid = seatProps && seatProps.sessionId ? String(seatProps.sessionId) : '';
          var actions = seatProps && seatProps.inputActions ? seatProps.inputActions : null;
          useEffect(function () {
            if (!sid) return;
            pickSeatMap[sid] = { sessionId: sid, actions: actions };
            return function () {
              if (pickSeatMap[sid] && pickSeatMap[sid].actions === actions) {
                delete pickSeatMap[sid];
              }
            };
          }, [sid, actions]);
          if (sid) {
            pickSeatMap[sid] = { sessionId: sid, actions: actions };
          }
          return null;
        }
        var pickSeatRegistered = false;
        function mountPickSeat(subCtx) {
          if (pickSeatRegistered) return;
          var slotsSvc = subCtx && typeof subCtx.get === 'function' ? subCtx.get('slots') : (subCtx && subCtx.slots);
          if (!slotsSvc || typeof slotsSvc.inject !== 'function' || typeof slotsSvc.register !== 'function') return;
          pickSeatRegistered = true;
          subCtx.effect(function () {
            return slotsSvc.inject('conversation.input.overlay', function () {
              return slotsSvc.register({
                name: 'conversation.input.overlay',
                id: 'dsh-ai-browser-picker',
                order: 7
              }, AiBrowserPickSeat);
            });
          }, 'dsh-ai-browser: pick overlay seat');
        }
        mountPickSeat(ctx);
        if (!pickSeatRegistered && ctx && typeof ctx.inject === 'function') {
          ctx.inject(['slots'], function (subCtx) { mountPickSeat(subCtx); });
        }
        // 2026-12-16: 整页刷新 / 跳转离开 DSH 页面时，浏览器会卸载页面里已打开的侧栏标签页，
        // 卸载走的也是 onClose；那不该被当成「用户点了 ×」，否则每次刷新都会销毁接管页并
        // 给 AI 注入一条「标签页已被用户关闭」。pagehide / beforeunload 先立标记，
        // sendSidebarClosed 看到标记就什么都不发；pageshow（含 bfcache 恢复）把标记复位。
        var isPageUnloading = false;
        var markPageUnloading = function () { isPageUnloading = true; };
        var clearPageUnloading = function () { isPageUnloading = false; };
        ctx.effect(function () {
          window.addEventListener('pagehide', markPageUnloading);
          window.addEventListener('beforeunload', markPageUnloading);
          window.addEventListener('pageshow', clearPageUnloading);
          return function () {
            window.removeEventListener('pagehide', markPageUnloading);
            window.removeEventListener('beforeunload', markPageUnloading);
            window.removeEventListener('pageshow', clearPageUnloading);
            isPageUnloading = false;
          };
        }, 'dsh-ai-browser: page unload guard');

        function sendSidebarClosed(sid, pid) {
          if (isPageUnloading) return;
          if (sid && ctrlWsRef.ws && ctrlWsRef.ws.readyState === 1) {
            try { ctrlWsRef.ws.send(JSON.stringify({ type: 'sidebar-closed', sessionId: sid, pageId: pid || '' })); } catch (e) {}
          }
        }

        function registerNativeResource(subCtx) {
          if (resourceTypeReady) return;
          var tabs = typeof subCtx.get === 'function' ? subCtx.get('sidebarRightTabs') : subCtx.sidebarRightTabs;
          var sr = typeof subCtx.get === 'function' ? subCtx.get('sidebarRight') : subCtx.sidebarRight;
          var slotsSvc = typeof subCtx.get === 'function' ? subCtx.get('slots') : subCtx.slots;
          if (sr) srRef.sr = sr;
          if (!tabs || typeof tabs.register !== 'function' || !slotsSvc) return;
          var nativeId = 'dsh-ai-browser:page';
          var externalNativeId = 'dsh-ai-browser:external';
          subCtx.effect(function () {
            return tabs.register({
              id: nativeId,
              kind: 'ai-browser-page',
              keepMounted: true,
              patterns: ['dsh-resource://ai-browser/**'],
              canOpen: function (address) {
                return String(address || '').indexOf('dsh-resource://ai-browser/') === 0;
              },
              priority: 'extension',
              title: function (address) {
                var p = parseResourceAddress(address);
                if (p && p.pageId && p.pageId.indexOf('ext:') === 0) return '真实浏览器';
                return p && p.pageId ? ('AI 浏览器 · ' + p.pageId) : 'AI 浏览器';
              },
              guide: [{
                id: 'open',
                order: 45,
                title: function () { return 'AI 浏览器'; },
                description: function () { return '实时交互浏览器，支持 AI 操控与人工接管'; },
                icon: BrowserIcon
              }]
            });
          }, 'dsh-ai-browser: register native resource tab');

          subCtx.effect(function () {
            return tabs.register({
              id: externalNativeId,
              kind: 'ai-browser-external',
              keepMounted: false,
              patterns: ['dsh-resource://ai-browser-external/**'],
              canOpen: function (address) {
                return String(address || '').indexOf('dsh-resource://ai-browser-external/') === 0;
              },
              priority: 'extension',
              title: function () { return '真实浏览器'; },
              guide: [{
                id: 'open-external',
                order: 46,
                title: function () { return '真实浏览器'; },
                description: function () { return '选择已连接的真实 Chrome 标签页在侧边栏实时预览（可多开）'; },
                icon: RealBrowserIcon
              }]
            });
          }, 'dsh-ai-browser: register native external browser tab');

          if (typeof slotsSvc.inject === 'function' && typeof slotsSvc.register === 'function') {
            subCtx.effect(function () {
              return slotsSvc.inject('sidebar.right.pane.tab', function () {
                return slotsSvc.register({
                  name: 'sidebar.right.pane.tab',
                  key: nativeId,
                  inject: function () {
                  return {
                    ctx: subCtx,
                    onResourceClosed: sendSidebarClosed,
                    isPageUnloading: function () { return isPageUnloading; }
                  };
                  }
                }, AiBrowserResourceBody);
              });
            }, 'dsh-ai-browser: register native resource tab body');
            subCtx.effect(function () {
              return slotsSvc.inject('sidebar.right.pane.tab', function () {
                return slotsSvc.register({
                  name: 'sidebar.right.pane.tab',
                  key: externalNativeId,
                  inject: function () {
                    return { ctx: subCtx };
                  }
                }, ExternalBrowserPickerBody);
              });
            }, 'dsh-ai-browser: register native external browser tab body');
            // 标签页标题区：网页标题 + AI 接管中标识（只有接管中的标签页才有那颗琥珀色 SVG）。
            subCtx.effect(function () {
              return slotsSvc.inject('sidebar.right.pane.tab.title', function () {
                return slotsSvc.register({
                  name: 'sidebar.right.pane.tab.title',
                  key: nativeId
                }, AiBrowserTabTitle);
              });
            }, 'dsh-ai-browser: register native resource tab title');
            subCtx.effect(function () {
              return slotsSvc.inject('sidebar.right.pane.tab.title', function () {
                return slotsSvc.register({
                  name: 'sidebar.right.pane.tab.title',
                  key: externalNativeId
                }, ExternalBrowserTabTitle);
              });
            }, 'dsh-ai-browser: register native external browser tab title');
            resourceTypeReady = true;
            if (srRef.sr && typeof bindSrRef.fn === 'function') {
              bindSrRef.fn(srRef.sr);
            }
            if (typeof flushRef.fn === 'function') {
              var readySid = typeof activeSidRef.fn === 'function' ? activeSidRef.fn() : '';
              if (readySid) flushRef.fn(readySid);
            }
          }
        }

        registerNativeResource(ctx);
        if (!resourceTypeReady && typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRightTabs', 'sidebarRight', 'slots'], function (subCtx) {
            registerNativeResource(subCtx);
            if (srRef.sr && typeof bindSrRef.fn === 'function') {
              bindSrRef.fn(srRef.sr);
            }
            if (typeof flushRef.fn === 'function') {
              var injSid = typeof activeSidRef.fn === 'function' ? activeSidRef.fn() : '';
              if (injSid) flushRef.fn(injSid);
            }
          });
        }

        function upgradeToResource(sid, pid) {
          try {
            var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
            if (!resourceTypeReady || !sr || typeof sr.openResource !== 'function') return;
            var rows = sr.openTabs && typeof sr.openTabs.getSnapshot === 'function' ? sr.openTabs.getSnapshot() : [];
            for (var i = 0; i < rows.length; i++) {
              var r = rows[i];
              if (r.sessionId === sid && (r.kind === 'ai-browser' || r.contentId === 'dsh-page://ai-browser')) {
                if (typeof sr.close === 'function') sr.close(r.tabId);
              }
            }
            sr.openResource(makeResourceAddress(sid, pid), { revealIfOpened: true });
          } catch (e) {}
        }

        // Global control socket: runs independently of betterSidebar via native sidebarRight (with betterSidebar fallback)
        ctx.effect(function () {
          var disposed = false;
          var ws = null;
          var timer = 0;
          var pingTimer = 0;
          var pongTimer = 0;
          var expandPollTimer = 0;
          var retryMs = 1000;
          var pendingActions = [];
          var boundSr = null;
          var unsubMounted = null;
          var unsubOpenTabs = null;
          var trackedSid = '';
          var trackedExpanded = null;
          var autoOpenGraceUntil = 0;

          function currentActiveSessionId() {
            var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
            if (sr && sr.mounted && typeof sr.mounted.getSnapshot === 'function') {
              var mSid = sr.mounted.getSnapshot();
              if (mSid) return String(mSid);
            }
            if (sr && sr.onScreen && typeof sr.onScreen.getSnapshot === 'function') {
              var onScr = sr.onScreen.getSnapshot();
              if (onScr) return String(onScr);
            }
            var svc = bsRef.svc || (typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null);
            var snap = svc && typeof svc.getSnapshot === 'function' ? svc.getSnapshot() : null;
            return snap && snap.sessionId ? String(snap.sessionId) : '';
          }
          activeSidRef.fn = currentActiveSessionId;

          function findResourceTab(sid, pid) {
            try {
              var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
              var addr = makeResourceAddress(sid, pid);
              var rows = sr && sr.openTabs && typeof sr.openTabs.getSnapshot === 'function' ? sr.openTabs.getSnapshot() : [];
              for (var i = 0; i < rows.length; i++) {
                var row = rows[i];
                if (row.sessionId === sid && row.contentId === addr) {
                  return { sr: sr, tabId: row.tabId };
                }
              }
            } catch (e) {}
            return null;
          }

          function hasNonBrowserOpenTabInSession(sid) {
            try {
              var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
              var rows = sr && sr.openTabs && typeof sr.openTabs.getSnapshot === 'function' ? sr.openTabs.getSnapshot() : [];
              for (var i = 0; i < rows.length; i++) {
                var row = rows[i];
                if (!row || String(row.sessionId || '') !== String(sid)) continue;
                var parsed = parseResourceAddress(row.contentId);
                if (!parsed || !parsed.pageId) return true;
              }
            } catch (e) {}
            return false;
          }

          function runAction(act, attempt) {
            if (disposed) return;
            var curSid = currentActiveSessionId();
            if (curSid && curSid !== act.sessionId) return;
            setTimeout(function () {
              if (disposed) return;
              var cur2 = currentActiveSessionId();
              if (cur2 && cur2 !== act.sessionId) return;
              try {
                var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
                var addr = makeResourceAddress(act.sessionId, act.pageId);
                if (act.type === 'auto-open' || act.type === 'focus-tab') {
                  if (act.replay) {
                    if (act.type === 'focus-tab') {
                      pendingActions = pendingActions.filter(function (x) { return x !== act; });
                      return;
                    }
                    // Replay must never steal focus from an existing tab (e.g. a document tab).
                    if (findResourceTab(act.sessionId, act.pageId)) {
                      pendingActions = pendingActions.filter(function (x) { return x !== act; });
                      return;
                    }
                    // Native sidebarRight.openResource has no non-focusing option (revealIfOpened:false permits duplicates).
                    // If this session already has any non-browser tab open, skip silent open rather than stealing focus.
                    if (hasNonBrowserOpenTabInSession(act.sessionId)) {
                      pendingActions = pendingActions.filter(function (x) { return x !== act; });
                      return;
                    }
                  }
                  if (resourceTypeReady && sr && (typeof sr.openResource === 'function' || typeof sr.openResourceIn === 'function')) {
                    if (cur2 === act.sessionId && typeof sr.openResource === 'function') {
                      sr.openResource(addr, { revealIfOpened: true });
                    } else if (typeof sr.openResourceIn === 'function') {
                      sr.openResourceIn(act.sessionId, addr, { revealIfOpened: true });
                    } else {
                      sr.openResource(addr, { revealIfOpened: true });
                    }
                    if (!findResourceTab(act.sessionId, act.pageId)) {
                      throw new Error('sidebar store not adopted yet');
                    }
                    if (act.type === 'auto-open' && String(act.sessionId) === trackedSid) trackedExpanded = true;
                  } else {
                    var svc = bsRef.svc || (typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null);
                    if (svc && typeof svc.openTab === 'function') {
                      svc.openTab({ type: 'ai-browser', title: 'AI 浏览器', reveal: !act.replay, meta: { pageId: act.pageId } }, { sessionId: act.sessionId });
                    } else {
                      throw new Error('sidebar not ready');
                    }
                  }
                } else if (act.type === 'close-tab') {
                  var existing = findResourceTab(act.sessionId, act.pageId);
                  if (existing && existing.sr && typeof existing.sr.close === 'function') {
                    existing.sr.close(existing.tabId);
                  }
                }
                pendingActions = pendingActions.filter(function (x) { return x !== act; });
              } catch (e) {
                if ((attempt || 0) < 16) {
                  setTimeout(function () { runAction(act, (attempt || 0) + 1); }, 300);
                }
              }
            }, 150);
          }

          function flushForSession(sid) {
            for (var i = 0; i < pendingActions.length; i++) {
              if (pendingActions[i].sessionId === sid) {
                runAction(pendingActions[i], 0);
              }
            }
          }
          flushRef.fn = flushForSession;

          function isSidebarExpandedNow() {
            var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
            if (!sr || typeof sr.isExpanded !== 'function') return false;
            try { return !!sr.isExpanded(); } catch (e) { return false; }
          }

          function sendControlSession(sid) {
            if (!sid || !ws || ws.readyState !== 1) return;
            try { ws.send(JSON.stringify({ type: 'control-session', sessionId: String(sid), expanded: isSidebarExpandedNow() })); } catch (e) {}
          }

          function sendSidebarVisibility(sid, open) {
            if (!sid || !ws || ws.readyState !== 1) return;
            try { ws.send(JSON.stringify({ type: 'sidebar-visibility', sessionId: String(sid), open: !!open })); } catch (e) {}
          }

          function checkSidebarExpandedTransition() {
            if (disposed) return;
            var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
            var curSid = currentActiveSessionId();
            if (!sr || typeof sr.isExpanded !== 'function' || !curSid) return;
            var exp = false;
            try { exp = !!sr.isExpanded(); } catch (e) { return; }
            if (curSid !== trackedSid) {
              trackedSid = curSid;
              trackedExpanded = exp;
              return;
            }
            if (trackedExpanded === null) {
              trackedExpanded = exp;
              return;
            }
            if (exp !== trackedExpanded) {
              if (!exp && Date.now() < autoOpenGraceUntil) return;
              trackedExpanded = exp;
              sendSidebarVisibility(curSid, exp);
            }
          }

          function bindSidebarRight(sr) {
            if (!sr || sr === boundSr) return;
            if (typeof unsubMounted === 'function') { try { unsubMounted(); } catch (e) {} unsubMounted = null; }
            if (typeof unsubOpenTabs === 'function') { try { unsubOpenTabs(); } catch (e) {} unsubOpenTabs = null; }
            boundSr = sr;
            var onMountedChange = function () {
              var curSid = currentActiveSessionId();
              if (curSid) {
                trackedSid = curSid;
                try { trackedExpanded = typeof sr.isExpanded === 'function' ? !!sr.isExpanded() : null; } catch (e) { trackedExpanded = null; }
                sendControlSession(curSid);
                flushForSession(curSid);
              }
            };
            var mountedSig = (sr.mounted && typeof sr.mounted.subscribe === 'function')
              ? sr.mounted
              : (sr.onScreen && typeof sr.onScreen.subscribe === 'function' ? sr.onScreen : null);
            if (mountedSig) {
              unsubMounted = mountedSig.subscribe(onMountedChange);
            }
            if (sr.openTabs && typeof sr.openTabs.subscribe === 'function') {
              unsubOpenTabs = sr.openTabs.subscribe(function () {
                checkSidebarExpandedTransition();
              });
            }
            onMountedChange();
          }
          bindSrRef.fn = bindSidebarRight;

          var sr0 = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
          if (sr0) bindSidebarRight(sr0);

          function clearHeartbeat() {
            if (pingTimer) { clearInterval(pingTimer); pingTimer = 0; }
            if (pongTimer) { clearTimeout(pongTimer); pongTimer = 0; }
          }

          function sendPing(timeoutMs) {
            if (disposed || !ws || ws.readyState !== 1) return;
            if (pongTimer) return;
            try { ws.send(JSON.stringify({ type: 'ping', ts: Date.now() })); } catch (e) {
              try { ws.close(); } catch (e2) {}
              return;
            }
            pongTimer = setTimeout(function () {
              pongTimer = 0;
              if (ws && ws.readyState === 1) {
                try { ws.close(); } catch (e) {}
              }
            }, timeoutMs || 6000);
          }

          function ensureCtrlAliveAndSync() {
            if (disposed) return;
            if (!ws || ws.readyState === 2 || ws.readyState === 3) {
              clearTimeout(timer);
              retryMs = 1000;
              connectCtrl();
              return;
            }
            if (ws.readyState === 1) {
              sendPing(5000);
              var curSid = currentActiveSessionId();
              if (curSid) {
                sendControlSession(curSid);
                flushForSession(curSid);
              }
            }
          }

          var onVisChange = function () {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
              ensureCtrlAliveAndSync();
            }
          };
          var onOnline = function () {
            ensureCtrlAliveAndSync();
          };
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisChange);
          if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
          expandPollTimer = setInterval(function () {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            checkSidebarExpandedTransition();
          }, 1200);

          function connectCtrl() {
            if (disposed) return;
            clearHeartbeat();
            ws = new WebSocket(buildWsUrl({ role: 'control' }));
            ctrlWsRef.ws = ws;
            ws.onopen = function () {
              retryMs = 1000;
              var curSid = currentActiveSessionId();
              if (curSid) {
                sendControlSession(curSid);
                flushForSession(curSid);
              }
              clearHeartbeat();
              pingTimer = setInterval(function () { sendPing(6000); }, 20000);
            };
            ws.onmessage = function (ev) {
              var msg;
              try { msg = JSON.parse(ev.data); } catch (e) { return; }
              if (!msg) return;
              if (msg.type === 'pong') {
                if (pongTimer) { clearTimeout(pongTimer); pongTimer = 0; }
                return;
              }
              if (!msg.sessionId) return;
              if (msg.type === 'sync-tabs') {
                try {
                  var srSync = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
                  var validSet = {};
                  var ids = Array.isArray(msg.pageIds) ? msg.pageIds : [];
                  for (var vi = 0; vi < ids.length; vi++) validSet[String(ids[vi])] = true;
                  var rows = srSync && srSync.openTabs && typeof srSync.openTabs.getSnapshot === 'function'
                    ? srSync.openTabs.getSnapshot()
                    : [];
                  for (var ri = 0; ri < rows.length; ri++) {
                    var row = rows[ri];
                    if (!row || String(row.sessionId || '') !== String(msg.sessionId)) continue;
                    var parsedRow = parseResourceAddress(row.contentId);
                    if (!parsedRow || !parsedRow.pageId || parsedRow.pageId === 'guide' || parsedRow.pageId === 'external') continue;
                    if (!validSet[parsedRow.pageId]) {
                      if (typeof srSync.closeIn === 'function') srSync.closeIn(msg.sessionId, row.tabId);
                      else if (typeof srSync.close === 'function') srSync.close(row.tabId);
                    }
                  }
                } catch (e) {}
                return;
              }
              if (msg.type === 'auto-open' || msg.type === 'focus-tab' || msg.type === 'close-tab') {
                if (msg.type === 'auto-open' && !msg.replay && String(msg.sessionId) === trackedSid) {
                  autoOpenGraceUntil = Date.now() + 1000;
                }
                var act = {
                  type: msg.type,
                  sessionId: String(msg.sessionId),
                  pageId: String(msg.pageId || ''),
                  replay: !!msg.replay,
                  preferredPageId: msg.preferredPageId ? String(msg.preferredPageId) : ''
                };
                pendingActions.push(act);
                runAction(act, 0);
              }
            };
            ws.onclose = function () {
              clearHeartbeat();
              if (!disposed) {
                timer = setTimeout(connectCtrl, retryMs);
                retryMs = Math.min(retryMs * 1.6, 8000);
              }
            };
          }
          connectCtrl();
          return function () {
            disposed = true;
            clearTimeout(timer);
            clearHeartbeat();
            if (expandPollTimer) { clearInterval(expandPollTimer); expandPollTimer = 0; }
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisChange);
            if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
            if (typeof unsubMounted === 'function') { try { unsubMounted(); } catch (e) {} }
            if (typeof unsubOpenTabs === 'function') { try { unsubOpenTabs(); } catch (e) {} }
            if (ws) { try { ws.close(); } catch (e) {} }
          };
        }, 'dsh-ai-browser: control auto-open socket');

        function register(svc) {
          if (!svc || typeof svc.registerTab !== 'function') return;
          bsRef.svc = svc;
          if (!resourceTypeReady) {
            ctx.effect(function () {
              return svc.registerTab({
                id: 'ai-browser',
                title: 'AI 浏览器',
                description: 'Playwright/CDP 实时交互浏览器，支持 AI PTC 操控与人工接管',
                icon: BrowserIcon,
                order: 45,
                single: false,
                createTab: function () {
                  var nonce = 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
                  return {
                    tab: {
                      id: 'ai-browser-' + nonce,
                      title: 'AI 浏览器',
                      meta: { nonce: nonce }
                    }
                  };
                },
                component: function (tabProps) {
                  return h(AiBrowserTab, Object.assign({}, tabProps, {
                    isResource: false,
                    isPageUnloading: function () { return isPageUnloading; },
                    onUpgradeToResource: upgradeToResource
                  }));
                },
                onClose: function (tab, scope) {
                  var sid = (scope && scope.sessionId) ? String(scope.sessionId) : '';
                  var pid = (tab && tab.meta && tab.meta.pageId) ? String(tab.meta.pageId) : '';
                  if (!pid) return;
                  sendSidebarClosed(sid, pid);
                }
              });
            }, 'dsh-ai-browser: register sidebar tab');

            ctx.effect(function () {
              return svc.registerTab({
                id: 'ai-browser-external',
                title: '真实浏览器',
                description: '选择已连接的真实 Chrome 标签页在侧边栏实时预览（可多开）',
                icon: RealBrowserIcon,
                order: 46,
                single: false,
                createTab: function () {
                  var nonce = 'ext-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
                  return {
                    tab: {
                      id: 'ai-browser-external-' + nonce,
                      title: '真实浏览器',
                      meta: { nonce: nonce }
                    }
                  };
                },
                component: function (tabProps) {
                  return h(ExternalBrowserBetterTab, Object.assign({}, tabProps, {
                    isPageUnloading: function () { return isPageUnloading; },
                    onUpgradeToResource: upgradeToResource
                  }));
                },
                onClose: function (tab, scope) {
                  var sid = (scope && scope.sessionId) ? String(scope.sessionId) : '';
                  var pid = (tab && tab.meta && tab.meta.pageId) ? String(tab.meta.pageId) : '';
                  if (!pid) return;
                  sendSidebarClosed(sid, pid);
                }
              });
            }, 'dsh-ai-browser: register external sidebar tab');
          }

          if (typeof svc.subscribeState === 'function') {
            ctx.effect(function () {
              return svc.subscribeState(function () {
                var snap = typeof svc.getSnapshot === 'function' ? svc.getSnapshot() : null;
                var curSid = snap && snap.sessionId ? String(snap.sessionId) : '';
                if (curSid && typeof flushRef.fn === 'function') flushRef.fn(curSid);
              });
            }, 'dsh-ai-browser: betterSidebar flush');
          }
        }

        var immediate = typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null;
        if (immediate) {
          register(immediate);
          return;
        }
        if (typeof ctx.inject === 'function') {
          ctx.inject(['betterSidebar'], function (subCtx) {
            register(typeof subCtx.get === 'function' ? subCtx.get('betterSidebar') : subCtx.betterSidebar);
          });
        }
      }
    };
  }
});
