/*
 * build-frontend.mjs — frontend build orchestrator (`npm run build`).
 *
 * Steps: tsc --noEmit → main SPA (`vite build`, extra CLI flags such as --emptyOutDir are forwarded
 * exactly as before) → standalone RSI progress graph bundle into <outDir>/rsi-graph/. The RSI bundle
 * must come last: the main build empties the staging outDir and copies public/rsi-graph/index.html,
 * and the lib build then drops rsi-graph.js + style.css beside it.
 *
 * Binaries are resolved from frontend/node_modules so the script also works when invoked without npm.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRsiGraph } from './build-rsi-graph.mjs'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = (pkg, file) => path.join(frontendRoot, 'node_modules', pkg, file)

function run(label, scriptPath, args) {
  console.log(`\n=== [frontend] ${label} ===`)
  const result = spawnSync(process.execPath, [scriptPath, ...args], { cwd: frontendRoot, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status || 1)
}

run('typecheck (tsc --noEmit)', bin('typescript', 'bin/tsc'), ['--noEmit'])
run('build SPA (vite build)', bin('vite', 'bin/vite.js'), ['build', ...process.argv.slice(2)])
await buildRsiGraph()
