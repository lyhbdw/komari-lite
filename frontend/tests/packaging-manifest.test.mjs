import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import test from 'node:test'
import { resolveConfig } from 'vite'

// Read the actual packaging configuration, not a filename-pattern proxy.
test('production build emits the official generated-resource manifest', async () => {
  const projectRoot = fileURLToPath(new URL('../', import.meta.url))
  const config = await resolveConfig({ root: projectRoot, configFile: resolve(projectRoot, 'vite.config.ts') }, 'build')
  assert.equal(config.build.manifest, true, 'build.manifest must emit .vite/manifest.json for backend cache provenance')
})
