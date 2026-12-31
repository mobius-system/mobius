@echo off
rem ===================================================================
rem  Mobius TUI installer for Windows - double-click to run.
rem
rem  GENERATED FILE, do not edit by hand. Rebuild with:
rem      python3 mobius/tui/scripts/build-install-cmd.py
rem  Payload source of truth: mobius/tui/install.ps1
rem
rem  The stub is ASCII-only on purpose: cmd.exe decodes batch files with the
rem  console code page, which would mangle UTF-8 Chinese. Everything the user
rem  reads comes from the PowerShell payload appended below the marker.
rem  Payload extraction stays on plain cmdlets on purpose: this machine runs
rem  PowerShell in ConstrainedLanguage (AppLocker/WDAC), where New-Object and
rem  other non-core .NET type creation fail. See the CLM notes in install.ps1.
rem  cmd.exe executes this file line by line and every path here ends with
rem  "exit /b" before the marker, so the payload is never parsed as batch.
rem  The stub mentions the marker text itself, so the payload is located with
rem  LastIndexOf (the marker line is always the final occurrence).
rem ===================================================================
setlocal
set "MOBIUS_INSTALL_LAUNCHER=1"
set "MOBIUS_SELF=%~f0"
set "MOBIUS_PAYLOAD=%TEMP%\mobius-install-%RANDOM%%RANDOM%.ps1"

echo.
echo Preparing the Mobius TUI installer...
echo.

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $text = Get-Content -LiteralPath $env:MOBIUS_SELF -Raw -Encoding UTF8; $marker = '#__MOBIUS_INSTALLER_PAYLOAD__'; $at = $text.LastIndexOf($marker); if ($at -lt 0) { throw 'installer payload marker missing' }; $body = $text.Substring($at + $marker.Length).TrimStart(); Set-Content -LiteralPath $env:MOBIUS_PAYLOAD -Value $body -Encoding UTF8 } catch { Write-Host ('[X] ' + $_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 (
    echo.
    echo [X] Could not unpack the installer. Please download the file again.
    echo.
    pause
    exit /b 1
)

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%MOBIUS_PAYLOAD%"
set "MOBIUS_RC=%ERRORLEVEL%"
del /f /q "%MOBIUS_PAYLOAD%" >nul 2>&1

echo.
if not "%MOBIUS_RC%"=="0" echo [X] Installation failed. Exit code: %MOBIUS_RC%
echo.
pause
exit /b %MOBIUS_RC%

#__MOBIUS_INSTALLER_PAYLOAD__
#requires -Version 5.1
<#
.SYNOPSIS
  Mobius TUI Windows 便携安装 (自带 portable Node, 无需 admin, 不依赖 npm.ps1)
.DESCRIPTION
  下载 portable Node win-x64 zip 解压到 ~/.mobius/node-portable/ → 用 node.exe 直跑 npm-cli.js
  装 @mobius-os/mobius 到 ~/.mobius/npm-global/ → 自建 mobius.cmd 启动器(绝对路径指向便携 node)
  → 加 ~/.mobius/bin 到用户 PATH (无需 admin)。
  npm 安装和 mobius 启动均直接使用 node.exe/tsx；安装完成后在文件夹本身和
  文件夹空白处注册两个 Explorer 右键入口：“在Mobius终端中打开”与
  “在Mobius终端中打开（管理员权限）”。最后把卸载脚本落到 ~/.mobius/uninstall.ps1,
  并在控制面板「程序和功能」注册 "Mobius TUI" 卸载项 (HKCU, 无需 admin)。
.EXAMPLE
  irm https://serve.nutshellai.cn/publish/auto/mobiustui/install-v24.ps1 | iex
.EXAMPLE
  双击 installers/tui-install-v24.cmd (脚本内容由本文件生成, 见 scripts/build-install-cmd.py)
#>
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

function Step($m){ Write-Host "[*] $m" -ForegroundColor Cyan }
function Ok($m)  { Write-Host "[OK] $m" -ForegroundColor Green }
function Warn($m){ Write-Host "[!]  $m" -ForegroundColor Yellow }
function Err($m) { Write-Host "[X]  $m" -ForegroundColor Red }
function Fail($m) { throw $m }

function Invoke-MobiusInstall {
Write-Host "=== Mobius TUI Windows 便携安装 (无需 admin) ===" -ForegroundColor White

$MHOME      = Join-Path $env:USERPROFILE ".mobius"
$NODE_DIR   = Join-Path $MHOME "node-portable"
$GLOBAL_DIR = Join-Path $MHOME "npm-global"
$NODE_VER   = "v24.18.1"
$ZIP_URL     = "https://serve.nutshellai.cn/publish/auto/mobius-tui/node/node-$NODE_VER-win-x64.zip"
$NODE_SHA256 = "ec56b84a7551893ab2324ebdfdc4ab974a63b4781162600b68a1293cc3e53765"  # node v24.18.1 win-x64
$nodeExe    = Join-Path $NODE_DIR "node.exe"
$npmCli     = Join-Path $NODE_DIR "node_modules\npm\bin\npm-cli.js"
$npmPkg     = Join-Path $NODE_DIR "node_modules\npm\package.json"

New-Item -ItemType Directory -Force -Path $MHOME | Out-Null

# --- 1. portable Node ---
# 完整性看三份文件而不只 node.exe: 卸载中途被占用 (典型是一个管理员权限的 Mobius 终端
# 还在跑, 非提权的卸载器读不到它的路径) 会只剩一个被锁住的 node.exe, npm 目录已被删掉,
# 再装时 npm init 就以 "Cannot find module" 退出码 1 失败, 而 node.exe 还在, 旧逻辑会
# 跳过下载.
# Completeness means three files, not node.exe alone: an uninstall interrupted by a
# locked image (typically an elevated Mobius terminal whose path a non-elevated
# uninstaller cannot read) leaves exactly that file behind with the npm tree gone;
# npm init then dies with "Cannot find module" and exit code 1 while the old
# node.exe-only check skipped the download.
$nodeReady = (Test-Path $nodeExe) -and (Test-Path $npmCli) -and (Test-Path $npmPkg)
if ($nodeReady) {
    Ok "便携 Node 已存在: $NODE_DIR"
} else {
    if (Test-Path $NODE_DIR) { Warn "便携 Node 残缺 (npm 文件缺失), 重新下载完整包..." }
    Step "下载便携 Node $NODE_VER (~37MB), 可能需 1-2 分钟..."
    $zip = Join-Path $MHOME "node.zip"
    Invoke-WebRequest -Uri $ZIP_URL -OutFile $zip
    Step "校验 sha256..."
    $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $NODE_SHA256.ToLower()) { Fail "Node zip sha256 不匹配 (下载损坏? 期望 $NODE_SHA256 实际 $actual)" }
    Step "解压..."
    $tmp = Join-Path $MHOME "_extract"
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $inner = Join-Path $tmp "node-$NODE_VER-win-x64"
    if (-not (Test-Path (Join-Path $inner "node.exe"))) { Fail "解压后未找到 node.exe" }
    if (Test-Path $NODE_DIR) {
        # 下载校验都过了再删旧目录, 网络失败时不至于把现有的也弄丢; 删不掉就是还有进程
        # 占用 node.exe (常见是管理员权限的 Mobius 终端), 直接说清楚.
        # Replace the old tree only after the download verified, so a network failure
        # loses nothing; a failure here means something still holds node.exe (usually an
        # elevated Mobius terminal), and the message says so.
        try {
            Remove-Item $NODE_DIR -Recurse -Force -ErrorAction Stop
        } catch {
            Fail "无法删除旧便携 Node 目录 $NODE_DIR ($($_.Exception.Message))。请关闭所有 Mobius 终端窗口（包括以管理员权限打开的）后重新运行安装"
        }
    }
    Move-Item $inner $NODE_DIR -Force
    Remove-Item $tmp -Recurse -Force
    Remove-Item $zip -Force
    Ok "便携 Node 就绪: $NODE_DIR"
}

# --- 2. npm 装 @mobius-os/mobius (node.exe 直跑 npm-cli.js, 绕过 npm.ps1 的 ExecutionPolicy 拦截) ---
Step "npm 安装 @mobius-os/mobius@latest (本地 install 到便携目录, 官方 registry)..."
New-Item -ItemType Directory -Force -Path $GLOBAL_DIR | Out-Null
$oldNodeModules = Join-Path $GLOBAL_DIR "node_modules"
$oldPackageJson = Join-Path $GLOBAL_DIR "package.json"
for ($attempt = 1; $attempt -le 3 -and (Test-Path $oldNodeModules); $attempt++) {
    Remove-Item $oldNodeModules -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path $oldNodeModules) { Start-Sleep -Milliseconds (300 * $attempt) }
}
if (Test-Path $oldNodeModules) {
    Warn "请关闭正在运行的 mobius 终端后重试: $oldNodeModules"
    Fail "无法清理旧 node_modules，可能仍有 Mobius/Node 进程占用文件"
}
Remove-Item $oldPackageJson -Force -ErrorAction SilentlyContinue
$npmLog = Join-Path $MHOME "npm-install.log"
$npmStdout = Join-Path $MHOME "npm-install.stdout.log"
$npmStderr = Join-Path $MHOME "npm-install.stderr.log"
$previousPath = $env:Path
# npm lifecycle scripts use cmd.exe and resolve `node` from PATH.
$env:Path = "$NODE_DIR;$env:Path"
Push-Location $GLOBAL_DIR
$previousErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    # PowerShell 5.1 会把 npm 的 stderr warning 包装成 NativeCommandError。
    # 合并输出并只依据原生进程退出码判定成败，避免 warning 提前终止脚本。
    # npm init / pkg set 的输出落到 npm-init.log: 之前丢进 Out-Null, 失败时只剩一个
    # 退出码, 真正的报错 (缺模块 / 配置解析失败 ...) 无从得知.
    # Merge output and judge by the native exit code only. The npm init / pkg set
    # output goes to npm-init.log: it used to vanish into Out-Null, so a failure left
    # nothing but an exit code and the real error (missing module, bad config ...) was
    # unknowable.
    $initLog = Join-Path $MHOME "npm-init.log"
    Remove-Item $initLog -Force -ErrorAction SilentlyContinue
    function Show-InitLogTail {
        if (Test-Path $initLog) {
            Get-Content $initLog -Tail 30 -Encoding UTF8 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkYellow }
        }
    }
    & $nodeExe $npmCli init -y 2>&1 | Add-Content -Path $initLog -Encoding UTF8
    $initExitCode = $LASTEXITCODE
    if ($initExitCode -ne 0) {
        Show-InitLogTail
        throw "npm 初始化失败 (退出码 $initExitCode), 完整日志: $initLog"
    }

    # npm 11 默认拦截 esbuild postinstall，安装前明确允许该脚本。旧 npm 会忽略该字段。
    & $nodeExe $npmCli pkg set "allowScripts.esbuild=true" --json 2>&1 | Add-Content -Path $initLog -Encoding UTF8
    $configExitCode = $LASTEXITCODE
    if ($configExitCode -ne 0) {
        Show-InitLogTail
        throw "配置 esbuild 安装脚本授权失败 (退出码 $configExitCode), 完整日志: $initLog"
    }

    function Invoke-NpmInstallAttempt([string]$registry, [int]$timeoutSeconds) {
        Remove-Item $npmStdout, $npmStderr -Force -ErrorAction SilentlyContinue
        # Do not call System.Diagnostics.Process instance methods here.
        # Windows PowerShell ConstrainedLanguage blocks those methods even
        # though Start-Process itself is allowed. A tiny cmd wrapper records
        # %ERRORLEVEL%; Wait-Process and taskkill remain CLM-safe.
        $attemptCmd = Join-Path $GLOBAL_DIR 'npm-install-attempt.cmd'
        $exitCodeFile = Join-Path $GLOBAL_DIR 'npm-install.exitcode'
        Remove-Item $exitCodeFile -Force -ErrorAction SilentlyContinue
        $attemptLines = @(
            '@echo off',
            'setlocal',
            ('set "PATH={0};%PATH%"' -f $NODE_DIR),
            ('"{0}" "{1}" install "@mobius-os/mobius@latest" --registry "{2}" --loglevel warn >"{3}" 2>"{4}"' -f $nodeExe, $npmCli, $registry, $npmStdout, $npmStderr),
            'set "EXIT_CODE=%ERRORLEVEL%"',
            ('>"{0}" echo %EXIT_CODE%' -f $exitCodeFile),
            'exit /b %EXIT_CODE%'
        )
        Set-Content -Path $attemptCmd -Value $attemptLines -Encoding ASCII
        $proc = Start-Process -FilePath $env:ComSpec -ArgumentList @('/d', '/s', '/c', ('"{0}"' -f $attemptCmd)) `
            -WorkingDirectory $GLOBAL_DIR -PassThru -WindowStyle Hidden
        Wait-Process -Id $proc.Id -Timeout $timeoutSeconds -ErrorAction SilentlyContinue | Out-Null
        # Allow cmd a short moment to flush the marker after it exits, without
        # invoking any restricted Process instance methods.
        for ($markerAttempt = 1; $markerAttempt -le 20 -and -not (Test-Path $exitCodeFile); $markerAttempt++) {
            Start-Sleep -Milliseconds 100
        }
        if (-not (Test-Path $exitCodeFile)) {
            Warn "npm 官方源安装超过 $timeoutSeconds 秒，正在终止并切换镜像源..."
            & $env:ComSpec /d /s /c "taskkill /PID $($proc.Id) /T /F" 2>&1 | Out-Null
            Start-Sleep -Milliseconds 300
            Remove-Item $attemptCmd -Force -ErrorAction SilentlyContinue
            return @{ TimedOut = $true; ExitCode = $null }
        }
        $exitText = Get-Content -Path $exitCodeFile -Raw -ErrorAction SilentlyContinue
        $exitCode = $exitText -as [int]
        if ($null -eq $exitCode) { $exitCode = 1 }
        Remove-Item $attemptCmd, $exitCodeFile -Force -ErrorAction SilentlyContinue
        return @{ TimedOut = $false; ExitCode = $exitCode }
    }

    function Save-NpmAttemptLog([string]$label) {
        Add-Content -Path $npmLog -Value "`n===== $label ====="
        if (Test-Path $npmStdout) { Get-Content $npmStdout | Add-Content -Path $npmLog }
        if (Test-Path $npmStderr) { Get-Content $npmStderr | Add-Content -Path $npmLog }
    }

    Remove-Item $npmLog -Force -ErrorAction SilentlyContinue
    $official = Invoke-NpmInstallAttempt "https://registry.npmjs.org/" 10
    Save-NpmAttemptLog "official registry.npmjs.org"
    $npmSucceeded = (-not $official.TimedOut -and $official.ExitCode -eq 0)
    if (-not $npmSucceeded) {
        if ($official.TimedOut) {
            Warn "官方源超时，切换 npmmirror 镜像源重试..."
        } else {
            Warn "官方源安装失败 (退出码 $($official.ExitCode))，切换 npmmirror 镜像源重试..."
        }
        # A timed-out npm process can leave a partial tree behind; remove only
        # the package tree and keep the user-level install directory intact.
        if (Test-Path $oldNodeModules) { Remove-Item $oldNodeModules -Recurse -Force -ErrorAction SilentlyContinue }
        $mirror = Invoke-NpmInstallAttempt "https://registry.npmmirror.com/" 120
        Save-NpmAttemptLog "mirror registry.npmmirror.com"
        $npmSucceeded = (-not $mirror.TimedOut -and $mirror.ExitCode -eq 0)
    }
    if (-not $npmSucceeded) {
        Err "npm 安装失败"
        if (Test-Path $npmLog) {
            Write-Host "--- npm 最近日志: $npmLog ---" -ForegroundColor Yellow
            Get-Content $npmLog -Tail 120
            Write-Host "--- npm 日志结束 ---" -ForegroundColor Yellow
        }
        Fail "npm 安装失败，完整日志: $npmLog"
    }
} finally {
    $ErrorActionPreference = $previousErrorActionPreference
    $env:Path = $previousPath
    Pop-Location
}
$tsxCli = Join-Path $GLOBAL_DIR "node_modules\tsx\dist\cli.mjs"
$esbuildExe = Join-Path $GLOBAL_DIR "node_modules\@esbuild\win32-x64\esbuild.exe"
if (-not (Test-Path $tsxCli)) { Fail "npm 包缺少 tsx 运行时依赖，日志: $npmLog" }
if (-not (Test-Path $esbuildExe)) { Fail "esbuild Windows 二进制未正确安装，日志: $npmLog" }
# 刚装好的包版本: 这一行、最后的完成横幅、控制面板的版本列三处都用它.
# The version that just landed feeds this line, the completion banner and the
# Control Panel version column.
$tuiVersion = ''
try {
    $tuiPackageJson = Join-Path $GLOBAL_DIR "node_modules\@mobius-os\mobius\package.json"
    if (Test-Path $tuiPackageJson) { $tuiVersion = [string](Get-Content $tuiPackageJson -Raw | ConvertFrom-Json).version }
} catch { $tuiVersion = '' }
Ok "mobius $tuiVersion 装到: $GLOBAL_DIR"

# --- 3. mobius 启动器 (.cmd batch, 用绝对路径指向便携 node, 不依赖系统 PATH/ExecutionPolicy) ---
$binDir   = Join-Path $MHOME "bin"
$entryJs  = Join-Path $GLOBAL_DIR "node_modules\@mobius-os\mobius\bin\mobius-tui.js"
if (-not (Test-Path $entryJs)) { Fail "未找到 mobius 入口: $entryJs" }
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$mainTsx   = Join-Path $GLOBAL_DIR "node_modules\@mobius-os\mobius\src\main.tsx"
$mobiusCmd = Join-Path $binDir "mobius.cmd"
@"
@echo off
"$nodeExe" "$tsxCli" "$mainTsx" %*
"@ | Set-Content -Path $mobiusCmd -Encoding ASCII
Ok "启动器: $mobiusCmd"

# --- 4. 用户 PATH (无需 admin) ---
$userPath = (Get-ItemProperty -Path 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
if ($userPath -notlike "*$binDir*") {
    $newPath = if ($userPath) { "$userPath;$binDir" } else { $binDir }
    if (Test-Path 'HKCU:\Environment') {
        Set-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value $newPath
    } else {
        New-Item -Path 'HKCU:\Environment' -Force | Out-Null
        New-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value $newPath -PropertyType ExpandString -Force | Out-Null
    }
    $env:Path += ";$binDir"
    Ok "已加入用户 PATH: $binDir (重开 PowerShell 生效)"
} else {
    Ok "PATH 已含: $binDir"
}

# --- 5. Explorer 右键菜单 (当前用户，无需 admin) ----------------------------
# 两套入口，各注册两个位置：
#   Directory\shell\Mobius            = 右键文件夹本身，目标参数 %1
#   Directory\Background\shell\Mobius = 右键文件夹空白处，目标参数 %V
#   ...\MobiusAdmin                   = 同样的两处，UAC 提权后启动(管理员权限)
# 使用 .cmd 辅助启动器，避免右键动作依赖 PowerShell ExecutionPolicy。
$logsDir = Join-Path $MHOME "logs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$openHereCmd = Join-Path $binDir "mobius-open-here.cmd"
$openHereLines = @(
    '@echo off',
    'setlocal',
    'set "MOBIUS_TARGET=%~1"',
    'if not defined MOBIUS_TARGET set "MOBIUS_TARGET=%CD%"',
    'cd /d "%MOBIUS_TARGET%"',
    '> "%USERPROFILE%\.mobius\logs\launcher.log" echo %DATE% %TIME% start target=%MOBIUS_TARGET%',
    'call "%~dp0mobius.cmd"',
    '>> "%USERPROFILE%\.mobius\logs\launcher.log" echo %DATE% %TIME% exit=%ERRORLEVEL%',
    'endlocal'
)
Set-Content -Path $openHereCmd -Value $openHereLines -Encoding ASCII

# 管理员入口: Explorer 直接跑这个脚本, 由它用 UAC 提权拉起同一个启动器.
# -Encoding UTF8 在 Windows PowerShell 5.1 会写入 BOM, -File 才能正确读中文/引号.
# 优先显式拉起 Windows Terminal: 隐藏父窗口创建的控制台不会被默认终端接管,
# 落到 conhost 后中文/歧义宽度字符按 2 列渲染, TUI 右对齐的行会折行.
# Use Windows Terminal explicitly: the hidden parent's console is not handed to
# the default terminal, and conhost renders wide/ambiguous chars in 2 cells.
$openHereAdminPs1 = Join-Path $binDir "mobius-open-here-admin.ps1"
# 生成的管理员脚本刻意只用 ASCII 注释: Windows PowerShell 5.1 会把无 BOM 的 .ps1
# 当 ANSI 读, 中文字符串可能吃掉后面的 { }, 而这份脚本会被 apply-patch 之类不写 BOM
# 的工具直接改; 用纯 ASCII 就没有这个隐患.
# The generated script stays ASCII-only: Windows PowerShell 5.1 reads a BOM-less
# .ps1 as ANSI, so non-ASCII text can swallow following braces; tools that rewrite
# files without a BOM (apply-patch) would otherwise break it.
$openHereAdminLines = @(
    'param([string]$Target)',
    '# Diagnostic log, overwritten on every launch so a flash-and-close can be explained later.',
    '$log = Join-Path $env:USERPROFILE ".mobius\logs\admin-launch.log"',
    'try {',
    '    New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null',
    '# Explorer passes the folder path; fall back to the current directory.',
    '    if (-not $Target) { $Target = (Get-Location).Path }',
    '    $launcher = Join-Path $PSScriptRoot "mobius-open-here.cmd"',
    '    $shell = New-Object -ComObject Shell.Application',
    '    $wt = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\wt.exe"',
    '    if (Test-Path $wt) {',
    '# wt takes the start directory with -d and runs the same launcher via cmd.',
    '# Elevation is mandatory: without runas this menu opens a normal-privilege',
    '# terminal, so the TUI can never offer its high-privilege GUI mode.',
    '# ShellExecute rather than Start-Process: the hidden parent would otherwise',
    '# hand down a hidden startup state; the 5th argument 1 = SW_SHOWNORMAL.',
    '        $wtArgs = ''-d "{0}" cmd.exe /d /s /c ""{1}" "{2}""'' -f $Target, $launcher, $Target',
    '        $shell.ShellExecute($wt, $wtArgs, $PSScriptRoot, "runas", 1)',
    '        "$(Get-Date -Format o) launched wt elevated target=$Target launcher=$launcher" | Set-Content -Path $log',
    '    } else {',
    '        $commandLine = ''/d /s /c ""{0}" "{1}""'' -f $launcher, $Target',
    '# The 5th argument 1 = SW_SHOWNORMAL, forcing the elevated window to be visible.',
    '        $shell.ShellExecute($env:ComSpec, $commandLine, $PSScriptRoot, "runas", 1)',
    '        "$(Get-Date -Format o) launched conhost target=$Target launcher=$launcher" | Set-Content -Path $log',
    '    }',
    '} catch {',
    '    "$(Get-Date -Format o) failed: $($_.Exception.Message)" | Set-Content -Path $log',
    '}'
)
Set-Content -Path $openHereAdminPs1 -Value $openHereAdminLines -Encoding UTF8

$classes = "HKCU:\Software\Classes"
$folderMenu = Join-Path $classes "Directory\shell\Mobius"
$folderCommand = Join-Path $folderMenu "command"
$backgroundMenu = Join-Path $classes "Directory\Background\shell\Mobius"
$backgroundCommand = Join-Path $backgroundMenu "command"
$folderAdminMenu = Join-Path $classes "Directory\shell\MobiusAdmin"
$folderAdminCommand = Join-Path $folderAdminMenu "command"
$backgroundAdminMenu = Join-Path $classes "Directory\Background\shell\MobiusAdmin"
$backgroundAdminCommand = Join-Path $backgroundAdminMenu "command"

foreach ($key in @($folderCommand, $backgroundCommand, $folderAdminCommand, $backgroundAdminCommand)) {
    New-Item -Path $key -Force | Out-Null
}

foreach ($menu in @($folderMenu, $backgroundMenu)) {
    Set-ItemProperty -Path $menu -Name "MUIVerb" -Value "在Mobius终端中打开"
    Set-ItemProperty -Path $menu -Name "Icon" -Value "$env:SystemRoot\System32\cmd.exe,0"
}
foreach ($menu in @($folderAdminMenu, $backgroundAdminMenu)) {
    Set-ItemProperty -Path $menu -Name "MUIVerb" -Value "在Mobius终端中打开（管理员权限）"
    Set-ItemProperty -Path $menu -Name "Icon" -Value "$env:SystemRoot\System32\cmd.exe,0"
    # 空字符串的 HasLUAShield 让 Explorer 在菜单项旁边显示 UAC 盾牌.
    Set-ItemProperty -Path $menu -Name "HasLUAShield" -Value ""
}

# Explorer command quoting: cmd /c ""helper.cmd" "%1"".
$folderCommandValue = '"{0}" /d /s /c ""{1}" "%1""' -f $env:ComSpec, $openHereCmd
$backgroundCommandValue = '"{0}" /d /s /c ""{1}" "%V""' -f $env:ComSpec, $openHereCmd
Set-Item -Path $folderCommand -Value $folderCommandValue
Set-Item -Path $backgroundCommand -Value $backgroundCommandValue

# 管理员入口: 隐藏中间窗口跑 .ps1, 提权后的终端窗口由 Start-Process 拉起.
$folderAdminCommandValue = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" "%1"' -f $openHereAdminPs1
$backgroundAdminCommandValue = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" "%V"' -f $openHereAdminPs1
Set-Item -Path $folderAdminCommand -Value $folderAdminCommandValue
Set-Item -Path $backgroundAdminCommand -Value $backgroundAdminCommandValue
Ok "右键菜单已添加: 在Mobius终端中打开 + 在Mobius终端中打开（管理员权限）(文件夹 + 空白处)"

# --- 6. 控制面板「程序和功能」卸载入口 (HKCU 当前用户, 无需 admin) ---------------
# 卸载脚本整份内嵌在下面, 落盘到 ~/.mobius/uninstall.ps1: 离线可用, 不依赖 CDN 上
# 卸载脚本的版本; 正文必须与仓库 mobius/tui/uninstall.ps1 逐字一致, 由
# build-install-cmd.py 核对 (--embed-uninstall 可重新嵌入). UninstallString 直接用
# powershell.exe -File 调用并带 -Launched, 脚本据此在结束时等待回车, 窗口不会一闪
# 而过. 不套 .cmd 包装: cmd.exe 逐行读批处理, 卸载中途把包装文件删掉后 cmd 立刻报
# "The batch file cannot be found"; PowerShell -File 在执行前已把整个脚本读入内存,
# 脚本可以删掉自己所在的目录.
# The whole uninstall script is embedded below and written to ~/.mobius/uninstall.ps1 so
# it works offline and does not depend on the CDN copy; its body must stay identical to
# mobius/tui/uninstall.ps1, which build-install-cmd.py verifies (--embed-uninstall
# re-embeds it). The UninstallString runs it through powershell.exe -File with -Launched
# so the script waits for Enter before its console closes. No .cmd wrapper: cmd.exe
# reads batch files line by line and fails with "The batch file cannot be found" once
# the wrapper is gone mid-uninstall, whereas -File has the whole script in memory and
# the script may delete its own directory.
$uninstallPs1 = Join-Path $MHOME 'uninstall.ps1'
$uninstallScript = @'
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
'@
# Windows PowerShell 5.1 把无 BOM 的 .ps1 当 ANSI 读, 中文后面的引号和括号会被吃掉,
# 落盘必须带 BOM: 5.1 的 -Encoding UTF8 自带 BOM, PowerShell 7 起要显式写 utf8BOM.
# Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI and loses the quotes after Chinese
# text, so the copy on disk must carry a BOM: 5.1 -Encoding UTF8 adds one, PowerShell 7
# needs utf8BOM spelled out.
$uninstallEncoding = if ($PSVersionTable.PSVersion.Major -ge 6) { 'utf8BOM' } else { 'UTF8' }
Set-Content -Path $uninstallPs1 -Value ($uninstallScript -replace "`r?`n", "`r`n") -Encoding $uninstallEncoding

$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MobiusTUI'
New-Item -Path $uninstallKey -Force | Out-Null
# EstimatedSize 单位 KB, 只为控制面板「大小」列有数; 扫整棵树不到一秒, 失败就填 0.
# EstimatedSize is in KB and only feeds the Size column; scanning the tree takes under
# a second, and a failure leaves 0.
$estimatedKb = 0
try {
    $sizeSum = Get-ChildItem $MHOME -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum
    if ($sizeSum.Sum) { $estimatedKb = [int]($sizeSum.Sum / 1KB) }
} catch { }
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
Set-ItemProperty -Path $uninstallKey -Name 'DisplayName'     -Value 'Mobius TUI'
Set-ItemProperty -Path $uninstallKey -Name 'DisplayVersion'  -Value $tuiVersion
Set-ItemProperty -Path $uninstallKey -Name 'Publisher'       -Value 'Mobius'
Set-ItemProperty -Path $uninstallKey -Name 'DisplayIcon'     -Value "$env:SystemRoot\System32\cmd.exe,0"
Set-ItemProperty -Path $uninstallKey -Name 'UninstallString' -Value ('"{0}" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "{1}" -Launched' -f $psExe, $uninstallPs1)
Set-ItemProperty -Path $uninstallKey -Name 'InstallLocation' -Value $MHOME
Set-ItemProperty -Path $uninstallKey -Name 'InstallDate'     -Value (Get-Date -Format 'yyyyMMdd')
# DWORD: 隐藏「更改/修复」按钮; WindowsInstaller=1 会让控制面板改走 msiexec, 必须是 0.
# DWORDs: hide the Change/Repair buttons; WindowsInstaller=1 would make Control Panel
# call msiexec instead, so it has to be 0.
New-ItemProperty -Path $uninstallKey -Name 'NoModify'          -PropertyType DWord -Value 1          -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name 'NoRepair'         -PropertyType DWord -Value 1          -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name 'WindowsInstaller' -PropertyType DWord -Value 0          -Force | Out-Null
New-ItemProperty -Path $uninstallKey -Name 'EstimatedSize'    -PropertyType DWord -Value $estimatedKb -Force | Out-Null
Ok "控制面板卸载入口已添加: 程序和功能 → Mobius TUI $tuiVersion"

Write-Host ""
$shownVersion = if ($tuiVersion) { $tuiVersion } else { '(版本未知)' }
Write-Host "=== 完成! Mobius TUI $shownVersion 已安装, 重开 PowerShell 后运行:  mobius ===" -ForegroundColor Green
Write-Host "(或直接运行: $mobiusCmd)" -ForegroundColor Gray
Write-Host "右键文件夹或文件夹空白处，可选择: 在Mobius终端中打开 / 在Mobius终端中打开（管理员权限）" -ForegroundColor Gray
Write-Host "卸载: 控制面板 → 程序和功能 → Mobius TUI" -ForegroundColor Gray
}

try {
    Invoke-MobiusInstall
} catch {
    $errorLog = Join-Path $env:TEMP "mobius-install-error.log"
    $errorText = $_ | Format-List * -Force | Out-String
    $errorText | Set-Content -Path $errorLog -Encoding UTF8
    Write-Host ""
    Err "Mobius 安装失败: $($_.Exception.Message)"
    Write-Host "完整错误日志: $errorLog" -ForegroundColor Yellow
    Write-Host $errorText -ForegroundColor DarkYellow
    # 双击安装器 (tui-install-vNN.cmd) 自己会 pause, 这里只回报非零退出码;
    # 只有 `irm | iex` 这种交互式调用才需要 Read-Host 把窗口留住.
    # The double-click launcher pauses on its own, so it only needs a non-zero
    # exit code here; the interactive `irm | iex` call still needs Read-Host.
    if ($env:MOBIUS_INSTALL_LAUNCHER) { exit 1 }
    try { Read-Host "按 Enter 返回 PowerShell（窗口不会自动关闭）" | Out-Null } catch { }
    return
}
