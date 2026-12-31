import assert from "node:assert/strict";
import { windowsAdminLauncherScript, windowsContextMenuEntries } from "../electron/lib/windows-context-menu";

const exe = "C:\\Program Files\\Mobius Desktop\\Mobius Desktop.exe";
const adminScript = "C:\\Users\\tester\\AppData\\Roaming\\mobius-desktop\\mobius-open-admin.ps1";
const [folder, background, adminFolder, adminBackground] = windowsContextMenuEntries(exe, adminScript);

assert.equal(
  folder.command,
  `"${exe}" --open-path "%1"`,
  "folder context menu must pass Explorer's selected directory",
);
assert.equal(
  background.command,
  `"${exe}" --open-path "%V"`,
  "background context menu must pass Explorer's current directory",
);
assert.match(folder.key, /Directory\\shell\\MobiusDesktop$/);
assert.match(background.key, /Directory\\Background\\shell\\MobiusDesktop$/);

assert.equal(folder.label, "在 Mobius 桌面端打开");
assert.equal(adminFolder.label, "在 Mobius 桌面端打开（管理员权限）");
assert.equal(adminBackground.label, "在 Mobius 桌面端打开（管理员权限）");
assert.equal(adminFolder.requiresElevation, true);
assert.equal(adminBackground.requiresElevation, true);
assert.match(adminFolder.key, /Directory\\shell\\MobiusDesktopAdmin$/);
assert.match(adminBackground.key, /Directory\\Background\\shell\\MobiusDesktopAdmin$/);
assert.equal(
  adminFolder.command,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${adminScript}" "%1"`,
  "admin folder entry must call the helper with the selected directory",
);
assert.equal(
  adminBackground.command,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${adminScript}" "%V"`,
  "admin background entry must call the helper with the current directory",
);

const script = windowsAdminLauncherScript(exe, "C:\\Users\\tester\\AppData\\Roaming\\mobius-desktop\\logs\\admin-launch.log");
assert.match(script, /Shell\.Application/);
assert.match(script, /ShellExecute\(\$exe, \$params, \$dir, 'runas', 1\)/);
assert.match(script, /--open-path "\{0\}" --elevated/);
assert.ok(/^[\x00-\x7F]*$/.test(script), "launcher script must stay ASCII-only");
assert.match(script, /'C:\\Program Files\\Mobius Desktop\\Mobius Desktop\.exe'/, "exe path must be a PowerShell literal");
assert.ok(windowsAdminLauncherScript("C:\\It's\\Mobius Desktop.exe", "C:\\log.txt").includes("'C:\\It''s\\Mobius Desktop.exe'"), "single quotes in paths must be doubled");

console.log("windows context menu tests passed");
