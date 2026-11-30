import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { inspectInstalled } from './installed.mjs'
import { nativeInstalledFixture } from './test-support/installed-fixture.mjs'

test('native qualification retains version/protocol checks for the current Runtime entry', async t => {
  const f = await nativeInstalledFixture(t)
  const inspected = await inspectInstalled(f.config, f.run)
  assert.equal(inspected.herdrSource, 'explicit_official_installation')
  assert.equal(inspected.versions.connector, '0.22.0'); assert.equal(f.calls.length, 9)
  assert.equal(f.calls.some(c => c.args.includes('--version') && c.args[0] === f.p.connector), false)
  assert.equal(f.calls.some(c => c.args[0] === f.p.connector && c.args[1] === 'version'), true)
})
