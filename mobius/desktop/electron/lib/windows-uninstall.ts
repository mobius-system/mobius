// Windows 控制面板「程序和功能」卸载入口：启动时按当前安装位置注册 HKCU 卸载项，
// 并把卸载脚本写到 userData，供控制面板拉起。
// Registers the per-user Control Panel uninstall entry on launch and writes the
// uninstall script into userData for Control Panel to invoke.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

export const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MobiusDesktop";
export const UNINSTALL_SCRIPT_NAME = "uninstall.ps1";
const DISPLAY_NAME = "Mobius Desktop";
const PUBLISHER = "Mobius";

export interface WindowsUninstallOptions {
  version: string;
  userDataDir: string;
  installDir?: string;
  executable?: string;
  systemRoot?: string;
}

/** Quote a value as a PowerShell single-quoted literal. */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function reg(args: string[]): boolean {
  try {
    return spawnSync("reg.exe", args, { windowsHide: true, encoding: "utf8", timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

function regQueryValues(key: string): Record<string, string> {
  const values: Record<string, string> = {};
  try {
    const result = spawnSync("reg.exe", ["QUERY", key], { windowsHide: true, encoding: "utf8", timeout: 5000 });
    if (result.status !== 0) return values;
    for (const line of (result.stdout || "").split(/\r?\n/)) {
      const match = line.match(/^\s+(.+?)\s+REG_\w+\s*(.*)$/);
      if (match) values[match[1].trim()] = match[2].trim();
    }
  } catch {
    /* 查询失败按空处理 / treat a failed query as empty */
  }
  return values;
}

function scheduleEstimatedSize(installDir: string, userDataDir: string): void {
  // 目录树扫描较慢，放到后台子进程计算并写「大小」列，不阻塞主进程。
  // Scanning the tree is slow, so compute and write the Size column from a background child.
  const script = [
    `$dirs = @(${psLiteral(installDir)}, ${psLiteral(userDataDir)})`,
    "$sum = 0",
    "foreach ($d in $dirs) { if (Test-Path -LiteralPath $d) { try { $s = (Get-ChildItem -LiteralPath $d -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum; if ($s) { $sum += $s } } catch { } } }",
    "if ($sum -gt 0) { New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MobiusDesktop' -Name 'EstimatedSize' -PropertyType DWord -Value ([int]($sum / 1KB)) -Force | Out-Null }",
  ].join("; ");
  try {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", script], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    /* 「大小」列可选 / the Size column is optional */
  }
}

/**
 * Build the PowerShell uninstall script launched by the Control Panel entry.
 * It removes the uninstall entry, the Explorer context menus, running desktop
 * and aimux processes, the per-user data directory and the program directory.
 */
export function windowsUninstallScript(opts: { installDir: string; userDataDir: string }): string {
  const lines = [
    "#requires -Version 5.1",
    "<#",
    ".SYNOPSIS",
    "  Completely uninstall the current-user Mobius Desktop installation on Windows.",
    ".DESCRIPTION",
    "  Removes the Control Panel uninstall entry, the Explorer context-menu entries,",
    "  the Mobius Desktop program directory and its per-user data directory",
    "  (%APPDATA%\\mobius-desktop: saved login, project bindings cache, aimux runtime",
    "  and logs). The shared ~/.mobius directory used by Mobius TUI is left untouched.",
    "  No administrator rights are required unless an administrator instance is running.",
    ".PARAMETER Launched",
    "  Passed by the Control Panel entry. The script then waits for Enter at the end",
    "  so the console it was started in does not close on its own.",
    "#>",
    "param([switch]$Launched)",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "",
    "function Step($m) { Write-Host \"[*] $m\" -ForegroundColor Cyan }",
    "function Ok($m)   { Write-Host \"[OK] $m\" -ForegroundColor Green }",
    "function Warn($m) { Write-Host \"[!]  $m\" -ForegroundColor Yellow }",
    "function Err($m)  { Write-Host \"[X]  $m\" -ForegroundColor Red }",
    "",
    "function Invoke-MobiusDesktopUninstall {",
    `    $installDir = ${psLiteral(opts.installDir)}`,
    `    $userDataDir = ${psLiteral(opts.userDataDir)}`,
    "    $installPrefix = $installDir.TrimEnd('\\') + '\\'",
    "    $userDataPrefix = $userDataDir.TrimEnd('\\') + '\\'",
    "    # 控制面板「程序和功能」入口, 由桌面端启动时写入 HKCU (当前用户, 无需 admin).",
    "    # Control Panel entry written on app launch under HKCU (per user, no admin).",
    "    $uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MobiusDesktop'",
    "",
    "    if ($Launched) {",
    "        try { $Host.UI.RawUI.WindowTitle = 'Mobius Desktop 卸载程序' } catch { }",
    "    }",
    "",
    "    Write-Host '=== Mobius Desktop Windows 卸载（当前用户）===' -ForegroundColor White",
    "    Write-Host ''",
    "    Warn \"将永久删除程序目录: $installDir\"",
    "    Warn \"将永久删除桌面端用户数据: $userDataDir\"",
    "    Warn '包括登录信息、项目路径绑定缓存、本机 aimux 运行环境与日志。'",
    "    Warn '还会删除“在 Mobius 桌面端打开”（含管理员权限）右键菜单，以及控制面板里的卸载入口。'",
    "    Warn '共享目录 ~/.mobius（Mobius TUI）不会删除。'",
    "    Write-Host ''",
    "",
    "    if ($env:MOBIUS_UNINSTALL_FORCE -ne '1') {",
    "        $confirmation = Read-Host '确认卸载请输入 Y'",
    "        if ($confirmation -ne 'Y' -and $confirmation -ne 'y') {",
    "            Warn '已取消，没有删除任何内容。'",
    "            return",
    "        }",
    "    }",
    "",
    "    # 先删控制面板入口: 后面任何一步失败都不会留下一个指向已删脚本的卸载项,",
    "    # 重新启动桌面端会重新注册.",
    "    # Remove the Control Panel entry first: a later failure must not leave an entry",
    "    # pointing at a deleted script; launching the app again re-registers it.",
    "    Step '删除控制面板「程序和功能」中的卸载入口...'",
    "    if (Test-Path $uninstallKey) { Remove-Item $uninstallKey -Recurse -Force }",
    "    Ok '控制面板卸载入口已删除。'",
    "",
    "    # 停止 Mobius Desktop 以及从桌面端 userData 下运行的 aimux/python 进程.",
    "    # Stop Mobius Desktop and the aimux/python processes running from its userData.",
    "    Step '停止正在运行的 Mobius Desktop 与本机 aimux 进程...'",
    "    $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {",
    "        try {",
    "            ($_.ProcessName -ieq 'Mobius Desktop') -or (",
    "                $_.Path -and (",
    "                    $_.Path.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or",
    "                    $_.Path.StartsWith($userDataPrefix, [System.StringComparison]::OrdinalIgnoreCase)",
    "                )",
    "            )",
    "        } catch { $false }",
    "    })",
    "    foreach ($process in $running) {",
    "        try {",
    "            Stop-Process -Id $process.Id -Force -ErrorAction Stop",
    "            Ok \"已停止进程: $($process.ProcessName) (PID $($process.Id))\"",
    "        } catch {",
    "            Warn \"无法停止 PID $($process.Id): $($_.Exception.Message)\"",
    "        }",
    "    }",
    "    if ($running.Count -eq 0) { Ok '没有正在运行的 Mobius Desktop 进程。' }",
    "    Start-Sleep -Milliseconds 500",
    "",
    "    Step '删除 Explorer 右键菜单...'",
    "    $contextMenuKeys = @(",
    "        'HKCU:\\Software\\Classes\\Directory\\shell\\MobiusDesktop',",
    "        'HKCU:\\Software\\Classes\\Directory\\Background\\shell\\MobiusDesktop',",
    "        'HKCU:\\Software\\Classes\\Directory\\shell\\MobiusDesktopAdmin',",
    "        'HKCU:\\Software\\Classes\\Directory\\Background\\shell\\MobiusDesktopAdmin'",
    "    )",
    "    foreach ($key in $contextMenuKeys) {",
    "        if (Test-Path $key) { Remove-Item $key -Recurse -Force }",
    "    }",
    "    Ok '文件夹本身和文件夹空白处的右键菜单已删除（含管理员权限入口）。'",
    "",
    "    # 脚本自身就在 userData 里: PowerShell -File 执行前已读完整个脚本, 删掉所在目录不影响.",
    "    # The script itself lives in userData; -File reads the whole script up front, so it can delete its own directory.",
    "    Step '删除桌面端用户数据与运行时目录...'",
    "    Set-Location $env:USERPROFILE",
    "    if (Test-Path $userDataDir) {",
    "        $removed = $false",
    "        for ($attempt = 1; $attempt -le 4 -and -not $removed; $attempt++) {",
    "            Remove-Item $userDataDir -Recurse -Force -ErrorAction SilentlyContinue",
    "            $removed = -not (Test-Path $userDataDir)",
    "            if (-not $removed) { Start-Sleep -Milliseconds (500 * $attempt) }",
    "        }",
    "        if (-not $removed) {",
    "            throw \"无法完全删除 $userDataDir；仍有进程或安全软件占用其中的文件。\"",
    "        }",
    "    }",
    "    Ok \"已删除: $userDataDir\"",
    "",
    "    Step '删除 Mobius Desktop 程序目录...'",
    "    $fullInstall = [System.IO.Path]::GetFullPath($installDir).TrimEnd('\\')",
    "    $root = [System.IO.Path]::GetPathRoot($fullInstall).TrimEnd('\\')",
    "    $protected = @($root, $env:USERPROFILE.TrimEnd('\\'))",
    "    if ($protected -contains $fullInstall -or -not (Test-Path (Join-Path $fullInstall 'Mobius Desktop.exe'))) {",
    "        Warn \"跳过程序目录删除（路径不是 Mobius Desktop 安装目录）: $fullInstall\"",
    "    } elseif (Test-Path $fullInstall) {",
    "        $removed = $false",
    "        for ($attempt = 1; $attempt -le 4 -and -not $removed; $attempt++) {",
    "            Remove-Item $fullInstall -Recurse -Force -ErrorAction SilentlyContinue",
    "            $removed = -not (Test-Path $fullInstall)",
    "            if (-not $removed) { Start-Sleep -Milliseconds (500 * $attempt) }",
    "        }",
    "        if (-not $removed) {",
    "            throw \"无法完全删除 $fullInstall；请确认 Mobius Desktop 已关闭后重试。\"",
    "        }",
    "        Ok \"已删除: $fullInstall\"",
    "    }",
    "",
    "    Write-Host ''",
    "    Write-Host '=== Mobius Desktop 已卸载 ===' -ForegroundColor Green",
    "    Write-Host '请关闭并重新打开 Explorer，使右键菜单刷新。' -ForegroundColor Gray",
    "}",
    "",
    "$failed = $false",
    "try {",
    "    Invoke-MobiusDesktopUninstall",
    "} catch {",
    "    $failed = $true",
    "    $errorLog = Join-Path $env:TEMP 'mobius-desktop-uninstall-error.log'",
    "    $errorText = $_ | Format-List * -Force | Out-String",
    "    $errorText | Set-Content -Path $errorLog -Encoding UTF8",
    "    Write-Host ''",
    "    Err \"Mobius Desktop 卸载失败: $($_.Exception.Message)\"",
    "    Write-Host \"完整错误日志: $errorLog\" -ForegroundColor Yellow",
    "    Write-Host $errorText -ForegroundColor DarkYellow",
    "}",
    "# 控制面板拉起的窗口在脚本结束时自动关闭, 成功、取消、出错都要等一次回车; 在交互式",
    "# shell 里跑则只有出错才停留, 好让错误细节可读.",
    "# The console Control Panel opened closes when the script ends, so wait for Enter",
    "# after success, cancel and failure alike; in an interactive shell only an error",
    "# pauses, where the details are worth reading.",
    "if ($Launched -or $failed) {",
    "    try { Read-Host '按 Enter 返回 PowerShell（窗口不会自动关闭）' | Out-Null } catch { }",
    "}",
    "if ($failed) { return }",
    "",
  ];
  return lines.join("\r\n");
}

export function ensureWindowsUninstallEntry(opts: WindowsUninstallOptions): void {
  if (process.platform !== "win32") return;
  const executable = opts.executable || process.execPath;
  const installDir = opts.installDir || dirname(executable);
  const userDataDir = opts.userDataDir;
  const scriptPath = join(userDataDir, UNINSTALL_SCRIPT_NAME);
  // 卸载脚本随安装位置每次启动重写，zip 升级/移动后卸载入口不会指向旧位置。
  // Rewrite the script on launch so zip upgrades or moves never leave stale paths.
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    // 写 UTF-8 BOM：Windows PowerShell 5.1 会把无 BOM 的 .ps1 当 ANSI 读，中文会乱码。
    // Write a UTF-8 BOM: Windows PowerShell 5.1 reads BOM-less .ps1 as ANSI and garble Chinese text.
    fs.writeFileSync(scriptPath, "\uFEFF" + windowsUninstallScript({ installDir, userDataDir }), "utf8");
  } catch {
    /* 写不了脚本时不注册指向废文件的卸载项 / do not register an entry that points at a missing script */
    return;
  }
  const systemRoot = opts.systemRoot || process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const psExe = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const uninstallString = `"${psExe}" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}" -Launched`;

  const previous = regQueryValues(UNINSTALL_KEY);
  const previousInstall = previous.InstallLocation ?? null;
  const previousSize = previous.EstimatedSize ?? null;
  const previousDate = previous.InstallDate ?? null;
  const locationChanged = previousInstall !== installDir;

  reg(["ADD", UNINSTALL_KEY, "/v", "DisplayName", "/d", DISPLAY_NAME, "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "DisplayVersion", "/d", opts.version, "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "Publisher", "/d", PUBLISHER, "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "DisplayIcon", "/d", executable, "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "UninstallString", "/d", uninstallString, "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "InstallLocation", "/d", installDir, "/f"]);
  if (!previousDate || locationChanged) {
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    reg(["ADD", UNINSTALL_KEY, "/v", "InstallDate", "/d", stamp, "/f"]);
  }
  // DWORD: 隐藏「更改/修复」按钮; WindowsInstaller=1 会让控制面板改走 msiexec, 必须是 0.
  // DWORDs: hide the Change/Repair buttons; WindowsInstaller=1 would make Control Panel call msiexec.
  reg(["ADD", UNINSTALL_KEY, "/v", "NoModify", "/t", "REG_DWORD", "/d", "1", "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "NoRepair", "/t", "REG_DWORD", "/d", "1", "/f"]);
  reg(["ADD", UNINSTALL_KEY, "/v", "WindowsInstaller", "/t", "REG_DWORD", "/d", "0", "/f"]);
  if (!previousSize || locationChanged) scheduleEstimatedSize(installDir, userDataDir);
}
