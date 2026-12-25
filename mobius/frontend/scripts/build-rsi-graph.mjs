/*
 * build-rsi-graph.mjs — build the standalone RSI progress graph bundle (vite.rsi-graph.config.ts)
 * into <MOBIUS_FRONTEND_OUT_DIR>/rsi-graph/. Runs at the end of `npm run build` (build-frontend.mjs)
 * or alone via `npm run build:rsi-graph` for quick iteration on the panel's graph side.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/* Run the lib build; throws (non-zero exit) when Vite fails. */
export async function buildRsiGraph() {
  console.log('\n=== [frontend] build RSI graph bundle (rsi-graph/) ===')
  await build({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.rsi-graph.config.ts'),
    logLevel: 'warn',
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildRsiGraph()
}
