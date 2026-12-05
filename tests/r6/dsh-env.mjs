// Locate the DSH installation for tests, without hardcoding a machine path.
// Priority: DSH_INSTALL_ROOT, then a resolvable DSH package next to the tests.
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const req = createRequire(import.meta.url)

function fromPackage(name) {
  try {
    const p = req.resolve(`${name}/package.json`)
    const root = name === '@deepseek-ai/dsh' ? dirname(p) : dirname(dirname(dirname(dirname(p))))
    return { root, packages: `${root}/node_modules/@deepseek-ai` }
  } catch { return undefined }
}

export function dshPaths() {
  const envRoot = process.env.DSH_INSTALL_ROOT
  if (envRoot) {
    return { root: envRoot, packages: process.env.DSH_PACKAGES || `${envRoot}/node_modules/@deepseek-ai` }
  }
  const envPkgs = process.env.DSH_PACKAGES
  if (envPkgs) return { root: dirname(dirname(envPkgs)), packages: envPkgs }
  for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-tools']) {
    const found = fromPackage(name)
    if (found) return found
  }
  throw new Error('DSH installation not found: set DSH_INSTALL_ROOT (dir containing package.json) or install @deepseek-ai/dsh')
}
