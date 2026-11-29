import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { closedRecord, deliveryIdFor, verifyRegistration } from './upload-result.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const payload = Buffer.from('result!')
const record = () => closedRecord('C:/Synthetic/MixedCase/Source//', payload)

test('seals one nested result with fixed synthetic identities and content evidence', () => {
  const { version, task, artifact, closed, sha256, size_bytes, upload_token } = record()
  assert.match(upload_token, /^mtr_[A-Za-z0-9_-]{43}$/)
  assert.equal(version, 1)
  assert.deepEqual(
    [task.operation_id, task.bot_id, task.user_id, task.session_id, task.target_id],
    [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000004',
      '10000000-0000-4000-8000-000000000005',
    ],
  )
  assert.equal(typeof task.run_id, 'string')
  assert.ok(task.run_id.length > 0)
  assert.match(task.attempt, /^[0-9a-f]{32}$/)
  assert.match(task.generation, /^[0-9a-f]{32}$/)
  assert.equal(task.root_hash, sha('c:\\synthetic\\mixedcase\\source'))
  assert.deepEqual(artifact, { source_ref: `${task.bot_id}/fixture-project/2026-01-01/result.txt`, mime: 'text/plain' })
  assert.equal(closed, true)
  assert.equal(size_bytes, payload.length)
  assert.equal(sha256, sha(payload))
})

test('uses the acceptance delivery ID formula with the whole nested reference', () => {
  const { task, artifact } = record()
  assert.equal(deliveryIdFor({ task, artifact }), sha(JSON.stringify({
    Operation: task.operation_id,
    Attempt: task.attempt,
    Generation: task.generation,
    Source: artifact.source_ref,
  })))
})

test('requires matching successful registration and replay output', () => {
  const deliveryId = deliveryIdFor(record())
  const result = {
    registered: true, delivery_id: deliveryId, phase: 'queued', offset: 0,
    admitted: false, associated: false, association_state: 'idle',
  }
  const output = JSON.stringify(result)
  assert.doesNotThrow(() => verifyRegistration(output, deliveryId))
  assert.doesNotThrow(() => verifyRegistration(output, deliveryId))
  for (const invalid of [
    '', 'not JSON', 'null', 'true', '{}', JSON.stringify([output]),
    JSON.stringify({ ...result, registered: 'true' }),
    JSON.stringify({ ...result, registered: false }),
    JSON.stringify({ ...result, delivery_id: 'wrong' }),
    JSON.stringify({ ...result, phase: 'ready' }),
    JSON.stringify({ ...result, offset: 1 }),
    JSON.stringify({ ...result, admitted: true }),
    JSON.stringify({ ...result, associated: true }),
    JSON.stringify({ ...result, association_state: 'committed' }),
    JSON.stringify({ ...result, unexpected: true }),
    JSON.stringify({ registered: true, delivery_id: deliveryId }),
  ]) {
    assert.throws(() => verifyRegistration(invalid, deliveryId), { message: 'registration_invalid' })
  }
})
