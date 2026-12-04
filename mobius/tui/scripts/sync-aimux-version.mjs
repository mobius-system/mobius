#!/usr/bin/env node
// Keep the release-time aimux values aligned with the repository's .env.
//
// The TUI ships to user machines, so its aimux pin and bundle version are baked
// into the npm artifact; at release time they still come from one source of
// truth, the repository .env:
//
//   AIMUX_VERSION     -> src/lib/aimux-protocol.ts     (AIMUX_TARGET_VERSION)
//                     -> scripts/build-python-bundles.sh (AIMUX_VERSION)
//                     -> ../backend/config.js            (env fallback)
//                     -> ../frontend/src/store.ts        (DEFAULT_BRANDING)
//                     -> ../scripts/setup-aimux-bridge.sh (env fallback)
//                     -> ../desktop/package.json         (version)
//                     -> ../desktop/package-lock.json    (root + packages[""])
//   AIMUX_BUNDLE_VER  -> src/aimux.ts                  (BUNDLE_VER)
//                     -> scripts/build-python-bundles.sh (BUNDLE_VER)
//
//   node scripts/sync-aimux-version.mjs          # rewrite
//   node scripts/sync-aimux-version.mjs --check  # fail when stale
//
// Resolution order per key: process.env.<KEY>, <repo>/.env, <repo>/.env.default.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tuiRoot = resolve(here, '..')
const repoRoot = resolve(tuiRoot, '..', '..')
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const BUNDLE = /^\d+$/

function valueFromEnvFile(key, name) {
  const path = join(repoRoot, name)
  if (!existsSync(path)) return null
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`).exec(line)
    if (match) return match[1].replace(/^["']|["']$/g, '')
  }
  return null
}

function resolveValue(key, pattern, description) {
  const found = process.env[key] || valueFromEnvFile(key, '.env') || valueFromEnvFile(key, '.env.default')
  if (!found) {
    console.error(
      `sync-aimux-version: ${key} is not set in the environment, .env or .env.default`,
    )
    process.exit(2)
  }
  if (!pattern.test(found)) {
    console.error(`sync-aimux-version: ${key}=${found} is not ${description}`)
    process.exit(2)
  }
  return found
}

const version = resolveValue('AIMUX_VERSION', SEMVER, 'a semver version')
const bundleVersion = resolveValue('AIMUX_BUNDLE_VER', BUNDLE, 'a numeric bundle version')
const bundleScript = join(tuiRoot, 'scripts', 'build-python-bundles.sh')

const targets = [
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(tuiRoot, 'src', 'lib', 'aimux-protocol.ts'),
    current: /export const AIMUX_TARGET_VERSION = '([^']*)'/,
    rewrite: (source, value) =>
      source.replace(/export const AIMUX_TARGET_VERSION = '[^']*'/, `export const AIMUX_TARGET_VERSION = '${value}'`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: bundleScript,
    current: /^AIMUX_VERSION=(\S*)$/m,
    rewrite: (source, value) => source.replace(/^AIMUX_VERSION=\S*$/m, `AIMUX_VERSION=${value}`),
  },
  {
    key: 'AIMUX_BUNDLE_VER',
    expected: bundleVersion,
    file: bundleScript,
    current: /^BUNDLE_VER=(\S*)$/m,
    rewrite: (source, value) => source.replace(/^BUNDLE_VER=\S*$/m, `BUNDLE_VER=${value}`),
  },
  {
    key: 'AIMUX_BUNDLE_VER',
    expected: bundleVersion,
    file: join(tuiRoot, 'src', 'aimux.ts'),
    current: /export const BUNDLE_VER = '([^']*)'/,
    rewrite: (source, value) =>
      source.replace(/export const BUNDLE_VER = '[^']*'/, `export const BUNDLE_VER = '${value}'`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'backend', 'config.js'),
    current: /const AIMUX_VERSION = String\(process\.env\.AIMUX_VERSION \|\| '([^']*)'\)\.trim\(\) \|\| '[^']*';/,
    rewrite: (source, value) =>
      source.replace(
        /const AIMUX_VERSION = String\(process\.env\.AIMUX_VERSION \|\| '[^']*'\)\.trim\(\) \|\| '[^']*';/,
        `const AIMUX_VERSION = String(process.env.AIMUX_VERSION || '${value}').trim() || '${value}';`,
      ),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'frontend', 'src', 'store.ts'),
    current: /aimuxVersion: '([^']*)',/,
    rewrite: (source, value) =>
      source.replace(/aimuxVersion: '[^']*',/, `aimuxVersion: '${value}',`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'scripts', 'setup-aimux-bridge.sh'),
    current: /^AIMUX_VERSION="\$\{AIMUX_VERSION:-([0-9.]+)\}"/m,
    rewrite: (source, value) =>
      source.replace(/^AIMUX_VERSION="\$\{AIMUX_VERSION:-[0-9.]+\}"/m, `AIMUX_VERSION="\${AIMUX_VERSION:-${value}}"`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'desktop', 'package.json'),
    current: /"name": "mobius-desktop",\s*"version": "([^"]*)"/,
    rewrite: (source, value) =>
      source.replace(/("name": "mobius-desktop",\s*"version": ")[^"]*"/, `$1${value}"`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'desktop', 'package-lock.json'),
    current: /"name": "mobius-desktop",\s*"version": "([^"]*)"/,
    rewrite: (source, value) =>
      source.replace(/("name": "mobius-desktop",\s*"version": ")[^"]*"/, `$1${value}"`),
  },
  {
    key: 'AIMUX_VERSION',
    expected: version,
    file: join(repoRoot, 'mobius', 'desktop', 'package-lock.json'),
    current: /"packages": \{\s*"": \{\s*"name": "mobius-desktop",\s*"version": "([^"]*)"/,
    rewrite: (source, value) =>
      source.replace(
        /("packages": \{\s*"": \{\s*"name": "mobius-desktop",\s*"version": ")[^"]*"/,
        `$1${value}"`,
      ),
  },
]

const check = process.argv.includes('--check')
const stale = []

for (const target of targets) {
  const source = readFileSync(target.file, 'utf8')
  const match = target.current.exec(source)
  if (!match) {
    console.error(`sync-aimux-version: cannot find ${target.key} in ${target.file}`)
    process.exit(2)
  }
  if (match[1] !== target.expected) {
    stale.push(`${target.file} (${target.key}: ${match[1]} -> ${target.expected})`)
    if (!check) writeFileSync(target.file, target.rewrite(source, target.expected))
  }
}

if (stale.length && check) {
  console.error(
    `sync-aimux-version: AIMUX_VERSION=${version} / AIMUX_BUNDLE_VER=${bundleVersion} is not reflected in:`,
  )
  for (const entry of stale) console.error(`  ${entry}`)
  console.error('run `npm run sync:aimux-version` and commit the result')
  process.exit(1)
}

console.log(
  stale.length
    ? `sync-aimux-version: updated ${stale.length} place(s) to aimux ${version} / bundle v${bundleVersion}`
    : `sync-aimux-version: already at aimux ${version} / bundle v${bundleVersion}`,
)
