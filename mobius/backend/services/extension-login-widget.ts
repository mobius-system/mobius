/*
 * extension-login-widget.ts — inject the generic extension login popup into extension pages.
 *
 * The widget is a platform-level Mobius extension module: every extension page receives the
 * same loader, and extension frontends do not need to implement their own login UI.
 */
import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { readManifestRaw } from './extension-manifest';

const LOGIN_WIDGET_FILE = join(__dirname, '..', 'assets', 'extension-login-widget.js');

/* The CDN in front of a deployment caches the widget for weeks even though the backend
 * says no-cache, so the injected URL carries a content hash and changes whenever the file does. */
let widgetVersion: { mtimeMs: number; hash: string } | null = null;

/* Build the content-hash version of the login widget asset, recomputed only when the file changes. */
export function loginWidgetVersion(): string {
  const mtimeMs = statSync(LOGIN_WIDGET_FILE).mtimeMs;
  if (!widgetVersion || widgetVersion.mtimeMs !== mtimeMs) {
    // ✨ 前置 CDN 会按扩展名长缓存 .js，后端的 no-cache 管不到它，所以 URL 必须随内容变化。
    // ✨ The CDN in front caches .js by extension for weeks regardless of the backend's no-cache, so the URL has to change with the content.
    widgetVersion = { mtimeMs, hash: createHash('sha1').update(readFileSync(LOGIN_WIDGET_FILE)).digest('hex').slice(0, 10) };
  }
  return widgetVersion.hash;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/* Read guest.open from extension.json without throwing; defaults to developers. */
function guestOpenFor(extensionName: string): string {
  try {
    const { raw } = readManifestRaw(extensionName);
    const open = raw && typeof raw === 'object' && raw.guest && typeof raw.guest.open === 'string'
      ? raw.guest.open.trim()
      : '';
    return open || 'developers';
  } catch {
    return 'developers';
  }
}

/* Build the HTML injection that configures and loads the extension login widget. */
export function buildExtensionLoginInjection(extensionName: string): string {
  const name = String(extensionName || '').trim();
  if (!name) return '';
  const config = scriptJson({ extension_name: name, guest_open: guestOpenFor(name) });
  return `<script>window.__MOBIUS_EXT_LOGIN__=${config};</script>\n<script defer src="/extension/_ext/login-widget.js?v=${loginWidgetVersion()}"></script>`;
}
