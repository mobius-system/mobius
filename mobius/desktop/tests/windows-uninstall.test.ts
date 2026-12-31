import assert from "node:assert/strict";
import { windowsUninstallScript } from "../electron/lib/windows-uninstall";

const script = windowsUninstallScript({
  installDir: "C:\\Users\\tester\\mobius-desktop-deploy\\0.3.100",
  userDataDir: "C:\\Users\\tester\\AppData\\Roaming\\mobius-desktop",
});

assert.match(script, /param\(\[switch\]\$Launched\)/, "script must wait for Enter when launched from Control Panel");
assert.match(script, /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MobiusDesktop/, "must remove the uninstall entry first");
assert.match(script, /Directory\\shell\\MobiusDesktop/, "must remove the normal folder context menu");
assert.match(script, /Directory\\shell\\MobiusDesktopAdmin/, "must remove the admin folder context menu");
assert.match(script, /Directory\\Background\\shell\\MobiusDesktopAdmin/, "must remove the admin background context menu");
assert.match(script, /Stop-Process/, "must stop running desktop and aimux processes");
assert.match(script, /'Mobius Desktop\.exe'/, "must guard install dir deletion by the desktop executable");
assert.ok(script.includes("'C:\\Users\\tester\\mobius-desktop-deploy\\0.3.100'"), "install dir must be embedded as a PowerShell literal");
assert.ok(script.includes("'C:\\Users\\tester\\AppData\\Roaming\\mobius-desktop'"), "user data dir must be embedded as a PowerShell literal");
assert.ok(!/Remove-Item[^\r\n]*\\\.mobius/i.test(script), "must not delete the shared ~/.mobius directory owned by TUI");
assert.match(script, /MOBIUS_UNINSTALL_FORCE/, "must support non-interactive runs for testing");
assert.match(script, /Read-Host '按 Enter/, "must pause at the end for a Control Panel console");

const quoted = windowsUninstallScript({
  installDir: "C:\\It's\\Mobius Desktop",
  userDataDir: "C:\\Users\\o'brien\\AppData\\Roaming\\mobius-desktop",
});
assert.ok(quoted.includes("'C:\\It''s\\Mobius Desktop'"), "single quotes in install dir must be doubled");
assert.ok(quoted.includes("'C:\\Users\\o''brien\\AppData\\Roaming\\mobius-desktop'"), "single quotes in user data dir must be doubled");

console.log("windows uninstall tests passed");
