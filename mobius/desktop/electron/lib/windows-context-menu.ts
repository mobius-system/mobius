import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MENU_KEY = "HKCU\\Software\\Classes\\Directory\\shell\\MobiusDesktop";
const BACKGROUND_KEY = "HKCU\\Software\\Classes\\Directory\\Background\\shell\\MobiusDesktop";
const ADMIN_MENU_KEY = "HKCU\\Software\\Classes\\Directory\\shell\\MobiusDesktopAdmin";
const ADMIN_BACKGROUND_KEY = "HKCU\\Software\\Classes\\Directory\\Background\\shell\\MobiusDesktopAdmin";
const LABEL = "在 Mobius 桌面端打开";
const ADMIN_LABEL = "在 Mobius 桌面端打开（管理员权限）";
const ADMIN_SCRIPT_NAME = "mobius-open-admin.ps1";
// 管理员入口启动 exe 时附带该标记，让已运行的非管理员实例退出让位给提权实例。
// Elevated entries pass this flag so a running non-admin instance steps aside.
export const ELEVATED_FLAG = "--elevated";

export interface WindowsContextMenuEntry {
  key: string;
  label: string;
  command: string;
  // 管理员入口带空 HasLUAShield 值，Explorer 会在菜单项旁显示 UAC 盾牌。
  // Empty HasLUAShield makes Explorer show the UAC shield next to the item.
  requiresElevation?: boolean;
}

function reg(args: string[]): boolean {
  try {
    return spawnSync("reg.exe", args, { windowsHide: true, encoding: "utf8", timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

/** Quote a value as a PowerShell single-quoted literal. */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Build the helper PowerShell script launched by the elevated context-menu entries.
 * It elevates the desktop executable through ShellExecute with the runas verb.
 * The script is pure ASCII so Windows PowerShell 5.1 never misreads it as ANSI.
 */
export function windowsAdminLauncherScript(executable: string, logPath: string): string {
  return [
    "param([string]$Target)",
    "# Diagnostic log, overwritten on every launch so a flash-and-close can be explained later.",
    `$log = ${psLiteral(logPath)}`,
    "try {",
    "    New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null",
    "# Explorer passes the folder path; fall back to the current directory.",
    "    if (-not $Target) { $Target = (Get-Location).Path }",
    `    $exe = ${psLiteral(executable)}`,
    `    $dir = Split-Path $exe`,
    `    $params = '--open-path "{0}" ${ELEVATED_FLAG}' -f $Target`,
    "    $shell = New-Object -ComObject Shell.Application",
    "# Elevation is mandatory: without runas the app would open with the caller's token.",
    "# ShellExecute rather than Start-Process: a hidden parent would otherwise pass down",
    "# a hidden startup state; the 5th argument 1 = SW_SHOWNORMAL forces a visible window.",
    "    $shell.ShellExecute($exe, $params, $dir, 'runas', 1)",
    '    "$(Get-Date -Format o) launched elevated target=$Target exe=$exe" | Set-Content -Path $log',
    "} catch {",
    '    "$(Get-Date -Format o) failed: $($_.Exception.Message)" | Set-Content -Path $log',
    "}",
    "",
  ].join("\r\n");
}

export function ensureWindowsContextMenu(userDataDir?: string): void {
  if (process.platform !== "win32") return;
  const dir = userDataDir || join(process.env.APPDATA || "", "mobius-desktop");
  const adminScriptPath = join(dir, ADMIN_SCRIPT_NAME);
  // 启动脚本随 exe 路径每次启动重写，zip 升级/移动后管理员入口不会指向旧位置。
  // Rewrite the helper on launch so zip upgrades or moves never leave stale paths.
  try {
    mkdirSync(dir, { recursive: true });
    // 写 UTF-8 BOM：Windows PowerShell 5.1 会把无 BOM 的 .ps1 当 ANSI 读，用户名含中文时路径会乱码。
    // Write a UTF-8 BOM: Windows PowerShell 5.1 reads BOM-less .ps1 as ANSI and would garble non-ASCII paths.
    writeFileSync(adminScriptPath, "\uFEFF" + windowsAdminLauncherScript(process.execPath, join(dir, "logs", "admin-launch.log")), "utf8");
  } catch {
    /* 写不了脚本时仍注册普通入口 / non-admin entries still register below */
  }
  for (const { key, command, label, requiresElevation } of windowsContextMenuEntries(process.execPath, adminScriptPath)) {
    // 这些键归 Mobius Desktop 所有，每次启动重写以修复 zip 升级/移动留下的旧路径。
    // These keys are owned by Mobius Desktop. Rewriting them on every launch
    // repairs stale executable paths left behind by zip upgrades or moves.
    reg(["ADD", key, "/ve", "/d", label, "/f"]);
    reg(["ADD", key, "/v", "MUIVerb", "/d", label, "/f"]);
    reg(["ADD", key, "/v", "Icon", "/d", process.execPath, "/f"]);
    if (requiresElevation) reg(["ADD", key, "/v", "HasLUAShield", "/t", "REG_SZ", "/d", "", "/f"]);
    // Stale shell-extension values take precedence over the command subkey and
    // produce Explorer's "no associated app" dialog even when the default
    // command is valid. Ignore delete failures when the values are absent.
    reg(["DELETE", key, "/v", "ExplorerCommandHandler", "/f"]);
    reg(["DELETE", `${key}\\command`, "/v", "DelegateExecute", "/f"]);
    reg(["ADD", `${key}\\command`, "/ve", "/d", command, "/f"]);
  }
}

export function windowsContextMenuEntries(executable: string, adminScriptPath?: string): WindowsContextMenuEntry[] {
  const quotedExe = `"${executable.replace(/"/g, '""')}"`;
  const script = adminScriptPath || join(process.env.APPDATA || "", "mobius-desktop", ADMIN_SCRIPT_NAME);
  const quotedScript = `"${script.replace(/"/g, '""')}"`;
  // 管理员入口经隐藏 PowerShell 中间进程调用 ShellExecute(runas)，
  // 传 SW_SHOWNORMAL=1 避免继承隐藏父窗口状态。
  // Elevated entries go through a hidden PowerShell helper that calls
  // ShellExecute(runas) with SW_SHOWNORMAL=1 to avoid hidden startup state.
  const adminCommand = (arg: string) =>
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ${quotedScript} ${arg}`;
  return [
    { key: MENU_KEY, label: LABEL, command: `${quotedExe} --open-path "%1"` },
    // Explorer supplies the current directory as %V for a background click;
    // %1 is not defined in that context and can trigger a file-association error.
    { key: BACKGROUND_KEY, label: LABEL, command: `${quotedExe} --open-path "%V"` },
    { key: ADMIN_MENU_KEY, label: ADMIN_LABEL, requiresElevation: true, command: adminCommand('"%1"') },
    { key: ADMIN_BACKGROUND_KEY, label: ADMIN_LABEL, requiresElevation: true, command: adminCommand('"%V"') },
  ];
}

export function openPathArgument(argv: string[] = process.argv): string | null {
  const index = argv.findIndex((value) => value === "--open-path");
  const candidate = index >= 0 ? argv[index + 1] : null;
  return candidate && !candidate.startsWith("--") ? candidate : null;
}
