import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LEDGER_VERSION } from '../lib/ledger.mjs'
import { MIGRATIONS } from '../lib/migrations.ts'
import { migrationCases, toVersionThree } from './migration-ledgers.mjs'

const GOLDEN = new URL('golden/', import.meta.url)
const MODULE = new URL('../lib/migrations.ts', import.meta.url)

// `import ... from`, `import type ... from`, `export ... from` and an import whose names span lines all end in
// `from '...'`. Then a dynamic import, and a bare import at the start of a line.
const SPECIFIERS = [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"`]([^'"`]+)['"`]/g, /^\s*import\s*['"]([^'"]+)['"]/gm]

// A step that imported live code would change what it writes whenever that code changes.
const ALLOWED_IMPORTS = ['./state.ts', 'node:path']

// One text per form of import, each with a module the steps must not load.
const IMPORT_FORMS = [
  ['an import', "import { place } from './transitions.ts'\n", ['./transitions.ts']],
  ['a type-only import', "import type { PrEntry } from './transitions.ts'\n", ['./transitions.ts']],
  ['a re-export', "export { LEDGER_VERSION } from './ledger.mjs'\n", ['./ledger.mjs']],
  ['a bare import', "import './runs.mjs'\n", ['./runs.mjs']],
  ['a dynamic import', "const runs = await import('./driver/runs.ts')\n", ['./driver/runs.ts']],
  ['an import whose names span several lines', "import {\n  runRecords,\n  runsFromEvents,\n} from './runs.mjs'\n", ['./runs.mjs']],
]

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

function specifiers(text) {
  return SPECIFIERS.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]))
}

function refused(text) {
  return specifiers(text).filter((specifier) => !ALLOWED_IMPORTS.includes(specifier))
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

test('lib/migrations.ts imports only lib/state.ts and node:path', () => {
  const text = readFileSync(MODULE, 'utf8')

  assert.ok(specifiers(text).includes('./state.ts'))
  assert.deepEqual(refused(text), [])
})

test('the import reader finds every form of import, and the rule refuses each live module', () => {
  for (const [form, text, expected] of IMPORT_FORMS) {
    assert.deepEqual(specifiers(text), expected, form)
    assert.deepEqual(refused(text), expected, form)
  }

  const allowed = "import { ROLES } from './state.ts'\nimport type { Hold } from './state.ts'\nimport { basename } from 'node:path'\n"

  assert.deepEqual(specifiers(allowed), ['./state.ts', './state.ts', 'node:path'])
  assert.deepEqual(refused(allowed), [])
})

test('MIGRATIONS: the chain starts at version 1, each step starts where the one before it ends, and the last ends at LEDGER_VERSION', () => {
  assert.equal(MIGRATIONS[0].from, 1)

  for (const [index, step] of MIGRATIONS.entries()) {
    if (index > 0) {
      assert.equal(step.from, MIGRATIONS[index - 1].to, `step ${index}`)
    }
  }

  assert.equal(MIGRATIONS.at(-1).to, LEDGER_VERSION)
})
