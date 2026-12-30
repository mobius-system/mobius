// Mobius extension login popup widget (generic, injected into extension pages).
// Shows a login dialog when the extension page is opened without a valid Mobius login.
(function () {
  'use strict';

  var cfg = window.__MOBIUS_EXT_LOGIN__ || {};
  if (window.__MOBIUS_EXT_LOGIN_INSTALLED__) return;
  window.__MOBIUS_EXT_LOGIN_INSTALLED__ = true;

  var EXT_NAME = String(cfg.extension_name || window.__EXT_NAME__ || '');
  var GUEST_OPEN = String(cfg.guest_open || 'developers');
  var TOKEN_KEY = 'cc-token';
  var LOGIN_ERROR_TEXT = {
    'User not found': '账户不存在',
    'Wrong password': '密码错误',
    'Missing credentials': '请填写账户名和密码',
    '请使用 NutshellAI 登录': '请使用 NutshellAI 登录',
    'NUTSHELLAI_LOGIN_REQUIRED': '请使用 NutshellAI 登录'
  };

  var STYLE = [
    '@media (pointer:coarse){.mobius-login-overlay{--mobius-login-control-height:44px!important;--mobius-login-button-height:44px!important;}.mobius-login-overlay .mobius-login-input{font-size:max(16px,var(--fs-lg,13px))!important;}}',
    '.mobius-login-overlay{position:fixed!important;inset:0!important;z-index:2147483000!important;display:flex!important;align-items:center!important;justify-content:center!important;padding:20px!important;box-sizing:border-box!important;background:radial-gradient(circle,#91baff38 1px,transparent 1.5px) center / 19px 19px,rgba(4,7,12,.78)!important;font-family:Inter,"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif!important;}',
    '.mobius-login-overlay[hidden]{display:none!important;}',
    '.mobius-login-panel{position:relative!important;width:min(380px,100%)!important;max-width:100%!important;max-height:calc(100vh - 32px)!important;overflow:auto!important;box-sizing:border-box!important;border-radius:18px!important;border:1px solid rgba(173,202,255,.22)!important;background:#131c2b9c!important;-webkit-backdrop-filter:blur(24px) saturate(125%)!important;backdrop-filter:blur(1px)!important;color:#f1f3f8!important;box-shadow:0 24px 70px #03081247,inset 0 1px #ffffff0f!important;font-family:Inter,"Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif!important;font-size:var(--fs-md,12px)!important;line-height:1.5!important;text-align:left!important;color-scheme:dark!important;}',
    '.mobius-login-header{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:12px!important;min-height:68px!important;box-sizing:border-box!important;padding:10px 16px!important;}',
    '.mobius-login-brand{display:flex!important;align-items:center!important;gap:9px!important;min-width:0!important;font-size:var(--fs-2xl,15px)!important;font-weight:600!important;line-height:1.2!important;color:#f1f3f8!important;}',
    '.mobius-login-logo{width:28px!important;height:28px!important;border-radius:9px!important;object-fit:contain!important;flex:none!important;display:block!important;}',
    '.mobius-login-logo[hidden]{display:none!important;}',
    '.mobius-login-brand-name{overflow-wrap:anywhere!important;}',
    '.mobius-login-header-right{display:flex!important;align-items:center!important;gap:10px!important;flex:none!important;}',
    '.mobius-login-close{appearance:none!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;width:30px!important;height:30px!important;padding:0!important;border:none!important;border-radius:8px!important;background:transparent!important;color:#a7b1c4!important;font-size:16px!important;line-height:1!important;cursor:pointer!important;}',
    '.mobius-login-close:hover{background:rgba(167,177,196,.14)!important;color:#f1f3f8!important;}',
    '.mobius-login-body{box-sizing:border-box!important;padding:16px!important;}',
    '.mobius-login-intro{margin:0 0 16px!important;padding:0!important;}',
    '.mobius-login-title{margin:0 0 8px!important;padding:0!important;border:none!important;background:none!important;color:#f1f3f8!important;font-family:inherit!important;font-size:var(--fs-xl,14px)!important;font-weight:600!important;line-height:1.2!important;letter-spacing:normal!important;}',
    '.mobius-login-card{box-sizing:border-box!important;padding:0!important;border:0!important;border-radius:0!important;background:transparent!important;}',
    '.mobius-login-form{display:grid!important;gap:12px!important;margin:0!important;padding:0!important;}',
    '.mobius-login-credentials{display:grid!important;gap:12px!important;margin:0!important;padding:0!important;}',
    '.mobius-login-credentials[hidden]{display:none!important;}',
    '.mobius-login-field{display:grid!important;gap:6px!important;margin:0!important;padding:0!important;color:#f1f3f8!important;font-size:var(--fs-md,12px)!important;font-weight:600!important;}',
    '.mobius-login-field[hidden]{display:none!important;}',
    '.mobius-login-field>span:first-child{display:block!important;margin:0!important;}',
    '.mobius-login-input-wrap{display:flex!important;align-items:center!important;gap:10px!important;min-height:var(--mobius-login-control-height,40px)!important;box-sizing:border-box!important;padding-left:13px!important;border:0!important;border-radius:8px!important;background:rgba(255,255,255,.045)!important;color:#a7b1c4!important;}',
    '.mobius-login-input-wrap:focus-within{outline:2px solid #1e40af!important;outline-offset:2px!important;}',
    '.mobius-login-input-wrap>svg{width:15px!important;height:15px!important;flex:none!important;display:block!important;color:#a7b1c4!important;}',
    '.mobius-login-input{display:block!important;width:100%!important;min-width:0!important;min-height:calc(var(--mobius-login-control-height,40px) - 2px)!important;box-sizing:border-box!important;margin:0!important;padding:10px!important;border:none!important;border-radius:0!important;background:transparent!important;color:#f1f3f8!important;font-family:inherit!important;font-size:var(--fs-lg,13px)!important;font-weight:400!important;line-height:1.4!important;outline:none!important;box-shadow:none!important;}',
    '.mobius-login-input::placeholder{color:#a7b1c4!important;opacity:1!important;}',
    '.mobius-login-input:disabled{opacity:.55!important;cursor:not-allowed!important;}',
    '.mobius-login-eye{appearance:none!important;display:grid!important;place-items:center!important;width:var(--mobius-login-control-height,40px)!important;height:calc(var(--mobius-login-control-height,40px) - 2px)!important;flex:none!important;padding:0!important;margin-right:2px!important;border:none!important;border-radius:10px!important;background:transparent!important;color:#a7b1c4!important;cursor:pointer!important;}',
    '.mobius-login-eye:hover{filter:brightness(1.15)!important;background:rgba(167,177,196,.12)!important;}',
    '.mobius-login-eye svg{width:15px!important;height:15px!important;display:block!important;}',
    '.mobius-login-error{display:flex!important;align-items:flex-start!important;gap:8px!important;box-sizing:border-box!important;margin:0!important;padding:10px 12px!important;border-radius:8px!important;background:#361e28!important;color:#ffb4c1!important;font-size:var(--fs-md,12px)!important;font-weight:400!important;line-height:1.5!important;overflow-wrap:anywhere!important;}',
    '.mobius-login-error[hidden]{display:none!important;}',
    '.mobius-login-error svg{width:15px!important;height:15px!important;flex:none!important;margin-top:2px!important;display:block!important;}',
    '.mobius-login-spinner{width:15px!important;height:15px!important;box-sizing:border-box!important;border:2px solid rgba(255,255,255,.3)!important;border-top-color:#fff!important;border-radius:50%!important;animation:mobius-login-spin 1s linear infinite!important;}',
    '.mobius-login-divider{display:flex!important;align-items:center!important;gap:12px!important;margin:0!important;color:#a7b1c4!important;font-size:var(--fs-sm,11px)!important;font-weight:400!important;line-height:1.4!important;}',
    '.mobius-login-divider[hidden]{display:none!important;}',
    '.mobius-login-divider::before,.mobius-login-divider::after{content:""!important;height:1px!important;flex:1!important;background:rgba(167,177,196,.16)!important;}',
    '.mobius-login-form:has(.mobius-login-pw-field:not([hidden])) .mobius-login-submit{margin-top:12px!important;}',
    '.mobius-login-submit,.mobius-login-external{display:flex!important;align-items:center!important;justify-content:center!important;gap:8px!important;width:100%!important;min-height:var(--mobius-login-button-height,32px)!important;box-sizing:border-box!important;margin:0!important;padding:5px 12px!important;border:0!important;border-radius:8px!important;background:#1e40af!important;color:#fff!important;font-family:inherit!important;font-size:var(--fs-md,12px)!important;font-weight:600!important;line-height:1.4!important;cursor:pointer!important;}',
    '.mobius-login-submit:hover:not(:disabled),.mobius-login-external:hover:not(:disabled){filter:brightness(1.12)!important;}',
    '.mobius-login-submit:disabled,.mobius-login-external:disabled{opacity:.65!important;cursor:wait!important;}',
    '.mobius-login-submit:focus-visible,.mobius-login-external:focus-visible{outline:2px solid #1e40af!important;outline-offset:2px!important;}',
    '.mobius-login-external[hidden]{display:none!important;}',
    '.mobius-login-admin-toggle{display:flex!important;align-items:center!important;justify-content:center!important;gap:8px!important;width:100%!important;min-height:var(--mobius-login-button-height,32px)!important;box-sizing:border-box!important;margin:0!important;padding:5px 12px!important;border:1px solid rgba(173,202,255,.22)!important;border-radius:8px!important;background:transparent!important;color:#f1f3f8!important;font-family:inherit!important;font-size:var(--fs-md,12px)!important;font-weight:600!important;line-height:1.4!important;cursor:pointer!important;}',
    '.mobius-login-admin-toggle:hover{background:rgba(167,177,196,.12)!important;}',
    '.mobius-login-admin-toggle:focus-visible{outline:2px solid #1e40af!important;outline-offset:2px!important;}',
    '.mobius-login-admin-toggle[hidden]{display:none!important;}',
    '@keyframes mobius-login-spin{to{transform:rotate(360deg)}}',
    '@media (max-width:520px){.mobius-login-overlay{padding:10px!important;}.mobius-login-header{min-height:58px!important;padding:12px 16px!important;}.mobius-login-body{padding:18px 16px 14px!important;}}',
    '@media (prefers-reduced-motion:reduce){.mobius-login-spinner{animation:none!important;}}'
  ].join('\n');

  var ICON_USER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
  var ICON_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  var ICON_EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  var ICON_EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  var ICON_ALERT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';

  var st = {
    mounted: false,
    configLoaded: false,
    configLoading: false,
    passwordRequired: true,
    externalProvider: '',
    externalLabel: '使用 NutshellAI 登录或者注册',
    registerEnabled: false,
    adminMode: false,
    submitting: false,
    externalStarting: false,
    autoOpened: false,
    dismissed: false,
    authed: false
  };

  var els = {};
  var autoTimer = null;

  function isDisabled() {
    if (window.__MOBIUS_EXT_LOGIN_DISABLED__ === true) return true;
    try {
      return document.documentElement && document.documentElement.getAttribute('data-mobius-login-widget') === 'off';
    } catch (e) {
      return false;
    }
  }

  function readToken() {
    try { return window.localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function authHeaders() {
    var token = readToken();
    return token ? { authorization: 'Bearer ' + token } : {};
  }

  function setError(message) {
    if (!els.error || !els.errorText) return;
    els.errorText.textContent = message || '';
    els.error.hidden = !message;
  }

  function setSubmitState(loading) {
    st.submitting = !!loading;
    if (!els.submit) return;
    els.submit.disabled = !!loading;
    els.submit.innerHTML = loading
      ? '<span class="mobius-login-spinner"></span><span>登录中</span>'
      : '<span>登录</span>';
  }

  function setExternalButton(label) {
    if (!els.external) return;
    els.external.textContent = label;
  }

  function hasCustomLoginVisible() {
    try {
      if (document.getElementById('loginScreen')) return true;
      var dialog = document.getElementById('loginDialog');
      if (dialog && dialog.open) return true;
    } catch (e) {}
    return false;
  }

  function mount() {
    if (st.mounted || isDisabled()) return;
    if (!document.body) return;

    var style = document.createElement('style');
    style.id = 'mobius-login-style';
    style.textContent = STYLE;
    (document.head || document.documentElement).appendChild(style);

    var overlay = document.createElement('div');
    overlay.className = 'mobius-login-overlay';
    overlay.hidden = true;
    overlay.innerHTML = [
      '<div class="mobius-login-panel" role="dialog" aria-modal="true" aria-labelledby="mobius-login-title">',
      '  <div class="mobius-login-header">',
      '    <div class="mobius-login-brand">',
      '      <img class="mobius-login-logo" src="/logo.png" alt="" draggable="false">',
      '      <span class="mobius-login-brand-name">Mobius</span>',
      '    </div>',
      '    <div class="mobius-login-header-right">',
      '      <button type="button" class="mobius-login-close" aria-label="关闭登录窗口">✕</button>',
      '    </div>',
      '  </div>',
      '  <div class="mobius-login-body">',
      '    <div class="mobius-login-intro">',
      '      <h2 class="mobius-login-title" id="mobius-login-title">登录工作台</h2>',
      '    </div>',
      '    <div class="mobius-login-card">',
      '      <form class="mobius-login-form" novalidate>',
      '        <div class="mobius-login-error" role="alert" hidden>' + ICON_ALERT + '<span class="mobius-login-error-text"></span></div>',
      '        <div class="mobius-login-credentials" hidden>',
      '          <label class="mobius-login-field">',
      '            <span>账户</span>',
      '            <span class="mobius-login-input-wrap">',
      '              ' + ICON_USER,
      '              <input class="mobius-login-input mobius-login-username" type="text" name="username" autocomplete="username" placeholder="输入账户" spellcheck="false">',
      '            </span>',
      '          </label>',
      '          <label class="mobius-login-field mobius-login-pw-field">',
      '            <span>密码</span>',
      '            <span class="mobius-login-input-wrap">',
      '              ' + ICON_LOCK,
      '              <input class="mobius-login-input mobius-login-password" type="password" name="password" autocomplete="current-password" placeholder="输入密码">',
      '              <button type="button" class="mobius-login-eye" aria-label="显示密码">' + ICON_EYE + '</button>',
      '            </span>',
      '          </label>',
      '          <button type="submit" class="mobius-login-submit"><span>登录</span></button>',
      '        </div>',
      '        <div class="mobius-login-divider" aria-hidden="true">或</div>',
      '        <button type="button" class="mobius-login-external" hidden></button>',
      '        <button type="button" class="mobius-login-admin-toggle" hidden>管理员登录</button>',
      '      </form>',
      '    </div>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(overlay);

    els.overlay = overlay;
    els.panel = overlay.querySelector('.mobius-login-panel');
    els.close = overlay.querySelector('.mobius-login-close');
    els.logo = overlay.querySelector('.mobius-login-logo');
    els.brandName = overlay.querySelector('.mobius-login-brand-name');
    els.form = overlay.querySelector('.mobius-login-form');
    els.credentials = overlay.querySelector('.mobius-login-credentials');
    els.username = overlay.querySelector('.mobius-login-username');
    els.pwField = overlay.querySelector('.mobius-login-pw-field');
    els.password = overlay.querySelector('.mobius-login-password');
    els.eye = overlay.querySelector('.mobius-login-eye');
    els.error = overlay.querySelector('.mobius-login-error');
    els.errorText = overlay.querySelector('.mobius-login-error-text');
    els.submit = overlay.querySelector('.mobius-login-submit');
    els.divider = overlay.querySelector('.mobius-login-divider');
    els.external = overlay.querySelector('.mobius-login-external');
    els.adminToggle = overlay.querySelector('.mobius-login-admin-toggle');
    st.mounted = true;

    els.close.addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    els.form.addEventListener('submit', submitLogin);
    els.external.addEventListener('click', startExternalLogin);
    els.adminToggle.addEventListener('click', function () {
      st.adminMode = true;
      setError('');
      applyConfig();
      try { els.username.focus(); } catch (e) {}
    });
    els.eye.addEventListener('click', function () {
      var show = els.password.type === 'password';
      els.password.type = show ? 'text' : 'password';
      els.eye.innerHTML = show ? ICON_EYE_OFF : ICON_EYE;
      els.eye.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    });
    els.password.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') close();
    });
    overlay.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !st.submitting) close();
    });
  }

  function applyConfig() {
    if (!els.pwField) return;
    els.pwField.hidden = !st.passwordRequired;
    els.password.disabled = !st.passwordRequired;
    els.password.required = st.passwordRequired;
    var nutshell = st.externalProvider === 'nutshellai';
    var showAlternate = nutshell || st.registerEnabled;
    /* 挂载了 NutshellAI 时首屏只留两个按钮: 外部登录 + 管理员登录.
     * 点【管理员登录】才展开账户/密码/登录这组二级菜单, 其余情况保持原有直出表单. */
    if (els.credentials) els.credentials.hidden = nutshell && !st.adminMode;
    if (els.adminToggle) els.adminToggle.hidden = !nutshell || st.adminMode;
    if (els.divider) els.divider.hidden = !(showAlternate && (!nutshell || st.adminMode));
    if (nutshell) {
      els.external.hidden = false;
      setExternalButton(st.externalLabel);
    } else if (st.registerEnabled) {
      els.external.hidden = false;
      setExternalButton('注册');
    } else {
      els.external.hidden = true;
    }
  }

  function loadConfig() {
    if (st.configLoaded || st.configLoading) return;
    st.configLoading = true;
    fetch('/api/ext/auth/config', { cache: 'no-store', credentials: 'include' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      })
      .then(function (config) {
        st.configLoading = false;
        st.configLoaded = true;
        st.passwordRequired = config && config.password_required !== false;
        st.externalProvider = String((config && config.external_login_provider) || '');
        st.externalLabel = String((config && config.external_login_label) || '使用 NutshellAI 登录或者注册');
        st.registerEnabled = !!(config && config.register_enabled);
        applyConfig();
        /* 配置晚到时弹窗可能已经打开: 首屏若停在双按钮态, 把焦点交给主按钮. */
        if (els.overlay && !els.overlay.hidden && st.externalProvider === 'nutshellai' && !st.adminMode) {
          try { els.external.focus(); } catch (e) {}
        }
      })
      .catch(function () {
        st.configLoading = false;
        st.configLoaded = false;
        /* 拿不到配置时退回「直出账户密码表单」, 否则弹窗里一个可点的入口都没有. */
        st.passwordRequired = true;
        st.externalProvider = '';
        st.registerEnabled = false;
        st.adminMode = false;
        applyConfig();
        setError('无法获取登录配置，请重试');
      });
  }

  function loadBranding() {
    if (!els.logo) return;
    try {
      var custom = window.localStorage.getItem('mobius:custom-logo') || '';
      if (custom) els.logo.src = custom;
    } catch (e) {}
    fetch('/api/ext/auth/branding', { cache: 'no-store', credentials: 'include' })
      .then(function (resp) { return resp.ok ? resp.json() : null; })
      .then(function (branding) {
        if (!branding || !els.logo) return;
        if (branding.hideLogo) {
          els.logo.hidden = true;
        } else if (branding.customLogo) {
          els.logo.src = branding.customLogo;
        }
        var name = String(branding.systemNameEn || branding.systemNameZh || '').trim();
        if (name && els.brandName) els.brandName.textContent = name;
      })
      .catch(function () {});
  }

  function open(message) {
    if (isDisabled()) return;
    mount();
    if (!els.overlay) {
      document.addEventListener('DOMContentLoaded', function () { if (!st.authed) open(message); }, { once: true });
      return;
    }
    st.autoOpened = true;
    st.dismissed = false;
    /* 每次重新打开都回到双按钮首屏, 不停留在上次的二级菜单里. */
    st.adminMode = false;
    /* 配置还没回来时不要先闪一下账户密码表单 —— 等 loadConfig 落定再决定形态. */
    if (st.configLoaded) applyConfig();
    els.overlay.hidden = false;
    setError(message || '');
    loadConfig();
    loadBranding();
    setTimeout(function () {
      try {
        var target = (st.externalProvider === 'nutshellai' && !st.adminMode && els.external) ? els.external : els.username;
        if (target) target.focus();
      } catch (e) {}
    }, 30);
  }

  function close() {
    if (st.submitting) return;
    st.dismissed = true;
    st.autoOpened = true;
    if (els.overlay) els.overlay.hidden = true;
  }

  function scheduleAutoOpen(message) {
    if (st.authed || st.autoOpened || st.dismissed || isDisabled()) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(function () {
      autoTimer = null;
      if (st.authed || st.autoOpened || st.dismissed || isDisabled()) return;
      if (hasCustomLoginVisible()) return;
      open(message || '');
    }, 250);
  }

  function errorText(data, status) {
    var raw = data && data.error;
    if (raw && typeof raw === 'object') raw = raw.message || raw.code;
    if (!raw && data && data.code) raw = data.code;
    if (raw && LOGIN_ERROR_TEXT[raw]) return LOGIN_ERROR_TEXT[raw];
    if (status === 400 && !raw) return '请填写账户名和密码';
    return raw || '登录失败';
  }

  function submitLogin(event) {
    if (event) event.preventDefault();
    if (st.submitting) return;
    var username = String((els.username && els.username.value) || '').trim().toLowerCase();
    var password = String((els.password && els.password.value) || '');
    if (!username) {
      setError('请输入账户名');
      try { els.username.focus(); } catch (e) {}
      return;
    }
    if (st.passwordRequired && !password) {
      setError('请输入密码');
      try { els.password.focus(); } catch (e) {}
      return;
    }
    setError('');
    setSubmitState(true);
    var body = { username: username };
    if (st.passwordRequired) body.password = password;
    fetch('/api/ext/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (resp) {
      return resp.json().catch(function () { return null; }).then(function (data) {
        if (!resp.ok || !data || typeof data.token !== 'string' || !data.token) {
          throw new Error(errorText(data, resp.status));
        }
        return data;
      });
    }).then(function (data) {
      try { window.localStorage.setItem(TOKEN_KEY, data.token); } catch (e) {}
      st.authed = true;
      st.autoOpened = true;
      if (els.password) els.password.value = '';
      if (els.overlay) els.overlay.hidden = true;
      setSubmitState(false);
      setTimeout(function () {
        try { window.location.reload(); } catch (e) { window.location.href = window.location.href; }
      }, 60);
    }).catch(function (err) {
      setError((err && err.message) || '登录失败');
      setSubmitState(false);
    });
  }

  function toBase64Url(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function startExternalLogin() {
    if (st.externalStarting) return;
    if (st.externalProvider !== 'nutshellai') {
      if (st.registerEnabled) setError('普通用户请在外部系统注册后登录');
      return;
    }
    setError('');
    if (!window.crypto || !window.crypto.subtle || typeof TextEncoder === 'undefined') {
      setError('当前环境不支持外部登录，请使用 HTTPS 访问');
      return;
    }
    st.externalStarting = true;
    els.external.disabled = true;
    setExternalButton('正在跳转…', false);
    try {
      var stateBytes = new Uint8Array(32);
      var verifierBytes = new Uint8Array(32);
      window.crypto.getRandomValues(stateBytes);
      window.crypto.getRandomValues(verifierBytes);
      var oauthState = toBase64Url(stateBytes);
      var verifier = toBase64Url(verifierBytes);
      window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (digest) {
        var challenge = toBase64Url(new Uint8Array(digest));
        var next = window.location.pathname + window.location.search;
        try {
          window.sessionStorage.setItem('mobius-nutshellai-login', JSON.stringify({
            state: oauthState,
            verifier: verifier,
            next: next
          }));
        } catch (e) {}
        var query = new URLSearchParams({
          client: 'extension',
          state: oauthState,
          code_challenge: challenge,
          next: next
        });
        window.location.assign('/api/ext/auth/external/start?' + query.toString());
      }).catch(function () {
        st.externalStarting = false;
        els.external.disabled = false;
        setExternalButton(st.externalLabel);
        setError('无法发起外部登录，请重试');
      });
    } catch (err) {
      st.externalStarting = false;
      els.external.disabled = false;
      setExternalButton(st.externalLabel);
      setError((err && err.message) || '无法发起外部登录，请重试');
    }
  }

  function checkAuth() {
    return fetch('/api/ext/auth/me', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: authHeaders()
    }).then(function (resp) {
      if (resp.ok) {
        st.authed = true;
        return true;
      }
      if (resp.status === 401) {
        st.authed = false;
        if (GUEST_OPEN !== 'everyone') scheduleAutoOpen('');
      }
      return false;
    }).catch(function () { return false; });
  }

  /* 外部登录回跳后在本页完成 code 换 token，不依赖主前端。 */
  /* Complete the external-login code exchange on the extension page without the main app. */
  var pendingExternalError = '';
  function completeExternalLoginFromHash() {
    var rawHash = String(window.location.hash || '').replace(/^#/, '');
    if (!rawHash) return Promise.resolve(false);
    var params = new URLSearchParams(rawHash);
    var code = params.get('nutshellai_code') || '';
    if (!code) return Promise.resolve(false);
    var state = params.get('state') || '';
    try { window.history.replaceState(null, '', window.location.pathname + window.location.search); } catch (e) {}
    var pending = null;
    try { pending = JSON.parse(window.sessionStorage.getItem('mobius-nutshellai-login') || 'null'); } catch (e) {}
    try { window.sessionStorage.removeItem('mobius-nutshellai-login'); } catch (e) {}
    if (!pending || typeof pending.state !== 'string' || typeof pending.verifier !== 'string' || pending.state !== state) {
      pendingExternalError = '登录请求已失效，请重试';
      return Promise.resolve(false);
    }
    st.submitting = true;
    return fetch('/api/ext/auth/external/exchange', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code, state: state, code_verifier: pending.verifier })
    }).then(function (resp) {
      return resp.json().catch(function () { return null; }).then(function (data) {
        if (!resp.ok || !data || typeof data.token !== 'string' || !data.token) {
          throw new Error(errorText(data, resp.status));
        }
        return data;
      });
    }).then(function (data) {
      try { window.localStorage.setItem(TOKEN_KEY, data.token); } catch (e) {}
      st.submitting = false;
      st.authed = true;
      try { window.location.reload(); } catch (e) { window.location.href = window.location.href; }
      return true;
    }).catch(function (err) {
      st.submitting = false;
      pendingExternalError = (err && err.message) || 'NutshellAI 登录失败';
      return false;
    });
  }

  function installFetchHook() {
    var originalFetch = window.fetch;
    if (typeof originalFetch !== 'function' || originalFetch.__mobiusLoginWrapped) return;
    var wrapped = function (input, init) {
      var promise = originalFetch.apply(this, arguments);
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/\/api\/ext\//.test(url) && !/\/api\/ext\/auth\/(?:login|config|branding|me|external)/.test(url)) {
          promise.then(function (resp) {
            if (resp && resp.status === 401) scheduleAutoOpen(readToken() ? '登录状态已失效，请重新登录' : '');
          }).catch(function () {});
        }
      } catch (e) {}
      return promise;
    };
    wrapped.__mobiusLoginWrapped = true;
    try { window.fetch = wrapped; } catch (e) {}
  }

  window.MobiusExtensionLogin = {
    open: function (message) {
      st.dismissed = false;
      if (st.authed) return;
      open(message || '');
    },
    close: close,
    check: checkAuth
  };

  installFetchHook();

  function bootstrap() {
    if (isDisabled()) return;
    mount();
    loadConfig();
    loadBranding();
    completeExternalLoginFromHash().then(function (completed) {
      if (completed) return;
      checkAuth().then(function (authed) {
        if (authed || !pendingExternalError) return;
        var message = pendingExternalError;
        pendingExternalError = '';
        scheduleAutoOpen(message);
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
