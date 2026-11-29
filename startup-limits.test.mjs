import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { nativeInstalledFixture } from './test-support/installed-fixture.mjs'
import { inspectPrograms } from './installed.mjs'
import { catalog, verifyToolchain } from './endpoint.mjs'
import { NativeDriver } from './lifecycle.mjs'

test('T4 startup probes accept results returned after a simulated minute', async t => {
  const f = await nativeInstalledFixture(t)
  const simulate = (file, args, options) => {
    if (options.timeout && options.timeout < 60000) return {error:new Error('simulated probe deadline')}
    let stdout = f.run(file,args,options.env)
    if (file === f.p.git && args.includes('-c') && args.at(-1).includes('endpoint-git-bash-ok')) stdout = 'endpoint-git-bash-ok'
    if (file === f.p.node && args[0] === f.p.pi && args[1] === '--version') stdout = f.versions.pi
    return {status:0,stdout}
  }
  t.mock.method(cp,'spawnSync', simulate)
  const execFile = cp.execFile
  cp.execFile = Object.assign(() => assert.fail('unexpected callback'), {
    [Symbol.for('nodejs.util.promisify.custom')]:async (file,args,options) => {
      const result = simulate(file,args,options); if (result.error) throw result.error; return result
    }
  })
  syncBuiltinESMExports(); t.after(() => { cp.execFile = execFile; t.mock.restoreAll(); syncBuiltinESMExports() })
  await inspectPrograms(f.config)
  f.versions.pi = catalog.components.pi.version
  const checks = await verifyToolchain(f.config,'2.51.0.windows.1')
  assert.ok(checks.every(ref => ref.state === 'passed'), JSON.stringify(checks))
})

test('T5 startup accepts a healthy component that becomes ready after 120 simulated seconds', async t => {
  const f = await nativeInstalledFixture(t), driver = new NativeDriver(f.config)
  driver.alive = () => true
  t.mock.timers.enable({apis:['Date'],now:0})
  driver.hostStatus = async () => {
    t.mock.timers.tick(120000)
    return {running:Date.now() >= 120000, version:driver.herdrVersion, endpoint_compatible:true}
  }
  await driver.waitReady('herdr')
  assert.ok(Date.now() >= 120000)
})
