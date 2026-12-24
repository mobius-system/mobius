/*
 * extension-rsi-widget.ts — inject the platform RSI floating feedback widget into extension pages.
 *
 * The widget is a generic Mobius extension module: every extension page receives the same
 * loader, while the icon only renders when extension.json has rsi.enable=true.
 */
import { getRsiConfig } from './extension-rsi-config';

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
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
  const config = scriptJson({ enable: true, extension_name: name });
  return `<script>window.__MOBIUS_EXT_RSI__=${config};</script>\n<script defer src="/extension/_ext/rsi-widget.js"></script>`;
}
