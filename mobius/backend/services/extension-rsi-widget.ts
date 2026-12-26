/*
 * extension-rsi-widget.ts — inject the platform RSI floating feedback widget into extension pages.
 *
 * The widget is a generic Mobius extension module: every extension page receives the same
 * loader, while the icon only renders when extension.json has rsi.enable=true.
 * When the iterating extension has a registered "<name>-stable" twin, its entry URL is passed
 * along so the panel header can offer a shortcut to the stable version.
 */
import { getRsiConfig } from './extension-rsi-config';
import { get as getExtension } from './extension-registry';

const STABLE_SUFFIX = '-stable';

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/* Entry URL of the registered "<name>-stable" twin, or '' when this extension is the stable one or has no twin. */
function resolveStableUrl(extensionName: string): string {
  if (!extensionName || extensionName.endsWith(STABLE_SUFFIX)) return '';
  const twin = `${extensionName}${STABLE_SUFFIX}`;
  let registered = false;
  try {
    registered = !!getExtension(twin);
  } catch {
    registered = false;
  }
  return registered ? `/extension/${twin}/` : '';
}

/* Build the HTML injection that configures and loads the RSI widget for one extension. */
export function buildExtensionRsiInjection(extensionName: string): string {
  const name = String(extensionName || '').trim();
  if (!name) return '';
  let enabled = false;
  try {
    enabled = !!getRsiConfig({ extension_name: name }).enable;
  } catch {
    enabled = false;
  }
  if (!enabled) return '';
  const stableUrl = resolveStableUrl(name);
  const config = scriptJson(stableUrl ? { enable: true, extension_name: name, stable_url: stableUrl } : { enable: true, extension_name: name });
  return `<script>window.__MOBIUS_EXT_RSI__=${config};</script>\n<script defer src="/extension/_ext/rsi-widget.js"></script>`;
}
