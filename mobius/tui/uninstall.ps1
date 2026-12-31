#requires -Version 5.1
<#
.SYNOPSIS
  Completely uninstall the current-user Mobius TUI installation on Windows.
.DESCRIPTION
  Removes the Control Panel uninstall entry, the portable Node runtime, npm
  package, launchers, AIMUX/Python bundle, saved login and preferences under
  ~/.mobius, user PATH entries, and the two Explorer context-menu entries
  ("在Mobius终端中打开" and its administrator variant) registered for both a
  folder and the folder background. No administrator rights are required.
  Unrelated system Node.js/Python/AIMUX installations are untouched.
  install.ps1 keeps a verbatim copy of this script at ~/.mobius/uninstall.ps1
  and points the Control Panel entry at it; build-install-cmd.py fails when the
  embedded copy drifts from this file.
.PARAMETER Launched
  Passed by the Control Panel entry. The script then waits for Enter at the end
  so the console it was started in does not close on its own.
.EXAMPLE
  irm https://serve.nutshellai.cn/publish/auto/mobiustui/uninstall-v14.ps1 | iex
.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.mobius\uninstall.ps1" -Launched
#>
param([switch]$Launched)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Step($m) { Write-Host "[*] $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "[OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[!]  $m" -ForegroundColor Yellow }
function Err($m)  { Write-Host "[X]  $m" -ForegroundColor Red }

function Normalize-PathEntry($value) {
    if ([string]::IsNullOrWhiteSpace($value)) { return '' }
    return $value.Trim().Trim('"').TrimEnd('\')
}

function Invoke-MobiusUninstall {
    $mobiusHome = Join-Path $env:USERPROFILE '.mobius'
    $mobiusBin = Join-Path $mobiusHome 'bin'
    $npmGlobal = Join-Path $mobiusHome 'npm-global'
    $npmGlobalBin = Join-Path $npmGlobal 'bin'
    # 控制面板「程序和功能」入口, 由 install.ps1 第 6 步写入 HKCU (当前用户, 无需 admin).
    # Control Panel entry written by install.ps1 step 6 under HKCU (per user, no admin).
    $uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MobiusTUI'

    # 从控制面板启动时是一个新开的控制台窗口, 起个标题便于辨认; RawUI 在受限模式下
    # 可能不可写, 失败就算了.
    # Started from Control Panel this runs in a fresh console, so name it. RawUI may
    # not be writable under ConstrainedLanguage, and a failure is ignored.
    if ($Launched) {
        try { $Host.UI.RawUI.WindowTitle = 'Mobius TUI 卸载程序' } catch { }
    }

    Write-Host '=== Mobius TUI Windows 全面卸载（当前用户）===' -ForegroundColor White
    Write-Host ''
    Warn "将永久删除: $mobiusHome"
    Warn '包括登录信息、项目缓存、目录绑定、Issue 偏好、便携 Node、TUI 和 AIMUX/Python bundle。'
    Warn '还会删除用户 PATH 中的 Mobius 项、“在Mobius终端中打开”（含管理员权限）右键菜单，以及控制面板里的卸载入口。'
    Write-Host ''

    if ($env:MOBIUS_UNINSTALL_FORCE -ne '1') {
        $confirmation = Read-Host '确认全面卸载请输入 Y'
        if ($confirmation -ne 'Y' -and $confirmation -ne 'y') {
            Warn '已取消，没有删除任何内容。'
            return
        }
    }

    # 先删控制面板入口: 后面任何一步失败都不会留下一个指向已删脚本的卸载项,
    # 重跑安装器会重新注册.
    # Remove the Control Panel entry first: a later failure must not leave an entry
    # pointing at a deleted script, and re-running the installer re-registers it.
    Step '删除控制面板「程序和功能」中的卸载入口...'
    if (Test-Path $uninstallKey) { Remove-Item $uninstallKey -Recurse -Force }
    Ok '控制面板卸载入口已删除。'

    # 凡是可执行文件位于 ~/.mobius 下的进程都算: 便携 node (TUI), 以及 aimux-venv 里的
    # aimux.exe / python.exe (GUI 模式的反向连接客户端). 运行中的 exe 和 DLL 会锁住
    # 文件, 不先停掉后面删不掉目录. 前缀带上结尾反斜杠, 免得误杀 ~/.mobius-xxx 之类
    # 同前缀的邻居目录.
    # Every process whose executable lives under ~/.mobius counts: the portable node
    # (TUI) and the aimux.exe / python.exe in aimux-venv (GUI reverse client). Running
    # images lock their files, so the directory cannot go while they live. The prefix
    # ends with a backslash so a sibling such as ~/.mobius-xxx is never matched.
    Step '停止从 ~/.mobius 运行的 Mobius 进程 (TUI / AIMUX)...'
    $mobiusProcessPrefix = $mobiusHome.TrimEnd('\') + '\'
    $portableProcesses = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        try {
            $_.Path -and $_.Path.StartsWith($mobiusProcessPrefix, [System.StringComparison]::OrdinalIgnoreCase)
        } catch {
            $false
        }
    })
    $unStoppable = @()
    foreach ($process in $portableProcesses) {
        try {
            Stop-Process -Id $process.Id -Force -ErrorAction Stop
            Ok "已停止进程: $($process.ProcessName) (PID $($process.Id))"
        } catch {
            $unStoppable += "$($process.ProcessName) (PID $($process.Id))"
        }
    }
    # 第二张网按命令行找启动器: 管理员权限运行的 Mobius 终端, 它的 .Path 对非提权的
    # 本脚本读不到 (上面访问被拒, 被当成非 Mobius 进程跳过了), 但命令行里带着
    # ~/.mobius\node-portable\ 或 aimux-venv\ 或 bin\ 路径; 用别的解释器拉起 aimux.exe
    # 的包装进程同理. 只认这几个进程名 + 三个子目录: 编辑器打开了 ~/.mobius 里的文件、
    # 承载终端窗口的 Windows Terminal 都不会被误杀; 自己 ($PID) 也排除. 这类提权进程
    # 这里同样停不掉 (权限不够), 记下来放进最后的失败提示.
    # Second net by command line for launchers: an elevated Mobius terminal's .Path
    # throws for this non-elevated script (denied above, skipped as a stranger), yet
    # its command line carries ~/.mobius\node-portable\, aimux-venv\ or bin\; same for a
    # wrapper launching aimux.exe from another interpreter. Only these process names
    # and those three subtrees count, so an editor with a file under ~/.mobius open or
    # the Windows Terminal hosting the window is never killed; $PID is excluded too.
    # Elevated ones cannot be stopped from here either (no rights), so they are
    # recorded for the final failure message.
    $launcherPrefixes = @('node-portable\', 'aimux-venv\', 'bin\') | ForEach-Object { $mobiusProcessPrefix + $_ }
    $launcherNames = @('node.exe', 'python.exe', 'aimux.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe')
    try {
        $byCommandLine = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            $line = $_.CommandLine
            $hit = $false
            if ($_.ProcessId -ne $PID -and $line -and ($launcherNames -contains $_.Name)) {
                foreach ($launcherPrefix in $launcherPrefixes) {
                    if ($line.IndexOf($launcherPrefix, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true; break }
                }
            }
            $hit
        })
        foreach ($proc in $byCommandLine) {
            if ($portableProcesses | Where-Object { $_.Id -eq $proc.ProcessId }) { continue }
            try {
                Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
                Ok "已停止进程: $($proc.Name) (PID $($proc.ProcessId))"
            } catch {
                $unStoppable += "$($proc.Name) (PID $($proc.ProcessId))"
            }
        }
    } catch { }
    if ($portableProcesses.Count -eq 0 -and $unStoppable.Count -eq 0) { Ok '没有正在运行的 Mobius 进程。' }
    foreach ($name in $unStoppable) { Warn "无法停止 $name (多半是以管理员权限运行)，请手动关闭它再重试" }
    Start-Sleep -Milliseconds 500

    Step '删除 Explorer 右键菜单...'
    $contextMenuKeys = @(
        'HKCU:\Software\Classes\Directory\shell\Mobius',
        'HKCU:\Software\Classes\Directory\Background\shell\Mobius',
        'HKCU:\Software\Classes\Directory\shell\MobiusAdmin',
        'HKCU:\Software\Classes\Directory\Background\shell\MobiusAdmin'
    )
    foreach ($key in $contextMenuKeys) {
        if (Test-Path $key) { Remove-Item $key -Recurse -Force }
    }
    Ok '文件夹本身和文件夹空白处的右键菜单已删除（含管理员权限入口）。'

    Step '从当前用户 PATH 删除 Mobius 目录...'
    $removeEntries = @($mobiusBin, $npmGlobal, $npmGlobalBin) |
        ForEach-Object { Normalize-PathEntry $_ }
    $userPath = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
    if ($null -ne $userPath) {
        $filteredUserPath = @($userPath -split ';' | Where-Object {
            $normalized = Normalize-PathEntry $_
            $normalized -and -not ($removeEntries -contains $normalized)
        })
        Set-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value ($filteredUserPath -join ';')
    }
    $filteredCurrentPath = @($env:Path -split ';' | Where-Object {
        $normalized = Normalize-PathEntry $_
        $normalized -and -not ($removeEntries -contains $normalized)
    })
    $env:Path = $filteredCurrentPath -join ';'
    Ok '用户 PATH 已清理。'

    Step '清除 Mobius TUI 用户级环境变量...'
    foreach ($name in @('MOBIUS_TUI_HOME', 'MOBIUS_TUI_PYTHON', 'MOBIUS_TUI_PYTHON_BUNDLE_URL')) {
        Remove-ItemProperty -Path 'HKCU:\Environment' -Name $name -ErrorAction SilentlyContinue
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }
    Ok 'Mobius TUI 用户级环境变量已清理。'

    Step '删除 Mobius TUI 的全部用户数据和运行时...'
    if (Test-Path $mobiusHome) {
        $removed = $false
        for ($attempt = 1; $attempt -le 4 -and -not $removed; $attempt++) {
            Remove-Item $mobiusHome -Recurse -Force -ErrorAction SilentlyContinue
            $removed = -not (Test-Path $mobiusHome)
            if (-not $removed) { Start-Sleep -Milliseconds (500 * $attempt) }
        }
        if (-not $removed) {
            # 把删不掉的东西点名: 剩下的文件 + 停不掉的进程, 下次再装时就不会被一个
            # 残缺的 node-portable 绊倒而不明所以.
            # Name what would not go, files and processes alike, so the next install is
            # not tripped up by a half-deleted node-portable with no explanation.
            $leftovers = @(Get-ChildItem $mobiusHome -Recurse -Force -ErrorAction SilentlyContinue |
                Select-Object -First 10 | ForEach-Object { $_.FullName })
            $parts = @("无法完全删除 $mobiusHome")
            if ($unStoppable.Count -gt 0) {
                $parts += ('停不掉的进程 (多半是以管理员权限运行, 请先关闭): ' + ($unStoppable -join ', '))
            } else {
                $parts += '仍有进程或安全软件占用其中的文件'
            }
            if ($leftovers.Count -gt 0) { $parts += ('剩余: ' + ($leftovers -join '; ')) }
            throw ($parts -join '；')
        }
    }
    Ok "已删除: $mobiusHome"

    # 双击安装器把载荷解包成 %TEMP%\mobius-install-<随机数>.ps1; 两份脚本的错误日志
    # 早期带版本号 (mobius-install-v13-error.log), 现在不带, 几种写法一起清.
    # The double-click installer unpacks its payload to %TEMP%\mobius-install-<random>.ps1;
    # error logs carried a version number early on and do not any more, so clear both.
    Step '删除临时安装器和旧错误日志...'
    foreach ($pattern in @('mobius-install*.ps1', 'mobius-install*error.log', 'mobius-uninstall*error.log')) {
        Get-ChildItem $env:TEMP -Filter $pattern -ErrorAction SilentlyContinue |
            Remove-Item -Force -ErrorAction SilentlyContinue
    }
    Ok '临时安装文件已清理。'

    Write-Host ''
    Write-Host '=== Mobius TUI 已全面卸载 ===' -ForegroundColor Green
    Write-Host '请关闭并重新打开 PowerShell/Explorer，使 PATH 和右键菜单刷新。' -ForegroundColor Gray
}

$failed = $false
try {
    Invoke-MobiusUninstall
} catch {
    $failed = $true
    $errorLog = Join-Path $env:TEMP 'mobius-uninstall-error.log'
    $errorText = $_ | Format-List * -Force | Out-String
    $errorText | Set-Content -Path $errorLog -Encoding UTF8
    Write-Host ''
    Err "Mobius 卸载失败: $($_.Exception.Message)"
    Write-Host "完整错误日志: $errorLog" -ForegroundColor Yellow
    Write-Host $errorText -ForegroundColor DarkYellow
}
# 控制面板拉起的窗口在脚本结束时自动关闭, 成功、取消、出错都要等一次回车; 在交互式
# shell 里跑则只有出错才停留, 好让错误细节可读.
# The console Control Panel opened closes when the script ends, so wait for Enter
# after success, cancel and failure alike; in an interactive shell only an error
# pauses, where the details are worth reading.
if ($Launched -or $failed) {
    try { Read-Host '按 Enter 返回 PowerShell（窗口不会自动关闭）' | Out-Null } catch { }
}
if ($failed) { return }
