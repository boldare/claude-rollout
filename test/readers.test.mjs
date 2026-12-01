import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STAGE_STATUSES } from '../lib/state.ts'
import { readerOutputs } from './reader-outputs.mjs'
import { versionThreeRollout } from './version-three-ledgers.mjs'

// What every reader shows for the synthetic version 3 ledger, against the files test/record-readers.mjs recorded.
// The step to version 4 must leave each of them as it is.

const GOLDEN = fileURLToPath(new URL('golden/readers/', import.meta.url))
const POLICIES = ['human, inbox', 'human, github', 'auto']

let built
let outputs

before(async () => {
  built = versionThreeRollout()
  outputs = await readerOutputs(built.dir)
})

after(() => {
  rmSync(built.dir, { recursive: true, force: true })
})

test('every reader shows what test/golden/readers/ recorded, byte for byte, and the folder holds no other file', () => {
  assert.deepEqual(readdirSync(GOLDEN).sort(), [...outputs.keys()].sort())

  for (const [name, text] of outputs) {
    assert.equal(text, readFileSync(join(GOLDEN, name), 'utf8'), name)
  }
})

test('the synthetic version 3 ledger has an entry for every stage, kind and code of STAGE_STATUSES, and merged ones', () => {
  const entries = Object.values(built.ledger.prs)
  const held = new Set(entries.filter((entry) => entry.status).map((entry) => `${entry.stage} ${entry.status.kind} ${entry.status.code}`))
  const expected = Object.entries(STAGE_STATUSES).flatMap(([stage, kinds]) =>
    Object.entries(kinds).flatMap(([kind, codes]) => codes.map((code) => `${stage} ${kind} ${code}`)),
  )

  assert.equal(expected.length, 66)
  assert.deepEqual(
    expected.filter((place) => !held.has(place)),
    [],
  )

  assert.ok(entries.some((entry) => entry.stage === 'merged'))
  assert.equal(built.ledger.version, 3)
})

test('gate.json holds a merge verdict under each of the three policies', () => {
  const gate = JSON.parse(outputs.get('gate.json'))

  for (const policy of POLICIES) {
    assert.ok(
      Object.values(gate).some((verdicts) => verdicts[policy].judge.code === 'merge'),
      policy,
    )
  }
})
