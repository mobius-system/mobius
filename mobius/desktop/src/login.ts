// 登录页：收集 URL/账号/密码 → IPC 给主进程；主进程负责登录、装 aimux、loadURL。
const form = document.getElementById("login-form") as HTMLFormElement;
const serverEl = document.getElementById("server") as HTMLInputElement;
const userEl = document.getElementById("username") as HTMLInputElement;
const passEl = document.getElementById("password") as HTMLInputElement;
const errEl = document.getElementById("error") as HTMLDivElement;
const progEl = document.getElementById("progress") as HTMLDivElement;
const submitEl = document.getElementById("submit") as HTMLButtonElement;

interface DesktopApi {
  directoryLogin: () => Promise<{ ok: boolean; error?: string }>;
  login: (c: { server: string; username: string; password: string }) => Promise<{ ok: boolean; error?: string }>;
  getLastServer: () => Promise<string>;
  setTitleBarOverlay?: (o: { color?: string; symbolColor?: string }) => Promise<unknown>;
  windowStartDrag?: () => Promise<unknown>;
  windowEndDrag?: () => Promise<unknown>;
}
const desktop = (window as unknown as { desktop: DesktopApi }).desktop;

const directoryButton = document.querySelector<HTMLButtonElement>("#directory-login")!;
const directoryStatus = document.querySelector<HTMLDivElement>("#directory-status")!;
directoryButton.addEventListener("click", async () => {
  directoryButton.disabled = true;
  submitEl.disabled = true;
  directoryStatus.hidden = false;
  directoryStatus.textContent = "请在浏览器中选择服务器并完成登录…";
  try {
    const result = await desktop.directoryLogin();
    if (!result.ok) throw new Error(result.error || "NutshellAI 登录失败");
    directoryStatus.textContent = "登录成功，正在打开工作台…";
  } catch (error) {
    directoryStatus.textContent = error instanceof Error ? error.message : "NutshellAI 登录失败";
    directoryButton.disabled = false;
    submitEl.disabled = false;
  }
});

const endWindowDrag = () => {
  desktop?.windowEndDrag?.().catch(() => {});
};
document.querySelector(".login")?.addEventListener("pointerdown", (event) => {
  const e = event as PointerEvent;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  if ((e.target as HTMLElement | null)?.closest(".login-panel")) return;
  e.preventDefault();
  try { (e.currentTarget as HTMLElement | null)?.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  desktop?.windowStartDrag?.().catch(() => {});
  window.addEventListener("pointerup", endWindowDrag, { once: true });
  window.addEventListener("blur", endWindowDrag, { once: true });
});

// 预填上次服务器地址
desktop
  ?.getLastServer()
  .then((s) => {
    if (s) serverEl.value = s;
  })
  .catch(() => {});

// 登录页与欢迎向导同为暗色底 (#0f1318): overlay 背景设为同色 + 浅色图标, 避免透明背景导致按钮不显示。
// 进入工作台后由远程前端 App.tsx 按当前主题再覆盖。
desktop?.setTitleBarOverlay?.({ color: "#0f1318", symbolColor: "#cbd5e1" }).catch(() => {});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (directoryButton.disabled) return;
  directoryButton.disabled = true;
  errEl.hidden = true;
  progEl.hidden = false;
  progEl.textContent = "";
  submitEl.disabled = true;
  submitEl.innerHTML = '<span class="spin"></span><span>正在登录…</span>';
  try {
    const res = await desktop.login({
      server: serverEl.value.trim(),
      username: userEl.value.trim(),
      password: passEl.value,
    });
    if (!res.ok) throw new Error(res.error || "登录失败");
    // 登录后主进程会装 aimux + 反连 + 注入登录态；这里订阅实时进度展示给用户
    progEl.innerHTML = '<span class="spin"></span><span id="prog-text">登录成功，正在准备本机 aimux 环境…</span>';
    const md = (window as unknown as { mobiusDesktop?: { onAimuxStatus?: (cb: (s: { detail?: string }) => void) => unknown } }).mobiusDesktop;
    md?.onAimuxStatus?.((s) => {
      const t = document.getElementById("prog-text");
      if (t && s?.detail) t.textContent = s.detail;
    });
  } catch (err) {
    directoryButton.disabled = false;
    errEl.hidden = false;
    errEl.textContent = (err as Error).message || "登录失败";
    progEl.hidden = true;
    submitEl.disabled = false;
    submitEl.textContent = "进入";
  }
});
