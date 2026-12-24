// Mobius extension RSI feedback widget (generic, injected into every extension page).
// Floating behavior mirrors the Xiaomo FAB: draggable, snaps to corners, remembers position.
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
    '.mobius-rsi-panel{position:fixed!important;z-index:2147482000!important;width:340px;max-width:calc(100vw - 24px);box-sizing:border-box!important;padding:14px!important;border-radius:16px!important;border:1px solid rgba(148,163,184,.24)!important;background:linear-gradient(180deg,rgba(15,23,42,.97) 0%,rgba(8,13,24,.97) 100%)!important;color:#e2e8f0!important;box-shadow:0 24px 80px rgba(2,6,23,.45),0 0 0 1px rgba(14,165,233,.08)!important;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif!important;font-size:13px!important;line-height:1.5!important;text-align:left!important;margin:0!important;}',
    '.mobius-rsi-panel[hidden]{display:none!important;}',
    '.mobius-rsi-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;}',
    '.mobius-rsi-title{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:600;color:#f8fafc;}',
    '.mobius-rsi-title svg{width:18px;height:18px;color:#5eead4;display:block;}',
    '.mobius-rsi-x{appearance:none!important;background:transparent!important;border:none!important;color:#94a3b8!important;font-size:16px!important;cursor:pointer!important;padding:2px 6px!important;border-radius:6px!important;line-height:1!important;}',
    '.mobius-rsi-x:hover{background:rgba(148,163,184,.15)!important;color:#f8fafc!important;}',
    '.mobius-rsi-desc{margin:0 0 8px;font-size:12px;color:#94a3b8;}',
    '.mobius-rsi-textarea{width:100%!important;box-sizing:border-box!important;min-height:110px;resize:vertical;padding:9px 10px!important;border-radius:10px!important;border:1px solid rgba(148,163,184,.22)!important;background:rgba(255,255,255,.06)!important;color:#f8fafc!important;font-family:inherit!important;font-size:13px!important;line-height:1.5!important;outline:none!important;display:block!important;margin:0!important;}',
    '.mobius-rsi-textarea::placeholder{color:#64748b!important;}',
    '.mobius-rsi-textarea:focus{border-color:rgba(56,189,248,.6)!important;box-shadow:0 0 0 2px rgba(56,189,248,.15)!important;}',
    '.mobius-rsi-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;}',
    '.mobius-rsi-status{flex:1;min-width:0;font-size:12px;color:#94a3b8;word-break:break-word;}',
    '.mobius-rsi-status[data-kind="error"]{color:#f87171;}',
    '.mobius-rsi-status[data-kind="ok"]{color:#34d399;}',
    '.mobius-rsi-submit{appearance:none!important;border:none!important;border-radius:10px!important;padding:8px 16px!important;background:linear-gradient(135deg,#0ea5e9,#14b8a6)!important;color:#fff!important;font-size:13px!important;font-weight:600!important;cursor:pointer!important;white-space:nowrap!important;}',
    '.mobius-rsi-submit:disabled{opacity:.55!important;cursor:default!important;}',
    '@keyframes mobius-rsi-halo-turn{to{transform:rotate(360deg)}}',
    '@media (prefers-reduced-motion:reduce){.mobius-rsi-fab::before{animation:none}}'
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
    fab.title = '反馈与建议';
    fab.setAttribute('aria-label', '打开反馈菜单');
    fab.innerHTML = '<span class="mobius-rsi-icon">' + INFINITY_SVG + '</span><span class="mobius-rsi-close">✕</span>';

    var panel = document.createElement('div');
    panel.className = 'mobius-rsi-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '反馈与建议');
    panel.innerHTML = [
      '<div class="mobius-rsi-head">',
      '  <div class="mobius-rsi-title">' + INFINITY_SVG + '<span>反馈与建议</span></div>',
      '  <button type="button" class="mobius-rsi-x" aria-label="关闭">✕</button>',
      '</div>',
      '<p class="mobius-rsi-desc">告诉开发者你遇到的问题或改进建议，提交后会发送给拓展的自主进化 Agent。</p>',
      '<textarea class="mobius-rsi-textarea" maxlength="8000" placeholder="请输入你的反馈意见…"></textarea>',
      '<div class="mobius-rsi-foot">',
      '  <span class="mobius-rsi-status"></span>',
      '  <button type="button" class="mobius-rsi-submit">提交</button>',
      '</div>'
    ].join('');

    document.body.appendChild(fab);
    document.body.appendChild(panel);

    var textarea = panel.querySelector('.mobius-rsi-textarea');
    var statusEl = panel.querySelector('.mobius-rsi-status');
    var submitBtn = panel.querySelector('.mobius-rsi-submit');
    var closeBtn = panel.querySelector('.mobius-rsi-x');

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
      var panelH = panel.offsetHeight || 230;
      if (rect.top > panelH + 32) {
        panel.style.bottom = Math.max(12, vh - rect.top + 12) + 'px';
      } else {
        panel.style.top = Math.max(12, Math.min(vh - panelH - 12, rect.bottom + 12)) + 'px';
      }
    }

    function setOpen(open) {
      panel.hidden = !open;
      fab.classList.toggle('mobius-rsi-fab--open', !!open);
      fab.title = open ? '收起反馈菜单' : '反馈与建议';
      fab.setAttribute('aria-label', open ? '收起反馈菜单' : '打开反馈菜单');
      if (open) {
        positionPanel();
        setTimeout(function () { try { textarea.focus(); } catch (e) {} }, 0);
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
        setStatus('提交成功，感谢反馈！', 'ok');
        try { positionPanel(); } catch (e) {}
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
