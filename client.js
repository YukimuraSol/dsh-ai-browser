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

    function buildWsUrl() {
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var q = location.search || '';
      return proto + '//' + location.host + '/ai-browser/ws' + q;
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
        '.dsh-ab-tb{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));flex-wrap:wrap;flex-shrink:0}',
        '.dsh-ab-btn{appearance:none;border:0 !important;outline:none;margin:0;padding:4px 9px;border-radius:6px;background:rgba(255,255,255,.08);color:var(--dsw-alias-label-secondary,rgba(255,255,255,.78));cursor:pointer;font:inherit;font-size:12px;line-height:1.25;transition:background .15s,color .15s}',
        '.dsh-ab-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.16));color:var(--dsw-alias-label-primary,#fff)}',
        '.dsh-ab-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.24));color:var(--dsw-alias-label-primary,#fff);font-weight:600}',
        '.dsh-ab-btn.takeover{background:rgba(245,158,11,.34);color:#fff;font-weight:600}',
        '.dsh-ab-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;background:rgba(0,0,0,.16);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1))}',
        '.dsh-ab-seg .dsh-ab-btn{background:transparent;padding:3px 9px;border-radius:6px}',
        '.dsh-ab-seg .dsh-ab-btn:hover{background:rgba(255,255,255,.1)}',
        '.dsh-ab-seg .dsh-ab-btn.active{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.22));color:var(--dsw-alias-label-primary,#fff);font-weight:600}',
        '.dsh-ab-url{width:100%;padding:4px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14)) !important;background:rgba(0,0,0,.14);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;outline:none}',
        '.dsh-ab-url:focus{border-color:rgba(255,255,255,.35) !important;background:rgba(0,0,0,.22)}',
        '.dsh-ab-pill{font-size:11px;padding:3px 8px;border-radius:99px;background:rgba(255,255,255,.1);color:var(--dsw-alias-label-secondary,rgba(255,255,255,.8));white-space:nowrap}'
      ].join('');
      document.head.appendChild(style);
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

    function AiBrowserTab(props) {
      var visible = props.visible !== false;
      var wsRef = useRef(null);
      var canvasRef = useRef(null);
      var stageRef = useRef(null);
      var urlEditingRef = useRef(false);
      var lastMoveRef = useRef(0);
      var resizeTimerRef = useRef(0);
      var visibleRef = useRef(visible);
      visibleRef.current = visible;

      var _s = useState({
        connected: false,
        running: false,
        url: '',
        viewportMode: 'follow',
        viewport: { width: 1280, height: 800 },
        aiBusy: false,
        aiAction: '',
        humanTakeover: false,
        error: ''
      });
      var st = _s[0];
      var setSt = _s[1];

      var _u = useState('http://starfallmiracle.top:8765/');
      var urlInput = _u[0];
      var setUrlInput = _u[1];

      var stateRef = useRef(st);
      stateRef.current = st;

      function send(obj) {
        var ws = wsRef.current;
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify(obj));
        }
      }

      // Connect WebSocket with auto-reconnect
      useEffect(function () {
        var disposed = false;
        var retryTimer = 0;
        var retryMs = 800;

        function connect() {
          if (disposed) return;
          var ws = new WebSocket(buildWsUrl());
          wsRef.current = ws;

          ws.onopen = function () {
            retryMs = 800;
            setSt(function (prev) { return Object.assign({}, prev, { connected: true, error: '' }); });
            send({ type: 'visibility', visible: visibleRef.current });
            if (visibleRef.current && stageRef.current && stateRef.current.viewportMode === 'follow') {
              var r = stageRef.current.getBoundingClientRect();
              if (r.width >= 320 && r.height >= 240) {
                send({ type: 'viewport', mode: 'follow', width: Math.round(r.width), height: Math.round(r.height) });
              }
            }
          };

          ws.onmessage = function (ev) {
            var msg;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            if (msg.type === 'state') {
              setSt(function (prev) {
                return Object.assign({}, prev, {
                  connected: true,
                  running: !!msg.running,
                  url: msg.url || '',
                  viewportMode: msg.viewportMode || prev.viewportMode,
                  viewport: msg.viewport || prev.viewport,
                  aiBusy: !!msg.aiBusy,
                  aiAction: msg.aiAction || '',
                  humanTakeover: !!msg.humanTakeover,
                  error: ''
                });
              });
              if (!urlEditingRef.current && msg.url && msg.url !== 'about:blank') {
                setUrlInput(msg.url);
              }
            } else if (msg.type === 'frame' && msg.data) {
              var canvas = canvasRef.current;
              if (!canvas) return;
              var img = new Image();
              img.onload = function () {
                var w = (msg.meta && msg.meta.width) || img.naturalWidth || 1280;
                var h2 = (msg.meta && msg.meta.height) || img.naturalHeight || 800;
                if (canvas.width !== w || canvas.height !== h2) {
                  canvas.width = w;
                  canvas.height = h2;
                }
                var ctx2d = canvas.getContext('2d');
                if (ctx2d) ctx2d.drawImage(img, 0, 0, w, h2);
              };
              img.src = 'data:image/jpeg;base64,' + msg.data;
            } else if (msg.type === 'error') {
              setSt(function (prev) { return Object.assign({}, prev, { error: msg.message || 'error' }); });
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
            try { wsRef.current.close(); } catch (e) {}
            wsRef.current = null;
          }
        };
      }, []);

      // Sync tab visibility so screencast pauses when hidden
      useEffect(function () {
        send({ type: 'visibility', visible: visible });
      }, [visible]);

      // ResizeObserver for "follow" viewport mode
      useEffect(function () {
        var stage = stageRef.current;
        if (!stage || typeof ResizeObserver === 'undefined') return;
        var ro = new ResizeObserver(function () {
          if (!visibleRef.current || stateRef.current.viewportMode !== 'follow') return;
          clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = setTimeout(function () {
            var r = stage.getBoundingClientRect();
            if (r.width >= 320 && r.height >= 240) {
              send({ type: 'viewport', mode: 'follow', width: Math.round(r.width), height: Math.round(r.height) });
            }
          }, 180);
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
        if (!stateRef.current.humanTakeover) return;
        if (canvasRef.current && eventType === 'mousePressed') {
          try { canvasRef.current.focus(); } catch (err) {}
        }
        if (eventType === 'mouseMoved') {
          var now = Date.now();
          if (now - lastMoveRef.current < 40) return;
          lastMoveRef.current = now;
        }
        var pt = mapCanvasCoords(e);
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
        if (!stateRef.current.humanTakeover) return;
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
        if (!stateRef.current.humanTakeover) return;
        if (e.isComposing) return;
        if (e.key === 'F5' || (e.ctrlKey && (e.key === 'r' || e.key === 'R'))) return;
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

      function onGotoSubmit(e) {
        e.preventDefault();
        var val = String(urlInput || '').trim();
        if (!val) return;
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
        : st.humanTakeover
          ? '已接管'
          : st.aiBusy
            ? ('AI: ' + (st.aiAction || '运行中'))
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
            style: { flex: '1 1 160px', display: 'flex', minWidth: '120px' }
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
          h('button', {
            type: 'button',
            className: 'dsh-ab-btn' + (st.humanTakeover ? ' takeover' : ''),
            onClick: function () { send({ type: 'takeover', enabled: !st.humanTakeover }); }
          }, st.humanTakeover ? '交还 AI' : '接管'),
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
            h('div', { style: { fontSize: '14px', fontWeight: 600 } }, 'AI 浏览器尚未启动'),
            h('div', { style: { fontSize: '12px', opacity: 0.72 } }, '在上方输入网址回车，或点击下方按钮启动持久化 Chromium'),
            h('button', {
              type: 'button',
              className: 'dsh-ab-btn active',
              style: { padding: '7px 14px', fontSize: '13px', borderRadius: '8px' },
              onClick: function () { send({ type: 'goto', url: urlInput || 'http://starfallmiracle.top:8765/' }); }
            }, '启动并打开')
          ) : h('canvas', {
            ref: canvasRef,
            tabIndex: 0,
            title: st.humanTakeover ? '已接管：可直接点击、滚轮与键盘输入' : '只读预览中：点击工具栏「接管」后可手动操作',
            onMouseDown: function (e) { onMouse('mousePressed', e); },
            onMouseUp: function (e) { onMouse('mouseReleased', e); },
            onMouseMove: function (e) { onMouse('mouseMoved', e); },
            onWheel: onWheel,
            onKeyDown: function (e) { onKey('keyDown', e); },
            onKeyUp: function (e) { onKey('keyUp', e); },
            onContextMenu: function (e) { e.preventDefault(); },
            style: {
              maxWidth: '100%',
              maxHeight: '100%',
              width: st.viewportMode === 'follow' ? '100%' : 'auto',
              height: st.viewportMode === 'follow' ? '100%' : 'auto',
              objectFit: 'contain',
              outline: 'none',
              cursor: st.humanTakeover ? 'pointer' : 'default',
              boxShadow: st.viewportMode === 'follow' ? 'none' : '0 8px 28px rgba(0,0,0,.18)',
              borderRadius: st.viewportMode === 'follow' ? '0' : '6px'
            }
          })
        )
      );
    }

    return {
      name: 'dsh-ai-browser',
      inject: { betterSidebar: { required: false } },
      apply: function (ctx) {
        function register(svc) {
          if (!svc || typeof svc.registerTab !== 'function') return;
          ctx.effect(function () {
            return svc.registerTab({
              id: 'ai-browser',
              title: 'AI 浏览器',
              description: 'Playwright/CDP 实时交互浏览器，支持 AI PTC 操控与人工接管',
              icon: BrowserIcon,
              order: 45,
              single: true,
              component: AiBrowserTab
            });
          }, 'dsh-ai-browser: register sidebar tab');
        }

        var immediate = ctx.betterSidebar || (typeof ctx.get === 'function' ? ctx.get('betterSidebar') : null);
        if (immediate) {
          register(immediate);
          return;
        }
        if (typeof ctx.inject === 'function') {
          ctx.inject(['betterSidebar'], function (subCtx) {
            register(subCtx.betterSidebar || (typeof subCtx.get === 'function' ? subCtx.get('betterSidebar') : null));
          });
        }
      }
    };
  }
});
