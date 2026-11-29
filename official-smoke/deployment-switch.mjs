// Run against the isolated, cleanly stopped smoke installation of the previous candidate.
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const [root, candidate] = process.argv.slice(2)
const entry = path.join(candidate, 'endpoint.mjs')
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'))
const selection = () => read(path.join(root, 'control/deployment.json'))
const deploy = async (action, ...args) => {
  const command = [entry, 'deploy', action, '--root', root, ...args]
  console.log(new Date().toISOString(), JSON.stringify([process.execPath, ...command]))
  const { stdout } = await promisify(execFile)(process.execPath, command)
  console.log(new Date().toISOString(), stdout.trim())
  return JSON.parse(stdout)
}
const config = await read(path.join(root, 'config/endpoint.json'))
const journal = path.join(root, 'data/endpoint/lifecycle.json'), before = await fs.readFile(journal)
const state = JSON.parse(before), old = (await selection()).current
assert.equal(state.phase, 'stopped'); assert.equal(state.attention, null); assert.equal(state.infrastructureRecovery, undefined)
const marker = path.join(config.herdrConfigRoot, ...(config.session === 'default' ? [] : ['sessions', config.session]), 'herdr.sock')
await assert.rejects(fs.stat(marker), { code: 'ENOENT' })
const attempts = path.join(config.sourceRoot, '.memoh-computer/attempts')
const { attemptEvidence } = await import(new URL('./host-recovery.mjs', pathToFileURL(entry)))
assert.ok((await fs.readdir(attempts)).length); const original = await attemptEvidence(config)
const next = createHash('sha256').update(await fs.readFile(path.join(candidate, 'candidate.json'))).digest('hex')
assert.notEqual(next, old)
for (const [action, target, previous] of [['update', next, old], ['rollback', old, next]]) {
  assert.equal((await deploy(action, ...(action === 'update' ? ['--source', candidate] : []), '--manifest-sha256', target)).state, 'selected')
  assert.equal((await deploy('status')).selected, target)
  const selected = await selection()
  assert.deepEqual([selected.current, selected.previous, selected.pending], [target, previous, null])
  assert.deepEqual(await fs.readFile(journal), before); assert.equal(await attemptEvidence(config), original)
}
