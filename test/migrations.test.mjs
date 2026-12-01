import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MIGRATIONS } from '../lib/ledger.mjs'
import { migrationCases, toVersionThree } from './migration-ledgers.mjs'

const GOLDEN = new URL('golden/', import.meta.url)

const VERSION_TWO_STATES = [
  'pending',
  'briefing',
  'implementing',
  'ready_claimed',
  'verifying',
  'verified',
  'needs_fix',
  'fixing',
  'blocked',
  'escalated',
  'interrupted',
  'merged',
]

// A step past version 3 must not change what the recorded files hold.
const TO_VERSION_FOUR = {
  from: 3,
  to: 4,
  apply() {
    throw new Error('the step to version 4 ran')
  },
}

function recorded(steps, testCase) {
  return `${JSON.stringify(toVersionThree(steps, testCase), null, 2)}\n`
}

test('the migrations make the recorded version 3 ledger of a synthetic version 1 and version 2 ledger, and change neither', () => {
  const cases = migrationCases()
  const [versionOne, versionTwo] = cases
  const states = Object.values(versionTwo.ledger.prs).map((entry) => entry.state)

  assert.deepEqual([versionOne.name, Object.hasOwn(versionOne.ledger, 'version')], ['migrated-from-version-1', false])
  assert.deepEqual([versionTwo.name, versionTwo.ledger.version], ['migrated-from-version-2', 2])
  assert.deepEqual([...new Set(states)].sort(), [...VERSION_TWO_STATES].sort())

  for (const testCase of cases) {
    const before = structuredClone(testCase.ledger)
    const text = recorded(MIGRATIONS, testCase)

    assert.equal(text, readFileSync(new URL(`${testCase.name}.json`, GOLDEN), 'utf8'), testCase.name)
    assert.deepEqual(testCase.ledger, before, testCase.name)
    assert.equal(recorded([...MIGRATIONS, TO_VERSION_FOUR], testCase), text, testCase.name)
  }
})
