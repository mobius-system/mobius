/*
 * extension-login-widget.ts — inject the generic extension login popup into extension pages.
 *
 * The widget is a platform-level Mobius extension module: every extension page receives the
 * same loader, and extension frontends do not need to implement their own login UI.
 */
import { readManifestRaw } from './extension-manifest';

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
  return `<script>window.__MOBIUS_EXT_LOGIN__=${config};</script>\n<script defer src="/extension/_ext/login-widget.js"></script>`;
}
