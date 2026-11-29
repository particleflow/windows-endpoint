import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { validateDirectory } from './endpoint.mjs'
import { NativeDriver } from './lifecycle.mjs'
import { boundedRead } from './session-diagnostics.mjs'

const hash = s => createHash('sha256').update(s).digest('hex')
const demand = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }) }

// Fingerprint only the existing attempt directory. No second task ledger and no
// claim that these receipts prove completed work. Unknown files block.
export async function attemptEvidence(config) {
  const root = path.join(config.sourceRoot, '.memoh-computer', 'attempts')
  const files = []
  async function walk(directory, prefix = '') {
    await validateDirectory(directory, { workspace: true })
    for (const entry of (await fs.readdir(directory, {withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
      demand(!entry.isSymbolicLink(), 'host_recovery_attempt_unsafe')
      const name = prefix + entry.name, file = path.join(directory,entry.name)
      if (entry.isDirectory()) await walk(file,name+'/')
      else {
        const text = await boundedRead(file, Infinity, { workspace: true }), raw = await fs.readFile(file)
        demand(raw.toString('utf8') === text, 'host_recovery_attempt_changed')
        files.push([name,hash(raw)])
      }
    }
  }
  try { await fs.lstat(root) } catch (error) {
    if (error.code === 'ENOENT') return hash('absent')
    throw error
  }
  await walk(root)
  return hash(JSON.stringify(files))
}

export async function nativeRecoveryEvidence({ config }) {
  demand(process.platform === 'win32' && process.arch === 'x64', 'host_recovery_windows_required')
  const driver = new NativeDriver(config)
  demand((await driver.hostStatus()).running === false, 'host_recovery_herdr_present')
  return { herdrAbsent: true }
}
