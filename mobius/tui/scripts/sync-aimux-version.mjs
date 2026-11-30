#!/usr/bin/env node
// Keep the TUI's aimux fallback pin aligned with the repository's AIMUX_VERSION.
//
// The TUI is an npm artifact installed on user machines, so it cannot read the
// server's .env at runtime. Its pin is only the fallback used when the server
// version is unknown; at release time it should still come from one source of
// truth, the repository's AIMUX_VERSION.
//
//   node scripts/sync-aimux-version.mjs          # rewrite the two literals
//   node scripts/sync-aimux-version.mjs --check  # fail when they are stale
//
// Resolution order: process.env.AIMUX_VERSION, <repo>/.env, <repo>/.env.default.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tuiRoot = resolve(here, '..')
const repoRoot = resolve(tuiRoot, '..', '..')
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

function versionFromEnvFile(name) {
  const path = join(repoRoot, name)
  if (!existsSync(path)) return null
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*AIMUX_VERSION\s*=\s*(.+?)\s*$/.exec(line)
    if (match) return match[1].replace(/^["']|["']$/g, '')
  }
  return null
}

function resolveVersion() {
  const found =
    process.env.AIMUX_VERSION || versionFromEnvFile('.env') || versionFromEnvFile('.env.default')
  if (!found) {
    console.error(
      'sync-aimux-version: AIMUX_VERSION is not set in the environment or .env/.env.default',
    )
    process.exit(2)
  }
  if (!SEMVER.test(found)) {
    console.error(`sync-aimux-version: AIMUX_VERSION=${found} is not a semver version`)
    process.exit(2)
  }
  return found
}

const targets = [
  {
    file: join(tuiRoot, 'src', 'lib', 'aimux-protocol.ts'),
    current: /export const AIMUX_TARGET_VERSION = '([^']*)'/,
    rewrite: (source, version) =>
      source.replace(/export const AIMUX_TARGET_VERSION = '[^']*'/, `export const AIMUX_TARGET_VERSION = '${version}'`),
  },
  {
    file: join(tuiRoot, 'scripts', 'build-python-bundles.sh'),
    current: /^AIMUX_VERSION=(\S*)$/m,
    rewrite: (source, version) => source.replace(/^AIMUX_VERSION=\S*$/m, `AIMUX_VERSION=${version}`),
  },
]

const version = resolveVersion()
const check = process.argv.includes('--check')
const stale = []

for (const target of targets) {
  const source = readFileSync(target.file, 'utf8')
  const match = target.current.exec(source)
  if (!match) {
    console.error(`sync-aimux-version: cannot find the version literal in ${target.file}`)
    process.exit(2)
  }
  if (match[1] !== version) {
    stale.push(target.file)
    if (!check) writeFileSync(target.file, target.rewrite(source, version))
  }
}

if (stale.length && check) {
  console.error(`sync-aimux-version: AIMUX_VERSION=${version} is not reflected in:`)
  for (const file of stale) console.error(`  ${file}`)
  console.error('run `npm run sync:aimux-version` and commit the result')
  process.exit(1)
}

console.log(
  stale.length
    ? `sync-aimux-version: updated ${stale.length} file(s) to ${version}`
    : `sync-aimux-version: already at ${version}`,
)
