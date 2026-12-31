#!/usr/bin/env python3
"""Build the double-clickable Windows installer (.cmd) from install.ps1.

A .ps1 cannot be double-clicked: Explorer opens it in Notepad and the default
execution policy blocks it. A .cmd can, so this script appends the exact
install.ps1 payload to a small batch stub.

Two constraints shape the layout:

* The stub is ASCII-only. cmd.exe decodes batch files with the console code
  page; UTF-8 Chinese inside the stub would print as mojibake. All Chinese
  output comes from the PowerShell payload, which is a real UTF-8 file.
* cmd.exe executes batch line by line and every outcome in the stub ends with
  "exit /b" before the marker line, so the appended PowerShell text is never
  parsed as batch. The stub uses PowerShell to slice the payload out of its own
  file (PowerShell knows the file is UTF-8) and runs it with -File, which also
  keeps `#requires` handling and exit codes intact.

Usage:
    python3 mobius/tui/scripts/build-install-cmd.py
    python3 mobius/tui/scripts/build-install-cmd.py --version v22
    python3 mobius/tui/scripts/build-install-cmd.py --embed-uninstall

install.ps1 carries the whole uninstall script in a single-quoted here-string so the
Control Panel entry works offline. That copy must match mobius/tui/uninstall.ps1 byte
for byte; every build verifies it, and --embed-uninstall re-pastes the current file
into install.ps1 after uninstall.ps1 changes.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import pathlib
import re
import sys

TUI_DIR = pathlib.Path(__file__).resolve().parents[1]
STUB_PS1 = TUI_DIR / "install.ps1"
UNINSTALL_PS1 = TUI_DIR / "uninstall.ps1"
REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
OUT_DIR = REPO_ROOT / "mobius" / "installers"
MARKER = "#__MOBIUS_INSTALLER_PAYLOAD__"
# `$uninstallScript = @'` then the body, then `'@` alone on its line. The body never
# contains a line that reads `'@`, so the non-greedy match stops at the real terminator.
EMBEDDED_UNINSTALL = re.compile(r"(\$uninstallScript = @'\r?\n)(.*?)(\r?\n'@)", re.S)


def normalize_script(text: str) -> str:
    """BOM stripped, CRLF to LF, trailing blank lines dropped: the form compared for equality."""
    return text.lstrip("\ufeff").replace("\r\n", "\n").rstrip("\n")


def uninstall_source() -> str:
    return normalize_script(UNINSTALL_PS1.read_text(encoding="utf-8-sig"))


def check_embedded_uninstall(payload: str) -> None:
    """Fail unless the here-string inside install.ps1 equals uninstall.ps1."""
    match = EMBEDDED_UNINSTALL.search(payload)
    if not match:
        raise SystemExit(
            f"error: {STUB_PS1.relative_to(REPO_ROOT)} has no `$uninstallScript = @' ... '@` block; "
            "the Control Panel uninstall entry is written from it"
        )
    if normalize_script(match.group(2)) != uninstall_source():
        raise SystemExit(
            f"error: the uninstall script embedded in {STUB_PS1.relative_to(REPO_ROOT)} differs from "
            f"{UNINSTALL_PS1.relative_to(REPO_ROOT)}; run with --embed-uninstall to re-paste it"
        )


def embed_uninstall() -> int:
    """Replace the here-string body in install.ps1 with the current uninstall.ps1."""
    raw = STUB_PS1.read_bytes().decode("utf-8")
    match = EMBEDDED_UNINSTALL.search(raw)
    if not match:
        print(f"error: {STUB_PS1.relative_to(REPO_ROOT)} has no `$uninstallScript = @' ... '@` block to fill",
              file=sys.stderr)
        return 1
    newline = "\r\n" if "\r\n" in raw else "\n"
    body = uninstall_source().replace("\n", newline)
    updated = raw[:match.start(2)] + body + raw[match.end(2):]
    if updated == raw:
        print(f"{STUB_PS1.relative_to(REPO_ROOT)} already embeds the current uninstall.ps1")
        return 0
    STUB_PS1.write_bytes(updated.encode("utf-8"))
    print(f"embedded {UNINSTALL_PS1.relative_to(REPO_ROOT)} into {STUB_PS1.relative_to(REPO_ROOT)}")
    return 0


def env_value(key: str) -> str | None:
    """Read one key from the repository .env, then .env.default (release source of truth)."""
    for name in (".env", ".env.default"):
        path = REPO_ROOT / name
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            match = re.match(rf"^\s*{key}\s*=\s*(.+?)\s*$", line)
            if match:
                return match.group(1).strip().strip("\"'")
    return None


def resolve_version(explicit: str | None) -> str:
    """v22 / 22 / unset -> v22. The value lives in .env, never as a literal here."""
    raw = explicit or os.environ.get("TUI_INSTALLER_VER") or env_value("TUI_INSTALLER_VER")
    if not raw:
        raise SystemExit("error: TUI_INSTALLER_VER is not set in --version, the environment, .env or .env.default")
    version = raw if raw.startswith("v") else f"v{raw}"
    if not re.fullmatch(r"v[0-9]+", version):
        raise SystemExit(f"error: installer version must look like v21, got {raw!r}")
    return version

STUB = r"""@echo off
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

"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Build the double-clickable Windows installer.")
    parser.add_argument(
        "--version",
        default=None,
        help="installer version (v22 / 22); defaults to TUI_INSTALLER_VER from env/.env/.env.default",
    )
    parser.add_argument(
        "--embed-uninstall",
        action="store_true",
        help="re-paste mobius/tui/uninstall.ps1 into install.ps1 before building",
    )
    args = parser.parse_args()
    version = resolve_version(args.version)

    if args.embed_uninstall:
        embedded = embed_uninstall()
        if embedded != 0:
            return embedded

    payload = STUB_PS1.read_text(encoding="utf-8")
    if MARKER in payload:
        print(f"error: {STUB_PS1} already contains the marker {MARKER}", file=sys.stderr)
        return 1
    # A BOM would break cmd.exe's first line and confuse Get-Content -Encoding UTF8.
    if payload.startswith("\ufeff"):
        payload = payload[1:]
    if not payload.startswith("#requires"):
        print(f"error: {STUB_PS1} must start with a #requires line", file=sys.stderr)
        return 1
    check_embedded_uninstall(payload)

    non_ascii = [(i, line) for i, line in enumerate(STUB.splitlines(), 1) if not line.isascii()]
    if non_ascii:
        print(f"error: batch stub must stay ASCII-only, offending line {non_ascii[0][0]}: {non_ascii[0][1]!r}",
              file=sys.stderr)
        return 1

    # cmd.exe needs CRLF; the payload goes through unchanged apart from line endings.
    content = (STUB + MARKER + "\r\n" + payload).replace("\r\n", "\n").replace("\n", "\r\n")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"tui-install-{version}.cmd"
    with out.open("w", encoding="utf-8", newline="") as handle:
        handle.write(content)

    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    print(f"wrote {out.relative_to(REPO_ROOT)} ({len(content.encode('utf-8'))} bytes, sha256 {digest})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
