import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('haraka-plugin-p0f')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.P0FClient, 'function')
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('haraka-plugin-p0f')
    const esm = await import('haraka-plugin-p0f')
    assert.equal(plugin.P0FClient, esm.P0FClient)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(import('haraka-plugin-p0f/config/p0f.ini'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    })
  })
})
