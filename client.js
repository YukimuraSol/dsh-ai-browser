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

    function modifiersFromEvent(e) {
      return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    }

    function buttonName(btn) {
      if (btn === 1) return 'middle';
      if (btn === 2) return 'right';
      return 'left';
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
        '.dsh-ab-cursor{position:absolute;pointer-events:none;z-index:20;display:flex;align-items:center;gap:6px;transform:translate(-9px,-9px);transition:left .22s cubic-bezier(.22,.8,.28,1),top .22s cubic-bezier(.22,.8,.28,1),opacity .25s ease}',
        '.dsh-ab-cursor.flip{flex-direction:row-reverse;transform:translate(calc(-100% + 9px),-9px)}',
        '.dsh-ab-reticle{position:relative;width:18px;height:18px;display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:2px;filter:drop-shadow(0 1px 3px rgba(0,0,0,.45))}',
        '.dsh-ab-reticle i{display:block;width:5px;height:5px;border-radius:50%;background:#fff;border:1.5px solid #24382f;animation:dshAbPulse 1.1s ease-in-out infinite}',
        '.dsh-ab-reticle i:nth-child(2){animation-delay:.15s}.dsh-ab-reticle i:nth-child(3){animation-delay:.3s}.dsh-ab-reticle i:nth-child(4){animation-delay:.45s}',
        '.dsh-ab-pointer{position:relative;width:20px;height:20px;display:flex;align-items:flex-start;justify-content:flex-start;filter:drop-shadow(0 2px 4px rgba(0,0,0,.45))}',
        '.dsh-ab-ripple{position:absolute;left:-5px;top:-5px;width:28px;height:28px;border-radius:50%;border:2px solid rgba(65,124,91,.85);animation:dshAbRipple .48s ease-out forwards}',
        '.dsh-ab-tag{padding:3px 9px;border-radius:999px;background:rgba(20,24,30,.92);color:rgba(195,204,214,.52);font-size:11px;font-weight:550;line-height:1.25;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.12);max-width:210px;overflow:hidden;text-overflow:ellipsis}',
        '.dsh-ab-tag-text{display:inline-block;background:linear-gradient(110deg,rgba(195,204,214,.42) 0%,rgba(195,204,214,.42) 38%,#ffffff 50%,rgba(195,204,214,.42) 62%,rgba(195,204,214,.42) 100%);background-size:250% 100%;background-position:100% 0;-webkit-background-clip:text;background-clip:text;color:transparent;animation:dshAbShimmer 1.6s linear infinite}',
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
      return typeof window !== 'undefined' && !!(window.__dshPageBlock && typeof window.__dshPageBlock.insertElementToken === 'function');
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
      var pendingFrameRef = useRef(null);
      var rafScheduledRef = useRef(false);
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

      var _s = useState({
        connected: false,
        running: false,
        url: '',
        viewportMode: 'follow',
        viewport: { width: 1280, height: 800 },
        aiBusy: false,
        aiAction: '',
        aiControlled: false,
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
            newTab: pageIdRef.current ? undefined : '1'
          }));
          ws.binaryType = 'arraybuffer';
          wsRef.current = ws;

          ws.onopen = function () {
            retryMs = 800;
            setSt(function (prev) {
              var next = Object.assign({}, prev, { connected: true, error: '' });
              stateRef.current = next;
              return next;
            });
            send({ type: 'visibility', visible: visibleRef.current });
          };

          ws.onmessage = function (ev) {
            if (ev.data instanceof ArrayBuffer) {
              pendingFrameRef.current = ev.data;
              if (rafScheduledRef.current) return;
              rafScheduledRef.current = true;
              requestAnimationFrame(function () {
                rafScheduledRef.current = false;
                var latestBuf = pendingFrameRef.current;
                pendingFrameRef.current = null;
                if (!latestBuf || !canvasRef.current) return;
                var blob = new Blob([latestBuf], { type: 'image/jpeg' });
                if (typeof createImageBitmap === 'function') {
                  createImageBitmap(blob).then(function (bmp) {
                    var c = canvasRef.current;
                    if (!c) { bmp.close(); return; }
                    var bw = bmp.width || 1280;
                    var bh = bmp.height || 800;
                    if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
                    var ctx2d = c.getContext('2d');
                    if (ctx2d) ctx2d.drawImage(bmp, 0, 0, bw, bh);
                    bmp.close();
                  }).catch(function () {});
                }
              });
              return;
            }
            var msg;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            if (msg.type === 'state') {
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
              var nextSt = Object.assign({}, stateRef.current, {
                connected: true,
                running: !!msg.running,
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
              if (!urlEditingRef.current && msg.url && msg.url !== 'about:blank') {
                urlInputRef.current = msg.url;
                setUrlInput(msg.url);
              }
              if (!msg.followSizeInitialized && msg.viewportMode === 'follow' && visibleRef.current && stageRef.current) {
                var sr = stageRef.current.getBoundingClientRect();
                var sw = Math.round(sr.width);
                var sh = Math.round(sr.height);
                if (sw >= 180 && sh >= 180) {
                  lastFollowRef.current = { w: sw, h: sh };
                  send({ type: 'viewport', mode: 'follow', width: sw, height: sh, initOnly: true });
                }
              }
              if (!msg.running && !msg.aiBusy && visibleRef.current && !autoStartedRef.current) {
                autoStartedRef.current = true;
                var initUrl = String((msg.url && msg.url !== 'about:blank') ? msg.url : (urlInputRef.current || '')).trim();
                if (initUrl) send({ type: 'goto', url: initUrl });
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
              var blob2 = new Blob([arr], { type: 'image/jpeg' });
              if (typeof createImageBitmap === 'function') {
                createImageBitmap(blob2).then(function (bmp) {
                  var c = canvasRef.current;
                  var vp = stateRef.current.viewport || { width: 1280, height: 800 };
                  if (!c) { bmp.close(); return; }
                  if (c.width !== vp.width || c.height !== vp.height) { c.width = vp.width; c.height = vp.height; }
                  var ctx2d = c.getContext('2d');
                  if (ctx2d) ctx2d.drawImage(bmp, 0, 0, vp.width, vp.height);
                  bmp.close();
                }).catch(function () {});
              }
            } else if (msg.type === 'pick_hover') {
              if (pickModeRef.current) {
                setPickRect(msg.rect || null);
              }
            } else if (msg.type === 'pick_result') {
              if (msg.token && hasUiBlockHook()) {
                try {
                  window.__dshPageBlock.insertElementToken(msg.token, msg.tag || '<element>');
                } catch (e) {}
              }
            } else if (msg.type === 'error') {
              var errText = String(msg.message || 'error');
              setSt(function (prev) { return Object.assign({}, prev, { error: errText }); });
            }
          };

          ws.onclose = function () {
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
          clearTimeout(retryTimer);
          if (wsRef.current) {
            try {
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
          autoStartedRef.current = false;
          if (pickModeRef.current) {
            setPickMode(false);
            setPickRect(null);
            send({ type: 'pick', action: 'clear' });
          }
        } else if (stateRef.current.connected && !stateRef.current.running && !stateRef.current.aiBusy && !autoStartedRef.current) {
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
            if (!visibleRef.current || stateRef.current.viewportMode !== 'follow') return;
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
            send({ type: 'viewport', mode: 'follow', width: w, height: h2 });
          }, 280);
        });
        ro.observe(stage);
        return function () {
          clearTimeout(resizeTimerRef.current);
          ro.disconnect();
        };
      }, []);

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
        if (mode === 'follow' && stageRef.current) {
          var r = stageRef.current.getBoundingClientRect();
          send({ type: 'viewport', mode: 'follow', width: Math.round(r.width) || 960, height: Math.round(r.height) || 760 });
        } else {
          send({ type: 'viewport', mode: mode });
        }
      }

      useEffect(function () { ensureStyles(); }, []);

      var statusText = !st.connected
        ? '连接中…'
        : st.running
          ? (st.viewport.width + '×' + st.viewport.height)
          : '未启动';

      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          width: '100%',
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
          h('div', { className: 'dsh-ab-seg' },
            h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'follow' ? ' active' : ''), onClick: function () { setMode('follow'); } }, '跟随'),
            h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'desktop' ? ' active' : ''), onClick: function () { setMode('desktop'); } }, '桌面'),
            h('button', { type: 'button', className: 'dsh-ab-btn' + (st.viewportMode === 'mobile' ? ' active' : ''), onClick: function () { setMode('mobile'); } }, '手机')
          ),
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

        st.error ? h('div', {
          style: {
            padding: '5px 10px',
            fontSize: '12px',
            background: 'rgba(220,38,38,.12)',
            color: '#dc2626',
            borderBottom: '1px solid rgba(220,38,38,.25)'
          }
        }, st.error) : null,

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
          !st.running ? h('div', {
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
              width: st.viewportMode === 'follow' ? '100%' : 'auto',
              height: st.viewportMode === 'follow' ? '100%' : 'auto'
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
                width: st.viewportMode === 'follow' ? '100%' : 'auto',
                height: st.viewportMode === 'follow' ? '100%' : 'auto',
                objectFit: 'contain',
                outline: 'none',
                cursor: pickMode ? 'crosshair' : (st.aiControlled ? 'default' : 'pointer'),
                boxShadow: st.viewportMode === 'follow' ? 'none' : '0 8px 28px rgba(0,0,0,.18)',
                borderRadius: st.viewportMode === 'follow' ? '0' : '6px'
              }
            }),
            (function () {
              if (!pickMode || !pickRect || pickRect.width <= 0 || pickRect.height <= 0) return null;
              var vw = (st.viewport && st.viewport.width) || 1280;
              var vh = (st.viewport && st.viewport.height) || 800;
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
          )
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
      var live = useAiPageState(pid);
      // 槽位容器是 display:contents，这里自己成为 flex 容器：顺序固定为「标识 → 标题」。
      // 标识必须在标题左侧，右侧容易被关闭按钮 × 或省略号盖住。
      // 内联 SVG：path 上的 fill 直接写死 #f59e0b，不依赖 currentColor / 主题变量；
      // 父级不设 overflow:hidden / mask，避免把 13px 的标识裁掉（标题文字自己才做省略）。
      var titleText = live.title || (tab && tab.title) || 'AI 浏览器';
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
        h('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
        }, titleText)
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

    return {
      name: 'dsh-ai-browser',
      inject: ['sidebarRightTabs', 'sidebarRight', 'slots'],
      apply: function (ctx) {
        var ctrlWsRef = { ws: null };
        var srRef = { sr: null };
        var resourceTypeReady = false;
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
            // 标签页标题区：网页标题 + AI 接管中标识（只有接管中的标签页才有那颗琥珀色 SVG）。
            subCtx.effect(function () {
              return slotsSvc.inject('sidebar.right.pane.tab.title', function () {
                return slotsSvc.register({
                  name: 'sidebar.right.pane.tab.title',
                  key: nativeId
                }, AiBrowserTabTitle);
              });
            }, 'dsh-ai-browser: register native resource tab title');
            resourceTypeReady = true;
          }
        }

        registerNativeResource(ctx);
        if (!resourceTypeReady && typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRightTabs', 'sidebarRight', 'slots'], function (subCtx) {
            registerNativeResource(subCtx);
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

        var bsRef = { svc: null };
        var flushRef = { fn: null };

        // Global control socket: runs independently of betterSidebar via native sidebarRight (with betterSidebar fallback)
        ctx.effect(function () {
          var disposed = false;
          var ws = null;
          var timer = 0;
          var retryMs = 1000;
          var pendingActions = [];

          function currentActiveSessionId() {
            var sr = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
            if (sr && sr.onScreen && typeof sr.onScreen.getSnapshot === 'function') {
              var onScr = sr.onScreen.getSnapshot();
              if (onScr) return String(onScr);
            }
            var svc = bsRef.svc || (typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null);
            var snap = svc && typeof svc.getSnapshot === 'function' ? svc.getSnapshot() : null;
            return snap && snap.sessionId ? String(snap.sessionId) : '';
          }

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
                  if (resourceTypeReady && sr && typeof sr.openResourceIn === 'function') {
                    sr.openResourceIn(act.sessionId, addr, { revealIfOpened: true });
                  } else if (resourceTypeReady && sr && typeof sr.openResource === 'function') {
                    sr.openResource(addr, { revealIfOpened: true });
                  } else {
                    var svc = bsRef.svc || (typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null);
                    if (svc && typeof svc.openTab === 'function') {
                      svc.openTab({ type: 'ai-browser', title: 'AI 浏览器', reveal: true, meta: { pageId: act.pageId } }, { sessionId: act.sessionId });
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
                if ((attempt || 0) < 6) {
                  setTimeout(function () { runAction(act, (attempt || 0) + 1); }, 250);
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

          var sr0 = srRef.sr || (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : null);
          var unsubOnScreen = sr0 && sr0.onScreen && typeof sr0.onScreen.subscribe === 'function'
            ? sr0.onScreen.subscribe(function () {
                var curSid = currentActiveSessionId();
                if (curSid) flushForSession(curSid);
              })
            : null;

          function connectCtrl() {
            if (disposed) return;
            ws = new WebSocket(buildWsUrl({ role: 'control' }));
            ctrlWsRef.ws = ws;
            ws.onopen = function () { retryMs = 1000; };
            ws.onmessage = function (ev) {
              var msg;
              try { msg = JSON.parse(ev.data); } catch (e) { return; }
              if (!msg || !msg.sessionId) return;
              if (msg.type === 'auto-open' || msg.type === 'focus-tab' || msg.type === 'close-tab') {
                var act = { type: msg.type, sessionId: String(msg.sessionId), pageId: String(msg.pageId || '') };
                pendingActions.push(act);
                runAction(act, 0);
              }
            };
            ws.onclose = function () {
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
            if (typeof unsubOnScreen === 'function') { try { unsubOnScreen(); } catch (e) {} }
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
