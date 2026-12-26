// Mobius extension RSI panel widget (generic, injected into every extension page).
// 左侧: 意见反馈表单 (POST /api/ext/report_to_mobius_ext_self_improve_agent);
// 右侧: 管理员 Agent 的处理进度图 (iframe 加载 /extension/_ext/rsi-graph/, 每 60 秒轮询
// /api/ext/get_self_improve_agent_progress, 复用 Research Graph 画布渲染).
// Floating behavior mirrors the Xiaomo FAB: draggable, snaps to corners, remembers position.
// Left: feedback form; right: admin agent progress graph loaded in an iframe (polled every 60s while
// open) and rendered with the shared Research Graph canvas. The iframe is only mounted while the
// panel is open, so polling stops as soon as the panel closes.
(function () {
  'use strict';

  var cfg = window.__MOBIUS_EXT_RSI__ || {};
  if (!cfg.enable) return;
  if (window.__MOBIUS_EXT_RSI_INSTALLED__) return;
  window.__MOBIUS_EXT_RSI_INSTALLED__ = true;

  var EXT_NAME = String(cfg.extension_name || window.__EXT_NAME__ || '');
  var FAB_SIZE = 44.8;
  var EDGE_MARGIN = 20;
  var DRAG_THRESHOLD = 6;
  var POS_STORAGE_KEY = 'mobius-rsi-fab-pos';
  var PANEL_TITLE = 'RSI面板';
  var GRAPH_PATH = '/extension/_ext/rsi-graph/index.html';
  var GRAPH_URL = EXT_NAME ? GRAPH_PATH + '?extension_name=' + encodeURIComponent(EXT_NAME) : GRAPH_PATH;
  // 稳定版入口: 后端仅在当前拓展不带 -stable 后缀且已注册同名 -stable 拓展时下发, 为空则不渲染按钮
  // Stable twin entry: the backend only sets it when this extension lacks the -stable suffix and a
  // registered "<name>-stable" twin exists; empty means the button is not rendered
  var STABLE_URL = String(cfg.stable_url || '');
  // 与 src/rsi-graph/main.tsx 的 REFRESH_MESSAGE 一致: 提交反馈成功后让进度图立即拉一次
  // Must match REFRESH_MESSAGE in src/rsi-graph/main.tsx: refresh the graph right after a feedback is sent
  var GRAPH_REFRESH_MESSAGE = 'mobius-rsi-graph-refresh';
  var INFINITY_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 12c-2-2.67-4-4-6-4a4 4 0 1 0 0 8c2 0 4-1.33 6-4Zm0 0c2 2.67 4 4 6 4a4 4 0 0 0 0-8c-2 0-4 1.33-6 4Z"/></svg>';

  var STYLE = [
    '.mobius-rsi-fab{position:fixed!important;z-index:2147482001!important;right:20px;bottom:20px;width:44.8px!important;height:44.8px!important;padding:0!important;margin:0!important;border-radius:9999px!important;display:flex!important;align-items:center!important;justify-content:center!important;overflow:visible!important;cursor:grab!important;color:#f8fafc!important;background:rgba(10,14,22,.72)!important;border:1px solid rgba(255,255,255,.14)!important;box-shadow:0 18px 40px rgba(0,0,0,.38),0 0 0 1px rgba(14,165,233,.12),0 0 30px rgba(45,212,191,.18)!important;touch-action:none!important;user-select:none!important;-webkit-user-select:none!important;-webkit-app-region:no-drag!important;transition:transform .16s ease,box-shadow .16s ease!important;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif!important;line-height:1!important;box-sizing:border-box!important;appearance:none!important;}',
    '.mobius-rsi-fab::before{content:"";position:absolute;inset:-7.2px;border-radius:inherit;background:conic-gradient(from 30deg,rgba(45,212,191,.28),rgba(129,140,248,.34),rgba(251,113,133,.18),rgba(250,204,21,.22),rgba(45,212,191,.28));filter:blur(11.2px);opacity:.58;pointer-events:none;animation:mobius-rsi-halo-turn 16s linear infinite;}',
    '.mobius-rsi-fab:hover{transform:scale(1.05);box-shadow:0 20px 44px rgba(0,0,0,.42),0 0 0 1px rgba(125,211,252,.24),0 0 38px rgba(45,212,191,.24)!important;}',
    '.mobius-rsi-fab--dragging{cursor:grabbing!important;transition:none!important;}',
    '.mobius-rsi-icon{position:relative;z-index:2;display:flex;align-items:center;justify-content:center;width:24px;height:24px;pointer-events:none;}',
    '.mobius-rsi-icon svg{width:24px;height:24px;display:block;}',
    '.mobius-rsi-close{position:absolute;z-index:3;right:-4px;bottom:-4px;width:19px;height:19px;display:none;align-items:center;justify-content:center;border-radius:9999px;color:#f8fafc;background:rgba(2,6,23,.55);border:1px solid rgba(255,255,255,.18);font-size:12px;line-height:1;pointer-events:none;}',
    '.mobius-rsi-fab--open .mobius-rsi-close{display:flex;}',
    // 面板 = 顶部标题栏 + 左右两栏; 高度由右侧进度图撑起, 左栏拉伸对齐
    // Panel = title bar + two columns; the graph column drives the height and the form column stretches
    '.mobius-rsi-panel{position:fixed!important;z-index:2147482000!important;display:flex!important;flex-direction:column!important;width:880px!important;max-width:calc(100vw - 24px)!important;max-height:calc(100vh - 24px)!important;box-sizing:border-box!important;padding:0!important;border-radius:16px!important;border:1px solid rgba(148,163,184,.24)!important;background:linear-gradient(180deg,rgba(15,23,42,.97) 0%,rgba(8,13,24,.97) 100%)!important;color:#e2e8f0!important;box-shadow:0 24px 80px rgba(2,6,23,.45),0 0 0 1px rgba(14,165,233,.08)!important;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif!important;font-size:13px!important;line-height:1.5!important;text-align:left!important;margin:0!important;overflow:hidden!important;}',
    '.mobius-rsi-panel[hidden]{display:none!important;}',
    '.mobius-rsi-head{display:flex!important;align-items:center;justify-content:space-between;gap:8px!important;padding:12px 14px 10px!important;border-bottom:1px solid rgba(148,163,184,.16)!important;flex-shrink:0!important;}',
    '.mobius-rsi-title{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:600;color:#f8fafc;}',
    '.mobius-rsi-title svg{width:18px;height:18px;color:#5eead4;display:block;}',
    '.mobius-rsi-head-actions{display:flex!important;align-items:center!important;gap:4px!important;}',
    '.mobius-rsi-open{display:inline-flex!important;align-items:center!important;appearance:none!important;background:transparent!important;border:none!important;color:#94a3b8!important;font-size:12px!important;font-family:inherit!important;cursor:pointer!important;padding:3px 8px!important;border-radius:6px!important;line-height:1!important;text-decoration:none!important;white-space:nowrap!important;}',
    '.mobius-rsi-open:hover{background:rgba(148,163,184,.15)!important;color:#f8fafc!important;}',
    '.mobius-rsi-x{appearance:none!important;background:transparent!important;border:none!important;color:#94a3b8!important;font-size:16px!important;cursor:pointer!important;padding:2px 6px!important;border-radius:6px!important;line-height:1!important;}',
    '.mobius-rsi-x:hover{background:rgba(148,163,184,.15)!important;color:#f8fafc!important;}',
    '.mobius-rsi-body{display:flex!important;flex:1 1 auto!important;min-height:0!important;overflow:auto!important;}',
    '.mobius-rsi-left{display:flex!important;flex-direction:column!important;gap:8px!important;flex:0 0 300px!important;width:300px!important;box-sizing:border-box!important;padding:12px 14px!important;border-right:1px solid rgba(148,163,184,.16)!important;}',
    '.mobius-rsi-desc{margin:0!important;font-size:12px;color:#94a3b8;}',
    '.mobius-rsi-textarea{flex:1 1 auto!important;width:100%!important;box-sizing:border-box!important;min-height:150px!important;resize:none!important;padding:9px 10px!important;border-radius:10px!important;border:1px solid rgba(148,163,184,.22)!important;background:rgba(255,255,255,.06)!important;color:#f8fafc!important;font-family:inherit!important;font-size:13px!important;line-height:1.5!important;outline:none!important;display:block!important;margin:0!important;}',
    '.mobius-rsi-textarea::placeholder{color:#64748b!important;}',
    '.mobius-rsi-textarea:focus{border-color:rgba(56,189,248,.6)!important;box-shadow:0 0 0 2px rgba(56,189,248,.15)!important;}',
    '.mobius-rsi-foot{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:8px!important;margin-top:auto!important;}',
    '.mobius-rsi-status{flex:1;min-width:0;font-size:12px;color:#94a3b8;word-break:break-word;}',
    '.mobius-rsi-status[data-kind="error"]{color:#f87171;}',
    '.mobius-rsi-status[data-kind="ok"]{color:#34d399;}',
    '.mobius-rsi-submit{appearance:none!important;border:none!important;border-radius:10px!important;padding:8px 16px!important;background:linear-gradient(135deg,#0ea5e9,#14b8a6)!important;color:#fff!important;font-size:13px!important;font-weight:600!important;cursor:pointer!important;white-space:nowrap!important;}',
    '.mobius-rsi-submit:disabled{opacity:.55!important;cursor:default!important;}',
    '.mobius-rsi-graph{position:relative!important;flex:1 1 auto!important;min-width:0!important;min-height:460px!important;background:#0f172a!important;}',
    '.mobius-rsi-graph-frame{position:absolute!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100%!important;height:100%!important;border:0!important;display:block!important;background:#0f172a!important;}',
    '.mobius-rsi-graph-hint{position:absolute!important;left:12px!important;bottom:10px!important;max-width:calc(100% - 24px)!important;font-size:11px!important;color:#64748b!important;pointer-events:none!important;}',
    '@keyframes mobius-rsi-halo-turn{to{transform:rotate(360deg)}}',
    '@media (prefers-reduced-motion:reduce){.mobius-rsi-fab::before{animation:none}}',
    // 窄屏 (手机 / 小窗): 两栏改为上下堆叠, 进度图在表单下方
    // Narrow viewports: stack the two columns with the graph under the form
    '@media (max-width:760px){.mobius-rsi-panel{width:auto!important;}.mobius-rsi-body{flex-direction:column!important;}.mobius-rsi-left{width:auto!important;flex:0 0 auto!important;border-right:0!important;border-bottom:1px solid rgba(148,163,184,.16)!important;}.mobius-rsi-textarea{min-height:96px!important;}.mobius-rsi-graph{min-height:340px!important;}}'
  ].join('\n');

  function ready(fn) {
    if (document.body) fn();
    else document.addEventListener('DOMContentLoaded', fn, { once: true });
  }

  function isDesktopClient() {
    return !!(window.mobiusDesktop && window.mobiusDesktop.isDesktop);
  }

  function minTop() {
    return isDesktopClient() ? 64 : EDGE_MARGIN;
  }

  function snapToCorner(left, top) {
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var topY = minTop();
    var bottomY = Math.max(topY, vh - FAB_SIZE - EDGE_MARGIN);
    var leftX = EDGE_MARGIN;
    var rightX = Math.max(leftX, vw - FAB_SIZE - EDGE_MARGIN);
    var cx = Number(left) + FAB_SIZE / 2;
    var cy = Number(top) + FAB_SIZE / 2;
    var corners = [
      { left: leftX, top: topY },
      { left: rightX, top: topY },
      { left: leftX, top: bottomY },
      { left: rightX, top: bottomY }
    ];
    return corners.reduce(function (best, item) {
      var bestDx = cx - (best.left + FAB_SIZE / 2);
      var bestDy = cy - (best.top + FAB_SIZE / 2);
      var itemDx = cx - (item.left + FAB_SIZE / 2);
      var itemDy = cy - (item.top + FAB_SIZE / 2);
      return itemDx * itemDx + itemDy * itemDy < bestDx * bestDx + bestDy * bestDy ? item : best;
    });
  }

  function readFabPos() {
    try {
      var raw = window.localStorage.getItem(POS_STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      var left = Number(parsed.left);
      var top = Number(parsed.top);
      if (!isFinite(left) || !isFinite(top)) return null;
      return { left: left, top: top };
    } catch (e) {
      return null;
    }
  }

  function writeFabPos(pos) {
    try {
      if (pos) window.localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos));
      else window.localStorage.removeItem(POS_STORAGE_KEY);
    } catch (e) { /* ignore */ }
  }

  ready(function () {
    if (document.querySelector('.mobius-rsi-fab')) return;

    var style = document.createElement('style');
    style.id = 'mobius-rsi-style';
    style.textContent = STYLE;
    (document.head || document.documentElement).appendChild(style);

    var fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'mobius-rsi-fab';
    fab.title = PANEL_TITLE;
    fab.setAttribute('aria-label', '打开 RSI 面板');
    fab.innerHTML = '<span class="mobius-rsi-icon">' + INFINITY_SVG + '</span><span class="mobius-rsi-close">✕</span>';

    var panel = document.createElement('div');
    panel.className = 'mobius-rsi-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', PANEL_TITLE);
    panel.innerHTML = [
      '<div class="mobius-rsi-head">',
      '  <div class="mobius-rsi-title">' + INFINITY_SVG + '<span>' + PANEL_TITLE + '</span></div>',
      '  <div class="mobius-rsi-head-actions">',
      '    <a class="mobius-rsi-open" href="' + GRAPH_URL + '" target="_blank" rel="noreferrer" title="在新标签页中打开处理进度图">进度图 ↗</a>',
      STABLE_URL ? '    <a class="mobius-rsi-open" href="' + STABLE_URL + '" target="_blank" rel="noreferrer" title="在新标签页中打开稳定版（不含自主改进）">前往稳定版</a>' : '',
      '    <button type="button" class="mobius-rsi-x" aria-label="关闭">✕</button>',
      '  </div>',
      '</div>',
      '<div class="mobius-rsi-body">',
      '  <div class="mobius-rsi-left">',
      '    <p class="mobius-rsi-desc">告诉开发者你遇到的问题或改进建议，提交后会发送给拓展的自主进化 Agent；右侧显示 Agent 的处理进度（每 60 秒刷新）。</p>',
      '    <textarea class="mobius-rsi-textarea" maxlength="8000" placeholder="请输入你的反馈意见…"></textarea>',
      '    <div class="mobius-rsi-foot">',
      '      <span class="mobius-rsi-status"></span>',
      '      <button type="button" class="mobius-rsi-submit">提交</button>',
      '    </div>',
      '  </div>',
      '  <div class="mobius-rsi-graph"></div>',
      '</div>'
    ].join('');

    document.body.appendChild(fab);
    document.body.appendChild(panel);

    var textarea = panel.querySelector('.mobius-rsi-textarea');
    var statusEl = panel.querySelector('.mobius-rsi-status');
    var submitBtn = panel.querySelector('.mobius-rsi-submit');
    var closeBtn = panel.querySelector('.mobius-rsi-x');
    var graphHost = panel.querySelector('.mobius-rsi-graph');
    var graphFrame = null;

    var fabPos = null;
    var drag = null;
    var suppressClick = false;

    function applyFabPos(pos) {
      if (!pos) {
        fab.style.left = '';
        fab.style.top = '';
        fab.style.right = '';
        fab.style.bottom = '';
        return;
      }
      fab.style.left = pos.left + 'px';
      fab.style.top = pos.top + 'px';
      fab.style.right = 'auto';
      fab.style.bottom = 'auto';
    }

    var restored = readFabPos();
    if (restored) {
      fabPos = snapToCorner(restored.left, restored.top);
      applyFabPos(fabPos);
    }

    function setStatus(text, kind) {
      statusEl.textContent = text || '';
      statusEl.setAttribute('data-kind', kind || '');
    }

    // 进度图 iframe 只在面板打开期间存在: 关闭即卸载, 轮询随之停止
    // The graph iframe exists only while the panel is open; closing unmounts it and stops polling
    function mountGraph() {
      if (graphFrame) return;
      graphFrame = document.createElement('iframe');
      graphFrame.className = 'mobius-rsi-graph-frame';
      graphFrame.title = 'RSI 处理进度';
      graphFrame.src = GRAPH_URL;
      graphHost.appendChild(graphFrame);
    }

    function unmountGraph() {
      if (!graphFrame) return;
      graphFrame.remove();
      graphFrame = null;
    }

    function refreshGraph() {
      if (!graphFrame || !graphFrame.contentWindow) return;
      try { graphFrame.contentWindow.postMessage({ type: GRAPH_REFRESH_MESSAGE }, window.location.origin); } catch (e) { /* ignore */ }
    }

    function positionPanel() {
      if (panel.hidden) return;
      var rect = fab.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      panel.style.left = 'auto';
      panel.style.right = 'auto';
      panel.style.top = 'auto';
      panel.style.bottom = 'auto';
      if (rect.left + rect.width / 2 > vw / 2) {
        panel.style.right = Math.max(12, vw - rect.right) + 'px';
      } else {
        panel.style.left = Math.max(12, rect.left) + 'px';
      }
      var panelH = panel.offsetHeight || 520;
      if (rect.top > panelH + 32) {
        panel.style.bottom = Math.max(12, vh - rect.top + 12) + 'px';
      } else {
        panel.style.top = Math.max(12, Math.min(vh - panelH - 12, rect.bottom + 12)) + 'px';
      }
    }

    function setOpen(open) {
      panel.hidden = !open;
      fab.classList.toggle('mobius-rsi-fab--open', !!open);
      fab.title = open ? '收起 RSI 面板' : PANEL_TITLE;
      fab.setAttribute('aria-label', open ? '收起 RSI 面板' : '打开 RSI 面板');
      if (open) {
        mountGraph();
        positionPanel();
        setTimeout(function () { try { textarea.focus(); } catch (e) {} }, 0);
      } else {
        unmountGraph();
      }
    }

    function submit() {
      var text = String(textarea.value || '').trim();
      if (!text) {
        setStatus('请填写反馈内容', 'error');
        try { textarea.focus(); } catch (e) {}
        return;
      }
      if (!EXT_NAME) {
        setStatus('缺少拓展标识，无法提交', 'error');
        return;
      }
      submitBtn.disabled = true;
      setStatus('提交中…', '');
      var token = '';
      try { token = localStorage.getItem('cc-token') || ''; } catch (e) {}
      var headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = 'Bearer ' + token;
      fetch('/api/ext/report_to_mobius_ext_self_improve_agent', {
        method: 'POST',
        credentials: 'include',
        headers: headers,
        body: JSON.stringify({ extension_name: EXT_NAME, content: text })
      }).then(function (resp) {
        return resp.json().catch(function () { return null; }).then(function (data) {
          if (!resp.ok || !data || data.ok === false) {
            var err = data && data.error;
            var msg = err && typeof err === 'object' ? (err.message || err.code) : err;
            throw new Error(msg || ('提交失败 (HTTP ' + resp.status + ')'));
          }
          return data;
        });
      }).then(function () {
        textarea.value = '';
        setStatus('提交成功，感谢反馈！请等待5分钟，点击右侧的刷新按钮查看解决进度。', 'ok');
        try { positionPanel(); } catch (e) {}
        refreshGraph();
      }).catch(function (err) {
        setStatus('提交失败：' + String((err && err.message) || err), 'error');
      }).then(function () {
        submitBtn.disabled = false;
      });
    }

    function endDrag(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      var current = drag;
      drag = null;
      if (current.dragging) {
        try { fab.releasePointerCapture(current.pointerId); } catch (e) {}
        var base = fabPos || { left: current.startLeft, top: current.startTop };
        var snapped = snapToCorner(base.left, base.top);
        fabPos = snapped;
        applyFabPos(fabPos);
        writeFabPos(fabPos);
        fab.classList.remove('mobius-rsi-fab--dragging');
        suppressClick = true;
        setTimeout(function () { suppressClick = false; }, 0);
        if (!panel.hidden) positionPanel();
      }
    }

    fab.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      var rect = fab.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: rect.left,
        startTop: rect.top,
        moved: false,
        dragging: false
      };
      try { fab.setPointerCapture(event.pointerId); } catch (e) {}
    });

    fab.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (!drag.dragging) {
        if (!drag.moved) {
          if (Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return;
          drag.moved = true;
        }
        drag.dragging = true;
        suppressClick = true;
        fab.classList.add('mobius-rsi-fab--dragging');
      }
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var topLimit = minTop();
      var maxTop = Math.max(topLimit, vh - FAB_SIZE - EDGE_MARGIN);
      var nextLeft = Math.max(0, Math.min(vw - FAB_SIZE, drag.startLeft + dx));
      var nextTop = Math.max(topLimit, Math.min(maxTop, drag.startTop + dy));
      fabPos = { left: nextLeft, top: nextTop };
      applyFabPos(fabPos);
      if (!panel.hidden) positionPanel();
    });

    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', endDrag);

    fab.addEventListener('click', function (event) {
      if (suppressClick) {
        suppressClick = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      setOpen(panel.hidden);
    });

    closeBtn.addEventListener('click', function () { setOpen(false); });
    submitBtn.addEventListener('click', submit);
    textarea.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { setOpen(false); return; }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    panel.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') setOpen(false);
    });
    window.addEventListener('resize', function () {
      if (fabPos) {
        fabPos = snapToCorner(fabPos.left, fabPos.top);
        applyFabPos(fabPos);
      }
      if (!panel.hidden) positionPanel();
    });
  });
})();
