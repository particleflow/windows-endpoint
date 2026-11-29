import test from 'node:test'
import assert from 'node:assert/strict'
import { nativeRecoveryEvidence } from './host-recovery.mjs'
import { nativeInstalledFixture } from './test-support/installed-fixture.mjs'

if (process.platform === 'win32' && process.arch === 'x64') test('native recovery reports absence when this host has no Herdr pipe', async t => {
  const { config } = await nativeInstalledFixture(t)
  assert.deepEqual(await nativeRecoveryEvidence({ config }), { herdrAbsent: true })
})
